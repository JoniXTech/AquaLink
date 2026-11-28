// resolve({ limit }): a preview load on NodeLink. The real Aqua#resolve and
// Rest against an HTTP node that answers /v4/loadtracks the way NodeLink
// does with and without a limit.
const { describe, it, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const Aqua = require(`${repo}/build/structures/Aqua.js`)
const Rest = require(`${repo}/build/structures/Rest.js`)

const TOTAL = 250
const track = (i) => ({
  encoded: `enc-${i}`,
  info: { identifier: `t${i}`, title: `t${i}`, length: 200000 }
})

// NodeLink stops at a valid limit and says how many there are; a Lavalink
// node (`ignoresLimit`) loads everything whatever it is sent.
function nodeServer() {
  const seen = []
  const state = { ignoresLimit: false }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://node')
    const identifier = url.searchParams.get('identifier')
    const limit = url.searchParams.get('limit')
    seen.push({ identifier, limit })
    const n = limit && !state.ignoresLimit ? Number(limit) : TOTAL
    const pluginInfo =
      n < TOTAL ? { totalTracks: TOTAL, truncated: true, maxTracks: n } : {}
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        loadType: 'playlist',
        data: {
          info: { name: 'Big list', selectedTrack: -1 },
          pluginInfo,
          tracks: Array.from({ length: n }, (_, i) => track(i))
        }
      })
    )
  })
  return { server, seen, state }
}

describe('resolve with a limit', () => {
  const srv = nodeServer()
  let aqua
  let rest

  before(async () => {
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r))
    const { port } = srv.server.address()
    aqua = Object.create(Aqua.prototype)
    aqua.initiated = true
    aqua.defaultSearchPlatform = 'ytsearch'
    rest = new Rest(aqua, { host: '127.0.0.1', port, password: 'x' })
    const node = { rest, name: 'scripted' }
    aqua._getRequestNode = () => node
  })

  after(async () => {
    rest.destroy()
    await new Promise((r) => srv.server.close(r))
  })

  beforeEach(() => {
    srv.seen.length = 0
    srv.state.ignoresLimit = false
  })

  const resolve = (opts) =>
    aqua.resolve({ query: 'https://x.test/list', requester: 'u', ...opts })

  it('without one: no limit sent, the whole list', async () => {
    const res = await resolve()
    assert.deepEqual(srv.seen, [
      { identifier: 'https://x.test/list', limit: null }
    ])
    assert.equal(res.loadType, 'playlist')
    assert.equal(res.tracks.length, TOTAL)
    assert.deepEqual(res.pluginInfo, {})
    assert.equal(res.playlistInfo.name, 'Big list')
  })

  it('25: sent, the preview and its pluginInfo as the node gave them',
    async () => {
      const res = await resolve({ limit: 25 })
      assert.deepEqual(srv.seen, [
        { identifier: 'https://x.test/list', limit: '25' }
      ])
      assert.equal(res.loadType, 'playlist')
      assert.equal(res.tracks.length, 25)
      assert.equal(res.tracks[24].identifier, 't24')
      assert.deepEqual(res.pluginInfo, {
        totalTracks: TOTAL,
        truncated: true,
        maxTracks: 25
      })
      assert.equal(res.playlistInfo.name, 'Big list')
    })

  it('1 and 100 are sent', async () => {
    await resolve({ limit: 1 })
    await resolve({ limit: 100 })
    assert.deepEqual(srv.seen.map((s) => s.limit), ['1', '100'])
  })

  it('outside 1-100 or not an integer: not sent, the whole list',
    async () => {
      const bad = [0, -1, 101, 2.5, NaN, Infinity, '25', null, true]
      for (const limit of bad) {
        const res = await resolve({ limit })
        assert.equal(res.tracks.length, TOTAL, `limit ${String(limit)}`)
      }
      assert.deepEqual(
        srv.seen.map((s) => s.limit),
        bad.map(() => null)
      )
    })

  it('a search with a limit keeps its identifier whole', async () => {
    await resolve({ query: 'a&limit=5', limit: 10 })
    await resolve({ query: 'a&limit=5' })
    assert.deepEqual(srv.seen, [
      { identifier: 'ytsearch:a&limit=5', limit: '10' },
      { identifier: 'ytsearch:a&limit=5', limit: null }
    ])
  })

  it('a preview never answers a full load, nor the other way round',
    async () => {
      const preview = await resolve({ limit: 25 })
      const full = await resolve()
      const again = await resolve({ limit: 25 })
      assert.deepEqual(srv.seen.map((s) => s.limit), ['25', null, '25'])
      assert.equal(preview.tracks.length, 25)
      assert.equal(full.tracks.length, TOTAL)
      assert.deepEqual(full.pluginInfo, {})
      assert.equal(again.tracks.length, 25)
    })

  it('a node that ignores the limit: everything it sent comes back',
    async () => {
      srv.state.ignoresLimit = true
      const res = await resolve({ limit: 25 })
      assert.equal(srv.seen[0].limit, '25')
      assert.equal(res.tracks.length, TOTAL)
      assert.deepEqual(res.pluginInfo, {})
    })
})

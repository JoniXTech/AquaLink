// Stats frames as the node sends them, fed through the real message handler
// of a real Node. Covers the memory room NodeLink reports and the rule that a
// field a node stops sending does not keep its old value.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)

const GiB = 1024 ** 3
const MiB = 1024 ** 2

function makeNode() {
  const client = { id: '9', user: { id: '9' } }
  const aqua = new Aqua(client, [{ name: 'unused', host: 'x', port: 1 }], {
    send: () => {}
  })
  aqua.on('error', () => {})
  aqua.on('debug', () => {})
  return new Node(aqua, { name: 'alpha', host: 'alpha.test', port: 1 }, {})
}

const frame = (memory, extra = {}) =>
  JSON.stringify({
    op: 'stats',
    players: 3,
    playingPlayers: 1,
    uptime: 1000,
    memory,
    cpu: { cores: 4, systemLoad: 0.1, nodelinkLoad: 0.05 },
    ...extra
  })

const base = { free: 1, used: 2, allocated: 3, reservable: 4 }
const room = {
  rss: 3 * GiB,
  limit: 4 * GiB,
  available: GiB,
  limitSource: 'cgroup'
}

describe('node stats: memory room', () => {
  it('starts without the memory room fields', () => {
    const node = makeNode()
    assert.deepEqual(node.stats.memory, {
      free: 0,
      used: 0,
      allocated: 0,
      reservable: 0
    })
    assert.equal(node.statsUpdatedAt, 0)
  })

  it('keeps rss, limit, available and limitSource from a frame', () => {
    const node = makeNode()
    node._handleMessage(frame({ ...base, ...room }), false)
    assert.deepEqual(node.stats.memory, { ...base, ...room })
    assert.ok(node.statsUpdatedAt > 0)
  })

  it('leaves them undefined for a node that never sends them', () => {
    const node = makeNode()
    node._handleMessage(frame(base), false)
    assert.deepEqual(node.stats.memory, base)
    for (const key of Object.keys(room))
      assert.equal(key in node.stats.memory, false, key)
  })

  it('a later frame without them removes them', () => {
    const node = makeNode()
    node._handleMessage(frame({ ...base, ...room }), false)
    node._handleMessage(frame({ ...base, used: 5 }), false)
    assert.deepEqual(node.stats.memory, { ...base, used: 5 })
  })

  it('a later frame without memory at all removes them, keeps the rest', () => {
    const node = makeNode()
    node._handleMessage(frame({ ...base, ...room }), false)
    node._handleMessage(frame(undefined), false)
    assert.deepEqual(node.stats.memory, base)
  })

  it('drops only the fields a frame lacks, and follows changes', () => {
    const node = makeNode()
    node._handleMessage(frame({ ...base, ...room }), false)
    const next = { rss: 3 * GiB + 800 * MiB, available: 200 * MiB }
    node._handleMessage(frame({ ...base, ...next }), false)
    assert.deepEqual(node.stats.memory, { ...base, ...next })
  })

  it('ignores values of the wrong type', () => {
    const node = makeNode()
    const bad = { rss: '3', limit: null, available: NaN, limitSource: 7 }
    node._handleMessage(frame({ ...base, ...bad }), false)
    assert.deepEqual(node.stats.memory, base)
  })

  it('leaves the other stats as before', () => {
    const node = makeNode()
    node._handleMessage(
      frame({ ...base, ...room }, { capacity: { maxPlayingPlayers: 50 } }),
      false
    )
    const s = node.stats
    assert.equal(s.players, 3)
    assert.equal(s.playingPlayers, 1)
    assert.equal(s.uptime, 1000)
    assert.deepEqual(s.cpu, { cores: 4, systemLoad: 0.1, nodelinkLoad: 0.05 })
    assert.deepEqual(s.capacity, { maxPlayingPlayers: 50 })
    node._handleMessage(frame(base), false)
    assert.equal(s.capacity, undefined)
  })
})

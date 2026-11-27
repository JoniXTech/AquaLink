// A real Player/Queue on a scripted node that answers updatePlayer the way
// NodeLink does (replaced/stopped ends, TrackStart) and keeps the host's
// nextTrack, so a test can promote it as NodeLink would.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const Player = require(`${repo}/build/structures/Player.js`)
const Track = require(`${repo}/build/structures/Track.js`)

const mk = (id) =>
  new Track({ encoded: `enc-${id}`, info: { identifier: id, title: id, length: 200000 } })
const idOf = (enc) => enc?.slice(4)

/**
 * preload: 'head' (wavemusic today: the queue head) or 'loop' (the looping
 * track in track loop, the head otherwise).
 */
function setup({ preload = 'loop' } = {}) {
  const aqua = new EventEmitter()
  aqua.options = {}
  aqua.clientId = '9'
  aqua.promotionFallbacks = 0
  aqua.on('error', () => {})
  aqua._trace = () => {}
  const debug = []
  const node = { playing: null, next: null, position: 0, events: [], sends: [] }
  // The node's own view of the player, as its REST API gives it.
  node.gets = 0
  node.reply = null
  const rest = {
    getPlayer: async () => {
      node.gets++
      if (node.reply) await node.reply
      const encoded = node.playing
      return {
        track: encoded && { encoded, info: { identifier: idOf(encoded) } },
        state: { position: node.position, time: Date.now() }
      }
    }
  }
  const nodes = { rest, isNodelink: true, _emitDebug: (m) => debug.push(m) }
  const p = new Player(aqua, nodes, { guildId: '1' })
  p.connected = true
  p.voiceChannel = null
  const ev = (type, encoded, extra = {}) =>
    node.events.push({ type, track: { encoded, info: { identifier: idOf(encoded) } }, ...extra })
  p.updatePlayer = async (data) => {
    if ('track' in data) {
      const old = node.playing
      const enc = data.track.encoded
      node.sends.push(idOf(enc) ?? 'stop')
      if (enc == null) {
        if (old) ev('TrackEndEvent', old, { reason: 'stopped' })
        node.playing = null
      } else {
        if (old) ev('TrackEndEvent', old, { reason: 'replaced' })
        node.playing = enc
        node.position = data.position || 0
        ev('TrackStartEvent', enc)
      }
    }
    if ('nextTrack' in data) node.next = data.nextTrack?.encoded ?? null
    return {}
  }
  const starts = []
  // The host's track-start work: announce, then preload what comes next.
  aqua.on('trackStart', (player, track) => {
    starts.push(track.identifier)
    const want =
      preload === 'loop' && player.loop === 1 ? player.current : player.queue.first
    void player.updatePlayer({ nextTrack: want?.track ? { encoded: want.track } : null })
  })
  let queueEnds = 0
  aqua.on('queueEnd', () => queueEnds++)

  const one = async () => {
    await new Promise((r) => setImmediate(r))
    const e = node.events.shift()
    if (e) await p._handleEvent(e)
    return !!e
  }
  const flush = async () => {
    for (let i = 0; i < 100; i++) if (!(await one())) return
  }
  const finish = async () => {
    const enc = node.playing
    node.playing = null
    ev('TrackEndEvent', enc, { reason: 'finished' })
    await flush()
  }
  /** NodeLink's switch to the preloaded track (or `other`), end then start. */
  const promote = async (
    reason,
    { other = null, start = true, between = null, at = 0 } = {}
  ) => {
    const enc = node.playing
    const into = other ? `enc-${other}` : node.next
    assert.ok(into, 'nothing preloaded to promote')
    node.next = null
    node.playing = into
    node.position = at
    ev('TrackEndEvent', enc, { reason })
    if (start) ev('TrackStartEvent', into)
    await one()
    if (between) await between()
    await flush()
  }
  const hist = () => p.previousTracks.toArray().map((t) => t.identifier).join(',')
  return {
    p, aqua, node, starts, debug, flush, finish, promote, hist,
    queueEnds: () => queueEnds,
    queue: () => p.queue.toArray().map((t) => t.identifier).join(',')
  }
}

async function start(t, ...ids) {
  t.p.queue.add(...ids.map(mk))
  await t.p.play()
  await t.flush()
}

module.exports = { Player, Track, mk, idOf, setup, start }

// A voice socket lost on the node, from the drop until voice is back, on fake
// timers. Real Aqua, Node, Rest, Player and Connection; the node's REST
// answers and Discord's gateway are simulated the way NodeLink and Discord
// behave: a resume to a live server comes back in 0.2 s, one to a dead server
// hangs, an unchanged voice PATCH does not restart a handshake, and a join to
// the channel the bot is already in brings no new voice server.
const { describe, it, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)

const HANDSHAKE_MS = 150
const realRandom = Math.random

afterEach(() => {
  mock.timers.reset()
  Math.random = realRandom
})

// Lets every promise that is ready run; setImmediate is not mocked.
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
}

function setup({
  random = 0,
  sameChannelServer = false,
  gatewayMs = 100
} = {}) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1e12 })
  Math.random = () => random
  const ops = []
  const patches = []
  const events = []
  const guilds = new Map()
  const aqua = new Aqua(
    { id: '9', user: { id: '9' } },
    [{ name: 'unused', host: 'x', port: 1 }],
    { send: ({ d }) => discord(d) }
  )
  aqua.clientId = '9'
  aqua.initiated = true
  aqua.on('error', () => {})
  aqua.on('debug', () => {})
  aqua.on('playerReconnect', (p, data) =>
    events.push({ guildId: p.guildId, at: Date.now(), ...data })
  )
  let closed = 0
  aqua.on('socketClosed', () => closed++)

  const node = new Node(
    aqua,
    { name: 'alpha', host: 'alpha.test', port: 1, auth: 'x' },
    aqua.options
  )
  node.players = new Set()
  node.connected = true
  node.sessionId = 's'
  node.rest.setSessionId('s')
  node.rest._limiter = { run: (_lane, fn) => fn() }
  aqua.nodeMap.set('alpha', node)

  // Discord: which channel the bot is in, and the server it hands out.
  function discord(d) {
    const g = guilds.get(d.guild_id)
    ops.push({ guildId: d.guild_id, at: Date.now(), channel: d.channel_id })
    const fresh = !!d.channel_id && (!g.channel || sameChannelServer)
    g.channel = d.channel_id
    setTimeout(() => {
      aqua.updateVoiceState({
        t: 'VOICE_STATE_UPDATE',
        d: {
          guild_id: d.guild_id,
          user_id: '9',
          session_id: 'sess',
          channel_id: d.channel_id
        }
      })
      if (!fresh) return
      g.server++
      aqua.updateVoiceState({
        t: 'VOICE_SERVER_UPDATE',
        d: {
          guild_id: d.guild_id,
          token: `tok-${g.server}`,
          endpoint: `c-abc0${g.server}.discord.media`
        }
      })
    }, gatewayMs)
  }

  const player = (id) => aqua.players.get(id)
  const update = (id, connected) => {
    guilds.get(id).connected = connected
    player(id)?.emit('playerUpdate', {
      state: { connected, position: 0, time: Date.now(), ping: 1 }
    })
  }
  const reconnecting = (id) =>
    player(id)?.emit('event', {
      type: 'PlayerReconnectingEvent',
      guildId: id
    })
  const shake = (id) => {
    const g = guilds.get(id)
    const mine = (g.attempt = {})
    if (g.dead.has(g.voice.endpoint)) return
    setTimeout(() => {
      if (g.attempt === mine) update(id, true)
    }, g.handshakeMs)
  }

  node.rest._send = async (method, path, payload) => {
    const id = /\/players\/(\d+)/.exec(path)?.[1]
    const g = guilds.get(id)
    const body = typeof payload === 'string' ? JSON.parse(payload) : payload
    if (method === 'GET') {
      if (g.rest === 'down') throw new Error('socket hang up')
      return { voice: g.voice, state: { connected: g.connected } }
    }
    if (body?.voice) {
      patches.push({ guildId: id, at: Date.now(), voice: body.voice })
      const changed =
        body.voice.token !== g.voice?.token ||
        body.voice.endpoint !== g.voice?.endpoint
      g.voice = body.voice
      if (changed) {
        // With a track loaded NodeLink reports this connect as well.
        if (g.playing) reconnecting(id)
        shake(id)
      }
    }
    return {}
  }

  const advance = async (ms) => {
    for (let left = ms; left > 0; left -= 50) {
      mock.timers.tick(Math.min(50, left))
      await settle()
    }
  }
  // Joined, connected and playing for long enough that the credentials are
  // older than aqualink's own staleness limit, as in any real session.
  const join = async (id) => {
    guilds.set(id, {
      channel: null,
      server: 0,
      voice: null,
      connected: false,
      playing: false,
      dead: new Set(),
      handshakeMs: HANDSHAKE_MS
    })
    const p = aqua.createConnection({ guildId: id, voiceChannel: 'v' })
    await advance(4000)
    assert.equal(p.connected, true, 'the join did not connect')
    guilds.get(id).playing = true
    return p
  }
  const ready = async (...ids) => {
    for (const id of ids) await join(id)
    await advance(120000)
    ops.length = patches.length = events.length = 0
  }
  // The voice socket drops with a 1006: the node says only that it is
  // reconnecting, and resumes on the server it has.
  const drop = (id, { serverDead }) => {
    const g = guilds.get(id)
    if (serverDead) g.dead.add(g.voice.endpoint)
    reconnecting(id)
    update(id, false)
    shake(id)
  }
  // A close the node leaves to the client.
  const close = (id, code) => {
    guilds.get(id).attempt = {}
    player(id).emit('event', {
      type: 'WebSocketClosedEvent',
      guildId: id,
      code,
      reason: 'x',
      byRemote: true
    })
    update(id, false)
  }
  // Advances until the player is connected; how long that took.
  const recovered = async (id, limit = 120000) => {
    const start = Date.now()
    while (!guilds.get(id).connected && Date.now() - start < limit)
      await advance(50)
    return Date.now() - start
  }
  const channels = (id) =>
    ops.filter((o) => o.guildId === id).map((o) => o.channel)
  return {
    aqua, guilds, ops, patches, events, player, ready, advance, drop, close,
    recovered, channels, reconnecting, update, closed: () => closed
  }
}

describe('the node reconnects a dropped voice socket', () => {
  for (const random of [0, 0.999]) {
    it(`a dead voice server is left in under 8 s (random ${random})`, async () => {
      const t = setup({ random })
      await t.ready('1')
      const p = t.player('1')
      t.drop('1', { serverDead: true })
      const ms = await t.recovered('1')
      assert.ok(ms < 8000, `took ${ms} ms`)
      assert.equal(t.player('1'), p)
      assert.deepEqual(t.channels('1'), [null, 'v'])
      assert.equal(t.patches.length, 1, 'only the new credentials go out')
      assert.equal(t.patches[0].voice.endpoint, 'c-abc02.discord.media')
      assert.deepEqual(
        t.events.filter((e) => e.reason).map((e) => [e.reason, e.cause]),
        [['leave_rejoin', 'node_stalled']]
      )
      await t.advance(60000)
      assert.deepEqual(t.channels('1'), [null, 'v'])
      assert.equal(p.voiceRejoining, false)
    })
  }

  it('a resume that works is left alone', async () => {
    const t = setup()
    await t.ready('1')
    t.drop('1', { serverDead: false })
    assert.ok((await t.recovered('1')) <= 250)
    await t.advance(60000)
    assert.deepEqual(t.ops, [])
    assert.deepEqual(t.patches, [])
    assert.deepEqual(t.events.map((e) => e.resuming), [true])
  })

  it('a paused player, which gets no playerUpdate, is asked about', async () => {
    const t = setup()
    await t.ready('1')
    const g = t.guilds.get('1')
    t.reconnecting('1')
    g.connected = true
    await t.advance(60000)
    assert.deepEqual(t.ops, [])
    assert.equal(t.player('1').connected, true)
  })

  it('repeated reconnecting events do not push the check back', async () => {
    const t = setup()
    await t.ready('1')
    t.drop('1', { serverDead: true })
    for (let i = 0; i < 4; i++) {
      await t.advance(1200)
      t.reconnecting('1')
    }
    await t.advance(300)
    assert.equal(t.ops[0]?.channel, null)
  })

  it('new credentials during the wait get their own time', async () => {
    const t = setup({ random: 0.999 })
    await t.ready('1')
    const g = t.guilds.get('1')
    g.handshakeMs = 1000
    t.drop('1', { serverDead: true })
    await t.advance(1800)
    t.aqua.updateVoiceState({
      t: 'VOICE_SERVER_UPDATE',
      d: { guild_id: '1', token: 'pushed', endpoint: 'c-abc09.discord.media' }
    })
    await t.recovered('1')
    await t.advance(10000)
    assert.deepEqual(t.ops, [])
    assert.equal(g.voice.token, 'pushed')
  })

  it('a node that cannot answer costs no leave and is still moved off', async () => {
    const t = setup()
    await t.ready('1')
    const target = { name: 'beta', isUsable: true }
    const moves = []
    t.aqua.selectNode = () => target
    t.aqua.movePlayerToNode = async (...args) =>
      void moves.push([...args, Date.now() - start])
    t.guilds.get('1').rest = 'down'
    const start = Date.now()
    t.drop('1', { serverDead: true })
    for (let i = 0; i < 5; i++) {
      await t.advance(14000)
      t.reconnecting('1')
    }
    assert.deepEqual(t.ops, [])
    assert.equal(t.player('1').destroyed, false)
    assert.equal(moves.length, 1)
    assert.deepEqual(moves[0].slice(0, 3), ['1', target, 'node_unreachable'])
    // Two full deadlines: the early look does not count as one.
    assert.ok(moves[0][3] >= 60000, `moved after ${moves[0][3]} ms`)
  })

  it('a bot out of its channel is left to the disconnect grace', async () => {
    const t = setup()
    await t.ready('1')
    t.drop('1', { serverDead: true })
    t.aqua.updateVoiceState({
      t: 'VOICE_STATE_UPDATE',
      d: { guild_id: '1', user_id: '9', session_id: 'sess', channel_id: null }
    })
    await t.advance(10000)
    assert.deepEqual(t.ops, [])
    assert.equal(t.closed(), 0)
  })

  it('an adopted player handing its voice over is not hurried', async () => {
    const t = setup()
    await t.ready('1')
    t.player('1')._beginAdoptGuard()
    t.drop('1', { serverDead: true })
    await t.advance(10000)
    assert.deepEqual(t.ops, [])
  })

  it('leaves early once per outage and ends no sooner than before', async () => {
    const t = setup()
    await t.ready('1')
    const g = t.guilds.get('1')
    for (let i = 1; i < 20; i++) g.dead.add(`c-abc0${i}.discord.media`)
    t.drop('1', { serverDead: true })
    await t.advance(30000)
    assert.deepEqual(t.channels('1'), [null, 'v'])
    await t.advance(60000)
    assert.equal(t.closed(), 0, 'ended within 90 s')
    await t.advance(30000)
    assert.equal(t.closed(), 1)
  })

  it('a storm is spread over 3 s at two gateway sends a guild', async () => {
    const t = setup()
    const ids = Array.from({ length: 60 }, (_, i) => String(i + 1))
    await t.ready(...ids)
    Math.random = realRandom
    const start = Date.now()
    for (const id of ids) t.drop(id, { serverDead: true })
    await t.advance(8000)
    for (const id of ids) assert.equal(t.guilds.get(id).connected, true)
    assert.equal(t.ops.length, ids.length * 2)
    const leaves = t.ops.filter((o) => !o.channel).map((o) => o.at - start)
    assert.ok(Math.min(...leaves) >= 2000)
    assert.ok(Math.max(...leaves) <= 5100)
    assert.ok(Math.max(...leaves) - Math.min(...leaves) > 1500, 'one burst')
  })
})

describe('a close the node leaves to the client', () => {
  for (const code of [4006, 4009]) {
    for (const random of [0, 0.999]) {
      it(`${code} is back in under 8 s (random ${random})`, async () => {
        const t = setup({ random })
        await t.ready('1')
        t.close('1', code)
        const ms = await t.recovered('1')
        assert.ok(ms < 8000, `took ${ms} ms`)
        assert.deepEqual(t.channels('1'), ['v', null, 'v'])
        assert.equal(t.patches.length, 1)
        assert.deepEqual(
          t.events
            .filter((e) => e.reason)
            .map((e) => [e.reason, e.code, e.cause]),
          [
            ['socket_closed', code, undefined],
            ['leave_rejoin', null, 'no_credentials']
          ]
        )
      })
    }
  }

  it('4006 stays in the channel when the join brings a server', async () => {
    const t = setup({ sameChannelServer: true })
    await t.ready('1')
    t.close('1', 4006)
    assert.ok((await t.recovered('1')) < 3000)
    await t.advance(60000)
    assert.deepEqual(t.channels('1'), ['v'])
  })

  for (const code of [1001, 4015]) {
    it(`${code} is the node's to resume`, async () => {
      const t = setup()
      await t.ready('1')
      t.close('1', code)
      t.drop('1', { serverDead: false })
      assert.ok((await t.recovered('1')) <= 250)
      await t.advance(60000)
      assert.deepEqual(t.ops, [])
      assert.deepEqual(t.patches, [])
    })
  }

  // The leave goes out at 2 s and is confirmed at 3.5 s; the close's own
  // grace ends in between.
  it('a close acted on while a leave is out does not cancel it', async () => {
    const t = setup({ random: 0.999, gatewayMs: 1500 })
    await t.ready('1')
    const p = t.player('1')
    // A move to no channel is what makes a host end its player.
    const moves = []
    t.aqua.on('playerMove', (_p, _from, to) => moves.push(to))
    t.drop('1', { serverDead: true })
    await t.advance(500)
    t.close('1', 4006)
    const ms = await t.recovered('1')
    assert.ok(ms < 8000, `took ${ms} ms`)
    await t.advance(30000)
    assert.deepEqual(t.channels('1'), [null, 'v'])
    assert.equal(p.destroyed, false)
    assert.deepEqual(moves, [])
    assert.equal(t.guilds.get('1').connected, true)
  })
})

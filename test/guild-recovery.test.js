// Guild recovery: admission before a player is retired, deferred guilds when
// nothing can take them, one outcome per guild. Real Aqua, Node, Rest,
// AquaRecovery and Player; each node's HTTP send and socket are stubbed, so
// link graces, gates, guild locks and the broken-player snapshot run as in
// production.
const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const repo = process.env.AQUALINK || path.join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)
const Track = require(`${repo}/build/structures/Track.js`)
const AquaRecovery = require(`${repo}/build/structures/AquaRecovery.js`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const GRACE = 40
const TRANSFER = 150
const QUEUED = 3

const defaults = { retry: AquaRecovery.DEFERRED_RETRY_MS }
afterEach(() => {
  AquaRecovery.DEFERRED_RETRY_MS = defaults.retry
})

const track = (id) =>
  new Track(
    {
      encoded: `enc-${id}`,
      info: { identifier: id, title: id, length: 200000, uri: `u:${id}` }
    },
    null,
    null
  )

function setup(failoverOptions = {}) {
  AquaRecovery.DEFERRED_RETRY_MS = 40
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqua-recovery-'))
  const discord = []
  const client = { id: '9', user: { id: '9' } }
  const aqua = new Aqua(client, [{ name: 'unused', host: 'x', port: 1 }], {
    send: (packet) => discord.push(packet),
    persistTracks: 'full',
    autoResume: false,
    brokenPlayerStorePath: path.join(dir, 'broken.jsonl'),
    failoverOptions: {
      linkGraceMs: GRACE,
      cooldownTime: 0,
      retryDelay: 10,
      transferTimeoutMs: TRANSFER,
      ...failoverOptions
    }
  })
  aqua.clientId = '9'
  aqua.initiated = true
  // What init() binds: the snapshot on a disconnect, the rebuild on ready.
  aqua._bindEventHandlers()
  aqua.on('error', () => {})
  aqua.on('debug', () => {})

  // Every request any node got: { node, method, guildId, body }
  const sent = []
  const nodes = {}
  // mode: 'ok' answers; 'refuse' answers 503 at once; 'hang' never answers
  // (the request ends on its own timeout or when it is aborted).
  function addNode(name, score, { mode = 'ok' } = {}) {
    const node = new Node(
      aqua,
      { name, host: `${name}.test`, port: 1, auth: 'x' },
      aqua.options
    )
    node.players = new Set()
    node.connected = true
    node.sessionId = `s-${name}`
    node.rest.setSessionId(node.sessionId)
    node.mode = mode
    node.rest._send = async (method, p, payload, signal, timeout) => {
      sent.push({
        node: name,
        method,
        guildId: /\/players\/(\d+)/.exec(p)?.[1],
        body: typeof payload === 'string' ? JSON.parse(payload) : payload
      })
      if (node.mode === 'refuse') {
        const error = new Error('Service Unavailable')
        error.statusCode = 503
        throw error
      }
      if (node.delay) await sleep(node.delay)
      if (node.mode === 'hang') {
        await new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('timeout')), timeout)
          t.unref()
          signal?.addEventListener('abort', () => {
            clearTimeout(t)
            const e = new Error('aborted')
            e.name = 'AbortError'
            reject(e)
          })
        })
      }
      return {}
    }
    node.rest._limiter = { run: (_lane, fn) => fn(), clear: () => {} }
    node.connect = async () => {}
    aqua.nodeMap.set(name, node)
    aqua._failoverState[name] = {
      connected: true,
      failoverInProgress: false,
      attempts: 0,
      lastAttempt: 0
    }
    node._score = score
    nodes[name] = node
    return node
  }
  aqua.scoreNode = (node, o) => node._score + (o?.extraPlayers || 0) * 0.001

  // Players with a live voice connection, a current track and a queue.
  const originals = new Map()
  function addPlayers(node, from, to, { voice = true } = {}) {
    for (let i = from; i <= to; i++) {
      const id = String(i)
      const p = aqua.createPlayer(node, {
        guildId: id,
        voiceChannel: 'v',
        textChannel: 't',
        resuming: true
      })
      p.connected = true
      if (voice) {
        p.connection.sessionId = `sess-${id}`
        p.connection.endpoint = 'c-abc01.discord.media'
        p.connection.token = `tok-${id}`
        p.connection.channelId = 'v'
        p.connection._lastVoiceDataUpdate = Date.now()
      }
      p.current = track(`${id}-now`)
      p.playing = true
      p.position = 1000 * i
      p._quietly(() => {
        for (let q = 0; q < QUEUED; q++) p.queue.add(track(`${id}-q${q}`))
      })
      originals.set(id, p)
    }
  }

  const started = []
  const completed = []
  const outcomes = []
  aqua.on('nodeFailover', (n) => started.push(n.name))
  aqua.on('nodeFailoverComplete', (n, ok, failed, failures, deferred) =>
    completed.push({ node: n.name, ok, failed, failures, deferred })
  )
  aqua.on('guildRecovery', (guildId, info) =>
    outcomes.push({ guildId, ...info })
  )
  const created = []
  aqua.on('playerCreate', (p) =>
    created.push({ node: p.nodes.name, guildId: p.guildId })
  )

  const drop = (node) => {
    node.connected = false
    node._holdLink()
  }
  // Down for good: no grace, its players are moved now.
  const kill = (node) => {
    node.connected = false
    node._moveLinkPlayers('node_down')
  }
  const resume = async (node, resumed = true) => {
    node.connected = true
    await node._handleReady({ sessionId: node.sessionId, resumed })
  }
  // The joins of the players a test set up are not the recovery's.
  const begin = async () => {
    await sleep(20)
    discord.length = 0
  }
  const until = async (cond, ms = 3000) => {
    const end = Date.now() + ms
    while (!cond()) {
      if (Date.now() > end) return false
      await sleep(5)
    }
    return true
  }
  const live = () =>
    Array.from(aqua.players.values()).filter((p) => !p.destroyed)
  const placement = () => {
    const by = {}
    for (const p of live()) by[p.nodes.name] = (by[p.nodes.name] || 0) + 1
    return by
  }
  // One live player per guild, held by its node and no other, with the
  // queue it had: nothing doubled, nothing lost.
  const assertSingleOwners = () => {
    for (const [id] of originals) {
      const p = aqua.players.get(id)
      assert.ok(p && !p.destroyed, `guild ${id} has no live player`)
      assert.equal(p.current?.info?.identifier, `${id}-now`, `guild ${id}`)
      assert.deepEqual(
        p.queue.toArray().map((t) => t.info.identifier),
        Array.from({ length: QUEUED }, (_, q) => `${id}-q${q}`),
        `guild ${id} queue`
      )
      for (const n of Object.values(nodes)) {
        const held = Array.from(n.players).filter(
          (x) => !x.destroyed && x.guildId === id
        )
        const want = n === p.nodes ? 1 : 0
        assert.equal(held.length, want, `guild ${id} on ${n.name}`)
      }
    }
  }
  // Joins sent to Discord, once its queue has been flushed.
  const joins = async (guildId) => {
    await aqua.flushVoiceState()
    return discord.filter((d) => d?.op === 4 && d.d?.guild_id === guildId)
      .length
  }
  const voicePatches = (node, guildId) =>
    sent.filter(
      (s) =>
        s.node === node &&
        s.method === 'PATCH' &&
        s.body?.voice &&
        (!guildId || s.guildId === guildId)
    ).length
  const outcomeOf = (guildId) => outcomes.filter((o) => o.guildId === guildId)
  return {
    aqua,
    nodes,
    sent,
    discord,
    started,
    completed,
    outcomes,
    created,
    originals,
    addNode,
    addPlayers,
    begin,
    drop,
    kill,
    resume,
    until,
    live,
    placement,
    assertSingleOwners,
    joins,
    voicePatches,
    outcomeOf
  }
}

describe('two correlated failed nodes', () => {
  it('nothing left to take them: every guild deferred, explicitly, then moved once a node is up', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    const gamma = t.addNode('gamma', 2)
    gamma.connected = false
    t.addPlayers(alpha, 1, 4)
    t.addPlayers(beta, 11, 14)
    await t.begin()
    t.kill(alpha)
    t.kill(beta)
    assert.ok(await t.until(() => t.completed.length >= 2))
    const byNode = Object.fromEntries(t.completed.map((c) => [c.node, c]))
    assert.deepEqual(byNode.alpha.deferred.sort(), ['1', '2', '3', '4'])
    assert.deepEqual(byNode.beta.deferred.sort(), ['11', '12', '13', '14'])
    assert.equal(byNode.alpha.ok + byNode.beta.ok, 0)
    assert.deepEqual(t.started.sort(), ['alpha', 'beta'])
    // Untouched: the same objects, still held where they were.
    for (const [id, p] of t.originals) {
      assert.equal(t.aqua.players.get(id), p)
      assert.equal(p.destroyed, false)
    }
    assert.equal(t.discord.length, 0)
    assert.equal(t.outcomes.length, 0)
    // A retry with nowhere to go is silent.
    await sleep(150)
    assert.equal(t.completed.length, 2)

    gamma.connected = true
    assert.ok(await t.until(() => t.outcomes.length >= 8))
    assert.deepEqual(t.placement(), { gamma: 8 })
    t.assertSingleOwners()
    for (const [id] of t.originals) {
      assert.deepEqual(
        t.outcomeOf(id).map((o) => [o.outcome, o.to]),
        [['moved', 'gamma']]
      )
      assert.equal(await t.joins(id), 1, `joins for ${id}`)
    }
  })

  it('one still looks up but its REST hangs: the guilds go elsewhere, nothing lands on it', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1, { mode: 'hang' })
    t.addNode('gamma', 2)
    t.addPlayers(alpha, 1, 6)
    await t.begin()
    const t0 = Date.now()
    t.kill(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 6))
    assert.deepEqual(t.placement(), { gamma: 6 })
    t.assertSingleOwners()
    assert.deepEqual(
      t.created.filter((c) => c.node === 'beta'),
      [],
      'a player was built on the hanging node'
    )
    assert.equal(t.voicePatches('beta'), 0)
    for (const [id] of t.originals) assert.equal(await t.joins(id), 1)
    // Bounded by the transfer deadline, not by REST's own 30 s.
    assert.ok(Date.now() - t0 < TRANSFER * 4, `took ${Date.now() - t0} ms`)
    // Then beta is found down too: nothing of alpha's to move off it.
    t.kill(beta)
    await sleep(50)
    assert.deepEqual(t.placement(), { gamma: 6 })
    assert.equal(t.outcomes.length, 6)
  })
})

describe('a target that fails mid-transfer', () => {
  for (const mode of ['refuse', 'hang']) {
    it(`${mode}s: the old player is never retired, the guild waits, then moves`, async () => {
      const t = setup()
      const alpha = t.addNode('alpha', 0)
      const beta = t.addNode('beta', 1, { mode })
      t.addPlayers(alpha, 1, 3)
      await t.begin()
      const t0 = Date.now()
      t.kill(alpha)
      assert.ok(await t.until(() => t.completed.length >= 1))
      const took = Date.now() - t0
      assert.deepEqual(t.completed[0].deferred.sort(), ['1', '2', '3'])
      assert.equal(t.completed[0].failed, 0)
      if (mode === 'refuse') assert.ok(took < TRANSFER, `took ${took} ms`)
      else assert.ok(took >= TRANSFER, `took ${took} ms`)
      for (const [id, p] of t.originals) {
        assert.equal(t.aqua.players.get(id), p)
        assert.equal(p.destroyed, false)
        assert.equal(await t.joins(id), 0)
      }
      assert.deepEqual(t.created.filter((c) => c.node === 'beta'), [])
      assert.equal(t.voicePatches('beta'), 0)
      assert.equal(t.outcomes.length, 0)

      // Back, and slow enough that a move's first join is flushed before
      // its restore plays: still one join per guild.
      beta.mode = 'ok'
      beta.delay = 20
      assert.ok(await t.until(() => t.outcomes.length >= 3))
      assert.deepEqual(t.placement(), { beta: 3 })
      t.assertSingleOwners()
      for (const [id] of t.originals) {
        assert.deepEqual(t.outcomeOf(id).map((o) => o.outcome), ['moved'])
        assert.equal(await t.joins(id), 1)
        assert.equal(t.voicePatches('beta', id), 1)
      }
    })
  }

  it('a request of the guild still hangs there: the deadline holds all the same', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1, { mode: 'hang' })
    t.addPlayers(alpha, 1, 1)
    await t.begin()
    // Ahead of the transfer in the guild's queue there, on REST's own 30 s.
    beta.rest.destroyPlayer('1').catch(() => {})
    const t0 = Date.now()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.ok(Date.now() - t0 < TRANSFER * 3, `took ${Date.now() - t0} ms`)
    assert.deepEqual(t.completed[0].deferred, ['1'])
    assert.equal(t.aqua.players.get('1'), t.originals.get('1'))
  })

  it('accepted, then its link breaks during the restore, nowhere else: rolled back, resumes with the old node', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    const before = t.originals.get('1')
    // Its restore is slow, and the link breaks once the new player's join
    // has gone to Discord: the copy put back must not join again.
    beta.delay = 30
    t.aqua.on('playerCreate', (p) => {
      if (p.nodes === beta)
        t.aqua.flushVoiceState(p.guildId).then(() => t.drop(beta))
    })
    await t.begin()
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.completed[0].deferred, ['1'])
    assert.equal(t.completed[0].failed, 0)
    const back = t.aqua.players.get('1')
    assert.notEqual(back, before)
    assert.equal(back.nodes, alpha)
    assert.equal(back.position, before.position)
    t.assertSingleOwners()
    assert.equal(t.outcomes.length, 0)
    assert.equal(await t.joins('1'), 1)
    await t.resume(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    assert.deepEqual(
      t.outcomeOf('1').map((o) => [o.outcome, o.to]),
      [['resumed', 'alpha']]
    )
    // alpha's copy is the player again: not deleted. beta's goes on its resume.
    assert.ok(!t.sent.some((s) => s.node === 'alpha' && s.method === 'DELETE'))
    await t.resume(beta)
    await sleep(20)
    assert.ok(t.sent.some((s) => s.node === 'beta' && s.method === 'DELETE'))
    t.assertSingleOwners()
  })
})

describe('admission', () => {
  it('is asked before the old player is retired, and can defer', async () => {
    const seen = []
    let room = false
    const t = setup({
      admit: (req) => {
        const p = t.aqua.players.get(req.guildId)
        seen.push({
          guildId: req.guildId,
          from: req.from.name,
          candidates: req.candidates.map((n) => n.name),
          live: p === t.originals.get(req.guildId) && !p.destroyed,
          on: p.nodes.name
        })
        return room ? req.candidates[0] : null
      }
    })
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 2)
    t.addNode('gamma', 1)
    t.addPlayers(alpha, 1, 2)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.completed[0].deferred.sort(), ['1', '2'])
    assert.ok(seen.length >= 2)
    for (const s of seen) {
      assert.equal(s.live, true)
      assert.equal(s.on, 'alpha')
      assert.equal(s.from, 'alpha')
      assert.deepEqual(s.candidates, ['gamma', 'beta'])
    }
    assert.deepEqual(t.created.filter((c) => c.node !== 'alpha'), [])
    room = true
    assert.ok(await t.until(() => t.outcomes.length >= 2))
    assert.deepEqual(t.placement(), { gamma: 2 })
    t.assertSingleOwners()
  })

  it('an answer that never comes is aborted at admitTimeoutMs: the guild waits', async () => {
    const signals = []
    const t = setup({
      admitTimeoutMs: 60,
      admit: (req) => {
        signals.push(req.signal)
        return new Promise(() => {})
      }
    })
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.completed[0].deferred, ['1'])
    assert.equal(signals[0].aborted, true)
    assert.equal(t.aqua.players.get('1'), t.originals.get('1'))
  })

  it('the host ends the player while it waits: aborted, cancelled, nothing built', async () => {
    let signal = null
    const t = setup({
      admit: (req) => {
        signal = req.signal
        return new Promise(() => {})
      }
    })
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => signal))
    t.originals.get('1').destroy()
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    assert.equal(signal.aborted, true)
    assert.deepEqual(t.outcomeOf('1').map((o) => o.outcome), ['cancelled'])
    assert.deepEqual(t.created.filter((c) => c.node !== 'alpha'), [])
  })

  it('capacity counts admitted guilds before they are built', async () => {
    const t = setup({ capacity: (node) => (node.name === 'beta' ? 5 : null) })
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 23)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.equal(t.completed[0].ok, 5)
    assert.equal(t.completed[0].deferred.length, 18)
    assert.deepEqual(t.placement(), { beta: 5, alpha: 18 })
  })
})

describe('the old node comes back', () => {
  it('resumed: deferred guilds carry on there, nothing rebuilt, no voice join', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    t.addPlayers(alpha, 1, 3)
    await t.begin()
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.completed[0].deferred.sort(), ['1', '2', '3'])
    await t.resume(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 3))
    for (const [id, p] of t.originals) {
      assert.equal(t.aqua.players.get(id), p)
      assert.deepEqual(
        t.outcomeOf(id).map((o) => [o.outcome, o.from, o.to]),
        [['resumed', 'alpha', 'alpha']]
      )
      assert.equal(await t.joins(id), 0)
    }
    t.assertSingleOwners()
  })

  it('on a new session after the snapshot TTL: every guild rebuilt there once', async () => {
    const t = setup()
    t.aqua._recovery.BROKEN_PLAYER_TTL = 30
    const alpha = t.addNode('alpha', 0)
    t.addPlayers(alpha, 1, 3)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    await sleep(60)
    t.aqua._performCleanup()
    await t.resume(alpha, false)
    assert.ok(await t.until(() => t.outcomes.length >= 3))
    await sleep(30)
    t.assertSingleOwners()
    for (const [id, p] of t.originals) {
      const now = t.aqua.players.get(id)
      assert.notEqual(now, p)
      assert.equal(now.nodes, alpha)
      assert.deepEqual(t.outcomeOf(id).map((o) => o.outcome), ['rebuilt'])
      assert.equal(await t.joins(id), 1, `joins for ${id}`)
    }
  })

  it('on a new session while its round still waits on a hanging target: rebuilt, not cancelled', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1, { mode: 'hang' })
    t.addPlayers(alpha, 1, 3)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.sent.some((s) => s.node === 'beta')))
    await t.resume(alpha, false)
    assert.ok(await t.until(() => t.outcomes.length >= 3))
    await sleep(30)
    t.assertSingleOwners()
    assert.deepEqual(t.placement(), { alpha: 3 })
    for (const [id] of t.originals) {
      assert.deepEqual(t.outcomeOf(id).map((o) => o.outcome), ['rebuilt'])
      assert.equal(await t.joins(id), 1, `joins for ${id}`)
    }
    assert.deepEqual(t.created.filter((c) => c.node === 'beta'), [])
  })

  it('a node comes up after the snapshot TTL: deferred guilds still move, with their state', async () => {
    const t = setup()
    t.aqua._recovery.BROKEN_PLAYER_TTL = 30
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    beta.connected = false
    t.addPlayers(alpha, 1, 3)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    await sleep(60)
    t.aqua._performCleanup()
    beta.connected = true
    assert.ok(await t.until(() => t.outcomes.length >= 3))
    assert.deepEqual(t.placement(), { beta: 3 })
    t.assertSingleOwners()
    for (const [id, p] of t.originals)
      assert.equal(t.aqua.players.get(id).position >= p.position, true)
  })
})

describe('lost voice', () => {
  it('no voice credentials: moved, joins fresh once, nothing bootstrapped', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1, { voice: false })
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    assert.deepEqual(t.outcomeOf('1').map((o) => o.outcome), ['moved'])
    assert.equal(await t.joins('1'), 1)
    assert.equal(t.voicePatches('beta', '1'), 0)
    t.assertSingleOwners()
  })

  it('no voice channel any more: not moved, failed, no player built', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 2)
    t.originals.get('2').voiceChannel = null
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 2))
    assert.deepEqual(t.outcomeOf('1').map((o) => o.outcome), ['moved'])
    assert.deepEqual(t.outcomeOf('2').map((o) => o.outcome), ['failed'])
    assert.deepEqual(
      t.created.filter((c) => c.guildId === '2' && c.node !== 'alpha'),
      []
    )
    assert.equal(t.completed[0].failed, 1)
  })
})

describe('races with the failed node and the host', () => {
  it('an idle guild accepted while the node comes back on a new session: its queue is not added twice', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    const p0 = t.originals.get('1')
    p0.current = null
    p0.playing = false
    // beta's acceptance waits until alpha's new session has taken its
    // snapshot, which still holds the guild.
    let release
    const gate = new Promise((r) => (release = r))
    const send = beta.rest._send
    let held = false
    beta.rest._send = async (...args) => {
      if (!held && args[0] === 'PATCH') {
        held = true
        await gate
      }
      return send(...args)
    }
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => held))
    const ready = t.resume(alpha, false)
    release()
    await ready
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    await sleep(100)
    const live = t.live().filter((p) => p.guildId === '1')
    assert.equal(live.length, 1)
    assert.deepEqual(
      live[0].queue.toArray().map((x) => x.info.identifier),
      ['1-q0', '1-q1', '1-q2']
    )
    assert.ok(t.voicePatches('beta', '1') <= 1)
  })

  it('rolled back onto a node that came back on a new session: rebuilt there for real', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    beta.delay = 30
    let fired = false
    t.aqua.on('playerCreate', (p) => {
      if (p.nodes !== beta || fired) return
      fired = true
      t.resume(alpha, false).then(() => t.drop(beta))
    })
    await t.begin()
    const before = t.sent.length
    t.kill(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    await sleep(50)
    assert.deepEqual(
      t.outcomeOf('1').map((o) => [o.outcome, o.to]),
      [['rebuilt', 'alpha']]
    )
    const p = t.aqua.players.get('1')
    assert.equal(p.nodes, alpha)
    // The new session was told about the guild.
    const toAlpha = t.sent
      .slice(before)
      .filter((s) => s.node === 'alpha' && s.guildId === '1')
    assert.ok(toAlpha.some((s) => s.method === 'PATCH'))
    t.assertSingleOwners()
  })

  it('a rolled-back copy sends its voice again when the node resumes', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    t.aqua.on('playerCreate', (p) => {
      if (p.nodes === beta) t.drop(beta)
    })
    await t.begin()
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.completed[0].deferred, ['1'])
    await t.resume(alpha)
    assert.ok(await t.until(() => t.voicePatches('alpha', '1') >= 1))
  })

  it('a rolled-back copy keeps its voiceOptions and sends them on the resume', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    t.originals.get('1').voiceOptions = { maxDaveProtocolVersion: 0 }
    t.aqua.on('playerCreate', (p) => {
      if (p.nodes === beta) t.drop(beta)
    })
    await t.begin()
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    const back = t.aqua.players.get('1')
    assert.notEqual(back, t.originals.get('1'))
    assert.deepEqual(back.voiceOptions, { maxDaveProtocolVersion: 0 })
    await t.resume(alpha)
    assert.ok(await t.until(() => t.voicePatches('alpha', '1') >= 1))
    const patch = t.sent.findLast(
      (s) => s.node === 'alpha' && s.method === 'PATCH' && s.body?.voice
    )
    assert.equal(patch.body.voice.maxDaveProtocolVersion, 0)
  })

  it('the voice channel goes while the target accepts: failed, its copy there deleted', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 1)
    const send = beta.rest._send
    beta.rest._send = async (...args) => {
      const p = t.aqua.players.get('1')
      if (p) p.voiceChannel = null
      return send(...args)
    }
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    await sleep(30)
    assert.deepEqual(t.outcomeOf('1').map((o) => o.outcome), ['failed'])
    // Within the round that admitted it, not left for the next one.
    assert.deepEqual(
      t.completed[0].failures.map((f) => f.reason),
      ['No voice channel to recover']
    )
    assert.equal(t.aqua._recovery._recoveries.size, 0)
    assert.equal(t.aqua._recovery._reserved.size, 0)
    assert.ok(t.sent.some((s) => s.node === 'beta' && s.method === 'DELETE'))
    assert.equal(t.created.filter((c) => c.node === 'beta').length, 0)
  })

  it('a destroyed node: its deferred guilds move once a node is up', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    beta.connected = false
    t.addPlayers(alpha, 1, 2)
    await t.begin()
    alpha.connected = false
    alpha.destroy()
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.completed[0].deferred.sort(), ['1', '2'])
    beta.connected = true
    assert.ok(await t.until(() => t.outcomes.length >= 2))
    assert.deepEqual(t.placement(), { beta: 2 })
    t.assertSingleOwners()
  })

  it('the host ends a deferred player while the node is still down: cancelled', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    beta.connected = false
    t.addPlayers(alpha, 1, 2)
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    await t.aqua.destroyPlayer('1')
    assert.ok(await t.until(() => t.outcomes.length >= 1))
    assert.deepEqual(t.outcomeOf('1').map((o) => o.outcome), ['cancelled'])
    assert.deepEqual(t.outcomeOf('2'), [])
  })

  it('a host listener that throws does not break a move', async () => {
    const t = setup({ capacity: () => 100 })
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 3)
    t.aqua.on('guildRecovery', () => {
      throw new Error('host bug')
    })
    t.aqua.on('playerMigrated', () => {
      throw new Error('host bug')
    })
    await t.begin()
    t.kill(alpha)
    assert.ok(await t.until(() => t.outcomes.length >= 3))
    assert.deepEqual(t.placement(), { beta: 3 })
    assert.equal(t.aqua._recovery._reserved.size, 0)
    t.assertSingleOwners()
  })
})

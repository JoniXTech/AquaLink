// Failover while nodes drop and come back. Real Aqua, Node, Rest,
// AquaRecovery and Player; only each node's HTTP send and its socket are
// stubbed, so link graces, gates and guild locks all run as in production.
const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)
const AquaRecovery = require(`${repo}/build/structures/AquaRecovery.js`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const GRACE = 50

const defaults = {
  gateMax: Node.LINK_GATE_MAX_MS,
  retry: AquaRecovery.DEFERRED_RETRY_MS
}
afterEach(() => {
  Node.LINK_GATE_MAX_MS = defaults.gateMax
  AquaRecovery.DEFERRED_RETRY_MS = defaults.retry
})

function setup(failoverOptions = {}) {
  const client = { id: '9', user: { id: '9' } }
  const aqua = new Aqua(client, [{ name: 'unused', host: 'x', port: 1 }], {
    send: () => {},
    failoverOptions: {
      linkGraceMs: GRACE,
      cooldownTime: 0,
      retryDelay: 10,
      ...failoverOptions
    }
  })
  aqua.clientId = '9'
  aqua.initiated = true
  aqua.on('error', () => {})
  aqua.on('debug', () => {})

  // Every request any node got: { node, method, path, guildId, body }
  const sent = []
  const nodes = {}
  function addNode(name, score, { delay = 0 } = {}) {
    const node = new Node(
      aqua,
      { name, host: `${name}.test`, port: 1, auth: 'x' },
      aqua.options
    )
    node.players = new Set()
    node.connected = true
    node.sessionId = `s-${name}`
    node.rest.setSessionId(node.sessionId)
    node.delay = delay
    node.rest._send = async (method, path, payload) => {
      sent.push({
        node: name,
        method,
        path,
        guildId: /\/players\/(\d+)/.exec(path)?.[1],
        body: typeof payload === 'string' ? JSON.parse(payload) : payload
      })
      if (node.delay) await sleep(node.delay)
      return {}
    }
    node.rest._limiter = { run: (_lane, fn) => fn() }
    // No real socket: reconnects are driven by the test.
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

  function addPlayers(node, from, to) {
    for (let i = from; i <= to; i++) {
      const p = aqua.createPlayer(node, {
        guildId: String(i),
        voiceChannel: 'v',
        textChannel: 't',
        resuming: true
      })
      p.connected = true
      p.current = {
        track: `enc-${i}`,
        info: { identifier: `t${i}`, length: 200000 }
      }
    }
  }

  const started = []
  const completed = []
  aqua.on('nodeFailover', (n) => started.push(n.name))
  aqua.on('nodeFailoverComplete', (n, ok, failed, failures, deferred) =>
    completed.push({ node: n.name, ok, failed, failures, deferred })
  )

  const drop = (node) => {
    node.connected = false
    node._holdLink()
  }
  const resume = async (node, resumed = true) => {
    node.connected = true
    await node._handleReady({ sessionId: node.sessionId, resumed })
  }
  // A request for an unrelated guild: answered, or still waiting after `ms`.
  const probe = (node, ms = 500, guildId = '999') =>
    Promise.race([
      node.rest
        .makeRequest(
          'PATCH',
          `/v4/sessions/${node.sessionId}/players/${guildId}`,
          { paused: true },
          {}
        )
        .then(
          () => 'answered',
          (e) => e.code || e.message
        ),
      sleep(ms).then(() => 'held')
    ])
  const until = async (cond, ms = 3000) => {
    const end = Date.now() + ms
    while (!cond()) {
      if (Date.now() > end) return false
      await sleep(5)
    }
    return true
  }
  // Breaks `node`'s link right after the nth player is created on it.
  const breakOnCreate = (node, nth, then = () => {}) => {
    let n = 0
    aqua.on('playerCreate', (p) => {
      if (p.nodes !== node || ++n !== nth) return
      drop(node)
      then()
    })
  }
  // Every live player's restore reached the node it is on (its play waits
  // for voice, which these nodes never bring up; the filters PATCH does not).
  const assertPlayedWhereTheyAre = () => {
    for (const p of aqua.players.values()) {
      if (p.destroyed) continue
      const played = sent.some(
        (s) =>
          s.node === p.nodes.name &&
          s.guildId === String(p.guildId) &&
          s.method === 'PATCH'
      )
      assert.ok(played, `guild ${p.guildId} not restored on ${p.nodes.name}`)
    }
  }
  const placement = () => {
    const by = {}
    for (const p of aqua.players.values()) {
      if (p.destroyed) continue
      by[p.nodes.name] = (by[p.nodes.name] || 0) + 1
    }
    return by
  }
  return {
    aqua,
    nodes,
    sent,
    started,
    completed,
    addNode,
    addPlayers,
    drop,
    resume,
    breakOnCreate,
    assertPlayedWhereTheyAre,
    probe,
    until,
    placement
  }
}

describe('a failover whose target drops into link grace', () => {
  it('target already in grace when picked: completes, and the target answers once back', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 1)
    const beta = t.addNode('beta', 0)
    t.addNode('gamma', 5)
    t.addPlayers(alpha, 1, 30)
    t.aqua.on('nodeFailover', (n) => {
      if (n === alpha) t.drop(beta)
    })
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(
      t.completed.map((c) => [c.node, c.ok, c.failed]),
      [['alpha', 30, 0]]
    )
    assert.deepEqual(t.placement(), { 'gamma': 30 })
    await sleep(100)
    await t.resume(beta)
    assert.equal(await t.probe(beta), 'answered')
    assert.equal(beta._linkGate, null)
    assert.equal(t.aqua._failoverState['alpha'].failoverInProgress, false)
  })

  it('target breaks after it was picked, before its restore is sent: every failover completes', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 1)
    const beta = t.addNode('beta', 0)
    t.addNode('gamma', 5)
    t.addPlayers(alpha, 1, 30)
    // The 5th player is created on beta, then its link breaks: that
    // player's restore requests meet the gate from inside the guild lock.
    t.breakOnCreate(beta, 5)
    t.drop(alpha)
    assert.ok(
      await t.until(() => t.completed.some((c) => c.node === 'alpha')),
      `completed: ${JSON.stringify(t.completed)}`
    )
    // beta's own failover runs only if a player was still on it when its
    // grace ended; if it ran, it finished.
    await sleep(GRACE + 30)
    const count = (list, n) => list.filter((x) => (x.node ?? x) === n).length
    assert.equal(
      count(t.completed, 'beta'),
      count(t.started, 'beta')
    )
    const alpha1 = t.completed.find((c) => c.node === 'alpha')
    assert.equal(alpha1.ok, 30)
    assert.equal(alpha1.failed, 0)
    assert.deepEqual(t.placement(), { 'gamma': 30 })
    t.assertPlayedWhereTheyAre()
    for (const n of ['alpha', 'beta'])
      assert.equal(t.aqua._failoverState[n].failoverInProgress, false)
    // The guilds that touched beta are remembered there, for its resume.
    assert.ok(beta._leftCopies.size > 0)
    await t.resume(beta)
    assert.equal(await t.probe(beta), 'answered')
  })

  it('target breaks and is back before its grace ends, mid-restore: no half-restored player', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 1)
    const beta = t.addNode('beta', 0)
    t.addNode('gamma', 5)
    t.addPlayers(alpha, 1, 30)
    t.breakOnCreate(beta, 5, () => setTimeout(() => t.resume(beta), 5))
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    await sleep(GRACE + 30)
    assert.deepEqual(
      t.completed.map((c) => [c.node, c.ok, c.failed]),
      [['alpha', 30, 0]]
    )
    t.assertPlayedWhereTheyAre()
  })

  it('3 failovers on one process, each target dropping in turn: all complete', async () => {
    const t = setup()
    const a = t.addNode('a', 1)
    const b = t.addNode('b', 2, { delay: 20 })
    const c = t.addNode('c', 3, { delay: 20 })
    const d = t.addNode('d', 4, { delay: 20 })
    t.addPlayers(a, 1, 25)
    t.addPlayers(b, 101, 110)
    t.addPlayers(c, 201, 210)
    // Each node breaks as soon as the one before it starts moving onto it.
    const next = { a: b, b: c, c: d }
    const t0 = Date.now()
    t.aqua.on('nodeFailover', (n) => {
      const target = next[n.name]
      if (!target || target === d) return
      t.until(() =>
        t.sent.some((s) => s.node === target.name && s.method === 'PATCH')
      ).then(() => t.drop(target))
    })
    t.drop(a)
    const nodes = ['a', 'b', 'c']
    assert.ok(
      await t.until(() =>
        nodes.every((n) => t.completed.some((x) => x.node === n))
      ),
      `completed: ${JSON.stringify(t.completed)}`
    )
    assert.deepEqual(t.placement(), { d: 45 })
    for (const x of t.completed) assert.equal(x.failed, 0, JSON.stringify(x))
    for (const n of nodes)
      assert.equal(t.aqua._failoverState[n].failoverInProgress, false)
    // Nothing waits past the bound: well inside the grace + 30 s here.
    assert.ok(Date.now() - t0 < 5000)
    for (const n of [b, c]) {
      await t.resume(n)
      assert.equal(await t.probe(n), 'answered')
    }
  })
})

describe('a link gate always opens', () => {
  it('on ready, after the grace ended and while its failover still runs', async () => {
    const t = setup()
    const beta = t.addNode('beta', 0)
    t.addNode('gamma', 5)
    t.addPlayers(beta, 1, 3)
    let finish
    t.aqua.handleNodeFailover = () => new Promise((r) => (finish = r))
    t.drop(beta)
    const held = t.probe(beta, 400, '1')
    await sleep(GRACE + 20)
    assert.equal(beta.inLinkGrace, false)
    assert.ok(beta._linkGate)
    await t.resume(beta)
    assert.equal(await held, 'answered')
    assert.equal(beta._linkGate, null)
    finish()
  })

  it('a new session drops what was held', async () => {
    const t = setup()
    const beta = t.addNode('beta', 0)
    t.addPlayers(beta, 1, 1)
    t.aqua.handleNodeFailover = () => new Promise(() => {})
    t.drop(beta)
    const held = t.probe(beta, 400, '1')
    await sleep(GRACE + 20)
    await t.resume(beta, false)
    assert.equal(await held, 'NODE_LINK_DROPPED')
  })

  it('at the latest after the bound, with no ready', async () => {
    Node.LINK_GATE_MAX_MS = 100
    const t = setup()
    const beta = t.addNode('beta', 0)
    t.addPlayers(beta, 1, 1)
    t.aqua.handleNodeFailover = () => new Promise(() => {})
    t.drop(beta)
    const t0 = Date.now()
    const held = t.probe(beta, 1000, '1')
    assert.equal(await held, 'answered')
    const waited = Date.now() - t0
    assert.ok(waited >= GRACE + 90 && waited < 400, `waited ${waited}`)
    assert.equal(beta._linkGate, null)
  })
})

describe('failover capacity', () => {
  it('1,450 players, room for 300: 300 moved, the rest deferred, moved when a second node is up', async () => {
    AquaRecovery.DEFERRED_RETRY_MS = 50
    const room = new Map()
    const t = setup({ capacity: (node) => room.get(node.name) ?? null })
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    room.set('beta', 300)
    // A second node that is not usable yet.
    const gamma = t.addNode('gamma', 2)
    gamma.connected = false
    t.addPlayers(alpha, 1, 1450)
    alpha.connected = false
    alpha._moveLinkPlayers('node_down')
    assert.ok(await t.until(() => t.completed.length >= 1, 10000))
    const first = t.completed[0]
    assert.equal(first.ok, 300)
    assert.equal(first.failed, 0)
    assert.equal(first.deferred.length, 1150)
    assert.deepEqual(t.placement(), { 'beta': 300, 'alpha': 1150 })
    // The deferred players stay, and a retry with nowhere to go is silent.
    await sleep(150)
    assert.equal(t.completed.length, 1)
    gamma.connected = true
    assert.ok(await t.until(() => t.completed.length >= 2, 10000))
    assert.equal(t.completed[1].ok, 1150)
    assert.deepEqual(t.completed[1].deferred, [])
    assert.deepEqual(t.placement(), { 'beta': 300, 'gamma': 1150 })
  })

  it('deferred players stay held on the failed node, and resume with it', async () => {
    AquaRecovery.DEFERRED_RETRY_MS = 50
    const t = setup({ capacity: () => 2 })
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 5)
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.equal(t.completed[0].deferred.length, 3)
    const deferredGuild = t.completed[0].deferred[0]
    assert.equal(await t.probe(alpha, 150, deferredGuild), 'held')
    const held = t.probe(alpha, 1000, deferredGuild)
    await t.resume(alpha)
    assert.equal(await held, 'answered')
    assert.deepEqual(t.placement(), { 'beta': 2, 'alpha': 3 })
  })
})

describe('copies left on a node that comes back', () => {
  it('resumed: the moved guilds are deleted there, one that moved back is not', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    const beta = t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 4)
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.deepEqual(t.placement(), { 'beta': 4 })
    // Guild 2 is moved back once alpha is usable again (before its ready).
    alpha.connected = true
    await t.aqua.movePlayerToNode('2', alpha, 'test')
    t.sent.length = 0
    await t.resume(alpha)
    await sleep(20)
    const deletes = t.sent
      .filter((s) => s.node === 'alpha' && s.method === 'DELETE')
      .map((s) => s.guildId)
      .sort()
    assert.deepEqual(deletes, ['1', '3', '4'])
    assert.equal(alpha._leftCopies.size, 0)
    // Guild 2's move left a copy on beta, which is still up: not touched.
    assert.ok(!t.sent.some((s) => s.node === 'beta' && s.method === 'DELETE'))
  })

  it('back while its failover still runs: every moved guild is deleted there', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    // Slow REST: the second batch of moves comes after alpha is back.
    t.addNode('beta', 1, { delay: 30 })
    t.addPlayers(alpha, 1, 20)
    t.drop(alpha)
    assert.ok(await t.until(() => t.sent.some((s) => s.node === 'beta')))
    await t.resume(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    await sleep(20)
    const deletes = new Set(
      t.sent
        .filter((s) => s.node === 'alpha' && s.method === 'DELETE')
        .map((s) => s.guildId)
    )
    assert.equal(deletes.size, 20)
    assert.equal(alpha._leftCopies.size, 0)
  })

  it('a new session: the list is forgotten, nothing is deleted', async () => {
    const t = setup()
    const alpha = t.addNode('alpha', 0)
    t.addNode('beta', 1)
    t.addPlayers(alpha, 1, 3)
    t.drop(alpha)
    assert.ok(await t.until(() => t.completed.length >= 1))
    assert.equal(alpha._leftCopies.size, 3)
    t.sent.length = 0
    await t.resume(alpha, false)
    await sleep(20)
    assert.ok(!t.sent.some((s) => s.method === 'DELETE'))
    assert.equal(alpha._leftCopies.size, 0)
  })
})

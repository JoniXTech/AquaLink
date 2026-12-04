// Connection attempts against a loopback fake node: a real HTTP server and
// WebSocket upgrade, real Node, Rest and Aqua. Deadlines are shortened, not
// stubbed, so the times measured here are the ones the code keeps.
const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { WebSocketServer } = require('ws')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) return false
    await sleep(5)
  }
  return true
}

const ATTEMPT_MS = 300
const REST_MS = 150
const defaults = {
  rest: Node.READY_REST_TIMEOUT,
  stable: Node.STABLE_RESET_MS,
  random: Math.random
}
const cleanups = []
afterEach(async () => {
  Node.READY_REST_TIMEOUT = defaults.rest
  Node.STABLE_RESET_MS = defaults.stable
  Math.random = defaults.random
  while (cleanups.length) await cleanups.pop()()
})

// mode.upgrade: 'accept' | 'hang' | an HTTP status
// mode.ready: 'send' | 'none'; mode.resume: resume a known Session-Id
// mode.patch / mode.info: 'ok' | 'hang' | an HTTP status | { delay }
//   | { status, bare: true } (no body)
async function fakeNode(mode = {}) {
  const node = {
    mode: {
      upgrade: 'accept',
      ready: 'send',
      resume: true,
      patch: 'ok',
      info: 'ok',
      ...mode
    },
    password: 'pw',
    upgrades: 0,
    requests: [],
    sessions: new Set(),
    sockets: new Set(),
    held: new Set(),
    // When the client gave up on a request the node had not answered.
    dropped: [],
    players: []
  }
  const answer = (res, how, body) => {
    if (how === 'hang') return
    if (how?.bare) {
      res.writeHead(how.status)
      return res.end()
    }
    if (typeof how === 'number') {
      res.writeHead(how, { 'content-type': 'application/json' })
      return res.end('{"error":"fake"}')
    }
    const send = () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (how?.delay) setTimeout(send, how.delay)
    else send()
  }
  const server = http.createServer((req, res) => {
    node.held.add(res)
    res.on('close', () => {
      if (!res.writableFinished) node.dropped.push(Date.now())
    })
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      node.requests.push({ method: req.method, url: req.url, body })
      if (req.headers.authorization !== node.password) {
        res.writeHead(401)
        return res.end()
      }
      if (req.method === 'PATCH' && /^\/v4\/sessions\/[^/]+$/.test(req.url))
        return answer(res, node.mode.patch, JSON.parse(body || '{}'))
      if (req.url === '/v4/info')
        return answer(res, node.mode.info, { isNodelink: true })
      if (/\/players$/.test(req.url))
        return answer(res, 'ok', node.players.map((guildId) => ({ guildId })))
      answer(res, 'ok', {})
    })
  })
  const wss = new WebSocketServer({ noServer: true })
  let next = 0
  server.on('upgrade', (req, socket, head) => {
    node.upgrades++
    node.sockets.add(socket)
    const how =
      node.mode.upgrade === 'hang' || req.headers.authorization === node.password
        ? node.mode.upgrade
        : 401
    if (how === 'hang') return
    if (typeof how === 'number') {
      socket.end(`HTTP/1.1 ${how} Fake\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      node.ws = ws
      if (node.mode.ready !== 'send') return
      const asked = req.headers['session-id']
      const resumed = !!asked && node.mode.resume && node.sessions.has(asked)
      const sessionId = resumed ? asked : `s${++next}`
      node.sessions.add(sessionId)
      ws.send(JSON.stringify({ op: 'ready', resumed, sessionId }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  node.port = server.address().port
  node.patches = (sessionId) =>
    node.requests.filter(
      (r) =>
        r.method === 'PATCH' &&
        (sessionId ? r.url === `/v4/sessions/${sessionId}` : /^\/v4\/sessions\/[^/]+$/.test(r.url))
    ).length
  node.close = async () => {
    for (const s of node.sockets) s.destroy()
    for (const res of node.held) res.destroy()
    wss.close()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
  cleanups.push(node.close)
  return node
}

// A port nothing listens on.
async function closedPort() {
  const server = http.createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  await new Promise((r) => server.close(r))
  return port
}

function setup(port, options = {}) {
  const store = path.join(
    os.tmpdir(),
    `aqualink-node-connect-${process.pid}-${Math.random()}.jsonl`
  )
  cleanups.push(() => fs.rmSync(store, { force: true }))
  const sends = []
  const aqua = new Aqua({ id: '9', user: { id: '9' } }, [{ name: 'unused', host: 'x', port: 1 }], {
    send: (packet) => sends.push(packet),
    autoResume: true,
    infiniteReconnects: true,
    reconnectTimeout: 40,
    timeout: ATTEMPT_MS,
    brokenPlayerStorePath: store,
    ...options
  })
  aqua.clientId = '9'
  aqua.initiated = true
  const events = { attempts: [], errors: [], aquaErrors: [], connects: 0, readies: [], reconnects: [] }
  aqua.on('error', (_src, err) => events.aquaErrors.push(err?.message || _src))
  aqua.on('debug', () => {})
  aqua.on('nodeAttempt', (_n, r) => events.attempts.push(r))
  aqua.on('nodeError', (_n, e) => events.errors.push(e.message))
  aqua.on('nodeReconnect', (_n, d) => events.reconnects.push(d))
  aqua.on('nodeReady', (_n, d) => events.readies.push(d))
  const node = new Node(
    aqua,
    { name: 'alpha', host: '127.0.0.1', port, auth: 'pw' },
    aqua.options
  )
  node.players = new Set()
  aqua.nodeMap.set('alpha', node)
  aqua._failoverState.alpha = {
    connected: false,
    failoverInProgress: false,
    attempts: 0,
    lastAttempt: 0
  }
  aqua.on('nodeConnect', (n) => {
    events.connects++
    events.nodelinkAtConnect = n.isNodelink
    events.usableAtConnect = n.isUsable
  })
  cleanups.push(async () => {
    if (!node.isDestroyed) node.destroy(true)
  })
  return { aqua, node, events, sends }
}

describe('a connection attempt has one deadline and one cause', () => {
  it('upgrade never answered: fails at the attempt deadline, while dialing', async () => {
    const fake = await fakeNode({ upgrade: 'hang' })
    const { node, events } = setup(fake.port)
    const started = Date.now()
    await assert.rejects(node.connect(), /failed waiting for the WebSocket upgrade: timeout/)
    const took = Date.now() - started
    assert.ok(took >= ATTEMPT_MS && took < ATTEMPT_MS + 150, `took ${took} ms`)
    assert.equal(events.attempts.length, 1)
    assert.deepEqual(
      [events.attempts[0].ok, events.attempts[0].phase, events.attempts[0].cause],
      [false, 'dial', 'timeout']
    )
    assert.equal(events.errors.length, 1)
    assert.equal(events.aquaErrors.length, 0)
    assert.equal(node.isUsable, false)
    assert.ok(node.reconnectTimeoutId, 'next attempt planned')
  })

  it('opens but never sends ready: not usable, fails at the deadline, the count keeps going', async () => {
    const fake = await fakeNode({ ready: 'none' })
    const { node, events } = setup(fake.port)
    let usableSeen = false
    const watch = setInterval(() => (usableSeen ||= node.isUsable || node.connected), 5)
    cleanups.push(() => clearInterval(watch))
    await assert.rejects(node.connect(), /failed waiting for the ready op: timeout/)
    assert.equal(events.attempts[0].phase, 'ready')
    assert.ok(events.attempts[0].ms >= ATTEMPT_MS)
    assert.ok(await until(() => events.attempts.length >= 3, 4000))
    assert.equal(usableSeen, false)
    assert.equal(events.connects, 0)
    // Opening did not reset the backoff: attempt numbers keep rising.
    assert.deepEqual(
      events.reconnects.slice(0, 3).map((r) => r.attempt),
      [1, 2, 3]
    )
    assert.deepEqual(
      events.attempts.slice(0, 3).map((r) => r.attempt),
      [1, 2, 3]
    )
    assert.equal(fake.upgrades, events.attempts.length + (node._attempt ? 1 : 0))
  })

  it('session PATCH accepted but never answered: one failure at the REST deadline, one PATCH per attempt', async () => {
    Node.READY_REST_TIMEOUT = REST_MS
    const fake = await fakeNode({ patch: 'hang' })
    const { node, events } = setup(fake.port)
    const started = Date.now()
    await assert.rejects(node.connect(), /failed waiting for the REST check: timeout/)
    const took = Date.now() - started
    assert.ok(took >= REST_MS && took < ATTEMPT_MS, `took ${took} ms`)
    assert.deepEqual(
      [events.attempts[0].phase, events.attempts[0].cause],
      ['rest', 'timeout']
    )
    // One line for the failure, none on the generic error channel.
    assert.equal(events.errors.length, 1)
    assert.equal(events.aquaErrors.length, 0)
    assert.equal(fake.patches(), 1)
    assert.equal(node.isUsable, false)
    assert.equal(node.connected, false)
    assert.equal(events.readies.length, 0)

    // The node answers again: the next attempt is ready, once.
    fake.mode.patch = 'ok'
    assert.ok(await until(() => node.isUsable))
    const last = events.attempts.at(-1)
    assert.deepEqual([last.ok, last.resumed, last.cause], [true, false, null])
    assert.equal(events.errors.length, events.attempts.length - 1)
    assert.equal(fake.patches(node.sessionId), 1)
    assert.equal(events.connects, 1)
    assert.equal(events.nodelinkAtConnect, true)
    assert.equal(events.usableAtConnect, true)
  })

  it('TCP refused: fails at once as refused', async () => {
    const { node, events } = setup(await closedPort())
    const started = Date.now()
    await assert.rejects(node.connect(), /refused/)
    assert.ok(Date.now() - started < 100)
    assert.deepEqual(
      [events.attempts[0].phase, events.attempts[0].cause],
      ['dial', 'refused']
    )
    assert.equal(events.errors.length, 1)
  })

  it('upgrade answered 503: non101 with the status; REST 503: http with the status', async () => {
    const fake = await fakeNode({ upgrade: 503 })
    const { node, events } = setup(fake.port, { infiniteReconnects: false })
    await assert.rejects(node.connect(), /non101 \(HTTP 503/)
    assert.deepEqual(
      [events.attempts[0].phase, events.attempts[0].cause, events.attempts[0].status],
      ['dial', 'non101', 503]
    )
    node._clearReconnectTimeout()
    fake.mode.upgrade = 'accept'
    fake.mode.info = 503
    await assert.rejects(node.connect(), /REST check: http \(HTTP 503/)
    assert.deepEqual(
      [events.attempts[1].phase, events.attempts[1].cause, events.attempts[1].status],
      ['rest', 'http', 503]
    )
  })

  it('wrong password: auth, not retried until connect() is called again', async () => {
    const fake = await fakeNode()
    fake.password = 'other'
    const { node, events } = setup(fake.port)
    await assert.rejects(node.connect(), /auth \(HTTP 401.*not retrying/)
    assert.deepEqual(
      [events.attempts[0].cause, events.attempts[0].status],
      ['auth', 401]
    )
    assert.equal(node.reconnectTimeoutId, null)
    await sleep(200)
    assert.equal(fake.upgrades, 1)
    fake.password = 'pw'
    await node.connect()
    assert.equal(node.isUsable, true)
  })
})

describe('the cause of a bare answer', () => {
  it('REST check answered 503 with no body: http 503, not ready', async () => {
    const fake = await fakeNode({ info: { status: 503, bare: true } })
    const { node, events } = setup(fake.port)
    await assert.rejects(node.connect(), /REST check: http \(HTTP 503/)
    assert.equal(events.attempts[0].status, 503)
    assert.equal(node.isUsable, false)
  })

  // An older Bun names no status for a failed upgrade.
  const bareNon101 = (node) =>
    node.ws.emit(
      'error',
      new Error("WebSocket connection to 'x' failed: Expected 101 status code")
    )

  it('older Bun, wrong password: REST answers 401 with no body, so auth', async () => {
    const fake = await fakeNode({ upgrade: 'hang' })
    fake.password = 'other'
    const { node, events } = setup(fake.port)
    const p = node.connect()
    assert.ok(await until(() => fake.upgrades === 1))
    bareNon101(node)
    await assert.rejects(p, /auth \(HTTP 401/)
    assert.deepEqual(
      [events.attempts[0].phase, events.attempts[0].cause],
      ['dial', 'auth']
    )
    assert.equal(events.attempts.length, 1)
  })

  it('older Bun, node down behind its proxy: REST answers, so non101', async () => {
    const fake = await fakeNode({ upgrade: 'hang' })
    const { node, events } = setup(fake.port)
    const p = node.connect()
    assert.ok(await until(() => fake.upgrades === 1))
    bareNon101(node)
    await assert.rejects(p, /non101/)
    assert.deepEqual(
      [events.attempts[0].cause, events.attempts[0].status],
      ['non101', null]
    )
    assert.ok(events.attempts[0].ms < ATTEMPT_MS)
  })
})

describe('one controller per node', () => {
  it('backoff doubles from reconnectTimeout, drawn from 75-100 %, capped at 60 s', () => {
    const { node } = setup(1, { reconnectTimeout: 2000 })
    Math.random = () => 0
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 12].map((n) => node._calcBackoff(n)),
      [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]
    )
    Math.random = () => 0.999999
    assert.deepEqual(
      [1, 2, 6].map((n) => node._calcBackoff(n)),
      [1500, 3000, 45000]
    )
    Math.random = defaults.random
    const draws = new Set()
    for (let i = 0; i < 200; i++) {
      const v = node._calcBackoff(3)
      assert.ok(v >= 6000 && v <= 8000, `${v}`)
      draws.add(v)
    }
    assert.ok(draws.size > 50, 'waits are drawn independently')
  })

  it('backoff as scheduled for real: waits grow, never above the cap', async () => {
    const { node, events } = setup(await closedPort(), { reconnectTimeout: 20 })
    node.connect().catch(() => {})
    assert.ok(await until(() => events.reconnects.length >= 5, 4000))
    const waits = events.reconnects.slice(0, 5).map((r) => r.backoffTime)
    for (let i = 0; i < waits.length; i++) {
      const full = 20 * 2 ** i
      assert.ok(waits[i] >= full * 0.75 && waits[i] <= full, `${waits}`)
    }
  })

  it('single-flight: concurrent connects share one attempt; a manual connect replaces the planned one', async () => {
    const fake = await fakeNode({ ready: 'none' })
    const { node, events } = setup(fake.port)
    const calls = [node.connect(), node.connect(), node.connect()]
    assert.ok(calls.every((p) => p === calls[0]))
    for (const p of calls) p.catch(() => {})
    // Nothing is planned while an attempt is in flight.
    node._scheduleReconnect()
    assert.equal(node.reconnectTimeoutId, null)
    await calls[0].catch(() => {})
    assert.equal(fake.upgrades, 1)
    assert.ok(node.reconnectTimeoutId)
    const planned = node.reconnectTimeoutId
    fake.mode.ready = 'send'
    await node.connect()
    assert.equal(node.reconnectTimeoutId, null)
    assert.equal(fake.upgrades, 2)
    await sleep(150)
    assert.equal(fake.upgrades, 2, `planned timer ${planned} still fired`)
    assert.equal(events.attempts.length, 2)
  })

  it('stale generation: a late REST answer does not make the node ready', async () => {
    Node.READY_REST_TIMEOUT = REST_MS
    const fake = await fakeNode({ patch: { delay: REST_MS * 2 } })
    const { node, events } = setup(fake.port, { reconnectTimeout: 1000 })
    await assert.rejects(node.connect(), /REST check: timeout/)
    const first = [...fake.sessions][0]
    await sleep(REST_MS * 2)
    assert.equal(node.isUsable, false)
    assert.equal(node.sessionId, null)
    assert.equal(events.readies.length, 0)
    fake.mode.patch = 'ok'
    await node.connect()
    assert.notEqual(node.sessionId, first)
    assert.equal(events.readies.length, 1)
    assert.equal(events.connects, 1)
  })

  it('a REST answer that ignores the abort still cannot ready an ended attempt', async () => {
    Node.READY_REST_TIMEOUT = REST_MS
    const fake = await fakeNode({ patch: { delay: REST_MS * 2 } })
    const { node, events } = setup(fake.port, { reconnectTimeout: 1000 })
    const real = node.rest.makeRequest.bind(node.rest)
    node.rest.makeRequest = (method, endpoint, body, options) =>
      real(method, endpoint, body, { ...options, signal: null, timeout: 1000 })
    await assert.rejects(node.connect(), /REST check: timeout/)
    await sleep(REST_MS * 2)
    assert.equal(node.isUsable, false)
    assert.equal(node.connected, false)
    assert.equal(node.lastAttempt.ok, false)
    assert.equal(events.readies.length, 0)
  })

  it('socket closed during the REST check: one closed failure, its request dropped with it', async () => {
    const fake = await fakeNode({ patch: 'hang' })
    const { node, events } = setup(fake.port, { reconnectTimeout: 1000 })
    const p = node.connect()
    assert.ok(await until(() => fake.patches() === 1))
    const closedAt = Date.now()
    fake.ws.terminate()
    await assert.rejects(p, /REST check: closed \(code 1006/)
    assert.ok(await until(() => fake.dropped.length >= 1, 1000))
    assert.ok(fake.dropped[0] - closedAt < 100, 'request cancelled with the attempt')
    assert.equal(events.attempts.length, 1)
    assert.equal(events.errors.length, 1)
  })

  it('destroy during the REST check: the attempt ends, its request is dropped, nothing becomes ready', async () => {
    const fake = await fakeNode({ patch: 'hang' })
    const { node, events } = setup(fake.port)
    const p = node.connect()
    assert.ok(await until(() => fake.patches() === 1))
    const destroyedAt = Date.now()
    node.destroy(true)
    await assert.rejects(p, /destroyed/)
    assert.ok(await until(() => fake.dropped.length >= 1, 1000))
    assert.ok(fake.dropped[0] - destroyedAt < 50, 'request cancelled with the attempt')
    await sleep(50)
    assert.equal(events.connects, 0)
    assert.equal(events.readies.length, 0)
    assert.equal(node.connected, false)
  })

  it('no timers left behind after failures and destroy', async () => {
    const timers = () =>
      process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const before = timers()
    const fake = await fakeNode({ ready: 'none' })
    const { node, events } = setup(fake.port)
    node.connect().catch(() => {})
    assert.ok(await until(() => events.attempts.length >= 2, 3000))
    node.destroy(true)
    await fake.close()
    await sleep(50)
    assert.equal(timers(), before)
  })

  it('the attempt count starts over only after a stable connection', async () => {
    Node.STABLE_RESET_MS = 100
    const fake = await fakeNode()
    const { node } = setup(fake.port)
    node.reconnectAttempted = 4
    await node.connect()
    assert.equal(node.reconnectAttempted, 4)
    assert.ok(await until(() => node.reconnectAttempted === 0, 1000))
  })
})

describe('resume', () => {
  it('link drop and resumed ready: no new PATCH for the session, no Discord joins', async () => {
    const fake = await fakeNode()
    const { aqua, node, events, sends } = setup(fake.port, {
      failoverOptions: { linkGraceMs: 2000 }
    })
    await node.connect()
    const session = node.sessionId
    assert.equal(fake.patches(session), 1)
    const player = aqua.createPlayer(node, {
      guildId: '1',
      voiceChannel: 'v',
      textChannel: 't'
    })
    player.connected = true
    fake.players = ['1']
    // The player's own join goes out on the voice-state queue.
    assert.ok(await until(() => sends.length === 1))
    await sleep(100)
    const restored = new Promise((r) => aqua.once('nodeLinkRestored', (_n, d) => r(d)))
    const sentBefore = sends.length

    fake.ws.terminate()
    const data = await restored
    assert.deepEqual([data.players, data.missing], [1, 0])
    assert.equal(node.sessionId, session)
    assert.equal(node.resumed, true)
    assert.equal(events.attempts.at(-1).resumed, true)
    await sleep(100)
    assert.equal(fake.patches(session), 1)
    assert.deepEqual(sends.slice(sentBefore), [], 'nothing sent to Discord')
    assert.equal(aqua.players.get('1'), player)
  })

  it('a resumed session from an earlier process gets its PATCH once', async () => {
    const fake = await fakeNode()
    fake.sessions.add('old')
    const { node } = setup(fake.port)
    node.sessionId = 'old'
    node._headers['Session-Id'] = 'old'
    await node.connect()
    assert.equal(node.resumed, true)
    assert.equal(fake.patches('old'), 1)
  })
})

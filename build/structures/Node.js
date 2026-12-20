const IS_BUN = !!(process?.isBun || process?.versions?.bun || globalThis.Bun)
if (process && typeof process.isBun !== 'boolean') process.isBun = IS_BUN

const WebSocketImpl = process.isBun ? globalThis.WebSocket : require('ws')

const Rest = require('./Rest')
const { AqualinkEvents } = require('./AqualinkEvents')
const { emitOperationalError } = require('./Reporting')

const privateData = new WeakMap()

const NODE_STATE = Object.freeze({
  IDLE: 0,
  CONNECTING: 1,
  READY: 2,
  DISCONNECTING: 3,
  RECONNECTING: 4
})
const WS_STATES = Object.freeze({
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3
})
const FATAL_CLOSE_CODES = Object.freeze([4003, 4004, 4010, 4011, 4012, 4015])
const WS_PATH = '/v4/websocket'
const LYRICS_PREFIX = 'Lyrics'
const OPS_STATS = 'stats'
const OPS_READY = 'ready'
const OPS_PLAYER_UPDATE = 'playerUpdate'
const OPS_EVENT = 'event'
// Bytes NodeLink may add to stats.memory: its RSS, its limit, the room left.
const MEMORY_ROOM_KEYS = Object.freeze(['rss', 'limit', 'available'])
// What a connection attempt was waiting for when it failed.
const PHASE_WAIT = Object.freeze({
  dial: 'the WebSocket upgrade',
  ready: 'the ready op',
  rest: 'the REST check'
})

const unrefTimer = (t) => {
  try {
    t?.unref?.()
  } catch {}
}

const _functions = {
  noop() {},

  buildWsUrl(host, port, ssl) {
    const needsBrackets = host.includes(':') && !host.startsWith('[')
    return `ws${ssl ? 's' : ''}://${needsBrackets ? `[${host}]` : host}:${port}${WS_PATH}`
  },

  isLyricsOp(op) {
    return typeof op === 'string' && op.startsWith(LYRICS_PREFIX)
  },

  reasonToString(reason) {
    if (!reason) return 'No reason provided'
    if (typeof reason === 'string') return reason
    if (Buffer.isBuffer(reason)) {
      try {
        return reason.toString('utf8')
      } catch {
        return String(reason)
      }
    }
    if (reason instanceof ArrayBuffer) {
      try {
        return Buffer.from(reason).toString('utf8')
      } catch {
        return String(reason)
      }
    }
    if (ArrayBuffer.isView(reason)) {
      try {
        return Buffer.from(
          reason.buffer,
          reason.byteOffset,
          reason.byteLength
        ).toString('utf8')
      } catch {
        return String(reason)
      }
    }
    if (typeof reason === 'object')
      return reason.message || reason.code || JSON.stringify(reason)
    return String(reason)
  },

  // The upgrade was answered with an HTTP status instead of a socket: the
  // proxy is up and the node's WebSocket is not behind it. ws names the
  // status, Bun 1.4 appends it; an older Bun only says it was not 101 (0
  // here). null: nothing answered.
  upgradeStatus(err) {
    const msg = err?.message || ''
    const ws = /Unexpected server response: (\d+)/.exec(msg)
    if (ws) return Number(ws[1])
    const bun = /Expected 101 status code(?::\s*(\d+))?/.exec(msg)
    return bun ? Number(bun[1] || 0) : null
  },

  errMsg(err) {
    return err?.message || String(err)
  },

  // Why the node could not be reached, from a socket or REST error. status
  // is the upgrade's HTTP status (upgradeStatus), else the REST one.
  failureCause(err, status = _functions.statusCode(err)) {
    const error = _functions.errMsg(err)
    if (status === 401 || status === 403) return { cause: 'auth', status, error }
    if (status !== null && status !== undefined) {
      const upgrade = _functions.upgradeStatus(err) !== null
      return { cause: upgrade ? 'non101' : 'http', status: status || null, error }
    }
    const text = `${err?.code || ''} ${error}`
    if (/ECONNREFUSED|refused/i.test(text)) return { cause: 'refused', error }
    if (/timed? ?out|aborted/i.test(text)) return { cause: 'timeout', error }
    return { cause: 'network', error }
  },

  // The REST check only needs an answer: a 404 (an endpoint the node does
  // not have) is one. No answer, a 5xx or a refused password is not.
  answered(err) {
    const status = _functions.statusCode(err)
    if (!status || status >= 500 || status === 401 || status === 403) throw err
    return status
  },

  statusCode(err) {
    return (
      err?.statusCode ||
      err?.status ||
      err?.response?.statusCode ||
      err?.response?.status ||
      null
    )
  }
}

class Node {
  // Outside a link grace, retries wait reconnectTimeout doubled per
  // attempt (2, 4, 8, 16, 32, 60 s by default), each wait drawn from 75 to
  // 100 % of that so a fleet of clients does not retry in step.
  static BACKOFF_FACTOR = 2
  static BACKOFF_JITTER = 0.25
  static MAX_BACKOFF = 60000
  // The attempt count only starts over once a connection has held this
  // long, so a node that opens and drops again keeps backing off.
  static STABLE_RESET_MS = 60000
  // Each REST request of an attempt's REST check, at most.
  static READY_REST_TIMEOUT = 2000
  static DEFAULT_RECONNECT_TIMEOUT = 2000
  static DEFAULT_RESUME_TIMEOUT = 60
  static WS_CLOSE_NORMAL = 1000
  static WS_CLOSE_ABNORMAL = 1006
  static DEFAULT_MAX_PAYLOAD = 1048576
  static DEFAULT_HANDSHAKE_TIMEOUT = 15000
  static DEFAULT_REST_TIMEOUT = 30000
  static AGENT_OPTIONS = Object.freeze([
    'maxSockets',
    'maxFreeSockets',
    'freeSocketTimeout',
    'keepAliveMsecs',
    'maxCachedSessions',
    'rejectUnauthorized',
    'ca',
    'cert',
    'key',
    'passphrase',
    'servername'
  ])
  // A node that vanished without closing the socket (host frozen, a proxy
  // holding the client side open) is only noticed on a write, and under Bun
  // nothing was ever written. Ping every interval; the socket is dead after
  // two intervals with no pong and no message, or once the node has sent
  // stats and then sent none for STATS_TIMEOUT (Lavalink sends them every
  // 60 s, NodeLink every 30 s). At 15 s a half-open link went unnoticed for
  // up to 30 s; a false kill now costs only a reconnect inside the link
  // grace, not a move.
  static HEARTBEAT_INTERVAL = 5000
  static STATS_TIMEOUT = 180000
  // How long a dead socket's close may take before the close is run here.
  static DEAD_CLOSE_GRACE = 1000
  // A 1006 only says the link broke: an edge proxy restarting, a network
  // blip, or the node's host gone. The node itself keeps playing (voice is
  // UDP from the node, not through the proxy) and holds the session for its
  // resume timeout. So the players stay while the link is retried at these
  // delays, each attempt allowed LINK_ATTEMPT_TIMEOUT, for
  // failoverOptions.linkGraceMs. An HTTP answer to the upgrade means the
  // proxy is up and the node is not, and ends the wait once it repeats
  // LINK_ANSWER_CONFIRM_MS after the first: a proxy that is itself starting
  // answers 404 for a moment before its routes are loaded.
  static LINK_RETRY_DELAYS = Object.freeze([0, 250, 500, 1000, 2000])
  static LINK_ATTEMPT_TIMEOUT = 2000
  static LINK_ANSWER_CONFIRM_MS = 1000
  // How long after the grace a held request may still wait, at most: the
  // node's failover may be stuck, and the node may never be ready again.
  static LINK_GATE_MAX_MS = 30000

  constructor(aqua, connOptions, options = {}) {
    this.aqua = aqua

    this.host = connOptions.host || 'localhost'
    this.name = connOptions.name || this.host
    this.port = connOptions.port || 2333
    this.auth = connOptions.auth || connOptions.password || 'youshallnotpass'
    this.sessionId = connOptions.sessionId || null
    this.regions = connOptions.regions || []
    // Operator preference. Higher is less preferred; 0 is neutral.
    this.priority = Number(connOptions.priority ?? options.priority) || 0
    this.ssl = !!connOptions.ssl || !!connOptions.secure || false
    this.wsUrl = _functions.buildWsUrl(this.host, this.port, this.ssl)

    // Rest reads these off the node. Nothing ever copied them here, so the
    // whole TLS block in Rest._setupAgent was unreachable and the socket
    // defaults were unconditional. Per node first, then the Aqua-wide value.
    // Bun honours them too from 1.4.2 (see Rest._setupAgent).
    for (const key of Node.AGENT_OPTIONS) {
      const value = connOptions[key] ?? options[key]
      if (value !== undefined) this[key] = value
    }

    this.restTimeout =
      connOptions.restTimeout ?? options.restTimeout ?? Node.DEFAULT_REST_TIMEOUT
    this.restConcurrency = connOptions.restConcurrency ?? options.restConcurrency
    this.restSearchConcurrency =
      connOptions.restSearchConcurrency ?? options.restSearchConcurrency

    this.rest = new Rest(aqua, this)

    this.resumeTimeout = options.resumeTimeout ?? Node.DEFAULT_RESUME_TIMEOUT
    this.autoResume = options.autoResume ?? false
    this.reconnectTimeout =
      options.reconnectTimeout ?? Node.DEFAULT_RECONNECT_TIMEOUT
    this.reconnectTries = options.reconnectTries ?? 3
    this.infiniteReconnects = options.infiniteReconnects ?? false
    this.timeout = options.timeout ?? Node.DEFAULT_HANDSHAKE_TIMEOUT
    this.maxPayload = options.maxPayload ?? Node.DEFAULT_MAX_PAYLOAD
    this.skipUTF8Validation = options.skipUTF8Validation ?? true

    this.connected = false
    this.state = NODE_STATE.IDLE
    this.info = null
    this.ws = null
    this.reconnectAttempted = 0
    this.reconnectTimeoutId = null
    this.isDestroyed = false
    this._isConnecting = false
    // The connection attempt in flight (see connect), and how many have
    // been started on this node. A continuation of an attempt that is no
    // longer this one is stale and does nothing.
    this._attempt = null
    this._generation = 0
    this._attemptsSinceReady = 0
    /** The last attempt's result, as nodeAttempt gave it. */
    this.lastAttempt = null
    this._stableTimer = null
    // The session whose resume settings the node has accepted: a resumed
    // ready of it needs no new PATCH.
    this._resumeSession = null
    this.isNodelink = false
    // Whether the last ready resumed the session rather than opening a new
    // one. Only a resumed session can still hold the players of a previous
    // process, which is what restore checks before adopting one.
    this.resumed = false
    // guildId -> events that arrived while a restore was asking this node
    // about that guild and no player existed yet (see AquaRecovery).
    this._adoptHolds = new Map()
    // The broken link being waited out (see _holdLink), and the gate its
    // players' REST requests wait at until it is settled (Rest#_inGuildOrder).
    this._linkGrace = null
    this._linkGate = null
    // Graces started so far: a move onto this node checks it did not break
    // while being written to.
    this._linkDrops = 0
    // Guilds whose player this process left here while it could not reach
    // the node (see _leaveCopy).
    this._leftCopies = new Set()

    this._wsIsBun = !!process.isBun
    this._bunCleanup = null
    this._heartbeatTimer = null
    this._lastAliveAt = 0
    this._lastStatsAt = 0

    this.stats = {
      players: 0,
      playingPlayers: 0,
      uptime: 0,
      ping: 0,
      memory: { free: 0, used: 0, allocated: 0, reservable: 0 },
      cpu: { cores: 0, systemLoad: 0, lavalinkLoad: 0 },
      frameStats: { sent: 0, nulled: 0, deficit: 0 }
    }
    // 0 until the first stats frame, so a node that has never reported is
    // scored as an unknown rather than as an idle one.
    this.statsUpdatedAt = 0
    // REST requests in a row the node did not answer, and when the last one
    // failed. Read by Aqua#getNodeHealth.
    this.restFailures = 0
    this.restFailureAt = 0

    this._clientName = `Aqua/${this.aqua.version} https://github.com/ToddyTheNoobDud/AquaLink`
    this._headers = this._buildHeaders()

    privateData.set(this, {
      boundHandlers: {
        open: this._handleOpen.bind(this),
        error: this._handleError.bind(this),
        message: this._handleMessage.bind(this),
        close: this._handleClose.bind(this),
        pong: () => {
          this._lastAliveAt = Date.now()
        },
        connect: () => this.connect().catch(() => {})
      }
    })
  }

  _buildHeaders() {
    const headers = {
      Authorization: this.auth,
      'User-Id': this.aqua.clientId,
      'Client-Name': this._clientName
    }
    if (this.sessionId) headers['Session-Id'] = this.sessionId
    return headers
  }

  get _boundHandlers() {
    return privateData.get(this)?.boundHandlers
  }

  get isUsable() {
    return this.connected && !!this.sessionId
  }

  /** The socket broke and is being reconnected; its players stay meanwhile. */
  get inLinkGrace() {
    return !!this._linkGrace
  }

  // Whether a held request for this guild may still go out here.
  _holdsGuild = (guildId) => {
    const player = this._getPlayer(guildId)
    return !!player && !player.destroyed && player.nodes === this
  }

  /** The balancer's current score for this node. Lower is better. */
  get score() {
    return this.aqua?.scoreNode?.(this) ?? Number.POSITIVE_INFINITY
  }

  /** Status, the numbers behind it, and why it is not healthy. */
  get health() {
    return this.aqua?.getNodeHealth?.(this) ?? null
  }

  _clearSession() {
    this.sessionId = null
    delete this._headers['Session-Id']
    this.rest?.setSessionId?.(null)
  }

  // NodeLink lost these guilds' players with a cluster worker and does not
  // restore them; the client re-creates them. A 5001 close per guild
  // follows, which recreateLostPlayer takes as the same loss.
  _handleWorkerFailed(payload) {
    const guilds = Array.isArray(payload.affectedGuilds)
      ? payload.affectedGuilds
      : []
    this._emitDebug(
      () => `Worker failed on ${this.name}: ${guilds.length} guild(s) lost`
    )
    for (const guildId of guilds) {
      this.aqua?._recreateLostPlayer?.(guildId, this, 'worker_failed', 5001)
    }
  }

  _getPlayer(guildId) {
    return guildId ? this.aqua?.players?.get?.(guildId) : null
  }

  // The socket is open; the node is not usable until its ready and the
  // REST check (see _attemptReady).
  _handleOpen() {
    this._emitDebug('WebSocket open, waiting for ready')
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.ws.open', {
        node: this.name,
        reconnectAttempted: this.reconnectAttempted
      })
    }
  }

  _handleError(error) {
    const err = error instanceof Error ? error : new Error(String(error))
    this.aqua.emit(AqualinkEvents.NodeError, this, err)
  }

  _handleMessage(data, isBinary) {
    this._lastAliveAt = Date.now()
    if (isBinary) return

    let payload
    try {
      payload = JSON.parse(data)
    } catch (err) {
      this._emitDebug(() => `Invalid JSON from Lavalink: ${err.message}`)
      return
    }

    const op = payload?.op
    if (!op) return

    if (op === OPS_PLAYER_UPDATE)
      this._emitToPlayer(AqualinkEvents.PlayerUpdate, payload)
    else if (op === OPS_EVENT) {
      if (payload.type === 'WorkerFailedEvent') this._handleWorkerFailed(payload)
      // NodeLink's network status, sent to one player per session but
      // about the whole node.
      else if (payload.type === 'ConnectionStatusEvent')
        this.aqua.emit(AqualinkEvents.NodeConnectionStatus, this, payload)
      else this._emitToPlayer('event', payload)
    }
    else if (op === OPS_STATS) {
      this._lastStatsAt = this._lastAliveAt
      this._updateStats(payload)
    } else if (op === OPS_READY) {
      if (this._attempt) this._attemptReady(this._attempt, payload)
      else this._handleReady(payload)
    }
    else this._handleCustomStringOp(op, payload)
  }

  _emitToPlayer(eventName, payload) {
    const player = this._getPlayer(payload?.guildId)
    // A voice close from a node the player has moved off is about a
    // connection that no longer matters, and can land after the new
    // node's voice is up.
    if (
      player?.nodes &&
      player.nodes !== this &&
      payload?.type === 'WebSocketClosedEvent'
    ) {
      if (this.aqua?.debugTrace) {
        this.aqua._trace('player.socketClosed.foreignNode', {
          guildId: player.guildId,
          node: this.name,
          code: payload.code
        })
      }
      return
    }
    if (!player?.emit) {
      if (eventName === 'event')
        this._adoptHolds?.get(String(payload?.guildId))?.push(payload)
      return
    }
    try {
      player.emit(eventName, payload)
    } catch (err) {
      this._emitError(`Player emit error: ${_functions.errMsg(err)}`)
    }
  }

  _handleCustomStringOp(op, payload) {
    if (_functions.isLyricsOp(op)) {
      this.aqua.emit(
        op,
        this._getPlayer(payload.guildId),
        payload.track || null,
        payload
      )
      return
    }
    this.aqua.emit(AqualinkEvents.NodeCustomOp, this, op, payload)
    this._emitDebug(() => `Unknown op from Lavalink: ${op}`)
  }

  // A connection that was ready closed. (An attempt's socket closing
  // before that is the attempt failing, see _failAttempt.)
  _handleClose(code, reason) {
    this.connected = false
    this.state = this.isDestroyed ? NODE_STATE.IDLE : NODE_STATE.RECONNECTING
    this._isConnecting = false
    this._clearStableReset()

    this.aqua.emit(AqualinkEvents.NodeDisconnect, this, {
      code,
      reason: _functions.reasonToString(reason)
    })
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.ws.close', {
        node: this.name,
        code,
        reason: _functions.reasonToString(reason),
        hasSessionId: !!this.sessionId
      })
    }

    if (this.isDestroyed) return

    const isFatal = FATAL_CLOSE_CODES.includes(code)
    if (
      code !== Node.WS_CLOSE_NORMAL &&
      code !== 1001 &&
      isFatal &&
      this.sessionId
    ) {
      this._clearSession()
    }

    const shouldReconnect =
      (code !== Node.WS_CLOSE_NORMAL || this.infiniteReconnects) && !isFatal

    if (!shouldReconnect) {
      if (code === 4011) this._clearSession()
      this._emitError(
        new Error(`WebSocket closed (code ${code}). Not reconnecting.`)
      )
      this.destroy(true)
      return
    }

    // Moving the players on a 1006 went through a voice handover on another
    // node for audio that had never stopped, when the link usually comes
    // back within seconds.
    if (code === Node.WS_CLOSE_ABNORMAL && this._holdLink()) {
      this._scheduleReconnect()
      return
    }
    this._moveLinkPlayers()
    this._scheduleReconnect()
  }

  // Starts the grace for a broken link, or carries on with the one running
  // (an attempt that opened and broke again before ready). False when there
  // is none to give.
  _holdLink() {
    if (this._linkGrace) return true
    const ms = Number(this.aqua?.failoverOptions?.linkGraceMs)
    if (!(ms > 0)) return false
    // Resolves to whether a guild's held requests may still be sent.
    const gate = { promise: null, open: null }
    const bound = setTimeout(
      () => gate.open(this._holdsGuild),
      ms + Node.LINK_GATE_MAX_MS
    )
    unrefTimer(bound)
    gate.promise = new Promise((resolve) => {
      gate.open = (send) => {
        clearTimeout(bound)
        if (this._linkGate === gate) this._linkGate = null
        resolve(send)
      }
    })
    const since = Date.now()
    const grace = {
      since,
      until: since + ms,
      attempt: 0,
      timer: null,
      gate,
      // When the first HTTP answer to an attempt came, 0 if none has.
      answeredAt: 0
    }
    grace.timer = setTimeout(() => {
      if (this._linkGrace !== grace) return
      this._emitDebug(`Link to ${this.name} still down after ${ms} ms`)
      this._moveLinkPlayers('grace_expired')
      this._scheduleReconnect()
    }, ms)
    unrefTimer(grace.timer)
    this._linkGrace = grace
    this._linkGate = gate
    this._linkDrops++
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.link.grace', {
        node: this.name,
        ms,
        players: this.players?.size || 0
      })
    }
    this.aqua.emit(AqualinkEvents.NodeReconnect, this, {
      infinite: !!this.infiniteReconnects,
      attempt: 1,
      backoffTime: 0,
      linkGrace: true
    })
    return true
  }

  // Ends a grace by moving its players: the node is gone, or something
  // other than a broken link closed it. Their held requests wait for the
  // move and then go out only for a player that is still here; a moved
  // player took its state, and any change those requests carried, with it.
  _moveLinkPlayers(reason = 'node_closed') {
    const grace = this._linkGrace
    this._linkGrace = null
    if (grace) clearTimeout(grace.timer)
    if (grace && this.aqua?.debugTrace) {
      this.aqua._trace('node.link.move', {
        node: this.name,
        reason,
        downMs: Date.now() - grace.since
      })
    }
    const moving = Promise.resolve(this.aqua?.handleNodeFailover?.(this))
    if (!grace) return
    moving.catch(_functions.noop).then(() => {
      // Players the failover could not place stay held here until the node
      // is ready again or the gate's bound runs out.
      if (!this.isUsable && this._hasLivePlayers()) return
      grace.gate.open(this._holdsGuild)
    })
  }

  _hasLivePlayers() {
    for (const player of this.players || []) if (!player.destroyed) return true
    return false
  }

  // A ready during the grace. Resumed: the players are still there and
  // still playing, so nothing is moved; the node is asked which players it
  // holds, in case one went with a worker meanwhile. Not resumed: the node
  // restarted and the session's players are rebuilt (_handleReady), so the
  // old requests are dropped.
  async _restoreLink(grace, resumed) {
    clearTimeout(grace.timer)
    if (!resumed) {
      grace.gate.open(() => false)
      return
    }
    const players = []
    for (const player of this.players || []) {
      if (!player.destroyed) players.push(String(player.guildId))
    }
    const missing = new Set()
    if (players.length) {
      try {
        const remote = await this.rest.makeRequest(
          'GET',
          `${this.rest._getSessionPath()}/players`,
          undefined,
          { timeout: Node.LINK_ATTEMPT_TIMEOUT }
        )
        if (Array.isArray(remote)) {
          const held = new Set(remote.map((p) => String(p?.guildId)))
          for (const id of players) if (!held.has(id)) missing.add(id)
        }
      } catch (err) {
        this._emitDebug(
          () =>
            `Player check after link restore failed on ${this.name}: ${_functions.errMsg(err)}`
        )
      }
    }
    if (this.isDestroyed) return
    grace.gate.open((guildId) => !missing.has(String(guildId)))
    for (const id of missing) {
      this.aqua?._recreateLostPlayer?.(id, this, 'player_missing', null)
    }
    const downMs = Date.now() - grace.since
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.link.restored', {
        node: this.name,
        downMs,
        players: players.length,
        missing: missing.size
      })
    }
    this.aqua?.emit(AqualinkEvents.NodeLinkRestored, this, {
      downMs,
      players: players.length,
      missing: missing.size
    })
  }

  // The next quick attempt inside the grace. None once the budget cannot
  // fit another; the grace's timer then moves the players.
  _scheduleLinkRetry() {
    const grace = this._linkGrace
    const delays = Node.LINK_RETRY_DELAYS
    const now = Date.now()
    let delay = delays[Math.min(grace.attempt, delays.length - 1)]
    // After a first HTTP answer, one attempt lands when it can confirm it.
    if (grace.answeredAt) {
      const confirmIn = grace.answeredAt + Node.LINK_ANSWER_CONFIRM_MS - now
      delay = Math.min(delay, Math.max(0, confirmIn))
    }
    const left = grace.until - now
    if (delay >= left) return
    grace.attempt++
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.link.retry', {
        node: this.name,
        attempt: grace.attempt,
        delay,
        left
      })
    }
    this.reconnectTimeoutId = setTimeout(this._boundHandlers.connect, delay)
    unrefTimer(this.reconnectTimeoutId)
  }

  // The one place a next attempt is planned: a link retry inside a grace,
  // else the backoff. Nothing is planned while an attempt is in flight; it
  // plans its own successor when it fails.
  _scheduleReconnect() {
    this._clearReconnectTimeout()
    if (this.isDestroyed || this._attempt) return
    if (this._linkGrace) return this._scheduleLinkRetry()

    const attempt = ++this.reconnectAttempted
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.ws.reconnect.scheduled', {
        node: this.name,
        attempt,
        infinite: !!this.infiniteReconnects
      })
    }

    if (!this.infiniteReconnects && attempt > this.reconnectTries) {
      this._emitError(
        new Error(`Max reconnection attempts reached (${this.reconnectTries})`)
      )
      this.destroy(true)
      return
    }

    const backoffTime = this._calcBackoff(attempt)
    this.aqua.emit(AqualinkEvents.NodeReconnect, this, {
      infinite: !!this.infiniteReconnects,
      attempt,
      backoffTime
    })
    this.reconnectTimeoutId = setTimeout(
      this._boundHandlers.connect,
      backoffTime
    )
    unrefTimer(this.reconnectTimeoutId)
  }

  _calcBackoff(attempt) {
    const delay = Math.min(
      this.reconnectTimeout * Node.BACKOFF_FACTOR ** (attempt - 1),
      Node.MAX_BACKOFF
    )
    return Math.round(delay * (1 - Node.BACKOFF_JITTER * Math.random()))
  }

  _clearReconnectTimeout() {
    if (!this.reconnectTimeoutId) return
    clearTimeout(this.reconnectTimeoutId)
    this.reconnectTimeoutId = null
  }

  _armStableReset() {
    this._clearStableReset()
    this._stableTimer = setTimeout(() => {
      this._stableTimer = null
      this.reconnectAttempted = 0
    }, Node.STABLE_RESET_MS)
    unrefTimer(this._stableTimer)
  }

  _clearStableReset() {
    if (!this._stableTimer) return
    clearTimeout(this._stableTimer)
    this._stableTimer = null
  }

  // One attempt: dial, the ready op, then a REST check, all inside one
  // deadline. A node is usable only once all three are done; any of them
  // failing is one failure with one cause (nodeAttempt, nodeError). Calls
  // while an attempt is in flight get that attempt.
  connect() {
    if (this.isDestroyed) return Promise.reject(new Error('Node is destroyed'))
    if (this._attempt) return this._attempt.promise

    const state = this.ws?.readyState
    if (state === WS_STATES.OPEN) {
      this._emitDebug('WebSocket already connected')
      return Promise.resolve()
    }
    // A ready socket that is closing: its close still has to run.
    if (state === WS_STATES.CONNECTING || state === WS_STATES.CLOSING) {
      this._emitDebug('WebSocket is connecting/closing; skipping new connect')
      return Promise.reject(new Error('WebSocket is closing'))
    }

    this._clearReconnectTimeout()
    this._isConnecting = true
    this.state = NODE_STATE.CONNECTING
    this._cleanup()

    // Inside a link grace an attempt gets only what is left of it.
    const now = Date.now()
    const grace = this._linkGrace
    const budget = grace
      ? Math.max(
          1,
          Math.min(this.timeout, Node.LINK_ATTEMPT_TIMEOUT, grace.until - now)
        )
      : this.timeout
    const attempt = {
      generation: ++this._generation,
      number: this._attemptsSinceReady + 1,
      startedAt: now,
      deadlineAt: now + budget,
      linkGrace: !!grace,
      phase: 'dial',
      abort: new AbortController(),
      timer: null,
      settle: null,
      promise: null,
      // A non-101 whose status is being asked of REST (see _probeUpgrade).
      probing: null,
      info: undefined,
      resumeSet: false
    }
    attempt.promise = new Promise((resolve, reject) => {
      attempt.settle = (error) => (error ? reject(error) : resolve())
    })
    attempt.timer = setTimeout(() => {
      this._failAttempt(
        attempt,
        attempt.probing
          ? { cause: 'non101', error: attempt.probing }
          : {
              cause: 'timeout',
              error: `no answer to ${PHASE_WAIT[attempt.phase]} within ${budget} ms`
            }
      )
    }, budget)
    unrefTimer(attempt.timer)
    this._attempt = attempt
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.ws.connect', {
        node: this.name,
        url: this.wsUrl,
        generation: attempt.generation,
        budget
      })
    }

    try {
      this._openSocket(attempt, budget)
    } catch (err) {
      this._failAttempt(attempt, _functions.failureCause(err, null))
    }
    return attempt.promise
  }

  _openSocket(attempt, budget) {
    const h = this._boundHandlers
    const current = () => this._attempt === attempt
    let closed = false
    const onClose = (code, reason) => {
      // Once per socket: a dead socket's close can arrive after it was
      // already run by hand (see _closeDeadSocket).
      if (closed) return
      closed = true
      this._clearHeartbeat()
      if (!current()) return h.close(code, reason)
      if (attempt.probing) return
      this._failAttempt(attempt, {
        cause: 'closed',
        code,
        error: _functions.reasonToString(reason)
      })
    }
    const onOpen = (ws) => {
      if (!current()) return
      attempt.phase = 'ready'
      this._startHeartbeat(ws, onClose)
      h.open()
    }
    const onError = (error) => {
      // A ready socket's error is reported; its close follows.
      if (!current()) return h.error(error)
      const status = _functions.upgradeStatus(error)
      if (status === 0) return this._probeUpgrade(attempt, error)
      this._failAttempt(attempt, _functions.failureCause(error, status))
    }

    if (this._wsIsBun) {
      const ws = new WebSocketImpl(this.wsUrl, { headers: this._headers })
      ws.binaryType = 'arraybuffer'

      const offs = []
      const add = (type, fn, once = false) => {
        const wrapped = once
          ? (ev) => {
              try {
                ws.removeEventListener(type, wrapped)
              } catch {}
              fn(ev)
            }
          : fn
        ws.addEventListener(type, wrapped)
        offs.push(() => {
          try {
            ws.removeEventListener(type, wrapped)
          } catch {}
        })
      }

      add('open', () => onOpen(ws), true)
      add('pong', h.pong)
      add('error', (event) => {
        const err = event?.error
        onError(
          err instanceof Error
            ? err
            : new Error(event?.message || 'WebSocket error')
        )
      })
      add('message', (event) => {
        const data = event?.data
        if (typeof data === 'string') h.message(data, false)
        else h.message(data, true)
      })
      add(
        'close',
        (event) => {
          onClose(
            typeof event?.code === 'number' ? event.code : Node.WS_CLOSE_NORMAL,
            typeof event?.reason === 'string' ? event.reason : ''
          )
        },
        true
      )

      this._bunCleanup = () => {
        for (let i = 0; i < offs.length; i++) offs[i]()
      }
      this.ws = ws
      return
    }

    const ws = new WebSocketImpl(this.wsUrl, {
      headers: this._headers,
      perMessageDeflate: false,
      handshakeTimeout: budget,
      maxPayload: this.maxPayload,
      skipUTF8Validation: this.skipUTF8Validation
    })
    ws.once('open', () => onOpen(ws))
    ws.on('error', onError)
    ws.on('message', h.message)
    ws.on('pong', h.pong)
    ws.once('close', onClose)
    this.ws = ws
  }

  // An older Bun says only that the upgrade was not answered with 101. The
  // node's REST, asked with the same password, tells a refused password
  // from a node that is down behind its proxy.
  _probeUpgrade(attempt, error) {
    if (attempt.probing) return
    attempt.probing = _functions.errMsg(error)
    const timeout = Math.max(
      1,
      Math.min(Node.READY_REST_TIMEOUT, attempt.deadlineAt - Date.now())
    )
    this.rest
      .makeRequest('GET', '/v4/info', undefined, {
        signal: attempt.abort.signal,
        timeout
      })
      .then(
        () => null,
        (err) => _functions.statusCode(err)
      )
      .then((status) => {
        const auth = status === 401 || status === 403
        this._failAttempt(attempt, {
          cause: auth ? 'auth' : 'non101',
          status: status || null,
          error: attempt.probing
        })
      })
  }

  // The ready op on the attempt's socket: the session exists. The attempt
  // ends once the node's REST has answered for it too.
  _attemptReady(attempt, payload) {
    if (attempt.phase !== 'ready') {
      this._emitDebug(`Extra ready from ${this.name} during its REST check`)
      return
    }
    if (!payload?.sessionId) {
      this._failAttempt(attempt, {
        cause: 'invalid',
        error: 'ready payload without a sessionId'
      })
      return
    }
    attempt.phase = 'rest'
    this._checkRest(attempt, payload.sessionId).then(
      () => this._completeAttempt(attempt, payload),
      (err) => this._failAttempt(attempt, _functions.failureCause(err))
    )
  }

  // The node info (isNodelink is read off it before nodeConnect), and the
  // session's resume settings once per session: a resumed session keeps
  // the ones the node accepted. Both are bounded by the attempt.
  async _checkRest(attempt, sessionId) {
    const options = () => ({
      signal: attempt.abort.signal,
      timeout: Math.max(
        1,
        Math.min(Node.READY_REST_TIMEOUT, attempt.deadlineAt - Date.now())
      )
    })
    const checks = []
    const patch = this.autoResume && this._resumeSession !== sessionId
    if (patch) {
      const body = { resuming: true, timeout: this.resumeTimeout }
      checks.push(
        this.rest
          .makeRequest('PATCH', `/v4/sessions/${sessionId}`, body, options())
          .catch((err) => {
            const status = _functions.answered(err)
            this._emitDebug(
              `Session resume settings refused (HTTP ${status}); not asked again for this session`
            )
          })
          .then(() => {
            attempt.resumeSet = true
          })
      )
    }
    const keepInfo = !this.aqua?.bypassChecks?.nodeFetchInfo
    if (keepInfo || !patch) {
      checks.push(
        this.rest.makeRequest('GET', '/v4/info', undefined, options()).then(
          (info) => {
            if (keepInfo) attempt.info = info || null
          },
          (err) => {
            const status = _functions.answered(err)
            if (keepInfo) attempt.info = null
            this._emitDebug(
              `Node info unavailable (HTTP ${status}); continuing without remote info`
            )
          }
        )
      )
    }
    await Promise.all(checks)
  }

  _completeAttempt(attempt, payload) {
    if (this._attempt !== attempt) return
    this._attempt = null
    clearTimeout(attempt.timer)
    this._isConnecting = false
    this._attemptsSinceReady = 0
    this.connected = true
    this.state = NODE_STATE.READY
    if (attempt.info !== undefined) {
      this.info = attempt.info
      this.isNodelink = !!attempt.info?.isNodelink
    }
    if (attempt.resumeSet) this._resumeSession = payload.sessionId
    this._armStableReset()
    const result = this._attemptResult(attempt, {
      ok: true,
      resumed: !!payload.resumed
    })
    attempt.settle()
    this.aqua.emit(AqualinkEvents.NodeAttempt, this, result)
    if (this.isDestroyed) return
    this._handleReady(payload, true).catch((err) =>
      this._emitError(`Ready handling failed: ${_functions.errMsg(err)}`)
    )
  }

  // Ends the attempt with its one cause, then plans the next one. Stale
  // calls (the attempt already ended, or the node was destroyed) do nothing.
  _failAttempt(attempt, { cause, status = null, code = null, error = null }) {
    if (this._attempt !== attempt) return
    this._attempt = null
    clearTimeout(attempt.timer)
    attempt.abort.abort()
    this._isConnecting = false
    this._cleanup()
    this._attemptsSinceReady++
    const fatal = cause === 'closed' && FATAL_CLOSE_CODES.includes(code)
    const stop = cause === 'auth' || fatal
    this.state = stop ? NODE_STATE.IDLE : NODE_STATE.RECONNECTING
    const result = this._attemptResult(attempt, {
      cause,
      status,
      code,
      error
    })
    const detail = [
      status ? `HTTP ${status}` : null,
      code ? `code ${code}` : null,
      error
    ].filter(Boolean)
    const err = new Error(
      `Attempt ${result.attempt} to ${this.name} failed waiting for ${PHASE_WAIT[result.phase]}: ${cause}${detail.length ? ` (${detail.join(', ')})` : ''}${stop ? '; not retrying' : ''}`
    )
    err.attempt = result
    attempt.settle(err)
    this.aqua.emit(AqualinkEvents.NodeAttempt, this, result)
    this.aqua.emit(AqualinkEvents.NodeError, this, err)
    if (this.isDestroyed) return

    if (fatal) {
      this._clearSession()
      this.destroy(true)
      return
    }
    // A refused password is not retried until connect() is called again.
    if (stop) {
      if (this._linkGrace) this._moveLinkPlayers('node_auth')
      return
    }
    const grace = this._linkGrace
    if (grace && cause === 'non101') {
      const now = Date.now()
      if (!grace.answeredAt) grace.answeredAt = now
      const confirmed = now - grace.answeredAt >= Node.LINK_ANSWER_CONFIRM_MS
      this._emitDebug(
        `Link to ${this.name} answered ${status || 'non-101'}${confirmed ? ': the node is down' : ', moving if it repeats'}`
      )
      if (confirmed) this._moveLinkPlayers('node_down')
    }
    this._scheduleReconnect()
  }

  _attemptResult(attempt, fields) {
    const result = {
      ok: false,
      generation: attempt.generation,
      attempt: attempt.number,
      phase: fields.ok ? null : attempt.phase,
      cause: null,
      status: null,
      code: null,
      error: null,
      resumed: null,
      linkGrace: attempt.linkGrace,
      ms: Date.now() - attempt.startedAt,
      ...fields
    }
    this.lastAttempt = result
    if (this.aqua?.debugTrace)
      this.aqua._trace('node.attempt', { node: this.name, ...result })
    return result
  }

  _startHeartbeat(ws, onClose) {
    this._clearHeartbeat()
    const interval = Node.HEARTBEAT_INTERVAL
    // Without ping() a quiet node would look dead, so only stats count.
    const canPing = typeof ws.ping === 'function'
    this._lastAliveAt = Date.now()
    this._lastStatsAt = 0
    let lastTick = this._lastAliveAt
    this._heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WS_STATES.OPEN) return
      const now = Date.now()
      // A late tick means this process stalled, not the node: the pong can
      // be waiting behind the stall, read only after this timer has run.
      const late = now - lastTick > 1.5 * interval
      lastTick = now
      const silent = now - this._lastAliveAt
      const statsAge = this._lastStatsAt ? now - this._lastStatsAt : 0
      if (late) {
        if (canPing) {
          try {
            ws.ping()
          } catch {}
        }
      } else if (canPing && silent >= 2 * interval) {
        this._closeDeadSocket(ws, onClose, `no reply for ${silent} ms`)
      } else if (statsAge >= Node.STATS_TIMEOUT) {
        this._closeDeadSocket(ws, onClose, `no stats for ${statsAge} ms`)
      } else if (canPing) {
        try {
          ws.ping()
        } catch {}
      }
    }, interval)
    unrefTimer(this._heartbeatTimer)
  }

  _clearHeartbeat() {
    if (!this._heartbeatTimer) return
    clearInterval(this._heartbeatTimer)
    this._heartbeatTimer = null
  }

  // Closes the socket without a handshake, so the normal disconnect path
  // runs: nodeDisconnect, failover of its players, reconnect.
  _closeDeadSocket(ws, onClose, reason) {
    this._clearHeartbeat()
    this._emitError(
      new Error(`Node ${this.name} stopped responding (${reason}), closing`)
    )
    try {
      if (typeof ws.terminate === 'function') ws.terminate()
      else ws.close()
    } catch {}
    // close() (Bun without terminate()) can wait for a close frame the peer
    // will never send.
    const timer = setTimeout(() => {
      if (this.isDestroyed || this.ws !== ws) return
      this._cleanup()
      onClose(1006, reason)
    }, Node.DEAD_CLOSE_GRACE)
    unrefTimer(timer)
  }

  _cleanup() {
    const ws = this.ws
    if (!ws) return

    this._clearHeartbeat()

    if (this._wsIsBun) {
      try {
        this._bunCleanup?.()
      } catch {}
      this._bunCleanup = null
    } else {
      ws.removeAllListeners?.()
      ws.on?.('error', _functions.noop)
    }

    try {
      const state = ws.readyState
      if (state === WS_STATES.OPEN || state === WS_STATES.CONNECTING) {
        ws.close(Node.WS_CLOSE_NORMAL)
      } else if (!this._wsIsBun && state !== WS_STATES.CLOSED) {
        ws.terminate?.()
      }
    } catch (err) {
      this._emitError(`WebSocket cleanup error: ${_functions.errMsg(err)}`)
    }

    this.ws = null
  }

  destroy(clean = false) {
    if (this.isDestroyed) return

    this.isDestroyed = true
    const attempt = this._attempt
    this._attempt = null
    if (attempt) {
      clearTimeout(attempt.timer)
      attempt.abort.abort()
      attempt.settle(new Error('Node destroyed while connecting'))
    }
    this.state = NODE_STATE.IDLE
    this._isConnecting = false
    this._clearReconnectTimeout()
    this._clearStableReset()
    this._cleanup()
    if (this._linkGrace) clearTimeout(this._linkGrace.timer)
    this._linkGrace = null
    this._linkGate?.open(() => false)

    if (!clean) this.aqua.handleNodeFailover?.(this)

    this.connected = false
    this.aqua._destroyNode?.(this.name)
    this.aqua.emit(AqualinkEvents.NodeDestroy, this)

    this.rest?.destroy?.()

    this.info = null
    this.rest = null
    this.aqua = null
    this._headers = null
    this.stats = null

    privateData.delete(this)
  }

  async getStats() {
    if (this.connected) return this.stats

    try {
      const newStats = await this.rest.getStats()
      if (newStats) this._updateStats(newStats)
    } catch (err) {
      this._emitError(`Failed to fetch node stats: ${_functions.errMsg(err)}`)
    }

    return this.stats
  }

  _updateStats(payload) {
    if (!payload || !this.stats) return
    const s = this.stats
    this.statsUpdatedAt = Date.now()
    // Selection reads these, and nothing used to tell it they had moved.
    this.aqua?._invalidateCache?.()

    if (payload.players !== undefined) s.players = payload.players
    if (payload.playingPlayers !== undefined)
      s.playingPlayers = payload.playingPlayers
    if (payload.uptime !== undefined) s.uptime = payload.uptime
    if (payload.ping !== undefined) s.ping = payload.ping

    // NodeLink omits capacity when none is configured, so a node that drops it
    // must not keep its old number.
    const max = payload.capacity?.maxPlayingPlayers
    if (Number.isFinite(max) && max > 0) s.capacity = { maxPlayingPlayers: max }
    else delete s.capacity

    const m = s.memory,
      pm = payload.memory
    if (pm) {
      if (pm.free !== undefined) m.free = pm.free
      if (pm.used !== undefined) m.used = pm.used
      if (pm.allocated !== undefined) m.allocated = pm.allocated
      if (pm.reservable !== undefined) m.reservable = pm.reservable
    }
    // Like capacity: a node that stops reporting its memory room must not
    // keep an old number, so a frame without a field removes it.
    for (const key of MEMORY_ROOM_KEYS) {
      if (Number.isFinite(pm?.[key])) m[key] = pm[key]
      else delete m[key]
    }
    if (typeof pm?.limitSource === 'string') m.limitSource = pm.limitSource
    else delete m.limitSource

    if (payload.cpu) {
      const c = s.cpu,
        pc = payload.cpu
      if (pc.cores !== undefined) c.cores = pc.cores
      if (pc.systemLoad !== undefined) c.systemLoad = pc.systemLoad
      if (pc.nodelinkLoad !== undefined) {
        c.nodelinkLoad = pc.nodelinkLoad
        delete c.lavalinkLoad
      } else if (pc.lavalinkLoad !== undefined) {
        c.lavalinkLoad = pc.lavalinkLoad
        delete c.nodelinkLoad
      }
    }

    if (payload.frameStats) {
      const f = s.frameStats,
        pf = payload.frameStats
      if (pf.sent !== undefined) f.sent = pf.sent
      if (pf.nulled !== undefined) f.nulled = pf.nulled
      if (pf.deficit !== undefined) f.deficit = pf.deficit
    }
  }

  // connecting: the ready ended a connection attempt, which nodeConnect
  // announces once stale players are dealt with.
  async _handleReady(payload, connecting = false) {
    const sessionId = payload?.sessionId
    if (!sessionId) {
      this._emitError('Ready payload missing sessionId')
      return
    }

    // Settled before anything awaits, so the grace cannot also move them.
    const grace = this._linkGrace
    this._linkGrace = null

    const oldSessionId = this.sessionId
    const sessionInvalidated = !payload.resumed && !!oldSessionId
    const sessionChanged = sessionInvalidated && oldSessionId !== sessionId

    this.sessionId = sessionId
    this.resumed = !!payload.resumed
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.ready.packet', {
        node: this.name,
        resumed: !!payload.resumed,
        oldSessionId,
        newSessionId: sessionId
      })
    }
    this.rest.setSessionId(sessionId)
    this._headers['Session-Id'] = sessionId
    if (grace) {
      this._restoreLink(grace, !!payload.resumed).catch((err) =>
        this._emitError(`Link restore failed: ${_functions.errMsg(err)}`)
      )
    } else {
      // The grace ended (its failover may still be running): held requests
      // go out for players still here, or are dropped with the session.
      this._linkGate?.open(payload.resumed ? this._holdsGuild : () => false)
    }
    this._endLeftCopies(!!payload.resumed)

    if (sessionInvalidated && this.aqua?.players) {
      this._emitDebug(
        `Session invalidated (resumed=${!!payload.resumed}, old=${oldSessionId}, new=${sessionId}), invalidating stale players`
      )
      try {
        await this.aqua._storeBrokenPlayers?.(this)
      } catch (e) {
        this._emitDebug(
          `Failed to snapshot stale players before invalidation: ${e?.message || e}`
        )
      }
      for (const [, player] of this.aqua.players) {
        if (player?.nodes === this || player?.nodes?.name === this.name) {
          if (player.connection) {
            player.connection._lastEndpoint = null
            player.connection._stateFlags |= 512
          }
        }
      }

      const playersToDestroy = []
      for (const [guildId, player] of this.aqua.players) {
        if (player?.nodes === this || player?.nodes?.name === this.name) {
          playersToDestroy.push({ guildId, player })
        }
      }
      for (const { guildId, player } of playersToDestroy) {
        try {
          this._emitDebug(
            `Invalidating stale player for guild ${guildId} without voice disconnect`
          )
          player?.destroy?.({
            preserveClient: true,
            skipRemote: true,
            preserveMessage: true,
            preserveTracks: true,
            preserveReconnecting: true
          })
          if (this.aqua.players.get(String(guildId)) === player) {
            this.aqua.players.delete(String(guildId))
          }
          this.players?.delete?.(player)
        } catch (e) {
          this._emitDebug(
            `Failed to invalidate stale player ${guildId}: ${e?.message || e}`
          )
        }
      }
    }

    if (this.isDestroyed || this.sessionId !== sessionId) return
    if (connecting) this.aqua.emit(AqualinkEvents.NodeConnect, this)
    this.aqua.emit(AqualinkEvents.NodeReady, this, {
      resumed: !!payload.resumed,
      sessionChanged,
      sessionInvalidated
    })

    if (this.autoResume) {
      setImmediate(() => {
        if (this.isDestroyed || this.sessionId !== sessionId) return
        this._resumePlayers().catch((err) => {
          this._emitError(`_resumePlayers failed: ${_functions.errMsg(err)}`)
        })
      })
    }
  }

  // A guild's player was moved off this node without a DELETE. Ended now if
  // the node can be reached, else when its session comes back resumed (a
  // new session no longer has it).
  // options go to the DELETE (a recovery bounds it by its own deadline).
  _leaveCopy(guildId, options = null) {
    const id = String(guildId)
    if (this.isUsable && !this.inLinkGrace) this._endCopy(id, options)
    else this._leftCopies.add(id)
  }

  _endLeftCopies(resumed) {
    const copies = this._leftCopies
    this._leftCopies = new Set()
    if (!resumed) return
    for (const guildId of copies) {
      if (!this._holdsGuild(guildId)) this._endCopy(guildId)
    }
  }

  _endCopy(guildId, options = null) {
    this.rest.destroyPlayer(guildId, options).catch((err) =>
      this._emitDebug(
        () =>
          `Could not end the copy of guild ${guildId} left on ${this.name}: ${_functions.errMsg(err)}`
      )
    )
  }

  // The session's resume settings were sent by the attempt's REST check.
  // A new session's players rejoin voice here; a resumed one still has its
  // players, voice included, so nothing is sent to Discord for it.
  async _resumePlayers() {
    if (!this.sessionId) return
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.resume.begin', {
        node: this.name,
        sessionId: this.sessionId,
        resumed: this.resumed,
        players: this.aqua?.players?.size || 0
      })
    }

    if (this.aqua?.players && !this.resumed) {
      const PLAYER_BATCH_SIZE = 20
      const playersToResume = []
      for (const [guildId, player] of this.aqua.players) {
        if (
          (player?.nodes === this || player?.nodes?.name === this.name) &&
          player.voiceChannel &&
          !player.destroyed
        ) {
          playersToResume.push({ guildId, player })
        }
      }

      for (let i = 0; i < playersToResume.length; i += PLAYER_BATCH_SIZE) {
        const batch = playersToResume.slice(i, i + PLAYER_BATCH_SIZE)
        await Promise.allSettled(
          batch.map(async ({ guildId, player }) => {
            try {
              this._emitDebug(`Rejoining voice for guild ${guildId} on resume`)
              if (this.aqua?.debugTrace) {
                this.aqua._trace('node.resume.rejoin', {
                  node: this.name,
                  guildId,
                  voiceChannel: player.voiceChannel
                })
              }
              player.connect({
                voiceChannel: player.voiceChannel,
                deaf: player.deaf,
                mute: player.mute
              })
            } catch (e) {
              this._emitDebug(
                `Failed to rejoin voice for ${guildId}: ${e?.message || e}`
              )
            }
          })
        )
      }
    }

    if (this.aqua.loadPlayers && this.aqua.players.size === 0) {
      await this.aqua.loadPlayers()
    }
  }

  _emitError(error) {
    const errorObj = error instanceof Error ? error : new Error(String(error))
    emitOperationalError(this.aqua, this, errorObj)
  }

  _emitDebug(message) {
    if (!this.aqua?.listenerCount?.(AqualinkEvents.Debug)) return
    this.aqua.emit(
      AqualinkEvents.Debug,
      this.name,
      typeof message === 'function' ? message() : message
    )
  }
}

module.exports = Node

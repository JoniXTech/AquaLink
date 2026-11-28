const { Buffer } = require('node:buffer')
const { Agent: HttpsAgent, request: httpsRequest } = require('node:https')
const { Agent: HttpAgent, request: httpRequest } = require('node:http')
const http2 = require('node:http2')
const {
  createBrotliDecompress,
  createUnzip,
  brotliDecompressSync,
  unzipSync,
  createZstdDecompress,
  zstdDecompressSync
} = require('node:zlib')

const { emitOperationalError } = require('./Reporting')
const { RestLimiter, abortError, HIGH } = require('./RestLimiter')

const unrefTimer = (t) => {
  try {
    t?.unref?.()
  } catch {}
}

const HAS_ZSTD =
  typeof createZstdDecompress === 'function' &&
  typeof zstdDecompressSync === 'function'

const BASE64_LOOKUP = new Uint8Array(256)
for (let i = 65; i <= 90; i++) BASE64_LOOKUP[i] = 1
for (let i = 97; i <= 122; i++) BASE64_LOOKUP[i] = 1
for (let i = 48; i <= 57; i++) BASE64_LOOKUP[i] = 1
BASE64_LOOKUP[43] =
  BASE64_LOOKUP[47] =
  BASE64_LOOKUP[61] =
  BASE64_LOOKUP[95] =
  BASE64_LOOKUP[45] =
    1

const ENCODING_NONE = 0,
  ENCODING_BR = 1,
  ENCODING_GZIP = 2,
  ENCODING_DEFLATE = 3,
  ENCODING_ZSTD = 4
const MAX_RESPONSE_SIZE = 10485760
const COMPRESSION_MIN_SIZE = 1024
const API_VERSION = 'v4'
// Searches, decodes and lyrics. Everything else is a player, session, voice
// or node-control call and goes in the lane that is never made to wait.
const LOW_PRIORITY_PREFIXES = Object.freeze([
  '/v4/loadtracks',
  '/v4/decodetrack',
  '/v4/decodetracks',
  '/v4/lyrics',
  '/v4/loadlyrics',
  '/v4/routeplanner'
])
const UTF8 = 'utf8'
const JSON_CT = 'application/json'
const HTTP2_THRESHOLD = 1024
const MAX_HEADER_POOL = 10
const DEFAULT_MAX_SOCKETS = 128
const H2_TIMEOUT = 60000
// NodeLink admits two concurrent operations per (session, guild) and answers
// a third with 429 without applying it, so one guild's player requests go out
// one at a time, in the order they were made. A 429 is retried after its
// Retry-After, a few times only: every rejection raises the guild's abuse
// score, and enough of them quarantine it for 15 s.
const GUILD_PLAYER_PATH = /\/sessions\/[^/]+\/players\/(\d+)/
const PLAYER_RETRY_ATTEMPTS = 3
const PLAYER_RETRY_MAX_WAIT = 15000
const PLAYER_RETRY_JITTER = 250

const linkDropped = () => {
  const err = new Error(
    'Request dropped: the node link went down and the player moved'
  )
  err.code = 'NODE_LINK_DROPPED'
  return err
}

const ERRORS = Object.freeze({
  NO_SESSION: new Error('Session ID required'),
  INVALID_TRACK: new Error('Invalid encoded track format'),
  INVALID_TRACKS: new Error('One or more tracks have invalid format'),
  RESPONSE_TOO_LARGE: new Error('Response too large'),
  RESPONSE_ABORTED: new Error('Response aborted')
})

const _functions = {
  isValidBase64(str) {
    if (typeof str !== 'string' || !str) return false
    const len = str.length
    if (len % 4 === 1) return false
    for (let i = 0; i < len; i++) {
      if (!BASE64_LOOKUP[str.charCodeAt(i)]) return false
    }
    return true
  },

  getEncodingType(header) {
    if (!header) return ENCODING_NONE
    const c = header.charCodeAt(0)

    if (c === 122 && header.startsWith('zstd')) return ENCODING_ZSTD
    if (c === 120 && header.startsWith('x-zstd')) return ENCODING_ZSTD

    if (c === 98 && header.startsWith('br')) return ENCODING_BR
    if (c === 103 && header.startsWith('gzip')) return ENCODING_GZIP
    if (c === 100 && header.startsWith('deflate')) return ENCODING_DEFLATE
    return ENCODING_NONE
  },

  isJsonContent(ct) {
    return ct && ct.charCodeAt(0) === 97 && ct.includes(JSON_CT)
  },

  parseBody(data, contentType, forceJson) {
    const isJson = forceJson || this.isJsonContent(contentType)
    if (isJson) {
      return JSON.parse(data)
    }
    return typeof data === 'string' ? data : data.toString(UTF8)
  },

  createHttpError(status, method, url, headers, body, statusMessage) {
    const err = new Error(`HTTP ${status} ${method} ${url}`)
    err.statusCode = status
    err.headers = headers
    err.body = body
    err.url = url
    if (statusMessage !== undefined) err.statusMessage = statusMessage
    return err
  },

  createDecompressor(type) {
    if (type === ENCODING_ZSTD) {
      if (!HAS_ZSTD)
        throw new Error(
          'Unsupported content-encoding: zstd (zlib zstd APIs not available in this Node runtime)'
        )
      return createZstdDecompress()
    }
    return type === ENCODING_BR ? createBrotliDecompress() : createUnzip()
  },

  // Milliseconds to wait before retrying a rejected player request, or -1
  // when it should not be retried.
  retryDelay(error) {
    if ((error?.statusCode || error?.response?.statusCode) !== 429) return -1
    const header = error.headers?.['retry-after']
    const seconds = Number(Array.isArray(header) ? header[0] : header)
    const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000
    if (wait > PLAYER_RETRY_MAX_WAIT) return -1
    return wait + Math.floor(Math.random() * PLAYER_RETRY_JITTER)
  },

  sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError(signal.reason))
      const onAbort = () => {
        clearTimeout(timer)
        reject(abortError(signal.reason))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  },

  decompressSync(buf, type) {
    if (type === ENCODING_ZSTD) {
      if (!HAS_ZSTD)
        throw new Error(
          'Unsupported content-encoding: zstd (zlib zstd APIs not available in this Node runtime)'
        )
      return zstdDecompressSync(buf)
    }
    return type === ENCODING_BR ? brotliDecompressSync(buf) : unzipSync(buf)
  }
}

class Rest {
  constructor(aqua, node) {
    this.aqua = aqua
    this.node = node
    this.sessionId = node.sessionId
    this._sessionGeneration = 0
    // node.timeout is the WS handshake timeout and was assigned after this
    // constructor ran, so this silently read undefined and every REST call
    // used the 30000 fallback whatever was configured. REST has its own
    // option now, and the node sets it before constructing Rest.
    this.timeout = node.restTimeout || 30000

    const protocol = node.ssl ? 'https:' : 'http:'
    const host =
      node.host.includes(':') && !node.host.startsWith('[')
        ? `[${node.host}]`
        : node.host
    this.baseUrl = `${protocol}//${host}:${node.port}`
    this._apiBase = `/${API_VERSION}`

    this._endpoints = Object.freeze({
      loadtracks: `${this._apiBase}/loadtracks?identifier=`,
      decodetrack: `${this._apiBase}/decodetrack?encodedTrack=`,
      decodetracks: `${this._apiBase}/decodetracks`,
      stats: `${this._apiBase}/stats`,
      info: `${this._apiBase}/info`,
      version: `/version`,
      routeplanner: Object.freeze({
        status: `${this._apiBase}/routeplanner/status`,
        freeAddress: `${this._apiBase}/routeplanner/free/address`,
        freeAll: `${this._apiBase}/routeplanner/free/all`
      }),
      lyrics: `${this._apiBase}/lyrics`
    })

    const acceptEncoding = HAS_ZSTD
      ? 'zstd, br, gzip, deflate'
      : 'br, gzip, deflate'

    this.defaultHeaders = Object.freeze({
      Authorization: String(node.auth || node.password || ''),
      Accept: 'application/json, */*;q=0.5',
      'Accept-Encoding': acceptEncoding,
      'User-Agent': `Aqualink/${aqua?.version || '1.0'} (Node.js ${process.version})`
    })

    this._headerPool = []
    this._tlsOptions = null
    this._autoplayAgent = null
    this._setupAgent(node)
    this.useHttp2 = !!aqua?.options?.useHttp2
    this._h2 = null
    this._h2Timer = null
    this.calls = 0
    this._destroyed = false
    // guildId -> the settled tail of that guild's player requests
    this._guildQueues = new Map()
    // Derived from maxSockets, because that is where the limiter stops being
    // the binding constraint: above it the overflow queues inside the agent,
    // which is FIFO and has no idea a player call outranks a search. Raising
    // one without the other silently gives up the priority guarantee.
    const maxSockets = Math.max(1, Number(node.maxSockets) || DEFAULT_MAX_SOCKETS)
    this.concurrency = Math.max(
      1,
      Number(node.restConcurrency ?? aqua?.options?.restConcurrency) ||
        maxSockets
    )
    this.searchConcurrency = Math.max(
      1,
      Number(
        node.restSearchConcurrency ?? aqua?.options?.restSearchConcurrency
      ) || Math.floor(maxSockets / 2)
    )
    this._limiter = new RestLimiter(this.concurrency, this.searchConcurrency)
    this.searchConcurrency = this._limiter.searchConcurrency
  }

  _setupAgent(node) {
    const opts = {
      keepAlive: true,
      maxSockets: node.maxSockets || DEFAULT_MAX_SOCKETS,
      maxFreeSockets: node.maxFreeSockets || 64,
      freeSocketTimeout: node.freeSocketTimeout || 15000,
      keepAliveMsecs: node.keepAliveMsecs || 500,
      scheduling: 'lifo',
      timeout: this.timeout
    }

    if (node.ssl) {
      opts.maxCachedSessions = node.maxCachedSessions || 200
      this._tlsOptions = Object.create(null)
      if (node.rejectUnauthorized !== undefined)
        this._tlsOptions.rejectUnauthorized = opts.rejectUnauthorized =
          node.rejectUnauthorized
      if (node.ca) this._tlsOptions.ca = opts.ca = node.ca
      if (node.cert) this._tlsOptions.cert = opts.cert = node.cert
      if (node.key) this._tlsOptions.key = opts.key = node.key
      if (node.passphrase)
        this._tlsOptions.passphrase = opts.passphrase = node.passphrase
      if (node.servername) this._tlsOptions.servername = node.servername
    }

    this.agent = new (node.ssl ? HttpsAgent : HttpAgent)(opts)
    this.request = node.ssl ? httpsRequest : httpRequest

    if (node.ssl) {
      this._autoplayAgent = this.agent
    } else {
      this._autoplayAgent = new HttpsAgent({
        keepAlive: true,
        maxSockets: node.maxSockets || DEFAULT_MAX_SOCKETS,
        maxFreeSockets: node.maxFreeSockets || 64,
        freeSocketTimeout: node.freeSocketTimeout || 15000,
        keepAliveMsecs: node.keepAliveMsecs || 500,
        scheduling: 'lifo',
        timeout: this.timeout
      })
    }

    // Bun before 1.4 had no createConnection on https.Agent, so binding it
    // threw a TypeError out of this constructor for every ssl node and the
    // failure surfaced as a bare "No nodes connected". Bun 1.4.2 implements
    // it and honours the agent config over both HTTP and TLS -- measured, 10
    // concurrent requests through maxSockets:2 open 2 sockets on both Bun and
    // Node -- so this guard is only for older Bun and for any runtime with a
    // partial http shim.
    if (typeof this.agent.createConnection === 'function') {
      const origCreate = this.agent.createConnection.bind(this.agent)
      this.agent.createConnection = (options, cb) => {
        const socket = origCreate(options, cb)
        socket.setNoDelay(true)
        socket.setKeepAlive(true, 500)
        return socket
      }
    }
  }

  setSessionId(sessionId) {
    this.sessionId = sessionId
    this._sessionGeneration++
  }

  _getSessionPath(generation) {
    if (!this.sessionId) throw ERRORS.NO_SESSION
    if (generation != null && generation !== this._sessionGeneration) {
      const staleErr = new Error(
        `Stale session: sessionId was updated (expected gen ${generation}, current ${this._sessionGeneration}) for session ${this.sessionId}`
      )
      staleErr.statusCode = 404
      throw staleErr
    }
    return `${this._apiBase}/sessions/${this.sessionId}`
  }

  _buildHeaders(hasPayload, payloadLength) {
    if (!hasPayload) return this.defaultHeaders
    const h = this._headerPool.pop() || Object.create(null)
    h.Authorization = this.defaultHeaders.Authorization
    h.Accept = this.defaultHeaders.Accept
    h['Accept-Encoding'] = this.defaultHeaders['Accept-Encoding']
    h['User-Agent'] = this.defaultHeaders['User-Agent']
    h['Content-Type'] = JSON_CT
    h['Content-Length'] = payloadLength
    return h
  }

  _returnHeaders(h) {
    if (
      h !== this.defaultHeaders &&
      this._headerPool.length < MAX_HEADER_POOL
    ) {
      h.Authorization =
        h.Accept =
        h['Accept-Encoding'] =
        h['User-Agent'] =
        h['Content-Type'] =
        h['Content-Length'] =
          null
      this._headerPool.push(h)
    }
  }

  _collectBody(stream, preallocSize = 0, source = stream) {
    return new Promise((resolve, reject) => {
      let done = false
      let size = 0
      let prealloc =
        preallocSize > 0 && preallocSize <= MAX_RESPONSE_SIZE
          ? Buffer.allocUnsafe(preallocSize)
          : null
      let chunks = prealloc ? null : []

      const finish = (ok, val) => {
        if (done) return
        done = true
        prealloc = null
        chunks = null
        ok ? resolve(val) : reject(val)
      }

      stream.on('data', (chunk) => {
        if (done) return
        if (prealloc) {
          if (size + chunk.length <= prealloc.length) {
            chunk.copy(prealloc, size)
            size += chunk.length
          } else {
            chunks = [prealloc.slice(0, size), chunk]
            size += chunk.length
            prealloc = null
          }
        } else {
          size += chunk.length
          chunks.push(chunk)
        }
        if (size > MAX_RESPONSE_SIZE) {
          stream.destroy?.(ERRORS.RESPONSE_TOO_LARGE)
          if (source !== stream) source.destroy?.(ERRORS.RESPONSE_TOO_LARGE)
          finish(false, ERRORS.RESPONSE_TOO_LARGE)
        }
      })

      stream.once('error', (e) => finish(false, e))
      stream.once('end', () => {
        if (done) return
        if (size === 0) return finish(true, null)
        finish(
          true,
          prealloc
            ? prealloc.slice(0, size)
            : chunks.length === 1
              ? chunks[0]
              : Buffer.concat(chunks, size)
        )
      })
    })
  }

  _parseResponseBuffer(
    buffer,
    status,
    method,
    url,
    headers,
    contentType,
    statusMessage
  ) {
    if (!buffer) return null
    if (buffer.length > MAX_RESPONSE_SIZE) throw ERRORS.RESPONSE_TOO_LARGE
    let result
    try {
      result = _functions.parseBody(buffer, contentType, false)
    } catch (e) {
      throw new Error(`JSON parse error: ${e.message}`)
    }
    if (status >= 400) {
      throw _functions.createHttpError(
        status,
        method,
        url,
        headers,
        result,
        statusMessage
      )
    }
    return result
  }

  _priorityFor(endpoint) {
    for (let i = 0; i < LOW_PRIORITY_PREFIXES.length; i++) {
      if (endpoint.startsWith(LOW_PRIORITY_PREFIXES[i])) return 'low'
    }
    return HIGH
  }

  makeRequest(method, endpoint, body, options = null) {
    const signal = options?.signal || null
    if (signal?.aborted) return Promise.reject(abortError(signal.reason))

    const timeout =
      Number(options?.timeout) > 0 ? Number(options.timeout) : this.timeout
    const lane = options?.priority || this._priorityFor(endpoint)

    const guildId = GUILD_PLAYER_PATH.exec(endpoint)?.[1]
    if (!guildId) {
      return this._limiter.run(
        lane,
        () => this._send(method, endpoint, body, signal, timeout),
        signal
      )
    }
    // Encoded now, so a queued request sends what the caller passed rather
    // than whatever the object holds by the time the guild's turn comes.
    const payload =
      body === undefined || typeof body === 'string'
        ? body
        : JSON.stringify(body)
    return this._inGuildOrder(guildId, () =>
      this._sendPlayerRequest(lane, method, endpoint, payload, signal, timeout)
    )
  }

  _inGuildOrder(guildId, task) {
    const queues = this._guildQueues
    // Taken now as well: a request queued behind a held one gets its turn
    // after the hold is settled and cleared, and is subject to it all the same.
    const heldAtQueue = this.node?._linkGate?.promise
    if (heldAtQueue && this._guildLocked(guildId))
      return Promise.reject(linkDropped())
    const result = (queues.get(guildId) || Promise.resolve()).then(
      async () => {
        if (this._destroyed) throw new Error('Rest destroyed')
        // The node's link is down (Node#_holdLink). Sent in order once it
        // is back; dropped if the player moved off it meanwhile.
        const hold = this.node?._linkGate?.promise || heldAtQueue
        if (hold) {
          if (this._guildLocked(guildId)) throw linkDropped()
          const send = await hold
          if (this._destroyed) throw new Error('Rest destroyed')
          if (!send(guildId)) throw linkDropped()
        }
        return task()
      }
    )
    const tail = result.then(
      () => {},
      () => {}
    )
    queues.set(guildId, tail)
    tail.then(() => {
      if (queues.get(guildId) === tail) queues.delete(guildId)
    })
    return result
  }

  // A move, rebuild or restore of the guild is running. The gate may only
  // open once the node's own failover has had that guild's lock, so waiting
  // on it from inside the lock never ends.
  _guildLocked(guildId) {
    return !!this.aqua?._guildLifecycleLocks?.has(String(guildId))
  }

  async _sendPlayerRequest(lane, method, endpoint, payload, signal, timeout) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._limiter.run(
          lane,
          () => this._send(method, endpoint, payload, signal, timeout),
          signal
        )
      } catch (error) {
        const wait =
          attempt < PLAYER_RETRY_ATTEMPTS ? _functions.retryDelay(error) : -1
        if (wait < 0 || this._destroyed) throw error
        if (this.aqua?.debugTrace) {
          this.aqua._trace('rest.player.retry', {
            method,
            endpoint,
            attempt,
            wait
          })
        }
        await _functions.sleep(wait, signal)
        if (this._destroyed) throw error
      }
    }
  }

  // A run of requests the node's REST did not answer (no response, a
  // timeout, a 5xx) is what node health reads (Aqua#getNodeHealth). Any
  // answer below 500, a 404 or 429 included, ends the run. A request the
  // caller aborted says nothing about the node.
  _noteResult(error, signal) {
    const node = this.node
    if (!node || signal?.aborted) return
    const status = error
      ? error.statusCode || error.response?.statusCode || 0
      : 200
    if (status && status < 500) {
      node.restFailures = 0
      return
    }
    node.restFailures = (node.restFailures || 0) + 1
    node.restFailureAt = Date.now()
    if (this.aqua?.debugTrace) {
      this.aqua._trace('node.rest.failure', {
        node: node.name,
        run: node.restFailures,
        status: status || null,
        error: error?.message || null
      })
    }
  }

  async _send(method, endpoint, body, signal, timeout) {
    const url = `${this.baseUrl}${endpoint}`
    const payload =
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body)
    const payloadLen = payload ? Buffer.byteLength(payload, UTF8) : 0
    const headers = this._buildHeaders(!!payload, payloadLen)
    this.calls++

    try {
      const resp =
        this.useHttp2 && payloadLen >= HTTP2_THRESHOLD
          ? await this._h2Request(method, endpoint, headers, payload, signal, timeout)
          : await this._h1Request(method, url, headers, payload, signal, timeout)
      this._noteResult(null, signal)
      return resp
    } catch (error) {
      this._noteResult(error, signal)
      throw error
    } finally {
      if (this.calls > 0) this.calls--
      // destroy() may have run while this was in flight.
      if (this._headerPool) this._returnHeaders(headers)
    }
  }

  _h1Request(method, url, headers, payload, signal = null, timeout = 0) {
    const deadline = timeout > 0 ? timeout : this.timeout
    return new Promise((resolve, reject) => {
      let req,
        timer,
        onAbort = null,
        done = false

      const finish = (ok, val) => {
        if (done) return
        done = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort)
          onAbort = null
        }
        if (req && !ok) req.destroy()
        ok ? resolve(val) : reject(val)
      }

      req = this.request(
        url,
        { method, headers, agent: this.agent, timeout: deadline },
        (res) => {
          // The timer deliberately keeps running past the headers. Clearing
          // it here left the body transfer bounded only by socket
          // inactivity, so a slow trickle could outlive the timeout by any
          // amount.
          const status = res.statusCode || 0
          const cl = res.headers['content-length']
          const contentType = res.headers['content-type'] || ''

          if (status === 204 || cl === '0') {
            res.resume()
            return finish(true, null)
          }

          const clInt = cl ? parseInt(cl, 10) : 0
          if (clInt > MAX_RESPONSE_SIZE) {
            res.destroy(ERRORS.RESPONSE_TOO_LARGE)
            return finish(false, ERRORS.RESPONSE_TOO_LARGE)
          }

          const encoding = _functions.getEncodingType(
            res.headers['content-encoding']
          )
          const finalize = (buffer) => {
            try {
              const result = this._parseResponseBuffer(
                buffer,
                status,
                method,
                url,
                res.headers,
                contentType,
                res.statusMessage
              )
              finish(true, result)
            } catch (e) {
              finish(false, e)
            }
          }

          res.once('aborted', () => finish(false, ERRORS.RESPONSE_ABORTED))
          res.once('error', (e) => finish(false, e))

          if (
            encoding !== ENCODING_NONE &&
            clInt > 0 &&
            clInt < COMPRESSION_MIN_SIZE
          ) {
            this._collectBody(res)
              .then((compressed) => {
                if (!compressed) return finish(true, null)
                const decompressed = _functions.decompressSync(
                  compressed,
                  encoding
                )
                finalize(decompressed)
              })
              .catch((e) => {
                finish(false, e)
              })
            return
          }

          let stream = res
          let preallocSize = 0
          if (encoding !== ENCODING_NONE) {
            const decomp = _functions.createDecompressor(encoding)
            decomp.once('error', (e) => finish(false, e))
            res.pipe(decomp)
            stream = decomp
          } else if (clInt > 0 && clInt <= MAX_RESPONSE_SIZE) {
            preallocSize = clInt
          }

          this._collectBody(stream, preallocSize, res)
            .then((buffer) => {
              if (!buffer) return finish(true, null)
              finalize(buffer)
            })
            .catch((e) => finish(false, e))
        }
      )

      req.once('error', (e) => finish(false, e))
      req.setTimeout(deadline, () => {
        req.destroy()
        finish(false, new Error(`Socket timeout: ${deadline}ms`))
      })
      timer = setTimeout(
        () => finish(false, new Error(`Request timeout: ${deadline}ms`)),
        deadline
      )
      unrefTimer(timer)

      if (signal) {
        onAbort = () => finish(false, abortError(signal.reason))
        signal.addEventListener('abort', onAbort, { once: true })
      }

      payload ? req.end(payload) : req.end()
    })
  }

  _getH2Session() {
    if (!this._h2 || this._h2.closed || this._h2.destroyed) {
      this._clearH2()
      const session = http2.connect(this.baseUrl, this._tlsOptions || undefined)
      this._h2 = session
      this._resetH2Timer()

      const onEnd = () => this._clearH2(session)
      session.once('error', onEnd)
      session.once('close', onEnd)
      session.socket?.unref?.()
    }
    return this._h2
  }

  _resetH2Timer() {
    if (this._h2Timer) {
      clearTimeout(this._h2Timer)
      this._h2Timer = null
    }
    if (this._h2 && !this._h2.closed && !this._h2.destroyed) {
      const session = this._h2
      this._h2Timer = setTimeout(() => this._closeH2(session), H2_TIMEOUT)
      unrefTimer(this._h2Timer)
    }
  }

  _clearH2(session = this._h2) {
    if (session !== this._h2) return
    if (this._h2Timer) {
      clearTimeout(this._h2Timer)
      this._h2Timer = null
    }
    this._h2 = null
  }

  _closeH2(session = this._h2) {
    if (session !== this._h2) return
    if (this._h2Timer) {
      clearTimeout(this._h2Timer)
      this._h2Timer = null
    }
    if (this._h2) {
      try {
        this._h2.close()
      } catch {}
      this._h2 = null
    }
  }

  _h2Request(method, path, headers, payload, signal = null, timeout = 0) {
    const session = this._getH2Session()
    const deadline = timeout > 0 ? timeout : this.timeout

    return new Promise((resolve, reject) => {
      let req,
        timer,
        onAbort = null,
        done = false

      const finish = (ok, val) => {
        if (done) return
        done = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort)
          onAbort = null
        }
        if (req && !ok) req.close(http2.constants.NGHTTP2_CANCEL)
        ok ? resolve(val) : reject(val)
      }

      const h2h = {
        ':method': method,
        ':path': path,
        Authorization: headers.Authorization,
        Accept: headers.Accept,
        'Accept-Encoding': headers['Accept-Encoding'],
        'User-Agent': headers['User-Agent']
      }
      if (headers['Content-Type']) h2h['Content-Type'] = headers['Content-Type']
      if (headers['Content-Length'])
        h2h['Content-Length'] = headers['Content-Length']

      req = session.request(h2h)
      this._resetH2Timer()

      req.once('response', (rh) => {
        // Kept running past the headers: unlike h1 there is no socket
        // timeout here at all, so clearing it left the body unbounded.
        const status = rh[':status'] || 0
        const cl = rh['content-length']
        const contentType = rh['content-type'] || ''

        if (status === 204 || cl === '0') {
          req.resume()
          return finish(true, null)
        }

        const clInt = cl ? parseInt(cl, 10) : 0
        if (clInt > MAX_RESPONSE_SIZE) {
          req.close(http2.constants.NGHTTP2_CANCEL)
          return finish(false, ERRORS.RESPONSE_TOO_LARGE)
        }

        const encoding = _functions.getEncodingType(rh['content-encoding'])
        const finalize = (buffer) => {
          try {
            const result = this._parseResponseBuffer(
              buffer,
              status,
              method,
              this.baseUrl + path,
              rh,
              contentType
            )
            finish(true, result)
          } catch (e) {
            finish(false, e)
          }
        }

        const decomp =
          encoding !== ENCODING_NONE
            ? _functions.createDecompressor(encoding)
            : null
        const stream = decomp ? req.pipe(decomp) : req
        const preallocSize =
          encoding === ENCODING_NONE && clInt > 0 && clInt <= MAX_RESPONSE_SIZE
            ? clInt
            : 0

        if (decomp) decomp.once('error', (e) => finish(false, e))
        req.once('error', (e) => finish(false, e))
        this._collectBody(stream, preallocSize, req)
          .then((buffer) => {
            if (!buffer) return finish(true, null)
            finalize(buffer)
          })
          .catch((e) => finish(false, e))
      })

      timer = setTimeout(
        () => finish(false, new Error(`Request timeout: ${deadline}ms`)),
        deadline
      )
      unrefTimer(timer)

      if (signal) {
        onAbort = () => finish(false, abortError(signal.reason))
        signal.addEventListener('abort', onAbort, { once: true })
      }

      payload ? req.end(payload) : req.end()
    })
  }

  async updatePlayer({ guildId, data, noReplace = false }) {
    const gen = this._sessionGeneration
    return this.makeRequest(
      'PATCH',
      `${this._getSessionPath(gen)}/players/${guildId}?noReplace=${noReplace}`,
      data
    )
  }

  async getPlayer(guildId) {
    const gen = this._sessionGeneration
    return this.makeRequest(
      'GET',
      `${this._getSessionPath(gen)}/players/${guildId}`
    )
  }

  async getPlayers() {
    const gen = this._sessionGeneration
    return this.makeRequest('GET', `${this._getSessionPath(gen)}/players`)
  }

  async destroyPlayer(guildId, options) {
    const gen = this._sessionGeneration
    // Long-standing shape: a bare AbortSignal as the second argument.
    const opts = options?.aborted !== undefined ? { signal: options } : options
    if (opts?.signal?.aborted) return null
    return this.makeRequest(
      'DELETE',
      `${this._getSessionPath(gen)}/players/${guildId}`,
      undefined,
      opts
    )
  }

  // A limit asks NodeLink for a preview: it stops paging early and answers
  // pluginInfo.totalTracks. Lavalink ignores it; outside 1-100 it is not sent.
  async loadTracks(identifier, options) {
    const limit = options?.limit
    const limitParam =
      Number.isInteger(limit) && limit >= 1 && limit <= 100
        ? `&limit=${limit}`
        : ''
    const id = encodeURIComponent(identifier)
    return this.makeRequest(
      'GET',
      `${this._endpoints.loadtracks}${id}${limitParam}`,
      undefined,
      options
    )
  }

  async decodeTrack(encodedTrack, options) {
    if (!_functions.isValidBase64(encodedTrack)) throw ERRORS.INVALID_TRACK
    return this.makeRequest(
      'GET',
      `${this._endpoints.decodetrack}${encodeURIComponent(encodedTrack)}`,
      undefined,
      options
    )
  }

  async decodeTracks(encodedTracks, options) {
    if (!Array.isArray(encodedTracks) || !encodedTracks.length)
      throw ERRORS.INVALID_TRACKS
    for (let i = 0; i < encodedTracks.length; i++) {
      if (!_functions.isValidBase64(encodedTracks[i]))
        throw ERRORS.INVALID_TRACKS
    }
    return this.makeRequest(
      'POST',
      this._endpoints.decodetracks,
      encodedTracks,
      options
    )
  }

  async getStats() {
    return this.makeRequest('GET', this._endpoints.stats)
  }

  async getInfo() {
    return this.makeRequest('GET', this._endpoints.info)
  }

  async getVersion() {
    return this.makeRequest('GET', this._endpoints.version)
  }

  async getRoutePlannerStatus() {
    return this.makeRequest('GET', this._endpoints.routeplanner.status)
  }

  async freeRoutePlannerAddress(address) {
    return this.makeRequest('POST', this._endpoints.routeplanner.freeAddress, {
      address
    })
  }

  async freeAllRoutePlannerAddresses() {
    return this.makeRequest('POST', this._endpoints.routeplanner.freeAll)
  }

  async getLyrics({ track, skipTrackSource = false, signal = null }) {
    const guildId = track?.guildId
    const encoded = track?.encoded
    const hasEncoded =
      typeof encoded === 'string' &&
      encoded.length > 0 &&
      _functions.isValidBase64(encoded)
    const title = track?.info?.title

    if (!track || (!guildId && !hasEncoded && !title)) {
      emitOperationalError(this.aqua, this.node, 'Invalid lyrics track object')
      return null
    }

    const skip = skipTrackSource ? 'true' : 'false'
    const isNodelink = !!this.node.isNodelink

    // nl only suports encoded tracks
    if (isNodelink && hasEncoded) {
      try {
        const lyrics = await this.makeRequest(
          'GET',
          `${this._apiBase}/loadlyrics?encodedTrack=${encodeURIComponent(encoded)}`,
          undefined,
          { signal }
        )
        if (this._validLyrics(lyrics)) return lyrics
      } catch (error) {
        // Every leg is best effort, but an abort means the caller is gone:
        // falling through would spend the remaining legs on nobody.
        if (error?.name === 'AbortError') throw error
        this._debugLyrics('loadlyrics(encodedTrack)', error)
      }
    }

    // The next two are Lavalink lyrics-plugin routes. NodeLink implements
    // neither, so on those nodes they only cost two 404s before the query
    // lookup below, which it does implement.
    if (!isNodelink && guildId) {
      try {
        const gen = this._sessionGeneration
        const lyrics = await this.makeRequest(
          'GET',
          `${this._getSessionPath(gen)}/players/${guildId}/track/lyrics?skipTrackSource=${skip}`,
          undefined,
          { signal }
        )
        if (this._validLyrics(lyrics)) return lyrics
      } catch (error) {
        // Every leg is best effort, but an abort means the caller is gone:
        // falling through would spend the remaining legs on nobody.
        if (error?.name === 'AbortError') throw error
        this._debugLyrics('players/:guildId/track/lyrics', error)
      }
    }

    if (!isNodelink && hasEncoded) {
      try {
        const lyrics = await this.makeRequest(
          'GET',
          `${this._endpoints.lyrics}?track=${encodeURIComponent(encoded)}&skipTrackSource=${skip}`,
          undefined,
          { signal }
        )
        if (this._validLyrics(lyrics)) return lyrics
      } catch (error) {
        // Every leg is best effort, but an abort means the caller is gone:
        // falling through would spend the remaining legs on nobody.
        if (error?.name === 'AbortError') throw error
        this._debugLyrics('lyrics?track=', error)
      }
    }

    if (title) {
      const author = track.info?.author
      const found = await this.searchLyrics(
        author ? `${title} ${author}` : title,
        { signal }
      )
      if (found) return found
    }

    return null
  }

  _debugLyrics(step, error) {
    this.node?._emitDebug?.(
      () => `Lyrics lookup via ${step} failed: ${error?.message || error}`
    )
  }

  /**
   * Lyrics for a search string. The query is whatever the caller wants to
   * search for; the node matches a track and answers with it.
   */
  async searchLyrics(query, options = null) {
    const q = typeof query === 'string' ? query.trim() : ''
    if (!q) return null
    try {
      const lyrics = await this.makeRequest(
        'GET',
        `${this._endpoints.lyrics}/search?query=${encodeURIComponent(q)}`,
        undefined,
        { signal: options?.signal }
      )
      return this._validLyrics(lyrics) ? lyrics : null
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      this._debugLyrics('lyrics/search?query=', error)
      return null
    }
  }

  async getLoadLyrics(encodedTrack, options) {
    if (!_functions.isValidBase64(encodedTrack)) throw ERRORS.INVALID_TRACK
    return this.makeRequest(
      'GET',
      `${this._apiBase}/loadlyrics?encodedTrack=${encodeURIComponent(encodedTrack)}`,
      undefined,
      options
    )
  }

  _validLyrics(r) {
    if (!r) return false
    if (typeof r === 'string') return r.length > 0
    if (typeof r !== 'object') return false
    if (Array.isArray(r)) return r.length > 0
    // NodeLink answers 200 with loadType empty/error when it found nothing;
    // counting that as a hit would end the chain on a non-result
    if (r.loadType === 'empty' || r.loadType === 'error') return false
    return Object.keys(r).length > 0
  }

  async subscribeLiveLyrics(guildId, skipTrackSource = false) {
    try {
      const gen = this._sessionGeneration
      return (
        (await this.makeRequest(
          'POST',
          `${this._getSessionPath(gen)}/players/${guildId}/lyrics/subscribe?skipTrackSource=${skipTrackSource ? 'true' : 'false'}`
        )) === null
      )
    } catch {
      return false
    }
  }

  async unsubscribeLiveLyrics(guildId) {
    try {
      const gen = this._sessionGeneration
      return (
        (await this.makeRequest(
          'DELETE',
          `${this._getSessionPath(gen)}/players/${guildId}/lyrics/subscribe`
        )) === null
      )
    } catch {
      return false
    }
  }

  async addMixer(guildId, options) {
    if (!this.node.isNodelink)
      throw new Error('Mixer endpoints are only available on Nodelink nodes')
    if (!options?.encoded && !options?.identifier)
      throw new Error('You must provide either encoded or identifier')

    const track = {}
    if (options.encoded) track.encoded = options.encoded
    if (options.identifier) track.identifier = options.identifier
    if (options.userData) track.userData = options.userData

    const payload = {
      track,
      volume: options.volume !== undefined ? options.volume : 0.8
    }

    const gen = this._sessionGeneration
    return this.makeRequest(
      'POST',
      `${this._getSessionPath(gen)}/players/${guildId}/mix`,
      payload
    )
  }

  async getActiveMixer(guildId) {
    if (!this.node.isNodelink)
      throw new Error('Mixer endpoints are only available on Nodelink nodes')
    const gen = this._sessionGeneration
    const response = await this.makeRequest(
      'GET',
      `${this._getSessionPath(gen)}/players/${guildId}/mix`
    )
    return response?.mixes || []
  }

  async updateMixerVolume(guildId, mix, volume) {
    if (!this.node.isNodelink)
      throw new Error('Mixer endpoints are only available on Nodelink nodes')
    if (!guildId || !mix || typeof volume !== 'number')
      throw new Error('You forget to set the guild_id, mix or volume options')

    const gen = this._sessionGeneration
    return this.makeRequest(
      'PATCH',
      `${this._getSessionPath(gen)}/players/${guildId}/mix/${mix}`,
      { volume }
    )
  }

  async removeMixer(guildId, mix) {
    if (!this.node.isNodelink)
      throw new Error('Mixer endpoints are only available on Nodelink nodes')
    if (!guildId || !mix)
      throw new Error('You forget to set the guild_id and/or mix options')

    const gen = this._sessionGeneration
    return this.makeRequest(
      'DELETE',
      `${this._getSessionPath(gen)}/players/${guildId}/mix/${mix}`
    )
  }

  destroy() {
    // Anything still queued will never be sent, so reject it rather than
    // leaving the callers hanging.
    this._destroyed = true
    this._limiter?.clear(new Error('Rest destroyed'))
    this._guildQueues?.clear()
    const autoplayAgent = this._autoplayAgent
    const primaryAgent = this.agent
    if (this.agent) {
      this.agent.destroy()
      this.agent = null
    }
    if (autoplayAgent && autoplayAgent !== primaryAgent) {
      autoplayAgent.destroy?.()
    }
    this._closeH2()
    if (this._headerPool) {
      this._headerPool.length = 0
      this._headerPool = null
    }
    this.aqua =
      this.node =
      this.request =
      this.defaultHeaders =
      this._endpoints =
      this._autoplayAgent =
        null
    this.calls = 0
  }
}

module.exports = Rest

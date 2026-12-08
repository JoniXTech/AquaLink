const { EventEmitter } = require('node:events')
const { AqualinkEvents } = require('./AqualinkEvents')
const Connection = require('./Connection')
const Filters = require('./Filters')
const PlayerLifecycle = require('./PlayerLifecycle')
const { attachPlayerLifecycleState } = require('./PlayerLifecycleState')
const { reportSuppressedError } = require('./Reporting')
const { spAutoPlay, scAutoPlay } = require('../handlers/autoplay')
const Queue = require('./Queue')
const Track = require('./Track')

const PLAYER_STATE = Object.freeze({
  IDLE: 0,
  CONNECTING: 1,
  READY: 2,
  DISCONNECTING: 3,
  DESTROYED: 4
})
const LOOP_MODES = Object.freeze({ NONE: 0, TRACK: 1, QUEUE: 2 })
const LOOP_MODE_NAMES = Object.freeze(['none', 'track', 'queue'])
const LOOP_TIMES_MAX = 100
// What a counted track loop turns into once it ends.
const LOOP_THEN = Object.freeze({
  none: LOOP_MODES.NONE,
  queue: LOOP_MODES.QUEUE
})
const EVENT_HANDLERS = Object.freeze({
  TrackStartEvent: 'trackStart',
  TrackEndEvent: 'trackEnd',
  TrackExceptionEvent: 'trackError',
  TrackStuckEvent: 'trackStuck',
  TrackChangeEvent: 'trackChange',
  WebSocketClosedEvent: 'socketClosed',
  LyricsLineEvent: 'lyricsLine',
  LyricsFoundEvent: 'lyricsFound',
  VolumeChangedEvent: 'volumeChanged',
  FiltersChangedEvent: 'filtersChanged',
  SeekEvent: 'seekEvent',
  PlayerCreatedEvent: 'playerCreated',
  PauseEvent: 'pauseEvent',
  PlayerConnectedEvent: 'playerConnected',
  PlayerDestroyedEvent: 'playerDestroyed',
  LyricsNotFoundEvent: 'lyricsNotFound',
  MixStartedEvent: 'mixStarted',
  PlayerReconnectingEvent: 'PlayerReconnectingEvent',
  MixEndedEvent: 'mixEnded',
  EternalBoxInfoEvent: 'eternalboxInfo',
  EternalBoxJumpEvent: 'eternalboxJump',
  StreamMetadataEvent: 'streamMetadata',
  SponsorBlockSegmentsLoadedEvent: 'sponsorBlockSegmentsLoaded',
  SponsorBlockSegmentSkippedEvent: 'sponsorBlockSegmentSkipped'
})
// Event types without a handler, each reported once per process.
const UNKNOWN_EVENTS = new Set()

// Events whose handlers act on the current track: they end it, fail it or
// advance the queue. Each must be about that track (see _handleEvent).
const CURRENT_TRACK_EVENTS = new Set([
  'TrackEndEvent',
  'TrackExceptionEvent',
  'TrackStuckEvent'
])

// End reasons for which NodeLink has already started the next track itself,
// from the nextTrack the host preloaded (see _adoptPromotion).
const PROMOTION_REASONS = new Set(['gapless', 'crossfading'])
// NodeLink sends the promoted track's TrackStart right after the end; a
// start that has not come by then is not coming.
const PROMOTION_START_MS = 2000

const WATCHDOG_INTERVAL = 15000
const VOICE_TRACE_INTERVAL = 15000
const PLAYER_UPDATE_SILENCE_THRESHOLD = 45000
const PREVIOUS_TRACKS_SIZE = 50
const PREVIOUS_IDS_MAX = 20
// Upper bound on an adopted player's voice handover; see _beginAdoptGuard.
const ADOPT_GUARD_MS = 30000
// The voice fields aqualink fills itself; voiceOptions may not set them.
const VOICE_FIELDS = Object.freeze([
  'token',
  'endpoint',
  'sessionId',
  'channelId',
  'resuming'
])
// At most one voice re-send per player for NodeLink's reconnecting events;
// see PlayerReconnectingEvent.
const RECONNECTING_RESEND_MS = 5000
const AUTOPLAY_MAX = 3
const BATCHER_POOL_SIZE = 2
const INVALID_LOADS = new Set(['error', 'empty', 'LOAD_FAILED', 'NO_MATCHES'])

// NodeLink playback config. Its sanitiser rebuilds each of these from zero
// defaults and reads `enabled` as `=== true`, so a partial payload silently
// turns off everything it does not mention. We keep a complete copy per player
// and always send the whole object.
const FADE_SECTIONS = Object.freeze([
  'trackStart',
  'trackEnd',
  'trackStop',
  'seek',
  'pause',
  'resume'
])
const FADE_TYPES = new Set(['volume', 'tape', 'scratch', 'both'])
const CROSSFADE_CURVES = new Set(['linear', 'sine', 'sinusoidal'])

const makeFadingConfig = () => {
  const config = { enabled: false }
  for (const key of FADE_SECTIONS)
    config[key] = { duration: 0, curve: 'linear', type: 'volume' }
  return config
}

const makeCrossfadeConfig = () => ({
  enabled: false,
  duration: 5000,
  curve: 'sinusoidal',
  mode: 'preload',
  minBufferMs: 250,
  bufferMs: 0
})

const _functions = {
  clamp(v) {
    const n = +v
    return Number.isNaN(n) ? 100 : n < 0 ? 0 : n > 1000 ? 1000 : n
  },
  randIdx: (len) => (Math.random() * len) | 0,
  toId: (v) => v?.id || v || null,
  isNum: (v) => typeof v === 'number' && !Number.isNaN(v),
  isInvalidLoad: (r) => !r?.tracks?.length || INVALID_LOADS.has(r.loadType),
  safeDel: (msg) => msg?.delete?.().catch(() => {}),
  createTimer(fn, delay, timerSet, unref = true) {
    const t = setTimeout(() => {
      timerSet?.delete(t)
      fn()
    }, delay)
    if (unref) t.unref?.()
    timerSet?.add(t)
    return t
  },
  clearTimers(set) {
    if (!set) return
    for (const t of set) clearTimeout(t)
    set.clear()
  },
  safeCall(fn) {
    try {
      return fn?.()
    } catch {}
    return null
  },
  emitAquaError(aqua, error) {
    if (!aqua?.listenerCount) return
    try {
      if (aqua.listenerCount(AqualinkEvents.Error) > 0) {
        aqua.emit(AqualinkEvents.Error, error)
      }
    } catch {}
  },
  emitIfActive(player, event, ...args) {
    if (!player.destroyed) player.aqua.emit(event, player, ...args)
  }
}

class MicrotaskUpdateBatcher {
  constructor(player) {
    this.player = player
    this.updates = null
    this.scheduled = false
  }

  batch(data, immediate) {
    if (!this.player) return Promise.reject(new Error('Player destroyed'))
    this.updates = Object.assign(this.updates || {}, data)
    if (immediate || 'track' in data || 'paused' in data || 'position' in data)
      return this._flush()
    if (!this.scheduled) {
      this.scheduled = true
      queueMicrotask(() => this._flush())
    }
    return Promise.resolve()
  }

  // Resolves false when the update failed: the error is reported here, so
  // a caller that cares only learns that it did not land.
  _flush() {
    const { player: p, updates: u } = this
    this.updates = null
    this.scheduled = false
    if (!u || !p || p.destroyed || p.state === PLAYER_STATE.DISCONNECTING)
      return Promise.resolve()
    return p.updatePlayer(u).then(
      () => true,
      (err) => {
        // Held while the node's link was down; the player moved and took
        // this change with it.
        if (err?.code === 'NODE_LINK_DROPPED') return false
        _functions.emitAquaError(
          p.aqua,
          new Error(`Update error: ${err.message}`)
        )
        return false
      }
    )
  }

  reset() {
    this.updates = null
    this.scheduled = false
    this.player = null
  }
}

const batcherPool = {
  pool: [],
  acquire(player) {
    const b = this.pool.pop()
    if (b) {
      b.player = player
      return b
    }
    return new MicrotaskUpdateBatcher(player)
  },
  release(batcher) {
    if (this.pool.length < BATCHER_POOL_SIZE && batcher) {
      batcher.reset()
      this.pool.push(batcher)
    }
  }
}

class CircularBuffer {
  constructor(size) {
    this.buffer = new Array(size)
    this.size = size
    this.index = 0
    this.count = 0
  }

  push(item) {
    if (!item) return
    this.buffer[this.index] = item
    this.index = (this.index + 1) % this.size
    if (this.count < this.size) this.count++
  }

  getLast() {
    return this.count
      ? this.buffer[(this.index - 1 + this.size) % this.size]
      : null
  }

  toArray() {
    if (!this.count) return []
    const out = new Array(this.count)
    let idx = (this.index - this.count + this.size) % this.size
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buffer[idx]
      idx = (idx + 1) % this.size
    }
    return out
  }

  clear() {
    if (!this.count) return
    this.buffer.fill(undefined)
    this.count = this.index = 0
  }

  // Takes out the newest occurrence of `item`; the rest keep their order.
  remove(item) {
    const items = this.toArray()
    const idx = items.lastIndexOf(item)
    if (idx === -1) return false
    items.splice(idx, 1)
    this.clear()
    for (const t of items) this.push(t)
    return true
  }
}

class Player extends EventEmitter {
  static LOOP_MODES = LOOP_MODES
  static EVENT_HANDLERS = EVENT_HANDLERS
  // How long a host's claim on a failed track lasts with no release and no
  // new TrackStart; then aqualink advances as if it had been released.
  static FAILED_TRACK_CLAIM_MS = 10000

  constructor(aqua, nodes, options) {
    super()
    if (!aqua || !nodes || !options.guildId)
      throw new TypeError('Missing required parameters')

    this.aqua = aqua
    this.nodes = nodes
    this.guildId = String(options.guildId)
    this.textChannel = options.textChannel
    this.voiceChannel = options.voiceChannel
    this.playing = this.paused = this.connected = this.destroyed = false
    // A rejoin has left the voice channel on purpose and is joining again:
    // the bot's null voice state meanwhile is not a disconnect.
    this.voiceRejoining = false
    // Where a track deferred until voice is up starts.
    this._deferredStartTime = 0
    // The track whose TrackError is being emitted, and a host's claim on a
    // failed track (claimFailedTrack).
    this._failedTrack = null
    this._failedTrackStuck = false
    this._failedTrackClaim = null
    // A stuck track aqualink stopped: its 'stopped' end is a failure, not a
    // skip, so queue loop drops it.
    this._stuckStop = null
    // The track stop() took off, until its end: that end is a skip even if
    // the track finished on the node before the stop got there.
    this._stopped = null
    this.state = PLAYER_STATE.IDLE
    this.txId = 0
    this.isAutoplayEnabled = this.isAutoplay = false
    this.autoplaySeed = this.current = this.nowPlayingMessage = null
    this.leaveSent = null
    this.position = this.timestamp = this.ping = 0
    this.deaf = options.deaf !== false
    this.mute = !!options.mute
    this.autoplayRetries = 0
    attachPlayerLifecycleState(this, { resuming: !!options.resuming })
    this._voiceWatchdogTimer = null
    this._pendingTimers = new Set()
    this._dataStore = null
    this.fading = null
    this.crossfade = null
    this.ducking = false
    this.loudnessNormalizer = false
    // Set by a restore: whether it adopted the node's player, and how.
    this.restored = null
    this._adoptGuard = null
    // The track setAudioTrack replayed, until its TrackStart.
    this._audioSwitch = null
    // The tracks play() took off the node, oldest first, until their
    // 'replaced' end: that end is where they enter previousTracks.
    this._replacing = []
    // The track playPrevious put back in the queue: the play that replaces
    // it leaves it out of _replacing, since it plays again.
    this._replayed = null
    // A gapless or crossfade switch on the node, until its TrackStart.
    this._promotion = null
    // Above 0 while a restore writes its saved state: no change events.
    this._quiet = 0
    // Extra voice fields for the node (see the voiceOptions setter).
    this._voiceOptions = null
    this._voiceOptionsKey = ''

    this.volume = _functions.clamp(options.defaultVolume || 100)
    this.loop = this._parseLoop(options.loop)
    // A counted track loop: { times, remaining, then }, `remaining` being the
    // plays still to come after the current one, `then` the mode it leaves
    // ('none' or 'queue'). Null for no count.
    this.loopCount = null

    const aquaOpts = aqua.options || {}
    this.shouldDeleteMessage = !!aquaOpts.shouldDeleteMessage
    this.leaveOnEnd = !!aquaOpts.leaveOnEnd

    this.connection = new Connection(this)
    this.filters = new Filters(this)
    this.queue = new Queue(
      (queue) =>
        this._emitStateChange(AqualinkEvents.QueueChange, {
          rev: queue.rev,
          size: queue.size
        }),
      options.queueRev
    )
    this.previousIdentifiers = new Set()
    this.previousTracks = new CircularBuffer(PREVIOUS_TRACKS_SIZE)
    this._updateBatcher = batcherPool.acquire(this)
    this._lifecycleController = new PlayerLifecycle(this, {
      _functions,
      PLAYER_STATE,
      VOICE_TRACE_INTERVAL,
      PLAYER_UPDATE_SILENCE_THRESHOLD
    })

    this._voiceRequestAt = 0
    this._reconnectingResendAt = 0
    this._voiceRequestChannel = null
    this._lastVoiceUpTraceAt = 0
    this._lastPlayerUpdateAt = Date.now()
    this._bindEvents()
    this._startWatchdog()
  }

  // `positionAt` is the local time `position` was last set, so a reader can
  // tell how old it is.
  get position() {
    return this._position
  }

  set position(value) {
    this._position = value
    this.positionAt = Date.now()
  }

  // Extra fields for the node's voice state, such as NodeLink's
  // maxDaveProtocolVersion. They go out with the next voice update (join,
  // move, recovery), not on their own: a change alone reconnects nothing.
  get voiceOptions() {
    return this._voiceOptions
  }

  set voiceOptions(value) {
    if (value != null && (typeof value !== 'object' || Array.isArray(value)))
      throw new TypeError('voiceOptions must be an object or null')
    for (const field of VOICE_FIELDS) {
      if (value && Object.hasOwn(value, field))
        throw new TypeError(`voiceOptions cannot set ${field}`)
    }
    const options =
      value && Object.keys(value).length ? Object.freeze({ ...value }) : null
    const key = options ? JSON.stringify(options) : ''
    if (key === this._voiceOptionsKey) return
    this._voiceOptions = options
    this._voiceOptionsKey = key
    // An update already waiting to go out takes the new fields with it.
    if (this.connection?._pendingUpdate) this.connection._scheduleVoiceUpdate()
  }

  // After the state is set. A throwing listener is reported, never thrown
  // into the caller.
  _emitStateChange(event, change) {
    if (this.destroyed || this._quiet) return
    try {
      this.aqua.emit(event, this, change)
    } catch (error) {
      _functions.emitAquaError(this.aqua, error)
    }
  }

  // Only `fn`'s synchronous part is quiet: a restore's own writes, not
  // whatever the host does to the player while the restore awaits.
  _quietly(fn) {
    this._quiet++
    try {
      return fn()
    } finally {
      this._quiet--
    }
  }

  _parseLoop(loop) {
    if (typeof loop === 'string') {
      const idx = LOOP_MODE_NAMES.indexOf(loop)
      return idx >= 0 && idx <= 2 ? idx : 0
    }
    return loop >= 0 && loop <= 2 ? loop : 0
  }

  _bindEvents() {
    this._boundPlayerUpdate = this._handlePlayerUpdate.bind(this)
    this._boundEvent = this._handleEvent.bind(this)

    this.on('playerUpdate', this._boundPlayerUpdate)
    this.on('event', this._boundEvent)
  }

  _startWatchdog() {
    this._voiceWatchdogTimer = setInterval(
      () => this._voiceWatchdog(),
      WATCHDOG_INTERVAL
    )
    this._voiceWatchdogTimer.unref?.()
  }

  _createTimer(fn, delay, unref = true) {
    return _functions.createTimer(fn, delay, this._pendingTimers, unref)
  }

  _delay(ms) {
    return new Promise((r) => this._createTimer(r, ms))
  }

  // A restore adopted the node's player, which is still streaming. Until
  // its voice has moved to this process's gateway session, parts of the
  // normal recovery would treat that move as a failure. It ends once the
  // voice PATCH is out and the node has reconnected: at the TrackStart that
  // NodeLink re-sends for a stream that survived (it comes after
  // PlayerConnected), or at PlayerConnected when no stream is running.
  // `streaming` is the track the node is playing on the old connection.
  _beginAdoptGuard(displaced = null, streaming = null) {
    this._endAdoptGuard()
    this.connection?._bumpGeneration?.('adopt')
    const guard = { sent: false, streaming, displaced, timer: null }
    guard.timer = this._createTimer(() => {
      if (this._adoptGuard === guard) this._endAdoptGuard('timeout')
    }, ADOPT_GUARD_MS)
    this._adoptGuard = guard
    return guard
  }

  _endAdoptGuard(reason = null) {
    const guard = this._adoptGuard
    if (!guard) return false
    this._adoptGuard = null
    if (guard.timer) {
      clearTimeout(guard.timer)
      this._pendingTimers?.delete(guard.timer)
    }
    if (reason && this.aqua?.debugTrace) {
      this.aqua._trace('player.adoptGuard.end', {
        guildId: this.guildId,
        reason
      })
    }
    return true
  }

  _handlePlayerUpdate(packet) {
    return this._lifecycleController.handlePlayerUpdate(packet)
  }

  async _handleEvent(payload) {
    if (this.destroyed || !payload?.type) return

    // The end of a track a restore stopped because the snapshot did not know
    // it. Nothing of this player's ended, so it must not advance or emit.
    const guard = this._adoptGuard
    if (
      guard?.displaced &&
      payload.type === 'TrackEndEvent' &&
      Track.same(guard.displaced, payload.track)
    ) {
      guard.displaced = null
      return
    }

    // A late event for a track the player has moved on from: NodeLink's
    // stall recovery re-requests a stream, and that request can fail after
    // the host has retried the track elsewhere. Taken as the current track's,
    // it would drop the host's claim, stop the retry and advance the queue.
    // A 'replaced' end always names the previous track, and TrackStart is
    // left to adopt and gapless promotion, which read payload.track.
    const eventTrack = payload.track
    if (
      CURRENT_TRACK_EVENTS.has(payload.type) &&
      payload.reason !== 'replaced' &&
      eventTrack &&
      this.current &&
      !Track.same(this.current, eventTrack)
    ) {
      if (this.aqua?.debugTrace) {
        this.aqua._trace('player.event.stale', {
          guildId: this.guildId,
          type: payload.type,
          reason: payload.reason || null,
          track: eventTrack.info?.identifier || null,
          current: this.current.identifier || null
        })
      }
      return
    }

    // Adopt any pluginInfo the node attached at playback time.
    // e.g. actual stream source, spotify canvas, and anything added later.
    // `this.current` is the resolve-time track and predates all of it.
    if (
      eventTrack?.pluginInfo &&
      this.current &&
      (eventTrack.encoded === this.current.track ||
        eventTrack.info?.identifier === this.current.identifier)
    ) {
      this.current.pluginInfo = {
        ...(this.current.pluginInfo || {}),
        ...eventTrack.pluginInfo
      }
    }

    const handler = EVENT_HANDLERS[payload.type]
    if (typeof this[handler] !== 'function') {
      // Most likely a newer node's event: worth seeing, but not an error.
      if (!UNKNOWN_EVENTS.has(payload.type)) {
        UNKNOWN_EVENTS.add(payload.type)
        this.nodes?._emitDebug?.(`Unknown event: ${payload.type}`)
      }
      return
    }
    try {
      await this[handler](this, this.current, payload)
    } catch (error) {
      _functions.emitAquaError(this.aqua, error)
    }
  }

  get previous() {
    return this.previousTracks?.getLast() || null
  }

  get currenttrack() {
    return this.current
  }

  getQueue() {
    return this.queue
  }

  batchUpdatePlayer(data, immediate) {
    return this._updateBatcher.batch(data, immediate)
  }

  // Stored on any node, sent only to NodeLink. A player that later moves onto
  // a NodeLink node has its config reapplied from the migration snapshot.
  _sendNodelinkConfig(data, scope) {
    if (this.destroyed || !this.nodes?.isNodelink) return this
    this.batchUpdatePlayer(data).catch((error) =>
      reportSuppressedError(this, scope, error, { guildId: this.guildId })
    )
    return this
  }

  setDucking(enabled) {
    this.ducking = !!enabled
    return this._sendNodelinkConfig(
      { ducking: this.ducking },
      'player.setDucking'
    )
  }

  setFading(config) {
    if (config === null) {
      this.fading = makeFadingConfig()
      return this._sendNodelinkConfig(
        { fading: this.fading },
        'player.setFading'
      )
    }
    if (typeof config !== 'object') {
      throw new TypeError(
        `Player.setFading(): config must be an object or null, got ` +
          typeof config
      )
    }

    const merged = this.fading || makeFadingConfig()
    if (typeof config.enabled === 'boolean') merged.enabled = config.enabled
    for (const key of FADE_SECTIONS) {
      const section = config[key]
      if (!section || typeof section !== 'object') continue
      const target = merged[key]
      if (_functions.isNum(section.duration))
        target.duration = Math.max(0, section.duration)
      if (typeof section.curve === 'string') target.curve = section.curve
      if (FADE_TYPES.has(section.type)) target.type = section.type
    }
    // parameters only; the `ducking` boolean is what switches it on
    if (config.ducking && typeof config.ducking === 'object') {
      merged.ducking = { ...(merged.ducking || {}), ...config.ducking }
    }
    this.fading = merged
    return this._sendNodelinkConfig({ fading: merged }, 'player.setFading')
  }

  setCrossfade(config) {
    if (config === null) {
      this.crossfade = makeCrossfadeConfig()
      return this._sendNodelinkConfig(
        { crossfade: this.crossfade },
        'player.setCrossfade'
      )
    }
    if (typeof config !== 'object') {
      throw new TypeError(
        `Player.setCrossfade(): config must be an object or null, got ` +
          typeof config
      )
    }

    const merged = this.crossfade || makeCrossfadeConfig()
    if (typeof config.enabled === 'boolean') merged.enabled = config.enabled
    if (_functions.isNum(config.duration))
      merged.duration = Math.max(
        0,
        Math.min(30000, Math.round(config.duration))
      )
    if (CROSSFADE_CURVES.has(config.curve)) merged.curve = config.curve
    if (config.mode === 'stream' || config.mode === 'preload')
      merged.mode = config.mode
    if (_functions.isNum(config.minBufferMs))
      merged.minBufferMs = Math.max(
        20,
        Math.min(30000, Math.round(config.minBufferMs))
      )
    if (_functions.isNum(config.bufferMs))
      merged.bufferMs = Math.max(
        0,
        Math.min(30000, Math.round(config.bufferMs))
      )
    this.crossfade = merged
    return this._sendNodelinkConfig(
      { crossfade: merged },
      'player.setCrossfade'
    )
  }

  setLoudnessNormalizer(enabled) {
    this.loudnessNormalizer = !!enabled
    return this._sendNodelinkConfig(
      { loudnessNormalizer: this.loudnessNormalizer },
      'player.setLoudnessNormalizer'
    )
  }

  setAutoplay(enabled) {
    this.isAutoplayEnabled = !!enabled
    this.autoplayRetries = 0
    return this
  }

  async play(track, options = {}) {
    if (this.destroyed || !this.queue) return this
    if (options != null && typeof options !== 'object') {
      throw new TypeError(
        `Player.play(): options must be an object, got ${typeof options}`
      )
    }

    let item = track
    if (!item) {
      if (!this.queue.size) return this
      item = this.queue.dequeue()
    }

    if (!item) return this

    // This play replaces the track the node promoted, whose TrackStart may
    // still be on its way: that start is not this play's.
    if (this._promotion) this._promotion.cancelled = true

    const replaced = this.current
    const replays = !!replaced && replaced === this._replayed
    this._replayed = this._stopped = null

    try {
      let resolvedItem = null
      if (item?.track) {
        resolvedItem = item
      } else if (typeof item?.resolve === 'function') {
        resolvedItem = await item.resolve(this.aqua)
      }
      this.current = resolvedItem
      // A play of its own: the start that follows is no audio switch.
      this._audioSwitch = null
      if (this.destroyed) return this
      if (!this.current?.track) {
        this.current = null
        this.playing = false
        if (this.aqua?.debugTrace) {
          this.aqua._trace('player.play.unresolved', {
            guildId: this.guildId,
            reconnecting: !!this._reconnecting,
            resuming: !!this._resuming
          })
        }
        if (this._reconnecting || this._resuming) return this
        throw new Error('Failed to resolve track')
      }
      if (replaced && replaced !== this.current && !replays) {
        this._replacing.push(replaced)
        // Ends that never came (a deferred start was replaced) don't pile up.
        if (this._replacing.length > 8) this._replacing.shift()
      }

      // The host's retry of a track it claimed: the claim now waits for this
      // start, however long the retry takes to load, and no longer times out.
      const claim = this._failedTrackClaim
      const retry = claim && Track.same(claim.track, this.current) ? claim : null
      if (retry) this._stopFailedTrackClaimTimer(retry)

      this.playing = true
      this.paused = !!options.paused
      this.position = options.startTime || 0
      if (options.userData) this.current.userData = options.userData
      // A one-shot plays once and leaves no trace: no history, no loop, no
      // autoplay after it, and it is not saved as the current track.
      this.current.oneShot = !!options.oneShot
      if (this.aqua?.debugTrace) {
        this.aqua._trace('player.play', {
          guildId: this.guildId,
          paused: this.paused,
          startTime: this.position,
          hasTrack: !!this.current?.track
        })
      }

      if (this.destroyed || !this._updateBatcher) return this

      if (
        this.voiceChannel &&
        !this.connected &&
        !this._reconnecting
      ) {
        this._deferredStart = true
        this._deferredStartTime = this.position
        if (this.aqua?.debugTrace) {
          this.aqua._trace('player.play.deferred', {
            guildId: this.guildId,
            reason: 'voice_not_connected'
          })
        }
        const now = Date.now()
        if (now - (this._voiceRequestAt || 0) >= 1200) {
          this._voiceRequestAt = now
          this.connection?._requestVoiceState?.()
          this.connection?.resendVoiceUpdate?.(true)
          _functions.safeCall(() =>
            this.connect({
              guildId: this.guildId,
              voiceChannel: this.voiceChannel,
              deaf: this.deaf,
              mute: this.mute
            })
          )
        }
        return this
      }

      if (
        this.aqua?.autoRegionMigrate &&
        !this._resuming &&
        !this.connection?.endpoint
      ) {
        this._deferredStart = true
        this._deferredStartTime = this.position
        if (this.aqua?.debugTrace) {
          this.aqua._trace('player.play.deferred', {
            guildId: this.guildId,
            reason: 'awaiting_voice_server_update'
          })
        }
        return this
      }

      this._deferredStart = false
      this._deferredStartTime = 0
      const sent = await this.batchUpdatePlayer(
        this._playUpdate(this.position),
        true
      ).catch((err) => {
        if (!this.destroyed) _functions.emitAquaError(this.aqua, err)
        return false
      })
      // The retry never reached the node and its host cannot tell: the
      // claim times out again rather than wait for a start that won't come.
      if (
        sent === false &&
        retry &&
        !this.destroyed &&
        this._failedTrackClaim === retry
      )
        this._armFailedTrackClaimTimer(retry)
    } catch (error) {
      if (
        !this.destroyed &&
        !this._reconnecting &&
        !this._resuming
      ) {
        _functions.emitAquaError(this.aqua, error)
      }
      if (
        this.queue?.size &&
        !track &&
        !this._reconnecting &&
        !this._resuming
      )
        return this.play(undefined, { paused: options.paused })
    }
    return this
  }

  // The update that plays the current track. Every send of a track goes
  // through here, so a retry, loop, failover or deferred start keeps the
  // track's userData and audio stream.
  _playUpdate(position) {
    const track = this.current
    const update = { track: { encoded: track.track }, paused: this.paused }
    if (track.userData) update.track.userData = track.userData
    if (track.audioTrackId) update.track.audioTrackId = track.audioTrackId
    if (position > 0) update.position = position
    return update
  }

  // Plays the current track again on another of its audio streams (an id
  // from pluginInfo.audioTracks, null for the default), from where it is and
  // paused as it is. It is the same play: its TrackStart has audioSwitch set
  // and the replaced end stays out of previousTracks. False if not sent.
  async setAudioTrack(id) {
    if (id != null && typeof id !== 'string') {
      throw new TypeError(
        `Player.setAudioTrack(): id must be a string or null, got ${typeof id}`
      )
    }
    const track = this.current
    if (this.destroyed || !this.playing || !track?.track) return false
    const audioTrackId = id || null
    const before = track.audioTrackId
    if (before === audioTrackId) return true
    track.audioTrackId = audioTrackId

    // Not on the node yet: the deferred start sends it.
    if (!this._deferredStart) {
      let position = this.position || 0
      if (!this.paused) position += Date.now() - this.positionAt
      const length = track.info?.length
      if (length) position = Math.min(position, length)
      this._audioSwitch = track
      const sent = await this.batchUpdatePlayer(
        this._playUpdate(Math.floor(position)),
        true
      ).catch(() => false) // only a destroyed player rejects
      if (!sent) {
        if (this._audioSwitch === track) this._audioSwitch = null
        if (track.audioTrackId === audioTrackId) track.audioTrackId = before
        return false
      }
    }
    this._emitStateChange(AqualinkEvents.PlayerChange, {
      kind: 'audioTrack',
      value: audioTrackId
    })
    return true
  }

  connect(options = {}) {
    if (this.destroyed)
      throw new Error(`Cannot connect destroyed player (guild=${this.guildId})`)

    const voiceChannel = _functions.toId(
      options.voiceChannel || this.voiceChannel
    )
    if (!voiceChannel) throw new TypeError('Voice channel required')
    if (options.voiceOptions !== undefined)
      this.voiceOptions = options.voiceOptions

    this.deaf = options.deaf !== undefined ? !!options.deaf : true
    this.mute = !!options.mute
    this.destroyed = false
    this.state = PLAYER_STATE.CONNECTING

    this.txId++
    this._voiceRequestChannel = voiceChannel
    // A play deferred for voice right after this does not join again: on a
    // failover the second join reached Discord once the first had flushed.
    this._voiceRequestAt = Date.now()

    this.voiceChannel = voiceChannel
    this._armVoiceDeadline()
    this.send({
      guild_id: this.guildId,
      channel_id: voiceChannel,
      self_deaf: this.deaf,
      self_mute: this.mute
    })
    if (this.aqua?.debugTrace) {
      this.aqua._trace('player.connect.request', {
        guildId: this.guildId,
        txId: this.txId,
        voiceChannel,
        deaf: this.deaf,
        mute: this.mute
      })
    }
    return this
  }

  _voiceWatchdog() {
    this._lifecycleController?.voiceWatchdog()
  }

  destroy(options = {}) {
    if (this.destroyed) return this

    const {
      preserveClient = true,
      skipRemote = false,
      preserveMessage = false,
      preserveReconnecting = false,
      preserveTracks = false,
      abortSignal = null
    } = options

    this.destroyed = true
    if (this.aqua?.debugTrace) {
      this.aqua._trace('player.destroy', {
        guildId: this.guildId,
        skipRemote: !!skipRemote,
        preserveTracks: !!preserveTracks,
        preserveReconnecting: !!preserveReconnecting
      })
    }
    this.emit('destroy')

    if (this._voiceWatchdogTimer) {
      clearInterval(this._voiceWatchdogTimer)
      this._voiceWatchdogTimer = null
    }

    _functions.clearTimers(this._pendingTimers)
    this._pendingTimers = null

    this.connected = this.playing = this.paused = this.isAutoplay = false
    this._deferredStart = false
    this._deferredStartTime = 0
    this.state = PLAYER_STATE.DESTROYED
    this.autoplayRetries = 0
    if (!preserveReconnecting) this._reconnecting = false
    this._lastVoiceChannel = this.voiceChannel
    this._lastTextChannel = this.textChannel
    this.voiceChannel = null

    if (
      this.shouldDeleteMessage &&
      this.nowPlayingMessage &&
      !preserveMessage
    ) {
      _functions.safeDel(this.nowPlayingMessage)
      this.nowPlayingMessage = null
    }

    if (this._boundPlayerUpdate)
      this.removeListener('playerUpdate', this._boundPlayerUpdate)
    if (this._boundEvent) this.removeListener('event', this._boundEvent)
    this._boundPlayerUpdate = this._boundEvent = null
    this.removeAllListeners()

    if (this._updateBatcher) {
      batcherPool.release(this._updateBatcher)
      this._updateBatcher = null
    }

    if (this.filters) {
      try {
        this.filters.destroy()
      } catch (error) {
        reportSuppressedError(this, 'player.destroy.filters', error, {
          guildId: this.guildId
        })
      }
    }

    this.previousTracks?.clear()
    this.previousTracks = null
    this.previousIdentifiers?.clear()
    this.previousIdentifiers = null
    if (this.queue && preserveTracks) {
      this.queue.clear({ dispose: false })
    } else if (this.queue) {
      for (
        let i = this.queue._head || 0;
        i < (this.queue._items?.length || 0);
        i++
      ) {
        const t = this.queue._items[i]
        if (t && typeof t.dispose === 'function') {
          try {
            t.dispose()
          } catch {}
        }
      }
      this.queue.clear()
    }
    this.queue = null
    // ML-1: Clear _dataStore to prevent unbounded growth
    this._dataStore?.clear()
    this._dataStore = null

    if (
      this.current?.dispose &&
      !this.aqua?.options?.autoResume &&
      !preserveTracks
    )
      this.current.dispose()
    if (this.connection) {
      try {
        this.connection.destroy()
      } catch (error) {
        reportSuppressedError(this, 'player.destroy.connection', error, {
          guildId: this.guildId
        })
      }
    }
    this.connection =
      this.filters =
      this.current =
      this.autoplaySeed =
      this._lifecycleController =
        null

    if (!skipRemote) {
      try {
        if (abortSignal?.aborted) {
          if (this.aqua?.debugTrace) {
            this.aqua._trace('player.destroy.aborted', {
              guildId: this.guildId,
              reason: 'abort_signal_already_set'
            })
          }
        } else {
          this._queueLeave()
          this.aqua?.destroyPlayer?.(this.guildId)
          // During a link grace the DELETE waits with the guild's other
          // requests: the node is still playing this player.
          if (this.nodes?.isUsable || this.nodes?.inLinkGrace)
            this.nodes.rest
              ?.destroyPlayer(this.guildId, abortSignal)
              .catch((error) => {
                reportSuppressedError(this, 'player.destroy.remote', error, {
                  guildId: this.guildId
                })
              })
        }
      } catch (error) {
        reportSuppressedError(this, 'player.destroy.gateway', error, {
          guildId: this.guildId
        })
      }
    }

    if (!preserveClient) {
      try {
        this.aqua?.removeListener?.('playerUpdate', this._boundPlayerUpdate)
      } catch {}
      this.aqua = this.nodes = null
    }
    return this
  }

  pause(paused) {
    if (this.destroyed) return this
    if (paused != null && typeof paused !== 'boolean') {
      throw new TypeError(
        `Player.pause(): paused must be a boolean, got ${typeof paused}`
      )
    }
    if (this.paused === !!paused) return this
    this.paused = !!paused
    // A track still waiting for voice was never sent; `paused: false` alone
    // would resume nothing.
    if (!this.paused && this._deferredStart) {
      this._flushDeferredPlay()
    } else {
      this.batchUpdatePlayer({ paused: this.paused }, true).catch((error) =>
        reportSuppressedError(this, 'player.pause', error, {
          guildId: this.guildId,
          paused: this.paused
        })
      )
    }
    this._emitStateChange(AqualinkEvents.PlayerChange, {
      kind: 'pause',
      value: this.paused
    })
    return this
  }

  seek(position) {
    if (position == null || !_functions.isNum(position)) {
      throw new TypeError(
        `Player.seek(): position must be a non-negative number, got ${typeof position}`
      )
    }
    if (this.destroyed || !this.playing) return this
    const len = this.current?.info?.length || 0
    const clamped = len
      ? Math.min(Math.max(position, 0), len)
      : Math.max(position, 0)
    this.position = clamped
    // The node has no track yet: the deferred start goes out from here.
    if (this._deferredStart) {
      this._deferredStartTime = clamped
    } else {
      this.batchUpdatePlayer({ position: clamped }, true).catch((error) =>
        reportSuppressedError(this, 'player.seek', error, {
          guildId: this.guildId,
          position: clamped
        })
      )
    }
    this._emitStateChange(AqualinkEvents.PlayerChange, {
      kind: 'seek',
      value: clamped
    })
    return this
  }

  async getActiveMixer(guildId) {
    if (this.destroyed) return null
    return await this.nodes.rest.getActiveMixer(guildId)
  }

  async updateMixerVolume(guildId, mix, volume) {
    if (this.destroyed) return null
    return await this.nodes.rest.updateMixerVolume(guildId, mix, volume)
  }

  async removeMixer(guildId, mix) {
    if (this.destroyed) return null
    return await this.nodes.rest.removeMixer(guildId, mix)
  }

  async addMixer(guildId, options) {
    if (this.destroyed) return null

    if (options.identifier && !options.encoded) {
      try {
        const resolved = await this.aqua.resolve({
          query: options.identifier,
          requester: options.requester || this.current?.requester,
          raw: true
        })

        if (resolved?.tracks?.[0]) {
          const track = resolved.tracks[0]
          options = {
            ...options,
            encoded: track.track || track.encoded,
            userData: options.userData
          }
        } else {
          throw new Error('Failed to resolve track identifier')
        }
      } catch (error) {
        throw new Error(`Failed to resolve track: ${error.message}`)
      }
    }

    return await this.nodes.rest.addMixer(guildId, options)
  }

  stop() {
    if (this.destroyed || !this.playing) return this
    this._stopped = this.current
    this._endLoopCount()
    this.playing = this.paused = false
    this.position = 0
    this.batchUpdatePlayer(
      { track: { encoded: null }, paused: this.paused },
      true
    ).catch((error) =>
      reportSuppressedError(this, 'player.stop', error, {
        guildId: this.guildId
      })
    )
    return this
  }

  setVolume(volume) {
    if (
      volume == null ||
      (typeof volume !== 'number' && typeof volume !== 'string')
    ) {
      throw new TypeError(
        `Player.setVolume(): volume must be a number, got ${typeof volume}`
      )
    }
    const vol = _functions.clamp(volume)
    if (this.destroyed || this.volume === vol) return this
    this.volume = vol
    this.batchUpdatePlayer({ volume: vol }).catch((error) =>
      reportSuppressedError(this, 'player.setVolume', error, {
        guildId: this.guildId,
        volume: vol
      })
    )
    this._emitStateChange(AqualinkEvents.PlayerChange, {
      kind: 'volume',
      value: vol
    })
    return this
  }

  // `times` (2 to 100, track loop only) plays the track that many times in
  // all, counting the current play, then switches to `then` ('none' or
  // 'queue'). It starts over from the current play each time it is set.
  setLoop(mode, options = {}) {
    if (this.destroyed) return this
    const idx = typeof mode === 'string' ? LOOP_MODE_NAMES.indexOf(mode) : mode
    if (idx < 0 || idx > 2) throw new Error('Invalid loop mode')
    const { times, then = 'none' } = options || {}
    if (then !== 'none' && then !== 'queue') {
      throw new TypeError(
        `Player.setLoop(): then must be 'none' or 'queue', got ${then}`
      )
    }
    if (then !== 'none' && times == null)
      throw new TypeError('Player.setLoop(): then needs times')
    let count = null
    if (times != null) {
      if (idx !== LOOP_MODES.TRACK)
        throw new TypeError('Player.setLoop(): times needs track loop')
      if (!Number.isInteger(times) || times < 2 || times > LOOP_TIMES_MAX) {
        throw new RangeError(
          'Player.setLoop(): times must be a whole number from 2 to ' +
            `${LOOP_TIMES_MAX}, got ${times}`
        )
      }
      count = { times, remaining: times - 1, then }
    }
    const was = this.loopCount
    if (
      this.loop === idx &&
      was?.times === count?.times &&
      was?.remaining === count?.remaining &&
      was?.then === count?.then
    )
      return this
    this.loop = idx
    this.loopCount = count
    this._emitLoopChange()
    return this
  }

  _emitLoopChange() {
    const count = this.loopCount
    this._emitStateChange(AqualinkEvents.PlayerChange, {
      kind: 'loop',
      value: LOOP_MODE_NAMES[this.loop],
      count: count && { ...count }
    })
  }

  // A natural end in track loop: true if the track plays again. A play of
  // the count is used up first, so the last one ends in the `then` mode.
  _takeLoopPlay() {
    const count = this.loopCount
    if (!count) return true
    if (count.remaining > 0) {
      this.loopCount = { ...count, remaining: count.remaining - 1 }
      this._emitLoopChange()
      return true
    }
    this._endLoopCount()
    return false
  }

  // A restore's write of the saved mode and count: no event, and a count
  // that is not a valid one for track loop is dropped, and one without a
  // valid `then` goes on to 'none'.
  _restoreLoop(loop, count) {
    this.loop = this._parseLoop(loop)
    const { times, remaining, then } = count || {}
    this.loopCount =
      this.loop === LOOP_MODES.TRACK &&
      Number.isInteger(times) &&
      times >= 2 &&
      times <= LOOP_TIMES_MAX &&
      Number.isInteger(remaining) &&
      remaining >= 0 &&
      remaining < times
        ? { times, remaining, then: then === 'queue' ? 'queue' : 'none' }
        : null
  }

  // A count belongs to the track it was set on: once its last play ends or
  // a play is cut short, the loop is its `then` mode.
  _endLoopCount() {
    const count = this.loopCount
    if (!count) return
    this.loopCount = null
    this.loop = LOOP_THEN[count.then]
    this._emitLoopChange()
  }

  setTextChannel(channel) {
    if (this.destroyed) return this
    const id = _functions.toId(channel)
    if (!id) throw new TypeError('Invalid text channel')
    this.textChannel = id
    return this
  }

  setVoiceChannel(channel) {
    if (this.destroyed) return this
    const id = _functions.toId(channel)
    if (!id) throw new TypeError('Voice channel required')
    if (this.connected && id === _functions.toId(this.voiceChannel)) return this
    this.voiceChannel = id
    this.connect({
      deaf: this.deaf,
      guildId: this.guildId,
      voiceChannel: id,
      mute: this.mute
    })
    return this
  }

  disconnect() {
    // Gated on the voice channel, not on `connected`: that flag mirrors the
    // node's last playerUpdate, so a player that joined but was never
    // confirmed could not be disconnected and the bot stayed in the channel.
    if (this.destroyed || !this.voiceChannel) return this
    this.connected = false
    this.voiceChannel = null
    this._queueLeave()
    return this
  }

  _queueLeave() {
    const queued = this.send({ guild_id: this.guildId, channel_id: null })
    this.leaveSent = queued
      ? this.aqua?.flushVoiceState?.(this.guildId) || Promise.resolve()
      : Promise.resolve()
    return this.leaveSent
  }

  shuffle() {
    if (this.destroyed || !this.queue?.size) return this
    this.queue.shuffle()
    return this
  }

  replay() {
    return this.seek(0)
  }

  // Goes back to `target` from previousTracks. Its entry leaves the history,
  // since this play adds it again, and the current track goes to the head
  // of the queue, so its interrupted play is no entry either. False if
  // destroyed or `target` is not in the history.
  async playPrevious(target) {
    if (this.destroyed || !this.queue || !target) return false
    const entry = this.previousTracks
      .toArray()
      .findLast((t) => t === target || Track.same(t, target))
    if (!entry) return false
    this.previousTracks.remove(entry)
    const back = this.current
    if (back && !back.oneShot && !Track.same(back, entry)) {
      this.queue._batch(() => {
        this.queue.add(back)
        this.queue.move(this.queue.size - 1, 0)
      })
      this._replayed = back
    }
    await this.play(entry)
    return true
  }
  skip(target) {
    if (this.destroyed || !this.playing) return this
    // Ended first, so a count going on to queue loop skips as queue loop.
    this._endLoopCount()

    let idx = 0
    if (typeof target === 'number') {
      idx = target | 0
      if (idx >= (this.queue?.size || 0)) idx = 0
    } else if (target != null && this.queue?.size) {
      const targetId = _functions.toId(target)
      if (targetId) {
        idx = this.queue
          .toArray()
          .findIndex(
            (t) =>
              _functions.toId(t) === targetId ||
              _functions.toId(t?.info?.identifier) === targetId
          )
      }
    }

    // In queue loop the tracks jumped over go round again, ahead of the
    // current one, which trackEnd puts back once the stop ends it.
    this.queue._batch(() => {
      for (let i = 0; i < idx; i++) {
        const jumped = this.queue.dequeue()
        if (this.loop === LOOP_MODES.QUEUE && !jumped?.oneShot)
          this.queue.add(jumped)
      }
    })
    return this.stop()
  }

  async getLyrics(options = {}) {
    if (this.destroyed || !this.nodes?.rest) return null
    const {
      query,
      useCurrentTrack = true,
      skipTrackSource = false,
      signal = null
    } = options
    if (query) return this.nodes.rest.searchLyrics(query, { signal })
    if (useCurrentTrack && this.playing && this.current) {
      const info = this.current.info
      return this.nodes.rest.getLyrics({
        track: {
          info,
          encoded: this.current.track,
          identifier: info.identifier,
          guildId: this.guildId
        },
        skipTrackSource,
        signal
      })
    }
    return null
  }

  getLoadLyrics(encodedTrack) {
    return this.destroyed || !this.nodes?.rest
      ? null
      : this.nodes.rest.getLoadLyrics(encodedTrack)
  }

  subscribeLiveLyrics() {
    return this.destroyed
      ? Promise.reject(new Error('Player destroyed'))
      : this.nodes?.rest?.subscribeLiveLyrics(this.guildId, false)
  }

  unsubscribeLiveLyrics() {
    return this.destroyed
      ? Promise.reject(new Error('Player destroyed'))
      : this.nodes?.rest?.unsubscribeLiveLyrics(this.guildId)
  }

  async autoplay() {
    if (
      this.destroyed ||
      !this.isAutoplayEnabled ||
      !this.previous ||
      this.queue?.size
    )
      return this
    const prev = this.previous
    const info = prev?.info
    if (!info?.sourceName || !info.identifier) return this
    const { sourceName, identifier, uri, author, title } = info
    this.isAutoplay = true

    if (sourceName === 'spotify') {
      if (info.identifier && info.identifier !== 'local') {
        this.previousIdentifiers.add(info.identifier)
        if (this.previousIdentifiers.size > PREVIOUS_IDS_MAX) {
          this.previousIdentifiers.delete(
            this.previousIdentifiers.values().next().value
          )
        }
      }
      this.autoplaySeed = {
        trackId: identifier,
        isrc: prev.isrc || null,
        title: title || null,
        author: author || null
      }
    }

    for (
      let i = 0;
      !this.destroyed && i < AUTOPLAY_MAX && this.queue && !this.queue.size;
      i++
    ) {
      try {
        const track = await this._getAutoplayTrack(
          sourceName,
          identifier,
          uri,
          prev.requester
        )
        if (this.destroyed || !this.queue) return this
        if (track?.info?.title) {
          this.autoplayRetries = 0
          track.requester = prev.requester || { id: 'Unknown' }
          // One queue change, as for trackEnd's advance.
          await this.queue._batch(() => {
            this.queue.add(track)
            return this.play()
          })
          return this
        }
      } catch (err) {
        if (this.destroyed) return this
        _functions.emitAquaError(
          this.aqua,
          new Error(`Autoplay ${i + 1} fail: ${err.message}`)
        )
      }
    }

    if (this.destroyed) return this
    this.aqua?.emit(
      AqualinkEvents.AutoplayFailed,
      this,
      new Error('Max retries')
    )
    this.stop()
    return this
  }

  async liveLyrics(guildId, state) {
    if (state) return await this.nodes.rest.subscribeLiveLyrics(guildId)
    else return await this.nodes.rest.unsubscribeLiveLyrics(guildId)
  }

  async _getAutoplayTrack(sourceName, identifier, uri, requester) {
    const seen = new Set(this.previousIdentifiers)
    const prevId = this.current?.identifier
    if (prevId) seen.add(prevId)

    if (sourceName === 'youtube' || sourceName === 'ytmusic') {
      const res = await this.aqua.resolve({
        query: `https://www.youtube.com/watch?v=${identifier}&list=RD${identifier}`,
        source: 'ytmsearch',
        requester
      })
      if (!_functions.isInvalidLoad(res) && res.tracks?.length) {
        const candidates = res.tracks.filter(
          (t) => t.identifier && !seen.has(t.identifier)
        )
        return candidates.length
          ? candidates[_functions.randIdx(candidates.length)]
          : res.tracks[_functions.randIdx(res.tracks.length)]
      }
    } else if (sourceName === 'soundcloud') {
      const scRes = await scAutoPlay(uri, this.nodes?.rest?._autoplayAgent)
      if (scRes?.length) {
        let anyValid = null
        for (const link of scRes) {
          const res = await this.aqua.resolve({
            query: link,
            source: 'scsearch',
            requester
          })
          if (_functions.isInvalidLoad(res) || !res.tracks?.length) continue
          if (!anyValid)
            anyValid = res.tracks[_functions.randIdx(res.tracks.length)]
          const candidates = res.tracks.filter(
            (t) => t.identifier && !seen.has(t.identifier)
          )
          if (candidates.length)
            return candidates[_functions.randIdx(candidates.length)]
        }
        if (anyValid) return anyValid
      }
    }

    const fallbackTitle = this.previous?.info?.title || this.autoplaySeed?.title
    const fallbackAuthor = this.previous?.info?.author || this.autoplaySeed?.author
    if (fallbackTitle) {
      const query = `${fallbackAuthor ? `${fallbackAuthor} - ` : ''}${fallbackTitle}`
      const searchRes = await this.aqua.resolve({
        query,
        source: 'ytmsearch',
        requester
      })
      if (!_functions.isInvalidLoad(searchRes) && searchRes.tracks?.length) {
        const ytId = searchRes.tracks[0].identifier
        if (ytId) {
          const ytMixRes = await this.aqua.resolve({
            query: `https://www.youtube.com/watch?v=${ytId}&list=RD${ytId}`,
            source: 'ytmsearch',
            requester
          })
          if (!_functions.isInvalidLoad(ytMixRes) && ytMixRes.tracks?.length) {
            const candidates = ytMixRes.tracks.filter(
              (t) => t.identifier && !seen.has(t.identifier)
            )
            return candidates.length
              ? candidates[_functions.randIdx(candidates.length)]
              : ytMixRes.tracks[_functions.randIdx(ytMixRes.tracks.length)]
          }
        }
      }
    }

    if (sourceName === 'spotify') {
      const res = await spAutoPlay(
        this.autoplaySeed,
        this,
        requester,
        Array.from(this.previousIdentifiers)
      )
      if (res?.length) return res[_functions.randIdx(res.length)]
    }

    return null
  }

  trackStart(_player, _track, payload = {}) {
    if (this.destroyed) return
    // The first start after a promotion is the promoted track's.
    if (this._promotion && !this._settlePromotion(payload.track)) return
    // Something plays again: a claim on a failed track has nothing left to
    // hold back.
    this._dropFailedTrackClaim()
    const startedTrack = this.current || _track
    if (!startedTrack) return
    if (!this.current) this.current = startedTrack
    this.playing = true
    // `paused` is left alone: a track sent with `paused: true` (a recreated
    // or adopted paused player) still starts, and NodeLink holds it after
    // the TrackStart. Every play() and pause() sets the flag to what it sends.
    // During an adopted player's voice handover, NodeLink re-sends
    // TrackStart for a stream that survived the reconnect. That one is
    // flagged resumed; the first start of a track is new, even here.
    const guard = this._adoptGuard
    let resumed = this._resuming
    if (guard) {
      resumed = Track.same(guard.streaming, payload.track || startedTrack)
      if (!resumed && !guard.sent) guard.streaming = startedTrack
    }
    const audioSwitch = this._audioSwitch === startedTrack
    this._audioSwitch = null
    this.aqua.emit(AqualinkEvents.TrackStart, this, startedTrack, {
      ...payload,
      resumed,
      audioSwitch
    })
    this._resuming = false
    if (guard?.sent && resumed) this._endAdoptGuard('started')
  }

  async trackEnd(_player, track, payload) {
    if (this.destroyed) return

    const reason = payload?.reason
    const isFailure = reason === 'loadFailed'
    const isCleanup = reason === 'cleanup'
    const isReplaced = reason === 'replaced'

    // The end of a failed track a host claimed: the host is retrying it, so
    // nothing advances until it releases the claim. `current` is left alone,
    // since the retry may already have set it. Every later end for that
    // track before the next TrackStart is the failed attempt's too (NodeLink
    // ends a failed stream with loadFailed, then again from its own stop())
    // and is dropped. If the retry is already out, the claim's timer runs
    // again, in case this end was the retry's and no start follows.
    const claim = this._failedTrackClaim
    if (
      claim &&
      !isReplaced &&
      Track.same(claim.track, payload?.track || claim.track)
    ) {
      if (claim.held) {
        if (!claim.timer) this._armFailedTrackClaimTimer(claim)
        if (this.aqua?.debugTrace) {
          this.aqua._trace('player.failedTrack.extraEnd', {
            guildId: this.guildId,
            reason
          })
        }
        return
      }
      claim.held = true
      if (this.aqua?.debugTrace) {
        this.aqua._trace('player.failedTrack.held', {
          guildId: this.guildId,
          reason
        })
      }
      this.aqua.emit(AqualinkEvents.TrackEnd, this, claim.track, reason)
      return
    }

    const oneShot = !!track?.oneShot
    const stuck = !!track && track === this._stuckStop
    this._stuckStop = null

    if (isReplaced) {
      this._endReplaced(payload?.track)
      return
    }
    const skipped = !!track && track === this._stopped
    this._stopped = null
    // History lists what played: a failed track, even one that had started,
    // is no entry.
    if (track && !oneShot && !isFailure) this.previousTracks.push(track)
    if (this.shouldDeleteMessage && !this._reconnecting && !this._resuming)
      _functions.safeDel(this.nowPlayingMessage)
    this.current = null

    // Every ended track gets TrackEnd, the last one of a queue included, and
    // QueueEnd names the track it came after.
    if (isFailure || isCleanup) {
      this.aqua.emit(AqualinkEvents.TrackEnd, this, track, reason)
      await this._advanceAfterFailure(track, isCleanup)
      return
    }

    // A gapless or crossfade end is a finished track whose successor the node
    // has already started.
    const promoted = PROMOTION_REASONS.has(reason)
    const finished = !skipped && (reason === 'finished' || promoted)
    let requeue = false
    let emitted = false
    if (track && !oneShot) {
      if (finished && this.loop === LOOP_MODES.TRACK && this._takeLoopPlay()) {
        this.aqua.emit(AqualinkEvents.TrackEnd, this, track, reason)
        if (this.destroyed) return
        // The replay is decided after the emit, so a host that turns the
        // loop off from trackEnd gets the next track instead.
        if (this.loop === LOOP_MODES.TRACK) {
          if (promoted) this._adoptPromotion(track, reason)
          else await this.play(track)
          return
        }
        emitted = true
      }
      // A skipped track goes round again in queue loop like a finished one;
      // in track loop a skip still moves on.
      requeue =
        (finished || ((skipped || reason === 'stopped') && !stuck)) &&
        this.loop === LOOP_MODES.QUEUE
    }

    // The re-add and the next track's dequeue are one queue change; play()
    // dequeues before its first await. Only a resolved head can be what the
    // host preloaded; any other promotion is replaced by play() as before.
    let next = null
    let adopted = false
    this.queue._batch(() => {
      if (requeue) this.queue.add(track)
      if (!emitted) this.aqua.emit(AqualinkEvents.TrackEnd, this, track, reason)
      if (promoted && !this.destroyed && this.queue.first?.track) {
        this._adoptPromotion(this.queue.dequeue(), reason)
        adopted = true
      } else if (this.queue.size) next = this.play()
    })
    if (adopted) return
    if (next) {
      await next
    } else if (this.isAutoplayEnabled && !oneShot) {
      await this.autoplay()
    } else {
      this.playing = false
      if (this.leaveOnEnd && !this.destroyed) {
        this.clearData({ preserveTracks: this._reconnecting || this._resuming })
        this.destroy()
      }
      this.aqua.emit(AqualinkEvents.QueueEnd, this, track)
    }
  }

  // NodeLink has started the track the host preloaded, mid-blend. It becomes
  // the current track as play() would make it, but is not sent: a second send
  // restarts it at 0:00 and drops the rest of the blend. Its TrackStart, which
  // the node sends right after this end, confirms it (_settlePromotion).
  _adoptPromotion(track, reason) {
    this._replayed = this._audioSwitch = null
    this.current = track
    track.oneShot = false
    this.playing = true
    this.position = 0
    this._deferredStart = false
    this._deferredStartTime = 0
    const promotion = {
      track,
      crossfade: reason === 'crossfading',
      cancelled: false,
      timer: null
    }
    promotion.timer = this._createTimer(() => {
      if (this._promotion !== promotion) return
      this._promotion = null
      if (!promotion.cancelled)
        this._promotionFallback(
          promotion,
          `no TrackStart within ${PROMOTION_START_MS} ms`
        )
    }, PROMOTION_START_MS)
    this._promotion = promotion
  }

  // The first TrackStart after a promotion. True when it goes on as a
  // normal start: the promoted track's, or, once the host has played
  // something else, that play's. False for the promoted track's start after
  // such a play, and when the node promoted a track other than ours, which
  // is then replaced.
  _settlePromotion(started) {
    const promotion = this._promotion
    this._promotion = null
    clearTimeout(promotion.timer)
    this._pendingTimers?.delete(promotion.timer)
    const promotedStarted = Track.same(promotion.track, started)
    if (promotion.cancelled) return !promotedStarted
    if (promotedStarted) {
      if (promotion.crossfade) this._readPromotedPosition(promotion.track)
      return true
    }
    this._promotionFallback(promotion, 'the node started another track')
    return false
  }

  // A crossfade promotes a track that is already a blend's length in, and
  // its start does not say how far, so the node is asked. Any position
  // written while the reply is out (playerUpdate, seek, play) is newer.
  async _readPromotedPosition(track) {
    const asked = this.positionAt
    let res
    try {
      res = await this.nodes.rest.getPlayer(this.guildId)
    } catch (error) {
      this.nodes?._emitDebug?.(
        `Player ${this.guildId}: no position after a crossfade, ` +
          `the next playerUpdate brings it: ${error?.message || error}`
      )
      return
    }
    const position = res?.state?.position
    if (
      this.destroyed ||
      this.current !== track ||
      this.positionAt !== asked ||
      !Track.same(track, res?.track) ||
      !_functions.isNum(position)
    )
      return
    this.position = position
  }

  // Sends the expected track, replacing whatever the node started. Counted
  // on the Aqua instance, so a host can tell when its preload and its queue
  // disagree.
  _promotionFallback(promotion, why) {
    const aqua = this.aqua
    aqua.promotionFallbacks = (aqua.promotionFallbacks || 0) + 1
    this.nodes?._emitDebug?.(
      `Player ${this.guildId}: ${why} after a gapless or crossfade end; ` +
        `playing ${promotion.track.identifier || 'the next track'} instead ` +
        `(${aqua.promotionFallbacks} so far)`
    )
    this.play(promotion.track).catch((error) =>
      _functions.emitAquaError(aqua, error)
    )
  }

  // A 'replaced' end names the track a play() took off the node, while
  // `current` is already the new one. The node sends these in play order,
  // so older entries still waiting were never on the node.
  _endReplaced(ended) {
    // The end setAudioTrack causes: the track plays on, on another stream.
    if (this._audioSwitch && this._audioSwitch === this.current) {
      if (!ended || Track.same(this.current, ended)) return
    }
    const list = this._replacing
    const idx = ended ? list.findIndex((t) => Track.same(t, ended)) : 0
    if (idx < 0 || !list.length) return
    const track = list.splice(0, idx + 1)[idx]
    if (!track.oneShot) this.previousTracks.push(track)
  }

  // What follows a failed or cleaned-up track: the next one, or the end of
  // the queue. A paused player stays paused on the next track. At the end
  // it is not playing, as after a finished track: hosts start their next
  // pick from QueueEnd only when it isn't. A failed end keeps the history
  // and data like a finished one; only the node dropping the player clears.
  async _advanceAfterFailure(track, isCleanup = false) {
    this._endLoopCount()
    if (!this.queue.size || isCleanup) {
      this.playing = false
      if (isCleanup)
        this.clearData({
          preserveTracks: this._reconnecting || this._resuming
        })
      this.aqua.emit(AqualinkEvents.QueueEnd, this, track)
    } else {
      await this.play(undefined, { paused: this.paused })
    }
  }

  // No stop(): the node ends a failed track itself (NodeLink with loadFailed
  // right away, Lavalink when the track next terminates), and some
  // exceptions leave it playing. A stop here was one more request racing
  // the host's retry and aqualink's advance. A host that retries the track
  // claims it from this emit (claimFailedTrack).
  trackError(_player, track, payload) {
    if (this.destroyed) return
    this._emitFailure(AqualinkEvents.TrackError, track, payload)
  }

  // Emits a failure with the track open to a claim, and says whether the
  // host claimed it. A claim from an earlier failure ends here: its retry
  // has failed, and this failure is either claimed anew or advances by
  // itself. Left alone, a claim whose retry stopped its timer would hold the
  // player until the next TrackStart.
  _emitFailure(event, track, payload) {
    const previous = this._failedTrackClaim
    this._failedTrack = track || null
    this._failedTrackStuck = event === AqualinkEvents.TrackStuck
    try {
      this.aqua.emit(event, this, track, payload)
    } finally {
      this._failedTrack = null
      this._failedTrackStuck = false
    }
    const claim = this._failedTrackClaim
    if (previous && claim === previous) this._dropFailedTrackClaim()
    return !!claim && claim !== previous
  }

  // Lets the host own a failed track, called from inside its TrackError
  // or TrackStuck emit. The track's end then emits TrackEnd but neither advances nor
  // emits QueueEnd, so a retry and aqualink's own advance do not race.
  // Returns release(): it runs the advance that was held back (the next
  // track, or the end of the queue), or, if the end has not arrived yet,
  // lets it advance as usual. The claim lapses at the next TrackStart, with
  // nothing to advance, or after FAILED_TRACK_CLAIM_MS, which advances as if
  // released. A play() of the claimed track (the retry) stops that timer:
  // the claim then lasts until the retry starts or fails. Null outside that
  // track's TrackError or TrackStuck emit.
  claimFailedTrack(track) {
    const failed = this._failedTrack
    if (this.destroyed || !failed || !track) return null
    if (track !== failed && !Track.same(track, failed)) return null
    this._dropFailedTrackClaim()
    const claim = {
      track: failed,
      stuck: this._failedTrackStuck,
      held: false,
      timer: null
    }
    this._failedTrackClaim = claim
    this._armFailedTrackClaimTimer(claim)
    if (this.aqua?.debugTrace) {
      this.aqua._trace('player.failedTrack.claim', { guildId: this.guildId })
    }
    return () => this._releaseFailedTrack(claim, 'release')
  }

  // A released claim advances the way a failure does whatever the node's
  // end reason was: on Lavalink a failed track can end as 'finished', and
  // track loop must not replay what the host just gave up on.
  _releaseFailedTrack(claim, how) {
    if (this._failedTrackClaim !== claim) return
    this._dropFailedTrackClaim()
    if (this.aqua?.debugTrace) {
      this.aqua._trace('player.failedTrack.release', {
        guildId: this.guildId,
        how,
        held: claim.held
      })
    }
    if (this.destroyed) return
    if (!claim.held) {
      // A claimed stuck track was not stopped and may still be running:
      // stopping it now ends it, and that end advances.
      if (claim.stuck && Track.same(this.current, claim.track))
        this._stopStuck()
      return
    }
    // A given-up failure is no history entry. A retry that starts adds the
    // track once, at its own end.
    if (this.shouldDeleteMessage && !this._reconnecting && !this._resuming)
      _functions.safeDel(this.nowPlayingMessage)
    this.current = null
    this._advanceAfterFailure(claim.track).catch((error) =>
      _functions.emitAquaError(this.aqua, error)
    )
  }

  _armFailedTrackClaimTimer(claim) {
    this._stopFailedTrackClaimTimer(claim)
    claim.timer = this._createTimer(() => {
      claim.timer = null
      this._releaseFailedTrack(claim, 'timeout')
    }, Player.FAILED_TRACK_CLAIM_MS)
  }

  _stopFailedTrackClaimTimer(claim) {
    if (!claim.timer) return
    clearTimeout(claim.timer)
    this._pendingTimers?.delete(claim.timer)
    claim.timer = null
  }

  _dropFailedTrackClaim() {
    const claim = this._failedTrackClaim
    if (!claim) return
    this._failedTrackClaim = null
    this._stopFailedTrackClaimTimer(claim)
  }

  // A stuck track may still be running on the node, so unclaimed it is
  // stopped and the queue moves on. Claimed, the host's retry replaces it,
  // and a stop would race that retry.
  trackStuck(_player, track, payload) {
    if (this.destroyed) return
    if (!this._emitFailure(AqualinkEvents.TrackStuck, track, payload))
      this._stopStuck()
  }

  _stopStuck() {
    this._stuckStop = this.current
    return this.stop()
  }

  trackChange(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.TrackChange, t, payload)
  }
  lyricsLine(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.LyricsLine, t, payload)
  }
  volumeChanged(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.VolumeChanged, t, payload)
  }
  filtersChanged(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.FiltersChanged, t, payload)
  }
  seekEvent(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.Seek, t, payload)
  }
  lyricsFound(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.LyricsFound, t, payload)
  }
  lyricsNotFound(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.LyricsNotFound, t, payload)
  }
  playerCreated(_p, _t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.PlayerCreated, payload)
  }
  playerConnected(_p, _t, payload) {
    const guard = this._adoptGuard
    if (guard?.sent && !guard.streaming) this._endAdoptGuard('connected')
    _functions.emitIfActive(this, AqualinkEvents.PlayerConnected, payload)
  }
  playerDestroyed(_p, _t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.PlayerDestroyed, payload)
  }
  pauseEvent(_p, _t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.PauseEvent, payload)
  }
  mixStarted(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.MixStarted, t, payload)
  }
  mixEnded(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.MixEnded, t, payload)
  }
  eternalboxInfo(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.EternalBoxInfo, t, payload)
  }
  eternalboxJump(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.EternalBoxJump, t, payload)
  }
  streamMetadata(_p, t, payload) {
    _functions.emitIfActive(this, AqualinkEvents.StreamMetadata, t, payload)
  }
  sponsorBlockSegmentsLoaded(_p, t, payload) {
    _functions.emitIfActive(
      this,
      AqualinkEvents.SponsorBlockSegmentsLoaded,
      t,
      payload
    )
  }
  sponsorBlockSegmentSkipped(_p, t, payload) {
    _functions.emitIfActive(
      this,
      AqualinkEvents.SponsorBlockSegmentSkipped,
      t,
      payload
    )
  }
  PlayerReconnectingEvent(_p, _t, payload) {
    this._resuming = true
    _functions.emitIfActive(
      this,
      AqualinkEvents.PlayerReconnectingEvent,
      payload
    )
    // NodeLink sends this twice per reconnect of its voice socket, and again
    // on every round of a reconnect loop. It is reconnecting with the
    // credentials it already has, so one unforced re-send per few seconds is
    // enough; only a connection with no credentials to send forces, which
    // asks Discord for them.
    const now = Date.now()
    const conn = this.connection
    if (conn && now - this._reconnectingResendAt >= RECONNECTING_RESEND_MS) {
      this._reconnectingResendAt = now
      if (!conn.resendVoiceUpdate()) conn.resendVoiceUpdate(true)
    } else if (conn && this.aqua?.debugTrace) {
      this.aqua._trace('player.reconnecting.coalesced', {
        guildId: this.guildId
      })
    }
    this.aqua.emit(AqualinkEvents.PlayerReconnect, this, { resuming: true })
  }

  _armVoiceDeadline(ms, ifNone = false, check = false) {
    this._lifecycleController?.armVoiceDeadline(ms, ifNone, check)
  }

  _awaitVoiceServer() {
    this._lifecycleController?._awaitVoiceServer()
  }

  async socketClosed(_player, _track, payload) {
    return this._lifecycleController.socketClosed(_player, _track, payload)
  }

  send(data) {
    try {
      if (this.aqua?.queueVoiceStateUpdate) {
        return this.aqua.queueVoiceStateUpdate(data)
      } else {
        this.aqua.send({ op: 4, d: data })
        return true
      }
    } catch (err) {
      _functions.emitAquaError(
        this.aqua,
        new Error(`Send fail (guild=${this.guildId}): ${err.message}`)
      )
      return false
    }
  }

  set(key, value) {
    if (this.destroyed) return
    if (!this._dataStore) {
      this._dataStore = new Map()
    }
    this._dataStore.set(key, value)
  }

  get(key) {
    return this._dataStore?.get(key)
  }

  clearData(options = {}) {
    const { preserveTracks = false } = options
    this.previousTracks?.clear()
    this._dataStore?.clear()
    this.previousIdentifiers?.clear()
    if (this.current?.dispose && !preserveTracks) this.current.dispose()
    this.current = this._audioSwitch = this._replayed = this._promotion = null
    this._replacing.length = 0
    this._endLoopCount()
    this.position = this.timestamp = 0
    this.queue?.clear({ dispose: !preserveTracks })
    return this
  }

  updatePlayer(data) {
    return this.nodes.rest.updatePlayer({ guildId: this.guildId, data })
  }

  _flushDeferredPlay() {
    return this._lifecycleController.flushDeferredPlay()
  }

  cleanup() {
    if (!this.playing && !this.paused && !this.queue?.size) this.destroy()
  }
}

module.exports = Player

import { EventEmitter } from 'node:events'

declare module 'aqualink' {
  // Main Classes
  export class Aqua extends EventEmitter {
    constructor(client: unknown, nodes: NodeOptions[], options?: AquaOptions)

    // Core Properties
    client: unknown
    nodes: NodeOptions[]
    nodeMap: Map<string, Node>
    players: Map<string, Player>
    /**
     * Gapless or crossfade ends where the node's promoted track was not the
     * one the queue expected, or no TrackStart followed, so aqualink played
     * the expected track instead. Each is also logged once on `debug`.
     */
    promotionFallbacks: number
    clientId: string | null
    initiated: boolean
    destroyed: boolean
    version: string
    options: AquaOptions
    failoverOptions: FailoverOptions

    // Configuration Properties
    shouldDeleteMessage: boolean
    defaultSearchPlatform: SearchSource
    leaveOnEnd: boolean
    restVersion: RestVersion
    plugins: Plugin[]
    autoResume: boolean
    infiniteReconnects: boolean
    urlFilteringEnabled?: boolean
    restrictedDomains: string[]
    allowedDomains: string[]
    loadBalancer: LoadBalancerStrategy
    nodeResolver: NodeResolver | null
    nodeHealth: Required<NodeHealthOptions>
    /** Names of nodes selection should avoid while other nodes remain. */
    excludedNodes: Set<string>
    send: (payload: Record<string, unknown>) => void
    autoRegionMigrate: boolean
    persistTracks: 'uri' | 'full'
    maxQueueSave: number
    maxTracksRestore: number
    fetchNowPlayingOnRestore: boolean
    trackResolveConcurrency: number
    brokenPlayerStorePath: string
    voiceStateInterval: number
    voiceConnectTimeout: number

    // Internal State Management
    _nodeStates: Map<
      string,
      { connected: boolean; failoverInProgress: boolean }
    >
    _failoverQueue: Map<string, number>
    _lastFailoverAttempt: Map<string, number>
    _brokenPlayers: Map<string, BrokenPlayerState>
    _rebuildLocks: Set<string>
    _selectionEpoch: number
    _nodeLoadCache: Map<string, { load: number; epoch: number }>
    _cleanupTimer: NodeJS.Timer | null
    _onNodeConnect?: (node: Node) => void
    _onNodeDisconnect?: (node: Node) => void

    // Getters
    get leastUsedNodes(): Node[]

    /** Picks one node the way every internal call site does. */
    selectNode(reason?: NodeSelectReason, context?: NodeSelectContext): Node | null
    /** The balancer's score for a node. Lower is better. */
    scoreNode(node: Node, options?: { extraPlayers?: number }): number
    getNodeHealth(node: Node): NodeHealth | null

    excludeNode(node: Node | string): boolean
    includeNode(node: Node | string): boolean
    /** Moves every player off a node and, by default, excludes it. */
    ejectNode(
      node: Node | string,
      options?: { exclude?: boolean; reason?: string }
    ): Promise<EjectResult>

    // Core Methods
    /**
     * Initializes the specific client id and connects to all nodes
     * @param clientId Client ID
     * @example
     * ```ts
     * await aqua.init(client.user.id);
     * ```
     */
    init(clientId: string): Promise<Aqua>

    /**
     * Updates the voice state of a player
     * @param data Voice state update packet
     */
    updateVoiceState(data: VoiceStateUpdate | VoiceServerUpdate): void

    /**
     * Fetches nodes in a specific region
     * @param region Region name
     */
    fetchRegion(region: string): Node[]

    /**
     * Creates a connection for a player
     * @param options Connection options
     */
    createConnection(options: ConnectionOptions): Player

    /**
     * Creates a player on a specific node
     * @param node Node to create player on
     * @param options Player options
     */
    createPlayer(node: Node, options: PlayerOptions): Player

    /**
     * Destroys a player
     * @param guildId Guild ID
     */
    destroyPlayer(guildId: string): Promise<void>

    /**
     * Resolves a track or playlist
     * @param options Resolution options
     * @example
     * ```ts
     * const result = await aqua.resolve({ query: 'https://...', requester: user });
     * ```
     */
    resolve(options: ResolveOptions): Promise<ResolveResponse>
    /** Whether resolve sends the query as it is without `raw` (a URL) */
    static isRawQuery(query: string): boolean
    isRawQuery(query: string): boolean
    /** The identifier resolve sends without `raw` */
    formatQuery(query: string, source?: SearchSource | string): string

    /**
     * Gets an existing player
     * @param guildId Guild ID
     */
    get(guildId: string): Player

    /**
     * Searches for tracks
     * @param query Search query
     * @param requester Requester object
     * @param source Search source (ytsearch, scsearch, etc)
     */
    search(
      query: string,
      requester: unknown,
      source?: SearchSource
    ): Promise<Track[] | null>

    // Save/Load Methods
    savePlayer(filePath?: string): Promise<void>
    loadPlayers(filePath?: string): Promise<void>

    // Failover and Migration Methods
    handleNodeFailover(failedNode: Node): Promise<void>

    /**
     * Moves a player to a different node
     * @param guildId Guild ID of the player
     * @param targetNode Target node to move to
     * @param reason Reason for migration (default: 'region')
     */
    movePlayerToNode(
      guildId: string,
      targetNode: Node,
      reason?: string,
      options?: MovePlayerOptions
    ): Promise<Player>

    /** Rebuilds a player in place, keeping its voice connection and state. */
    rebuildPlayer(guildId: string, options?: RebuildPlayerOptions): Promise<Player>

    // Utility Methods
    /**
     * Destroys the Aqua instance and all players
     */
    destroy(): void

    getTrace(limit?: number): TraceEntry[]

    queueVoiceStateUpdate(data: VoiceStatePayload): boolean
    getVoiceStateQueueDelay(guildId: string): number
    /** Resolves once the guild's queued voice packets, or all of them, have been handed to `send`. */
    flushVoiceState(guildId?: string | null): Promise<void>

    // Internal Methods
    _invalidateCache(): void
    _usableNodes(): Node[]
    _sortNodes(nodes: Node[]): Node[]
    _bestNode(nodes: Node[]): Node | null
    /** @deprecated use scoreNode */
    _getNodeLoad(node: Node): number
    _createNode(options: NodeOptions): Promise<Node>
    _destroyNode(identifier: string): void
    _cleanupNode(nodeId: string): void
    _storeBrokenPlayers(node: Node): Promise<void>
    _rebuildBrokenPlayers(node: Node): Promise<void>
    /** The node lost this guild's player; rebuild it there with fresh voice. Once per loss. */
    _recreateLostPlayer(
      guildId: string,
      node: Node | null,
      reason: string,
      code?: number | null
    ): boolean | undefined
    _rebuildPlayer(
      brokenState: BrokenPlayerState,
      targetNode: Node
    ): Promise<Player>
    _migratePlayersOptimized(
      players: Player[],
      round: FailoverRound
    ): Promise<MigrationResult[]>
    _migratePlayer(player: Player, round: FailoverRound): Promise<unknown>
    _capturePlayerState(player: Player): PlayerState | null
    _createPlayerOnNode(
      targetNode: Node,
      playerState: PlayerState
    ): Promise<Player>
    _restorePlayerState(
      newPlayer: Player,
      playerState: PlayerState
    ): Promise<void>
    _getRequestNode(nodes?: string | Node | Node[]): Node
    _chooseLeastBusyNode(nodes: Node[]): Node | null
    _constructResponse(
      response: Record<string, unknown>,
      requester: unknown,
      requestNode: Node
    ): ResolveResponse
    _resolveSearchPlatform(source: string): SearchSource
    _getAvailableNodes(excludeNode?: Node): Node[]
    _performCleanup(): void
    _handlePlayerDestroy(player: Player): void
    _waitForFirstNode(timeout?: number): Promise<void>
    _restorePlayer(data: SavedPlayerData): Promise<boolean>
    _serializePlayer(player: Player): SavedPlayerData
    _createDefaultSend(): (packet: Record<string, unknown>) => void
    _bindEventHandlers(): void
    _regionMatches(configuredRegion: string, extractedRegion: string): boolean
    _findBestNodeForRegion(region: string): Node | null

    // Optional bypass checks
    bypassChecks?: { nodeFetchInfo?: boolean }
  }

  export class Node extends EventEmitter {
    constructor(
      aqua: Aqua,
      connOptions: NodeOptions,
      options?: NodeAdditionalOptions
    )

    // Core Properties
    aqua: Aqua
    host: string
    name: string
    port: number
    auth: string
    ssl: boolean
    sessionId: string | null
    regions: DiscordVoiceRegion[]
    wsUrl: string
    rest: Rest
    resumeTimeout: number
    autoResume: boolean
    reconnectTimeout: number
    reconnectTries: number
    infiniteReconnects: boolean
    connected: boolean
    readonly isUsable: boolean
    /**
     * The socket broke (1006) and is being reconnected within
     * `failoverOptions.linkGraceMs`; its players stay on it meanwhile.
     */
    readonly inLinkGrace: boolean
    info: NodeInfo | null
    isNodelink: boolean
    /** Whether the last ready resumed the session instead of opening one. */
    resumed: boolean
    ws: unknown | null // WebSocket
    reconnectAttempted: number
    reconnectTimeoutId: NodeJS.Timeout | null
    /** The last connection attempt's result, null before the first ends. */
    lastAttempt: NodeAttemptResult | null
    isDestroyed: boolean
    stats: NodeStats
    /** `Date.now()` of the last stats frame, 0 if none has arrived. */
    statsUpdatedAt: number
    /** REST requests in a row this node did not answer (no response or 5xx). */
    restFailures: number
    restFailureAt: number
    readonly score: number
    readonly health: NodeHealth | null
    /** Operator preference. Higher is less preferred; 0 is neutral. */
    priority: number
    players: Set<Player>
    options: NodeOptions

    // Additional Properties
    timeout: number
    restTimeout: number
    restConcurrency?: number
    restSearchConcurrency?: number
    maxPayload: number
    skipUTF8Validation: boolean
    _isConnecting: boolean
    _debugEnabled: boolean
    _headers: Record<string, string>
    /** Undefined once the node has been destroyed */
    readonly _boundHandlers: NodeBoundHandlers | undefined

    // Methods
    connect(): Promise<void>
    destroy(clean?: boolean): void
    getStats(): Promise<NodeStats>

    // Internal Methods
    _handleOpen(): void
    _handleError(error: Error | unknown): void
    _handleMessage(data: Buffer | string | unknown, isBinary: boolean): void
    _handleClose(code: number, reason: string | unknown): void
    _handleReady(
      payload: Record<string, unknown>,
      connecting?: boolean
    ): Promise<void>
    _resumePlayers(): Promise<void>
    _holdLink(): boolean
    _moveLinkPlayers(reason?: string): void
    _scheduleLinkRetry(): void
    _emitError(error: Error | unknown): void
    _emitDebug(message: string | (() => string)): void
  }

  export class Player extends EventEmitter {
    constructor(aqua: Aqua, nodes: Node, options: PlayerOptions)

    // Static Properties
    static readonly LOOP_MODES: {
      readonly NONE: 0
      readonly TRACK: 1
      readonly QUEUE: 2
    }
    static readonly EVENT_HANDLERS: Record<string, string>
    /** How long a claim on a failed track lasts before it advances on its own. */
    static FAILED_TRACK_CLAIM_MS: number

    // Core Properties
    aqua: Aqua
    nodes: Node
    guildId: string
    textChannel: string
    voiceChannel: string
    connection: Connection
    filters: Filters
    state: number
    txId: number
    volume: number
    loop: LoopModeName | LoopMode
    loopCount: LoopCount | null
    /** Extra voice fields, sent from the next voice update; frozen copy */
    voiceOptions: VoiceOptions | null
    queue: Queue
    shouldDeleteMessage: boolean
    leaveOnEnd: boolean
    playing: boolean
    paused: boolean
    connected: boolean
    destroyed: boolean
    /**
     * Voice needed a new voice server, so it left the channel and is
     * joining again. The bot's own voice state with no channel is that leave,
     * not a disconnect: don't end the player over it while this is true.
     */
    voiceRejoining: boolean
    current: Track | null
    position: number
    /** Local `Date.now()` when `position` was last set. */
    readonly positionAt: number
    timestamp: number
    ping: number
    /**
     * Whatever message object your library returned; aqualink only ever reads
     * `.id` and calls `.delete()` on it. Never set by aqualink itself.
     */
    nowPlayingMessage: unknown
    /** Settles once this player's leave packet has been handed to `send`. */
    leaveSent: Promise<void> | null
    isAutoplayEnabled: boolean
    isAutoplay: boolean
    autoplaySeed: AutoplaySeed | null
    deaf: boolean
    mute: boolean
    autoplayRetries: number
    /** Set by a restore; null on a player created any other way. */
    restored: RestoreInfo | null
    _resuming: boolean
    _reconnecting: boolean
    _deferredStartTime: number
    previousIdentifiers: Set<string>
    self_deaf: boolean
    self_mute: boolean

    // Additional Internal Properties
    previousTracks: CircularBuffer<Track>
    _updateBatcher: MicrotaskUpdateBatcher
    _dataStore: Map<string, unknown> | null
    fading: FadingConfig | null
    crossfade: CrossfadeConfig | null
    ducking: boolean
    loudnessNormalizer: boolean
    _voiceWatchdogTimer: NodeJS.Timer | null
    _boundPlayerUpdate: (packet: Record<string, unknown>) => void
    _boundEvent: (payload: Record<string, unknown>) => void
    _boundAquaPlayerMove: (oldChannel: string, newChannel: string) => void
    _lastVoiceChannel: string | null
    _lastTextChannel: string | null

    // Getters
    get previous(): Track | null
    get currenttrack(): Track | null

    // Core Methods
    /**
     * Plays a track. If no track is provided, plays the next track in the queue.
     * @param track The track to play
     * @param options Options for playback
     * @example
     * ```ts
     * // Play the next track in the queue
     * await player.play();
     *
     * // Play a specific track
     * await player.play(track);
     *
     * // Play a track with custom user data attached to it
     * await player.play(track, { userData: { requesterId: '...' } });
     * ```
     */
    play(
      track?: Track | null,
      options?: {
        paused?: boolean
        startTime?: number
        noReplace?: boolean
        userData?: Record<string, unknown>
        /** Play once: no history, loop, autoplay or save */
        oneShot?: boolean
      }
    ): Promise<Player>

    /**
     * Connects the player to a voice channel
     * @param options Connection options
     * @example
     * ```ts
     * player.connect({
     *   guildId: '...',
     *   voiceChannel: '...',
     *   deaf: true
     * });
     * ```
     */
    connect(options?: ConnectionOptions): Player

    /**
     * Destroys the player and optionally cleans up resources
     * @param options Destruction options
     */
    destroy(options?: {
      preserveClient?: boolean
      skipRemote?: boolean
      preserveMessage?: boolean
      preserveReconnecting?: boolean
      preserveTracks?: boolean
    }): Player

    /**
     * Pauses or resumes the player
     * @param paused Whether to pause
     */
    pause(paused: boolean): Player

    /**
     * Seeks to a position in the current track
     * @param position Position in milliseconds
     */
    seek(position: number): Player

    /**
     * Stops the playback
     */
    stop(): Player

    /**
     * Takes over a failed or stuck track, for a host that will retry it. Call
     * it synchronously from the `trackError` or `trackStuck` listener for that
     * track; a claimed stuck track is not stopped. The
     * track's first end still emits `trackEnd` (any later end is dropped),
     * but aqualink neither plays the next
     * track nor emits `queueEnd` for it.
     *
     * Returns `release()`, to call when the host gives up retrying: it runs
     * the advance aqualink held back (the next track, or `queueEnd`), or,
     * before the end has arrived, lets it advance as usual (a stuck track is
     * stopped then). The claim lapses
     * at the next `trackStart` (nothing advances) or after
     * `Player.FAILED_TRACK_CLAIM_MS` (it advances as if released). A `play()`
     * of the claimed track (the retry) stops that timer: the claim then lasts
     * until the retry starts or fails. A later `trackError` ends the claim:
     * claim again there to keep owning the track.
     *
     * Returns null when called outside that track's `trackError` or
     * `trackStuck` emit.
     */
    claimFailedTrack(track: Track): (() => void) | null

    /**
     * Sets the player volume
     * @param volume Volume (0-1000)
     */
    setVolume(volume: number): Player

    /**
     * Sets the loop mode
     * @param mode Loop mode (off, track, queue)
     */
    setLoop(mode: LoopMode | LoopModeName, options?: LoopOptions): Player

    /**
     * Sets the text channel for the player
     * @param channel Channel ID
     */
    setTextChannel(channel: string): Player

    /**
     * Sets the voice channel and moves the player
     * @param channel Channel ID
     */
    setVoiceChannel(channel: string): Player

    /**
     * Disconnects the player from voice
     */
    disconnect(): Player
    _queueLeave(): Promise<void>

    /**
     * Shuffles the queue
     */
    shuffle(): Player

    /**
     * Gets the player queue
     */
    getQueue(): Queue

    /**
     * Replays the current track from the beginning
     */
    replay(): Player
    /** Plays a track from `previousTracks` again; false if it is not there. */
    playPrevious(target: Track): Promise<boolean>

    /**
     * Skips the current track
     */
    skip(target?: number | Track | string): Player

    // Advanced Methods
    getLyrics(options?: LyricsOptions): Promise<LyricsResponse | null>
    subscribeLiveLyrics(): Promise<unknown>
    unsubscribeLiveLyrics(): Promise<unknown>
    liveLyrics(guildId: string, state: boolean): Promise<unknown>
    autoplay(): Promise<Player>
    setAutoplay(enabled: boolean): Player

    // NodeLink playback config. Stored on any node, sent only where
    // node.isNodelink is true, and reapplied after a migration.
    /**
     * Auto-lowers music while someone speaks. This is the switch;
     * fading.ducking only carries its parameters.
     */
    setDucking(enabled: boolean): Player
    /** Merges into the player's complete fading config and sends all of it. */
    setFading(config: FadingConfig | null): Player
    setCrossfade(config: CrossfadeConfig | null): Player
    setLoudnessNormalizer(enabled: boolean): Player
    /** Replays the current track on that stream, in place; false if unsent. */
    setAudioTrack(id: string | null): Promise<boolean>
    updatePlayer(data: UpdatePlayerOptions['data']): Promise<unknown>
    cleanup(): Promise<void>
    getActiveMixer(guildId: string): Promise<unknown[]>
    updateMixerVolume(
      guildId: string,
      mix: string,
      volume: number
    ): Promise<unknown>
    removeMixer(guildId: string, mix: string): Promise<unknown>
    addMixer(guildId: string, options: MixerOptions): Promise<unknown>
    getLoadLyrics(encodedTrack: string): Promise<LyricsResponse | null>

    // Data Methods
    set(key: string, value: unknown): void
    get<T = unknown>(key: string): T | undefined
    clearData(): Player

    // Utility Methods
    send(data: Record<string, unknown>): void
    /** Resolves false when an immediate update failed (it is reported as an error). */
    batchUpdatePlayer(
      data: UpdatePlayerOptions['data'],
      immediate?: boolean
    ): Promise<boolean | void>

    // Internal Methods
    /** Run `fn` without emitting change events for what it changes; nests. */
    _quietly<T>(fn: () => T): T
    _parseLoop(loop: unknown): LoopMode
    _bindEvents(): void
    _startWatchdog(): void
    _handlePlayerUpdate(packet: Record<string, unknown>): void
    _handleEvent(payload: Record<string, unknown>): Promise<void>
    _voiceWatchdog(): Promise<void>
    _armVoiceDeadline(
      ms?: number,
      ifNone?: boolean,
      kind?: 'check' | 'stall' | null
    ): void
    _awaitVoiceServer(): void
    _getAutoplayTrack(
      sourceName: string,
      identifier: string,
      uri: string,
      requester: unknown,
      prev: Track
    ): Promise<Track | null>
    _handleAquaPlayerMove(oldChannel: string, newChannel: string): void

    // Event handler methods (called internally)
    trackStart(player: Player, track: Track): Promise<void>
    trackEnd(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    trackError(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    trackStuck(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    trackChange(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    socketClosed(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    lyricsLine(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    lyricsFound(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
    lyricsNotFound(
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ): Promise<void>
  }

  export class Track {
    constructor(data?: TrackData, requester?: unknown, node?: Node)

    /** Same audio: encoded string, else source identifier. */
    static same(a: TrackLike | null, b: TrackLike | null): boolean

    // Properties
    identifier: string
    isSeekable: boolean
    author: string
    position: number
    duration: number
    isStream: boolean
    title: string
    uri: string
    sourceName: string
    artworkUrl: string
    track: string | null
    playlist: PlaylistInfo | null
    userData: Record<string, unknown> | null
    /** Played with `play(track, { oneShot: true })` */
    oneShot: boolean
    /** A `pluginInfo.audioTracks` id, sent with every play; null: default. */
    audioTrackId: string | null
    /**
     * Whatever you passed as `requester` to `resolve`/`search`; aqualink never
     * inspects it beyond `.id` and `.username`. A track restored from a saved
     * snapshot comes back as `{ id, username }`, because `toJSON()` stores the
     * compact `"id:username"` form and `parseRequester` rebuilds it.
     */
    requester: unknown
    nodes: Node
    node: Node | null
    disposed: boolean

    // Internal Properties
    _infoCache: TrackInfo | null

    // Getters
    get info(): TrackInfo
    get length(): number
    get thumbnail(): string

    // Methods
    /**
     * Serializes the track into a record that `new Track(...)` accepts,
     * preserving encoded, info, pluginInfo and userData. The requester is
     * reduced to the compact `"id:username"` form.
     */
    toJSON(): SerializedTrack

    /**
     * Resolves local artwork/thumbnail
     */
    resolveThumbnail(url?: string): string | null

    /**
     * Resolves the track if it needs (re)resolution
     */
    resolve(aqua: Aqua, opts?: TrackResolutionOptions): Promise<Track | null>

    /**
     * Checks if the track is valid
     */
    isValid(): boolean

    /**
     * Disposes the track and frees resources
     */
    dispose(): void

    // Internal Methods
    _computeArtworkFromKnownSources(): string | null
  }

  export class Rest {
    constructor(aqua: Aqua, node: Node)

    aqua: Aqua
    node: Node
    sessionId: string
    calls: number

    // Additional Properties
    timeout: number
    concurrency: number
    searchConcurrency: number
    baseUrl: string
    defaultHeaders: Record<string, string>
    agent: unknown // HTTP/HTTPS Agent
    useHttp2: boolean

    // Core Methods
    /**
     * Sets the session ID for the REST connection
     * @param sessionId The session ID
     */
    setSessionId(sessionId: string | null): void

    /**
     * Makes a generic request to the Lavalink REST API
     * @param method HTTP method
     * @param endpoint API endpoint
     * @param body Request body
     */
    makeRequest<T = unknown>(
      method: HttpMethod,
      endpoint: string,
      body?: unknown,
      options?: RestRequestOptions
    ): Promise<T>

    /**
     * Updates a player via REST
     * @param options Update options
     */
    updatePlayer(
      options: UpdatePlayerOptions,
      requestOptions?: RestRequestOptions | null
    ): Promise<unknown>

    /**
     * Destroys a player via REST
     * @param guildId Guild ID
     */
    destroyPlayer(
      guildId: string,
      options?: RestRequestOptions | AbortSignal
    ): Promise<unknown>

    /**
     * Gets lyrics for a track
     * @param options Lyrics options
     */
    getLyrics(options: GetLyricsOptions): Promise<LyricsResponse | null>
    /** Lyrics for a search string. Returns null for an empty query. */
    searchLyrics(
      query: string,
      options?: { signal?: AbortSignal | null }
    ): Promise<LyricsResponse | null>

    /**
     * Subscribes to live lyrics events
     * @param guildId Guild ID
     * @param sync Whether to sync with playback
     */
    subscribeLiveLyrics(guildId: string, sync?: boolean): Promise<unknown>

    /**
     * Unsubscribes from live lyrics
     * @param guildId Guild ID
     */
    unsubscribeLiveLyrics(guildId: string): Promise<unknown>

    /**
     * Gets node statistics
     */
    getStats(): Promise<NodeStats>

    // Additional REST Methods
    getPlayer(guildId: string): Promise<unknown>
    getPlayers(): Promise<unknown>
    decodeTrack(
      encodedTrack: string,
      options?: RestRequestOptions
    ): Promise<unknown>
    decodeTracks(
      encodedTracks: string[],
      options?: RestRequestOptions
    ): Promise<unknown>
    getInfo(): Promise<NodeInfo>
    getVersion(): Promise<string>
    getRoutePlannerStatus(): Promise<unknown>
    freeRoutePlannerAddress(address: string): Promise<unknown>
    freeAllRoutePlannerAddresses(): Promise<unknown>
    addMixer(guildId: string, options: MixerOptions): Promise<unknown>
    getActiveMixer(guildId: string): Promise<unknown[]>
    updateMixerVolume(
      guildId: string,
      mix: string,
      volume: number
    ): Promise<unknown>
    removeMixer(guildId: string, mix: string): Promise<unknown>
    getLoadLyrics(
      encodedTrack: string,
      options?: RestRequestOptions
    ): Promise<LyricsResponse>
    loadTracks(
      identifier: string,
      options?: RestRequestOptions & { limit?: number }
    ): Promise<unknown>
    destroy(): void
  }

  export class Queue {
    constructor()

    // Properties
    /** Goes up by one per change and never goes back for a guild. */
    readonly rev: number
    readonly size: number
    readonly first: Track | null
    readonly last: Track | null

    // Methods
    /**
     * Adds a track to the queue
     * @param track Track to add
     */
    add(track: Track): Queue

    /**
     * Adds multiple tracks to the queue
     * @param tracks Tracks to add
     */
    add(...tracks: Track[]): Queue

    remove(track: Track): boolean

    /**
     * Clears the queue, disposing every track unless `dispose` is false.
     * Pass `{ dispose: false }` when the tracks are handed on elsewhere.
     */
    clear(options?: { dispose?: boolean }): void

    /**
     * Shuffles the queue
     */
    shuffle(): Queue

    peek(): Track | null
    isEmpty(): boolean
    toArray(): Track[]
    at(index: number): Track | null
    dequeue(): Track | undefined
    enqueue(track: Track): Queue
    move(from: number, to: number): Queue
    swap(index1: number, index2: number): Queue
  }

  export class Filters {
    constructor(player: Player, options?: FilterOptions)

    player: Player
    _pendingUpdate: boolean

    filters: {
      volume: number
      equalizer: EqualizerBand[]
      karaoke: KaraokeSettings | null
      timescale: TimescaleSettings | null
      tremolo: TremoloSettings | null
      vibrato: VibratoSettings | null
      rotation: RotationSettings | null
      distortion: DistortionSettings | null
      channelMix: ChannelMixSettings | null
      lowPass: LowPassSettings | null
      pluginFilters?: Record<string, unknown> | null
      nodelinkFilters?: NodelinkFilters | null
    }
    presets: {
      bassboost: number | null
      slowmode: boolean | null
      nightcore: boolean | null
      vaporwave: boolean | null
      _8d: boolean | null
    }

    // Filter Methods
    setEqualizer(bands: EqualizerBand[]): Filters
    setKaraoke(enabled: boolean, options?: KaraokeSettings): Filters
    setTimescale(enabled: boolean, options?: TimescaleSettings): Filters
    setTremolo(enabled: boolean, options?: TremoloSettings): Filters
    setVibrato(enabled: boolean, options?: VibratoSettings): Filters
    setRotation(enabled: boolean, options?: RotationSettings): Filters
    setDistortion(enabled: boolean, options?: DistortionSettings): Filters
    setChannelMix(enabled: boolean, options?: ChannelMixSettings): Filters
    setLowPass(enabled: boolean, options?: LowPassSettings): Filters
    setBassboost(enabled: boolean, options?: { value?: number }): Filters
    setSlowmode(enabled: boolean, options?: { rate?: number }): Filters
    setNightcore(enabled: boolean, options?: { rate?: number }): Filters
    setVaporwave(enabled: boolean, options?: { pitch?: number }): Filters
    set8D(enabled: boolean, options?: { rotationHz?: number }): Filters
    clearFilters(): Promise<Filters>
    updateFilters(): Promise<Filters>

    setPluginFilters(filters: Record<string, unknown> | null): Filters
    setPluginFilter(
      name: string,
      config: Record<string, unknown> | null
    ): Filters
    clearPluginFilters(): Filters

    /** Pass null to disable. Only sent to nodes where isNodelink is true. */
    setNodelinkFilter<K extends keyof NodelinkFilters>(
      name: K,
      config: NodelinkFilters[K] | null
    ): Filters
    clearNodelinkFilters(): Filters

    destroy(): void

    toJSON(): FiltersSnapshot
    applySnapshot(snapshot: FiltersSnapshot | null): Filters

    // Internal Methods
    _setFilter(filterName: string, enabled: boolean, options?: unknown): Filters
    _scheduleUpdate(): Filters
  }

  export class Connection {
    constructor(player: Player)

    voiceChannel: string
    sessionId: string | null
    endpoint: string | null
    token: string | null
    region: string | null
    sequence: number
    /** Which voice attempt is current. */
    generation: number

    // Internal Properties
    _player: Player
    _aqua: Aqua
    _nodes: Node
    _guildId: string
    _clientId: string
    _lastEndpoint: string | null
    _pendingUpdate: unknown
    _updateTimer: NodeJS.Timeout | null
    _hasDebugListeners: boolean
    _hasMoveListeners: boolean
    _lastSentVoiceKey: string
    _voiceInFlightKey: string
    _lastVoiceDataUpdate: number
    /** The generation whose credentials the node last accepted in a voice PATCH. */
    _patchedGeneration: number
    _selfLeave: (() => void) | null
    _stateFlags: number
    _regionMigrationAttempted: boolean

    // Methods
    setServerUpdate(data: VoiceServerUpdate['d']): void
    setStateUpdate(data: VoiceStateUpdate['d']): void
    updateSequence(seq: number): void
    destroy(): void
    attemptResume(): Promise<boolean>
    resendVoiceUpdate(force?: boolean): boolean
    /** Sends a scheduled voice update now. True once the node accepted it. */
    flushVoiceUpdate(): Promise<boolean>

    // Internal Methods
    _extractRegion(endpoint: string): string | null
    _scheduleVoiceUpdate(isResume?: boolean): void
    _executeVoiceUpdate(): Promise<boolean>
    _sendUpdate(payload: Record<string, unknown>): Promise<void>
    _prepareFreshVoiceJoin(): boolean
    _bumpGeneration(reason: string): void
    _handleDisconnect(): void
    _clearPendingUpdate(): void
    _checkRegionMigration(): void
  }

  export class Plugin {
    constructor(name: string)
    name: string
    load(aqua: Aqua): void | Promise<void>
    unload?(aqua: Aqua): void | Promise<void>
  }

  // Utility Classes
  export class MicrotaskUpdateBatcher {
    constructor(player: Player)
    player: Player | null
    updates: Record<string, unknown> | null
    scheduled: number
    flush: () => Promise<void>

    batch(data: Record<string, unknown>, immediate?: boolean): Promise<void>
    destroy(): void
    _flush(): Promise<void>
  }

  export class CircularBuffer<T = unknown> {
    constructor(size?: number)
    buffer: (T | undefined)[]
    size: number
    index: number
    count: number

    push(item: T): void
    getLast(): T | null
    clear(): void
    /** Takes out the newest occurrence of `item`; the rest keep their order. */
    remove(item: T): boolean
    /** Oldest entry first */
    toArray(): T[]
  }

  // Configuration Interfaces
  export interface AquaOptions {
    shouldDeleteMessage?: boolean
    defaultSearchPlatform?: SearchSource
    leaveOnEnd?: boolean
    restVersion?: RestVersion
    plugins?: Plugin[]
    send?: (payload: Record<string, unknown>) => void
    autoResume?: boolean
    infiniteReconnects?: boolean
    urlFilteringEnabled?: boolean
    restrictedDomains?: string[]
    allowedDomains?: string[]
    loadBalancer?: LoadBalancerStrategy
    nodeResolver?: NodeResolver
    nodeHealth?: NodeHealthOptions
    failoverOptions?: FailoverOptions
    useHttp2?: boolean
    autoRegionMigrate?: boolean
    debugTrace?: boolean
    traceMaxEntries?: number
    traceSink?: (entry: TraceEntry) => void
    /**
     * How `savePlayer` persists tracks.
     * - `'uri'` (default): only `track.uri`, re-resolved on restore
     * - `'full'`: the whole track record, restored locally with no REST call
     */
    persistTracks?: 'uri' | 'full'
    maxQueueSave?: number
    maxTracksRestore?: number
    fetchNowPlayingOnRestore?: boolean // fetch the message, not just its id
    trackResolveConcurrency?: number
    /**
     * Milliseconds between queued voice-state packets. Defaults to 0, which
     * sends them as soon as the queue is reached; the host library already
     * rate-limits gateway sends per shard. Positive values pace globally, so
     * N guilds leaving costs N intervals.
     */
    voiceStateInterval?: number
    /** How long a voice join may take to connect before it is retried, then the player destroyed. Default 30000. */
    voiceConnectTimeout?: number
    /** Per-request REST timeout, default 30000. Unrelated to the WS handshake timeout. */
    restTimeout?: number
    /**
     * Total concurrent REST requests per node. Defaults to the node's
     * maxSockets (128). Going above maxSockets queues the overflow inside the
     * HTTP agent, which has no priority lanes, so raise both together.
     */
    restConcurrency?: number
    /**
     * Of which searches, decodes and lyrics may hold at most this many.
     * Defaults to half of maxSockets (64). Always kept below restConcurrency
     * so a player call is never queued behind a search.
     */
    restSearchConcurrency?: number
    brokenPlayerStorePath?: string
  }

  export interface MovePlayerOptions {
    /** Allow a move onto the node the player is already on. */
    force?: boolean
    /** DELETE the node-side player before recreating it. */
    destroyRemote?: boolean
  }

  export interface RebuildPlayerOptions {
    node?: Node | string
    reason?: string
    /** Defaults to true. */
    destroyRemote?: boolean
    /**
     * Join voice fresh instead of carrying the old credentials over (with the
     * leave-and-rejoin fallback if the join brings none).
     */
    freshVoice?: boolean
  }

  export interface VoiceStatePayload {
    guild_id: string
    channel_id: string | null
    self_deaf?: boolean
    self_mute?: boolean
    txId?: number
  }

  export interface FailoverOptions {
    enabled?: boolean
    maxRetries?: number
    retryDelay?: number
    preservePosition?: boolean
    resumePlayback?: boolean
    cooldownTime?: number
    maxFailoverAttempts?: number
    /**
     * How long a node whose socket broke (1006, or no heartbeat) keeps its
     * players while it is reconnected, in ms. Default 5000; 0 moves them at
     * once. An HTTP answer to the reconnect (502, 404, ...) moves them when
     * another comes at least 1 s after the first.
     */
    linkGraceMs?: number
    /**
     * Players a node may hold after a failover's move, asked at each pick;
     * null or undefined means no limit. A player no node has room for stays
     * on the failed node (reported as `deferred`) and is tried again.
     */
    capacity?: (node: Node) => number | null | undefined
    /** Picks a failed guild's target from candidates; null defers it. */
    admit?:
      | ((request: AdmissionRequest) => AdmissionAnswer | Promise<AdmissionAnswer>)
      | null
    /** How long admit may take before its signal aborts. Default 5000. */
    admitTimeoutMs?: number
    /** How long an admitted node may take to accept the guild. Default 5000. */
    transferTimeoutMs?: number
  }

  export type AdmissionAnswer = Node | null | undefined

  export interface AdmissionRequest {
    guildId: string
    /** The failed node the guild's player is still held on. */
    from: Node
    /** Usable, within capacity, not tried yet; best first. */
    candidates: Node[]
    /** Nodes that failed to take this guild earlier in the round. */
    tried: Node[]
    /** Aborted at admitTimeoutMs, or when the player is ended meanwhile. */
    signal: AbortSignal
  }

  export type GuildRecoveryOutcome =
    | 'moved' // committed on another node
    | 'resumed' // the failed node came back with the guild's player
    | 'rebuilt' // the failed node came back on a new session; rebuilt there
    | 'failed' // nothing to rebuild (no voice channel), or the rebuild failed
    | 'cancelled' // the host ended the player first

  export interface GuildRecoveryInfo {
    outcome: GuildRecoveryOutcome
    /** Name of the node the guild failed on. */
    from: string | null
    /** Name of the node it ended on, when it has one. */
    to: string | null
    /** Targets that were asked to accept it. */
    attempts: number
    /** Failover rounds it was in. */
    rounds: number
    /** From its first round to this outcome. */
    ms: number
    error: string | null
  }

  /** @internal One failover round of a failed node. */
  export interface FailoverRound {
    from: Node
    announced: boolean
    counts: Map<Node, number>
  }

  export interface NodeAttemptResult {
    ok: boolean
    /** Counts every attempt this node has started. */
    generation: number
    /** 1 for the first attempt since the node was last ready. */
    attempt: number
    /** What a failed attempt was waiting for; null when it succeeded. */
    phase: 'dial' | 'ready' | 'rest' | null
    cause:
      | 'timeout'
      | 'refused'
      | 'non101'
      | 'auth'
      | 'http'
      | 'closed'
      | 'invalid'
      | 'network'
      | null
    /** HTTP status of the upgrade (non101, auth) or of the REST check (http, auth). */
    status: number | null
    /** WebSocket close code (closed). */
    code: number | null
    error: string | null
    /** Whether the ready resumed the session; null when it failed. */
    resumed: boolean | null
    linkGrace: boolean
    ms: number
  }

  export interface NodeLinkRestoredData {
    /** From the close to the resumed ready. */
    downMs: number
    /** Players on the node when the link came back. */
    players: number
    /** Of those, how many the node no longer had; they are rebuilt. */
    missing: number
  }

  /** The WebSocket listeners a Node binds once and reuses. */
  export interface NodeBoundHandlers {
    open: Node['_handleOpen']
    error: Node['_handleError']
    message: Node['_handleMessage']
    close: Node['_handleClose']
    connect: () => Promise<void>
  }

  export interface NodeOptions extends NodeRestOptions, NodeAgentOptions {
    host: string
    name?: string
    port?: number | string
    auth?: string
    password?: string
    ssl?: boolean
    secure?: boolean
    sessionId?: string
    regions?: DiscordVoiceRegion[]
    priority?: number
  }

  /** Per-node overrides of the Aqua-wide REST limits. */
  export interface NodeRestOptions {
    restTimeout?: number
    restConcurrency?: number
    restSearchConcurrency?: number
  }

  /**
   * Socket and TLS tuning for the node's REST agent. Bun honours the socket
   * knobs like Node from 1.4.2, including Agent.createConnection.
   */
  export interface NodeAgentOptions {
    maxSockets?: number
    maxFreeSockets?: number
    freeSocketTimeout?: number
    keepAliveMsecs?: number
    maxCachedSessions?: number
    rejectUnauthorized?: boolean
    ca?: string | Buffer | Array<string | Buffer>
    cert?: string | Buffer | Array<string | Buffer>
    key?: string | Buffer | Array<string | Buffer>
    passphrase?: string
    servername?: string
  }

  export interface NodeAdditionalOptions
    extends NodeRestOptions,
      NodeAgentOptions {
    resumeTimeout?: number
    autoResume?: boolean
    /** First retry delay in ms, doubled per attempt up to 60 s. */
    reconnectTimeout?: number
    reconnectTries?: number
    infiniteReconnects?: boolean
    /** Deadline of one connection attempt: upgrade, ready and REST check. */
    timeout?: number
    maxPayload?: number
    skipUTF8Validation?: boolean
  }

  export interface PlayerOptions {
    guildId: string
    textChannel: string
    voiceChannel: string
    defaultVolume?: number
    loop?: LoopModeName
    deaf?: boolean
    mute?: boolean
    /** false: no voice join is sent; the node already has the connection. */
    join?: boolean
    voiceOptions?: VoiceOptions | null
  }

  export interface ConnectionOptions {
    guildId: string
    voiceChannel: string
    textChannel?: string
    deaf?: boolean
    mute?: boolean
    defaultVolume?: number
    region?: DiscordVoiceRegion
    /** Sets player.voiceOptions, on an existing player too; omit to keep */
    voiceOptions?: VoiceOptions | null
  }

  /** Extra fields for the node's voice state; aqualink's own are refused */
  export interface VoiceOptions {
    /** NodeLink: highest DAVE version to offer, 0 = no DAVE */
    maxDaveProtocolVersion?: number
    [field: string]: unknown
  }

  export interface RestRequestOptions {
    signal?: AbortSignal | null
    /** Overrides the node's restTimeout for this call. */
    timeout?: number
    /** Lane override. Inferred from the endpoint when omitted. */
    priority?: 'high' | 'low'
  }

  export interface ResolveOptions {
    query: string
    source?: SearchSource | string
    requester: unknown
    nodes?: string | Node | Node[]
    /** Aborting rejects with an AbortError rather than a resolve failure. */
    signal?: AbortSignal | null
    timeout?: number
    /** Send `query` as it is: a complete identifier, not text to search */
    raw?: boolean
    /** At most this many tracks (1-100, else ignored); NodeLink only */
    limit?: number
  }

  // Response and Data Interfaces
  export interface ResolveResponse {
    loadType: LoadType
    exception: LavalinkException | null
    playlistInfo: PlaylistInfo | null
    pluginInfo: Record<string, unknown>
    tracks: Track[]
  }

  export interface LavalinkCpuStats {
    cores: number
    systemLoad: number
    lavalinkLoad: number
    nodelinkLoad?: never
  }

  export interface NodelinkCpuStats {
    cores: number
    systemLoad: number
    nodelinkLoad: number
    lavalinkLoad?: never
  }

  export type NodeCpuStats = LavalinkCpuStats | NodelinkCpuStats

  /** One entry from `aqua.getTrace()`, also passed to `traceSink`. */
  export interface TraceEntry {
    /** Monotonically increasing within one Aqua instance */
    seq: number
    /** `Date.now()` when the entry was recorded */
    at: number
    event: string
    data: unknown
  }

  export interface NodeStats {
    players: number
    playingPlayers: number
    uptime: number
    memory: {
      free: number
      used: number
      allocated: number
      reservable: number
      /** NodeLink: resident set size, bytes */
      rss?: number
      /** NodeLink: the memory limit it runs under, bytes */
      limit?: number
      /** NodeLink: room left under `limit`, bytes */
      available?: number
      /** NodeLink: where `limit` came from */
      limitSource?: string
    }
    cpu: NodeCpuStats
    frameStats: {
      sent: number
      nulled: number
      deficit: number
    }
    ping?: number
    capacity?: { maxPlayingPlayers: number }
  }

  export interface NodeInfo {
    version: {
      semver: string
      major: number
      minor: number
      patch: number
    }
    buildTime: number
    git: {
      branch: string
      commit: string
      commitTime: number
    }
    jvm: string
    lavaplayer: string
    sourceManagers: string[]
    filters: string[]
    plugins: Array<{
      name: string
      version: string
    }>
  }

  export interface TrackInfo {
    identifier: string
    isSeekable: boolean
    author: string
    length: number
    isStream: boolean
    title: string
    uri: string
    sourceName: string
    artworkUrl: string
    position?: number
    isrc?: string | null
  }

  export interface TrackData {
    encoded?: string | null
    track?: string | null
    info: TrackInfo
    pluginInfo?: Record<string, unknown>
    playlist?: PlaylistInfo
    userData?: Record<string, unknown>
    audioTrackId?: string | null
    node?: Node
    nodes?: Node
  }

  /**
   * A track as persisted by `savePlayer` when `persistTracks: 'full'`.
   * Round-trips through `new Track(record, requester, node)` with no
   * network call.
   */
  export interface SerializedTrack extends TrackData {
    encoded: string | null
    requester?: string | null // compact "id:username", as SavedPlayerData['r']
  }

  export interface PlaylistInfo {
    name: string
    selectedTrack?: number
    thumbnail?: string
    title?: string
  }

  export interface LavalinkException {
    message: string
    severity: string
    cause: string
  }

  // Filter Interfaces
  /** NodeLink animates parameter changes instead of jumping to them. */
  export interface AnimationTransition {
    durationMs: number
    curve?: string
  }

  export interface EchoSettings {
    delay?: number
    feedback?: number
    mix?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface ReverbSettings {
    roomSize?: number
    damping?: number
    wetLevel?: number
    dryLevel?: number
    width?: number
    mix?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface HighPassSettings {
    smoothing?: number
    targetAlpha?: number
    transition?: AnimationTransition
  }

  export interface ChorusSettings {
    rate?: number
    depth?: number
    feedback?: number
    delay?: number
    mix?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface PhaserSettings {
    rate?: number
    depth?: number
    feedback?: number
    delay?: number
    mix?: number
    stages?: number
    minFrequency?: number
    maxFrequency?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface FlangerSettings {
    rate?: number
    depth?: number
    feedback?: number
    delay?: number
    mix?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface SpatialSettings {
    x?: number
    y?: number
    z?: number
    depth?: number
    rate?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface CompressorSettings {
    threshold?: number
    ratio?: number
    attack?: number
    release?: number
    gain?: number
    makeupGain?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface PhonographSettings {
    frequency?: number
    depth?: number
    crackle?: number
    flutter?: number
    room?: number
    micAgc?: number
    drive?: number
    transition?: AnimationTransition
    alpha?: number
  }

  export interface TesseractSettings {
    rotationHz?: number
    transition?: AnimationTransition
    alpha?: number
  }

  /**
   * Filters NodeLink implements that Lavalink has no equivalent for. They are
   * stored on any node but only sent to one where `isNodelink` is true, so a
   * player that later moves onto a NodeLink node picks them up.
   */
  export interface FadingSection {
    duration: number
    curve?: string
    type?: 'volume' | 'tape' | 'scratch' | 'both'
  }

  export interface DuckingConfig {
    enabled?: boolean
    duration?: number
    /** 0..1 multiplier applied while someone is speaking */
    targetVolume?: number
    curve?: string
  }

  /**
   * NodeLink rebuilds this from zero defaults on every update, so aqualink
   * keeps a complete copy per player and always sends the whole object.
   * `ducking` here only carries parameters; Player.setDucking() is the switch.
   */
  export interface FadingConfig {
    enabled?: boolean
    trackStart?: FadingSection
    trackEnd?: FadingSection
    trackStop?: FadingSection
    seek?: FadingSection
    pause?: FadingSection
    resume?: FadingSection
    ducking?: DuckingConfig
  }

  export interface CrossfadeConfig {
    enabled?: boolean
    /** clamped to 0..30000 by NodeLink */
    duration?: number
    curve?: 'linear' | 'sine' | 'sinusoidal'
    mode?: 'preload' | 'stream'
    /** clamped to 20..30000 */
    minBufferMs?: number
    bufferMs?: number
  }

  export interface NodelinkFilters {
    echo?: EchoSettings
    reverb?: ReverbSettings
    highpass?: HighPassSettings
    chorus?: ChorusSettings
    phaser?: PhaserSettings
    flanger?: FlangerSettings
    spatial?: SpatialSettings
    compressor?: CompressorSettings
    phonograph?: PhonographSettings
    tesseract?: TesseractSettings
  }

  export interface FiltersSnapshot {
    volume: number
    equalizer: EqualizerBand[]
    karaoke: KaraokeSettings | null
    timescale: TimescaleSettings | null
    tremolo: TremoloSettings | null
    vibrato: VibratoSettings | null
    rotation: RotationSettings | null
    distortion: DistortionSettings | null
    channelMix: ChannelMixSettings | null
    lowPass: LowPassSettings | null
    pluginFilters: Record<string, unknown> | null
    nodelinkFilters: NodelinkFilters | null
    presets: {
      bassboost: number | null
      slowmode: boolean | null
      nightcore: boolean | null
      vaporwave: boolean | null
      _8d: boolean | null
    }
  }

  export interface FilterOptions {
    volume?: number
    equalizer?: EqualizerBand[]
    karaoke?: KaraokeSettings
    timescale?: TimescaleSettings
    tremolo?: TremoloSettings
    vibrato?: VibratoSettings
    rotation?: RotationSettings
    distortion?: DistortionSettings
    channelMix?: ChannelMixSettings
    lowPass?: LowPassSettings
    bassboost?: number
    slowmode?: boolean
    nightcore?: boolean
    vaporwave?: boolean
    _8d?: boolean
  }

  export interface EqualizerBand {
    band: number
    gain: number
  }

  export interface KaraokeSettings {
    level?: number
    monoLevel?: number
    filterBand?: number
    filterWidth?: number
  }

  export interface TimescaleSettings {
    speed?: number
    pitch?: number
    rate?: number
  }

  export interface TremoloSettings {
    frequency?: number
    depth?: number
  }

  export interface VibratoSettings {
    frequency?: number
    depth?: number
  }

  export interface RotationSettings {
    rotationHz?: number
  }

  export interface DistortionSettings {
    distortion?: number
    sinOffset?: number
    sinScale?: number
    cosOffset?: number
    cosScale?: number
    tanOffset?: number
    tanScale?: number
    offset?: number
    scale?: number
  }

  export interface ChannelMixSettings {
    leftToLeft?: number
    leftToRight?: number
    rightToLeft?: number
    rightToRight?: number
  }

  export interface LowPassSettings {
    smoothing?: number
  }

  export interface MixerOptions {
    identifier?: string
    encoded?: string
    userData?: Record<string, unknown>
    volume?: number
  }

  // Voice Update Interfaces
  export interface VoiceStateUpdate {
    d: {
      guild_id: string
      channel_id: string | null
      user_id: string
      session_id: string
      deaf: boolean
      mute: boolean
      self_deaf: boolean
      self_mute: boolean
      suppress: boolean
      request_to_speak_timestamp: string | null
    }
    t: 'VOICE_STATE_UPDATE'
  }

  export interface VoiceServerUpdate {
    d: {
      token: string
      guild_id: string
      endpoint: string | null
    }
    t: 'VOICE_SERVER_UPDATE'
  }

  // Utility Interfaces
  export interface LyricsOptions {
    signal?: AbortSignal | null
    query?: string
    useCurrentTrack?: boolean
    skipTrackSource?: boolean
  }

  /**
   * The track NodeLink matched for a query lookup. Present only on query
   * lookups, never on an encodedTrack request, so always guard it.
   * `encoded` round-trips into /v4/loadlyrics?encodedTrack=, so it can be
   * played or used to subscribe to live lyrics.
   */
  export interface LyricsTrack {
    encoded: string
    info: {
      title: string
      author: string
      artworkUrl: string | null
      uri: string
      sourceName: string
      length: number
      isrc: string | null
      identifier: string
      isStream: boolean
      isSeekable: boolean
    }
  }

  /** NodeLink: one lyric line. Note this is NOT the Lavalink plugin's
   *  `{ line, timestamp }` — different location and different fields. */
  export interface LyricsDataLine {
    text: string
    time: number
    duration: number
    /** Present when the provider supplies word-level timing. */
    words?: Array<{ text: string; timestamp: number; duration: number }>
  }

  /** NodeLink: the lyrics payload. `{}` only when loadType is 'empty'. */
  export interface LyricsData {
    name?: string
    synced?: boolean
    lines?: LyricsDataLine[]
    provider?: string
    /** Set when loadType is 'error'. */
    message?: string
    severity?: string
  }

  /** The Lavalink lyrics-plugin shape. Lines are `{ line, timestamp }`. */
  export interface LavalinkLyricsResponse {
    text?: string
    source?: string
    lines?: Array<{
      line: string
      timestamp?: number
    }>
    loadType?: never
    data?: never
    track?: never
  }

  /** The NodeLink shape. Lines live at `data.lines` as LyricsDataLine. */
  export interface NodelinkLyricsResponse {
    loadType: 'lyrics' | 'empty' | 'error'
    data?: LyricsData
    /** Only on a query lookup, never on an encodedTrack request. */
    track?: LyricsTrack
    text?: never
    source?: never
    lines?: never
  }

  /**
   * A response comes from one server or the other, never both. Narrow on
   * `loadType` before reading either side:
   * ```ts
   * const lines = res.loadType ? res.data?.lines : res.lines
   * ```
   */
  export type LyricsResponse =
    | LavalinkLyricsResponse
    | NodelinkLyricsResponse

  export interface AutoplaySeed {
    trackId: string
    artistIds: string
  }

  export interface UpdatePlayerOptions {
    guildId: string
    data: {
      track?: { encoded: string | null }
      position?: number
      volume?: number
      paused?: boolean
      filters?: Record<string, unknown>
      voice?: Record<string, unknown>
    }
  }

  /** Lyrics for a track you already have. For a search string, use searchLyrics. */
  export interface GetLyricsOptions {
    signal?: AbortSignal | null
    track: {
      info: TrackInfo
      /** Enables the direct routes; without it the lookup searches by title. */
      encoded?: string
      identifier?: string
      /** Enables the Lavalink player route. Not implemented by NodeLink. */
      guildId?: string
    }
    skipTrackSource?: boolean
  }

  // State Management Interfaces
  export interface PlayerState {
    guildId: string
    textChannel: string
    voiceChannel: string
    volume: number
    paused: boolean
    position: number
    current: Track | null
    queue: Track[]
    loop: LoopMode
    loopCount: LoopCount | null
    shuffle: boolean
    deaf: boolean
    mute: boolean
    connected: boolean
    filters: FiltersSnapshot | null
    previousTracks: Track[]
    previousIdentifiers: string[]
    isAutoplayEnabled: boolean
    autoplaySeed: Track | null
    dataStore: [string, unknown][] | null
    fading: FadingConfig | null
    crossfade: CrossfadeConfig | null
    ducking: boolean
    loudnessNormalizer: boolean
    voiceOptions: VoiceOptions | null
  }

  export interface BrokenPlayerState extends PlayerState {
    originalNodeId: string
    brokenAt: number
  }

  export interface MigrationResult {
    guildId: string
    success: boolean
    error?: Error | unknown
  }

  export interface FailoverFailure {
    guildId: string
    reason: string
  }

  export type RestoreOutcome =
    | 'fresh' // not adopted: the snapshot was replayed as before
    | 'continued' // the node still plays the saved track; nothing sent
    | 'promoted' // the node moved on to a queued track; nothing sent
    | 'replayed' // the saved track ended and loops: restarted from 0
    | 'advanced' // the saved track ended: the next one plays from 0
    | 'ended' // it ended with nothing after it: the player idles
    | 'idle' // nothing played when saved, nothing plays now

  /** Why aqualink ended the player. Stable: hosts may key on it. */
  export type VoiceCloseCause =
    | 'no_channel'
    | 'disconnected'
    | 'rejoins_exhausted'
    | 'voice_deadline'

  /** A voice close, or (with `timeout`) a voice that never came up. */
  export interface VoiceClosePayload {
    op?: 'event'
    type?: 'WebSocketClosedEvent'
    guildId: string
    /** Discord's close code; null when the voice deadline gave up. */
    code: number | null
    reason: string
    byRemote: boolean
    timeout?: true
    cause: VoiceCloseCause
  }

  export interface ReconnectionFailedData {
    code: number | null
    error: Error
    fresh: true
    payload: VoiceClosePayload
    reason: 'voice_deadline' | 'rejoins_exhausted'
    retriesLeft: 0
  }

  export type PlayerChangeData =
    | { kind: 'pause'; value: boolean }
    | { kind: 'volume'; value: number }
    | { kind: 'loop'; value: LoopModeName; count: LoopCount | null }
    | { kind: 'seek'; value: number }
    | { kind: 'filters'; value?: undefined }
    | { kind: 'audioTrack'; value: string | null }

  export interface TrackStartPayload extends Record<string, unknown> {
    /** The node re-sent the start of a stream that survived a resume. */
    resumed: boolean
    /** The same play on another audio stream, from `setAudioTrack`. */
    audioSwitch: boolean
  }

  export interface QueueChangeData {
    rev: number
    size: number
  }

  export interface PlayerReconnectData {
    /** True for the node's own reconnect (PlayerReconnectingEvent). */
    resuming: boolean
    fresh?: true
    code?: number | null
    /**
     * 'leave_rejoin': leaving the channel to join it again for a new voice
     * server (see `Player.voiceRejoining`); `cause` says why.
     * 'worker_failed': the node lost the player (a NodeLink cluster worker
     * died); it is rebuilt on the node and joins voice fresh.
     * 'player_missing': the node's link came back but it no longer had the
     * player; rebuilt the same way.
     */
    reason?:
      | 'socket_closed'
      | 'voice_deadline'
      | 'leave_rejoin'
      | 'worker_failed'
      | 'player_missing'
    /**
     * With 'leave_rejoin'. 'no_credentials': a rejoin in the channel brought
     * none. 'node_stalled': the node's own reconnect did not come through.
     */
    cause?: 'no_credentials' | 'node_stalled'
  }

  export interface RestoreInfo {
    /** The player the node kept through the restart was taken over. */
    adopted: boolean
    outcome: RestoreOutcome
    /** Name of the node the player was restored on. */
    node: string | null
    /** The saved track, when it finished while the process was away. */
    endedTrack: Track | null
  }

  /** A Track, or a track record as a node sends it. */
  export type TrackLike =
    | Track
    | { encoded?: string | null; info?: { identifier?: string } }

  export interface SavedPlayerData {
    g: string // guildId
    t: string // textChannel
    v: string // voiceChannel
    // uri, or the whole record under persistTracks: 'full'
    u: string | SerializedTrack | null
    ud: Record<string, unknown> | null // current track userData
    p: number // position
    ts: number // timestamp
    // queue uris, or whole records under persistTracks: 'full'
    q: (string | SerializedTrack)[]
    r: string | null // requester
    vol: number // volume
    pa: boolean // paused
    pl: boolean // playing
    nw: string | null // nowPlayingMessage id
    n?: string | null // node that held the player
    loop?: number // loop mode, as Player.LOOP_MODES
    lc?: LoopCount | null // loop count
    vo?: VoiceOptions // voiceOptions, when set
  }

  export interface TrackResolutionOptions {
    platform?: SearchSource
    node?: Node
    toFront?: boolean
  }

  /**
   * A map of Discord voice region codes to their string values.
   * Each entry shows the country and airport name in IntelliSense.
   *
   * Use `VoiceRegion.bom`, `VoiceRegion.gru`, etc. for full autocomplete descriptions,
   * or pass raw strings like `'bom'` directly — both are accepted by `NodeOptions.regions`.
   *
   * @example
   * ```ts
   * // With descriptions in IntelliSense
   * { host: '...', regions: [VoiceRegion.gru, VoiceRegion.eze] }
   *
   * // Raw strings also work
   * { host: '...', regions: ['gru', 'eze'] }
   * ```
   */
  export const VoiceRegion: {
    // ─── Asia Pacific ─────────────────────────────────────────────────────────

    /** 🇮🇳 Mumbai Chhatrapati Shivaji Maharaj International */
    readonly India: 'bom'
    /** 🇸🇬 Changi Airport */
    readonly Singapore: 'sin'
    /** 🇯🇵 Tokyo Narita International */
    readonly Japan: 'nrt'
    /** 🇰🇷 Seoul Incheon International */
    readonly SouthKorea: 'icn'
    /** 🇭🇰 Hong Kong International */
    readonly HongKong: 'hkg'
    /** 🇦🇺 Sydney Kingsford Smith */
    readonly Australia: 'syd'
    /** 🇮🇩 Jakarta Soekarno-Hatta International */
    readonly Indonesia: 'cgk'

    // ─── Europe ───────────────────────────────────────────────────────────────

    /** 🇩🇪 Frankfurt Airport */
    readonly Germany: 'fra'
    /** 🇳🇱 Amsterdam Schiphol */
    readonly Netherlands: 'ams'
    /** 🇬🇧 London Heathrow */
    readonly UnitedKingdom: 'lhr'
    /** 🇫🇷 Paris Charles de Gaulle */
    readonly France: 'cdg'
    /** 🇪🇸 Madrid Barajas */
    readonly Spain: 'mad'
    /** 🇮🇹 Milan Malpensa */
    readonly Italy: 'mxp'
    /** 🇸🇪 Stockholm Arlanda */
    readonly Sweden: 'arn'
    /** 🇫🇮 Helsinki Vantaa */
    readonly Finland: 'hel'
    /** 🇵🇱 Warsaw Chopin */
    readonly Poland: 'waw'
    /** 🇷🇴 Bucharest Henri Coanda */
    readonly Romania: 'buh'
    /** 🇷🇺 St. Petersburg Pulkovo */
    readonly RussiaSTP: 'led'
    /** 🇷🇺 Moscow Sheremetyevo */
    readonly RussiaMoscow: 'svo'

    // ─── Middle East & Africa ─────────────────────────────────────────────────

    /** 🇮🇱 Tel Aviv Ben Gurion */
    readonly Israel: 'tlv'
    /** 🇦🇪 Dubai International */
    readonly UAE: 'dxb'
    /** 🇸🇦 Dammam King Fahd International */
    readonly SaudiArabia: 'dmm'
    /** 🇿🇦 Johannesburg O.R. Tambo International */
    readonly SouthAfrica: 'jnb'

    // ─── North America ────────────────────────────────────────────────────────

    /** 🇺🇸 Newark / New York */
    readonly USANewark: 'ewr'
    /** 🇺🇸 Washington D.C. Dulles */
    readonly USAWashington: 'iad'
    /** 🇺🇸 Atlanta Hartsfield-Jackson */
    readonly USAAtlanta: 'atl'
    /** 🇺🇸 Miami International */
    readonly USAMiami: 'mia'
    /** 🇺🇸 Chicago O'Hare */
    readonly USAChicago: 'ord'
    /** 🇺🇸 Dallas/Fort Worth */
    readonly USADallas: 'dfw'
    /** 🇺🇸 Seattle-Tacoma / Oregon */
    readonly USASeattle: 'sea'
    /** 🇺🇸 Los Angeles International */
    readonly USALosAngeles: 'lax'
    /** 🇨🇦 Toronto Pearson International */
    readonly CanadaToronto: 'yyz'
    /** 🇨🇦 Montreal Pierre Elliott Trudeau */
    readonly CanadaMontreal: 'ymq'

    // ─── South America ────────────────────────────────────────────────────────

    /** 🇧🇷 Sao Paulo Guarulhos International */
    readonly Brazil: 'gru'
    /** 🇨🇱 Santiago Arturo Merino Benitez */
    readonly Chile: 'scl'
    /** 🇦🇷 Buenos Aires Ministro Pistarini */
    readonly Argentina: 'eze'
  }

  /**
   * Discord voice server region prefix (derived from IATA airport codes).
   * Used in `NodeOptions.regions` to match players to the best Lavalink node
   * based on Discord's voice endpoint (e.g. `c-bom06-xxxx.discord.media` -> `'bom'`).
   *
   * For descriptions on each value, use the `VoiceRegion` object in your IDE.
   */
  export type DiscordVoiceRegion =
    | (typeof VoiceRegion)[keyof typeof VoiceRegion]
    | (string & {})

  // Type Unions and Enums
  export type SearchSource =
    | 'ytsearch'
    | 'ytmsearch'
    | 'scsearch'
    | 'spsearch'
    | 'amsearch'
    | 'dzsearch'
    | 'yandexsearch'
    | 'soundcloud'
    | 'youtube'
    | 'spotify'
    | 'applemusic'
    | 'deezer'
    | 'bandcamp'
    | 'vimeo'
    | 'twitch'
    | 'http'

  export type LoopMode = 0 | 1 | 2
  export type LoopModeName = 'none' | 'track' | 'queue'
  /** Plays still to come after the current one, of `times` in all. */
  export interface LoopCount {
    times: number
    remaining: number
    then: LoopThen
  }
  /** The mode a counted track loop leaves when it ends. */
  export type LoopThen = 'none' | 'queue'
  export interface LoopOptions {
    /** 2 to 100, track loop only: total plays, the current one included */
    times?: number
    /** with times: the mode after the count, default 'none' */
    then?: LoopThen
  }

  export type LoadType =
    | 'track'
    | 'playlist'
    | 'search'
    | 'empty'
    | 'error'
    | 'LOAD_FAILED'
    | 'NO_MATCHES'

  export type RestVersion = 'v3' | 'v4'

  export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'

  export type LoadBalancerStrategy = 'leastLoad' | 'leastRest' | 'random'
  /** Why a player moved; callers of movePlayerToNode pass their own. */
  export type MigrationReason =
    | 'failover'
    | 'rollback' // a failover's move broke: back on the failed node
    | 'region'
    | (string & {})

  export type NodeSelectReason =
    | 'player'
    | 'rest'
    | 'order'
    | 'failover'
    | 'restore'
    | 'region'

  export interface NodeSelectContext {
    candidates?: Node[] | null
    region?: string | null
    guildId?: string | null
    /** Ignored if honouring it would leave nothing to choose from. */
    exclude?: (Node | string)[] | null
  }

  export type NodeHealthStatus = 'healthy' | 'degraded' | 'critical' | 'unknown'

  export interface NodeHealth {
    status: NodeHealthStatus
    score: number
    /** 0-1 fraction of the whole machine, or null with no stats. */
    cpuLoad: number | null
    processLoad: number | null
    memoryUsage: number | null
    players: number
    playingPlayers: number
    ping: number
    /** Milliseconds since the last stats frame, null if none has arrived. */
    statsAge: number | null
    reasons: string[]
  }

  /**
   * Fractions, not percentages. A node over a max is dropped from selection
   * while any other node remains; a warn only shows up in `reasons`.
   */
  export interface NodeHealthOptions {
    maxCpuLoad?: number
    maxMemoryUsage?: number
    warnCpuLoad?: number
    warnMemoryUsage?: number
    /** REST requests in a row the node did not answer before it is critical. Default 3. */
    maxRestFailures?: number
    /** How long a run of REST failures keeps the node critical, in ms. Default 60000. */
    restFailureWindow?: number
  }

  export interface EjectResult {
    node: string
    total: number
    moved: number
    failed: number
  }

  export interface NodeResolverContext {
    reason: NodeSelectReason
    want: 'one' | 'many'
    candidates: Node[]
    region: string | null
    guildId: string | null
  }

  export interface NodeResolverApi {
    score(node: Node): number
    sort(nodes?: Node[]): Node[]
    best(nodes?: Node[]): Node | null
  }

  /** Return nullish to fall through to the built-in balancer. */
  export type NodeResolver = (
    ctx: NodeResolverContext,
    api: NodeResolverApi
  ) => Node | Node[] | null | undefined

  export type EventHandler<T = unknown> = (...args: T[]) => void | Promise<void>

  // Event Interfaces
  export interface AquaEvents {
    nodeConnect: (node: Node) => void
    nodeConnected: (node: Node) => void
    nodeDisconnect: (node: Node, data: { code: number; reason: string }) => void
    nodeError: (node: Node, error: Error) => void
    nodeReconnect: (node: Node, data: Record<string, unknown>) => void
    /** One per connection attempt; a failed one is also a nodeError. */
    nodeAttempt: (node: Node, result: NodeAttemptResult) => void
    nodeCreate: (node: Node) => void
    nodeDestroy: (node: Node) => void
    nodeReady: (node: Node, data: Record<string, unknown>) => void
    /** Emitted only when players are actually being moved off the node. */
    nodeFailover: (node: Node) => void
    /** The node's link came back inside its grace; nothing was moved. */
    nodeLinkRestored: (node: Node, data: NodeLinkRestoredData) => void
    /** Once per guild a failover took up, when its recovery ends. */
    guildRecovery: (guildId: string, info: GuildRecoveryInfo) => void
    nodeFailoverComplete: (
      node: Node,
      successful: number,
      failed: number,
      failures: FailoverFailure[],
      /** Guild ids left on the node for a later round (none took them). */
      deferred: string[]
    ) => void
    nodeConnectionStatus: (
      node: Node,
      payload: Record<string, unknown>
    ) => void
    playerCreate: (player: Player) => void
    playerDestroy: (player: Player) => void
    /** Not emitted for the state a restore, failover or move writes back. */
    playerChange: (player: Player, change: PlayerChangeData) => void
    /** Not emitted for the state a restore, failover or move writes back. */
    queueChange: (player: Player, change: QueueChangeData) => void
    playerUpdate: (player: Player, packet: Record<string, unknown>) => void
    playerMigrated: (
      oldPlayer: Player,
      newPlayer: Player,
      targetNode: Node,
      reason: MigrationReason
    ) => void
    playerRestored: (player: Player, info: RestoreInfo) => void
    /** No longer emitted: a failed voice now rejoins the same player. */
    playerReconnected: (player: Player, data: Record<string, unknown>) => void
    playerReconnect: (player: Player, data: PlayerReconnectData) => void
    trackStart: (
      player: Player,
      track: Track,
      payload: TrackStartPayload
    ) => void
    trackEnd: (player: Player, track: Track, reason?: string) => void
    trackError: (player: Player, track: Track, error: Error | unknown) => void
    trackStuck: (player: Player, track: Track, thresholdMs: number) => void
    trackChange: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    /** `track` is the track the queue ended after */
    queueEnd: (player: Player, track: Track | null) => void
    playerMove: (oldChannel: string, newChannel: string) => void
    playersRebuilt: (node: Node, count: number) => void
    reconnectionFailed: (player: Player, data: ReconnectionFailedData) => void
    socketClosed: (player: Player, payload: VoiceClosePayload) => void
    lyricsLine: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    lyricsFound: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    lyricsNotFound: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    eternalboxInfo: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    eternalboxJump: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    streamMetadata: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    sponsorBlockSegmentsLoaded: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    sponsorBlockSegmentSkipped: (
      player: Player,
      track: Track,
      payload: Record<string, unknown>
    ) => void
    autoplayFailed: (player: Player, error: Error) => void
    debug: (source: string, message: string) => void
    error: (node: Node | null, error: Error) => void
  }

  export interface PlayerEvents {
    destroy: () => void
    playerUpdate: (packet: Record<string, unknown>) => void
    event: (payload: Record<string, unknown>) => void
    trackStart: (track: Track) => void
    trackEnd: (track: Track, reason?: string) => void
    trackError: (track: Track, error: Error | unknown) => void
    trackStuck: (track: Track, thresholdMs: number) => void
    trackChange: (track: Track, payload: Record<string, unknown>) => void
    socketClosed: (payload: Record<string, unknown>) => void
    lyricsLine: (track: Track, payload: Record<string, unknown>) => void
    lyricsFound: (track: Track, payload: Record<string, unknown>) => void
    lyricsNotFound: (track: Track, payload: Record<string, unknown>) => void
  }

  // Event Emitter Type Extensions for Aqua
  interface Aqua {
    on<K extends keyof AquaEvents>(event: K, listener: AquaEvents[K]): this
    on(event: string | symbol, listener: (...args: unknown[]) => void): this

    once<K extends keyof AquaEvents>(event: K, listener: AquaEvents[K]): this
    once(event: string | symbol, listener: (...args: unknown[]) => void): this

    emit<K extends keyof AquaEvents>(
      event: K,
      ...args: Parameters<AquaEvents[K]>
    ): boolean
    emit(event: string | symbol, ...args: unknown[]): boolean

    off<K extends keyof AquaEvents>(event: K, listener: AquaEvents[K]): this
    off(event: string | symbol, listener: (...args: unknown[]) => void): this

    removeListener<K extends keyof AquaEvents>(
      event: K,
      listener: AquaEvents[K]
    ): this
    removeListener(
      event: string | symbol,
      listener: (...args: unknown[]) => void
    ): this

    addListener<K extends keyof AquaEvents>(
      event: K,
      listener: AquaEvents[K]
    ): this
    addListener(
      event: string | symbol,
      listener: (...args: unknown[]) => void
    ): this

    removeAllListeners<K extends keyof AquaEvents>(event?: K): this
    removeAllListeners(event?: string | symbol): this
  }

  interface Player {
    on<K extends keyof PlayerEvents>(event: K, listener: PlayerEvents[K]): this
    on(event: string | symbol, listener: (...args: unknown[]) => void): this

    once<K extends keyof PlayerEvents>(
      event: K,
      listener: PlayerEvents[K]
    ): this
    once(event: string | symbol, listener: (...args: unknown[]) => void): this

    emit<K extends keyof PlayerEvents>(
      event: K,
      ...args: Parameters<PlayerEvents[K]>
    ): boolean
    emit(event: string | symbol, ...args: unknown[]): boolean

    off<K extends keyof PlayerEvents>(event: K, listener: PlayerEvents[K]): this
    off(event: string | symbol, listener: (...args: unknown[]) => void): this

    removeListener<K extends keyof PlayerEvents>(
      event: K,
      listener: PlayerEvents[K]
    ): this
    removeListener(
      event: string | symbol,
      listener: (...args: unknown[]) => void
    ): this

    addListener<K extends keyof PlayerEvents>(
      event: K,
      listener: PlayerEvents[K]
    ): this
    addListener(
      event: string | symbol,
      listener: (...args: unknown[]) => void
    ): this

    removeAllListeners<K extends keyof PlayerEvents>(event?: K): this
    removeAllListeners(event?: string | symbol): this
  }

  // Additional Filter Preset Options
  export interface FilterPresetOptions {
    value?: number
    rate?: number
    pitch?: number
    rotationHz?: number
  }

  // Error Extensions
  export interface AquaError extends Error {
    statusCode?: number
    statusMessage?: string
    headers?: Record<string, string>
    body?: unknown
  }

  // Extended ResolveOptions for internal use
  export interface ExtendedResolveOptions extends ResolveOptions {
    node?: Node
  }

  // Export constants
  export const LOOP_MODES: {
    readonly NONE: 0
    readonly TRACK: 1
    readonly QUEUE: 2
  }

  export const AqualinkEvents: {
    readonly TrackStart: 'trackStart'
    readonly TrackEnd: 'trackEnd'
    readonly TrackError: 'trackError'
    readonly TrackStuck: 'trackStuck'
    readonly TrackChange: 'trackChange'
    readonly SocketClosed: 'socketClosed'
    readonly LyricsLine: 'lyricsLine'
    readonly LyricsFound: 'lyricsFound'
    readonly LyricsNotFound: 'lyricsNotFound'
    readonly QueueEnd: 'queueEnd'
    readonly PlayerUpdate: 'playerUpdate'
    readonly PlayerChange: 'playerChange'
    readonly QueueChange: 'queueChange'
    readonly PlayerMove: 'playerMove'
    readonly PlayerReconnected: 'playerReconnected'
    readonly PlayerReconnect: 'playerReconnect'
    readonly AutoplayFailed: 'autoplayFailed'
    readonly ReconnectionFailed: 'reconnectionFailed'
    readonly NodeConnect: 'nodeConnect'
    readonly NodeCreate: 'nodeCreate'
    readonly NodeError: 'nodeError'
    readonly NodeDisconnect: 'nodeDisconnect'
    readonly NodeReconnect: 'nodeReconnect'
    readonly NodeAttempt: 'nodeAttempt'
    readonly NodeDestroy: 'nodeDestroy'
    readonly NodeReady: 'nodeReady'
    readonly NodeCustomOp: 'nodeCustomOp'
    readonly NodeFailover: 'nodeFailover'
    readonly NodeFailoverComplete: 'nodeFailoverComplete'
    readonly NodeLinkRestored: 'nodeLinkRestored'
    readonly GuildRecovery: 'guildRecovery'
    readonly Debug: 'debug'
    readonly Error: 'error'
    readonly PlayerCreate: 'playerCreate'
    readonly PlayerDestroy: 'playerDestroy'
    readonly PlayersRebuilt: 'playersRebuilt'
    readonly PlayerMigrated: 'playerMigrated'
    readonly PlayerRestored: 'playerRestored'
    readonly EternalBoxInfo: 'eternalboxInfo'
    readonly EternalBoxJump: 'eternalboxJump'
    readonly StreamMetadata: 'streamMetadata'
    readonly SponsorBlockSegmentsLoaded: 'sponsorBlockSegmentsLoaded'
    readonly SponsorBlockSegmentSkipped: 'sponsorBlockSegmentSkipped'
    readonly NodeConnectionStatus: 'nodeConnectionStatus'
  }
}

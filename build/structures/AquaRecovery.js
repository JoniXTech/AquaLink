const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const { AqualinkEvents } = require('./AqualinkEvents')
const { emitOperationalError, reportSuppressedError } = require('./Reporting')
const Track = require('./Track')
const { LOOP_MODES } = require('./Player')

// What a restore still applies from a hold: the node ending the track the
// adopted player now holds.
const HELD_ENDINGS = new Set([
  'TrackEndEvent',
  'TrackExceptionEvent',
  'TrackStuckEvent'
])

const httpStatus = (error) =>
  error?.statusCode || error?.status || error?.response?.statusCode || null

// A voice update returns before the handshake; NodeLink reports
// `connected` within about a second. So a restored or migrated player gets
// a short voice deadline: the node's answer about it is quick.
const RESTORE_VOICE_CHECK_MS = 5000
// A node that lost a player reports it twice (WorkerFailedEvent, then a
// 5001 close); within this window the second report is the same loss.
const LOST_PLAYER_DEDUPE_MS = 10000
// migratePlayer's answer for a player no node can take yet.
const DEFERRED = Symbol('deferred')
// A player replaced by recovery: what the host holds (message, tracks,
// voice) is kept for the player that takes over, and the node is not told.
const RETIRE = Object.freeze({
  preserveClient: true,
  skipRemote: true,
  preserveMessage: true,
  preserveTracks: true,
  preserveReconnecting: true
})

class AquaRecovery {
  constructor(aqua, deps) {
    this.aqua = aqua
    this._functions = deps._functions
    this.MAX_CONCURRENT_OPS = deps.MAX_CONCURRENT_OPS
    this.BROKEN_PLAYER_TTL = deps.BROKEN_PLAYER_TTL
    this.FAILOVER_CLEANUP_TTL = deps.FAILOVER_CLEANUP_TTL
    this.MAX_FAILOVER_QUEUE = deps.MAX_FAILOVER_QUEUE
    this.MAX_REBUILD_LOCKS = deps.MAX_REBUILD_LOCKS
    this.PLAYER_BATCH_SIZE = deps.PLAYER_BATCH_SIZE
    this.RECONNECT_DELAY = deps.RECONNECT_DELAY
    this.NODE_TIMEOUT = deps.NODE_TIMEOUT
    this.EMPTY_ARRAY = deps.EMPTY_ARRAY
    this._trackResolveActive = 0
    this._trackResolveQueue = []
    this._brokenSnapshotNodes = new Set()
    this._brokenSnapshotWrites = new Map()
    this._lostPlayers = new Map()
    // failed node -> timer of the next try at moving its deferred players
    this._deferredRetries = new Map()
    // guildId -> its open recovery (_open)
    this._recoveries = new Map()
    // node -> guilds admitted to it whose player is not built yet
    this._reserved = new Map()
    // nodes whose new session is being rebuilt from the snapshot
    this._rebuilding = new Set()
  }

  // How often a failed node's deferred players are tried again.
  static DEFERRED_RETRY_MS = 5000

  // The node no longer has this guild's player (a NodeLink worker died) and
  // will not bring it back: nothing there reconnects, so waiting for the
  // voice deadline only adds silence. The player is rebuilt on the node at
  // once with all its state, and joins voice fresh, since the session the
  // old credentials belonged to died with the worker. Each loss is handled
  // once, whichever report arrives first.
  recreateLostPlayer(guildId, node, reason, code = null) {
    const id = String(guildId)
    const player = this.aqua.players.get(id)
    if (!player || player.destroyed || (node && player.nodes !== node))
      return false
    const now = Date.now()
    for (const [gid, at] of this._lostPlayers) {
      if (now - at >= LOST_PLAYER_DEDUPE_MS) this._lostPlayers.delete(gid)
    }
    if (this._lostPlayers.has(id)) return false
    this._lostPlayers.set(id, now)
    if (this.aqua.debugTrace) {
      this.aqua._trace('player.lost', { guildId: id, node: node?.name, reason })
    }
    this.aqua.emit(AqualinkEvents.PlayerReconnect, player, {
      code,
      fresh: true,
      resuming: false,
      reason
    })
    this.rebuildPlayerInPlace(id, {
      node: player.nodes,
      reason,
      destroyRemote: false,
      freshVoice: true
    }).catch((error) =>
      reportSuppressedError(this.aqua, 'player.lost.rebuild', error, {
        guildId: id,
        reason
      })
    )
    return true
  }

  _stateFor(id) {
    const existing = this.aqua._failoverState[id]
    if (existing) return existing

    const created = {
      connected: false,
      failoverInProgress: false,
      attempts: 0,
      lastAttempt: 0
    }
    this.aqua._failoverState[id] = created
    return created
  }

  _deleteState(id) {
    delete this.aqua._failoverState[id]
  }

  withGuildLifecycleLock(guildId, scope, fn) {
    const id = String(guildId)
    const previous = this.aqua._guildLifecycleLocks.get(id) || Promise.resolve()
    const run = previous
      .catch(() => {})
      .then(async () => {
        if (this.aqua?.debugTrace) {
          this.aqua._trace('guild.lock.acquire', { guildId: id, scope })
        }
        try {
          return await fn()
        } finally {
          if (this.aqua?.debugTrace) {
            this.aqua._trace('guild.lock.release', { guildId: id, scope })
          }
        }
      })

    const tail = run.finally(() => {
      if (this.aqua._guildLifecycleLocks.get(id) === tail) {
        this.aqua._guildLifecycleLocks.delete(id)
      }
    })

    // The caller gets run's error; the tail only orders the next waiter.
    tail.catch(this._functions.noop)
    this.aqua._guildLifecycleLocks.set(id, tail)
    return run
  }

  storeBrokenPlayers(node) {
    const id = node.name || node.host
    const now = Date.now()
    const records = []
    for (const player of this.aqua.players.values()) {
      if (player.nodes !== node) continue
      const record = this._serializeBrokenPlayer(player, id, now)
      if (!record) continue
      this.aqua._brokenPlayers.set(String(player.guildId), {
        originalNodeId: id,
        brokenAt: now
      })
      records.push(record)
    }
    return this._writeBrokenPlayerSnapshot(id, records)
  }

  // A new session on the node: its held players come back from the
  // snapshot, and its open recoveries end with what that left.
  async rebuildBrokenPlayers(node) {
    this._rebuilding.add(node)
    let failed = null
    try {
      failed = await this._rebuildFromSnapshot(node)
    } finally {
      this._rebuilding.delete(node)
    }
    this._settleNode(node, failed)
  }

  // Resolves to the guilds it could not rebuild.
  async _rebuildFromSnapshot(node) {
    const id = node.name || node.host
    const rebuildGuilds = new Set()
    const now = Date.now()
    for (const [guildId, state] of this.aqua._brokenPlayers) {
      if (
        state.originalNodeId === id &&
        now - state.brokenAt < this.BROKEN_PLAYER_TTL
      ) {
        rebuildGuilds.add(guildId)
      }
    }
    if (!rebuildGuilds.size) {
      await this._deleteBrokenPlayerSnapshot(id)
      return null
    }
    const pendingWrite = this._brokenSnapshotWrites.get(id)
    if (pendingWrite) await pendingWrite.catch(this._functions.noop)
    const rebuilds = await this._readBrokenPlayerSnapshot(id, rebuildGuilds)
    if (!rebuilds.length) return null
    const successes = []
    const failed = []
    for (let i = 0; i < rebuilds.length; i += this.MAX_CONCURRENT_OPS) {
      const batch = rebuilds.slice(i, i + this.MAX_CONCURRENT_OPS)
      const results = await Promise.allSettled(
        batch.map((state) =>
          this.restorePlayer(state, node).then((ok) => ({
            ok,
            guildId: state.g
          }))
        )
      )
      for (let j = 0; j < results.length; j++) {
        const result = results[j]
        const state = batch[j]
        if (result.status === 'fulfilled' && result.value?.ok) {
          successes.push(result.value.guildId)
        } else {
          failed.push(state)
        }
      }
    }
    for (const guildId of successes) this.aqua._brokenPlayers.delete(guildId)
    for (const state of failed) {
      this.aqua._brokenPlayers.set(String(state.g), {
        originalNodeId: id,
        brokenAt: state.brokenAt || now
      })
    }
    await this._writeBrokenPlayerSnapshot(id, failed)
    if (successes.length)
      this.aqua.emit(AqualinkEvents.PlayersRebuilt, node, successes.length)
    this.performCleanup()
    return new Set(failed.map((state) => String(state.g)))
  }

  async rebuildPlayer(state, targetNode) {
    const {
      guildId,
      textChannel,
      voiceChannel,
      current,
      volume = 65,
      deaf = true
    } = state
    const id = String(guildId)
    return this.withGuildLifecycleLock(id, 'rebuild', async () => {
      const lockKey = `rebuild_${id}`
      if (this.aqua._rebuildLocks.has(lockKey)) return
      this.aqua._rebuildLocks.add(lockKey)
      try {
        if (this.aqua.players.has(id)) {
          await this.aqua.destroyPlayer(id)
          await this._functions.delay(this.RECONNECT_DELAY)
        }
        const player = this.aqua.createPlayer(targetNode, {
          guildId: id,
          textChannel,
          voiceChannel,
          defaultVolume: volume,
          deaf,
          mute: !!state.mute,
          voiceOptions: state.voiceOptions,
          resuming: true
        })
        if (current && player?.queue?.add) {
          // Paused with the track, not by a later op: a pause sent before
          // voice is up leaves the deferred track waiting for a playerUpdate
          // a paused player never sends.
          // Paused and at its position in the same update as the track.
          await player._quietly(() => {
            player.queue.add(current)
            return player.play(undefined, {
              oneShot: current.oneShot,
              paused: !!state.paused,
              startTime: state.position || 0
            })
          })
        }
        return player
      } finally {
        this.aqua._rebuildLocks.delete(lockKey)
      }
    })
  }

  async handleNodeFailover(failedNode) {
    if (!this.aqua.failoverOptions.enabled) return
    const id = failedNode.name || failedNode.host
    const now = Date.now()
    const state = this._stateFor(id)
    if (state.failoverInProgress) return
    if (
      state.lastAttempt &&
      now - state.lastAttempt < this.aqua.failoverOptions.cooldownTime
    ) {
      // A node that drops again within the cooldown still has its players
      // tried, by the deferred retry, rather than left on it.
      if (this._heldPlayers(failedNode).length) this._deferRetry(failedNode)
      return
    }
    if (state.attempts >= this.aqua.failoverOptions.maxFailoverAttempts) return

    state.connected = false
    state.lastAttempt = now
    state.attempts++
    try {
      await this._runRound(failedNode, false)
    } catch (error) {
      emitOperationalError(this.aqua, null, error)
    }
  }

  async _runRound(failedNode, retry) {
    const state = this._stateFor(failedNode.name || failedNode.host)
    state.failoverInProgress = true
    try {
      await this._moveNodePlayers(failedNode, retry)
    } finally {
      state.failoverInProgress = false
    }
    // Back while the round ran: the guilds it left there stayed.
    this._settleNode(failedNode)
  }

  // One round of moving a failed node's players. Those no node takes stay
  // on it, held, and are tried again until it is back or empty. A first
  // round is always reported, even when nothing can take a guild; a retry
  // round only once a guild is placed or fails.
  async _moveNodePlayers(failedNode, retry = false) {
    const players = this._heldPlayers(failedNode)
    if (!players.length) return
    const round = { from: failedNode, announced: false, counts: new Map() }
    if (!retry) this._announce(round)
    const results = await this.migratePlayersOptimized(players, round)
    const failures = []
    const deferred = []
    let moved = 0
    for (const r of results) {
      if (r.deferred) deferred.push(r.guildId)
      else if (r.success) moved++
      else {
        failures.push({
          guildId: r.guildId,
          reason: r.error?.message || String(r.error)
        })
      }
    }
    if (round.announced) {
      this._emit(
        AqualinkEvents.NodeFailoverComplete,
        failedNode,
        moved,
        failures.length,
        failures,
        deferred
      )
    }
    if (deferred.length) this._deferRetry(failedNode)
    this.performCleanup()
  }

  // Only when guilds are actually being moved; a node that dropped with
  // nothing on it has nodeDisconnect for that.
  _announce(round) {
    if (round.announced) return
    round.announced = true
    this._emit(AqualinkEvents.NodeFailover, round.from)
  }

  // A failed node's players still waiting, from the host's map: a destroyed
  // node's own list is cleared, its players are not.
  _heldPlayers(node) {
    const held = []
    for (const player of this.aqua.players.values()) {
      if (player.nodes === node && !player.destroyed) held.push(player)
    }
    return held
  }

  // Host listeners run inside a guild's move; one that throws must not
  // leave the move half done.
  _emit(event, ...args) {
    try {
      this.aqua.emit(event, ...args)
    } catch (error) {
      reportSuppressedError(this.aqua, `failover.${event}`, error)
    }
  }

  _deferRetry(failedNode) {
    if (this._deferredRetries.has(failedNode)) return
    const timer = setTimeout(() => {
      this._deferredRetries.delete(failedNode)
      this._retryDeferred(failedNode).catch((error) =>
        emitOperationalError(this.aqua, null, error)
      )
    }, AquaRecovery.DEFERRED_RETRY_MS)
    timer.unref?.()
    this._deferredRetries.set(failedNode, timer)
  }

  async _retryDeferred(failedNode) {
    // Back: its ready handling owns the players now. A destroyed or
    // replaced node keeps its players until a round places them.
    if (failedNode.isUsable) return
    const id = failedNode.name || failedNode.host
    if (this._stateFor(id).failoverInProgress) {
      this._deferRetry(failedNode)
      return
    }
    await this._sweep(failedNode)
    if (!this._heldPlayers(failedNode).length) {
      if (!this.aqua.nodeMap.has(id)) this._deleteState(id)
      return
    }
    if (failedNode.inLinkGrace || !this._hasFailoverTarget(failedNode)) {
      this._deferRetry(failedNode)
      return
    }
    await this._runRound(failedNode, true)
  }

  // Guilds held on a node still down whose player went meanwhile: ended by
  // the host, or placed by something else. Under each guild's lock, so a
  // move in progress is not taken for either.
  async _sweep(node) {
    const guilds = []
    for (const [guildId, record] of this._recoveries) {
      if (record.from === node) guilds.push(guildId)
    }
    await Promise.all(
      guilds.map((guildId) =>
        this.withGuildLifecycleLock(guildId, 'failover-sweep', () => {
          if (this._recoveries.get(guildId)?.from !== node) return
          const player = this.aqua.players.get(guildId)
          if (!player || player.destroyed) this._close(guildId, 'cancelled')
          else if (player.nodes !== node)
            this._close(guildId, 'moved', { to: player.nodes })
        })
      )
    )
  }

  // Asked at every admission: a node's link can break during a failover,
  // and a node it fills reaches the host's limit. Admitted guilds count
  // from admission on, before their player exists.
  _canTakePlayer(node) {
    if (!node.isUsable || node.inLinkGrace) return false
    const limit = this.aqua.failoverOptions.capacity?.(node)
    if (limit == null) return true
    const reserved = this._reserved.get(node) || 0
    return this.aqua._placedPlayers(node) + reserved < limit
  }

  _hasFailoverTarget(failedNode) {
    for (const node of this.aqua.nodeMap.values()) {
      if (node !== failedNode && this._canTakePlayer(node)) return true
    }
    return false
  }

  _reserve(node, by) {
    const left = (this._reserved.get(node) || 0) + by
    if (left > 0) this._reserved.set(node, left)
    else this._reserved.delete(node)
  }

  // Nodes that can take one more guild now, best first. The guilds this
  // round placed are weighed on the balancer's own scale.
  _candidates(round, tried) {
    const scored = []
    for (const node of this.aqua.nodeMap.values()) {
      if (node === round.from || tried.includes(node)) continue
      if (!this._canTakePlayer(node)) continue
      const extraPlayers = round.counts.get(node) || 0
      scored.push({ node, score: this.aqua.scoreNode(node, { extraPlayers }) })
    }
    scored.sort((a, b) => a.score - b.score)
    return scored.map((entry) => entry.node)
  }

  // The guild's target, reserved, or null to leave it where it is. Asked
  // while its player is still live on the failed node.
  async _admit(round, player, tried) {
    const candidates = this._candidates(round, tried)
    if (!candidates.length) return null
    const admit = this.aqua.failoverOptions.admit
    let node = candidates[0]
    if (typeof admit === 'function') {
      node = await this._askAdmission(admit, player, {
        guildId: String(player.guildId),
        from: round.from,
        candidates,
        tried: tried.slice()
      })
      if (!node) return null
      // Asked again: the answer may have taken long enough for the node
      // to fill up or drop.
      if (!candidates.includes(node) || !this._canTakePlayer(node)) {
        if (!candidates.includes(node)) {
          reportSuppressedError(
            this.aqua,
            'failover.admit',
            new Error(`admit chose ${node?.name ?? node}, not a candidate`),
            { guildId: player.guildId }
          )
        }
        return null
      }
    }
    this._reserve(node, 1)
    round.counts.set(node, (round.counts.get(node) || 0) + 1)
    return node
  }

  // The host's answer, or null once it is no longer wanted: the player was
  // ended meanwhile, or admitTimeoutMs passed. The signal tells the host.
  async _askAdmission(admit, player, request) {
    const controller = new AbortController()
    const { signal } = controller
    const ms = Number(this.aqua.failoverOptions.admitTimeoutMs) || 5000
    const timer = setTimeout(
      () => controller.abort(new Error(`No admission within ${ms} ms`)),
      ms
    )
    timer.unref?.()
    const onDestroy = () => controller.abort(new Error('Player destroyed'))
    player.once('destroy', onDestroy)
    const abandoned = new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve(null), { once: true })
    )
    try {
      const answer = Promise.resolve().then(() =>
        admit({ ...request, signal })
      )
      // A rejection after the guild stopped waiting changes nothing; one
      // before is caught below.
      answer.catch(this._functions.noop)
      const node = await Promise.race([answer, abandoned])
      return signal.aborted ? null : node || null
    } catch (error) {
      reportSuppressedError(this.aqua, 'failover.admit', error, {
        guildId: request.guildId
      })
      return null
    } finally {
      clearTimeout(timer)
      player.off?.('destroy', onDestroy)
    }
  }

  _transferTimeout() {
    return Number(this.aqua.failoverOptions.transferTimeoutMs) || 5000
  }

  // True when `player` is no longer the guild's: ended by the host,
  // replaced, or dropped by the failed node's new session. That session's
  // rebuild ends the recovery (_settleNode); otherwise it ends here.
  _gone(guildId, player, from) {
    const current = this.aqua.players.get(guildId)
    if (current === player && !player?.destroyed) return false
    if (from.isUsable && !from.inLinkGrace) return true
    if (current && !current.destroyed && current.nodes?.isUsable)
      this._close(guildId, 'moved', { to: current.nodes })
    else this._close(guildId, 'cancelled')
    return true
  }

  // The target takes the guild: it answers a player update within
  // transferTimeoutMs. Nothing of the guild's voice goes to it before.
  // Resolves to the error when it did not.
  async _accept(target, guildId, volume) {
    const ms = this._transferTimeout()
    const controller = new AbortController()
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error(`${target.name} did not take guild ${guildId} in ${ms} ms`)
        ),
      ms
    )
    timer.unref?.()
    const request = target.rest.updatePlayer(
      { guildId, data: { volume } },
      { signal: controller.signal, timeout: ms }
    )
    // Settled by the race below; its error is what _accept returns.
    request.catch(this._functions.noop)
    // A request queued behind the guild's earlier ones is not aborted by
    // the signal while it waits, so the deadline is raced as well.
    const deadline = new Promise((resolve) =>
      controller.signal.addEventListener(
        'abort',
        () => resolve(controller.signal.reason),
        { once: true }
      )
    )
    try {
      return await Promise.race([request.then(() => null), deadline])
    } catch (error) {
      return error
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }

  async migratePlayersOptimized(players, round) {
    const results = []
    for (let i = 0; i < players.length; i += this.MAX_CONCURRENT_OPS) {
      const batch = players.slice(i, i + this.MAX_CONCURRENT_OPS)
      const batchResults = await Promise.allSettled(
        batch.map((player) => this.migratePlayer(player, round))
      )
      for (let j = 0; j < batchResults.length; j++) {
        const result = batchResults[j]
        // Ended by the host while it waited: nothing was there to move.
        if (result.status === 'fulfilled' && !result.value) continue
        const guildId = String(batch[j].guildId)
        if (result.value === DEFERRED) {
          results.push({ guildId, deferred: true })
          continue
        }
        results.push({
          guildId,
          success: result.status === 'fulfilled',
          error: result.reason
        })
      }
    }
    return results
  }

  // One guild of a round, under its lock. The old player stays live until
  // a target has been admitted and has accepted the guild; only then is it
  // retired and the guild built there. A target that breaks after that is
  // left for the next admitted one, and if none takes it the guild goes
  // back onto the failed node as it was (_rollback), to wait.
  //
  // `listed` is from the failed node's player list, taken before the lock.
  // A voice deadline's move or a lost-worker rebuild may have replaced it
  // since; migrating that destroyed object would replace the live player
  // with one that has no voice channel.
  async migratePlayer(listed, round) {
    const guildId = String(listed?.guildId)
    const scope = 'failover-migrate'
    return this.withGuildLifecycleLock(guildId, scope, async () => {
      const player = this.aqua.players.get(guildId)
      const from = round.from
      if (!player || player.destroyed) {
        this._gone(guildId, player, from)
        return null
      }
      // Moved since the list was taken. On a node that failed as well, that
      // node's own round takes it.
      if (player.nodes !== from) {
        if (!player.nodes?.isUsable) return null
        this._close(guildId, 'moved', { to: player.nodes })
        return player
      }
      // A new player on the node, which is back: its new session rebuilt it.
      // Another one on the node while it is down is a rollback copy: moved.
      if (player !== listed && from.isUsable && !from.inLinkGrace) return null
      const record = this._open(guildId, from, player)
      record.rounds++
      if (!player.voiceChannel) return this._endWithoutChannel(round, guildId)

      const tried = []
      const { maxRetries, retryDelay } = this.aqua.failoverOptions
      let retired = null
      let lastError = null
      for (let attempt = 0; attempt < Math.max(1, maxRetries); attempt++) {
        if (attempt)
          await this._functions.delay(retryDelay * 1.5 ** (attempt - 1))
        const holder = retired?.player || player
        const target = await this._admit(round, holder, tried)
        if (!retired && this._gone(guildId, player, from)) {
          if (target) this._reserve(target, -1)
          if (target) round.counts.set(target, round.counts.get(target) - 1)
          return null
        }
        if (!target) break
        this._announce(round)
        record.attempts++
        let reserved = true
        let placed = false
        try {
          const volume = retired ? retired.state.volume : (player.volume ?? 100)
          const refused = await this._accept(target, guildId, volume)
          // It may have taken the update all the same. Bounded, so a hung
          // DELETE does not hold the guild's next requests there.
          const copy = { timeout: this._transferTimeout() }
          if (refused) {
            lastError = refused
            tried.push(target)
            target._leaveCopy?.(guildId, copy)
            continue
          }
          if (!retired) {
            if (this._gone(guildId, player, from)) {
              target._leaveCopy?.(guildId, copy)
              return null
            }
            // Left its channel while the target answered.
            if (!player.voiceChannel) {
              target._leaveCopy?.(guildId, copy)
              return this._endWithoutChannel(round, guildId)
            }
            retired = this._retire(player)
          }
          // Released as its player is created (synchronously, in _build),
          // which counts against the node from then on.
          this._reserve(target, -1)
          reserved = false
          let newPlayer
          try {
            newPlayer = await this._build(target, retired)
          } catch (error) {
            lastError = error
            target._leaveCopy?.(guildId, copy)
            tried.push(target)
            continue
          }
          from._leaveCopy?.(guildId)
          this._commit(guildId, retired, newPlayer, 'failover', 'moved')
          placed = true
          return newPlayer
        } finally {
          if (reserved) this._reserve(target, -1)
          if (!placed) round.counts.set(target, round.counts.get(target) - 1)
        }
      }
      // Back on a new session while the guild was being moved: that session
      // holds nothing of it, so it is rebuilt there rather than put back.
      if (retired && from.isUsable && !from.inLinkGrace && !from.resumed) {
        try {
          const rebuilt = await this._build(from, retired)
          this._commit(guildId, retired, rebuilt, 'rollback', 'rebuilt')
          return rebuilt
        } catch (error) {
          lastError = error
        }
      }
      if (retired) {
        try {
          this._rollback(from, player, retired, record)
        } catch (error) {
          // The player is gone for good (its playerDestroy came as the
          // move began); the bot must not stay in the channel.
          player._queueLeave?.()
          this._close(guildId, 'failed', { error })
          throw error
        }
      }
      if (lastError && this.aqua.debugTrace) {
        this.aqua._trace('failover.deferred', {
          guildId,
          from: from.name,
          error: lastError.message || String(lastError)
        })
      }
      return DEFERRED
    })
  }

  // Out of its channel: nothing to rebuild a player for.
  async _endWithoutChannel(round, guildId) {
    this._announce(round)
    await this.aqua.destroyPlayer(guildId)
    round.from._leaveCopy?.(guildId)
    const error = new Error('No voice channel to recover')
    this._close(guildId, 'failed', { error })
    throw error
  }

  // The retired guild built on `node`: voice, queue, filters, position.
  // Throws, with nothing of it left here, if that failed.
  async _build(node, { state, oldVoice }) {
    const drops = node._linkDrops
    let player = null
    try {
      player = this.createPlayerOnNode(node, state)
      this._applyVoiceBootstrap(player, oldVoice)
      await this.restorePlayerState(player, state)
      // Its requests were dropped when the link broke (they may not wait
      // inside this lock), so what the node holds is partial.
      if (!node.isUsable || node._linkDrops !== drops) {
        throw new Error(`Link to ${node.name} broke during the move`)
      }
      return player
    } catch (error) {
      player?.destroy?.(RETIRE)
      throw error
    }
  }

  _commit(guildId, retired, player, reason, outcome) {
    if (retired.oldMessage) player.nowPlayingMessage = retired.oldMessage
    const node = player.nodes
    const old = retired.player
    this._emit(AqualinkEvents.PlayerMigrated, old, player, node, reason)
    this._close(guildId, outcome, { to: node })
  }

  // Captures the player and retires it, keeping what the host still holds
  // (its message, its tracks) and the node's copy, which stays until the
  // guild is committed elsewhere.
  _retire(player) {
    const state = this.capturePlayerState(player)
    if (!state) throw new Error('Failed to capture state')
    const connection = player.connection
    const oldVoice = connection
      ? {
          sid: connection.sessionId,
          ep: connection.endpoint,
          tok: connection.token,
          reg: connection.region,
          cid: connection.channelId,
          // A rolled-back copy resends these on a resume only while fresh.
          at: connection._lastVoiceDataUpdate
        }
      : null
    const oldMessage = player.nowPlayingMessage || null
    player.destroy(RETIRE)
    return { player, state, oldVoice, oldMessage }
  }

  // The guild back on the node it failed on, as it was there: nothing is
  // sent, so a resumed node's copy simply carries on, and a new session
  // rebuilds it like any player still held there. The host gets it as a
  // migration back.
  _rollback(from, oldPlayer, { state, oldVoice, oldMessage }, record) {
    const player = this.aqua.createPlayer(from, {
      guildId: state.guildId,
      textChannel: state.textChannel,
      voiceChannel: state.voiceChannel,
      defaultVolume: state.volume || 100,
      resuming: true,
      preserveMessage: true,
      join: false
    })
    player.deaf = !!state.deaf
    player.mute = !!state.mute
    // Set here, not passed in: with join: false connect() never applies it.
    player.voiceOptions = state.voiceOptions
    const connection = player.connection
    if (oldVoice && connection) {
      connection.sessionId = oldVoice.sid || null
      connection.endpoint = oldVoice.ep || null
      connection.token = oldVoice.tok || null
      connection.region = oldVoice.reg || null
      connection.channelId = oldVoice.cid || null
      connection._lastEndpoint = oldVoice.ep || null
      connection._lastVoiceDataUpdate = oldVoice.at || 0
    }
    player._quietly(() => {
      this._applyHeldState(player, state)
      if (state.queue?.length) player.queue.add(...state.queue)
      player.current = state.current || null
      player.playing = !!state.current
      player.paused = !!state.paused
      player.position = state.position || 0
      player.timestamp = Date.now()
      player.connected = !!state.connected
      player.volume = state.volume ?? player.volume
      if (state.filters) player.filters?.applySnapshot?.(state.filters)
      player.fading = state.fading || player.fading
      player.crossfade = state.crossfade || player.crossfade
      player.ducking = !!state.ducking
      player.loudnessNormalizer = !!state.loudnessNormalizer
    })
    if (oldMessage) player.nowPlayingMessage = oldMessage
    record.player = player
    const event = AqualinkEvents.PlayerMigrated
    this._emit(event, oldPlayer, player, from, 'rollback')
    return player
  }

  // A guild's recovery, from the first round that finds it on a failed node
  // to its one outcome (see docs/guild-recovery.md).
  _open(guildId, from, player) {
    const open = this._recoveries.get(guildId)
    if (open?.from === from) {
      open.player = player
      return open
    }
    // It got onto this node after an earlier recovery that never ended.
    if (open) this._close(guildId, 'moved', { to: from })
    const record = { from, player, since: Date.now(), attempts: 0, rounds: 0 }
    this._recoveries.set(guildId, record)
    return record
  }

  _close(guildId, outcome, { to = null, error = null } = {}) {
    const record = this._recoveries.get(guildId)
    if (!record) return
    this._recoveries.delete(guildId)
    const name = (node) => node?.name || node?.host || null
    this._emit(AqualinkEvents.GuildRecovery, guildId, {
      outcome,
      from: name(record.from),
      to: name(to),
      attempts: record.attempts,
      rounds: record.rounds,
      ms: Date.now() - record.since,
      error: error ? error.message || String(error) : null
    })
  }

  // The failed node is usable again: its open guilds end. Still the same
  // player there: resumed; a new one there: rebuilt; elsewhere: moved by
  // something else; none: ended by the host, or a rebuild that failed.
  _settleNode(node, failed = null) {
    const id = node.name || node.host
    if (this._stateFor(id).failoverInProgress || this._rebuilding.has(node))
      return
    if (!node.isUsable || node.inLinkGrace) return
    for (const [guildId, record] of this._recoveries) {
      if (record.from !== node) continue
      const player = this.aqua.players.get(guildId)
      if (!player || player.destroyed) {
        this._close(guildId, failed?.has(guildId) ? 'failed' : 'cancelled')
      } else if (player.nodes !== node) {
        this._close(guildId, 'moved', { to: player.nodes })
      } else {
        const outcome = player === record.player ? 'resumed' : 'rebuilt'
        this._close(guildId, outcome, { to: node })
      }
    }
  }

  nodeResumed(node) {
    this._settleNode(node)
  }

  regionMatches(configuredRegion, extractedRegion) {
    if (!configuredRegion || !extractedRegion) return false
    const configured = String(configuredRegion).trim().toLowerCase()
    const extracted = String(extractedRegion).trim().toLowerCase()
    if (!configured || !extracted) return false
    return configured === extracted
  }

  findBestNodeForRegion(region) {
    if (!region) return null
    const candidates = []
    for (const node of this.aqua.nodeMap.values()) {
      if (!node?.isUsable) continue
      const regions = Array.isArray(node.regions) ? node.regions : []
      if (regions.some((r) => this.regionMatches(r, region))) {
        candidates.push(node)
      }
    }
    if (!candidates.length) return null
    return this.aqua.selectNode('region', { candidates, region })
  }

  async rebuildPlayerInPlace(guildId, options = {}) {
    const id = String(guildId)
    const player = this.aqua.players.get(id)
    if (!player || player.destroyed) throw new Error(`Player not found: ${id}`)

    const requested =
      typeof options.node === 'string'
        ? this.aqua.nodeMap.get(options.node)
        : options.node
    // A rebuild is a repair, and the usual fault is the node's session going
    // away underneath the player. Rebuilding onto an unusable node would
    // reproduce it, so fall back to the best one available.
    const target = requested?.isUsable
      ? requested
      : player.nodes?.isUsable
        ? player.nodes
        : this.aqua.leastUsedNodes[0]
    if (!target?.isUsable)
      throw new Error(`No usable node to rebuild guild ${id}`)

    return this.movePlayerToNode(id, target, options.reason || 'rebuild', {
      force: true,
      destroyRemote: options.destroyRemote !== false,
      freshVoice: !!options.freshVoice
    })
  }

  async movePlayerToNode(guildId, targetNode, reason = 'region', options = {}) {
    const id = String(guildId)
    return this.withGuildLifecycleLock(id, `move:${reason}`, async () => {
      const player = this.aqua.players.get(id)
      if (!player || player.destroyed)
        throw new Error(`Player not found: ${id}`)
      if (!targetNode?.isUsable)
        throw new Error('Target node is not connected')
      // Without `force` a same-node move is a no-op, because the only
      // strategy here is destroy-and-recreate and that would churn a healthy
      // player for nothing. `force` is what makes it a rebuild in place.
      if (
        !options.force &&
        (player.nodes === targetNode || player.nodes?.name === targetNode.name)
      )
        return player

      const state = this.capturePlayerState(player)
      if (!state) throw new Error(`Failed to capture state for ${id}`)
      const oldPlayer = player
      const oldNode = oldPlayer.nodes
      const oldMessage = oldPlayer.nowPlayingMessage || null
      const oldConn = oldPlayer.connection
      const oldVoice = oldConn
        ? {
            sessionId: oldConn.sessionId || null,
            endpoint: oldConn.endpoint || null,
            token: oldConn.token || null,
            region: oldConn.region || null,
            channelId: oldConn.channelId || null
          }
        : null

      // Best effort: the session being gone is the fault a rebuild repairs,
      // so a failure here must not abandon it.
      if (options.destroyRemote && oldNode?.isUsable) {
        await oldNode.rest?.destroyPlayer?.(id)?.catch?.((error) =>
          reportSuppressedError(this.aqua, 'player.rebuild.destroyRemote', error, {
            guildId: id
          })
        )
      } else if (oldNode !== targetNode && !oldNode?.isUsable) {
        oldNode?._leaveCopy?.(id)
      }

      oldPlayer.destroy(RETIRE)

      const newPlayer = this.aqua.createPlayer(targetNode, {
        guildId: state.guildId,
        textChannel: state.textChannel,
        voiceChannel: state.voiceChannel,
        defaultVolume: state.volume || 100,
        deaf: state.deaf || false,
        mute: state.mute || false,
        voiceOptions: state.voiceOptions,
        resuming: true,
        preserveMessage: true
      })

      // `freshVoice`: the old credentials are no good (the voice session
      // went with the node's player), so the new player's own join must
      // bring new ones, with the leave-and-rejoin fallback if it doesn't.
      if (options.freshVoice) {
        newPlayer._awaitVoiceServer?.()
      } else if (
        this._applyVoiceBootstrap(newPlayer, {
          sid: oldVoice?.sessionId,
          ep: oldVoice?.endpoint,
          tok: oldVoice?.token,
          reg: oldVoice?.region,
          cid: oldVoice?.channelId
        })
      ) {
        if (this.aqua.debugTrace) {
          this.aqua._trace('player.migrate.voiceBootstrap', {
            guildId: id,
            from: oldNode?.name || oldNode?.host,
            to: targetNode?.name || targetNode?.host,
            hasSessionId: !!newPlayer.connection.sessionId,
            hasEndpoint: !!newPlayer.connection.endpoint,
            hasToken: !!newPlayer.connection.token
          })
        }
      }

      await this.restorePlayerState(newPlayer, state)
      if (oldMessage) newPlayer.nowPlayingMessage = oldMessage

      if (this.aqua.debugTrace) {
        this.aqua._trace('player.migrated', {
          guildId: id,
          reason,
          from: oldNode?.name || oldNode?.host,
          to: targetNode?.name || targetNode?.host,
          region:
            newPlayer?.connection?.region ||
            oldPlayer?.connection?.region ||
            null
        })
      }
      this.aqua.emit(
        AqualinkEvents.PlayerMigrated,
        oldPlayer,
        newPlayer,
        targetNode,
        reason
      )
      return newPlayer
    })
  }

  capturePlayerState(player) {
    if (!player) return null
    let position = player.position || 0
    if (player.playing && !player.paused && player.timestamp) {
      const elapsed = Date.now() - player.timestamp
      position = Math.min(
        position + elapsed,
        player.current?.info?.length || position + elapsed
      )
    }
    return {
      guildId: player.guildId,
      textChannel: player.textChannel,
      voiceChannel: player.voiceChannel,
      volume: player.volume ?? 100,
      paused: !!player.paused,
      position,
      current: player.current || null,
      queue: player.queue?.toArray?.() || this.EMPTY_ARRAY,
      loop: player.loop,
      loopCount: player.loopCount ? { ...player.loopCount } : null,
      shuffle: player.shuffle,
      deaf: player.deaf ?? false,
      mute: !!player.mute,
      connected: !!player.connected,
      filters: player.filters?.toJSON?.() || null,
      previousTracks: player.previousTracks?.toArray?.() || this.EMPTY_ARRAY,
      previousIdentifiers: player.previousIdentifiers
        ? Array.from(player.previousIdentifiers)
        : this.EMPTY_ARRAY,
      isAutoplayEnabled: !!player.isAutoplayEnabled,
      autoplaySeed: player.autoplaySeed || null,
      dataStore: player._dataStore ? Array.from(player._dataStore) : null,
      fading: player.fading ? JSON.parse(JSON.stringify(player.fading)) : null,
      crossfade: player.crossfade ? { ...player.crossfade } : null,
      ducking: !!player.ducking,
      loudnessNormalizer: !!player.loudnessNormalizer,
      voiceOptions: player.voiceOptions || null
    }
  }

  createPlayerOnNode(targetNode, state) {
    return this.aqua.createPlayer(targetNode, {
      guildId: state.guildId,
      textChannel: state.textChannel,
      voiceChannel: state.voiceChannel,
      defaultVolume: state.volume || 100,
      deaf: state.deaf || false,
      mute: !!state.mute,
      voiceOptions: state.voiceOptions,
      resuming: true
    })
  }

  // The saved state is written quietly: a restore is not a change a host
  // has to hear about, player by player.
  async restorePlayerState(newPlayer, state) {
    // Run in order, not together: play() resolves its track before it sends,
    // so a pause started alongside it reached the node first and play then
    // unpaused the player.
    const ops = []
    if (typeof state.volume === 'number') {
      if (typeof newPlayer.setVolume === 'function')
        ops.push(() => newPlayer.setVolume(state.volume))
      else newPlayer.volume = state.volume
    }
    if (state.filters && newPlayer.filters?.applySnapshot) {
      ops.push(() =>
        newPlayer.filters.applySnapshot(state.filters).updateFilters()
      )
    }
    this._applyHeldState(newPlayer, state)
    // fading carries ducking's parameters and must land before the toggle
    if (state.fading && newPlayer.setFading) newPlayer.setFading(state.fading)
    if (state.crossfade && newPlayer.setCrossfade)
      newPlayer.setCrossfade(state.crossfade)
    if (state.ducking && newPlayer.setDucking) newPlayer.setDucking(true)
    if (state.loudnessNormalizer && newPlayer.setLoudnessNormalizer)
      newPlayer.setLoudnessNormalizer(true)
    if (state.queue?.length && newPlayer.queue?.add)
      newPlayer._quietly(() => newPlayer.queue.add(...state.queue))
    if (state.current && this.aqua.failoverOptions.preservePosition) {
      if (this.aqua.failoverOptions.resumePlayback) {
        // Paused and positioned with the track: see rebuildPlayer.
        ops.push(() =>
          newPlayer.play(state.current, {
            oneShot: state.current.oneShot,
            paused: !!state.paused,
            startTime: state.position || 0
          })
        )
      } else if (newPlayer.queue?.add) {
        newPlayer._quietly(() => newPlayer.queue.add(state.current))
      }
    }
    for (const op of ops) {
      try {
        await newPlayer._quietly(op)
      } catch (error) {
        reportSuppressedError(this.aqua, 'player.restoreState', error, {
          guildId: newPlayer.guildId
        })
      }
    }
    // Every migration and in-place rebuild ends here.
    newPlayer._armVoiceDeadline?.(RESTORE_VOICE_CHECK_MS, false, 'check')
  }

  // What a captured state restores without telling the node.
  _applyHeldState(player, state) {
    if (state.previousTracks?.length && player.previousTracks?.push) {
      for (const track of state.previousTracks)
        player.previousTracks.push(track)
    }
    if (state.previousIdentifiers?.length) {
      player.previousIdentifiers = new Set(state.previousIdentifiers)
    }
    player.isAutoplayEnabled = !!state.isAutoplayEnabled
    if (state.autoplaySeed) player.autoplaySeed = state.autoplaySeed
    if (state.dataStore?.length && player.set) {
      for (const [key, value] of state.dataStore) player.set(key, value)
    }
    player._restoreLoop(state.loop, state.loopCount)
    player.shuffle = state.shuffle
  }

  async loadPlayers(filePath = './AquaPlayers.jsonl') {
    if (this.aqua._loading) return
    this.aqua._loading = true
    const lockFile = `${filePath}.lock`
    let stream = null,
      rl = null,
      lockAcquired = false
    try {
      await fs.promises.access(filePath)
      await fs.promises.writeFile(lockFile, String(process.pid), { flag: 'wx' })
      lockAcquired = true
      await this.waitForFirstNode()

      stream = fs.createReadStream(filePath, { encoding: 'utf8' })
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

      const batch = []
      const failed = []
      let nodeSessions = null
      const flushBatch = async () => {
        if (!batch.length) return
        const entries = batch.splice(0, batch.length)
        const results = await Promise.allSettled(
          entries.map((p) => this.restorePlayer(p))
        )
        for (let i = 0; i < results.length; i++) {
          if (results[i].status !== 'fulfilled' || !results[i].value)
            failed.push(entries[i])
        }
      }
      for await (const line of rl) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed.type === 'node_sessions') {
            nodeSessions = parsed
            continue
          }
          batch.push(parsed)
        } catch {
          continue
        }
        if (batch.length >= this.PLAYER_BATCH_SIZE) await flushBatch()
      }
      await flushBatch()

      const lines = []
      if (nodeSessions) lines.push(JSON.stringify(nodeSessions))
      for (const entry of failed) lines.push(JSON.stringify(entry))
      await fs.promises.writeFile(
        filePath,
        lines.length ? `${lines.join('\n')}\n` : ''
      )
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error(`[Aqua/Autoresume]Error loading players:`, error)
        emitOperationalError(this.aqua, null, error)
      }
    } finally {
      this.aqua._loading = false
      if (rl) this._functions.safeCall(() => rl.close())
      if (stream) this._functions.safeCall(() => stream.destroy())
      if (lockAcquired)
        await fs.promises.unlink(lockFile).catch(this._functions.noop)
    }
  }

  // Restore carries the now-playing message by id: fetching it is one
  // Discord request per player, all inside the restore burst. delete()
  // keeps shouldDeleteMessage working on it.
  _nowPlayingRef(p) {
    const client = this.aqua.client
    return {
      id: p.nw,
      channelId: p.t,
      delete: async () => {
        const messages = client.channels?.cache?.get?.(p.t)?.messages
        if (messages?.delete) return messages.delete(p.nw)
        return client.messages?.delete?.(p.nw, p.t)
      }
    }
  }

  async restorePlayer(p, preferredNode = null) {
    const gId = String(p.g)
    return this.withGuildLifecycleLock(gId, 'restore', async () => {
      let asked = null
      try {
        const existing = this.aqua.players.get(gId)
        if (existing?.playing && !existing.destroyed) return true
        // From a node's snapshot: its session's players were all ended, so a
        // live one was placed since (a failover's, or the host's).
        if (preferredNode && existing && !existing.destroyed) return true
        if (existing?.destroyed) this.aqua.players.delete(gId)

        // A resumed session can still be playing this guild for the process
        // that saved it. That player is adopted, not replaced: replacing it
        // restarts the saved track at the saved position, a rewind by however
        // long the restart took. Only asked when nothing here holds the guild.
        const found =
          !existing || existing.destroyed
            ? await this._findResumedPlayer(gId, p, preferredNode)
            : null
        asked = found?.asked || null
        if (found && !found.failed) {
          await this._adoptResumedPlayer(gId, p, found)
          return true
        }
        this._releaseHolds(gId, asked, null)

        const targetNode =
          found?.node ||
          (preferredNode?.isUsable
            ? preferredNode
            : this.aqua.selectNode('restore', { guildId: gId }))
        if (!targetNode?.isUsable) {
          throw new Error(`No connected node available to restore guild ${gId}`)
        }

        const player =
          !existing || existing.destroyed
            ? this.aqua.createPlayer(targetNode, {
                guildId: gId,
                textChannel: p.t,
                voiceChannel: p.v,
                defaultVolume: p.vol || 65,
                deaf: p.d ?? true,
                mute: !!p.m,
                voiceOptions: p.vo,
                resuming: !!p.resuming
              })
            : existing
        player._resuming = !!p.resuming
        this._applyVoiceBootstrap(player, p.vs)
        const { all: validTracks } = await this._restoreTracks(p, targetNode)
        // The saved state is written quietly; see restorePlayerState.
        if (validTracks.length && player.queue?.add) {
          player._quietly(() => player.queue.add(...validTracks))
        }
        this._applySavedModes(player, p)
        if (p.u && validTracks[0]) {
          if (p.vol != null) {
            if (typeof player.setVolume === 'function')
              player._quietly(() => player.setVolume(p.vol))
            else player.volume = p.vol
          }

          await player._quietly(() =>
            player.play(undefined, {
              startTime: p.p,
              paused: p.pa,
              userData: p.ud
            })
          )
        }
        await this._restoreNowPlaying(player, p, gId)
        this._finishRestore(player, {
          adopted: false,
          outcome: 'fresh',
          node: targetNode
        })
        return true
      } catch (error) {
        console.error(
          `[Aqua/Autoresume]Failed to restore player for guild: ${p.g}`,
          error
        )
        return false
      } finally {
        this._releaseHolds(gId, asked, null)
      }
    })
  }

  // Which resumed node still has this guild's player, and what it is doing.
  // null: none can have it, restore fresh. { failed }: the named node could
  // not say, restore fresh on it. Otherwise adopt; remote null means the node
  // has no player left, which counts as the saved track having ended.
  async _findResumedPlayer(gId, p, preferredNode) {
    const resumed = (node) => !!node?.isUsable && node.resumed === true
    const isNamed = !!(preferredNode || p.n)
    // The node the snapshot was taken on is the only one that can hold the
    // guild. A snapshot from before that was recorded names none, and then
    // every resumed node is asked.
    const named = preferredNode || this.aqua.nodeMap.get(String(p.n))
    const asked = isNamed
      ? resumed(named)
        ? [named]
        : []
      : Array.from(this.aqua.nodeMap.values()).filter(resumed)
    if (!asked.length) return null

    // Held from before the GET until the answer has been applied, so an end
    // the node reports in between is not dropped for want of a player.
    for (const node of asked) node._adoptHolds?.set(gId, [])
    const answers = await Promise.all(
      asked.map((node) =>
        node.rest.getPlayer(gId).then(
          (remote) => ({ node, remote: remote || null, error: null }),
          (error) => ({
            node,
            remote: null,
            error: httpStatus(error) === 404 ? null : error
          })
        )
      )
    )
    const holder = answers.find((answer) => answer.remote)
    if (holder) return { node: holder.node, remote: holder.remote, asked }
    if (isNamed) {
      const [answer] = answers
      if (answer.error) {
        reportSuppressedError(
          this.aqua,
          'player.restore.getPlayer',
          answer.error,
          { guildId: gId, node: answer.node.name }
        )
        return { node: answer.node, remote: null, failed: true, asked }
      }
      return { node: answer.node, remote: null, asked }
    }
    this._releaseHolds(gId, asked, null)
    return null
  }

  // What the adopted player should be, from what the node reports against
  // what was saved. Pure: the caller applies it. `ended` is the saved track
  // when it finished during the gap; `displaced` is a track the node plays
  // that the snapshot knows nothing about, which has to be stopped.
  _reconcileResumed(remote, current, queue, loop, savedPosition, count = null) {
    const nodeTrack = remote?.track || null
    const rest = queue.slice()
    // A count's last play has ended: as Player#_takeLoopPlay, the loop is
    // its `then` mode for the ended track.
    const lastPlay = loop === LOOP_MODES.TRACK && count?.remaining === 0
    const after =
      lastPlay && count.then === 'queue' ? LOOP_MODES.QUEUE : loop
    if (nodeTrack) {
      const next = rest.findIndex((track) => Track.same(track, nodeTrack))
      // The same song twice in a row: a position behind the saved one means
      // the node has already moved on to the second copy.
      const movedOn =
        next === 0 && (remote.state?.position ?? 0) < (savedPosition || 0)
      if (Track.same(current, nodeTrack) && !movedOn) {
        return { outcome: 'continued', current, queue: rest, ended: null }
      }
      // Gapless or crossfade promoted the preloaded track during the gap.
      // Usually the first queued one; a later one if the queue was
      // reordered after the preload was sent.
      if (next >= 0) {
        const [promoted] = rest.splice(next, 1)
        if (current && after === LOOP_MODES.QUEUE) rest.push(current)
        return {
          outcome: 'promoted',
          current: promoted,
          queue: rest,
          ended: current
        }
      }
    }

    // Nothing of ours is playing: the saved track ended during the gap.
    // Advance the way trackEnd would have.
    const displaced = nodeTrack
    if (!current && !displaced)
      return { outcome: 'idle', current: null, queue: rest, ended: null }
    if (current && loop === LOOP_MODES.TRACK && !lastPlay) {
      return {
        outcome: 'replayed',
        current,
        queue: rest,
        ended: current,
        displaced,
        play: 'current'
      }
    }
    if (current && after === LOOP_MODES.QUEUE) rest.push(current)
    return {
      outcome: rest.length ? 'advanced' : 'ended',
      current: null,
      queue: rest,
      ended: current,
      displaced,
      play: rest.length ? 'next' : null
    }
  }

  async _adoptResumedPlayer(gId, p, { node, remote, asked }) {
    const { current, queue } = await this._restoreTracks(p, node)

    // No voice bootstrap from the snapshot: the node already has those
    // credentials, and the gateway session they belong to has gone. The op 4
    // createPlayer sends brings the ones that count, and the voice PATCH they
    // trigger is the only thing an adopted player sends by itself.
    const player = this.aqua.createPlayer(node, {
      guildId: gId,
      textChannel: p.t,
      voiceChannel: p.v,
      defaultVolume: p.vol || 65,
      deaf: p.d ?? true,
      mute: !!p.m,
      voiceOptions: p.vo,
      resuming: true
    })
    const volume = remote ? remote.volume : p.vol
    if (Number.isFinite(volume)) player.volume = volume
    this._applySavedModes(player, p)
    const plan = this._reconcileResumed(
      remote,
      current,
      queue,
      player.loop,
      p.p,
      player.loopCount
    )
    // The saved state is written quietly; see restorePlayerState.
    if (plan.queue.length)
      player._quietly(() => player.queue.add(...plan.queue))
    if (plan.ended) player.previousTracks.push(plan.ended)
    // The saved track's natural end in the gap uses up a play of a count,
    // as trackEnd would have; a promotion past it was the count's last play.
    if (
      plan.ended &&
      player.loop === LOOP_MODES.TRACK &&
      (plan.outcome !== 'promoted' || player.loopCount?.remaining === 0)
    )
      player._quietly(() => player._takeLoopPlay())
    if (plan.outcome === 'continued' || plan.outcome === 'promoted') {
      player.current = plan.current
      player.playing = true
      player.paused = !!remote.paused
      player.position = remote.state?.position || 0
      player.timestamp = remote.state?.time || Date.now()
    }
    // A stream still running on the node gets its TrackStart re-sent when
    // the voice reconnects; see Player#_beginAdoptGuard.
    const streaming =
      (plan.outcome === 'continued' || plan.outcome === 'promoted') &&
      !remote.paused
    player._beginAdoptGuard(
      plan.displaced || null,
      streaming ? plan.current : null
    )
    this._releaseHolds(gId, asked, player)

    if (plan.displaced) {
      player
        .batchUpdatePlayer({ track: { encoded: null } }, true)
        .catch((error) =>
          reportSuppressedError(this.aqua, 'player.restore.stop', error, {
            guildId: gId
          })
        )
    }
    // The saved pause carries over, as it does for a fresh restore.
    const paused = !!p.pa
    if (plan.play === 'current')
      await player._quietly(() => player.play(plan.current, { paused }))
    else if (plan.play === 'next')
      await player._quietly(() => player.play(undefined, { paused }))

    if (this.aqua.debugTrace) {
      this.aqua._trace('player.restore.adopt', {
        guildId: gId,
        node: node.name,
        outcome: plan.outcome,
        nodeTrack: remote?.track?.info?.identifier || null,
        displaced: !!plan.displaced
      })
    }
    await this._restoreNowPlaying(player, p, gId)
    this._finishRestore(player, {
      adopted: true,
      outcome: plan.outcome,
      node,
      endedTrack: plan.ended
    })
    return player
  }

  // The events a hold collected are either reflected in the node's answer
  // or the end of the track the player now holds; only the latter is news.
  // Replays of the gap itself arrive right after ready, long before a
  // restore asks, and are dropped as they always were.
  _releaseHolds(gId, nodes, player) {
    if (!nodes) return
    for (const node of nodes) {
      const held = node._adoptHolds?.get(gId)
      if (!held) continue
      node._adoptHolds.delete(gId)
      if (!player || player.nodes !== node) continue
      for (const payload of held) {
        if (
          HELD_ENDINGS.has(payload?.type) &&
          Track.same(player.current, payload.track)
        )
          player.emit('event', payload)
      }
    }
  }

  // Entries are either a uri (resolved over REST) or a full track record
  // (hydrated locally). Only the former spends the budget. `all` is every
  // track in saved order; `current` is the one `u` produced, if it did.
  async _restoreTracks(p, node) {
    const requester = this._functions.parseRequester(p.r)
    let resolveBudget = this.aqua.maxTracksRestore
    let hasCurrent = false
    const pending = []
    const entries = [p.u, ...(p.q || [])]
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) continue
      if (typeof entry === 'object') {
        const owner =
          this._functions.parseRequester(entry.requester) || requester
        if (i === 0) hasCurrent = true
        pending.push(new Track(entry, owner, node))
        continue
      }
      if (resolveBudget <= 0) continue
      resolveBudget--
      if (i === 0) hasCurrent = true
      pending.push(
        this._resolveTrackWithLimit(() =>
          this.aqua
            .resolve({ query: entry, requester, raw: true })
            .catch(() => null)
        )
      )
    }
    const resolved = await Promise.all(pending)
    const groups = resolved.map((result) =>
      result instanceof Track ? [result] : result?.tracks || []
    )
    const all = groups.flat()
    const current = hasCurrent ? groups[0][0] || null : null
    return { all, current, queue: current ? all.slice(1) : all }
  }

  _applySavedModes(player, p) {
    if (typeof p.loop === 'number') player._restoreLoop(p.loop, p.lc)
    if (p.sh !== undefined) player.shuffle = p.sh
  }

  async _restoreNowPlaying(player, p, gId) {
    if (!p.nw || !p.t) return
    const channel = this.aqua.client.channels?.cache?.get?.(p.t)
    const fetched = this.aqua.fetchNowPlayingOnRestore
    if (!fetched) {
      player.nowPlayingMessage = this._nowPlayingRef(p)
    } else if (channel?.messages?.fetch) {
      player.nowPlayingMessage = await channel.messages
        .fetch(p.nw)
        .catch(() => null)
    } else if (this.aqua.client.messages?.fetch) {
      player.nowPlayingMessage = await this.aqua.client.messages
        .fetch(p.nw, p.t)
        .catch(() => null)
    }
    if (this.aqua.debugTrace) {
      this.aqua._trace('player.nowPlaying.restore', {
        guildId: gId,
        messageId: p.nw,
        restored: !!player.nowPlayingMessage,
        fetched
      })
    }
  }

  // How a host tells an adopted player from a fresh one. There is no
  // synthetic trackStart, trackEnd or queueEnd: a host that restores its
  // own state after this resolves would handle them too early, so it reads
  // the outcome instead, e.g. running its queue-end path for 'ended'.
  _finishRestore(player, { adopted, outcome, node, endedTrack = null }) {
    const info = {
      adopted,
      outcome,
      node: node?.name || node?.host || null,
      endedTrack
    }
    player.restored = info
    this.aqua.emit(AqualinkEvents.PlayerRestored, player, info)
    player._armVoiceDeadline?.(RESTORE_VOICE_CHECK_MS, false, 'check')
    return info
  }

  async waitForFirstNode(timeout = this.NODE_TIMEOUT) {
    if (this.aqua.leastUsedNodes.length) return
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.aqua.off(AqualinkEvents.NodeConnect, onReady)
        this.aqua.off(AqualinkEvents.NodeCreate, onReady)
      }
      const onReady = () => {
        if (this.aqua.leastUsedNodes.length) {
          cleanup()
          resolve()
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('Timeout waiting for first node'))
      }, timeout)
      timer.unref?.()
      this.aqua.on(AqualinkEvents.NodeConnect, onReady)
      this.aqua.on(AqualinkEvents.NodeCreate, onReady)
      onReady()
    })
  }

  performCleanup() {
    const now = Date.now()
    for (const [guildId, state] of this.aqua._brokenPlayers) {
      if (now - state.brokenAt > this.BROKEN_PLAYER_TTL) {
        this.aqua._brokenPlayers.delete(guildId)
      }
    }

    const activeBrokenNodes = new Set()
    for (const state of this.aqua._brokenPlayers.values()) {
      if (state?.originalNodeId) activeBrokenNodes.add(state.originalNodeId)
    }
    for (const nodeId of this._brokenSnapshotNodes) {
      if (!activeBrokenNodes.has(nodeId)) {
        this._deleteBrokenPlayerSnapshot(nodeId).catch(this._functions.noop)
      }
    }

    const ids = Object.keys(this.aqua._failoverState)
    if (ids.length > this.MAX_FAILOVER_QUEUE) {
      this.aqua._failoverState = Object.create(null)
    } else {
      for (const id of ids) {
        const state = this.aqua._failoverState[id]
        if (!this.aqua.nodeMap.has(id)) {
          this._deleteState(id)
          continue
        }
        if (
          state.lastAttempt &&
          now - state.lastAttempt > this.FAILOVER_CLEANUP_TTL
        ) {
          state.lastAttempt = 0
          state.attempts = 0
        }
      }
    }

    if (this.aqua._rebuildLocks.size > this.MAX_REBUILD_LOCKS) {
      this.aqua._rebuildLocks.clear()
    }
  }

  async loadNodeSessions(filePath = './AquaPlayers.jsonl') {
    let stream = null,
      rl = null
    try {
      await fs.promises.access(filePath)
      stream = fs.createReadStream(filePath, { encoding: 'utf8' })
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

      for await (const line of rl) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed.type === 'node_sessions') {
            for (const [name, sessionId] of Object.entries(parsed.data)) {
              const nodeOptions = this.aqua.nodes.find(
                (n) => (n.name || n.host) === name
              )
              if (nodeOptions) nodeOptions.sessionId = sessionId
            }
            break
          }
        } catch {}
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        reportSuppressedError(this.aqua, 'aqua.loadNodeSessions', error)
      }
    } finally {
      if (rl) this._functions.safeCall(() => rl.close())
      if (stream) this._functions.safeCall(() => stream.destroy())
    }
  }

  async dispose() {
    const deletions = []
    for (const pending of this._brokenSnapshotWrites.values()) {
      deletions.push(pending.catch(this._functions.noop))
    }
    for (const nodeId of this._brokenSnapshotNodes) {
      deletions.push(this._deleteBrokenPlayerSnapshot(nodeId))
    }
    this._brokenSnapshotNodes.clear()
    this._brokenSnapshotWrites.clear()
    for (const timer of this._deferredRetries.values()) clearTimeout(timer)
    this._deferredRetries.clear()
    this._recoveries.clear()
    this._reserved.clear()
    this._trackResolveQueue.length = 0
    await Promise.allSettled(deletions)
  }

  _resolveTrackWithLimit(task) {
    return new Promise((resolve, reject) => {
      const run = () => {
        this._trackResolveActive++
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this._trackResolveActive--
            const next = this._trackResolveQueue.shift()
            if (next) next()
          })
      }
      if (this._trackResolveActive < this.aqua.trackResolveConcurrency) run()
      else this._trackResolveQueue.push(run)
    })
  }

  _applyVoiceBootstrap(player, voiceState) {
    if (!voiceState || !player?.connection) return false
    const connection = player.connection
    connection.sessionId = voiceState.sid || connection.sessionId
    connection.endpoint = voiceState.ep || connection.endpoint
    connection.token = voiceState.tok || connection.token
    connection.region = voiceState.reg || connection.region
    connection.channelId = voiceState.cid || connection.channelId
    connection._lastEndpoint = voiceState.ep || connection._lastEndpoint
    if (!connection.sessionId || !connection.endpoint || !connection.token)
      return false
    connection._bumpGeneration('bootstrap')
    connection._lastVoiceDataUpdate = Date.now()
    connection.resendVoiceUpdate(true)
    // Now rather than after the flush delay, so it leads this guild's
    // requests: a play or volume change ahead of it would reach the node
    // before the player has a voice connection.
    connection.flushVoiceUpdate()
    return true
  }

  _serializeBrokenPlayer(player, nodeId, brokenAt) {
    const state = this.capturePlayerState(player)
    if (!state) return null
    // A one-shot is not saved, as in _serializePlayer.
    const current = state.current?.oneShot ? null : state.current
    const requester = player.requester || current?.requester
    const connection = player.connection
    const full = this.aqua.persistTracks === 'full'
    return {
      type: 'broken_player',
      n: nodeId,
      brokenAt,
      g: state.guildId,
      t: state.textChannel,
      v: state.voiceChannel,
      u: full ? (current?.toJSON() ?? null) : current?.uri || null,
      ud: current?.userData || null,
      p: current ? state.position || 0 : 0,
      q: (state.queue || [])
        .slice(0, this.aqua.maxQueueSave)
        .map((track) => (full ? track?.toJSON() : track?.uri))
        .filter(Boolean),
      r: requester ? `${requester.id}:${requester.username}` : null,
      vol: state.volume,
      pa: state.paused,
      pl: state.playing,
      nw: player.nowPlayingMessage?.id || null,
      d: state.deaf,
      m: !!player.mute,
      loop: state.loop,
      lc: state.loopCount,
      sh: state.shuffle,
      vo: state.voiceOptions || undefined,
      vs: connection
        ? {
            sid: connection.sessionId || null,
            ep: connection.endpoint || null,
            tok: connection.token || null,
            reg: connection.region || null,
            cid: connection.channelId || null
          }
        : null,
      resuming: true
    }
  }

  _getBrokenPlayerSnapshotPath(nodeId) {
    const base = this.aqua.brokenPlayerStorePath
    const ext = path.extname(base) || '.jsonl'
    const dir = path.dirname(base)
    const name = path.basename(base, ext)
    const safeId = String(nodeId || 'unknown').replace(/[^a-z0-9._-]+/gi, '_')
    return path.join(dir, `${name}.${safeId}${ext}`)
  }

  async _writeBrokenPlayerSnapshot(nodeId, records) {
    const filePath = this._getBrokenPlayerSnapshotPath(nodeId)
    if (!records.length) {
      await this._deleteBrokenPlayerSnapshot(nodeId)
      return
    }
    const tempFile = `${filePath}.tmp`
    this._brokenSnapshotNodes.add(nodeId)
    const writeTask = (async () => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
      await fs.promises.writeFile(
        tempFile,
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
        'utf8'
      )
      await fs.promises.rename(tempFile, filePath)
    })()
    this._brokenSnapshotWrites.set(nodeId, writeTask)
    try {
      await writeTask
    } finally {
      if (this._brokenSnapshotWrites.get(nodeId) === writeTask) {
        this._brokenSnapshotWrites.delete(nodeId)
      }
    }
  }

  async _readBrokenPlayerSnapshot(nodeId, guildIds) {
    const filePath = this._getBrokenPlayerSnapshotPath(nodeId)
    let stream = null
    let rl = null
    const entries = []
    try {
      stream = fs.createReadStream(filePath, { encoding: 'utf8' })
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
      for await (const line of rl) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (
            parsed?.type === 'broken_player' &&
            parsed.n === nodeId &&
            guildIds.has(String(parsed.g))
          ) {
            entries.push(parsed)
          }
        } catch {}
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        reportSuppressedError(this.aqua, 'aqua.brokenPlayers.read', error, {
          node: nodeId
        })
      }
    } finally {
      if (rl) this._functions.safeCall(() => rl.close())
      if (stream) this._functions.safeCall(() => stream.destroy())
    }
    return entries
  }

  async _deleteBrokenPlayerSnapshot(nodeId) {
    const filePath = this._getBrokenPlayerSnapshotPath(nodeId)
    this._brokenSnapshotNodes.delete(nodeId)
    await fs.promises.unlink(filePath).catch(this._functions.noop)
    await fs.promises.unlink(`${filePath}.tmp`).catch(this._functions.noop)
  }
}

module.exports = AquaRecovery

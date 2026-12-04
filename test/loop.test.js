// Track loop with a play count (setLoop('track', { times })) and the
// replay decision at a track's end. Real Player/Queue on a scripted node.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Player, mk, setup, start } = require('./scripted-node.js')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const AquaRecovery = require(`${repo}/build/structures/AquaRecovery.js`)

const loopEvents = (t) => {
  const seen = []
  t.aqua.on('playerChange', (_p, change) => {
    if (change.kind === 'loop') seen.push(change)
  })
  return seen
}

// The node finishes the playing track while a request of the host's is
// still on its way: the end is queued before the host acts.
function finishPending(t) {
  const enc = t.node.playing
  t.node.playing = null
  t.node.events.push({
    type: 'TrackEndEvent',
    track: { encoded: enc, info: { identifier: enc.slice(4) } },
    reason: 'finished'
  })
}

describe('the replay decision at a natural end', () => {
  for (const queued of [['B'], []]) {
    const label = queued.length ? 'with a successor' : 'last in the queue'
    it(`loop turned off in trackEnd: no replay, ${label}`, async () => {
      const t = setup()
      await start(t, 'A', ...queued)
      t.p.setLoop('track')
      t.aqua.once('trackEnd', (p) => p.setLoop('none'))
      await t.finish()
      assert.deepEqual(t.starts, ['A', ...queued])
      assert.equal(t.queueEnds(), queued.length ? 0 : 1)
    })

    it(`skip racing a natural end: no replay, ${label}`, async () => {
      const t = setup()
      await start(t, 'A', ...queued)
      t.p.setLoop('track')
      finishPending(t)
      t.p.skip()
      await t.flush()
      assert.deepEqual(t.starts, ['A', ...queued])
      assert.equal(t.queueEnds(), queued.length ? 0 : 1)
      assert.equal(t.p.loop, Player.LOOP_MODES.TRACK)
    })

    it(`skip racing a natural end, counted: no replay, ${label}`, async () => {
      const t = setup()
      await start(t, 'A', ...queued)
      t.p.setLoop('track', { times: 5 })
      finishPending(t)
      t.p.skip()
      await t.flush()
      assert.deepEqual(t.starts, ['A', ...queued])
      assert.equal(t.p.loopCount, null)
      assert.equal(t.p.loop, Player.LOOP_MODES.NONE)
    })
  }

  it('skip racing a natural end, after an older replaced end: no replay', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track')
    // play(C) took A off the node; A's replaced end is still on its way.
    const A = t.node.playing
    await t.p.play(mk('C'))
    t.node.events.length = 0
    t.node.events.push({
      type: 'TrackEndEvent',
      track: { encoded: A, info: { identifier: 'A' } },
      reason: 'replaced'
    })
    finishPending(t)
    t.p.skip()
    await t.flush()
    assert.deepEqual(t.starts, ['A', 'B'])
  })

  it('endless track loop still replays on a natural end, not on a skip', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track')
    await t.finish()
    await t.finish()
    t.p.skip()
    await t.flush()
    assert.deepEqual(t.starts, ['A', 'A', 'A', 'B'])
  })
})

describe('a counted track loop', () => {
  it('plays the track N times in all, then the queue goes on', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    const seen = loopEvents(t)
    t.p.setLoop('track', { times: 3 })
    assert.deepEqual(t.p.loopCount, { times: 3, remaining: 2, then: 'none' })
    await t.finish()
    assert.deepEqual(t.p.loopCount, { times: 3, remaining: 1, then: 'none' })
    await t.finish()
    assert.deepEqual(t.p.loopCount, { times: 3, remaining: 0, then: 'none' })
    assert.equal(t.p.loop, Player.LOOP_MODES.TRACK)
    await t.finish()
    assert.deepEqual(t.starts, ['A', 'A', 'A', 'B'])
    assert.equal(t.p.loop, Player.LOOP_MODES.NONE)
    assert.equal(t.p.loopCount, null)
    assert.equal(t.hist(), 'A,A,A')
    assert.deepEqual(seen, [
      { kind: 'loop', value: 'track', count: { times: 3, remaining: 2, then: 'none' } },
      { kind: 'loop', value: 'track', count: { times: 3, remaining: 1, then: 'none' } },
      { kind: 'loop', value: 'track', count: { times: 3, remaining: 0, then: 'none' } },
      { kind: 'loop', value: 'none', count: null }
    ])
  })

  it('last song: N plays, then the queue ends', async () => {
    const t = setup()
    await start(t, 'A')
    t.p.setLoop('track', { times: 2 })
    await t.finish()
    await t.finish()
    assert.deepEqual(t.starts, ['A', 'A'])
    assert.equal(t.queueEnds(), 1)
    assert.equal(t.p.playing, false)
  })

  it('trackEnd of the last play already sees the loop off', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track', { times: 2 })
    const atEnd = []
    t.aqua.on('trackEnd', (p) => atEnd.push(p.loop))
    await t.finish()
    await t.finish()
    assert.deepEqual(atEnd, [1, 0])
  })

  for (const reason of ['gapless', 'crossfading']) {
    it(`${reason}: replays through the preload, then adopts the head`, async () => {
      // The host preloads the head, and the looping track over it while
      // plays remain.
      const t = setup({ preload: 'head' })
      t.aqua.on('trackStart', (p) => {
        if (p.loopCount?.remaining > 0) p.updatePlayer({ nextTrack: { encoded: p.current.track } })
      })
      await start(t, 'A', 'B')
      t.p.setLoop('track', { times: 2 })
      await t.p.updatePlayer({ nextTrack: { encoded: 'enc-A' } })
      await t.promote(reason)
      assert.deepEqual(t.p.loopCount, { times: 2, remaining: 0, then: 'none' })
      await t.promote(reason)
      assert.deepEqual(t.starts, ['A', 'A', 'B'])
      assert.deepEqual(t.node.sends, ['A'])
      assert.equal(t.p.current.identifier, 'B')
      assert.equal(t.p.loop, Player.LOOP_MODES.NONE)
    })
  }

  it('a host that keeps preloading the looping track: the head replaces it', async () => {
    const t = setup({ preload: 'loop' })
    await start(t, 'A', 'B')
    t.p.setLoop('track', { times: 2 })
    await t.p.updatePlayer({ nextTrack: { encoded: 'enc-A' } })
    await t.promote('gapless')
    await t.promote('gapless')
    assert.deepEqual(t.node.sends, ['A', 'B'])
    assert.equal(t.p.current.identifier, 'B')
    assert.equal(t.node.playing, 'enc-B')
    assert.equal(t.aqua.promotionFallbacks, 1)
  })

  it('times must be a whole number from 2 to 100, with track loop only', () => {
    const t = setup()
    for (const times of [1, 101, 2.5, '3', 0, -4])
      assert.throws(() => t.p.setLoop('track', { times }), RangeError)
    assert.throws(() => t.p.setLoop('queue', { times: 3 }), TypeError)
    assert.equal(t.p.loopCount, null)
    t.p.setLoop('track', { times: 100 })
    assert.deepEqual(t.p.loopCount, { times: 100, remaining: 99, then: 'none' })
  })

  it('a count starts over from the current play; the same one twice is one change', async () => {
    const t = setup()
    await start(t, 'A')
    const seen = loopEvents(t)
    t.p.setLoop('track', { times: 3 })
    t.p.setLoop('track', { times: 3 })
    await t.finish()
    assert.deepEqual(t.p.loopCount, { times: 3, remaining: 1, then: 'none' })
    t.p.setLoop('track', { times: 3 })
    assert.deepEqual(t.p.loopCount, { times: 3, remaining: 2, then: 'none' })
    assert.equal(seen.length, 3)
  })
})

describe('what never counts a play, and what ends the count', () => {
  it('seek and an audio stream switch leave the count alone', async () => {
    const t = setup()
    await start(t, 'A')
    t.p.setLoop('track', { times: 3 })
    t.p.seek(1000)
    await t.p.setAudioTrack('de')
    await t.flush()
    assert.deepEqual(t.p.loopCount, { times: 3, remaining: 2, then: 'none' })
    assert.deepEqual(t.starts, ['A', 'A'])
  })

  const { NONE, TRACK, QUEUE } = Player.LOOP_MODES
  // what each does, and the loop mode it leaves
  const clears = {
    skip: [(p) => p.skip(), NONE],
    stop: [(p) => p.stop(), NONE],
    "setLoop('none')": [(p) => p.setLoop('none'), NONE],
    "setLoop('queue')": [(p) => p.setLoop('queue'), QUEUE],
    "setLoop('track'), endless": [(p) => p.setLoop('track'), TRACK],
    clearData: [(p) => p.clearData(), NONE]
  }
  for (const [name, [act, mode]] of Object.entries(clears)) {
    it(`${name} ends the count`, async () => {
      const t = setup()
      await start(t, 'A', 'B')
      t.p.setLoop('track', { times: 4 })
      await t.finish()
      act(t.p)
      assert.equal(t.p.loopCount, null)
      assert.equal(t.p.loop, mode)
      await t.flush()
      if (t.p.current?.identifier === 'A') await t.finish()
      const plays = t.starts.filter((id) => id === 'A').length
      assert.equal(plays, mode === TRACK ? 3 : 2)
    })
  }

  it('skip and stop end the count; endless loop stays on', async () => {
    const t = setup()
    await start(t, 'A', 'B', 'C')
    t.p.setLoop('track', { times: 4 })
    t.p.skip()
    await t.flush()
    assert.equal(t.p.loop, Player.LOOP_MODES.NONE)
    t.p.setLoop('track')
    t.p.stop()
    assert.equal(t.p.loop, Player.LOOP_MODES.TRACK)
  })
})

describe('the count is saved and restored', () => {
  const recovery = () => {
    const aqua = { failoverOptions: { preservePosition: false } }
    return Object.assign(Object.create(AquaRecovery.prototype), {
      aqua,
      EMPTY_ARRAY: []
    })
  }

  it('failover and rebuild: capture and restore carry it, quietly', async () => {
    const t = setup()
    await start(t, 'A')
    t.p.setLoop('track', { times: 5 })
    await t.finish()
    const r = recovery()
    const state = r.capturePlayerState(t.p)
    assert.deepEqual(state.loopCount, { times: 5, remaining: 3, then: 'none' })
    const u = setup()
    const seen = loopEvents(u)
    await r.restorePlayerState(u.p, state)
    assert.equal(u.p.loop, Player.LOOP_MODES.TRACK)
    assert.deepEqual(u.p.loopCount, { times: 5, remaining: 3, then: 'none' })
    assert.notEqual(u.p.loopCount, t.p.loopCount)
    assert.deepEqual(seen, [])
  })

  it('a restart: the snapshot carries it', async () => {
    const t = setup()
    await start(t, 'A')
    t.p.setLoop('track', { times: 5 })
    const Aqua = require(`${repo}/build/structures/Aqua.js`)
    const snap = Aqua.prototype._serializePlayer.call({ persistTracks: 'uri' }, t.p)
    const p = JSON.parse(JSON.stringify(snap))
    const u = setup()
    recovery()._applySavedModes(u.p, p)
    assert.equal(u.p.loop, Player.LOOP_MODES.TRACK)
    assert.deepEqual(u.p.loopCount, { times: 5, remaining: 4, then: 'none' })
  })

  it('a bad saved count is dropped, the mode kept', () => {
    const u = setup()
    recovery()._applySavedModes(u.p, { loop: 1, lc: { times: 900, remaining: 'x' } })
    assert.equal(u.p.loop, Player.LOOP_MODES.TRACK)
    assert.equal(u.p.loopCount, null)
  })

  // A restart whose node session resumed, with the saved track ended
  // during the gap: the adopt plays it again or moves on.
  async function adopt(lc) {
    const u = setup()
    const r = recovery()
    Object.assign(r, {
      _restoreTracks: async () => ({ current: mk('A'), queue: [mk('B')] }),
      _releaseHolds: () => {},
      _restoreNowPlaying: async () => {},
      _finishRestore: () => {}
    })
    r.aqua.createPlayer = () => u.p
    const seen = loopEvents(u)
    const p = { g: '1', loop: 1, lc, p: 5000 }
    await r._adoptResumedPlayer('1', p, { node: {}, remote: null, asked: null })
    await u.flush()
    return { u, seen }
  }

  it('a restart adopts a count mid-way: replays and counts the play, quietly', async () => {
    const { u, seen } = await adopt({ times: 3, remaining: 1 })
    assert.deepEqual(u.starts, ['A'])
    assert.deepEqual(u.p.loopCount, { times: 3, remaining: 0, then: 'none' })
    assert.deepEqual(seen, [])
  })

  it('a restart adopts a count on its last play: the queue goes on', async () => {
    const { u } = await adopt({ times: 3, remaining: 0 })
    assert.deepEqual(u.starts, ['B'])
    assert.equal(u.p.loop, Player.LOOP_MODES.NONE)
    assert.equal(u.p.loopCount, null)
  })

  it('the saved track ended during a restart: a play is counted, or the queue goes on', () => {
    const r = recovery()
    const A = mk('A')
    const B = mk('B')
    const mid = r._reconcileResumed(null, A, [B], Player.LOOP_MODES.TRACK, 0, {
      times: 3,
      remaining: 1
    })
    assert.equal(mid.outcome, 'replayed')
    const last = r._reconcileResumed(null, A, [B], Player.LOOP_MODES.TRACK, 0, {
      times: 3,
      remaining: 0
    })
    assert.equal(last.outcome, 'advanced')
    assert.equal(last.play, 'next')
  })
})

describe("a count that goes on to queue loop (then: 'queue')", () => {
  const { NONE, TRACK, QUEUE } = Player.LOOP_MODES
  const counted = { times: 2, then: 'queue' }

  it('last play: queue loop, the track once at the end of the queue', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    const seen = loopEvents(t)
    t.p.setLoop('track', counted)
    assert.deepEqual(t.p.loopCount, { times: 2, remaining: 1, then: 'queue' })
    await t.finish()
    await t.finish()
    assert.deepEqual(t.starts, ['A', 'A', 'B'])
    assert.equal(t.p.loop, QUEUE)
    assert.equal(t.p.loopCount, null)
    assert.equal(t.queue(), 'A')
    assert.deepEqual(seen.at(-1), { kind: 'loop', value: 'queue', count: null })
    // and the queue goes round
    await t.finish()
    await t.finish()
    assert.deepEqual(t.starts, ['A', 'A', 'B', 'A', 'B'])
    assert.equal(t.queue(), 'A')
  })

  it('last song: it goes round on its own, no queueEnd', async () => {
    const t = setup()
    await start(t, 'A')
    t.p.setLoop('track', counted)
    await t.finish()
    await t.finish()
    assert.deepEqual(t.starts, ['A', 'A', 'A'])
    assert.equal(t.queueEnds(), 0)
    assert.equal(t.p.loop, QUEUE)
    assert.equal(t.queue(), '')
  })

  it("trackEnd of the last play already sees queue loop", async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track', counted)
    const atEnd = []
    t.aqua.on('trackEnd', (p) => atEnd.push(p.loop))
    await t.finish()
    await t.finish()
    assert.deepEqual(atEnd, [TRACK, QUEUE])
  })

  // skip and stop mid-count do what they do in queue loop
  const cuts = {
    skip: (p) => p.skip(),
    stop: (p) => p.stop(),
    'skip(2)': (p) => p.skip(2)
  }
  for (const [name, act] of Object.entries(cuts)) {
    it(`${name} mid-count: as ${name} in queue loop`, async () => {
      const ctl = setup()
      await start(ctl, 'A', 'B', 'C', 'D')
      ctl.p.setLoop('queue')
      act(ctl.p)
      await ctl.flush()

      const t = setup()
      await start(t, 'A', 'B', 'C', 'D')
      t.p.setLoop('track', { times: 4, then: 'queue' })
      await t.finish()
      act(t.p)
      assert.equal(t.p.loop, QUEUE)
      assert.equal(t.p.loopCount, null)
      await t.flush()
      assert.deepEqual(t.starts.slice(1), ctl.starts)
      assert.equal(t.queue(), ctl.queue())
      assert.equal(t.queue().split(',').filter((id) => id === 'A').length, 1)
    })
  }

  it('skip racing the natural end: the track once at the end', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track', { times: 5, then: 'queue' })
    finishPending(t)
    t.p.skip()
    await t.flush()
    assert.deepEqual(t.starts, ['A', 'B'])
    assert.equal(t.queue(), 'A')
    assert.equal(t.p.loop, QUEUE)
  })

  it('clearData goes on to queue loop too', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track', counted)
    t.p.clearData()
    assert.equal(t.p.loop, QUEUE)
    assert.equal(t.p.loopCount, null)
  })

  // what the host picks mid-count, and the mode a skip then leaves
  const picks = {
    "setLoop('none')": [(p) => p.setLoop('none'), NONE],
    "setLoop('track'), endless": [(p) => p.setLoop('track'), TRACK],
    "setLoop('track', { times: 3 })": [
      (p) => p.setLoop('track', { times: 3 }),
      NONE
    ]
  }
  for (const [name, [act, mode]] of Object.entries(picks)) {
    it(`${name} mid-count wins over then`, async () => {
      const t = setup()
      await start(t, 'A', 'B')
      t.p.setLoop('track', { times: 4, then: 'queue' })
      act(t.p)
      assert.equal(t.p.loopCount?.then ?? 'none', 'none')
      t.p.skip()
      await t.flush()
      assert.equal(t.p.loop, mode)
      assert.deepEqual(t.starts, ['A', 'B'])
      assert.equal(t.queue(), '')
    })
  }

  it("then: 'none' is the default, and leaves the loop off", async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track', { times: 2, then: 'none' })
    assert.deepEqual(t.p.loopCount, { times: 2, remaining: 1, then: 'none' })
    await t.finish()
    await t.finish()
    assert.deepEqual(t.starts, ['A', 'A', 'B'])
    assert.equal(t.p.loop, NONE)
    assert.equal(t.queue(), '')
  })

  it("then is 'none' or 'queue', with times only; another then is a change", () => {
    const t = setup()
    for (const then of ['track', 'off', 2, null])
      assert.throws(() => t.p.setLoop('track', { times: 3, then }), TypeError)
    assert.throws(() => t.p.setLoop('track', { then: 'queue' }), TypeError)
    assert.throws(() => t.p.setLoop('queue', { then: 'queue' }), TypeError)
    assert.equal(t.p.loopCount, null)
    const seen = loopEvents(t)
    t.p.setLoop('track', { times: 3 })
    t.p.setLoop('track', { times: 3, then: 'queue' })
    t.p.setLoop('track', { times: 3, then: 'queue' })
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[1].count, { times: 3, remaining: 2, then: 'queue' })
  })

  for (const reason of ['gapless', 'crossfading']) {
    it(`${reason}: the head is adopted, the track re-added once`, async () => {
      const t = setup({ preload: 'head' })
      t.aqua.on('trackStart', (p) => {
        if (p.loopCount?.remaining > 0) p.updatePlayer({ nextTrack: { encoded: p.current.track } })
      })
      await start(t, 'A', 'B')
      t.p.setLoop('track', counted)
      await t.p.updatePlayer({ nextTrack: { encoded: 'enc-A' } })
      await t.promote(reason)
      await t.promote(reason)
      assert.deepEqual(t.starts, ['A', 'A', 'B'])
      assert.deepEqual(t.node.sends, ['A'])
      assert.equal(t.p.current.identifier, 'B')
      assert.equal(t.queue(), 'A')
      assert.equal(t.p.loop, QUEUE)
    })

    it(`${reason}, a host that keeps preloading the looping track: once`, async () => {
      const t = setup({ preload: 'loop' })
      await start(t, 'A', 'B')
      t.p.setLoop('track', counted)
      await t.p.updatePlayer({ nextTrack: { encoded: 'enc-A' } })
      await t.promote(reason)
      await t.promote(reason)
      assert.equal(t.p.current.identifier, 'B')
      assert.equal(t.queue(), 'A')
    })
  }
})

describe("then: 'queue' is saved and restored", () => {
  const { NONE, QUEUE } = Player.LOOP_MODES
  const recovery = () => {
    const aqua = {
      failoverOptions: { preservePosition: true, resumePlayback: true }
    }
    return Object.assign(Object.create(AquaRecovery.prototype), {
      aqua,
      EMPTY_ARRAY: []
    })
  }

  it('failover and rebuild: capture and restore carry it', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    t.p.setLoop('track', { times: 3, then: 'queue' })
    await t.finish()
    const r = recovery()
    const state = r.capturePlayerState(t.p)
    const u = setup()
    const seen = loopEvents(u)
    await r.restorePlayerState(u.p, state)
    assert.deepEqual(u.p.loopCount, { times: 3, remaining: 1, then: 'queue' })
    assert.deepEqual(seen, [])
    await u.flush()
    await u.finish()
    await u.finish()
    assert.deepEqual(u.starts, ['A', 'A', 'B'])
    assert.equal(u.p.loop, QUEUE)
    assert.equal(u.queue(), 'A')
  })

  it('a restart: the snapshot carries it; an older one goes on to none', async () => {
    const t = setup()
    await start(t, 'A')
    t.p.setLoop('track', { times: 5, then: 'queue' })
    const Aqua = require(`${repo}/build/structures/Aqua.js`)
    const snap = Aqua.prototype._serializePlayer.call({ persistTracks: 'uri' }, t.p)
    const p = JSON.parse(JSON.stringify(snap))
    const u = setup()
    recovery()._applySavedModes(u.p, p)
    assert.deepEqual(u.p.loopCount, { times: 5, remaining: 4, then: 'queue' })
    for (const lc of [{ times: 5, remaining: 4 }, { times: 5, remaining: 4, then: 'track' }]) {
      const v = setup()
      recovery()._applySavedModes(v.p, { loop: 1, lc })
      assert.deepEqual(v.p.loopCount, { times: 5, remaining: 4, then: 'none' })
    }
  })

  async function adopt(lc, remote = null) {
    const u = setup()
    const r = recovery()
    Object.assign(r, {
      _restoreTracks: async () => ({ current: mk('A'), queue: [mk('B')] }),
      _releaseHolds: () => {},
      _restoreNowPlaying: async () => {},
      _finishRestore: () => {}
    })
    r.aqua.createPlayer = () => u.p
    const p = { g: '1', loop: 1, lc, p: 5000 }
    await r._adoptResumedPlayer('1', p, { node: {}, remote, asked: null })
    await u.flush()
    return u
  }

  it('a restart after the last play ended: next track, the ended one re-added', async () => {
    const u = await adopt({ times: 3, remaining: 0, then: 'queue' })
    assert.deepEqual(u.starts, ['B'])
    assert.equal(u.p.loop, QUEUE)
    assert.equal(u.p.loopCount, null)
    assert.equal(u.queue(), 'A')
  })

  it('a restart after the last play was promoted past: queue loop, re-added once', async () => {
    const remote = {
      track: { encoded: 'enc-B', info: { identifier: 'B' } },
      state: { position: 100, time: Date.now() },
      paused: false
    }
    const u = await adopt({ times: 3, remaining: 0, then: 'queue' }, remote)
    assert.equal(u.p.current.identifier, 'B')
    assert.equal(u.p.loop, QUEUE)
    assert.equal(u.p.loopCount, null)
    assert.equal(u.queue(), 'A')
  })

  it("a restart after the last play, then: 'none': the ended track is not re-added", async () => {
    const u = await adopt({ times: 3, remaining: 0, then: 'none' })
    assert.deepEqual(u.starts, ['B'])
    assert.equal(u.p.loop, NONE)
    assert.equal(u.queue(), '')
  })
})

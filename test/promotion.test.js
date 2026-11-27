// Gapless and crossfade promotions (docs/crossfade-promotion.md). Real Player/Queue, scripted node
// that keeps the host's nextTrack and promotes it the way NodeLink does
// (TrackEnd with the promotion reason, then TrackStart of the preloaded track).
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { mk, setup, start } = require('./scripted-node.js')

for (const reason of ['gapless', 'crossfading']) {
  describe(`a ${reason} end`, () => {
    it('plays on what the node promoted: no loop', async () => {
      const t = setup()
      await start(t, 'A', 'B', 'C')
      await t.promote(reason)
      await t.promote(reason)
      await t.finish()
      assert.deepEqual(t.node.sends, ['A'])
      assert.deepEqual(t.starts, ['A', 'B', 'C'])
      assert.equal(t.hist(), 'A,B,C')
      assert.equal(t.queueEnds(), 1)
      assert.equal(t.aqua.promotionFallbacks, 0)
    })

    it('track loop: adopts the looping track the host preloaded', async () => {
      const t = setup({ preload: 'loop' })
      await start(t, 'A', 'B')
      t.p.setLoop('track')
      // the host re-syncs its preload when the loop changes
      await t.p.updatePlayer({ nextTrack: { encoded: 'enc-A' } })
      await t.promote(reason)
      await t.promote(reason)
      assert.deepEqual(t.node.sends, ['A'])
      assert.deepEqual(t.starts, ['A', 'A', 'A'])
      assert.equal(t.hist(), 'A,A')
      assert.equal(t.queue(), 'B')
      assert.equal(t.p.current.identifier, 'A')
    })

    it('track loop with the head preloaded: replays the looping track, once', async () => {
      const t = setup({ preload: 'head' })
      await start(t, 'A', 'B')
      t.p.setLoop('track')
      await t.promote(reason)
      assert.deepEqual(t.node.sends, ['A', 'A'])
      assert.deepEqual(t.starts, ['A', 'A'])
      assert.equal(t.p.current.identifier, 'A')
      assert.equal(t.queue(), 'B')
      assert.equal(t.aqua.promotionFallbacks, 1)
      assert.equal(t.debug.length, 1)
      await t.finish()
      assert.equal(t.hist(), 'A,A')
    })

    it('queue loop: the ended track goes round again', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      t.p.setLoop('queue')
      await t.promote(reason)
      assert.equal(t.queue(), 'A')
      await t.promote(reason)
      assert.equal(t.queue(), 'B')
      assert.deepEqual(t.node.sends, ['A'])
      assert.deepEqual(t.starts, ['A', 'B', 'A'])
      assert.equal(t.hist(), 'A,B')
    })

    it('the promoted track was the last: the queue ends after it', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      await t.promote(reason)
      assert.equal(t.queue(), '')
      assert.equal(t.node.next, null)
      assert.equal(t.queueEnds(), 0)
      await t.finish()
      assert.equal(t.queueEnds(), 1)
      assert.deepEqual(t.starts, ['A', 'B'])
      assert.equal(t.hist(), 'A,B')
    })

    it('stop between the end and the start: the promoted track ends, the queue goes on', async () => {
      const t = setup()
      await start(t, 'A', 'B', 'C')
      await t.promote(reason, { between: async () => { t.p.stop() } })
      assert.deepEqual(t.starts, ['A', 'B', 'C'])
      assert.deepEqual(t.node.sends, ['A', 'stop', 'C'])
      assert.equal(t.hist(), 'A,B')
      assert.equal(t.p.current.identifier, 'C')
    })

    it('skip between the end and the start: skips the promoted track', async () => {
      const t = setup()
      await start(t, 'A', 'B', 'C', 'D')
      await t.promote(reason, { between: async () => { t.p.skip() } })
      assert.equal(t.p.current.identifier, 'C')
      assert.deepEqual(t.starts, ['A', 'B', 'C'])
      assert.equal(t.queue(), 'D')
      assert.equal(t.hist(), 'A,B')
    })

    it('a play between the end and the start: the promoted start is not that play\'s', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      const X = mk('X')
      await t.promote(reason, { between: async () => { await t.p.play(X) } })
      assert.equal(t.p.current.identifier, 'X')
      assert.deepEqual(t.starts, ['A', 'X'])
      assert.equal(t.aqua.promotionFallbacks, 0)
    })

    it('a play while the promoted start is missing: its own start counts', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      const X = mk('X')
      await t.promote(reason, {
        start: false,
        between: async () => { await t.p.play(X) }
      })
      assert.equal(t.p.current.identifier, 'X')
      assert.deepEqual(t.node.sends, ['A', 'X'])
      assert.deepEqual(t.starts, ['A', 'X'])
      assert.equal(t.aqua.promotionFallbacks, 0)
    })

    it('previous right after the promotion: one entry per play', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      await t.promote(reason)
      const A = t.p.previousTracks.toArray().at(-1)
      await t.p.playPrevious(A)
      await t.flush()
      assert.equal(t.p.current.identifier, 'A')
      assert.equal(t.queue(), 'B')
      await t.finish()
      await t.finish()
      assert.deepEqual(t.starts, ['A', 'B', 'A', 'B'])
      assert.equal(t.hist(), 'A,B')
    })

    it('the node promoted something else: plays the queue head, counts it', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      await t.promote(reason, { other: 'X' })
      assert.equal(t.p.current.identifier, 'B')
      assert.deepEqual(t.node.sends, ['A', 'B'])
      assert.deepEqual(t.starts, ['A', 'B'])
      assert.equal(t.aqua.promotionFallbacks, 1)
      assert.equal(t.debug.length, 1)
      await t.finish()
      assert.equal(t.hist(), 'A,B')
    })

    it('no TrackStart after the end: plays the queue head after the window', async () => {
      const t = setup()
      await start(t, 'A', 'B')
      await t.promote(reason, { start: false })
      assert.deepEqual(t.node.sends, ['A'])
      await new Promise((r) => setTimeout(r, 2100))
      await t.flush()
      assert.deepEqual(t.node.sends, ['A', 'B'])
      assert.deepEqual(t.starts, ['A', 'B'])
      assert.equal(t.aqua.promotionFallbacks, 1)
      await t.finish()
      assert.equal(t.hist(), 'A,B')
    })
  })
}

describe('the promoted track\'s position', () => {
  const tick = () => new Promise((r) => setImmediate(r))

  it('crossfade: read from the node, a blend\'s length in', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    await t.promote('crossfading', { at: 6000 })
    await tick()
    assert.equal(t.p.current.identifier, 'B')
    assert.equal(t.p.position, 6000)
    assert.equal(t.node.gets, 1)
  })

  it('gapless: starts at 0, nothing to read', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    await t.promote('gapless')
    await tick()
    assert.equal(t.p.position, 0)
    assert.equal(t.node.gets, 0)
  })

  it('a position written before the reply is newer and stays', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    let answer
    t.node.reply = new Promise((r) => { answer = r })
    await t.promote('crossfading', { at: 6000 })
    // a playerUpdate or seek lands first
    await new Promise((r) => setTimeout(r, 5))
    t.p.position = 6400
    answer()
    await tick()
    assert.equal(t.p.position, 6400)
  })

  it('a play before the reply: the reply is not the new track\'s', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    let answer
    t.node.reply = new Promise((r) => { answer = r })
    await t.promote('crossfading', { at: 6000 })
    await t.p.play(mk('X'), { startTime: 1000 })
    await t.flush()
    t.node.playing = 'enc-B' // the reply describes the node before the play
    t.node.position = 6000
    answer()
    await tick()
    assert.equal(t.p.current.identifier, 'X')
    assert.equal(t.p.position, 1000)
  })
})

describe('a finished end (Lavalink, or no preload)', () => {
  it('still plays the next track itself', async () => {
    const t = setup()
    await start(t, 'A', 'B')
    await t.finish()
    await t.finish()
    assert.deepEqual(t.node.sends, ['A', 'B'])
    assert.deepEqual(t.starts, ['A', 'B'])
    assert.equal(t.hist(), 'A,B')
  })
})

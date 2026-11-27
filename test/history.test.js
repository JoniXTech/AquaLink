// History around failed tracks (docs/history.md): a failure adds no entry,
// and a failed end of the queue keeps the history and the player's data.
const { describe, it, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { Player, mk, idOf, setup, start } = require('./scripted-node.js')

const CLAIM_MS = Player.FAILED_TRACK_CLAIM_MS

// A, B played, C current and playing, `queued` after it (no C: the queue
// has ended after B). The host keeps data on the player, and autoplay has
// seen A and B.
async function played(queued = [], { current = 'C' } = {}) {
  const t = setup()
  await start(t, 'A', 'B', ...(current ? [current] : []), ...queued)
  await t.finish()
  await t.finish()
  t.p.set('searchSource', 'ytsearch')
  t.p.previousIdentifiers.add('A').add('B')
  t.atQueueEnd = []
  t.aqua.on('queueEnd', () => t.atQueueEnd.push(t.hist()))
  // The host's trackError listener: `claiming` decides whether it claims.
  t.claiming = false
  t.release = null
  t.aqua.on('trackError', (player, track) => {
    if (t.claiming) t.release = player.claimFailedTrack(track)
  })
  return t
}

// NodeLink's failure of the playing track: the exception, then loadFailed.
async function fail(t) {
  const enc = t.node.playing
  const track = { encoded: enc, info: { identifier: idOf(enc) } }
  t.node.playing = null
  t.node.events.push(
    { type: 'TrackExceptionEvent', track, exception: { message: 'x' } },
    { type: 'TrackEndEvent', track, reason: 'loadFailed' }
  )
  await t.flush()
}

const kept = (t) => {
  assert.equal(t.p.get('searchSource'), 'ytsearch')
  assert.deepEqual([...t.p.previousIdentifiers], ['A', 'B'])
}

describe('a failed track', () => {
  afterEach(() => {
    Player.FAILED_TRACK_CLAIM_MS = CLAIM_MS
  })

  it('last in the queue: no entry, history and data kept', async () => {
    const t = await played()
    await fail(t)
    assert.equal(t.hist(), 'A,B')
    assert.deepEqual(t.atQueueEnd, ['A,B'])
    assert.equal(t.queueEnds(), 1)
    assert.equal(t.p.playing, false)
    assert.equal(t.p.current, null)
    kept(t)
  })

  it('with a track queued: plays it, no entry for the failure', async () => {
    const t = await played(['D'])
    await fail(t)
    assert.equal(t.p.current.identifier, 'D')
    assert.equal(t.hist(), 'A,B')
    await t.finish()
    assert.equal(t.hist(), 'A,B,D')
    kept(t)
  })

  it('claimed and released with no retry: no entry', async () => {
    const t = await played()
    t.claiming = true
    await fail(t)
    assert.equal(t.queueEnds(), 0)
    t.release()
    await t.flush()
    assert.equal(t.hist(), 'A,B')
    assert.deepEqual(t.atQueueEnd, ['A,B'])
    kept(t)
  })

  it('claimed and the claim times out: no entry', async () => {
    Player.FAILED_TRACK_CLAIM_MS = 20
    const t = await played()
    t.claiming = true
    await fail(t)
    await new Promise((r) => setTimeout(r, 40))
    await t.flush()
    assert.equal(t.queueEnds(), 1)
    assert.equal(t.hist(), 'A,B')
    kept(t)
  })

  it('claimed, the retry starts and finishes: one entry', async () => {
    const t = await played()
    t.claiming = true
    await fail(t)
    await t.p.play(t.p.current)
    await t.flush()
    await t.finish()
    assert.equal(t.hist(), 'A,B,C')
  })

  it('the retry fails, is claimed again and given up: no entry', async () => {
    const t = await played()
    t.claiming = true
    await fail(t)
    await t.p.play(t.p.current)
    await t.flush()
    await fail(t)
    t.release()
    await t.flush()
    assert.equal(t.hist(), 'A,B')
    assert.equal(t.queueEnds(), 1)
    kept(t)
  })

  it('in track loop: not replayed, the queue moves on', async () => {
    const t = await played(['D'])
    t.p.setLoop('track')
    await fail(t)
    assert.equal(t.p.current.identifier, 'D')
    assert.equal(t.hist(), 'A,B')
  })

  it('a one-shot: no entry, history kept', async () => {
    const t = await played([], { current: null })
    await t.p.play(mk('X'), { oneShot: true })
    await t.flush()
    await fail(t)
    assert.equal(t.hist(), 'A,B')
    kept(t)
  })
})

describe('a cleanup end', () => {
  it('clears the history and data, as before', async () => {
    const t = await played(['D'])
    const enc = t.node.playing
    t.node.playing = null
    t.node.events.push({
      type: 'TrackEndEvent',
      track: { encoded: enc, info: { identifier: idOf(enc) } },
      reason: 'cleanup'
    })
    await t.flush()
    assert.equal(t.hist(), '')
    assert.equal(t.queue(), '')
    assert.equal(t.p.get('searchSource'), undefined)
    assert.equal(t.p.previousIdentifiers.size, 0)
    assert.equal(t.queueEnds(), 1)
  })
})

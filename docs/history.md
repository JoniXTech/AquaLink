# Play history

`player.previousTracks` lists what played, newest last, one entry per play.
`player.previous` is the newest entry, and `playPrevious(target)` goes back
to one.

## What makes an entry

- A track that ends `finished`, `stopped` (a skip), or with a gapless or
  crossfade promotion: one entry, at its end.
- A track a `play()` replaced: one entry, at its `replaced` end. The end is
  matched to the replaced track by `payload.track`, not to `current`, which
  is already the new one by then.
- `playPrevious(target)` takes the target's newest entry out, and the
  track it interrupts is not added: it goes back to the head of the queue.
- A one-shot (`play(track, { oneShot: true })`) is never an entry.

## Failed tracks

A failed track is no entry; the history before it stays.

- An end with `loadFailed` adds nothing, also for a track that failed after
  it had started.
- A claimed failure (`claimFailedTrack`) that is released or times out adds
  nothing either. A retry that starts adds the track once, at its own end.
  A retry that fails is again a failure.
- A failure with an empty queue ends the queue the way a finished last
  track does: `playing` is false, `QueueEnd` is emitted, and
  `previousTracks`, the data store (`set`/`get`) and the autoplay seen-list
  (`previousIdentifiers`) are kept. So a host can still play "the last song
  again" from an idle player after its last track failed.
- A stuck track that aqualink stops ends `stopped`, which counts as a play.

## What clears it

`clearData()`: on a `cleanup` end (the node dropped the player), on the end
of the queue with `leaveOnEnd`, and on `destroy()`.

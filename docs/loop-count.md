# Loop a track a number of times

`player.setLoop('track', { times: 5 })` plays the current track 5 times in
all, the current play included, then turns the loop off (or to queue loop,
see below) and the queue goes on (or ends, if the track was the last).
`times` is a whole number from 2 to 100 and needs track loop; anything else
throws.

`player.loopCount` is `{ times, remaining, then }` while a count runs,
`remaining` being the plays still to come after the current one, and null
otherwise. "Repeat 2 of 5" is `times - remaining` of `times`.

## What comes after the count

`then` is the mode the count leaves: `'none'` (the default) or `'queue'`.
`player.setLoop('track', { times: 5, then: 'queue' })` plays the track 5
times, then goes on in queue loop. The finished track is handled exactly as
a track that ends in queue loop: it goes to the end of the queue, once. A
host that was in queue loop before the count passes `then: 'queue'` to get
back to it; a track loop or no loop before it is `'none'`.

`then` needs `times`; anything other than `'none'` or `'queue'` throws.

## What counts a play

Only a natural end: `finished`, or a gapless or crossfade promotion. The
play is counted before `trackEnd` is emitted, so the listener of the last
play's end already sees `loop` as the `then` mode.

A seek, a filter change, `setAudioTrack` and other `replaced` ends never
count one.

## What ends the count

`skip()`, `stop()`, `clearData()` and a failed track end the count and leave
the loop in its `then` mode. With `then: 'queue'` a skip or stop is then one
in queue loop: the skipped track goes to the end of the queue, and so do the
tracks `skip(n)` jumps over. Any `setLoop(...)` ends the count too and leaves
the mode it sets, whatever `then` was. A new `setLoop('track', { times })`
starts over from the current play.

A skip is a skip even when the track finished on the node before the stop
got there: that end moves on, in endless track loop too.

## Events and restores

Every change emits `playerChange` with
`{ kind: 'loop', value, count }`, `count` a copy of `loopCount` or null: on
`setLoop`, on each counted play, and when the count ends.

The count goes with the loop mode through failover, moves, rebuilds and the
saved snapshot (`lc`), quietly, like the rest of a restore, `then`
included; a count saved without `then` goes on to `'none'`. A track that
ended while the process was away uses up a play of its count, and the last
play's end with `then: 'queue'` puts it at the end of the queue.

## Preloading for gapless and crossfade

A host that preloads the looping track in track loop should preload the
queue's head instead once `loopCount.remaining` is 0, so the node promotes
the right track at the end of the last play (nothing, if the queue is
empty). Otherwise aqualink replaces the promoted track with the head, as for
any preload it does not expect; with an empty queue it emits `queueEnd`
while the node still plays the promoted copy.

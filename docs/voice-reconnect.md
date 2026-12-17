# Voice reconnects

What aqualink does when the Discord voice socket on the node is lost. The
rules live in `PlayerLifecycle` (`socketClosed`, `nodeReconnecting`).

| The node reports | Meaning | aqualink |
| --- | --- | --- |
| `PlayerReconnectingEvent` (a 1006 has no close event of its own; NodeLink also sends it when it resumes after 1000, 1001, 1011, 1012, 1013, 4015) | The node is resuming on the voice server it has | Waits 2-5 s. Connected by then: nothing. Otherwise that server is gone: leaves and joins |
| Close 4015, or any code outside 4000-4999 | Resumable, the node does it | Nothing; the voice deadline is the backstop |
| Close 4014, 4022 | Disconnected from the channel, or the call ended | Ends the player, the host decides |
| Any other 4xxx: 4006 (session invalid), 4009 (session timeout), 4004, 4011, ... | Discord refused the session or the token | Rejoins for new credentials; none within 2-5 s: leaves and joins |
| Close 5001 / `worker_failed` | The node lost the player | Rebuilds the player |

A close that belongs to a replaced socket is ignored. A close is acted on
after a 2 s grace, so a 4006 takes about 4.5-7.5 s and a stalled 1006 about
2.5-5.5 s. The voice deadline (`voiceConnectTimeout`, 30 s) covers everything
else.

Why a stalled reconnect leaves at once, while a 4006 tries a join first: a
join to the channel the bot is already in brings a new voice server only if
Discord considers the old voice session over. After a 4006 that can be the
case, and it saves the leave. After a 1006 from a voice server that died, the
join brought none.

## Many guilds at once

A Discord voice server going down hits hundreds of guilds in the same second.

- The wait before leaving is 5 s minus a random 0-3 s, so the leaves of one
  outage are spread over 3 s and none is later than 5 s.
- A stalled reconnect costs two gateway sends (leave, join), a refused
  session up to three. They go through aqualink's voice state queue
  (`voiceStateInterval`, no pacing by default) and the host library's gateway
  limiter. Discord allows 120 sends per 60 s per shard, so one shard recovers
  a little under 60 stalled guilds a minute at full speed; more than that wait
  for the limiter.
- The early leave happens once per outage and uses up none of the player's
  rejoins, so a longer outage ends a player no sooner.

## Events

`playerReconnect` says which path was taken:

| Data | Path |
| --- | --- |
| `{ resuming: true }` | The node is resuming |
| `{ reason: 'leave_rejoin', cause: 'node_stalled' }` | The resume did not come through |
| `{ reason: 'socket_closed', code }` | Rejoining after a close |
| `{ reason: 'voice_deadline' }` | Rejoining after the deadline |
| `{ reason: 'leave_rejoin', cause: 'no_credentials' }` | That rejoin brought no credentials |

While `player.voiceRejoining` is true, the bot's own voice state with no
channel is this leave, not a disconnect.

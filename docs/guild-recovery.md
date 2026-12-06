# Guild recovery

When a node fails (its link grace ended, it answered the reconnect with an
HTTP error, or it was destroyed), aqualink moves its guilds to other nodes
in rounds. Each guild is handled under its own lifecycle lock, in this order:

1. **Admission.** A target is picked while the guild's player is still live
   on the failed node. Without an `admit` hook it is the best candidate;
   with one, the host picks.
2. **Acceptance.** The target must answer one player update (`{ volume }`)
   within `transferTimeoutMs`. A target that refuses, or does not answer in
   time, gets nothing else: no player object, no voice credentials, no
   Discord join. The next admitted target is tried, up to
   `failoverOptions.maxRetries` per round.
3. **Commit.** Only now is the old player retired and the guild built on the
   target (voice handover, queue, filters, position). The failed node's copy
   is deleted there once it is reachable.
4. **Rollback.** If the target's link breaks while the guild is being built,
   the next admitted target is tried. If none takes it, the guild is put back
   on the failed node as it was, without sending anything, and waits like any
   deferred guild. If the failed node came back on a new session meanwhile,
   it holds nothing of the guild, so the guild is rebuilt there instead and
   ends `rebuilt`. Either way the host sees a `playerMigrated` with reason
   `'rollback'`.

A guild nothing takes (no candidate, `admit` answered null, every target
refused) is **deferred**: it stays held on the failed node and is tried again
every `AquaRecovery.DEFERRED_RETRY_MS` (5 s) while some node could take it.
That holds when there are no other nodes at all: the first round still emits
`nodeFailover` and `nodeFailoverComplete` with every guild in `deferred`.
A retry round stays silent unless one of its guilds is admitted somewhere or
fails.

Deferred guilds do not depend on the broken-player snapshot or its 5-minute
TTL: they are moved whenever a node can take them, and the failed node coming
back resumes or rebuilds them whatever time has passed. A destroyed (or
removed) node's guilds are held the same way until another node takes them.

## The `admit` hook

```js
new Aqua(client, nodes, {
  failoverOptions: {
    admitTimeoutMs: 5000,     // default
    transferTimeoutMs: 5000,  // default
    admit: async ({ guildId, from, candidates, tried, signal }) => {
      // candidates: usable, outside link grace, within `capacity`, not in
      // `tried`, best first by scoreNode. Return one of them, or null.
      return candidates.find((node) => hasHeadroom(node)) ?? null
    }
  }
})
```

- Called once per guild per attempt, before its player is retired.
- `signal` aborts when the answer is no longer wanted: `admitTimeoutMs`
  passed, or the player was ended meanwhile. aqualink stops waiting then; the
  guild stays deferred (or is cancelled if the player was ended).
- A node that is not in `candidates`, a throw, a rejection or null all defer
  the guild. A chosen node that filled up or dropped while the hook ran is
  refused the same way.
- An admitted guild counts against the node's `capacity` from admission on,
  before its player exists, so concurrent admissions cannot overfill a node.
- `tried` lists the nodes that failed to take this guild earlier in the
  round. Exclusions that should outlast a round are the host's to keep.

`capacity(node)` still works and is applied before `admit` sees the
candidates.

## One outcome per guild

A guild's recovery starts with the first round that finds it on a failed
node and ends with exactly one `guildRecovery` event:

```js
aqua.on('guildRecovery', (guildId, info) => {
  // info: { outcome, from, to, attempts, rounds, ms, error }
})
```

| outcome | meaning |
|---|---|
| `moved` | committed on `to` |
| `resumed` | the failed node came back with the session; the same player carries on there |
| `rebuilt` | the failed node came back on a new session; the guild was rebuilt there |
| `failed` | the player had no voice channel left to recover, or the rebuild failed |
| `cancelled` | the host ended the player before it was placed (seen at the next retry while the node is down) |

Deferrals and rollbacks are not outcomes: the guild is still waiting. They
show in each round's `nodeFailoverComplete` (`deferred`).

A `guildRecovery`, `playerMigrated`, `nodeFailover` or `nodeFailoverComplete`
listener that throws does not stop the move; the error is reported on
`debug`.

## Voice

- A committed move sends one Discord join for the guild and one voice update
  to the target. A refused or timed-out target gets neither.
- A guild whose player has no voice credentials (its voice was already lost)
  is moved and joins fresh.
- A guild whose player has no voice channel is not moved: it ends `failed`
  and its player is destroyed.
- A rollback and a resumed node send no join. A rolled-back guild keeps its
  voice credentials, so the node resuming its session gets them again like
  any player still held there.
- A guild whose player leaves its channel while the target is answering is
  not moved either: the target's copy is deleted and it ends `failed`.

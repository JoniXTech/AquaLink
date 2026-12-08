# Voice options

`player.voiceOptions` adds fields to the voice state aqualink sends the node
(`PATCH /v4/sessions/{id}/players/{guild}`, `voice: { ... }`). It is for
node-specific settings such as NodeLink's `maxDaveProtocolVersion`.

```js
// at the join
const player = aqua.createConnection({
  guildId, voiceChannel, textChannel,
  voiceOptions: { maxDaveProtocolVersion: 0 }
})

// or on the player, before Discord's voice events arrive
player.voiceOptions = { maxDaveProtocolVersion: 0 }
player.voiceOptions = null   // back to the plain payload
```

- The fields go out with every voice update after they are set: the join,
  a channel move, new credentials, a voice resume, and the bootstrap of a
  player moved to another node. `token`, `endpoint`, `sessionId`,
  `channelId` and `resuming` are aqualink's own and setting any of them
  throws a `TypeError`. `channelId` is still `player.voiceChannel`.
- Setting it sends nothing by itself, since a change alone shouldn't
  reconnect the voice. An update already waiting for its 50 ms flush picks
  up the new value. To apply a change to a live call, rejoin.
- Setting the same value again is no change. A changed value is part of
  the repeat check, so the next update is sent rather than taken for a
  repeat.
- `createConnection({ voiceOptions })` also sets it on an existing player,
  for example one moving into a Stage. Leave the option out to keep the
  player's value, or pass `null` to clear it.
- Unset (`null`, or `{}`), the payload is exactly what it was before.
- It is kept through failover (including a guild recovery's rollback onto
  the failed node), `movePlayerToNode`, `rebuildPlayer`, the saved-players
  file (`vo`), the broken-player snapshot and a resumed adopt.
- The value is stored as a frozen copy: changing the object you passed in
  changes nothing.

# Preview loads

`aqua.resolve({ query, requester, limit })` with a `limit` from 1 to 100
asks the node for at most that many tracks. NodeLink stops loading a
playlist there instead of paging through all of it, which suits an
autocomplete or a "first tracks" view of a long playlist.

```js
const res = await aqua.resolve({ query: url, requester: user, limit: 25 })
res.tracks.length            // at most 25
res.pluginInfo.totalTracks   // how many the playlist has
res.pluginInfo.truncated     // true when tracks were left out
res.pluginInfo.maxTracks     // the limit it was cut to
```

- The limit goes out as `&limit=` on `GET /v4/loadtracks`. Without one, or
  with anything that isn't an integer from 1 to 100, nothing is added and
  the load is a full one.
- `pluginInfo` is passed on as the node sent it.
- Lavalink ignores the parameter and answers with the full load; aqualink
  doesn't cut it.
- aqualink keeps no resolve cache, so a preview never answers a later full
  load. A host that caches results keys them on `limit` too.
- To play a playlist, resolve it again without a limit.

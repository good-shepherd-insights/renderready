---
'renderready': major
---

Production defaults: bounded load, a render cache, and timeouts that crawlers retry.

- **Breaking:** a timed-out render now reports `503` (`timeoutStatusCode` default) with
  `Retry-After: 30` instead of the origin's status, so crawlers do not index half-rendered pages.
  Set `timeoutStatusCode: null` or `TIMEOUT_STATUS_CODE=keep` for the old behaviour.
- **Breaking:** at most `maxConcurrentRenders` (default 4) renders run at once and
  `maxQueuedRenders` (default 50) wait; past that `render()` throws the new `RenderQueueFullError`
  (`RENDER_QUEUE_FULL`, 503). `Renderer` gains `load()`.
- The server caches complete renders in memory (`cacheMaxMb` 64, `cacheTtl` 3600 s; `0` MB turns
  it off), shares one render between identical concurrent requests, marks responses
  `x-renderready-cache: hit|miss`, and reports `renders` and `cache` on `/health`.

# renderready

## 2.0.0

### Major Changes

- ed2733d: Production defaults: bounded load, a render cache, and timeouts that crawlers retry.
  
  - **Breaking:** a timed-out render now reports `503` (`timeoutStatusCode` default) with
    `Retry-After: 30` instead of the origin's status, so crawlers do not index half-rendered pages.
    Set `timeoutStatusCode: null` or `TIMEOUT_STATUS_CODE=keep` for the old behaviour.
  - **Breaking:** at most `maxConcurrentRenders` (default 4) renders run at once and
    `maxQueuedRenders` (default 50) wait; past that `render()` throws the new `RenderQueueFullError`
    (`RENDER_QUEUE_FULL`, 503). `Renderer` gains `load()`.
  - The server caches complete renders in memory (`cacheMaxMb` 64, `cacheTtl` 3600 s; `0` MB turns
    it off), shares one render between identical concurrent requests, marks responses
    `x-renderready-cache: hit|miss`, and reports `renders` and `cache` on `/health`.

## 1.0.2

### Patch Changes

- b5535f8: Render pages from origins on private network addresses, such as a Docker service name over plain
  http. Redirect detection used to hand the browser a document fetched from Node, which Chromium
  treats as public, so its local network access checks blocked every script and stylesheet the page
  loaded from its own origin and the render came back empty. The browser now receives the document
  from the network itself, and redirects are still reported without fetching the destination.

## 1.0.1

### Patch Changes

- 65f62a0: Update Playwright to 1.63. The `playwright-core` dependency now requires `^1.63.0`, and the Docker
  image is built on `mcr.microsoft.com/playwright:v1.63.0-noble`, which ships the matching Chromium.
  If you run renderready outside Docker, run `npx playwright install chromium` after upgrading so the
  browser build matches.

## 1.0.0

### Major Changes

- bc4a552: Initial release.

  A Playwright-based prerender server you start in one line. Send it a URL over HTTP and get back the
  fully rendered DOM with scripts stripped and the origin's status code preserved.

  - `start()`, `createServer()` and `createRenderer()` — a server, a configurable server, or the
    render loop on its own with no HTTP layer.
  - `GET /render?url=…`, `POST /render` and `GET /health`.
  - Hybrid readiness: `window.renderReady` is authoritative when a page declares it, with network
    quiet as the fallback, so sites you do not control still render promptly.
  - Redirects are reported rather than followed, without ever fetching the destination.
  - `<meta name="renderready-status-code">` and `<meta name="renderready-header">` let a client-side
    application declare a soft 404 or a redirect its own router knows about.
  - A single Chromium process with a fresh browser context per render for real cookie isolation, plus
    recycling on render count and age, and crash recovery.
  - Four lifecycle hooks for caching, metrics and per-site fixups.
  - Two runtime dependencies, `playwright-core` and `fastify`. Configuration validation is
    hand-written rather than schema-driven so the package adds nothing else to your install tree.

# renderready gateway

Part of **Beacon**. Search engines and AI crawlers (GPTBot, ClaudeBot, PerplexityBot
do not run JavaScript) get fully rendered HTML of the exact page they asked for;
people and WebSockets go straight to the site. One container, running the
renderready library from this repo (2.0.0, our fork). Replaces the `ua-switch` +
`renderready` systemd pair from `gs-prerender-service`.

| Beacon product                                          | Repo                                                                 | Port (loopback)        |
| ------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------- |
| **Accelerate**: page cache, image optimisation, routing | [`accelerate`](https://github.com/good-shepherd-insights/accelerate) | `8611` (images `8090`) |
| **renderready**: rendered HTML for crawlers (this)      | `renderready`, `gateway/`                                            | `8610`                 |

It runs on its own (cloudflared → renderready → site) or behind Accelerate.

| Request                                         | Result                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Human, any method, or WebSocket upgrade         | proxied to the app untouched                                                              |
| Crawler GET/HEAD, render fresh                  | stored HTML (`x-prerender-cache: hit`)                                                    |
| Crawler, render stale (within `stale_seconds`)  | stale HTML now (`stale`), re-render in background                                         |
| Crawler, no render stored                       | renders `https://<host><path>` (`miss`, tracking params stripped), kept per render policy |
| Render timed out, queue full, or render error   | `503` + `Retry-After: 30` (`busy`), never stored                                          |
| Crawler that fails verification                 | proxied to the app (`bypass`)                                                             |
| Unverified crawler past `MISSES_PER_IP_PER_MIN` | proxied to the app (`bypass`)                                                             |
| Unknown Host                                    | 404                                                                                       |

Every rendered response carries `Vary: User-Agent`. Status and `Location` are preserved.

**Who is a crawler.** The front door (Accelerate, or a Cloudflare Worker) decides
and always overwrites these request headers:

- `X-Beacon-Crawler: <registry name>`: present, it alone makes the request a crawler
  render (GET/HEAD, never with `X-RenderReady`); present but empty, it is not.
  Absent, `CRAWLER_REGEX` on the User-Agent decides, so the gateway works on its own.
- `X-Beacon-Client-IP`: the client address for verification and the miss limit
  (else `CF-Connecting-IP`, else the socket address).
- `X-Beacon-Crawler-Verify`: `rdns <suffix> <suffix>...` verifies by reverse+forward
  DNS (the name equals a suffix or ends in `.<suffix>`, and resolves back to the IP),
  cached a day per IP and spec; empty or absent, the per-IP miss limit applies instead.
  Without `X-Beacon-Crawler`, a Googlebot User-Agent is verified with
  `rdns googlebot.com google.com googleusercontent.com` and others get the miss limit.

**Internal endpoints**, only for a Host not in the site list (so a request for a site
never reaches them):

- `GET /__renderready/health`: counters, store size, render slots.
- `POST /__renderready/purge?host=<site>`: drops a site's renders; `{host, purged}`.
- `POST /__renderready/render?host=<site>&path=<path>`: renders the page now, even if
  fresh (sharing any render of it already running), keeps it per the site's policy,
  and answers `{key, status, ms}` (`key` the normalised path, `status` the page's).
  It never queues: it starts only if a render slot stays free for crawlers, else
  `503 {busy: true}` (also on render timeout); `404` unknown site, `400` without
  host or path, `502 {error}` if the render failed.

With `INTERNAL_SECRET` set, purge and render need header `X-Beacon-Internal: <secret>`
(else `401`); health stays open.

## Apps

`apps.json` maps each public hostname to its origin:

```json
{
  "r780badk.marylandinsights.com": { "host": "127.0.0.1", "port": 8504 },
  "client.example.com": {
    "host": "origin.example.com",
    "port": 443,
    "tls": true,
    "servername": "origin.example.com"
  }
}
```

`tls` reaches the origin over HTTPS, verifying its certificate against the public
Host unless `servername` is set; `ca` (PEM) trusts a private CA.

The gateway also reads Accelerate's `sites.json` (`{"customers": [...]}`, only
`renderReady` sites), where a site may carry a render policy:

```json
"renderPolicy": { "keep": { "200": 21600, "301": 3600, "404": 3600 }, "stale_seconds": 21600 }
```

Only statuses listed in `keep` are stored, each for its own seconds; after that the
stored page is served stale for `stale_seconds` while it re-renders. Without a
policy: 200/301/302/404/410 for `CACHE_TTL_S`, then stale for `CACHE_TTL_S`.

The gateway rereads `APPS_FILE` whenever it changes (polled every second, which
works through Docker bind mounts and volumes), so adding or removing a site
needs no restart. A missing file is an empty list until the file appears; a
file that fails to parse is logged and the previous list kept. Edit the file in
place: a single-file bind mount keeps the old inode after an atomic rename.
`APPS_JSON` (the list inline, for Cloudflare Containers) is fixed at start.

## With Accelerate

Accelerate caches pages for people and optimises images, and hands crawler
requests for `renderReady` hosts to this gateway on `127.0.0.1:8610` unchanged;
if the gateway is down, Accelerate serves crawlers the origin page instead.
Accelerate's compose file includes this `compose.yaml` and points
`RENDERREADY_APPS_FILE` at its `sites.json`, which the gateway also reads, so
one site list drives both. Renders fetch `https://<host><path>` (or
`RENDER_SCHEME://<host>:RENDER_PORT<path>`); renderready marks them with
`X-RenderReady: 1`, so they pass through either product as ordinary visitors.

## Run

```sh
cp apps.example.json apps.json   # host -> {host, port} of the app
docker compose up -d --build
npm test                         # unit tests, no browser needed
```

Settings (env): `PORT` 8610, `HOST` 127.0.0.1, `RENDER_SCHEME` https, `RENDER_PORT` (unset; render `http://<host>:<port>` for a site not yet public), `MAX_CONCURRENT_RENDERS` 2, `MAX_QUEUE` 50,
`WAIT_AFTER_LAST_REQUEST` 2000, `PAGE_LOAD_TIMEOUT` 20000, `CACHE_MAX_MB` 64, `CACHE_TTL_S` 21600,
`MISSES_PER_IP_PER_MIN` 10, `RECYCLE_AFTER_RENDERS` 300, `CRAWLER_REGEX`, `LOG_LEVEL`,
`INTERNAL_SECRET` (unset: purge and render are open), `RENDER_STORE_DIR` (unset),
`RENDER_STORE_MB` 2048.

Renders are kept in memory (`CACHE_MAX_MB`; a restart empties it), or with
`RENDER_STORE_DIR` on disk (`RENDER_STORE_MB`), one file per page, kept across
restarts. Either way the least recently used page goes first when full. Chromium runs with `--no-sandbox` (renderready
default), so `apps.json` must list only origins you control; the gateway renders only hosts in it.

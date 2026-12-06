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

| Request                                       | Result                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| Human, any method, or WebSocket upgrade       | proxied to the app untouched                                                          |
| Crawler GET/HEAD, cache fresh                 | cached HTML (`x-prerender-cache: hit`)                                                |
| Crawler, cache stale (< 2×TTL)                | stale HTML now, refresh in background                                                 |
| Crawler, cache miss                           | renders `https://<host><path>` (tracking params stripped), caches 200/301/302/404/410 |
| Render timed out, queue full, or render error | `503` + `Retry-After: 30`, never cached                                               |
| Googlebot UA that fails reverse+forward DNS   | proxied to the app (no render)                                                        |
| Other crawler UA past `MISSES_PER_IP_PER_MIN` | proxied to the app (no render)                                                        |
| Unknown Host                                  | 404                                                                                   |

Every rendered response carries `Vary: User-Agent`. Status and `Location` are preserved.
Health and counters: `GET /__renderready/health` with a Host not in `apps.json`.
Drop a site's rendered pages: `POST /__renderready/purge?host=<site>`, also with a Host
not in `apps.json` (so a request for a site never reaches it); returns `{host, purged}`.

## Apps

`apps.json` maps each public hostname to its origin:

```json
{
  "r780badk.marylandinsights.com": { "host": "127.0.0.1", "port": 8504 },
  "client.example.com": {
    "host": "origin.example.com",
    "port": 443,
    "tls": true,
    "servername": "origin.example.com",
    "ttlS": 3600
  }
}
```

`tls` reaches the origin over HTTPS, verifying its certificate against the public
Host unless `servername` is set; `ca` (PEM) trusts a private CA. `ttlS` overrides
`CACHE_TTL_S` per site.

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
`RENDERREADY_APPS_FILE` at its `customers.json`, which the gateway also reads, so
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
`MISSES_PER_IP_PER_MIN` 10, `RECYCLE_AFTER_RENDERS` 300, `CRAWLER_REGEX`, `LOG_LEVEL`.

The cache is in memory: a restart empties it. Chromium runs with `--no-sandbox` (renderready
default), so `apps.json` must list only origins you control; the gateway renders only hosts in it.

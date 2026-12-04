# renderready-gateway

One container that routes crawler traffic to prerendered HTML and everyone else to the app.
Replaces the `ua-switch` + `renderready` systemd pair from `gs-prerender-service`.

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
Health and counters: `GET /__gateway/health` with a Host not in `apps.json`.

## Run

```sh
cp apps.example.json apps.json   # host -> {host, port} of the app
docker compose up -d --build
npm test                         # unit tests, no browser needed
```

Settings (env): `PORT` 8610, `HOST` 127.0.0.1, `MAX_CONCURRENT_RENDERS` 2, `MAX_QUEUE` 50,
`WAIT_AFTER_LAST_REQUEST` 2000, `PAGE_LOAD_TIMEOUT` 20000, `CACHE_MAX_MB` 64, `CACHE_TTL_S` 21600,
`MISSES_PER_IP_PER_MIN` 10, `RECYCLE_AFTER_RENDERS` 300, `CRAWLER_REGEX`, `LOG_LEVEL`.

The cache is in memory: a restart empties it. Chromium runs with `--no-sandbox` (renderready
default), so `apps.json` must list only origins you control; it is also the renderer allow-list.

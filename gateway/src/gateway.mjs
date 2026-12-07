// Crawler/human gateway with an in-process renderready renderer.
// Humans and WebSockets go straight to the app. Crawler GET/HEAD requests get
// prerendered HTML for the exact path asked for, from a bounded render store.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { timingSafeEqual } from 'node:crypto';
import { appFor } from './apps.mjs';
import { Lru } from './store.mjs';

const TRACKING = /^(utm_[a-z]+|gclid|fbclid|msclkid|mc_eid|_ga)$/i;
const PASS_HEADERS = ['location', 'x-robots-tag', 'content-language', 'link'];
// Standalone defaults, used only without Beacon (whose rules/rules.json sets
// each site's renderPolicy and sends X-Beacon-Crawler-Verify):
// statuses kept, each for CACHE_TTL_S, for a site without a renderPolicy;
const DEFAULT_KEPT = [200, 301, 302, 404, 410];
// and how a Googlebot claim is verified when no front door says so
// (developers.google.com/search/docs/crawling-indexing/verifying-googlebot).
const GOOGLE_VERIFY = 'rdns googlebot.com google.com googleusercontent.com';

export function normalizePath(rawUrl) {
  const u = new URL(rawUrl, 'http://x');
  const params = [...u.searchParams]
    .filter(([k]) => !TRACKING.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  const qs = new URLSearchParams(params).toString();
  return u.pathname + (qs ? `?${qs}` : '');
}

// Reverse+forward DNS: `ip` reverses to a name equal to one of `suffixes` or
// ending in `.<suffix>`, and that name resolves back to `ip`.
export async function verifyRdns(ip, suffixes, resolver = dns) {
  const ours = name => {
    const n = name.toLowerCase().replace(/\.$/, '');
    return suffixes.some(s => n === s.toLowerCase() || n.endsWith('.' + s.toLowerCase()));
  };
  try {
    const names = await resolver.reverse(ip);
    for (const name of names) {
      if (!ours(name)) continue;
      const fwd = await resolver.lookup(name, { all: true });
      if (fwd.some(a => a.address === ip)) return true;
    }
  } catch {
    /* NXDOMAIN etc: not verified */
  }
  return false;
}

export function createGateway(opts) {
  const {
    renderer,
    apps,
    log = o => console.log(JSON.stringify(o)),
    crawlerRegex = 'googlebot|bingbot|duckduckbot|baiduspider|yandexbot|slurp|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|applebot|gptbot|claudebot|perplexitybot|bot|spider|crawler',
    // Rendered pages: an Lru (memory) or a DiskStore (store.mjs), same interface.
    store = new Lru(64 << 20),
    defaultTtlS = 6 * 3600,
    maxConcurrent = 2,
    maxQueue = 50,
    missesPerIpPerMin = 10,
    verify = verifyRdns,
    // When set, purge and render require header X-Beacon-Internal equal to it.
    internalSecret,
    now = Date.now,
    // Renders fetch the public URL by default, so the page renders exactly as a
    // visitor sees it. Override to render a site that is not public yet.
    renderUrl = (host, path) => `https://${host}${path}`,
  } = opts;
  // `apps`: a lookup `host => app` (watchApps().get, which follows file
  // changes) or a fixed `{ host: app }` map.
  const appOf = typeof apps === 'function' ? apps : host => appFor(apps, host);
  const CRAWLER = new RegExp(crawlerRegex, 'i');
  // A site's render policy: `keep` maps a status to seconds kept (statuses not
  // listed are never kept); then `staleS` seconds served stale while re-rendering.
  const defaultPolicy = {
    keep: Object.fromEntries(DEFAULT_KEPT.map(s => [s, defaultTtlS])),
    staleS: defaultTtlS,
  };
  const policyOf = app => app.policy ?? defaultPolicy;
  const inflight = new Map(); // key -> Promise (single-flight)
  const verified = new Map(); // ip + spec -> {ok, exp}
  const misses = new Map(); // ip -> {n, reset}
  let active = 0;
  const waiting = []; // crawler renders only: scheduled renders never wait
  const stats = { hits: 0, stale: 0, misses: 0, renders: 0, timeouts: 0, rejected: 0 };

  // A scheduled render starts only if a slot is still free after it takes one,
  // so crawlers always have a slot or a place in the queue.
  function slot(scheduled) {
    if (active + (scheduled ? 1 : 0) < maxConcurrent) {
      active++;
      return Promise.resolve();
    }
    if (scheduled || waiting.length >= maxQueue) return null;
    return new Promise(r => waiting.push(r));
  }
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }

  function render(key, url, policy, scheduled = false) {
    if (inflight.has(key)) return inflight.get(key);
    const s = slot(scheduled);
    if (!s) {
      stats.rejected++;
      return Promise.resolve({ busy: true });
    }
    const p = s
      .then(() => renderer.render(url))
      .then(async r => {
        stats.renders++;
        if (r.timedOut) {
          stats.timeouts++;
          return { busy: true, timedOut: true, ms: r.durationMs };
        }
        const headers = {};
        for (const h of PASS_HEADERS) if (r.headers?.[h]) headers[h] = r.headers[h];
        const entry = { status: r.statusCode, headers, html: r.html, ms: r.durationMs };
        const keepS = policy.keep[entry.status];
        if (keepS) {
          entry.exp = now() + keepS * 1000;
          try {
            await store.set(key, entry);
          } catch (err) {
            log({ t: new Date().toISOString(), key, storeError: err.message });
          }
        }
        return entry;
      })
      .catch(err => ({ error: true, message: String(err?.message || err) }))
      .finally(() => {
        release();
        inflight.delete(key);
      });
    inflight.set(key, p);
    return p;
  }

  // `spec`: "rdns <suffix>..." verifies the IP by reverse+forward DNS; empty
  // means no verification, so the per-IP miss limit applies instead.
  async function allowRender(ip, spec) {
    if (spec) {
      const k = `${ip} ${spec}`;
      const v = verified.get(k);
      if (v && v.exp > now()) return v.ok;
      const [method, ...suffixes] = spec.split(/\s+/);
      const ok = method === 'rdns' && suffixes.length > 0 && (await verify(ip, suffixes));
      verified.set(k, { ok, exp: now() + 24 * 3600e3 });
      if (verified.size > 10000) verified.delete(verified.keys().next().value);
      return ok;
    }
    const m = misses.get(ip);
    if (!m || m.reset < now()) {
      misses.set(ip, { n: 1, reset: now() + 60e3 });
      if (misses.size > 10000) misses.delete(misses.keys().next().value);
      return true;
    }
    return ++m.n <= missesPerIpPerMin;
  }

  function send(res, method, e, cacheState) {
    res.writeHead(e.status, {
      ...e.headers,
      'content-type': 'text/html; charset=utf-8',
      vary: 'User-Agent',
      'x-prerender-cache': cacheState,
    });
    res.end(method === 'HEAD' ? undefined : e.html);
  }

  const authorized = req => {
    if (!internalSecret) return true;
    const got = Buffer.from(req.headers['x-beacon-internal'] || '');
    const want = Buffer.from(internalSecret);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  // Health, purge and render: only for a Host that is not a site, so a request
  // for a site can never reach them.
  async function internal(req, res) {
    const u = new URL(req.url, 'http://x');
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/__renderready/health')
      return json(renderer.isReady() ? 200 : 503, {
        ...stats,
        cacheEntries: store.size,
        cacheBytes: store.bytes,
        active,
        queued: waiting.length,
        browser: renderer.stats(),
      });
    const op = u.pathname.slice('/__renderready/'.length);
    if (req.method !== 'POST' || (op !== 'purge' && op !== 'render')) {
      res.writeHead(404);
      return res.end('unknown host');
    }
    if (!authorized(req)) return json(401, { error: 'X-Beacon-Internal is missing or wrong' });
    const target = (u.searchParams.get('host') || '').toLowerCase();
    // Drop a site's rendered pages (the operator calls this on purge and remove).
    if (op === 'purge')
      return target
        ? json(200, { host: target, purged: store.deleteHost(target) })
        : json(400, { error: 'host is required' });
    // Render one page now, even if it is fresh (Beacon's scheduler calls this).
    const rawPath = u.searchParams.get('path');
    if (!target || !rawPath) return json(400, { error: 'host and path are required' });
    const app = appOf(target);
    if (!app) return json(404, { error: 'unknown site' });
    if (maxConcurrent < 2)
      return json(409, { error: 'scheduled renders need MAX_CONCURRENT_RENDERS of 2 or more' });
    const path = normalizePath(rawPath);
    const e = await render(target + path, renderUrl(target, path), policyOf(app), true);
    if (e.error) return json(502, { error: e.message });
    // A timeout is the page's own doing: retrying at once would only time out again.
    if (e.timedOut) return json(504, { error: 'render timed out', ms: e.ms });
    if (e.busy) return json(503, { busy: true });
    // ?body=1: the page itself too, for a caller that stores renders itself
    // (the Cloudflare Worker keeps them in KV, shared by every data center).
    json(200, {
      key: path,
      status: e.status,
      ms: e.ms,
      ...(u.searchParams.get('body') === '1' ? { headers: e.headers, html: e.html } : {}),
    });
  }

  // An app with "tls": true is reached over HTTPS (e.g. WordPress on another server).
  // The origin gets the public Host unless the app sets "hostHeader", and its
  // certificate is checked against that same name unless the app sets
  // "servername"; "ca" (PEM) trusts a private CA.
  const client = target => (target.tls ? https : http);
  const tlsOpts = target =>
    target.tls
      ? {
          ...(target.servername || target.hostHeader
            ? { servername: target.servername || target.hostHeader }
            : {}),
          ...(target.ca ? { ca: target.ca } : {}),
        }
      : {};

  const originHeaders = (target, req) =>
    target.hostHeader ? { ...req.headers, host: target.hostHeader } : req.headers;

  // `extra`: headers added to the origin's response.
  function proxy(target, req, res, extra = {}) {
    const up = client(target).request(
      {
        host: target.host,
        port: target.port,
        ...tlsOpts(target),
        path: req.url,
        method: req.method,
        headers: originHeaders(target, req),
      },
      r => {
        res.writeHead(r.statusCode, { ...r.headers, ...extra });
        r.pipe(res);
      },
    );
    up.on('error', err => {
      log({ t: new Date().toISOString(), host: req.headers.host, upstreamError: err.message });
      if (!res.headersSent) res.writeHead(502);
      res.end('upstream error');
    });
    req.pipe(up);
  }

  const server = http.createServer(async (req, res) => {
    const host = (req.headers.host || '').split(':')[0].toLowerCase();
    const app = appOf(host);
    if (!app && req.url.startsWith('/__renderready/')) return internal(req, res);
    if (!app) {
      res.writeHead(404);
      return res.end('unknown host');
    }
    // The front door's contract (it always overwrites these headers):
    // X-Beacon-Crawler names the crawler, so this is a crawler render (an empty
    // value: it is not); X-Beacon-Client-IP is the client; X-Beacon-Crawler-Verify
    // says how to verify it. Without X-Beacon-Crawler the gateway decides alone.
    const ua = req.headers['user-agent'] || '';
    const crawler = req.headers['x-beacon-crawler'];
    const isCrawler =
      (req.method === 'GET' || req.method === 'HEAD') &&
      (crawler === undefined ? CRAWLER.test(ua) : crawler !== '') &&
      !req.headers['x-renderready'];
    if (!isCrawler) return proxy(app, req, res);

    const t0 = now();
    const path = normalizePath(req.url);
    const key = host + path;
    const policy = policyOf(app);
    const ip =
      req.headers['x-beacon-client-ip'] ||
      req.headers['cf-connecting-ip'] ||
      req.socket.remoteAddress;
    const verifySpec =
      crawler === undefined
        ? /googlebot/i.test(ua)
          ? GOOGLE_VERIFY
          : ''
        : (req.headers['x-beacon-crawler-verify'] || '').trim();
    const done = (cacheState, status, extra = {}) =>
      log({
        t: new Date().toISOString(),
        host,
        path,
        ua: ua.slice(0, 80),
        crawler,
        ip,
        cache: cacheState,
        status,
        ms: now() - t0,
        ...extra,
      });

    const hit = await store.get(key);
    if (hit && hit.exp > now()) {
      stats.hits++;
      send(res, req.method, hit, 'hit');
      return done('hit', hit.status);
    }
    if (hit && hit.exp + policy.staleS * 1000 > now()) {
      stats.stale++;
      send(res, req.method, hit, 'stale');
      render(key, renderUrl(host, path), policy);
      return done('stale', hit.status);
    }
    if (!(await allowRender(ip, verifySpec))) {
      done('bypass', 'proxied');
      return proxy(app, req, res, { 'x-prerender-cache': 'bypass' });
    }
    stats.misses++;
    const e = await render(key, renderUrl(host, path), policy);
    if (e.busy || e.error) {
      res.writeHead(503, {
        'retry-after': '30',
        'cache-control': 'no-store',
        vary: 'User-Agent',
        'x-prerender-cache': 'busy',
      });
      res.end();
      return done('busy', 503, e.error ? { error: e.message } : { timedOut: !!e.timedOut });
    }
    send(res, req.method, e, 'miss');
    done('miss', e.status, { renderMs: e.ms });
  });

  server.on('upgrade', (req, socket, head) => {
    const app = appOf((req.headers.host || '').split(':')[0].toLowerCase());
    if (!app) return socket.destroy();
    const up = client(app).request({
      host: app.host,
      port: app.port,
      ...tlsOpts(app),
      path: req.url,
      method: req.method,
      headers: originHeaders(app, req),
    });
    up.on('upgrade', (r, upSocket, upHead) => {
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\r\n')}\r\n\r\n`,
      );
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      for (const [a, b] of [
        [upSocket, socket],
        [socket, upSocket],
      ]) {
        for (const ev of ['error', 'end', 'close'])
          a.on(ev, () => {
            a.destroy();
            b.destroy();
          });
      }
    });
    up.on('response', r => {
      socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\n\r\n`);
    });
    up.on('error', () => socket.destroy());
    up.end();
  });

  return { server, stats, store };
}

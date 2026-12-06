// Crawler/human gateway with an in-process renderready renderer.
// Humans and WebSockets go straight to the app. Crawler GET/HEAD requests get
// prerendered HTML for the exact path asked for, from a bounded LRU cache.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { appFor } from './apps.mjs';

const TRACKING = /^(utm_[a-z]+|gclid|fbclid|msclkid|mc_eid|_ga)$/i;
const CACHEABLE = new Set([200, 301, 302, 404, 410]);
const PASS_HEADERS = ['location', 'x-robots-tag', 'content-language', 'link'];
// Google's documented crawler hostnames: developers.google.com/search/docs/crawling-indexing/verifying-googlebot
const GOOGLE_RDNS = /\.(googlebot|google|googleusercontent)\.com$/i;

export function normalizePath(rawUrl) {
  const u = new URL(rawUrl, 'http://x');
  const params = [...u.searchParams]
    .filter(([k]) => !TRACKING.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  const qs = new URLSearchParams(params).toString();
  return u.pathname + (qs ? `?${qs}` : '');
}

export async function verifyGoogle(ip, resolver = dns) {
  try {
    const names = await resolver.reverse(ip);
    for (const name of names) {
      if (!GOOGLE_RDNS.test(name)) continue;
      const fwd = await resolver.lookup(name, { all: true });
      if (fwd.some(a => a.address === ip)) return true;
    }
  } catch {
    /* NXDOMAIN etc: not verified */
  }
  return false;
}

class Lru {
  constructor(maxBytes) {
    this.max = maxBytes;
    this.bytes = 0;
    this.map = new Map();
  }
  get(k) {
    const e = this.map.get(k);
    if (e) {
      this.map.delete(k);
      this.map.set(k, e);
    }
    return e;
  }
  set(k, e) {
    this.delete(k);
    e.size = Buffer.byteLength(e.html) + 256;
    if (e.size > this.max) return;
    this.map.set(k, e);
    this.bytes += e.size;
    for (const [old, v] of this.map) {
      if (this.bytes <= this.max) break;
      this.map.delete(old);
      this.bytes -= v.size;
    }
  }
  delete(k) {
    const e = this.map.get(k);
    if (e) {
      this.map.delete(k);
      this.bytes -= e.size;
    }
  }
  // Every entry of one host (keys are host + path); returns how many.
  deleteHost(host) {
    let n = 0;
    for (const k of [...this.map.keys()]) {
      if (k.startsWith(host + '/')) {
        this.delete(k);
        n++;
      }
    }
    return n;
  }
}

export function createGateway(opts) {
  const {
    renderer,
    apps,
    log = o => console.log(JSON.stringify(o)),
    crawlerRegex = 'googlebot|bingbot|duckduckbot|baiduspider|yandexbot|slurp|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|applebot|gptbot|claudebot|perplexitybot|bot|spider|crawler',
    cacheMaxBytes = 64 << 20,
    defaultTtlS = 6 * 3600,
    maxConcurrent = 2,
    maxQueue = 50,
    missesPerIpPerMin = 10,
    verify = verifyGoogle,
    now = Date.now,
    // Renders fetch the public URL by default, so the page renders exactly as a
    // visitor sees it. Override to render a site that is not public yet.
    renderUrl = (host, path) => `https://${host}${path}`,
  } = opts;
  // `apps`: a lookup `host => app` (watchApps().get, which follows file
  // changes) or a fixed `{ host: app }` map.
  const appOf = typeof apps === 'function' ? apps : host => appFor(apps, host);
  const CRAWLER = new RegExp(crawlerRegex, 'i');
  const cache = new Lru(cacheMaxBytes);
  const inflight = new Map(); // key -> Promise (single-flight)
  const verified = new Map(); // ip -> {ok, exp}
  const misses = new Map(); // ip -> {n, reset}
  let active = 0;
  const waiting = [];
  const stats = { hits: 0, stale: 0, misses: 0, renders: 0, timeouts: 0, rejected: 0 };

  function slot() {
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve();
    }
    if (waiting.length >= maxQueue) return null;
    return new Promise(r => waiting.push(r));
  }
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }

  function render(key, url, ttlS) {
    if (inflight.has(key)) return inflight.get(key);
    const s = slot();
    if (!s) {
      stats.rejected++;
      return Promise.resolve({ busy: true });
    }
    const p = s
      .then(() => renderer.render(url))
      .then(r => {
        stats.renders++;
        if (r.timedOut) {
          stats.timeouts++;
          return { busy: true, timedOut: true, ms: r.durationMs };
        }
        const headers = {};
        for (const h of PASS_HEADERS) if (r.headers?.[h]) headers[h] = r.headers[h];
        const entry = {
          status: r.statusCode,
          headers,
          html: r.html,
          exp: now() + ttlS * 1000,
          ms: r.durationMs,
        };
        if (CACHEABLE.has(entry.status)) cache.set(key, entry);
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

  async function allowRender(ua, ip) {
    if (/googlebot/i.test(ua)) {
      const v = verified.get(ip);
      if (v && v.exp > now()) return v.ok;
      const ok = await verify(ip);
      verified.set(ip, { ok, exp: now() + 24 * 3600e3 });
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

  function proxy(target, req, res) {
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
        res.writeHead(r.statusCode, r.headers);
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
    if (req.url === '/__renderready/health' && !appOf(host)) {
      res.writeHead(renderer.isReady() ? 200 : 503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      return res.end(
        JSON.stringify({
          ...stats,
          cacheEntries: cache.map.size,
          cacheBytes: cache.bytes,
          active,
          queued: waiting.length,
          browser: renderer.stats(),
        }),
      );
    }
    // Drop a site's rendered pages (the operator calls this on purge and
    // remove). Like health, only for a Host that is not a site, so a request
    // for a site can never reach it.
    if (req.method === 'POST' && req.url.startsWith('/__renderready/purge?') && !appOf(host)) {
      const target = (new URL(req.url, 'http://x').searchParams.get('host') || '').toLowerCase();
      const purged = target ? cache.deleteHost(target) : 0;
      res.writeHead(target ? 200 : 400, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      return res.end(
        JSON.stringify(target ? { host: target, purged } : { error: 'host is required' }),
      );
    }
    const app = appOf(host);
    if (!app) {
      res.writeHead(404);
      return res.end('unknown host');
    }
    const ua = req.headers['user-agent'] || '';
    const isCrawler =
      (req.method === 'GET' || req.method === 'HEAD') &&
      CRAWLER.test(ua) &&
      !req.headers['x-renderready'];
    if (!isCrawler) return proxy(app, req, res);

    const t0 = now();
    const path = normalizePath(req.url);
    const key = host + path;
    const ttlS = app.ttlS ?? defaultTtlS;
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    const done = (cacheState, status, extra = {}) =>
      log({
        t: new Date().toISOString(),
        host,
        path,
        ua: ua.slice(0, 80),
        ip,
        cache: cacheState,
        status,
        ms: now() - t0,
        ...extra,
      });

    const hit = cache.get(key);
    if (hit && hit.exp > now()) {
      stats.hits++;
      send(res, req.method, hit, 'hit');
      return done('hit', hit.status);
    }
    if (hit && hit.exp + ttlS * 1000 > now()) {
      // stale-while-revalidate, bounded to one extra TTL
      stats.stale++;
      send(res, req.method, hit, 'stale');
      render(key, renderUrl(host, path), ttlS);
      return done('stale', hit.status);
    }
    if (!(await allowRender(ua, ip))) {
      done('bypass', 'proxied');
      return proxy(app, req, res);
    }
    stats.misses++;
    const e = await render(key, renderUrl(host, path), ttlS);
    if (e.busy || e.error) {
      res.writeHead(503, { 'retry-after': '30', 'cache-control': 'no-store', vary: 'User-Agent' });
      res.end();
      return done('miss', 503, e.error ? { error: e.message } : { timedOut: !!e.timedOut });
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

  return { server, stats, cache };
}

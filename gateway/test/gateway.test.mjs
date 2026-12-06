import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGateway, normalizePath, verifyGoogle } from '../src/gateway.mjs';

const BOT = 'Mozilla/5.0 (compatible; bingbot/2.0)';
const HOST = 'app.test';
let origin, originPort;

before(async () => {
  origin = http.createServer((req, res) => {
    res.writeHead(200, { 'x-origin': '1' });
    res.end(`origin ${req.method} ${req.url}`);
  });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  originPort = origin.address().port;
});
after(() => origin.close());

function fakeRenderer(fn) {
  const calls = [];
  return {
    calls,
    render: async url => {
      calls.push(url);
      return fn(url, calls.length);
    },
    isReady: () => true,
    stats: () => ({ ready: true }),
  };
}
const ok = url => ({
  html: `<html>${url}</html>`,
  statusCode: 200,
  headers: {},
  timedOut: false,
  durationMs: 5,
});

async function gw(renderer, extra = {}) {
  let t = 1_000_000;
  const g = createGateway({
    renderer,
    apps: { [HOST]: { host: '127.0.0.1', port: originPort } },
    log: () => {},
    verify: async () => false,
    now: () => t,
    ...extra,
  });
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const port = g.server.address().port;
  const req = (path, { ua = BOT, method = 'GET', headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { port, path, method, headers: { host: HOST, 'user-agent': ua, ...headers } },
        res => {
          let body = '';
          res.on('data', c => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        },
      );
      r.on('error', reject);
      r.end();
    });
  return { g, req, advance: ms => (t += ms), close: () => g.server.close() };
}

test('humans are proxied to the app untouched', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr);
  const r = await req('/a?b=1', { ua: 'Mozilla/5.0 Chrome/131' });
  assert.equal(r.body, 'origin GET /a?b=1');
  assert.equal(rr.calls.length, 0);
  close();
});

test('crawlers get the exact path rendered, tracking params removed', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr);
  const r = await req('/deep/page?z=2&utm_source=x&a=1');
  assert.equal(r.status, 200);
  assert.equal(rr.calls[0], `https://${HOST}/deep/page?a=1&z=2`);
  assert.equal(r.headers.vary, 'User-Agent');
  assert.equal(r.headers['x-prerender-cache'], 'miss');
  close();
});

test('second request is a cache hit; HEAD has no body', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr);
  await req('/p');
  const r = await req('/p');
  const h = await req('/p', { method: 'HEAD' });
  assert.equal(r.headers['x-prerender-cache'], 'hit');
  assert.equal(h.body, '');
  assert.equal(rr.calls.length, 1);
  close();
});

test('redirects keep status and Location', async () => {
  const rr = fakeRenderer(() => ({
    html: '',
    statusCode: 301,
    headers: { location: 'https://app.test/new' },
    timedOut: false,
  }));
  const { req, close } = await gw(rr);
  const r = await req('/old');
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, 'https://app.test/new');
  close();
});

test('timed-out renders return 503 and are never cached', async () => {
  const rr = fakeRenderer(() => ({
    html: '<partial>',
    statusCode: 200,
    headers: {},
    timedOut: true,
  }));
  const { req, close } = await gw(rr);
  const a = await req('/slow');
  const b = await req('/slow');
  assert.equal(a.status, 503);
  assert.equal(a.headers['retry-after'], '30');
  assert.equal(b.status, 503);
  assert.equal(rr.calls.length, 2);
  close();
});

test('concurrent identical misses share one render', async () => {
  const rr = fakeRenderer(async u => {
    await new Promise(r => setTimeout(r, 50));
    return ok(u);
  });
  const { req, close } = await gw(rr);
  const rs = await Promise.all(Array.from({ length: 5 }, () => req('/same')));
  assert.ok(rs.every(r => r.status === 200));
  assert.equal(rr.calls.length, 1);
  close();
});

test('queue overflow returns 503 instead of piling up', async () => {
  const rr = fakeRenderer(async u => {
    await new Promise(r => setTimeout(r, 50));
    return ok(u);
  });
  const { req, close } = await gw(rr, { maxConcurrent: 1, maxQueue: 1, missesPerIpPerMin: 100 });
  const rs = await Promise.all(['/1', '/2', '/3', '/4'].map(p => req(p)));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 200, 503, 503]);
  close();
});

test('unverified Googlebot is proxied, not rendered', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr);
  const r = await req('/x', { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
  assert.equal(r.body, 'origin GET /x');
  assert.equal(rr.calls.length, 0);
  close();
});

test('verified Googlebot is rendered', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr, { verify: async () => true });
  const r = await req('/x', { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
  assert.equal(r.headers['x-prerender-cache'], 'miss');
  assert.equal(rr.calls.length, 1);
  close();
});

test('per-IP miss limit falls back to the app', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr, { missesPerIpPerMin: 2 });
  await req('/1');
  await req('/2');
  const r = await req('/3');
  assert.equal(r.body, 'origin GET /3');
  assert.equal(rr.calls.length, 2);
  close();
});

test('renderer self-requests and unknown hosts', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr);
  assert.equal((await req('/r', { headers: { 'x-renderready': '1' } })).body, 'origin GET /r');
  assert.equal((await req('/', { headers: { host: 'nope.test' } })).status, 404);
  close();
});

test('a lookup function is consulted on every request', async () => {
  let listed = false;
  const app = { host: '127.0.0.1', port: originPort };
  const { req, close } = await gw(fakeRenderer(ok), {
    apps: h => (listed && h === HOST ? app : undefined),
  });
  assert.equal((await req('/x', { ua: 'Mozilla/5.0' })).status, 404);
  listed = true;
  assert.equal((await req('/x', { ua: 'Mozilla/5.0' })).body, 'origin GET /x');
  close();
});

test('stale entries are served and refreshed in the background', async () => {
  const rr = fakeRenderer(ok);
  const { req, advance, close } = await gw(rr, { defaultTtlS: 10 });
  await req('/s');
  advance(15_000);
  const r = await req('/s');
  assert.equal(r.headers['x-prerender-cache'], 'stale');
  await new Promise(res => setTimeout(res, 20));
  assert.equal(rr.calls.length, 2);
  close();
});

test('renderUrl overrides where renders are fetched from', async () => {
  const rr = fakeRenderer(ok);
  const { req, close } = await gw(rr, { renderUrl: (h, p) => `http://${h}:8620${p}` });
  await req('/x?b=1');
  assert.equal(rr.calls[0], `http://${HOST}:8620/x?b=1`);
  close();
});

test('purge drops one host\'s renders, and only for a non-site Host', async () => {
  const rr = fakeRenderer(ok);
  const { g, req, close } = await gw(rr);
  await req('/a');
  await req('/b');
  const viaSite = await req('/__renderready/purge?host=' + HOST, { method: 'POST' });
  assert.equal(viaSite.status, 200); // proxied to the app, cache untouched
  assert.equal(viaSite.body, 'origin POST /__renderready/purge?host=' + HOST);
  const port = g.server.address().port;
  const purge = q =>
    new Promise((resolve, reject) => {
      const r = http.request({ port, path: '/__renderready/purge' + q, method: 'POST' }, res => {
        let body = '';
        res.on('data', c => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      r.on('error', reject);
      r.end();
    });
  assert.deepEqual(JSON.parse((await purge('?host=' + HOST)).body), { host: HOST, purged: 2 });
  assert.equal((await purge('?x=1')).status, 400);
  assert.equal((await req('/a')).headers['x-prerender-cache'], 'miss');
  assert.equal(rr.calls.length, 3);
  close();
});

test('normalizePath and verifyGoogle', async () => {
  assert.equal(normalizePath('/p?b=2&gclid=1&a=1'), '/p?a=1&b=2');
  const res = (names, addr) => ({
    reverse: async () => names,
    lookup: async () => [{ address: addr }],
  });
  assert.equal(
    await verifyGoogle('66.249.66.1', res(['crawl-66-249-66-1.googlebot.com'], '66.249.66.1')),
    true,
  );
  assert.equal(
    await verifyGoogle('1.2.3.4', res(['evil.googlebot.com.attacker.net'], '1.2.3.4')),
    false,
  );
  assert.equal(await verifyGoogle('1.2.3.4', res(['x.googlebot.com'], '9.9.9.9')), false);
});

test('WebSocket upgrades pass through to the app', async () => {
  const wsOrigin = http.createServer();
  wsOrigin.on('upgrade', (req, sock) => {
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n',
    );
    sock.on('data', d => sock.write(`echo:${d}`));
  });
  await new Promise(r => wsOrigin.listen(0, '127.0.0.1', r));
  const rr = fakeRenderer(ok);
  const g = createGateway({
    renderer: rr,
    apps: { [HOST]: { host: '127.0.0.1', port: wsOrigin.address().port } },
    log: () => {},
  });
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const got = await new Promise((resolve, reject) => {
    const r = http.request({
      port: g.server.address().port,
      path: '/_stcore/stream',
      headers: { host: HOST, connection: 'Upgrade', upgrade: 'websocket', 'user-agent': BOT },
    });
    r.on('upgrade', (res, sock) => {
      sock.write('ping');
      sock.once('data', d => {
        resolve([res.statusCode, String(d)]);
        sock.destroy();
      });
    });
    r.on('error', reject);
    r.end();
  });
  assert.deepEqual(got, [101, 'echo:ping']);
  assert.equal(rr.calls.length, 0);
  g.server.close();
  wsOrigin.close();
});

test('apps with tls: true are proxied over HTTPS', async () => {
  const { readFileSync } = await import('node:fs');
  const https = await import('node:https');
  const fx = f => readFileSync(new URL(`./fixtures/${f}`, import.meta.url));
  const tlsOrigin = https.createServer(
    { key: fx('tls-key.pem'), cert: fx('tls-cert.pem') },
    (req, res) => {
      res.end(`tls origin ${req.url}`);
    },
  );
  await new Promise(r => tlsOrigin.listen(0, '127.0.0.1', r));
  const app = {
    host: '127.0.0.1',
    port: tlsOrigin.address().port,
    tls: true,
    servername: 'localhost',
    ca: fx('tls-cert.pem'),
  };
  const g = createGateway({ renderer: fakeRenderer(ok), apps: { [HOST]: app }, log: () => {} });
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const body = await new Promise((resolve, reject) => {
    http
      .get(
        {
          port: g.server.address().port,
          path: '/p',
          headers: { host: HOST, 'user-agent': 'Mozilla/5.0' },
        },
        res => {
          let b = '';
          res.on('data', c => (b += c));
          res.on('end', () => resolve(b));
        },
      )
      .on('error', reject);
  });
  assert.equal(body, 'tls origin /p');
  g.server.close();
  // hostHeader: the origin sees that Host, and the cert is checked against it.
  const seen = [];
  tlsOrigin.on('request', req => seen.push(req.headers.host));
  const hh = createGateway({
    renderer: fakeRenderer(ok),
    apps: { [HOST]: { ...app, servername: undefined, hostHeader: 'localhost' } },
    log: () => {},
  });
  await new Promise(r => hh.server.listen(0, '127.0.0.1', r));
  const hhCode = await new Promise(resolve =>
    http.get({ port: hh.server.address().port, path: '/', headers: { host: HOST } }, res => {
      res.resume();
      resolve(res.statusCode);
    }),
  );
  assert.equal(hhCode, 200);
  assert.equal(seen.at(-1), 'localhost');
  hh.server.close();
  // Without servername the cert is checked against the public Host and refused.
  const strict = createGateway({
    renderer: fakeRenderer(ok),
    apps: { [HOST]: { ...app, servername: undefined } },
    log: () => {},
  });
  await new Promise(r => strict.server.listen(0, '127.0.0.1', r));
  const code = await new Promise(resolve =>
    http.get({ port: strict.server.address().port, path: '/', headers: { host: HOST } }, res => {
      res.resume();
      resolve(res.statusCode);
    }),
  );
  assert.equal(code, 502);
  strict.server.close();
  tlsOrigin.close();
});

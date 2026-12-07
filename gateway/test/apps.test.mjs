import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appFor, parseApps, watchApps } from '../src/apps.mjs';

test('gateway map passes through unchanged', () => {
  const m = { 'a.test': { host: '127.0.0.1', port: 8504 } };
  assert.equal(parseApps(m), m);
});

test('Accelerate sites.json: renderReady sites only, origin and renderPolicy parsed', () => {
  const apps = parseApps({
    customers: [
      { hostname: 'R780.example.com', origin: 'http://127.0.0.1:8504', renderReady: true },
      {
        hostname: 'wp.example.com',
        origin: 'https://origin.example.com',
        renderReady: true,
        renderPolicy: { keep: { 200: 600, 301: 60 }, stale_seconds: 120 },
      },
      { hostname: 'plain.example.com', origin: 'http://127.0.0.1:9000', renderReady: false },
      {
        hostname: 'moved.example.com',
        origin: 'https://origin.host.net',
        originHost: 'staging.example.com',
        renderReady: true,
      },
    ],
  });
  assert.deepEqual(apps, {
    'r780.example.com': { host: '127.0.0.1', port: 8504 },
    'wp.example.com': {
      host: 'origin.example.com',
      port: 443,
      tls: true,
      policy: { keep: { 200: 600, 301: 60 }, staleS: 120 },
    },
    'moved.example.com': {
      host: 'origin.host.net',
      port: 443,
      tls: true,
      hostHeader: 'staging.example.com',
    },
  });
});

test('skips sites served by the cloudflare host', () => {
  const apps = parseApps({
    customers: [
      { hostname: 'a.example', origin: 'http://127.0.0.1:1', renderReady: true },
      { hostname: 'b.example', origin: 'http://127.0.0.1:2', renderReady: true, host: 'server' },
      {
        hostname: 'c.example',
        origin: 'https://c-origin.example',
        renderReady: true,
        host: 'cloudflare',
      },
    ],
  });
  assert.deepEqual(Object.keys(apps).sort(), ['a.example', 'b.example']);
});

// watchApps: the site list follows the file without a restart.
const tick = 20;
// Wait until the watcher has acted (a CI machine can be slow), at most 3 s.
const until = async (done, ms = 3000) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end;)
    await new Promise(r => setTimeout(r, tick));
};
const scratch = () => join(mkdtempSync(join(tmpdir(), 'rr-apps-')), 'apps.json');
// mtime must move for watchFile to notice; force it rather than sleeping a second.
let bump = 0;
const write = (f, text) => {
  writeFileSync(f, text);
  const t = new Date(Date.now() + ++bump * 1000);
  utimesSync(f, t, t);
};

test('watchApps picks up an added and a removed host without restart', async t => {
  const f = scratch();
  write(f, JSON.stringify({ 'a.test': { host: '127.0.0.1', port: 1 } }));
  const sites = watchApps(f, { interval: tick, log: () => {} });
  t.after(sites.close);
  assert.deepEqual(sites.get('a.test'), { host: '127.0.0.1', port: 1 });
  assert.equal(sites.get('b.test'), undefined);

  write(
    f,
    JSON.stringify({
      'a.test': { host: '127.0.0.1', port: 1 },
      'b.test': { host: '127.0.0.1', port: 2 },
    }),
  );
  await until(() => sites.get('b.test'));
  assert.deepEqual(sites.get('b.test'), { host: '127.0.0.1', port: 2 });

  write(f, JSON.stringify({ 'b.test': { host: '127.0.0.1', port: 2 } }));
  await until(() => !sites.get('a.test'));
  assert.equal(sites.get('a.test'), undefined);
  assert.deepEqual(sites.hosts(), ['b.test']);
});

test('watchApps: missing file is an empty list until it is created', async t => {
  const f = scratch();
  const logs = [];
  const sites = watchApps(f, { interval: tick, log: o => logs.push(o) });
  t.after(sites.close);
  assert.deepEqual(sites.hosts(), []);
  await until(() => logs.some(l => /missing/.test(l.msg)));
  await new Promise(r => setTimeout(r, tick * 6)); // further polls must not log it again
  assert.equal(logs.filter(l => /missing/.test(l.msg)).length, 1, 'missing is logged once');

  write(
    f,
    JSON.stringify({
      customers: [{ hostname: 'c.test', origin: 'http://127.0.0.1:3', renderReady: true }],
    }),
  );
  await until(() => sites.get('c.test'));
  assert.deepEqual(sites.get('c.test'), { host: '127.0.0.1', port: 3 });
});

test('watchApps: bad JSON keeps the previous list', async t => {
  const f = scratch();
  write(f, JSON.stringify({ 'a.test': { host: '127.0.0.1', port: 1 } }));
  const logs = [];
  const sites = watchApps(f, { interval: tick, log: o => logs.push(o) });
  t.after(sites.close);

  write(f, '{ "a.test": ');
  await until(() => logs.some(l => /invalid/.test(l.msg)));
  assert.deepEqual(sites.get('a.test'), { host: '127.0.0.1', port: 1 });
  assert.ok(logs.some(l => /invalid/.test(l.msg) && l.error));
});

test('lookups ignore inherited keys', () => {
  assert.equal(appFor({}, 'constructor'), undefined);
});

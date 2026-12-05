import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseApps } from '../src/apps.mjs';

test('gateway map passes through unchanged', () => {
  const m = { 'a.test': { host: '127.0.0.1', port: 8504 } };
  assert.equal(parseApps(m), m);
});

test('Accelerate customers.json: renderReady sites only, origin parsed', () => {
  const apps = parseApps({
    customers: [
      { hostname: 'R780.example.com', origin: 'http://127.0.0.1:8504', renderReady: true },
      {
        hostname: 'wp.example.com',
        origin: 'https://origin.example.com',
        renderReady: true,
        ttlS: 600,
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
    'wp.example.com': { host: 'origin.example.com', port: 443, tls: true, ttlS: 600 },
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
      { hostname: 'c.example', origin: 'https://c-origin.example', renderReady: true, host: 'cloudflare' },
    ],
  });
  assert.deepEqual(Object.keys(apps).sort(), ['a.example', 'b.example']);
});

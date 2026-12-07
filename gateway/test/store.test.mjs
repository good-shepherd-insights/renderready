import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskStore, Lru } from '../src/store.mjs';

const scratch = () => mkdtempSync(join(tmpdir(), 'rr-store-'));
const entry = (html = '<p>x</p>') => ({
  status: 200,
  headers: { location: '/y' },
  html,
  exp: 123,
  ms: 7,
});
const file = (dir, key) => join(dir, createHash('sha256').update(key).digest('hex'));

for (const [name, make] of [
  ['Lru', () => new Lru(1 << 20)],
  ['DiskStore', () => new DiskStore(scratch(), 1 << 20)],
]) {
  test(`${name}: get, set, delete, deleteHost, size and bytes`, async () => {
    const s = make();
    await s.set('a.test/1', entry());
    await s.set('a.test/2', entry());
    await s.set('b.test/1', entry());
    assert.equal(s.size, 3);
    assert.ok(s.bytes > 0);
    const got = await s.get('a.test/1');
    assert.deepEqual(
      { status: got.status, headers: got.headers, html: got.html, exp: got.exp, ms: got.ms },
      entry(),
    );
    s.delete('a.test/1');
    assert.equal(await s.get('a.test/1'), undefined);
    assert.equal(s.deleteHost('a.test'), 1);
    assert.equal(s.size, 1);
    s.delete('b.test/1');
    assert.equal(s.bytes, 0);
  });
}

test('DiskStore survives a restart; the index holds no HTML', async () => {
  const dir = scratch();
  const a = new DiskStore(dir, 1 << 20);
  await a.set('a.test/p', entry('<html>kept</html>'));
  const b = new DiskStore(dir, 1 << 20);
  assert.equal(b.size, 1);
  assert.equal(b.bytes, a.bytes);
  assert.equal((await b.get('a.test/p')).html, '<html>kept</html>');
  assert.deepEqual(Object.keys(b.map.get('a.test/p')), ['size']);
  assert.deepEqual(readdirSync(dir).length, 1); // no temp file left behind
});

test('DiskStore evicts the least recently used by bytes, also at start', async () => {
  const dir = scratch();
  const html = 'x'.repeat(100);
  const probe = new DiskStore(scratch(), 1 << 20);
  await probe.set('a.test/1', entry(html));
  const one = probe.bytes; // every key below has the same length
  const s = new DiskStore(dir, 3 * one);
  await s.set('a.test/1', entry(html));
  await s.set('a.test/2', entry(html));
  await s.get('a.test/1');
  await s.set('a.test/3', entry(html));
  await s.set('a.test/4', entry(html)); // over budget: /2 is least recently used
  assert.equal(await s.get('a.test/2'), undefined);
  assert.equal(existsSync(file(dir, 'a.test/2')), false);
  assert.equal(s.size, 3);
  // At start the oldest mtime goes first when the budget is smaller.
  const past = new Date(Date.now() - 60e3);
  utimesSync(file(dir, 'a.test/3'), past, past);
  const small = new DiskStore(dir, 2 * one);
  assert.equal(small.size, 2);
  assert.equal(existsSync(file(dir, 'a.test/3')), false);
});

test('DiskStore deletes corrupt entry files and leftover temp files at start', async () => {
  const dir = scratch();
  const s = new DiskStore(dir, 1 << 20);
  await s.set('a.test/ok', entry());
  const bad = 'f'.repeat(64);
  writeFileSync(join(dir, bad), 'not json\n<html>');
  const truncated = file(dir, 'a.test/cut');
  writeFileSync(truncated, JSON.stringify({ key: 'a.test/cut', size: 50 }) + '\n<html>');
  const misnamed = file(dir, 'a.test/other');
  writeFileSync(misnamed, JSON.stringify({ key: 'a.test/ok', size: 0 }) + '\n');
  writeFileSync(join(dir, `${bad}.123.tmp`), 'partial');
  writeFileSync(join(dir, 'unrelated.txt'), 'mine');
  const again = new DiskStore(dir, 1 << 20);
  assert.equal(again.size, 1);
  assert.deepEqual(
    readdirSync(dir).sort(),
    [file(dir, 'a.test/ok').slice(dir.length + 1), 'unrelated.txt'].sort(),
  );
});

test('an entry larger than the whole store is not kept', async () => {
  for (const s of [new Lru(100), new DiskStore(scratch(), 100)]) {
    await s.set('a.test/big', entry('x'.repeat(200)));
    assert.equal(s.size, 0);
    assert.equal(await s.get('a.test/big'), undefined);
  }
});

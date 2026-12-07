// Rendered pages, keyed host + path. Both stores have one interface: get(key)
// (may return a promise), set(key, entry) (may return a promise), delete(key),
// deleteHost(host), and `size` (entries) and `bytes` for health. Both are
// bounded by bytes and evict the least recently used entry first.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { join } from 'node:path';

class Bounded {
  constructor(maxBytes) {
    this.max = maxBytes;
    this.bytes = 0;
    this.map = new Map(); // key -> { size, ... }, oldest use first
  }
  get size() {
    return this.map.size;
  }
  touch(k) {
    const e = this.map.get(k);
    if (e) {
      this.map.delete(k);
      this.map.set(k, e);
    }
    return e;
  }
  add(k, e) {
    this.map.set(k, e);
    this.bytes += e.size;
    for (const old of this.map.keys()) {
      if (this.bytes <= this.max) break;
      this.delete(old);
    }
  }
  delete(k) {
    const e = this.map.get(k);
    if (e) {
      this.map.delete(k);
      this.bytes -= e.size;
    }
  }
  // Every entry of one host; returns how many.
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

// In memory: a restart empties it.
export class Lru extends Bounded {
  get(k) {
    return this.touch(k);
  }
  set(k, e) {
    this.delete(k);
    e.size = Buffer.byteLength(e.html) + 256;
    if (e.size <= this.max) this.add(k, e);
  }
}

const hash = key => createHash('sha256').update(key).digest('hex');
const ENTRY = /^[0-9a-f]{64}$/;
const TMP = /^[0-9a-f]{64}\..+\.tmp$/;
const NL = 10;

// On disk, surviving restarts: one file per entry in `dir`, named sha256(key),
// holding a JSON metadata line {key, status, headers, exp, ms, size} and then
// the HTML (`size` bytes). Only key and file size are held in memory; the
// index is rebuilt from the files at start, least recently used (mtime; a read
// touches it) first. Writes go to a temp file renamed into place, so a file is
// whole or absent; leftover temp files and entry files that do not check out
// are deleted at start. Other files in `dir` are left alone.
export class DiskStore extends Bounded {
  constructor(dir, maxBytes) {
    super(maxBytes);
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    const found = [];
    for (const name of fs.readdirSync(dir)) {
      if (!ENTRY.test(name) && !TMP.test(name)) continue;
      const meta = TMP.test(name) ? null : readMeta(join(dir, name), name);
      if (meta) found.push(meta);
      else fs.rmSync(join(dir, name), { force: true });
    }
    found.sort((a, b) => a.mtime - b.mtime);
    for (const { key, size } of found) this.add(key, { size });
  }
  file(key) {
    return join(this.dir, hash(key));
  }
  async get(key) {
    if (!this.touch(key)) return undefined;
    const file = this.file(key);
    try {
      const data = await fsp.readFile(file);
      const nl = data.indexOf(NL);
      const { status, headers, exp, ms } = JSON.parse(data.subarray(0, nl).toString());
      const t = new Date();
      fsp.utimes(file, t, t).catch(() => {});
      return { status, headers, exp, ms, html: data.subarray(nl + 1).toString() };
    } catch {
      this.delete(key);
      return undefined;
    }
  }
  async set(key, entry) {
    const html = Buffer.from(entry.html);
    const { status, headers, exp, ms } = entry;
    const meta = JSON.stringify({ key, status, headers, exp, ms, size: html.length });
    const data = Buffer.concat([Buffer.from(meta + '\n'), html]);
    if (data.length > this.max) return this.delete(key);
    const file = this.file(key);
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
    super.delete(key); // index only: the file is the one just written
    this.add(key, { size: data.length });
  }
  delete(key) {
    super.delete(key);
    fs.rmSync(this.file(key), { force: true });
  }
}

// {key, size, mtime} of an entry file whose metadata parses, names the file
// and matches its length; else null.
function readMeta(file, name) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
    const nl = head.indexOf(NL);
    if (nl < 0) return null;
    const { key, size } = JSON.parse(head.subarray(0, nl).toString());
    const st = fs.fstatSync(fd);
    if (hash(key) !== name || st.size !== nl + 1 + size) return null;
    return { key, size: st.size, mtime: st.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

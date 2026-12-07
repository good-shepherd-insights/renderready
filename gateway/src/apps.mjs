import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import { clearTimeout, setTimeout } from 'node:timers';

// Loads the site list. Accepts either the gateway's own map
//   { "<public host>": { host, port, tls?, servername?, hostHeader?, ca? } }
// or Accelerate's sites.json
//   { "customers": [{ hostname, origin: "scheme://host[:port]", renderReady,
//                     renderPolicy?: { keep: { "<status>": seconds }, stale_seconds }, ... }] }
// so one file can drive both services. From sites.json only renderReady
// sites are loaded: the gateway is the crawler path for those and nothing else.
// renderPolicy becomes `policy: { keep, staleS }`; without it the gateway's
// default policy applies.
export function parseApps(json) {
  if (!Array.isArray(json.customers)) return json;
  const apps = {};
  for (const c of json.customers) {
    if (!c.renderReady) continue;
    // host "cloudflare": rendered by the beacon-edge container, not this gateway.
    if ((c.host ?? 'server') !== 'server') continue;
    const u = new URL(c.origin);
    const tls = u.protocol === 'https:';
    apps[c.hostname.toLowerCase()] = {
      host: u.hostname,
      port: Number(u.port) || (tls ? 443 : 80),
      ...(tls ? { tls: true } : {}),
      ...(c.servername ? { servername: c.servername } : {}),
      ...(c.originHost ? { hostHeader: c.originHost } : {}),
      ...(c.renderPolicy
        ? { policy: { keep: c.renderPolicy.keep ?? {}, staleS: c.renderPolicy.stale_seconds ?? 0 } }
        : {}),
    };
  }
  return apps;
}

// The site list in `path`, reread whenever the file changes, so adding or
// removing a site needs no restart. fs.watchFile polls (stat every `interval`
// ms): unlike inotify it sees changes made through Docker volumes and bind
// mounts. A missing file is an empty list until it appears; a file that fails
// to read or parse keeps the previous list.
export function watchApps(
  path,
  { interval = 1000, log = o => console.log(JSON.stringify(o)) } = {},
) {
  let apps = {};
  let missing = false;
  const load = () => {
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT')
        return log({ msg: 'apps file unreadable, keeping list', path, error: err.message });
      if (!missing) log({ msg: 'apps file missing, empty list until it appears', path });
      missing = true;
      apps = {};
      return;
    }
    missing = false;
    try {
      const next = parseApps(JSON.parse(text));
      if (!next || typeof next !== 'object' || Array.isArray(next))
        throw new Error('not a site map');
      apps = next;
      log({ msg: 'apps loaded', path, apps: Object.keys(apps) });
    } catch (err) {
      log({ msg: 'apps file invalid, keeping list', path, error: err.message });
    }
  };
  load();
  // persistent: false, so the watcher alone never keeps the process alive.
  watchFile(path, { interval, persistent: false }, load);
  // The watcher takes its first stat up to an interval later, and a change
  // made before then becomes its baseline and is never reported: read once
  // more after that first stat.
  const settle = setTimeout(load, interval * 2);
  settle.unref();
  return {
    get: host => appFor(apps, host),
    hosts: () => Object.keys(apps),
    close: () => {
      clearTimeout(settle);
      unwatchFile(path, load);
    },
  };
}

// Own keys only: a Host such as "constructor" must not match Object.prototype.
export const appFor = (apps, host) => (Object.hasOwn(apps, host) ? apps[host] : undefined);

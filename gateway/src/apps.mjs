// Loads the site list. Accepts either the gateway's own map
//   { "<public host>": { host, port, tls?, servername?, hostHeader?, ca?, ttlS? } }
// or Accelerate's customers.json
//   { "customers": [{ hostname, origin: "scheme://host[:port]", renderReady, ... }] }
// so one file can drive both services. From customers.json only renderReady
// sites are loaded: the gateway is the crawler path for those and nothing else.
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
      ...(c.ttlS ? { ttlS: c.ttlS } : {}),
    };
  }
  return apps;
}

// Entry point: reads env + site list, starts renderer and gateway.
import { createRenderer } from 'renderready';
import { createGateway } from './gateway.mjs';
import { appFor, parseApps, watchApps } from './apps.mjs';
import { DiskStore, Lru } from './store.mjs';

const env = process.env;
const num = (k, d) => (env[k] === undefined ? d : Number(env[k]));
const MB = 1024 * 1024;
// APPS_JSON (the list inline, fixed) is for hosts with no file to mount, such
// as a Cloudflare Container; otherwise APPS_FILE, reread when it changes.
let sites;
if (env.APPS_JSON) {
  const apps = parseApps(JSON.parse(env.APPS_JSON));
  sites = { get: host => appFor(apps, host), hosts: () => Object.keys(apps) };
} else {
  sites = watchApps(env.APPS_FILE || '/config/apps.json');
}

const renderer = createRenderer({
  // No allowedDomains: the gateway 404s unlisted hosts and builds every render URL from a listed one.
  waitAfterLastRequest: num('WAIT_AFTER_LAST_REQUEST', 2000),
  pageLoadTimeout: num('PAGE_LOAD_TIMEOUT', 20000),
  recycleAfterRenders: num('RECYCLE_AFTER_RENDERS', 300),
  logLevel: env.LOG_LEVEL || 'warn',
  ...(env.CHROME_PATH ? { chromePath: env.CHROME_PATH } : {}),
  onFatal: err => {
    console.error('FATAL browser launch', err);
    process.exit(1);
  },
});
await renderer.start();

const { server } = createGateway({
  renderer,
  apps: sites.get,
  ...(env.CRAWLER_REGEX ? { crawlerRegex: env.CRAWLER_REGEX } : {}),
  // RENDER_STORE_DIR: rendered pages on disk, kept across restarts; else in memory.
  store: env.RENDER_STORE_DIR
    ? new DiskStore(env.RENDER_STORE_DIR, num('RENDER_STORE_MB', 2048) * MB)
    : new Lru(num('CACHE_MAX_MB', 64) * MB),
  defaultTtlS: num('CACHE_TTL_S', 6 * 3600),
  maxConcurrent: num('MAX_CONCURRENT_RENDERS', 2),
  maxQueue: num('MAX_QUEUE', 50),
  missesPerIpPerMin: num('MISSES_PER_IP_PER_MIN', 10),
  internalSecret: env.INTERNAL_SECRET,
  // RENDER_SCHEME / RENDER_PORT: render `http://<host>:<port><path>` instead of
  // the public `https://<host><path>`, e.g. for a site not yet behind its domain.
  renderUrl: (h, p) =>
    `${env.RENDER_SCHEME || 'https'}://${h}${env.RENDER_PORT ? `:${env.RENDER_PORT}` : ''}${p}`,
});
const port = num('PORT', 8610);
const host = env.HOST || '127.0.0.1';
server.listen(port, host, () =>
  console.log(JSON.stringify({ msg: 'listening', host, port, apps: sites.hosts() })),
);

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close();
    renderer.stop().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 10000).unref();
  });
}

// Starts the listeners and background work.
import { createApi } from './api/app.js';
import { createAdmin } from './admin/app.js';
import { createServer, listen, close } from './http/transport.js';
import { RateLimiter } from './http/ratelimit.js';
import { cleanup } from './services/cleanup.js';

// Serves the console under a path of the API port. The plain-HTTP port never does.
export function withConsole(base, admin, api) {
  return (req, res) => {
    const [path, ...query] = req.url.split('?');
    // The console's links are relative, so its address needs the trailing slash.
    if (path === base) return res.writeHead(308, { Location: [`${base}/`, ...query].join('?') }).end();
    if (!path.startsWith(`${base}/`)) return api(req, res);
    req.url = req.url.slice(base.length);
    admin(req, res);
  };
}

export async function startServer(ctx, { background = true } = {}) {
  const { config, log } = ctx;
  const limiter = new RateLimiter();
  const servers = [], ports = {};
  const open = async (name, handler, port, host, options) => {
    const server = createServer(config, handler, options);
    ports[name] = await listen(server, port, host);
    servers.push(server);
  };
  try {
    const api = createApi(ctx, { limiter }), admin = createAdmin(ctx, { limiter });
    if (config.consolePath) await open('api', withConsole(config.consolePath, admin, api), config.port, config.host);
    else {
      await open('api', api, config.port, config.host);
      await open('console', admin, config.consolePort, config.consoleHost);
    }
    if (config.allowHttp) await open('http', createApi(ctx, { plain: true, limiter }), config.httpPort, config.host, { plain: true });
  } catch (e) { await Promise.all(servers.map(s => close(s, 0))); throw e; }

  const timers = [];
  if (background) {
    const run = () => ctx.maintenance || cleanup(ctx).then(
      r => (r.uploads || r.tempFiles || r.orphans) && log.info('Cleanup removed abandoned data', r),
      error => log.error('Cleanup failed', { error }));
    timers.push(setInterval(run, config.cleanupIntervalMinutes * 60_000).unref());
    run();
  }
  const transport = config.tls ? 'TLS terminated here' : config.requireHttps ? 'behind a trusted proxy' : 'plain HTTP allowed';
  if (!config.requireHttps) log.warn('REQUIRE_HTTPS=false: passwords, keys and data may travel unencrypted. Use only for development and UAT.');
  log.info('Object Storage listening', { ports, console: config.consolePath || 'own port', transport, database: config.db.driver, plainHttp: config.allowHttp });
  return {
    ports,
    async stop() {
      timers.forEach(clearInterval);
      await Promise.all(servers.map(s => close(s)));
    }
  };
}

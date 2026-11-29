// The console and its admin API. Served only over TLS on its own port.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, forbidden, notFound, tooManyRequests, unauthorized } from '../errors.js';
import { safeEqual } from '../util.js';
import { RateLimiter } from '../http/ratelimit.js';
import { readJson, errorHandler } from '../http/common.js';
import { readSession, createSession, endSession } from '../services/sessions.js';
import * as users from '../services/users.js';
import { audit } from '../services/audit.js';
import { canWrite, isSuper, record, requireString } from './context.js';
import { accountRoutes } from './routes/account.js';
import { storageRoutes } from './routes/storage.js';
import { insightRoutes } from './routes/insights.js';
import { userRoutes } from './routes/users.js';
import { updateRoutes } from './routes/updates.js';

export const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');
// Browsers drop Secure cookies on plain HTTP, which only happens with REQUIRE_HTTPS=false.
export const cookieName = req => req.transport.secure ? '__Host-los_session' : 'los_session';
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; require-trusted-types-for 'script'; trusted-types 'none'";

const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(c => c.length === 2));
const sessionCookie = (req, value, maxAge) => `${cookieName(req)}=${value}; Path=/;${req.transport.secure ? ' Secure;' : ''} HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

export const sessionInfo = (ctx, user, session) => ({
  user: users.publicUser(user), csrfToken: session.csrf,
  permissions: { superadmin: isSuper(user), tenantWrite: canWrite(ctx, user, user.tenant_id), webUpdate: isSuper(user) && ctx.config.allowWebUpdate },
  settings: { authMethods: [...ctx.config.authMethods], passwordMinLength: ctx.config.passwordMinLength }
});

export function createAdmin(ctx, { limiter = new RateLimiter() } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
    });
    const started = Date.now();
    res.once('close', () => ctx.log.debug('console request', { method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started, userId: req.user?.id }));
    if (req.path === '/api/v1/health') return res.json({ ok: true, service: 'object-storage-console' });
    if (ctx.config.requireHttps && !req.transport.secure) return next(forbidden('The console requires HTTPS. Behind a proxy, add it to TRUSTED_PROXIES and send X-Forwarded-Proto: https.', 'HttpsRequired'));
    const wait = limiter.take(`console:${req.transport.ip}`, 1200);
    next(wait ? tooManyRequests(wait) : undefined);
  });

  const api = express.Router();
  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  // Browsers send Origin on cross-site requests; anything but this console is refused.
  api.use((req, _res, next) => {
    if (['GET', 'HEAD'].includes(req.method)) return next();
    const origin = req.headers.origin;
    // With REQUIRE_HTTPS=false a proxy may terminate TLS without saying so, so the
    // browser's origin can use either scheme. The host must still match.
    const schemes = req.transport.secure ? ['https'] : ctx.config.requireHttps ? [] : ['http', 'https'];
    const allowed = ctx.config.consolePublicUrl ? [new URL(ctx.config.consolePublicUrl).origin] : schemes.map(scheme => `${scheme}://${req.headers.host}`);
    if ((origin !== undefined && !allowed.includes(origin)) || req.headers['sec-fetch-site'] === 'cross-site') return next(forbidden('Cross-site request refused', 'BadOrigin'));
    if (ctx.maintenance && !/^\/(login|logout|updates)/.test(req.path)) return next(new AppError(503, 'Maintenance', 'The service is being updated; try again shortly'));
    next();
  });

  api.post('/login', async (req, res) => {
    const wait = limiter.take(`login:${req.transport.ip}`, ctx.config.loginRatePerMinute);
    if (wait) throw tooManyRequests(wait);
    // A JSON content type cannot be sent cross-site without a preflight.
    if (!req.is('application/json')) throw new AppError(415, 'UnsupportedMediaType', 'Send JSON');
    const input = await readJson(req, res, { limit: 4096 });
    const username = requireString(input.username, 'username').slice(0, 64).toLowerCase();
    let user;
    try { user = await users.signIn(ctx, input); }
    catch (e) {
      if (e.code === 'LoginFailed') {
        const found = await users.findUser(ctx, username);
        await audit(ctx, { id: found?.id, username, ip: req.transport.ip }, 'auth.login', { tenantId: found?.tenant_id, outcome: 'failure' });
      }
      throw e;
    }
    const previous = cookies(req)[cookieName(req)];
    if (previous) { const old = await readSession(ctx, previous); if (old) await endSession(ctx, old.session.id); }
    const { token, session } = await createSession(ctx, user, { ip: req.transport.ip, userAgent: req.headers['user-agent'] });
    req.user = user;
    await record(ctx, req, 'auth.login', { tenantId: user.tenant_id });
    res.set('Set-Cookie', sessionCookie(req, token, ctx.config.sessionMaxHours * 3600)).json(sessionInfo(ctx, user, session));
  });

  // Everything below needs a session; changes also need its CSRF token.
  api.use(async (req, _res, next) => {
    const found = await readSession(ctx, cookies(req)[cookieName(req)]);
    if (!found) throw unauthorized('Sign in to continue', 'NotSignedIn');
    req.user = found.user; req.session = found.session;
    if (!['GET', 'HEAD'].includes(req.method) && !safeEqual(req.headers['x-csrf-token'] || '', found.session.csrf)) throw forbidden('The request is missing a valid CSRF token. Reload the page.', 'BadCsrfToken');
    next();
  });

  api.get('/session', (req, res) => res.json(sessionInfo(ctx, req.user, req.session)));
  api.post('/logout', async (req, res) => {
    await endSession(ctx, req.session.id);
    await record(ctx, req, 'auth.logout', { tenantId: req.user.tenant_id });
    res.set('Set-Cookie', sessionCookie(req, '', 0)).status(204).end();
  });

  // JSON bodies, except object uploads which stream.
  api.use(async (req, res, next) => {
    if (['GET', 'HEAD', 'PUT'].includes(req.method)) return next();
    req.body = await readJson(req, res, { limit: 64 * 1024 });
    next();
  });

  // A one-time initial password only allows choosing a new one.
  const account = express.Router();
  accountRoutes(account, ctx);
  api.use(account);
  api.use((req, _res, next) => next(req.user.must_change_password ? forbidden('Change your initial password first', 'PasswordChangeRequired') : undefined));

  storageRoutes(api, ctx);
  insightRoutes(api, ctx);
  userRoutes(api, ctx);
  updateRoutes(api, ctx);
  api.use((_req, _res, next) => next(notFound('Route', 'NoSuchRoute')));

  app.use('/api/admin/v1', api);
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', redirect: false, setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));
  app.use((_req, _res, next) => next(notFound('Page', 'NoSuchRoute')));
  app.use(errorHandler(ctx));
  return app;
}

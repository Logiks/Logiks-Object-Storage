// Public links: a URL that downloads one object without an access key, until it
// expires (if ever) or is revoked. It follows the object's name, so replacing the
// content keeps the link, and deleting the object removes it.
import { badRequest, forbidden, notFound } from '../errors.js';
import { newId, now, randomString, sha256 } from '../util.js';
import { context, seal, unseal } from '../crypto/keyring.js';
import { lockScope } from './quotas.js';
import { head, validateKey } from './objects.js';

export const TOKEN = /^[A-Za-z0-9]{32}$/;
const aad = link => context('public-link', link.tenant_id, link.app_id, link.id);
const noSuchLink = () => notFound('Link', 'NoSuchLink');

export const linkStatus = (link, at = now()) => link.expires_at && link.expires_at <= at ? 'expired' : 'active';

export function requireLinksAllowed(ctx, app) {
  if (!ctx.config.allowPublicLinks) throw forbidden('Public links are switched off on this server (ALLOW_PUBLIC_LINKS)', 'PublicLinksDisabled');
  // A public link would hand out plaintext, which such an application has ruled out.
  if (app.encrypt_responses) throw forbidden('This application encrypts responses, so its files cannot have public links', 'PublicLinksDisabled');
}

// expiresIn (seconds) or expiresAt (date and time); neither means no expiry.
function expiry({ expiresIn, expiresAt }) {
  const given = value => value !== undefined && value !== null && value !== '';
  if (given(expiresIn) && given(expiresAt)) throw badRequest('Give expiresIn or expiresAt, not both');
  let time = null;
  if (given(expiresIn)) {
    if (!Number.isSafeInteger(expiresIn) || expiresIn < 1) throw badRequest('expiresIn must be a whole number of seconds, 1 or more');
    time = new Date(Date.now() + expiresIn * 1000);
  } else if (given(expiresAt)) time = new Date(expiresAt);
  if (!time) return null;
  // Years beyond 9999 would not sort correctly as text.
  if (Number.isNaN(time.getTime()) || time.getUTCFullYear() > 9999) throw badRequest('The expiry is not a valid date and time');
  if (time <= new Date()) throw badRequest('The expiry must be in the future');
  return time.toISOString();
}

export async function createLink(ctx, app, bucket, key, input, createdBy) {
  requireLinksAllowed(ctx, app);
  validateKey(key);
  const token = randomString(32), expiresAt = expiry(input);
  const link = { id: newId(), tenant_id: bucket.tenant_id, app_id: bucket.app_id, bucket_id: bucket.id, key, token_hash: sha256(token), expires_at: expiresAt, created_by: createdBy, created_at: now() };
  await ctx.db.tx(async q => {
    const { tenant } = await lockScope(q, bucket.tenant_id, bucket.app_id);
    // Checked under the lock, so a link can never outlive its object.
    await head(ctx, bucket, key, q);
    link.token_sealed = seal(ctx.keyring.tenantKey(tenant), Buffer.from(token), aad(link));
    await q.insert('public_links', { ...link, key: Buffer.from(key) });
  });
  return { link, token };
}

export const linkToken = (ctx, tenant, link) => unseal(ctx.keyring.tenantKey(tenant), link.token_sealed, aad(link)).toString();

export async function getLink(ctx, id) {
  const link = await ctx.db.get('SELECT * FROM public_links WHERE id=?', [String(id)]);
  if (!link) throw noSuchLink();
  return link;
}

export function listLinks(ctx, bucket, key) {
  const params = [bucket.id];
  if (key !== undefined) params.push(Buffer.from(validateKey(key)));
  return ctx.db.all(`SELECT * FROM public_links WHERE bucket_id=?${key === undefined ? '' : ' AND `key`=?'} ORDER BY created_at DESC LIMIT 1000`, params);
}

export const deleteLink = (ctx, link) => ctx.db.run('DELETE FROM public_links WHERE id=?', [link.id]);

// Everything needed to serve a token, or "not found": a visitor learns nothing else.
export async function resolveLink(ctx, token) {
  const link = ctx.config.allowPublicLinks && TOKEN.test(token) ? await ctx.db.get('SELECT * FROM public_links WHERE token_hash=?', [sha256(token)]) : null;
  if (!link || linkStatus(link) !== 'active') throw noSuchLink();
  const tenant = await ctx.db.get('SELECT * FROM tenants WHERE id=?', [link.tenant_id]);
  const app = await ctx.db.get('SELECT * FROM applications WHERE id=? AND tenant_id=?', [link.app_id, link.tenant_id]);
  const bucket = await ctx.db.get('SELECT * FROM buckets WHERE id=? AND app_id=?', [link.bucket_id, link.app_id]);
  if (tenant?.status !== 'active' || app?.status !== 'active' || app.encrypt_responses || !bucket) throw noSuchLink();
  return { link, tenant, app, bucket };
}

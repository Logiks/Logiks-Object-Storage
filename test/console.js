// A signed-in console session for tests.
import { request } from './http.js';
import { createUser, changePassword, getUser } from '../src/services/users.js';

export const PASSWORD = 'correct-horse-battery-staple';
export const API = '/api/admin/v1';

export function browser(t) {
  const base = `https://localhost:${t.server.ports.console}`;
  const session = { cookie: '', csrf: '' };
  const call = async (method, target, { body, headers = {}, raw } = {}) => {
    const all = { ...(session.cookie && { cookie: session.cookie }), ...(session.csrf && !['GET', 'HEAD'].includes(method) && { 'x-csrf-token': session.csrf }), ...(body !== undefined && !raw && { 'content-type': 'application/json' }), ...headers };
    const res = await request({ base, ca: t.ca }, method, target.startsWith('/api') ? target : API + target, { headers: all, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
    const set = res.headers['set-cookie']?.[0];
    if (set) session.cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    if (res.json?.csrfToken) session.csrf = res.json.csrfToken;
    return res;
  };
  return {
    base, session, call,
    login: (username, password = PASSWORD, code) => call('POST', '/login', { body: { username, password, code } }),
    get: target => call('GET', target), post: (target, body = {}) => call('POST', target, { body }),
    patch: (target, body) => call('PATCH', target, { body }), delete: (target, body = {}) => call('DELETE', target, { body })
  };
}

// Creates a user whose initial password has already been replaced, signed in.
export async function signedIn(t, username, { role = 'superadmin', tenantId } = {}) {
  const { user, password } = await createUser(t.ctx, { username, role, tenant_id: tenantId });
  await changePassword(t.ctx, user, { currentPassword: password, newPassword: PASSWORD }, '');
  const b = browser(t);
  const res = await b.login(username);
  if (res.status !== 200) throw new Error(`Sign-in failed: ${res.text}`);
  b.user = await getUser(t.ctx, user.id);
  return b;
}

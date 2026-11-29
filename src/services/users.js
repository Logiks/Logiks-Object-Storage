// Console users, sign-in with lockout, one-time initial passwords and TOTP.
import crypto from 'node:crypto';
import { AppError, badRequest, conflict, notFound, unauthorized } from '../errors.js';
import { newId, now } from '../util.js';
import { context, seal, unseal } from '../crypto/keyring.js';
import { hashPassword, verifyPassword, validatePassword, generatePassword } from './passwords.js';
import { base32, matchTotp, otpauthUri } from './totp.js';
import * as v from './validate.js';

export const ROLES = ['superadmin', 'tenantadmin'];
const later = (ms, from = Date.now()) => new Date(from + ms).toISOString();

export async function getUser(ctx, id) {
  const user = await ctx.db.get('SELECT * FROM users WHERE id=?', [id]);
  if (!user) throw notFound('User', 'NoSuchUser');
  return user;
}
export const findUser = (ctx, username) => ctx.db.get('SELECT * FROM users WHERE username=?', [String(username || '').trim().toLowerCase()]);

// What may be shown about a user.
export const publicUser = u => ({
  id: u.id, username: u.username, displayName: u.display_name, role: u.role, tenantId: u.tenant_id, status: u.status,
  totpEnabled: Boolean(u.totp_enabled), mustChangePassword: Boolean(u.must_change_password),
  locked: Boolean(u.locked_until && u.locked_until > now()), lockedUntil: u.locked_until,
  lastLoginAt: u.last_login_at, passwordChangedAt: u.password_changed_at, createdAt: u.created_at
});

async function initialPassword(ctx) {
  const password = generatePassword(ctx.config.passwordMinLength);
  return {
    password,
    columns: {
      password_hash: await hashPassword(password), must_change_password: 1, initial_used_at: null,
      initial_expires_at: later(ctx.config.initialPasswordHours * 3600_000), failed_attempts: 0, locked_until: null
    }
  };
}

// Creates a user with a one-time initial password, which is returned once.
export async function createUser(ctx, input) {
  const username = String(input.username || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._@-]{2,63}$/.test(username)) throw badRequest('Usernames are 3 to 64 characters: letters, digits, dot, underscore, hyphen or @');
  const role = v.choice(input.role, 'role', ROLES);
  let tenantId = null;
  if (role === 'tenantadmin') {
    tenantId = v.text(input.tenant_id, 'tenant_id');
    if (!await ctx.db.get('SELECT id FROM tenants WHERE id=?', [tenantId])) throw notFound('Tenant', 'NoSuchTenant');
  }
  const initial = await initialPassword(ctx), at = now(), id = newId();
  const row = {
    id, username, display_name: v.text(input.display_name || username, 'display_name'), role, tenant_id: tenantId, status: 'active',
    totp_enabled: 0, totp_sealed: null, totp_last_step: null, last_login_at: null, password_changed_at: null,
    ...initial.columns, created_at: at, updated_at: at
  };
  try { await ctx.db.insert('users', row); }
  catch (e) { if (e.duplicate) throw conflict('That username is taken'); throw e; }
  return { user: await getUser(ctx, id), password: initial.password };
}

const endSessions = (q, userId, except = '') => q.run('DELETE FROM sessions WHERE user_id=? AND id<>?', [userId, except]);

export async function resetPassword(ctx, user, { resetTotp = false } = {}) {
  const initial = await initialPassword(ctx);
  const changes = { ...initial.columns, ...(resetTotp && { totp_enabled: 0, totp_sealed: null, totp_last_step: null }), updated_at: now() };
  await v.update(ctx.db, 'users', user.id, changes);
  await endSessions(ctx.db, user.id);
  return initial.password;
}

// Refuses changes that would leave no active superadmin.
async function keepASuperadmin(q, user) {
  if (user.role !== 'superadmin' || user.status !== 'active') return;
  const others = await q.all("SELECT id FROM users WHERE role='superadmin' AND status='active' AND id<>?" + q.lock, [user.id]);
  if (!others.length) throw conflict('There must be at least one active superadmin', 'LastSuperadmin');
}

export async function updateUser(ctx, user, input) {
  const changes = {};
  if (input.display_name !== undefined) changes.display_name = v.text(input.display_name, 'display_name');
  if (input.status !== undefined) changes.status = v.choice(input.status, 'status', ['active', 'disabled']);
  if (input.unlock === true) Object.assign(changes, { failed_attempts: 0, locked_until: null });
  await ctx.db.tx(async q => {
    if (changes.status === 'disabled') { await keepASuperadmin(q, user); await endSessions(q, user.id); }
    await v.update(q, 'users', user.id, { ...changes, updated_at: now() });
  });
  return getUser(ctx, user.id);
}

export async function deleteUser(ctx, user) {
  await ctx.db.tx(async q => {
    await keepASuperadmin(q, user);
    await endSessions(q, user.id);
    await q.run('DELETE FROM users WHERE id=?', [user.id]);
  });
}

// The same answer for every failure, so accounts cannot be probed.
const failed = () => unauthorized('Sign-in failed. Check your details. An account is locked for a while after repeated failures.', 'LoginFailed');
let decoy;

// Counts the attempt before checking it, so parallel guesses cannot beat the lock.
async function claimAttempt(ctx, id) {
  return ctx.db.tx(async q => {
    const user = await q.get('SELECT * FROM users WHERE id=?' + q.lock, [id]);
    if (!user || user.status !== 'active' || (user.locked_until && user.locked_until > now())) return null;
    // A lock that has run out starts a fresh count.
    const attempts = (user.locked_until ? 0 : user.failed_attempts) + 1;
    const lock = attempts >= ctx.config.loginMaxAttempts ? later(ctx.config.lockoutMinutes * 60_000) : null;
    await q.run('UPDATE users SET failed_attempts=?, locked_until=? WHERE id=?', [attempts, lock, id]);
    return user;
  });
}

const totpAad = user => context('totp', user.id);
export const totpSecret = (ctx, user) => unseal(ctx.systemKey, user.totp_sealed, totpAad(user));

async function useTotp(ctx, user, code) {
  const step = matchTotp(totpSecret(ctx, user), code, user.totp_last_step);
  if (step === null) return false;
  const { changes } = await ctx.db.run('UPDATE users SET totp_last_step=? WHERE id=? AND (totp_last_step IS NULL OR totp_last_step<?)', [step, user.id, step]);
  return changes === 1;
}

const succeeded = (ctx, id) => ctx.db.run('UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=?', [id]);

export async function signIn(ctx, { username, password, code }) {
  const found = await findUser(ctx, username);
  const user = found && await claimAttempt(ctx, found.id);
  if (!user) {
    decoy ??= await hashPassword(generatePassword());
    await verifyPassword(String(password || ''), decoy);
    throw failed();
  }
  if (!await verifyPassword(String(password || ''), user.password_hash)) throw failed();
  if (user.tenant_id && !await ctx.db.get("SELECT id FROM tenants WHERE id=? AND status='active'", [user.tenant_id])) throw failed();
  if (user.must_change_password && (user.initial_used_at || (user.initial_expires_at && user.initial_expires_at < now()))) throw failed();
  if (user.totp_enabled) {
    if (!code) {
      // Asking for the code is not a failed attempt.
      await ctx.db.run('UPDATE users SET failed_attempts=?, locked_until=? WHERE id=?', [user.failed_attempts, user.locked_until, user.id]);
      throw unauthorized('Enter the code from your authenticator app', 'TotpRequired');
    }
    if (!await useTotp(ctx, user, code)) throw failed();
  }
  const at = now();
  if (user.must_change_password) {
    const { changes } = await ctx.db.run('UPDATE users SET initial_used_at=? WHERE id=? AND initial_used_at IS NULL', [at, user.id]);
    if (changes !== 1) throw failed();
  }
  await succeeded(ctx, user.id);
  await ctx.db.run('UPDATE users SET last_login_at=? WHERE id=?', [at, user.id]);
  return getUser(ctx, user.id);
}

// Re-checks the password before a sensitive action. Wrong guesses count towards the lock.
export async function confirmPassword(ctx, user, password) {
  const current = await claimAttempt(ctx, user.id);
  if (!current || !await verifyPassword(String(password || ''), current.password_hash)) throw new AppError(403, 'WrongPassword', 'The password is not correct');
  await succeeded(ctx, user.id);
}

export async function changePassword(ctx, user, { currentPassword, newPassword }, sessionId) {
  await confirmPassword(ctx, user, currentPassword);
  validatePassword(ctx.config, newPassword, user.username);
  if (newPassword === currentPassword) throw badRequest('Choose a password you have not just been using', 'WeakPassword');
  await v.update(ctx.db, 'users', user.id, { password_hash: await hashPassword(newPassword), must_change_password: 0, initial_expires_at: null, initial_used_at: null, password_changed_at: now(), updated_at: now() });
  await endSessions(ctx.db, user.id, sessionId);
}

// Stores a new secret that takes effect once a code from it has been confirmed.
export async function setupTotp(ctx, user, password) {
  await confirmPassword(ctx, user, password);
  if (user.totp_enabled) throw conflict('Two-factor sign-in is already on');
  const secret = crypto.randomBytes(20);
  await v.update(ctx.db, 'users', user.id, { totp_sealed: seal(ctx.systemKey, secret, totpAad(user)), totp_last_step: null });
  return { secret: base32(secret), uri: otpauthUri(secret, user.username) };
}

export async function confirmTotp(ctx, user, code) {
  if (user.totp_enabled || !user.totp_sealed) throw badRequest('Start two-factor setup first');
  if (!await useTotp(ctx, user, code)) throw badRequest('That code is not correct', 'WrongCode');
  await v.update(ctx.db, 'users', user.id, { totp_enabled: 1, updated_at: now() });
}

export async function disableTotp(ctx, user, { password, code }) {
  await confirmPassword(ctx, user, password);
  if (!user.totp_enabled) throw badRequest('Two-factor sign-in is not on');
  if (!await useTotp(ctx, user, code)) throw badRequest('That code is not correct', 'WrongCode');
  await v.update(ctx.db, 'users', user.id, { totp_enabled: 0, totp_sealed: null, totp_last_step: null, updated_at: now() });
}

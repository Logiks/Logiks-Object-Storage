// Users, the audit log and system information.
import { h } from '../dom.js';
import { api, query, state, BASE } from '../api.js';
import { page, card, table, filteredTable, field, formDialog, confirmDialog, secretDialog, badge, statusBadge, facts, toast, values } from '../ui.js';
import { dateTime, number } from '../format.js';

export async function users({ query: params, reload }) {
  const isSuper = state.session.permissions.superadmin;
  const [{ users }, tenants] = await Promise.all([api('GET', '/users'), isSuper ? api('GET', '/tenants').then(r => r.tenants) : []]);
  const handOver = (username, password) => queueMicrotask(() => secretDialog('One-time initial password', `Give this to ${username} privately. It works for one sign-in and is not shown again.`, [['Initial password', password]], reload));
  const create = () => {
    const tenantField = isSuper ? field({ name: 'tenant_id', label: 'Tenant', type: 'select', options: [['', 'Choose a tenant'], ...tenants.map(t => [t.id, t.name])], hint: 'For tenant administrators' }) : null;
    formDialog('New user', [
      field({ name: 'username', label: 'Username', autocomplete: 'off' }), field({ name: 'display_name', label: 'Display name' }),
      field({ name: 'role', label: 'Role', type: 'select', options: isSuper ? [['tenantadmin', 'Tenant administrator'], ['superadmin', 'Superadmin']] : [['tenantadmin', 'Tenant administrator']] }),
      tenantField
    ], 'Create user', async data => { const r = await api('POST', '/users', data); handOver(r.user.username, r.initialPassword); });
  };
  const reset = u => confirmDialog({
    title: 'Reset password', message: `${u.username} is signed out and needs a new initial password.`, expect: u.username, action: 'Reset password',
    fields: u.totpEnabled ? [{ name: 'resetTotp', label: 'Also remove two-factor sign-in', type: 'checkbox' }] : [],
    onConfirm: async data => { const r = await api('POST', `/users/${u.id}/reset-password`, data); handOver(u.username, r.initialPassword); }
  });
  const change = async (u, body, message) => { try { await api('PATCH', `/users/${u.id}`, body); toast(message); reload(); } catch (e) { toast(e.message, 'error'); } };
  const disable = u => confirmDialog({
    title: 'Disable user', message: 'The user is signed out and cannot sign in.', expect: u.username, action: 'Disable',
    onConfirm: async () => { await api('PATCH', `/users/${u.id}`, { status: 'disabled' }); toast('User disabled'); reload(); }
  });
  const remove = u => confirmDialog({ title: 'Delete user', message: 'The account is removed. Audit entries remain.', expect: u.username, onConfirm: async ({ confirm }) => { await api('DELETE', `/users/${u.id}`, { confirm }); toast('User deleted'); reload(); } });
  return page('Users', h('button', { type: 'button', class: 'primary', onclick: create }, 'New user'),
    filteredTable([
      { label: 'Username', value: u => u.username },
      { label: 'Name', value: u => u.displayName },
      { label: 'Role', value: u => u.role, render: u => u.role === 'superadmin' ? 'Superadmin' : `Tenant admin: ${u.tenantName}` },
      { label: 'Status', value: u => u.status, render: u => [statusBadge(u.status), ' ', u.locked && badge('locked', 'warning'), ' ', u.mustChangePassword && badge('initial password'), ' ', u.totpEnabled && badge('2FA', 'good')] },
      { label: 'Last sign-in', value: u => u.lastLoginAt, render: u => dateTime(u.lastLoginAt), nowrap: true },
      { label: 'Actions', render: u => u.id === state.session.user.id ? h('a', { href: '#/account' }, 'My account') : h('div', { class: 'actions' },
        u.locked && h('button', { type: 'button', onclick: () => change(u, { unlock: true }, 'Unlocked') }, 'Unlock'),
        h('button', { type: 'button', onclick: () => reset(u) }, 'Reset password'),
        u.status === 'active' ? h('button', { type: 'button', onclick: () => disable(u) }, 'Disable') : h('button', { type: 'button', onclick: () => change(u, { status: 'active' }, 'User enabled') }, 'Enable'),
        h('button', { type: 'button', class: 'danger', onclick: () => remove(u) }, 'Delete')) }
    ], users, { initial: params.q }));
}

export async function audit({ query: params }) {
  const tenants = state.session.permissions.superadmin ? (await api('GET', '/tenants')).tenants : null;
  const holder = h('div', {});
  const exportLink = h('a', { class: 'button', download: '' }, 'Export CSV');
  const filters = h('form', { class: 'filters', onsubmit: e => { e.preventDefault(); load().catch(err => toast(err.message, 'error')); } },
    field({ name: 'q', label: 'Contains', type: 'search', value: params.q }),
    field({ name: 'actor', label: 'Actor (exact)', value: params.actor }),
    field({ name: 'action', label: 'Action', type: 'select', value: params.action || '', options: [['', 'All actions'], ['auth.', 'Sign-ins and sign-outs'], ['secret.', 'Secret reveals'], ['export.', 'Exports'], ['account.', 'Account changes'], ['user.', 'User administration'], ['tenant.', 'Tenants'], ['application.', 'Applications'], ['bucket.', 'Buckets'], ['object.', 'Objects'], ['link.', 'Public links'], ['key.', 'Access keys'], ['update.', 'Updates']] }),
    field({ name: 'outcome', label: 'Outcome', type: 'select', value: params.outcome || '', options: [['', 'Any'], ['success', 'Success'], ['failure', 'Failure']] }),
    tenants && field({ name: 'tenant', label: 'Tenant', type: 'select', value: params.tenant || '', options: [['', 'All tenants'], ...tenants.map(t => [t.id, t.name])] }),
    field({ name: 'from', label: 'From', type: 'date', value: params.from }), field({ name: 'to', label: 'To', type: 'date', value: params.to }),
    h('button', { type: 'submit', class: 'primary' }, 'Apply'));
  let entries = [];
  async function load(before) {
    const q = values(filters);
    const data = await api('GET', `/audit${query({ ...q, before })}`);
    entries = before ? entries.concat(data.entries) : data.entries;
    exportLink.href = `${BASE}/audit${query({ ...q, format: 'csv' })}`;
    holder.replaceChildren(table([
      { label: 'Time', value: e => e.at, render: e => dateTime(e.at), nowrap: true },
      { label: 'Actor', value: e => e.actor }, { label: 'Tenant', value: e => e.tenant }, { label: 'Action', value: e => e.action },
      { label: 'Target', value: e => e.target }, { label: 'Outcome', value: e => e.outcome, render: e => statusBadge(e.outcome) },
      { label: 'Address', value: e => e.ip }, { label: 'Detail', value: e => e.detail, render: e => h('span', { class: 'mono' }, e.detail || '') }
    ], entries, { empty: 'No entries match' }),
    data.next ? h('p', {}, h('button', { type: 'button', onclick: () => load(data.next).catch(e => toast(e.message, 'error')) }, 'Load older entries')) : '');
  }
  await load();
  return page('Audit log', exportLink, filters, holder);
}

export async function system() {
  const { sections } = await api('GET', '/system');
  const show = value => typeof value === 'boolean' ? (value ? 'Yes' : 'No') : typeof value === 'number' && value > 99999 ? number(value) : String(value);
  return page('System info', null, h('div', { class: 'columns' }, sections.map(s => card(s.title, facts(Object.entries(s.items).map(([k, v]) => [k, show(v)]))))));
}

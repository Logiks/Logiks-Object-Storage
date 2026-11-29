import { h } from '../dom.js';
import { api, query, state } from '../api.js';
import { page, filteredTable, field, formDialog, confirmDialog, secretDialog, statusBadge, toast } from '../ui.js';
import { dateTime, date } from '../format.js';
import { applicationOptions } from './shared.js';

export async function keys({ query: params, reload }) {
  const [{ keys }, apps] = await Promise.all([api('GET', `/keys${query({ app: params.app })}`), applicationOptions()]);
  const methods = state.session.settings.authMethods;
  const create = () => formDialog('New access key', [
    field({ name: 'app_id', label: 'Application', type: 'select', options: apps.writable, value: params.app }),
    field({ name: 'name', label: 'Name', hint: 'Where the key will be used' }),
    field({ name: 'auth_type', label: 'Authentication', type: 'select', options: [['hmac', 'Signed requests (HMAC): the secret is never sent'], ['bearer', 'Bearer token: simplest, sends the secret']].filter(([v]) => methods.includes(v)) }),
    field({ name: 'permission', label: 'Permission', type: 'select', options: [['rw', 'Read and write'], ['ro', 'Read only']] }),
    field({ name: 'buckets', label: 'Limit to buckets', placeholder: 'All buckets', hint: 'Bucket names separated by commas' }),
    field({ name: 'expires_at', label: 'Expires', type: 'datetime-local', hint: 'Leave empty for no expiry' })
  ], 'Create key', async data => {
    const result = await api('POST', '/keys', {
      ...data, buckets: data.buckets.split(',').map(s => s.trim()).filter(Boolean), expires_at: data.expires_at ? new Date(data.expires_at).toISOString() : null
    });
    const entries = result.bearerToken ? [['Bearer token (Authorization: Bearer …)', result.bearerToken]] : [['Key ID', result.key.id], ['Secret', result.secret]];
    queueMicrotask(() => secretDialog('Access key created', 'This secret is shown only once. Copy it now; it cannot be shown again.', entries, reload));
  });
  const destroy = (key, verb) => confirmDialog({
    title: `${verb} access key`, expect: key.name, action: verb,
    message: verb === 'Revoke' ? 'Requests using this key will be refused immediately. This cannot be undone.' : 'The revoked key is removed from the list.',
    onConfirm: async ({ confirm }) => {
      await api(verb === 'Revoke' ? 'POST' : 'DELETE', `/keys/${key.id}${verb === 'Revoke' ? '/revoke' : ''}`, { confirm });
      toast(`Key ${verb === 'Revoke' ? 'revoked' : 'deleted'}`); reload();
    }
  });
  return page('Access keys', apps.writable.length > 0 && h('button', { type: 'button', class: 'primary', onclick: create }, 'New access key'),
    params.app && h('p', {}, 'Showing one application. ', h('a', { href: '#/keys' }, 'Show all')),
    filteredTable([
      { label: 'Name', value: k => k.name },
      { label: 'Key ID', value: k => k.id, render: k => h('code', {}, k.id) },
      { label: 'Application', value: k => k.appName, render: k => h('a', { href: `#/applications/${k.appId}` }, k.appName) },
      { label: 'Access', value: k => `${k.authType} ${k.permission}`, render: k => `${k.authType === 'hmac' ? 'Signed' : 'Bearer'} · ${k.permission === 'rw' ? 'read/write' : 'read-only'} · ${k.buckets ? k.buckets.join(', ') : 'all buckets'}` },
      { label: 'Status', value: k => k.status, render: k => statusBadge(k.status) },
      { label: 'Expires', value: k => k.expiresAt, render: k => k.expiresAt ? date(k.expiresAt) : 'Never', nowrap: true },
      { label: 'Last used', value: k => k.lastUsedAt, render: k => k.lastUsedAt ? `${dateTime(k.lastUsedAt)} from ${k.lastUsedIp}` : 'Never' },
      { label: 'Actions', render: k => k.canWrite && (k.status === 'revoked' || k.status === 'expired'
        ? h('div', { class: 'actions' }, k.status === 'expired' && h('button', { type: 'button', class: 'danger', onclick: () => destroy(k, 'Revoke') }, 'Revoke'), h('button', { type: 'button', class: 'danger', onclick: () => destroy(k, 'Delete') }, 'Delete'))
        : h('button', { type: 'button', class: 'danger', onclick: () => destroy(k, 'Revoke') }, 'Revoke')) }
    ], keys, { empty: 'No access keys yet' }));
}

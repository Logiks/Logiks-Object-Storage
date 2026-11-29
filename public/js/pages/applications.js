import { h } from '../dom.js';
import { api, state } from '../api.js';
import { page, card, filteredTable, field, form, formDialog, confirmDialog, secretDialog, copyable, statusBadge, badge, meter, toast } from '../ui.js';
import { bytes, number } from '../format.js';
import { quotaFields, quotaValues } from './shared.js';

const toggles = (a = {}) => [
  field({ name: 'encrypt_responses', label: 'Encrypt responses', type: 'checkbox', value: a.encrypt_responses, hint: 'Downloads through the API are encrypted with a key only this application holds. Requests that do not ask for it (the header x-los-response-encryption: v1) are refused with an error.' }),
  field({ name: 'allow_http', label: 'Allow plain HTTP', type: 'checkbox', value: a.allow_http, hint: 'Accept this application’s signed requests on the unencrypted port, if the server has ALLOW_HTTP=true. Data travels in the clear. Bearer keys are never accepted there.' })
];

export async function applications({ reload }) {
  const [{ applications }, { tenants }] = await Promise.all([api('GET', '/applications'), api('GET', '/tenants')]);
  const permissions = state.session.permissions;
  const canCreate = (!permissions.superadmin || permissions.tenantWrite) && tenants.length > 0;
  const add = canCreate && h('button', {
    type: 'button', class: 'primary',
    onclick: () => formDialog('New application', [
      permissions.superadmin ? field({ name: 'tenant_id', label: 'Tenant', type: 'select', options: tenants.map(t => [t.id, t.name]) }) : null,
      field({ name: 'name', label: 'Name' }), field({ name: 'description', label: 'Description' }), toggles()
    ], 'Create application', async data => {
      const created = await api('POST', '/applications', { ...data, tenant_id: data.tenant_id || state.session.user.tenantId });
      toast('Application created'); location.hash = `#/applications/${created.id}`;
    })
  }, 'New application');
  return page('Applications', add, filteredTable([
    { label: 'Name', value: a => a.name, render: a => h('a', { href: `#/applications/${a.id}` }, a.name) },
    { label: 'Tenant', value: a => a.tenantName },
    { label: 'Status', value: a => a.status, render: a => statusBadge(a.status) },
    { label: 'Settings', value: a => `${a.encrypt_responses ? 'encrypted responses ' : ''}${a.allow_http ? 'plain HTTP' : ''}`, render: a => [a.encrypt_responses && badge('Encrypted responses'), ' ', a.allow_http && badge('Plain HTTP', 'warning')] },
    { label: 'Objects', value: a => a.usage.objects, num: true },
    { label: 'Stored', value: a => a.usage.bytes, render: a => bytes(a.usage.bytes), num: true }
  ], applications, { empty: 'No applications yet' }));
}

export async function application({ id, reload }) {
  const a = await api('GET', `/applications/${id}`);
  const write = a.canWrite;
  const showKey = ({ responseKey }) => secretDialog('Response key', 'Anyone with this key can decrypt this application’s downloads. Store it as you would a password.', [['Response key (base64)', responseKey]]);
  const reveal = () => formDialog('Show response key', [field({ name: 'password', label: 'Your password', type: 'password', autocomplete: 'current-password' })], 'Show key',
    async data => { const result = await api('POST', `/applications/${a.id}/response-key/reveal`, data); queueMicrotask(() => showKey(result)); });
  const regenerate = () => confirmDialog({
    title: 'Replace response key', message: 'Clients using the current key will no longer be able to decrypt downloads.', expect: a.name, action: 'Replace key',
    fields: [{ name: 'password', label: 'Your password', type: 'password', autocomplete: 'current-password' }],
    onConfirm: async data => { const result = await api('POST', `/applications/${a.id}/response-key/regenerate`, data); queueMicrotask(() => showKey(result)); }
  });
  const remove = write && h('button', {
    type: 'button', class: 'danger',
    onclick: () => confirmDialog({
      title: 'Delete application', message: 'Its access keys stop working and are removed. It must have no buckets.', expect: a.name,
      onConfirm: async ({ confirm }) => { await api('DELETE', `/applications/${a.id}`, { confirm }); toast('Application deleted'); location.hash = '#/applications'; }
    })
  }, 'Delete application');
  const settings = write
    ? form([
      field({ name: 'name', label: 'Name', value: a.name }), field({ name: 'description', label: 'Description', value: a.description }),
      field({ name: 'status', label: 'Status', type: 'select', value: a.status, options: [['active', 'Active'], ['disabled', 'Disabled: all API requests are refused']] }),
      toggles(a), h('div', { class: 'form-grid' }, quotaFields(a))
    ], 'Save', async data => {
      await api('PATCH', `/applications/${a.id}`, { name: data.name, description: data.description, status: data.status, encrypt_responses: data.encrypt_responses, allow_http: data.allow_http, ...quotaValues(data) });
      toast('Saved'); reload();
    })
    : h('p', { class: 'notice' }, 'You can view these settings but not change them.', ' Encrypt responses: ', a.encrypt_responses ? 'on' : 'off', '. Plain HTTP: ', a.allow_http ? 'allowed' : 'not allowed', '.');
  return page(a.name, [h('a', { class: 'button', href: `#/buckets?app=${a.id}` }, 'Buckets'), h('a', { class: 'button', href: `#/keys?app=${a.id}` }, 'Access keys'), remove],
    h('p', { class: 'muted' }, 'Tenant: ', h('a', { href: `#/tenants/${a.tenantId}` }, a.tenantName), ' · Application ID: ', h('code', {}, a.id)),
    a.allow_http && !a.httpEnabled && h('p', { class: 'notice warning' }, 'Plain HTTP is allowed for this application but switched off on the server (ALLOW_HTTP).'),
    h('div', { class: 'columns' },
      card('Settings', settings),
      h('div', { class: 'content-stack' },
        card('Usage', meter('Storage', a.usage.bytes + a.usage.pendingBytes, a.quota_bytes, bytes), meter('Objects', a.usage.objects, a.quota_objects, number), meter('Buckets', a.usage.buckets, a.quota_buckets, number)),
        card('Try it', h('p', { class: 'muted' }, 'Create an access key, then replace the placeholders.'),
          Object.entries(a.samples).map(([method, text]) => [h('strong', {}, method === 'bearer' ? 'Bearer key with curl' : 'Signed (HMAC) key with the Python client'), copyable(text)])),
        a.hasResponseKey && write && card('Response key', h('p', {}, 'Used to decrypt downloads when “Encrypt responses” is on. See the ', h('a', { href: '#/guide' }, 'integration guide'), '.'),
          h('div', { class: 'actions' }, h('button', { type: 'button', onclick: reveal }, 'Show key'), h('button', { type: 'button', class: 'danger', onclick: regenerate }, 'Replace key'))))));
}

import { h } from '../dom.js';
import { api, state } from '../api.js';
import { page, card, filteredTable, table, field, form, formDialog, confirmDialog, statusBadge, meter, toast } from '../ui.js';
import { bytes, number, date } from '../format.js';
import { quotaFields, quotaValues } from './shared.js';

export async function tenants({ reload }) {
  const { tenants } = await api('GET', '/tenants');
  const add = state.session.permissions.superadmin && h('button', {
    type: 'button', class: 'primary',
    onclick: () => formDialog('New tenant', [field({ name: 'name', label: 'Name' }), quotaFields()], 'Create tenant', async data => {
      await api('POST', '/tenants', { name: data.name, ...quotaValues(data) }); toast('Tenant created'); reload();
    })
  }, 'New tenant');
  return page('Tenants', add, filteredTable([
    { label: 'Name', value: t => t.name, render: t => h('a', { href: `#/tenants/${t.id}` }, t.name) },
    { label: 'Status', value: t => t.status, render: t => statusBadge(t.status) },
    { label: 'Buckets', value: t => t.usage.buckets, num: true },
    { label: 'Objects', value: t => t.usage.objects, num: true },
    { label: 'Stored', value: t => t.usage.bytes, render: t => bytes(t.usage.bytes), num: true },
    { label: 'Created', value: t => t.createdAt, render: t => date(t.createdAt), nowrap: true }
  ], tenants, { empty: 'No tenants yet' }));
}

export async function tenant({ id, reload }) {
  const t = await api('GET', `/tenants/${id}`);
  const { applications } = await api('GET', `/applications?tenant=${t.id}`);
  const isSuper = state.session.permissions.superadmin;
  const remove = isSuper && h('button', {
    type: 'button', class: 'danger',
    onclick: () => confirmDialog({
      title: 'Delete tenant', message: 'The tenant and its console users are removed. It must have no applications.', expect: t.name,
      onConfirm: async ({ confirm }) => { await api('DELETE', `/tenants/${t.id}`, { confirm }); toast('Tenant deleted'); location.hash = '#/tenants'; }
    })
  }, 'Delete tenant');
  return page(t.name, remove,
    h('div', { class: 'columns' },
      card('Usage',
        meter('Storage', t.usage.bytes + t.usage.pendingBytes, t.quota_bytes, bytes), meter('Objects', t.usage.objects, t.quota_objects, number), meter('Buckets', t.usage.buckets, t.quota_buckets, number),
        h('p', {}, h('a', { href: `#/reports/usage` }, 'Usage report'))),
      isSuper && card('Settings and quotas', form([
        field({ name: 'name', label: 'Name', value: t.name }),
        field({ name: 'status', label: 'Status', type: 'select', value: t.status, options: [['active', 'Active'], ['disabled', 'Disabled: no API access or sign-in']] }),
        h('div', { class: 'form-grid' }, quotaFields(t))
      ], 'Save', async data => { await api('PATCH', `/tenants/${t.id}`, { name: data.name, status: data.status, ...quotaValues(data) }); toast('Saved'); reload(); }))),
    h('h2', {}, 'Applications'),
    table([
      { label: 'Name', value: a => a.name, render: a => h('a', { href: `#/applications/${a.id}` }, a.name) },
      { label: 'Status', value: a => a.status, render: a => statusBadge(a.status) },
      { label: 'Objects', value: a => a.usage.objects, num: true },
      { label: 'Stored', value: a => a.usage.bytes, render: a => bytes(a.usage.bytes), num: true }
    ], applications, { empty: 'No applications in this tenant' }));
}

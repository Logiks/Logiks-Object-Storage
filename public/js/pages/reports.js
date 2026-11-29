import { h } from '../dom.js';
import { api, query, BASE } from '../api.js';
import { page, table, field, statusBadge, toast, values } from '../ui.js';
import { bytes, dateTime, number } from '../format.js';
import { state } from '../api.js';

const render = (column, value) => {
  if (value === null || value === undefined || value === '') return '—';
  if (column.type === 'bytes') return bytes(value);
  if (column.type === 'date') return dateTime(value);
  if (column.type === 'number') return number(value);
  if (column.key === 'health' || column.key === 'severity') return statusBadge(value);
  return value;
};

export async function report({ id, query: params }) {
  if (!/^[a-z]+$/.test(id || '')) throw new Error('Page not found');
  const tenants = state.session.permissions.superadmin ? (await api('GET', '/tenants')).tenants : null;
  const holder = h('div', {});
  const exportLink = h('a', { class: 'button', download: '' }, 'Export CSV');
  const title = h('span', {});
  let sort = params.sort || '', dir = params.dir || 'asc';

  const filters = h('form', { class: 'filters', onsubmit: e => { e.preventDefault(); load().catch(err => toast(err.message, 'error')); } },
    field({ name: 'q', label: 'Contains', type: 'search', value: params.q }),
    tenants && field({ name: 'tenant', label: 'Tenant', type: 'select', value: params.tenant || '', options: [['', 'All tenants'], ...tenants.map(t => [t.id, t.name])] }),
    id === 'activity' && [field({ name: 'from', label: 'From', type: 'date', value: params.from }), field({ name: 'to', label: 'To', type: 'date', value: params.to })],
    h('button', { type: 'submit', class: 'primary' }, 'Apply'));

  // Sorting and filtering happen on the server, so the export matches the screen.
  async function load() {
    const q = { ...values(filters), sort, dir };
    const data = await api('GET', `/reports/${id}${query(q)}`);
    title.textContent = data.title;
    exportLink.href = `${BASE}/reports/${id}${query({ ...q, format: 'csv' })}`;
    const view = table(data.columns.map(c => ({ label: c.label, num: c.type === 'number' || c.type === 'bytes', render: row => render(c, row[c.key]) })), data.rows, { empty: 'No rows match', sortable: false });
    view.querySelectorAll('th').forEach((th, i) => {
      const column = data.columns[i], active = sort === column.key;
      if (active) th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
      th.replaceChildren(h('button', { type: 'button', onclick: () => { dir = active && dir === 'asc' ? 'desc' : 'asc'; sort = column.key; load().catch(e => toast(e.message, 'error')); } }, column.label, active ? (dir === 'asc' ? ' ▲' : ' ▼') : ''));
    });
    holder.replaceChildren(view, h('p', { class: 'muted' }, data.total > data.rows.length ? `Showing ${data.rows.length} of ${data.total} rows. The export contains all of them.` : `${data.total} rows`));
  }
  await load();
  const nodes = page('', exportLink, filters, holder);
  nodes[0].querySelector('h1').replaceChildren(title);
  return nodes;
}

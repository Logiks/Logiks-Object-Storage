// Shared interface pieces.
import { h } from './dom.js';

export function toast(message, kind = '') {
  const node = h('div', { class: `toast ${kind}` }, message);
  const list = document.getElementById('toasts');
  list.append(node);
  while (list.children.length > 3) list.firstChild.remove();
  setTimeout(() => node.remove(), kind === 'error' ? 7000 : 3500);
}

export const page = (title, actions, ...content) =>
  [h('div', { class: 'page-head' }, h('h1', {}, title), h('div', { class: 'actions' }, actions)), ...content];

export const card = (title, ...content) => h('section', { class: 'card' }, title && h('h2', {}, title), content);
export const badge = (text, kind = '') => h('span', { class: `badge ${kind}` }, text);
export const statusBadge = value => badge(value, { active: 'good', success: 'good', ok: 'good', disabled: 'critical', revoked: 'critical', blocked: 'critical', failure: 'critical', critical: 'critical', expired: 'warning', warning: 'warning', 'expiring soon': 'warning', unused: 'warning' }[value] || '');
export const facts = entries => h('dl', { class: 'facts' }, entries.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

// columns: { label, value(row), render?(row), num? }. Click a heading to sort.
export function table(columns, rows, { empty = 'Nothing here yet', sortable = true } = {}) {
  let sort = null, direction = 1;
  const body = h('tbody', {});
  const head = h('tr', {}, columns.map((c, i) => h('th', { class: c.num ? 'num' : undefined, scope: 'col' },
    sortable && c.value ? h('button', { type: 'button', onclick: () => { direction = sort === i ? -direction : 1; sort = i; draw(); } }, c.label) : c.label)));
  const draw = () => {
    let ordered = rows;
    if (sort !== null) {
      const get = columns[sort].value;
      ordered = [...rows].sort((a, b) => {
        const x = get(a) ?? '', y = get(b) ?? '';
        return direction * (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true }));
      });
    }
    [...head.children].forEach((th, i) => i === sort ? th.setAttribute('aria-sort', direction > 0 ? 'ascending' : 'descending') : th.removeAttribute('aria-sort'));
    body.replaceChildren(...ordered.map(row => h('tr', {}, columns.map(c => h('td', { class: c.num ? 'num' : c.nowrap ? 'nowrap' : undefined }, c.render ? c.render(row) : c.value(row) ?? '—')))));
  };
  if (!rows.length) return h('div', { class: 'table-wrap' }, h('div', { class: 'empty' }, empty));
  draw();
  return h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, head), body));
}

// A table with a box that filters rows by any value.
export function filteredTable(columns, rows, options = {}) {
  const holder = h('div', {});
  const draw = term => {
    const needle = term.trim().toLowerCase();
    const shown = needle ? rows.filter(r => columns.some(c => c.value && String(c.value(r) ?? '').toLowerCase().includes(needle))) : rows;
    holder.replaceChildren(table(columns, shown, needle ? { ...options, empty: 'Nothing matches the filter' } : options));
  };
  draw(options.initial || '');
  return [h('div', { class: 'filters' }, h('label', { class: 'field' }, h('span', {}, 'Filter'), h('input', { type: 'search', value: options.initial || '', oninput: e => draw(e.target.value) }))), holder];
}

// field: { name, label, type?, options?, value?, hint?, required?, ...attributes }
export function field({ name, label, type = 'text', options, hint, value, ...rest }) {
  if (type === 'checkbox') {
    return h('label', { class: 'field check' }, h('input', { type, name, checked: Boolean(value), ...rest }), h('div', {}, h('span', {}, label), hint && h('small', {}, hint)));
  }
  let input;
  if (type === 'select') input = h('select', { name, value: value ?? options[0]?.[0] ?? '', ...rest }, options.map(([v, text]) => h('option', { value: v }, text)));
  else if (type === 'textarea') input = h('textarea', { name, value: value ?? '', rows: 3, ...rest });
  else input = h('input', { name, type, value: value ?? '', ...rest });
  return h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
}

export const values = form => Object.fromEntries([...form.elements].filter(e => e.name).map(e => [e.name, e.type === 'checkbox' ? e.checked : e.value]));

// A form that shows errors in place and cannot be submitted twice.
export function form(fields, submitLabel, onSubmit, { cancel, danger, disabled } = {}) {
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: danger ? 'danger' : 'primary', disabled }, submitLabel);
  return h('form', {
    class: 'stack', novalidate: true,
    async onsubmit(event) {
      event.preventDefault();
      error.textContent = '';
      submit.disabled = true;
      try { await onSubmit(values(event.target), event.target); }
      catch (e) { error.textContent = e.message; }
      finally { submit.disabled = false; }
    }
  }, fields, error, h('div', { class: 'actions' }, cancel && h('button', { type: 'button', onclick: cancel }, 'Cancel'), submit));
}

export function dialog(title, content) {
  const node = h('dialog', { 'aria-label': title }, h('h2', {}, title));
  const close = () => { node.close(); node.remove(); };
  node.addEventListener('cancel', event => { event.preventDefault(); close(); });
  node.append(...[content(close)].flat(Infinity).filter(Boolean));
  document.body.append(node);
  node.showModal();
  return close;
}

export const formDialog = (title, fields, submitLabel, onSubmit, intro) => dialog(title, close => [
  intro ? h('p', {}, intro) : h('span', {}),
  form(fields, submitLabel, async (data, node) => { await onSubmit(data, node); close(); }, { cancel: close })
]);

// Destructive actions: the user types the name; the server checks it too.
export function confirmDialog({ title, message, expect, action = 'Delete', fields = [], onConfirm }) {
  return dialog(title, close => {
    const node = form([
      h('p', {}, message),
      h('p', {}, 'Type ', h('code', {}, expect), ' to confirm.'),
      field({ name: 'confirm', label: 'Confirmation', autocomplete: 'off', spellcheck: 'false' }), fields.map(field)
    ], action, async data => { await onConfirm(data); close(); }, { cancel: close, danger: true, disabled: true });
    const input = node.elements.confirm, submit = node.querySelector('[type="submit"]');
    input.addEventListener('input', () => { submit.disabled = input.value !== expect; });
    return node;
  });
}

export function copyable(text, label = 'Copy') {
  return h('div', { class: 'secret' }, h('pre', {}, text), h('button', {
    type: 'button',
    async onclick() {
      try { await navigator.clipboard.writeText(text); toast('Copied'); }
      catch { toast('Copying is not allowed here; select the text instead', 'error'); }
    }
  }, label));
}

// Shows values that cannot be retrieved again.
export function secretDialog(title, note, entries, done) {
  dialog(title, close => [
    h('p', { class: 'notice warning' }, note),
    ...entries.flatMap(([label, text]) => [h('strong', {}, label), copyable(text)]),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: () => { close(); done?.(); } }, 'I have saved it'))
  ]);
}

export function meter(label, used, limit, format) {
  const ratio = limit === null ? null : limit ? used / limit : 1;
  return h('div', { class: 'meter' },
    h('div', {}, h('strong', {}, label), ' ', h('span', { class: 'muted' }, limit === null ? `${format(used)} (no limit)` : `${format(used)} of ${format(limit)}`)),
    ratio !== null && h('progress', { max: 1, value: Math.min(ratio, 1), class: ratio >= 0.8 ? 'high' : undefined, 'aria-label': label }));
}

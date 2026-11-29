// Buckets and the object browser.
import { h } from '../dom.js';
import { api, query, upload, BASE } from '../api.js';
import { shareDialog } from './links.js';
import { page, card, filteredTable, table, field, formDialog, confirmDialog, dialog, facts, toast } from '../ui.js';
import { bytes, number, dateTime, date } from '../format.js';
import { applicationOptions } from './shared.js';

export async function buckets({ query: params, reload }) {
  const [{ buckets }, apps] = await Promise.all([api('GET', `/buckets${query({ app: params.app })}`), applicationOptions()]);
  const add = apps.writable.length > 0 && h('button', {
    type: 'button', class: 'primary',
    onclick: () => formDialog('New bucket', [
      field({ name: 'app_id', label: 'Application', type: 'select', options: apps.writable, value: params.app }),
      field({ name: 'name', label: 'Bucket name', hint: '3 to 63 lowercase letters, digits, dots or hyphens. Unique within the application.' })
    ], 'Create bucket', async data => { await api('POST', '/buckets', data); toast('Bucket created'); reload(); })
  }, 'New bucket');
  const remove = b => confirmDialog({
    title: 'Delete bucket', message: 'The bucket must be empty. Unfinished uploads in it are discarded.', expect: b.name,
    onConfirm: async ({ confirm }) => { await api('DELETE', `/buckets/${b.id}`, { confirm }); toast('Bucket deleted'); reload(); }
  });
  return page('Buckets and objects', add,
    params.app && h('p', {}, 'Showing one application. ', h('a', { href: '#/buckets' }, 'Show all')),
    filteredTable([
      { label: 'Bucket', value: b => b.name, render: b => h('a', { href: `#/buckets/${b.id}` }, b.name) },
      { label: 'Application', value: b => b.appName, render: b => h('a', { href: `#/applications/${b.appId}` }, b.appName) },
      { label: 'Tenant', value: b => b.tenantName },
      { label: 'Objects', value: b => b.objectCount, render: b => number(b.objectCount), num: true },
      { label: 'Stored', value: b => b.bytesUsed, render: b => bytes(b.bytesUsed), num: true },
      { label: 'Created', value: b => b.createdAt, render: b => date(b.createdAt), nowrap: true },
      { label: 'Actions', render: b => b.canWrite && h('button', { type: 'button', class: 'danger', onclick: () => remove(b) }, 'Delete') }
    ], buckets, { empty: 'No buckets yet' }));
}

export async function bucket({ id, query: params, reload }) {
  const info = await api('GET', `/buckets/${id}`);
  const prefix = params.prefix || '';
  const go = to => { location.hash = `#/buckets/${id}${query({ prefix: to })}`; };
  const download = key => `${BASE}/buckets/${id}/download${query({ key })}`;
  const share = key => h('button', { type: 'button', onclick: () => shareDialog(id, key).catch(e => toast(e.message, 'error')) }, 'Share');

  function removeObject(key, done) {
    confirmDialog({
      title: 'Delete object', message: 'This cannot be undone.', expect: key,
      onConfirm: async ({ confirm }) => { await api('POST', `/buckets/${id}/delete-object`, { key, confirm }); toast('Object deleted'); done?.(); reload(); }
    });
  }

  async function details(key) {
    const o = await api('GET', `/buckets/${id}/object${query({ key })}`);
    dialog('Object details', close => [
      facts([
        ['Key', o.key], ['Size', `${bytes(o.size)} (${number(o.size)} bytes)`], ['Content type', o.contentType], ['ETag', o.etag],
        ['SHA-256', o.sha256 || 'Not recorded for multipart uploads'], ['Parts', o.parts], ['Version ID', o.versionId], ['Created', dateTime(o.createdAt)], ['Modified', dateTime(o.updatedAt)],
        ...Object.entries(o.metadata).map(([name, value]) => [`Metadata: ${name}`, value])
      ]),
      h('div', { class: 'actions' },
        info.canWrite && h('button', { type: 'button', class: 'danger', onclick: () => removeObject(o.key, close) }, 'Delete'),
        info.canShare && share(o.key),
        h('a', { class: 'button', href: download(o.key), download: '' }, 'Download'),
        h('button', { type: 'button', onclick: close }, 'Close'))
    ]);
  }

  const progress = h('div', {});
  async function send(files) {
    let uploaded = 0;
    for (const file of files) {
      const key = prefix + file.name;
      const bar = h('progress', { max: 1, value: 0, 'aria-label': `Uploading ${file.name}` });
      const row = h('div', { class: 'meter' }, h('span', {}, `Uploading ${key}`), bar);
      progress.append(row);
      const path = `/buckets/${id}/object${query({ key })}`;
      const attempt = createOnly => upload(path, file, { createOnly, onProgress: v => { bar.value = v; } });
      try {
        try { await attempt(true); }
        catch (e) {
          if (e.code !== 'PreconditionFailed') throw e;
          if (!window.confirm(`${key} already exists. Replace it?`)) continue;
          await attempt(false);
        }
        uploaded++;
      } catch (e) { toast(`${file.name}: ${e.message}`, 'error'); }
      finally { row.remove(); }
    }
    if (uploaded) { toast(`Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'}`); reload(); }
  }
  const picker = h('input', { type: 'file', multiple: true, hidden: true, 'aria-label': 'Files to upload', onchange: e => send([...e.target.files]) });

  const list = h('div', {});
  const rows = [];
  async function load(cursor) {
    const data = await api('GET', `/buckets/${id}/objects${query({ prefix, cursor, limit: 100 })}`);
    rows.push(...data.commonPrefixes.map(p => ({ folder: p })), ...data.objects);
    list.replaceChildren(table([
      { label: 'Name', value: r => r.folder || r.key, render: r => r.folder
        ? h('button', { type: 'button', class: 'link', onclick: () => go(r.folder) }, `📁 ${r.folder.slice(prefix.length)}`)
        : h('button', { type: 'button', class: 'link', onclick: () => details(r.key).catch(e => toast(e.message, 'error')) }, r.key.slice(prefix.length) || r.key) },
      { label: 'Size', value: r => r.size, render: r => r.folder ? '' : bytes(r.size), num: true },
      { label: 'Type', value: r => r.content_type, render: r => r.content_type || '' },
      { label: 'Modified', value: r => r.updated_at, render: r => r.folder ? '' : dateTime(r.updated_at), nowrap: true },
      { label: 'Actions', render: r => !r.folder && h('div', { class: 'actions' }, info.canShare && share(r.key), h('a', { class: 'button', href: download(r.key), download: '' }, 'Download'), info.canWrite && h('button', { type: 'button', class: 'danger', onclick: () => removeObject(r.key) }, 'Delete')) }
    ], rows, { empty: prefix ? 'Nothing under this prefix' : 'This bucket is empty' }),
    data.nextCursor ? h('p', {}, h('button', { type: 'button', onclick: () => load(data.nextCursor).catch(e => toast(e.message, 'error')) }, 'Load more')) : '');
  }
  await load();
  if (params.object) queueMicrotask(() => details(params.object).catch(e => toast(e.message, 'error')));

  const parts = prefix.split('/').slice(0, -1);
  const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Prefix' },
    h('button', { type: 'button', class: 'link', onclick: () => go('') }, info.name),
    parts.map((part, i) => [h('span', { class: 'muted' }, '/'), h('button', { type: 'button', class: 'link', onclick: () => go(parts.slice(0, i + 1).join('/') + '/') }, part || '(empty)')]));

  return page(info.name, [info.canWrite && h('button', { type: 'button', class: 'primary', onclick: () => picker.click() }, 'Upload files'), picker],
    h('p', { class: 'muted' }, `${info.tenantName} / `, h('a', { href: `#/applications/${info.appId}` }, info.appName), ` · ${number(info.objectCount)} objects, ${bytes(info.bytesUsed)}`),
    h('form', { class: 'filters', onsubmit: e => { e.preventDefault(); go(e.target.elements.prefix.value); } },
      field({ name: 'prefix', label: 'Key prefix', value: prefix }), h('button', { type: 'submit' }, 'Go')),
    crumbs, progress, list);
}

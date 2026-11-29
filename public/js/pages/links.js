// Public links: the Share dialog of a file, and the list of every link.
import { h } from '../dom.js';
import { api, query, state } from '../api.js';
import { page, filteredTable, table, field, form, dialog, statusBadge, copyable, toast } from '../ui.js';
import { dateTime } from '../format.js';

const DAY = 86400;
const LIFETIMES = [[3600, '1 hour'], [DAY, '1 day'], [7 * DAY, '7 days'], [30 * DAY, '30 days'], [365 * DAY, '1 year'], ['', 'Never expires']];
const expires = link => link.expiresAt ? dateTime(link.expiresAt) : 'Never';

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Link copied'); }
  catch { toast('Copying is not allowed here; open Share and select the link instead', 'error'); }
}

async function revoke(link, done) {
  if (!window.confirm(`Revoke this link to ${link.key}? Anyone using it loses access immediately.`)) return;
  try { await api('DELETE', `/links/${link.id}`); toast('Link revoked'); await done(); }
  catch (e) { toast(e.message, 'error'); }
}

export async function shareDialog(bucketId, key) {
  const list = h('div', { class: 'share-list' });
  async function load() {
    const { links } = await api('GET', `/links${query({ bucket: bucketId, key })}`);
    list.replaceChildren(...links.map(link => h('div', { class: 'share-link' },
      link.url && copyable(link.url, 'Copy link'),
      h('div', { class: 'share-meta' }, statusBadge(link.status), h('span', { class: 'muted' }, link.expiresAt ? `Expires ${expires(link)}` : 'Never expires'),
        link.canWrite && h('button', { type: 'button', class: 'danger', onclick: () => revoke(link, load) }, 'Revoke')))));
  }
  await load();
  dialog('Share file', close => [
    h('p', { class: 'mono share-key' }, key),
    h('p', { class: 'notice warning' }, 'Anyone who has a public link can download this file without signing in.'),
    form([field({ name: 'lifetime', label: 'Link expires after', type: 'select', options: LIFETIMES, value: 7 * DAY })], 'Create link', async ({ lifetime }) => {
      await api('POST', `/buckets/${bucketId}/links`, { key, expiresIn: lifetime ? Number(lifetime) : null });
      toast('Link created');
      await load();
    }),
    list,
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, 'Close'))
  ]);
}

export async function links({ reload }) {
  const { enabled, links } = await api('GET', '/links');
  const columns = [
    { label: 'File', value: l => l.key, render: l => h('a', { href: `#/buckets/${l.bucketId}${query({ object: l.key })}` }, l.key) },
    { label: 'Bucket', value: l => l.bucket, render: l => h('a', { href: `#/buckets/${l.bucketId}` }, l.bucket) },
    { label: 'Application', value: l => l.appName, render: l => h('a', { href: `#/applications/${l.appId}` }, l.appName) },
    { label: 'Status', value: l => l.status, render: l => statusBadge(l.status) },
    { label: 'Expires', value: l => l.expiresAt || '', render: expires, nowrap: true },
    { label: 'Created by', value: l => l.createdBy },
    { label: 'Created', value: l => l.createdAt, render: l => dateTime(l.createdAt), nowrap: true },
    { label: 'Actions', render: l => l.canWrite && h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => copy(l.url) }, 'Copy link'),
      h('button', { type: 'button', class: 'danger', onclick: () => revoke(l, reload) }, 'Revoke')) }
  ];
  const empty = 'No public links. Open a bucket and use Share on a file.';
  return page('Public links', null,
    !enabled && h('p', { class: 'notice warning' }, state.session.permissions.superadmin
      ? 'Public links are switched off. Set ALLOW_PUBLIC_LINKS=true and restart the service.'
      : 'Public links are switched off on this server. Ask your administrator to turn them on.'),
    links.length ? filteredTable(columns, links) : table(columns, links, { empty }));
}

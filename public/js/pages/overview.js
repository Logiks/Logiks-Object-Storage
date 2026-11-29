import { h } from '../dom.js';
import { api, query } from '../api.js';
import { page, card, table, badge, field, form } from '../ui.js';
import { bytes, number } from '../format.js';
import { activityChart } from '../chart.js';

export async function dashboard() {
  const data = await api('GET', '/dashboard');
  const c = data.counts;
  const stat = (icon, label, value, link) => h('a', { class: 'card stat', href: link, 'data-icon': icon }, h('strong', {}, value), h('span', {}, label));
  const severity = { critical: 'Critical', warning: 'Warning', info: 'Note' };
  return page('Dashboard', null,
    h('div', { class: 'cards' },
      stat('tenants', 'Tenants', number(c.tenants), '#/tenants'), stat('applications', 'Applications', number(c.applications), '#/applications'), stat('buckets', 'Buckets', number(c.buckets), '#/buckets'),
      stat('objects', 'Objects', number(c.objects), '#/reports/usage'), stat('stored', 'Stored', bytes(c.bytes), '#/reports/usage'), stat('keys', 'Active keys', number(c.activeKeys), '#/keys'), stat('users', 'Users', number(c.users), '#/users')),
    h('div', { class: 'columns' },
      card('API activity, last 14 days', activityChart(data.activity)),
      card('Needs attention', data.attention.length
        ? h('ul', { class: 'attention' }, data.attention.slice(0, 30).map(a => h('li', {}, badge(severity[a.severity], a.severity === 'info' ? '' : a.severity), h('a', { href: a.link }, a.message))))
        : h('p', { class: 'muted' }, 'Nothing needs attention.'))));
}

export async function search({ query: params }) {
  const term = params.q || '';
  const data = term.length >= 2 ? await api('GET', `/search${query({ q: term })}`) : { results: [] };
  return page('Search', null,
    form([field({ name: 'q', label: 'Name, key ID, username or part of an object key', value: term, hint: 'At least 2 characters. Object keys match case-sensitively.' })], 'Search',
      async ({ q }) => { location.hash = `#/search?q=${encodeURIComponent(q)}`; }),
    table([
      { label: 'Type', value: r => r.type, nowrap: true },
      { label: 'Name', value: r => r.label, render: r => h('a', { href: r.link }, r.label) },
      { label: 'Details', value: r => r.detail }
    ], data.results, { empty: term.length >= 2 ? 'No results' : 'Enter a search above' }));
}

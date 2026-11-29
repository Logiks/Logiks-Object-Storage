// Routing, the page shell and signing in.
import { h } from './dom.js';
import { api, state } from './api.js';
import { field, form, toast, page } from './ui.js';
import { dashboard, search } from './pages/overview.js';
import { tenants, tenant } from './pages/tenants.js';
import { applications, application } from './pages/applications.js';
import { buckets, bucket } from './pages/buckets.js';
import { keys } from './pages/keys.js';
import { report } from './pages/reports.js';
import { users, audit, system } from './pages/admin.js';
import { updates } from './pages/updates.js';
import { guide } from './pages/guide.js';
import { links } from './pages/links.js';
import { account, passwordForm } from './pages/account.js';

const root = document.getElementById('app');
const superadmin = () => state.session.permissions.superadmin;

const NAV = [
  ['Overview', [['dashboard', 'Dashboard'], ['search', 'Search']]],
  ['Storage', [['tenants', 'Tenants'], ['applications', 'Applications'], ['buckets', 'Buckets and objects'], ['links', 'Public links'], ['keys', 'Access keys']]],
  ['Reports', [['reports/usage', 'Usage and quotas'], ['reports/activity', 'Activity'], ['reports/keys', 'Key health'], ['reports/security', 'Security']]],
  ['Administration', [['users', 'Users'], ['audit', 'Audit log'], ['system', 'System info', superadmin], ['updates', 'Updates', superadmin]]],
  ['Help', [['guide', 'Integration guide'], ['account', 'My account']]]
];
const ROUTES = { dashboard, search, tenants, applications, buckets, links, keys, users, audit, system, updates, guide, account };
const DETAIL = { tenants: tenant, applications: application, buckets: bucket };

function parseRoute() {
  const [path, queryText] = location.hash.replace(/^#\/?/, '').split('?');
  const [name = 'dashboard', id] = path.split('/');
  return { name: name || 'dashboard', id, query: Object.fromEntries(new URLSearchParams(queryText)) };
}

function themeSelect() {
  let current = 'auto';
  try { current = localStorage.getItem('theme') || 'auto'; } catch { /* storage may be unavailable */ }
  const picker = h('span', { class: 'theme-picker', 'data-choice': current });
  picker.append(h('select', {
    'aria-label': 'Theme', value: current,
    onchange(event) {
      const choice = event.target.value;
      picker.dataset.choice = choice;
      try { localStorage.setItem('theme', choice); } catch { /* applies until reload */ }
      if (choice === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = choice;
    }
  }, ['auto', 'light', 'dark'].map(v => h('option', { value: v }, `${v[0].toUpperCase()}${v.slice(1)}`))));
  return picker;
}

const logo = size => h('img', { src: 'favicon.svg', alt: '', width: size, height: size });

function userChip() {
  const { displayName, username, role } = state.session.user;
  const name = displayName || username;
  return h('span', { class: 'who' }, h('span', { class: 'avatar', 'aria-hidden': 'true' }, Array.from(name)[0]),
    h('span', { class: 'who-text' }, h('strong', {}, name), h('small', {}, role === 'superadmin' ? 'Superadmin' : 'Tenant administrator')));
}

// The centred card used before the console itself is shown. The saved theme still applies.
const welcome = (title, subtitle, ...content) => h('div', { class: 'signin' },
  h('main', { class: 'signin-card' },
    h('header', { class: 'signin-head' }, logo(52), h('h1', {}, title), h('p', { class: 'muted' }, subtitle)),
    content),
  h('p', { class: 'signin-foot muted' }, 'Logiks Object Storage'));

function signInView() {
  const code = h('div', {});
  const view = welcome('Object Storage', 'Sign in to the admin console',
    form([
      field({ name: 'username', label: 'Username', autocomplete: 'username', autocapitalize: 'none' }),
      field({ name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password' }), code
    ], 'Sign in', async data => {
      try { await api('POST', '/login', { ...data, code: data.code || undefined }); }
      catch (e) {
        if (e.code === 'TotpRequired' && !code.firstChild) {
          code.append(field({ name: 'code', label: 'Authenticator code', inputmode: 'numeric', autocomplete: 'one-time-code' }));
          code.querySelector('input').focus();
        }
        throw e;
      }
      start();
    }));
  root.replaceChildren(view);
  view.querySelector('input').focus();
}

function forcedPasswordView() {
  const view = welcome('Choose a new password', 'Your initial password works only once. Choose your own to continue.',
    passwordForm(async () => { toast('Password changed'); await api('GET', '/session'); start(); }),
    h('button', { type: 'button', class: 'link signin-out', onclick: signOut }, 'Sign out'));
  root.replaceChildren(view);
  view.querySelector('input').focus();
}

async function signOut() {
  await api('POST', '/logout').catch(() => {});
  state.session = null;
  history.replaceState(null, '', '#/');
  signInView();
}

let sequence = 0;
function shell() {
  const content = h('main', { class: 'content', id: 'content', tabindex: -1 });
  const frame = h('div', { class: 'shell' });
  const search = h('input', { type: 'search', name: 'q', placeholder: 'Search everything', 'aria-label': 'Search everything' });
  const nav = h('nav', { class: 'sidebar', 'aria-label': 'Main' }, h('div', { class: 'brand' }, logo(36), h('span', {}, h('strong', {}, 'Object Storage'), h('small', {}, 'Logiks console'))),
    NAV.map(([group, links]) => h('div', { class: 'nav-group' }, h('h3', {}, group), links.filter(([, , allowed]) => !allowed || allowed()).map(([path, label]) => h('a', { href: `#/${path}`, 'data-path': path }, label)))));
  const menu = h('button', { type: 'button', class: 'menu-button', 'aria-expanded': 'false', onclick: () => { const open = frame.classList.toggle('menu-open'); menu.setAttribute('aria-expanded', open); } }, 'Menu');
  frame.append(nav, h('div', { onclick: () => { frame.classList.remove('menu-open'); menu.setAttribute('aria-expanded', 'false'); } },
    h('header', { class: 'topbar', onclick: e => { if (menu.contains(e.target)) e.stopPropagation(); } }, menu,
      h('form', { role: 'search', onsubmit: e => { e.preventDefault(); location.hash = `#/search?q=${encodeURIComponent(search.value)}`; } }, search),
      h('span', { class: 'spacer' }),
      themeSelect(), userChip(), h('button', { type: 'button', class: 'signout', onclick: signOut }, 'Sign out')),
    content));
  root.replaceChildren(frame);

  async function render() {
    if (!state.session) return;
    const mine = ++sequence;
    const route = parseRoute();
    frame.classList.remove('menu-open');
    document.querySelectorAll('dialog').forEach(d => d.remove());
    const current = route.name === 'reports' ? `reports/${route.id}` : route.name;
    nav.querySelectorAll('a').forEach(a => a.dataset.path === current ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
    const handler = route.name === 'reports' ? report : route.id ? DETAIL[route.name] : ROUTES[route.name];
    const context = { ...route, reload: render };
    try {
      if (!handler) throw new Error('Page not found');
      const nodes = await handler(context);
      if (mine !== sequence) return;
      content.replaceChildren(...[nodes].flat(Infinity).filter(Boolean));
      document.title = `${content.querySelector('h1')?.textContent || 'Console'} · Object Storage`;
    } catch (e) {
      if (mine !== sequence || !state.session) return;
      content.replaceChildren(...page('Something went wrong', null, h('p', { class: 'error' }, e.message), h('p', {}, h('a', { href: '#/dashboard' }, 'Back to the dashboard'))));
    }
    content.dataset.ready = String(mine);
  }
  return render;
}

let render = null;
function start() {
  if (!state.session) return signInView();
  if (state.session.user.mustChangePassword) return forcedPasswordView();
  render = shell();
  return render();
}

addEventListener('hashchange', () => { if (state.session && !state.session.user.mustChangePassword) render?.(); });
addEventListener('signed-out', () => { if (state.session) { state.session = null; signInView(); toast('Your session has ended. Sign in again.', 'error'); } });

api('GET', '/session').catch(() => {}).then(start);

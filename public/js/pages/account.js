import { h } from '../dom.js';
import { api, state } from '../api.js';
import { page, card, table, field, form, formDialog, secretDialog, facts, badge, toast } from '../ui.js';
import { dateTime } from '../format.js';

export function passwordForm(done) {
  return form([
    field({ name: 'currentPassword', label: 'Current password', type: 'password', autocomplete: 'current-password' }),
    field({ name: 'newPassword', label: 'New password', type: 'password', autocomplete: 'new-password', hint: `At least ${state.session.settings.passwordMinLength} characters` }),
    field({ name: 'repeat', label: 'Repeat new password', type: 'password', autocomplete: 'new-password' })
  ], 'Change password', async ({ currentPassword, newPassword, repeat }, node) => {
    if (newPassword !== repeat) throw new Error('The new passwords differ');
    await api('POST', '/account/password', { currentPassword, newPassword });
    node.reset();
    await done();
  });
}

export async function account({ reload }) {
  await api('GET', '/session');
  const user = state.session.user;
  const { sessions } = await api('GET', '/account/sessions');
  const enable = () => formDialog('Turn on two-factor sign-in', [field({ name: 'password', label: 'Your password', type: 'password', autocomplete: 'current-password' })], 'Continue', async data => {
    const setup = await api('POST', '/account/totp/setup', data);
    queueMicrotask(() => secretDialog('Add to your authenticator app', 'Enter this key in your authenticator app (time-based, 6 digits). It is not shown again.', [['Key', setup.secret], ['Setup address', setup.uri]], () =>
      formDialog('Confirm two-factor sign-in', [field({ name: 'code', label: 'Code from the app', inputmode: 'numeric', autocomplete: 'one-time-code' })], 'Turn on', async ({ code }) => {
        await api('POST', '/account/totp/confirm', { code }); toast('Two-factor sign-in is on'); reload();
      })));
  });
  const disable = () => formDialog('Turn off two-factor sign-in', [
    field({ name: 'password', label: 'Your password', type: 'password', autocomplete: 'current-password' }),
    field({ name: 'code', label: 'Code from the app', inputmode: 'numeric', autocomplete: 'one-time-code' })
  ], 'Turn off', async data => { await api('POST', '/account/totp/disable', data); toast('Two-factor sign-in is off'); reload(); });
  return page('My account', null,
    h('div', { class: 'columns' },
      card('Profile', facts([['Username', user.username], ['Role', user.role], ['Last sign-in', dateTime(user.lastLoginAt)], ['Password changed', dateTime(user.passwordChangedAt)]]),
        form([field({ name: 'display_name', label: 'Display name', value: user.displayName })], 'Save', async data => { await api('PATCH', '/account', data); toast('Saved'); location.reload(); })),
      card('Password', passwordForm(async () => { toast('Password changed. Other sessions were signed out.'); reload(); })),
      card('Two-factor sign-in', h('p', {}, user.totpEnabled ? badge('On', 'good') : badge('Off', 'warning')),
        h('button', { type: 'button', class: user.totpEnabled ? 'danger' : 'primary', onclick: user.totpEnabled ? disable : enable }, user.totpEnabled ? 'Turn off' : 'Turn on'))),
    h('div', { class: 'page-head' }, h('h2', {}, 'Signed-in sessions'),
      sessions.length > 1 && h('button', { type: 'button', onclick: async () => { await api('POST', '/account/sessions/revoke'); toast('Other sessions signed out'); reload(); } }, 'Sign out other sessions')),
    table([
      { label: 'Session', value: s => s.current ? 'This one' : 'Other' }, { label: 'Address', value: s => s.ip }, { label: 'Browser', value: s => s.userAgent },
      { label: 'Started', value: s => s.createdAt, render: s => dateTime(s.createdAt), nowrap: true }, { label: 'Last active', value: s => s.lastSeenAt, render: s => dateTime(s.lastSeenAt), nowrap: true }
    ], sessions));
}

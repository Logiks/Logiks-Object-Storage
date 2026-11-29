import { h } from '../dom.js';
import { api } from '../api.js';
import { page, card, form, confirmDialog, facts, badge, toast } from '../ui.js';
import { dateTime } from '../format.js';

export async function updates({ reload }) {
  const info = await api('GET', '/updates');
  if (!info.enabled) {
    return page('Updates', null, h('p', { class: 'notice' }, 'Updating from the console is switched off. Set ALLOW_WEB_UPDATE=true and restart, or update from the command line as described in docs/bootstrap.md.'));
  }
  const log = h('pre', {}, '');
  const show = run => { log.textContent = run?.log?.join('\n') || 'No update has been run.'; };
  show(info.run);
  let polling = false;
  async function follow() {
    if (polling) return;
    polling = true;
    // The service restarts at the end, so failed polls are expected for a while.
    for (let i = 0; i < 600 && log.isConnected; i++) {
      await new Promise(r => setTimeout(r, 1500));
      try {
        const next = await api('GET', '/updates');
        show(next.run);
        if (next.run && next.run.status !== 'running' && !next.restarting) { toast(`Update ${next.run.status}`, next.run.status === 'succeeded' ? '' : 'error'); reload(); break; }
      } catch { log.textContent += log.textContent.endsWith('Waiting for the service…') ? '' : '\nWaiting for the service…'; }
    }
    polling = false;
  }
  if (info.run?.status === 'running') queueMicrotask(follow);

  const result = h('div', {});
  const apply = check => confirmDialog({
    title: 'Install update', expect: 'update', action: 'Update',
    message: `The database is backed up, ${check.behind} commit(s) are installed, checked and the service restarts. Writes are refused meanwhile. If a step fails, the previous version is restored.`,
    onConfirm: async data => { await api('POST', '/updates/apply', data); toast('Update started'); follow(); }
  });
  const check = form([], 'Check for updates', async () => {
    const found = await api('POST', '/updates/check', {});
    result.replaceChildren(
      found.behind ? h('p', { class: 'notice' }, `${found.behind} new commit(s) on ${found.upstream}.`) : h('p', { class: 'notice' }, 'This installation is up to date.'),
      found.problem ? h('p', { class: 'notice warning' }, found.problem) : '',
      found.commits.length ? h('pre', {}, found.commits.join('\n')) : '',
      found.behind && !found.problem ? h('button', { type: 'button', class: 'primary', onclick: () => apply(found) }, 'Update now') : '');
  });
  const restart = () => confirmDialog({
    title: 'Restart service', expect: 'restart', action: 'Restart', message: 'Requests in progress are given a few seconds to finish.',
    onConfirm: async data => { await api('POST', '/updates/restart', data); toast('Restarting'); setTimeout(reload, 5000); }
  });
  return page('Updates', null,
    h('div', { class: 'columns' },
      card('Installed version', facts([['Version', info.version], ['Commit', info.current?.commit || 'Unknown'], ['Description', info.current?.subject || ''], ['Branch', info.current?.branch || ''], ['Supervisor', info.supervisor || 'None detected'], ['Last run', info.run ? [badge(info.run.status, info.run.status === 'succeeded' ? 'good' : info.run.status === 'running' ? '' : 'critical'), ' ', dateTime(info.run.startedAt)] : 'Never']]),
        info.problem && h('p', { class: 'notice warning' }, info.problem)),
      card('Update', check, result),
      card('Restart', info.supervisor
        ? [h('p', {}, `${info.supervisor} starts the service again after it exits.`), h('button', { type: 'button', class: 'danger', onclick: restart }, 'Restart service')]
        : h('p', { class: 'muted' }, 'Restarting from here needs PM2 or systemd, which were not detected. Restart the service by hand.'))),
    card('Log of the last update', log));
}

// Updating and restarting from the console: superadmins only, and only when
// ALLOW_WEB_UPDATE=true.
import { AppError, conflict, forbidden } from '../../errors.js';
import { Updater, supervisor } from '../../services/updater.js';
import { VERSION } from '../../version.js';
import { record, requireConfirmation, requireSuper } from '../context.js';

export function updateRoutes(router, ctx) {
  const updater = () => ctx.updater ??= new Updater(ctx);
  const explain = work => work().catch(e => { throw new AppError(409, 'UpdateProblem', e.message); });

  router.get('/updates', async (req, res) => {
    requireSuper(req);
    if (!ctx.config.allowWebUpdate) return res.json({ enabled: false });
    let current = null, problem = null;
    try { current = await updater().current(); } catch { problem = 'This installation is not a Git checkout, so it cannot be updated from here'; }
    res.json({ enabled: true, version: VERSION, current, problem, supervisor: supervisor(updater().runtime), run: updater().status(), restarting: Boolean(ctx.maintenance) });
  });

  const guarded = (path, handler) => router.post(path, async (req, res) => {
    requireSuper(req);
    if (!ctx.config.allowWebUpdate) throw forbidden('ALLOW_WEB_UPDATE is false', 'WebUpdateDisabled');
    await handler(req, res);
  });

  guarded('/updates/check', async (req, res) => {
    const found = await explain(() => updater().check());
    await record(ctx, req, 'update.check', { detail: { behind: found.behind } });
    res.json(found);
  });
  guarded('/updates/apply', async (req, res) => {
    requireConfirmation(req, 'update');
    if (updater().running) throw conflict('An update is already running');
    await record(ctx, req, 'update.apply');
    updater().start({ restart: ctx.restart }).then(
      state => record(ctx, req, 'update.finish', { outcome: state.status === 'succeeded' ? 'success' : 'failure', detail: { status: state.status, from: state.from, to: state.to } }),
      error => ctx.log.error('Update failed', { error }))
      .catch(error => ctx.log.error('Could not record the update result', { error }));
    res.status(202).json({ started: true });
  });
  guarded('/updates/restart', async (req, res) => {
    requireConfirmation(req, 'restart');
    if (updater().running) throw conflict('An update is running');
    if (!supervisor(updater().runtime) || !ctx.restart) throw conflict('No supervisor (PM2 or systemd) was detected, so the service would not come back', 'NoSupervisor');
    await record(ctx, req, 'update.restart', { detail: { supervisor: supervisor(updater().runtime) } });
    res.status(202).json({ restarting: true });
    ctx.restart();
  });
}

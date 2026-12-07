/** Native hosts speak newline JSON on private pipes. stdout never contains logs. */
import readline from 'node:readline';
import { SHARING_BRIDGE_CAPABILITIES, STABLE_ENDPOINT_RECOVERY_CODE, supportsPublicSharing } from '../shared/public-sharing.ts';
import { finishNativeRetention, nativeRetentionVersion } from './native-retention.ts';
import { Controller, acquireController, type Settings } from './engine.ts';

let controller: Controller | undefined, release: (() => void) | undefined, quitting = false, busy = false, stopping = false, starting = false, sequence = 0;
let latestStatus: any;
let sharingEpoch = 0;
let sharingActive = false;
let updaterWork: Promise<void> = Promise.resolve();
const urgentWork = new Set<Promise<void>>();
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
function emit(value: object) { process.stdout.write(JSON.stringify({ ...value, sharingBridge: SHARING_BRIDGE_CAPABILITIES }) + '\n'); }
async function ipc(action: string, userId?: string, payload?: unknown) {
  const c = controller?.child; if (!c?.connected) throw Error('Server is not connected');
  const id = ++sequence;
  return new Promise<any>((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); reject(Error('Server response timed out')); }, 30_000); pending.set(id, { resolve(v) { clearTimeout(timer); resolve(v); }, reject(e) { clearTimeout(timer); reject(e); } }); c.send({ kind: 'local-manager', id, action, userId, payload }); });
}
async function start(s: Settings) {
  if (controller) throw Error('Already started');
  attempts = 0;
  // The native host supplies validated settings over a private pipe, never argv.
  s.instance = 'local-manager'; s.mode = 'runtime';
  release = acquireController(s); controller = new Controller(s);
  controller.onMessage = message => { if (message?.kind !== 'local-manager') return; const p = pending.get(message.id); pending.delete(message.id); if (message.error) p?.reject(Object.assign(Error(message.error), message.code === STABLE_ENDPOINT_RECOVERY_CODE ? { code: message.code } : {})); else p?.resolve(message.result); };
  starting = true;
  try {
    await controller.recover();
    if (controller.journal?.phase === 'recovery-required') throw Error('Owner recovery required; inspect the updater journal');
    const selected = controller.current();
    await controller.stop(); await controller.start(selected, false);
    const until = Date.now() + 90000;
    while (true) { try { const r = await fetch(s.appUrl + "/readyz", { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch {} if (Date.now() > until) throw Error("Readiness timed out"); await new Promise(r => setTimeout(r, 200)); }
    const bootstrap = await ipc('bootstrap');
    emit({ event: 'started', ...bootstrap, nativeRetentionVersion });
    if (nativeRetentionVersion === 3) {
      try {
        if (finishNativeRetention(s, controller.current(), controller.journal)) emit({ event: 'retention-warning' });
      } catch {
        console.error('Native runtime cleanup could not finish. It will retry after restart.');
        emit({ event: 'retention-warning' });
      }
    }
    await controller.reconcileRuntimeStartup(selected, () => ipc('status'));
  } catch (e) { await controller.stop().catch(() => {}); controller = undefined; release?.(); release = undefined; throw e; }
  finally { starting = false; }
}
async function stop() {
  if (busy) { quitting = true; emit({ event: 'finishing' }); return; }
  stopping = true;
  try { if (controller) await controller.stop(); controller = undefined; release?.(); release = undefined; } finally { stopping = false; }
  emit({ event: 'stopped' });
}
let work = Promise.resolve();
const lines = readline.createInterface({ input: process.stdin });
async function sharingRequest(m: any, epoch: number) {
  const urgent = ['stop', 'revoke', 'suspend'].includes(m.payload?.operation);
  if (!urgent) sharingActive = true;
  try {
    // Let an active tick finish, then hold off new ticks through the IPC reply.
    // Retirement still bypasses this wait and fences the queued request.
    if (!urgent) await updaterWork;
    if ((!urgent && (busy || epoch !== sharingEpoch)) || stopping || quitting) throw Error('Busy or cancelled');
    if (!urgent && m.payload?.operation !== 'status') {
      const core = await ipc('sharing-status');
      if (!supportsPublicSharing(SHARING_BRIDGE_CAPABILITIES, core) || epoch !== sharingEpoch) throw Error('Sharing contract unavailable');
    }
    const result = await ipc('public-sharing', undefined, m.payload);
    if (epoch !== sharingEpoch) throw Error('Sharing result cancelled');
    emit({ event: 'sharing-result', requestId: m.requestId, ...result });
  } catch (error: any) {
    const recovery = error?.code === STABLE_ENDPOINT_RECOVERY_CODE;
    emit({ event: 'sharing-result', requestId: m.requestId,
      error: recovery ? 'Stable endpoint requires local recovery' : 'Sharing unavailable. Update Switchboard or retry when it is idle.',
      ...(recovery ? { code: STABLE_ENDPOINT_RECOVERY_CODE } : {}) });
  } finally {
    if (!urgent) sharingActive = false;
  }
}
function trackUrgent(task: Promise<void>) { urgentWork.add(task); void task.finally(() => urgentWork.delete(task)); }
async function ownerConsoleRequest(m: { action: string; requestId: string; windowId?: string }) {
  try {
    if (m.action === 'openOwnerConsole' && (busy || stopping || quitting)) throw Error('Busy');
    const result = await ipc(m.action, undefined, m.action === 'closeOwnerConsole' ? { windowId: m.windowId } : undefined);
    emit({ event: 'owner-console-result', requestId: m.requestId, action: m.action, ...result });
  } catch {
    emit({ event: 'owner-console-result', requestId: m.requestId, action: m.action, error: 'Owner console unavailable' });
  }
}
lines.on('line', line => {
  let m: any;
  try { m = JSON.parse(line); } catch { emit({ event: 'error', message: 'Invalid manager message' }); return; }
  const ownerConsoleRequestId = typeof m.requestId === 'string' && m.requestId.length <= 64;
  if (m.action === 'closeOwnerConsole' && ownerConsoleRequestId) {
    trackUrgent(ownerConsoleRequest(m));
    return;
  }
  const sharing = m.action === 'public-sharing' && typeof m.requestId === 'string' && m.requestId.length <= 64;
  if (sharing && ['stop', 'revoke', 'suspend'].includes(m.payload?.operation)) {
    // Retirement bypasses both the normal newline queue and an updater tick.
    sharingEpoch++; trackUrgent(sharingRequest(m, sharingEpoch)); return;
  }
  let retirement = Promise.resolve();
  if (m.action === 'stop' || m.action === 'quit') {
    sharingEpoch++;
    retirement = ipc('public-sharing-stop').then(() => {}, () => {});
    trackUrgent(retirement);
  }
  const epoch = sharingEpoch;
  work = work.then(async () => {
  try {
    if (m.action === 'start') await start(m.settings);
    else if (m.action === 'stop' || m.action === 'quit') { await retirement; quitting = m.action === 'quit'; await stop(); if (quitting && !busy) process.exit(0); }
    else if (sharing) await sharingRequest(m, epoch);
    else if (m.action === 'openOwnerConsole' && ownerConsoleRequestId) await ownerConsoleRequest(m);
    else if (['account-users', 'account-setup', 'account-recovery'].includes(m.action) && typeof m.requestId === 'string' && m.requestId.length <= 64) {
      try {
        if (busy || stopping || quitting) throw Error('Busy');
        emit({ event: 'account-result', requestId: m.requestId, action: m.action, ...await ipc(m.action, m.userId) });
      } catch { emit({ event: 'account-result', requestId: m.requestId, action: m.action, error: 'Account action unavailable. Update Switchboard or retry when it is idle.' }); }
    }
    else if (m.action === 'status' && controller) {
      if (busy) { const live = await ipc('sharing-status').catch(() => undefined); const sharing = epoch === sharingEpoch ? live : undefined; emit({ event: 'status', ...latestStatus, sharing, eligible: false, job: controller.journal?.job && { ...controller.journal.job, state: controller.journal.phase } }); return; }
      const status = await ipc('status');
      if (status.ready && !controller.s.token) { const paired = await ipc('pair'); controller.s.token = paired.token; emit({ event: 'paired' }); }
      if (epoch !== sharingEpoch) status.sharing = undefined;
      latestStatus = status;
      emit({ event: 'status', ...status });
    } else if (['check', 'update', 'cancel'].includes(m.action)) { await ipc(m.action); emit({ event: 'accepted', action: m.action }); }
    else throw Error('Action unavailable');
  } catch { emit({ event: 'error', message: 'The action could not complete. Check the selected paths, port and recovery journal.' }); }
}); });
let attempts = 0;
const timer = setInterval(() => {
  if (quitting || stopping || starting || !controller?.s.token || busy || sharingActive) return;
  busy = true;
  updaterWork = runUpdaterTick();
}, 2000);
async function runUpdaterTick() {
  try {
    await controller!.tick();
  } catch {
    if (controller && !controller.childAlive() && controller.journal?.phase !== 'recovery-required') {
      if (attempts++ >= 3) { emit({ event: 'server-failed', message: 'The server stopped repeatedly. Inspect logs before starting it again.' }); quitting = true; return; }
      try { await controller.stop(); await controller.start(controller.current(), true); await controller.ready(); await controller.api('open', {}); } catch { emit({ event: 'error', message: 'Server restart failed. Stop and inspect the updater journal.' }); }
    }
  } finally { busy = false; if (quitting) { await stop(); process.exit(0); } }
}
async function exit() {
  quitting = true;
  sharingEpoch++;
  trackUrgent(ipc('retireOwnerConsole').then(() => {}, () => {}));
  await ipc('public-sharing-stop').catch(() => {});
  if (busy) return;
  clearInterval(timer);
  await work;
  await Promise.all(urgentWork);
  await stop();
  process.exit(0);
}
lines.once('close', () => { void exit(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void exit(); });

import { X509Certificate } from 'node:crypto';
import { all, one, run, db } from './db.ts';
import { describe, parseCA } from './ca-review.ts';
import { activate, retire, inspectionEnabled } from './outbound-transport.ts';
import { disabledReason } from './launcher-policy.ts';
import { HttpError } from './http.ts';

let busy = false;
let effective: number | null = null;
let expiry: NodeJS.Timeout | undefined;
const latest = () => one('SELECT * FROM outbound_changes ORDER BY revision DESC LIMIT 1');
const desired = () =>
  all(
    'SELECT a.*,u.username AS approver FROM outbound_authorities a LEFT JOIN users u ON a.approved_by=u.id ORDER BY a.created_at DESC',
  );
export function listTrust() {
  const change = latest();
  return {
    inspectionEnabled,
    disabledReason,
    entries: desired().map(({ pem, ...entry }) => ({ ...entry, ...describe(new X509Certificate(pem)) })),
    revision: change?.revision ?? 0,
    effective,
    change,
    busy,
    paused: !disabledReason && effective === null,
  };
}

// Timers are capped at a signed 32-bit delay. Only the final wake retires pools.
function scheduleExpiry(deadline: number) {
  expiry = setTimeout(
    () => {
      if (Date.now() < deadline) scheduleExpiry(deadline);
      else void refreshTrust().catch(() => {});
    },
    Math.max(1, Math.min(2147483647, deadline - Date.now())),
  ).unref();
}

function rebuild() {
  const revision = latest()?.revision ?? 0;
  try {
    const valid = desired().filter((row) => new X509Certificate(row.pem).validToDate.getTime() > Date.now());
    const anchors = valid.map((row) => parseCA(row.pem).toString());
    activate(anchors, () => {
      run(
        "UPDATE outbound_changes SET activation='active',activated_at=coalesce(activated_at,?) WHERE revision=?",
        Date.now(),
        revision,
      );
    });
    effective = revision;
    if (valid.length) {
      const deadline = Math.min(...valid.map((row) => new X509Certificate(row.pem).validToDate.getTime()));
      scheduleExpiry(deadline);
    }
  } catch {
    run("UPDATE outbound_changes SET activation='failed',failed_at=? WHERE revision=?", Date.now(), revision);
  }
}

async function rotate(commit?: () => void) {
  if (disabledReason) throw new HttpError(403, disabledReason);
  if (busy) throw new HttpError(409, 'Certificate activation already in progress.');
  busy = true;
  effective = null;
  clearTimeout(expiry);
  try {
    await retire();
    try {
      commit?.();
    } finally {
      rebuild();
    }
  } finally {
    busy = false;
  }
}

export async function refreshTrust() {
  await rotate();
  return listTrust();
}

export async function retryActivation() {
  if (effective !== null) return listTrust();
  return refreshTrust();
}

type Intent = { operation: string; actor: string; fingerprint: string; action: 'approve' | 'remove' };
export async function mutate(intent: Intent, consume?: () => string) {
  const { operation, actor, fingerprint, action } = intent;
  const lookup = () => one('SELECT * FROM outbound_changes WHERE operation=?', operation);
  const prior = lookup();
  if (prior) {
    if (prior.actor !== actor || prior.action !== action || prior.fingerprint !== fingerprint)
      throw new HttpError(409, 'Operation already used.');
    return prior;
  }
  if (busy || effective === null) throw new HttpError(503, 'Retry certificate activation first.');
  const existing = one('SELECT fingerprint FROM outbound_authorities WHERE fingerprint=?', fingerprint);
  if (!!existing === (action === 'approve'))
    throw new HttpError(409, existing ? 'CA already trusted.' : 'CA already removed.');
  const pem = consume?.();
  await rotate(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (action === 'approve') {
        if (!pem || parseCA(pem).fingerprint256 !== fingerprint)
          throw new HttpError(400, 'Review the certificate again.');
        run('INSERT INTO outbound_authorities VALUES(?,?,?,?)', fingerprint, pem, actor, Date.now());
      } else run('DELETE FROM outbound_authorities WHERE fingerprint=?', fingerprint);
      run(
        'INSERT INTO outbound_changes(operation,action,actor,fingerprint,created_at) VALUES(?,?,?,?,?)',
        operation,
        action,
        actor,
        fingerprint,
        Date.now(),
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  });
  return lookup()!;
}

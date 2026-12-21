import { randomUUID } from 'node:crypto';
import { withPreviewIO } from '../shared/activity-preview-io.ts';
import { assertPreviewIsolation, checkpointPreviews, invalidatePreviews, openPreviewStore, previewGeneration } from '../shared/activity-preview-store.ts';
import { composePreviewInstance, sha256 } from './crypto.ts';
import { db, one, run } from './db.ts';
import { HttpError } from './http.ts';

type State = ReturnType<typeof previewGeneration>;
const key = 'activity-preview-checkpoint';
const saved = (): string | undefined => one('SELECT value FROM instance_settings WHERE key = ?', key)?.value;
const save = (value: string) => run('INSERT INTO instance_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
const digest = (state: State) => sha256([state.identity.storeId, state.generation, state.checkpoint].join(':'));

export class PreviewCheckpointError extends HttpError {
  constructor() { super(503, 'Could not update preview storage. Retry the change.'); }
}

// Only coalesce changes within one synchronous transaction (or a single cascading DELETE).
let batch: { published?: string } | undefined;
export function checkpointBatch<T>(operation: () => T): T {
  if (batch) return operation();
  batch = {};
  try { return operation(); } finally { batch = undefined; }
}

/**
 * SQLite runs these connection-local triggers inside the writer transaction, including
 * foreign key cascades. Publish a fresh nonce to the volume *before* SQLite can commit
 * its counterpart. A rollback, interrupted commit or one-sided restore breaks the pair.
 * Never write a second checkpoint over a mismatch, even while the server is running.
 */
export function openComposePreviews(root: string | undefined, excluded: string[]) {
  let active: State | undefined;
  let writeFailed = false;
  db.function('advance_preview_checkpoint', previous => {
    if (batch?.published && previous === batch.published) return previous;
    let next: string;
    if (root && active) {
      try {
        if (previous !== digest(active)) throw Error('Preview database checkpoint changed');
        active.checkpoint = checkpointPreviews(root, excluded, active);
        writeFailed = false;
        next = digest(active);
      } catch {
        // Abort the current statement. Never acknowledge a change against a still
        // paired volume if we could not durably advance it first.
        writeFailed = true;
        throw new PreviewCheckpointError();
      }
    } else {
      // When unmounted, keep retention and account changes working. A database-only
      // nonce forces retirement before the volume can be used again.
      next = randomUUID();
    }
    if (batch) batch.published = next;
    return next;
  });
  for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
    const row = action === 'DELETE' ? 'OLD' : 'NEW';
    const advance = `UPDATE instance_settings SET value = advance_preview_checkpoint(value) WHERE key = '${key}';`;
    db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS preview_output_${action} AFTER ${action} ON main.audit_outputs
      BEGIN ${advance} END;
      CREATE TEMP TRIGGER IF NOT EXISTS preview_policy_${action} AFTER ${action} ON main.instance_settings
      WHEN ${row}.key = 'activity-output-retention'
      BEGIN ${advance} END;`);
  }

  if (!root) return;
  // The container prepares the mount. Never fall back to a newly created local directory.
  assertPreviewIsolation(root, excluded);
  const instance = composePreviewInstance();
  const previous = saved();
  const pending = previous?.match(/^pending:([a-f0-9-]{36})$/)?.[1];
  const resume = withPreviewIO(root, false, io => pending && io.list().every(name => name === 'store.tmp'));
  openPreviewStore(root, excluded, instance, {
    storeId: resume ? pending : undefined,
    claim: identity => save('pending:' + identity.storeId),
  });
  let state = previewGeneration(root, excluded, instance);
  if (!state.checkpoint || previous !== digest(state)) {
    // Retire the verified store before pairing it again. If interrupted, the retiring
    // flag or mismatched checkpoint will cause another retirement on the next open.
    invalidatePreviews(root, excluded, instance);
    state = previewGeneration(root, excluded, instance);
    state.checkpoint = checkpointPreviews(root, excluded, state);
    save(digest(state));
  }
  active = state;
  function verify(current: State) {
    if (!active || writeFailed || current.retiring || current.generation !== active.generation || current.identity.storeId !== active.identity.storeId ||
        current.checkpoint !== active.checkpoint || digest(current) !== saved()) {
      throw Error('Preview checkpoints disagree');
    }
  }
  verify(previewGeneration(root, excluded, instance));
  return { root, excluded, instance, storeId: state.identity.storeId, generation: sha256(state.generation + ':' + state.identity.storeId), verify };
}

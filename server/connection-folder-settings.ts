import { connectionCatalogueChanged } from './connection-events.ts';
import type { Context } from 'hono';
import type { Env } from './auth.ts';
import { onAccessChange } from './access-events.ts';
import { findMethod, toView } from './connections.ts';
import { decrypt, encrypt, randomId, randomToken, sha256 } from './crypto.ts';
import { db, now, one, run } from './db.ts';
import { assertFolderConnected, getFolderAccessChange, recordFolderAccessChange } from './folder-access-changes.ts';
import { HttpError, badRequest, notFound } from './http.ts';
import { plugins } from './plugins/manager.ts';
import type { FolderSettings } from './plugins/api.ts';
import { originKey, requestOrigin } from './request-origin.ts';

type Handle = { kind: 'location' | 'selection'; value: string } | { kind: 'cursor'; value: string; location: string };
type Actor = { userId: string; issuer: string; origin: string; tokenId?: string; sessionHash?: string };
type Target = { connectionId?: string; providerId: string; serviceId: string; methodId: string; revision?: string };
type Draft = Target & {
  actor: Actor;
  provider: FolderSettings;
  expires: number;
  lifetime: AbortController;
  handles: Map<string, Handle>;
  mutationId: string;
  armedDigest?: string;
  busy: boolean;
};

const drafts = new Map<string, Draft>();
const maxHandles = 2048;
const draftTtl = 5 * 60_000;

function live(actor: Actor) {
  if (actor.tokenId) return !!one(`SELECT 1 FROM api_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.id = ? AND t.user_id = ? AND t.connection_ids IS NULL AND (t.audience IS NULL OR t.audience != 'mcp')
      AND (t.origin_key IS NULL OR t.origin_key = ?)
      AND (t.expires_at IS NULL OR t.expires_at > ?) AND u.disabled = 0`, actor.tokenId, actor.userId, actor.origin, now());
  return !!one(`SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.user_id = ? AND COALESCE(s.origin_key, 'local') = ?
      AND s.expires_at > ? AND u.disabled = 0`, actor.sessionHash, actor.userId, actor.origin, now());
}

function assertActor(actor: Actor) {
  if (!live(actor) || requestOrigin.getStore()?.signal.aborted) throw new HttpError(401, 'Sign in again');
}

export function folderSettingsActor(c: Context<Env>): Actor {
  const token = c.get('token');
  if (token?.connectionIds) throw new HttpError(403, 'This token is limited to specific connections');
  const userId = c.get('user').id;
  const origin = originKey();
  const session = c.get('sessionToken');
  const sessionHash = session ? sha256(session) : undefined;
  const actor = { userId, tokenId: token?.id, sessionHash, origin, issuer: sha256(JSON.stringify([userId, origin, token?.id, sessionHash])) };
  assertActor(actor);
  return actor;
}

function providerFor(serviceId: string, methodId: string) {
  const installed = plugins.serviceOwner(serviceId);
  const method = installed && findMethod(installed.service, methodId);
  if (!method || method.unavailable || !method.folderSettings) throw new HttpError(409, 'folder_settings_unavailable');
  return { provider: method.folderSettings, providerId: installed!.pluginId };
}

function saved(actor: Actor, id: string) {
  const row = one(`SELECT c.*, f.revision, f.allow_write, f.display_label, f.provider_id, f.root_id, f.owner_write_incarnation, f.peer_write_history FROM connections c
    JOIN folder_connection_settings f ON f.connection_id = c.id
    WHERE c.id = ? AND c.user_id = ? AND c.peer_id IS NULL`, id, actor.userId);
  if (!row) throw notFound('Connection not found');
  return row;
}

function issueMutation(draft: Draft) {
  run('INSERT INTO folder_mutation_fences(user_id,mutation_id,fenced) VALUES(?,?,0)', draft.actor.userId, draft.mutationId);
}

function fenceMutation(draft: Draft) {
  run('UPDATE folder_mutation_fences SET fenced = 1 WHERE user_id = ? AND mutation_id = ?', draft.actor.userId, draft.mutationId);
}

function discard(key: string, fence = true) {
  const draft = drafts.get(key);
  if (!draft) return;
  if (fence) fenceMutation(draft);
  drafts.delete(key);
  draft.lifetime.abort();
  draft.handles.clear();
}

export function retireConnectionFolderDrafts(connectionId: string) {
  for (const [key, draft] of drafts) if (draft.connectionId === connectionId) discard(key);
}

function sweepDrafts() {
  for (const [key, draft] of drafts) {
    let current = false;
    try {
      const currentMethod = providerFor(draft.serviceId, draft.methodId);
      current = currentMethod.provider === draft.provider && currentMethod.providerId === draft.providerId;
    } catch {}
    if (draft.expires <= now() || !current || !live(draft.actor)) discard(key);
  }
}

export function startFolderSettingsCleanup() {
  // The runtime has exclusive ownership of the database. After restart the
  // former process's in-memory drafts cannot accept a delayed save.
  run('UPDATE folder_mutation_fences SET fenced = 1 WHERE fenced = 0');
  const timer = setInterval(sweepDrafts, 5_000);
  timer.unref();
  const unsubscribe = onAccessChange(sweepDrafts);
  return () => {
    clearInterval(timer);
    unsubscribe();
    for (const key of drafts.keys()) discard(key);
  };
}

function required(input: unknown): string {
  if (typeof input !== 'string' || !input || input.length > 200) throw badRequest('Invalid folder settings request');
  return input;
}

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Invalid folder settings request');
  return input as Record<string, unknown>;
}

function draftFor(actor: Actor, key: string, retireInvalid = true) {
  assertActor(actor);
  const draft = drafts.get(key);
  if (!draft || draft.actor.issuer !== actor.issuer) throw new HttpError(409, 'folder_draft_expired');
  if (draft.expires <= now()) {
    if (retireInvalid) discard(key);
    throw new HttpError(409, 'folder_draft_expired');
  }
  try {
    const currentMethod = providerFor(draft.serviceId, draft.methodId);
    if (currentMethod.provider !== draft.provider || currentMethod.providerId !== draft.providerId) throw new Error();
  } catch {
    if (retireInvalid) discard(key);
    throw new HttpError(409, 'folder_draft_expired');
  }
  if (draft.connectionId) {
    try {
      assertFolderConnected(draft.connectionId);
      const row = saved(actor, draft.connectionId);
      if (row.revision !== draft.revision || row.provider_id !== draft.providerId) throw new HttpError(409, 'folder_settings_conflict');
    } catch (error) {
      if (retireInvalid) discard(key);
      throw error;
    }
  }
  return draft;
}

function handle(key: string, draft: Draft, value: Handle) {
  if (draft.handles.size >= maxHandles) {
    discard(key);
    throw new HttpError(409, 'folder_draft_exhausted');
  }
  const opaque = randomToken();
  draft.handles.set(opaque, value);
  return opaque;
}

async function native<T>(actor: Actor, key: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch {
    draftFor(actor, key);
    throw new HttpError(409, 'folder_selection_unavailable');
  }
}

export async function openFolderDraft(actor: Actor, value: unknown) {
  assertActor(actor);
  sweepDrafts();
  const input = object(value);
  const connectionId = input.connectionId === undefined ? undefined : required(input.connectionId);
  const row = connectionId ? saved(actor, connectionId) : undefined;
  if (row) assertFolderConnected(row.id);
  const serviceId = row?.service_id ?? required(input.serviceId);
  const methodId = row?.method_id ?? required(input.methodId);
  const { provider, providerId } = providerFor(serviceId, methodId);
  if (row && row.provider_id !== providerId) throw new HttpError(409, 'folder_settings_unavailable');
  if (drafts.size >= 128 || [...drafts.values()].filter(draft => draft.actor.issuer === actor.issuer).length >= 4) {
    throw new HttpError(429, 'folder_draft_limit');
  }
  const key = randomToken();
  const draft: Draft = {
    actor, provider, providerId, connectionId, serviceId, methodId, revision: row?.revision,
    expires: now() + draftTtl, lifetime: new AbortController(), handles: new Map(), mutationId: randomToken(), busy: false,
  };
  drafts.set(key, draft);
  const publicEntry = requestOrigin.getStore()?.signal;
  if (publicEntry) {
    const retire = () => discard(key);
    publicEntry.addEventListener('abort', retire, { once: true });
    draft.lifetime.signal.addEventListener('abort', () => publicEntry.removeEventListener('abort', retire), { once: true });
  }
  try {
    const location = await native(actor, key, () => provider.open({
      currentBinding: row ? decrypt(row.credentials_enc) : undefined, signal: draft.lifetime.signal,
    }));
    draftFor(actor, key);
    issueMutation(draft);
    return {
      draftId: key, location: handle(key, draft, { kind: 'location', value: location.location }),
      mutationId: draft.mutationId, saved: row ? { path: location.path, allowWrite: !!row.allow_write, revision: row.revision, displayLabel: row.display_label ?? row.name, unavailable: location.unavailable === true } : undefined,
    };
  } catch (error) {
    discard(key, false);
    throw error;
  }
}

export async function browseFolderDraft(actor: Actor, key: string, value: unknown) {
  const input = object(value);
  const draft = draftFor(actor, key);
  const locationKey = required(input.location);
  const location = draft.handles.get(locationKey);
  const cursor = input.cursor === undefined ? undefined : draft.handles.get(required(input.cursor));
  if (location?.kind !== 'location' || (input.cursor !== undefined && (cursor?.kind !== 'cursor' || cursor.location !== locationKey))) {
    throw badRequest('Invalid folder handle');
  }
  if (draft.busy) throw new HttpError(409, 'folder_draft_busy');
  draft.busy = true;
  try {
    const page = await native(actor, key, () => draft.provider.browse({ location: location.value, cursor: cursor?.value, signal: draft.lifetime.signal }));
    draftFor(actor, key);
    if (page.children.length > 100) throw new HttpError(409, 'folder_listing_limit');
    return {
      name: page.name, path: page.path,
      parent: page.parent === undefined ? undefined : handle(key, draft, { kind: 'location', value: page.parent }),
      selection: page.selection === undefined ? undefined : handle(key, draft, { kind: 'selection', value: page.selection }),
      children: page.children.map(child => ({
        name: child.name, selectable: child.selectable, location: handle(key, draft, { kind: 'location', value: child.location }),
      })),
      nextCursor: page.nextCursor === undefined ? undefined : handle(key, draft, { kind: 'cursor', value: page.nextCursor, location: locationKey }),
    };
  } finally { draft.busy = false; }
}

export function cancelFolderDraft(actor: Actor, key: string) {
  assertActor(actor);
  if (drafts.get(key)?.actor.issuer === actor.issuer) discard(key);
  return { cancelled: true };
}

export function renewFolderMutation(actor: Actor, key: string) {
  const draft = draftFor(actor, key);
  if (draft.busy) throw new HttpError(409, 'folder_draft_busy');
  fenceMutation(draft);
  draft.mutationId = randomToken();
  draft.armedDigest = undefined;
  issueMutation(draft);
  return { mutationId: draft.mutationId };
}

function receiptFor(actor: Actor, mutationId: string) {
  return one(`SELECT * FROM folder_settings_receipts WHERE user_id = ? AND issuer = ? AND mutation_id = ?`,
    actor.userId, actor.issuer, mutationId);
}

export function folderMutationStatus(actor: Actor, mutationId: string) {
  assertActor(actor);
  const receipt = one('SELECT connection_id, revision, response FROM folder_settings_receipts WHERE user_id = ? AND mutation_id = ?',
    actor.userId, mutationId);
  if (receipt) {
    const accessChangeId = JSON.parse(receipt.response).accessChange?.id;
    const accessChange = accessChangeId ? getFolderAccessChange(actor.userId, accessChangeId) : undefined;
    return { state: 'committed', connectionId: receipt.connection_id, revision: receipt.revision, accessChange };
  }
  const fenced = one('SELECT 1 FROM folder_mutation_fences WHERE user_id = ? AND mutation_id = ? AND fenced = 1', actor.userId, mutationId);
  return { state: fenced ? 'uncommitted' : 'unknown' };
}

function resultFor(actor: Actor, connectionId: string, revision: string, accessChange?: ReturnType<typeof recordFolderAccessChange>) {
  return { status: 'connected', connection: toView(saved(actor, connectionId)), revision, accessChange };
}

export async function saveFolderSettings(actor: Actor, target: Omit<Target, 'revision' | 'serviceId' | 'methodId' | 'providerId'> &
  { serviceId?: unknown; methodId?: unknown }, value: unknown, requestedName?: unknown) {
  assertActor(actor);
  const request = object(value);
  const key = required(request.draftId);
  const mutationId = required(request.mutationId);
  const selectionKey = request.selection === undefined ? undefined : required(request.selection);
  const keep = request.keepCurrent === true;
  const write = request.allowWrite;
  if (typeof write !== 'boolean' || keep === (selectionKey !== undefined)) throw badRequest('Choose one folder and write mode');
  if (requestedName !== undefined && (typeof requestedName !== 'string' || !requestedName.trim() ||
      requestedName.length > 120 || /[\p{Cc}]/u.test(requestedName))) {
    throw badRequest('Invalid folder display name');
  }
  const displayLabel = typeof requestedName === 'string' ? requestedName.trim() : undefined;
  const digest = sha256(JSON.stringify([target.connectionId, target.serviceId, target.methodId, key, selectionKey, keep, write,
    request.expectedRevision, displayLabel]));
  const existing = receiptFor(actor, mutationId);
  if (existing) {
    if (existing.request_digest !== digest) throw new HttpError(409, 'folder_mutation_conflict');
    return JSON.parse(existing.response) as ReturnType<typeof resultFor>;
  }
  const draft = draftFor(actor, key);
  if (draft.mutationId !== mutationId || (draft.armedDigest && draft.armedDigest !== digest)) {
    throw new HttpError(409, 'folder_mutation_conflict');
  }
  if (draft.connectionId !== target.connectionId || (target.serviceId !== undefined && draft.serviceId !== target.serviceId) ||
      (target.methodId !== undefined && draft.methodId !== target.methodId) || draft.revision !== request.expectedRevision ||
      (keep && !draft.connectionId)) {
    throw new HttpError(409, 'folder_settings_conflict');
  }
  const selection = selectionKey === undefined ? undefined : draft.handles.get(selectionKey);
  if (!keep && selection?.kind !== 'selection') throw badRequest('Invalid folder selection');
  if (draft.busy) throw new HttpError(409, 'folder_draft_busy');
  draft.busy = true;
  draft.armedDigest = digest;
  let prepared: Awaited<ReturnType<FolderSettings['prepare']>> | undefined;
  function releasePrepared() {
    const pin = prepared;
    prepared = undefined;
    try { pin?.release(); } catch { /* The database outcome is already determined. */ }
  }
  try {
    const current = draft.connectionId ? saved(actor, draft.connectionId) : undefined;
    const prepareInput = selection ? { selection: selection.value } : current && write && !current.allow_write
      ? { currentBinding: decrypt(current.credentials_enc) } : undefined;
    if (prepareInput) prepared = await native(actor, key, () => draft.provider.prepare({
      ...prepareInput, allowWrite: write, signal: draft.lifetime.signal,
    }));
    db.exec('BEGIN IMMEDIATE');
    let connectionId: string;
    let result: ReturnType<typeof resultFor>;
    const revision = randomToken();
    let accessChange: ReturnType<typeof recordFolderAccessChange> | undefined;
    try {
      draftFor(actor, key, false);
      if (!one('SELECT 1 FROM folder_mutation_fences WHERE user_id = ? AND mutation_id = ? AND fenced = 0', actor.userId, mutationId)) {
        throw new HttpError(409, 'folder_mutation_conflict');
      }
      try { prepared?.assertCurrent(); }
      catch { throw new HttpError(409, 'folder_selection_unavailable'); }
      if (draft.connectionId) {
        const row = saved(actor, draft.connectionId);
        if (row.service_id !== draft.serviceId || row.method_id !== draft.methodId) throw new HttpError(409, 'folder_settings_conflict');
        connectionId = row.id;
        const label = displayLabel ?? row.display_label ?? row.name;
        run('UPDATE connections SET credentials_enc = ?, updated_at = ? WHERE id = ?',
          selection && prepared ? encrypt(prepared.binding) : row.credentials_enc, now(), connectionId);
        run('UPDATE folder_connection_settings SET revision = ?, allow_write = ?, display_label = ?, root_id = ?, owner_write_incarnation = ? WHERE connection_id = ?',
          revision, +write, label, selection ? randomToken() : row.root_id,
          row.allow_write && !write ? randomToken() : row.owner_write_incarnation, connectionId);
        if (selection) {
          run('DELETE FROM folder_root_token_grants WHERE connection_id = ?', connectionId);
          run('DELETE FROM folder_root_peer_grants WHERE connection_id = ?', connectionId);
        }
        else if (row.allow_write && !write) run('UPDATE folder_root_token_grants SET write_incarnation = NULL WHERE connection_id = ?', connectionId);
        if (selection || (row.allow_write && !write)) {
          accessChange = recordFolderAccessChange(actor.userId, connectionId, label, selection ? 'replace' : 'reduce', row.revision,
            row.peer_write_history === 0);
        }
      } else {
        connectionId = randomId('c');
        const name = `Local-folder-${connectionId.slice(-8)}`;
        const stamp = now();
        run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,created_at,updated_at,kind)
          VALUES(?,?,?,?,?,?,?,?,?,?)`, connectionId, actor.userId, draft.serviceId, draft.methodId, name,
          encrypt({}), encrypt(prepared!.binding), stamp, stamp, plugins.service(draft.serviceId)?.kind ?? 'http');
        run('INSERT INTO folder_connection_settings(connection_id,revision,allow_write,display_label,provider_id,root_id,peer_write_history) VALUES(?,?,?,?,?,?,0)',
          connectionId, revision, +write, displayLabel ?? name, draft.providerId, randomToken());
      }
      result = resultFor(actor, connectionId, revision, accessChange);
      run(`INSERT INTO folder_settings_receipts(user_id,mutation_id,issuer,request_digest,connection_id,revision,response)
        VALUES(?,?,?,?,?,?,?)`, actor.userId, mutationId, actor.issuer, digest, connectionId, revision, JSON.stringify(result));
      run('DELETE FROM folder_mutation_fences WHERE user_id = ? AND mutation_id = ?', actor.userId, mutationId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      // When the draft changed during prepare, retire and persist the fence
      // outside the rolled-back transaction.
      try { draftFor(actor, key); } catch {}
      throw error;
    }
    releasePrepared();
    discard(key, false);
    connectionCatalogueChanged();
    return result;
  } finally {
    releasePrepared();
    draft.busy = false;
  }
}

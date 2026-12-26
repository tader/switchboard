import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { config } from './config.ts';
import { checkpointBatch, openComposePreviews } from './compose-previews.ts';
import { all, db, one, run } from './db.ts';
import { encrypt, decrypt } from './crypto.ts';
import { badRequest, notFound, HttpError } from './http.ts';
import type { OutputPreviewRule } from './plugins/api.ts';
import { openPreviewStore, syncDirectory, previewGeneration, removePreviewFile, previewFilePattern, assertOwnedPreviewStore, readPreviewFile, writePreviewFile, listPreviewFiles, previewFileExists } from '../shared/activity-preview-store.ts';

export const OUTPUT_LIMIT = 16 * 1024;
export const OUTPUT_INPUT_LIMIT = 1024 * 1024;
let store: { root: string; generation: string; excluded: string[]; instance: string; storeId: string;
  verify?: (current: ReturnType<typeof previewGeneration>) => void } | undefined;
const policyKey = 'activity-output-retention';
export function outputPolicy(): { hours: number; revision: number } {
  return JSON.parse(one('SELECT value FROM instance_settings WHERE key = ?', policyKey)?.value ?? '{"hours":4,"revision":0}');
}
function transaction<T>(f: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = checkpointBatch(f); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export function initOutputStore() {
  store = undefined;
  try {
    if (config.compose) {
      store = openComposePreviews(config.previewRoot, [config.dataDir, config.root]);
      if (store) sweepOutputs();
      return;
    }
    if (!config.previewRoot || !config.previewRestoreSafe || !config.previewInstance || !config.previewEpoch || !config.previewStoreId) return;
    const excluded = [config.dataDir, config.root, ...JSON.parse(config.previewExcludedRoots ?? '[]')];
    if (assertOwnedPreviewStore(config.previewRoot, excluded, config.previewInstance).storeId !== config.previewStoreId) throw Error('Preview store binding changed');
    openPreviewStore(config.previewRoot, excluded, config.previewInstance);
    const state = previewGeneration(config.previewRoot, excluded, config.previewInstance);
    const generation = fencedGeneration(state.generation);
    store = { root: config.previewRoot, generation, excluded, instance: config.previewInstance, storeId: state.identity.storeId };
    sweepOutputs();
  } catch { store = undefined; console.warn('Activity output capture omitted: isolated preview storage unavailable'); }
}
function fencedGeneration(generation: string) {
  return createHash('sha256').update(generation + ':' + config.previewEpoch).digest('hex');
}
function file(capture: string) {
  if (!store || !/^[a-f0-9-]{36}$/.test(capture)) throw Error('Preview storage unavailable');
  const state = previewGeneration(store.root, store.excluded, store.instance);
  if (store.verify) store.verify(state);
  else if (state.retiring || fencedGeneration(state.generation) !== store.generation || state.identity.storeId !== store.storeId) throw Error('Preview generation retired');
  return path.join(store.root, 'preview-' + store.storeId + '-' + capture + '.enc');
}
/** The startup and minute-timer path share recovery: no process restart is needed. */
export function maintainOutputs() {
  if (!store) { initOutputStore(); if (!store) sweepOutputs(); return; }
  try { sweepOutputs(); } catch {
    store = undefined;
    if (config.compose) initOutputStore();
  }
}
export function sweepOutputs(time = Date.now()) {
  if (store?.verify) store.verify(previewGeneration(store.root, store.excluded, store.instance));
  transaction(() => {
    run("UPDATE audit_log SET output_state = 'expired' WHERE id IN (SELECT audit_id FROM audit_outputs WHERE expires_at <= ?)", time);
    run('DELETE FROM audit_outputs WHERE expires_at <= ?', time);
    if (store) {
      run("UPDATE audit_log SET output_state = 'unavailable' WHERE id IN (SELECT audit_id FROM audit_outputs WHERE generation != ?)", store.generation);
      run('DELETE FROM audit_outputs WHERE generation != ?', store.generation);
    }
  });
  if (!store) return;
  for (const row of all('SELECT capture_id FROM audit_output_unlinks')) {
    removePreviewFile(store.root, path.basename(file(row.capture_id)), store.excluded, store.instance);
    run('DELETE FROM audit_output_unlinks WHERE capture_id = ?', row.capture_id);
  }
  for (const name of listPreviewFiles(store.root, store.excluded, store.instance)) {
    const match = name.match(previewFilePattern);
    if (!match || match[1] !== store.storeId) continue; // Unknown sentinels/directories are never ours to delete.
    const capture = match[2];
    if (name.endsWith('.tmp') || !one('SELECT 1 FROM audit_outputs WHERE capture_id = ? AND generation = ?', capture, store.generation)) {
      removePreviewFile(store.root, name, store.excluded, store.instance);
    }
  }
  // Missing files also revoke metadata (including files removed outside the app).
  for (const r of all('SELECT audit_id, capture_id FROM audit_outputs')) if (!previewFileExists(store.root, path.basename(file(r.capture_id)), store.excluded, store.instance)) {
    run("UPDATE audit_log SET output_state = 'unavailable' WHERE id = ?", r.audit_id);
    run('DELETE FROM audit_outputs WHERE audit_id = ?', r.audit_id);
  }
  syncDirectory(store.root);
}
export function outputCaptureAvailability(): { available: boolean; reason: 'ready' | 'restore-unsupported' | 'not-provisioned' | 'storage-unavailable' } {
  if (!config.compose && (!config.previewRestoreSafe || !config.previewInstance || !config.previewEpoch || !config.previewStoreId)) return { available: false, reason: 'restore-unsupported' };
  if (!config.previewRoot) return { available: false, reason: 'not-provisioned' };
  if (!store) return { available: false, reason: 'storage-unavailable' };
  try {
    file('00000000-0000-0000-0000-000000000000');
    fs.accessSync(store.root, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return { available: true, reason: 'ready' };
  } catch { return { available: false, reason: 'storage-unavailable' }; }
}
function retentionRevision(policy: ReturnType<typeof outputPolicy>) {
  // Include value and the external restore epoch: a restored numeric revision is not a fresh approval.
  return createHash('sha256').update(JSON.stringify({ ...policy, epoch: config.compose ? store?.generation : config.previewEpoch })).digest('hex');
}
export function outputRetentionSettings() {
  const policy = outputPolicy();
  return { hours: policy.hours, revision: retentionRevision(policy), capture: outputCaptureAvailability() };
}
export function setOutputRetention(hours: unknown, expectedRevision?: string) {
  if (typeof hours !== 'number' || !Number.isSafeInteger(hours) || hours < 0 || hours > Math.floor((Number.MAX_SAFE_INTEGER - Date.now()) / 3600_000)) throw badRequest('Enter a whole number of hours, 0 or greater.');
  transaction(() => {
    const old = outputPolicy();
    if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision))) throw badRequest('Load the current retention policy revision before saving.');
    if (expectedRevision !== undefined && retentionRevision(old) !== expectedRevision) {
      throw Object.assign(new HttpError(409, 'Output preview retention changed. Reload the setting and review your change.'), { code: 'retention_conflict' });
    }
    run('INSERT INTO instance_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', policyKey, JSON.stringify({ hours, revision: old.revision + 1 }));
    if (!hours) {
      run("UPDATE audit_log SET output_state = 'expired' WHERE id IN (SELECT audit_id FROM audit_outputs)");
      run('DELETE FROM audit_outputs');
    } else if (hours < old.hours) run('UPDATE audit_outputs SET expires_at = min(expires_at, captured_at + ?)', hours * 3600_000);
  });
  // A successful disable includes physical removal; failures remain retryable.
  sweepOutputs();
  if (!hours && one('SELECT 1 FROM audit_output_unlinks')) throw new HttpError(503, 'Preview storage is unavailable; deletion will be retried.');
  return outputPolicy();
}
export function outputMetadata(userId: string, id: number, time = Date.now()) {
  const parent = one('SELECT output_state, peer_id, source FROM audit_log WHERE id = ? AND user_id = ?', id, userId);
  if (!parent) throw notFound('Entry not found');
  const r = one('SELECT * FROM audit_outputs WHERE audit_id = ?', id);
  if (parent.peer_id || parent.source === 'plugin') return { state: 'omitted' };
  if (!r) return { state: parent.output_state === 'captured' ? 'unavailable' : parent.output_state };
  if (parent.output_state !== 'captured') return { state: parent.output_state };
  if (time >= r.expires_at || !outputPolicy().hours) return { state: 'expired' };
  if (!store || r.generation !== store.generation) return { state: 'unavailable' };
  return { state: 'retained', captureId: r.capture_id, expiresAt: r.expires_at };
}
export function readOutput(userId: string, id: number, payload: boolean, time = Date.now()): Record<string, unknown> {
  const meta = outputMetadata(userId, id, time);
  if (meta.state !== 'retained') return { ...meta, decisionAt: time };
  const r = one('SELECT * FROM audit_outputs WHERE audit_id = ?', id)!;
  try {
    // Even status checks verify the file/generation; never decrypt for status.
    const location = file(r.capture_id);
    if (!store) throw Error('Preview storage unavailable');
    const ciphertext = readPreviewFile(store.root, path.basename(location), store.excluded, store.instance, store.storeId, OUTPUT_LIMIT * 2 + 2048);
    const bound = payload ? decrypt(ciphertext) : undefined;
    const decisionAt = Math.max(time, Date.now());
    const checked = outputMetadata(userId, id, decisionAt);
    if (checked.state !== 'retained' || checked.captureId !== meta.captureId) return { ...checked, decisionAt };
    if (payload && (bound.owner !== userId || bound.auditId !== id || bound.captureId !== r.capture_id || bound.generation !== r.generation)) throw Error('Invalid preview binding');
    return { ...checked, decisionAt, displayForMs: Math.min(15_000, r.expires_at - decisionAt), ...(payload ? { preview: bound.preview, truncated: bound.truncated === true } : {}) };
  } catch { return { state: 'unavailable', decisionAt: time }; }
}

/** A new object of reviewed string fields only. No unknown or nested values survive. */
export function projectOutput(body: Buffer, rule: OutputPreviewRule, secrets: string[]) {
  if (!body.length || body.length > OUTPUT_LIMIT) return;
  let parsed: any;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const preview: Record<string, string> = Object.create(null);
  for (const [field, spec] of Object.entries(rule.fields)) {
    if (/pass(word|wd)?|secret|token|api[-_]?key|authorization|credential|cookie|session|private[-_]?key/i.test(field) || !Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 1 || spec.maxBytes > OUTPUT_LIMIT) return;
    const v = parsed[field];
    if (typeof v !== 'string' || !v || /[\s\p{C}]/u.test(v) || Buffer.byteLength(v) > Math.min(spec.maxBytes, OUTPUT_LIMIT) || secrets.some(s => s && v.includes(s))) return;
    preview[field] = v;
  }
  if (!Object.keys(preview).length || Buffer.byteLength(JSON.stringify(preview)) > OUTPUT_LIMIT) return;
  return preview;
}

export type OutputSecret = { value: string; kind: 'token' | 'secret' };
const SECRET_NAME = /(pass(word|wd)?|secret|token|api[-_]?key|authorization|credential|cookie|session|signature|private[-_]?key|^key$|^sig$|^code$|^pin$|^otp$|^jwt$)/i;
const PUBLIC_NAME = /^(next_?)?page_?token$|^sync_?token$|^token_?type$|^max_?tokens$/i;
const TOKEN_NAME = /token|authorization/i;
const FULL_MASK = '••••••••';

function masked(value: string, token: boolean) {
  return token && value.length >= 12 && /^[\x21-\x7e]+$/.test(value) ? `${value.slice(0, 3)}•••${value.slice(-3)}` : FULL_MASK;
}

/** Sanitizes complete JSON values before truncation; never stores a raw prefix. */
export function sanitizeOutput(value: unknown, secrets: OutputSecret[]): unknown {
  if (secrets.length > 2048) throw Error('Secret inventory too large');
  const inventory = new Map<string, boolean>();
  let secretBytes = 0;
  for (const secret of secrets) {
    if (typeof secret.value !== 'string' || !secret.value) continue;
    secretBytes += Buffer.byteLength(secret.value);
    if (secretBytes > OUTPUT_INPUT_LIMIT) throw Error('Secret inventory too large');
    inventory.set(secret.value, (inventory.get(secret.value) ?? true) && secret.kind === 'token');
    if (inventory.size > 1024) throw Error('Secret inventory too large');
  }
  const matches = [...inventory].sort((a, b) => b[0].length - a[0].length);
  let nodes = 0, bytes = 0;
  const seen = new Set<object>();
  function cleanString(input: string): string {
    bytes += Buffer.byteLength(input);
    if (bytes > OUTPUT_INPUT_LIMIT) throw Error('Output exceeds capture limit');
    const ranges: { start: number; end: number; token: boolean; value: string }[] = [];
    for (const [secret, token] of matches) {
      for (let at = input.indexOf(secret); at !== -1; at = input.indexOf(secret, at + 1)) {
        if (ranges.length >= 50000) throw Error('Too many secret occurrences');
        ranges.push({ start: at, end: at + secret.length, token, value: secret });
      }
    }
    ranges.sort((a, b) => a.start - b.start || b.end - a.end);
    let result = '', position = 0;
    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i];
      let end = range.end, overlap = false;
      while (i + 1 < ranges.length && ranges[i + 1].start < end) { overlap = true; end = Math.max(end, ranges[++i].end); }
      let replacement = overlap ? FULL_MASK : masked(range.value, range.token);
      if (matches.some(([secret]) => replacement.includes(secret))) replacement = FULL_MASK;
      result += input.slice(position, range.start) + replacement;
      position = end;
    }
    result += input.slice(position);
    return result.replace(/\b(access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|api[_-]?key|authorization|cookie|private[_-]?key)(["']?\s*[:=]\s*["']?)([^"'\r\n,;&}]+)/gi,
      (_match, name: string, separator: string, secret: string) => {
        const candidate = masked(secret, /token/i.test(name) && !/password|secret|private|cookie/i.test(name));
        return name + separator + (matches.some(([known]) => candidate.includes(known)) ? FULL_MASK : candidate);
      });
  }
  function walk(input: unknown, depth: number): unknown {
    if (++nodes > 50000 || depth > 64) throw Error('Output is too complex');
    if (typeof input === 'string') return cleanString(input);
    if (input === null || typeof input === 'boolean') return input;
    if (typeof input === 'number' && Number.isFinite(input)) return inventory.has(String(input)) ? FULL_MASK : input;
    if (typeof input !== 'object' || !input || seen.has(input)) throw Error('Output is not JSON');
    if (!Array.isArray(input) && Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) throw Error('Output is not JSON');
    seen.add(input);
    const result: unknown[] | Record<string, unknown> = Array.isArray(input) ? [] : Object.create(null);
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;
      if (++nodes > 50000) throw Error('Output is too complex');
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !('value' in descriptor)) throw Error('Output is not plain JSON');
      if (Array.isArray(input) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) !== (result as unknown[]).length)) throw Error('Output is not a JSON array');
      const safeKey = cleanString(key);
      if (!Array.isArray(result) && Object.hasOwn(result, safeKey)) throw Error('Redacted keys collide');
      const secretField = SECRET_NAME.test(key) && !PUBLIC_NAME.test(key);
      let item: unknown;
      if (secretField) {
        item = FULL_MASK;
        if (typeof descriptor.value === 'string') {
          bytes += Buffer.byteLength(descriptor.value);
          if (bytes > OUTPUT_INPUT_LIMIT) throw Error('Output exceeds capture limit');
          const token = TOKEN_NAME.test(key) && !/pass|secret|private|cookie/i.test(key) && !matches.some(([secret, isToken]) => !isToken && descriptor.value.includes(secret));
          const candidate = masked(descriptor.value, token);
          if (!matches.some(([secret]) => candidate.includes(secret))) item = candidate;
        }
      } else item = walk(descriptor.value, depth + 1);
      if (Array.isArray(result)) result.push(item); else result[safeKey] = item;
    }
    if (Array.isArray(input) && input.length !== (result as unknown[]).length) throw Error('Output is not a JSON array');
    seen.delete(input);
    return result;
  }
  return walk(value, 0);
}

function boundedOutput(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) <= OUTPUT_LIMIT) return value;
  const marker = '"[Truncated]"';
  function encode(item: unknown, budget: number): string | undefined {
    const complete = JSON.stringify(item);
    if (Buffer.byteLength(complete) <= budget) return complete;
    if (typeof item === 'string') {
      const suffix = '[Truncated]';
      if (Buffer.byteLength(JSON.stringify(suffix)) > budget) return;
      const chars = Array.from(item);
      let low = 0, high = chars.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (Buffer.byteLength(JSON.stringify(chars.slice(0, mid).join('') + suffix)) <= budget) low = mid;
        else high = mid - 1;
      }
      return JSON.stringify(chars.slice(0, low).join('') + suffix);
    }
    if (!item || typeof item !== 'object') return Buffer.byteLength(marker) <= budget ? marker : undefined;
    const array = Array.isArray(item);
    let markerKey = '[truncated]';
    if (!array) while (Object.hasOwn(item, markerKey)) markerKey += '_';
    const tail = array ? marker : JSON.stringify(markerKey) + ':true';
    if (Buffer.byteLength(tail) + 2 > budget) return Buffer.byteLength(marker) <= budget ? marker : undefined;
    let out = array ? '[' : '{';
    const entries = array ? item.map((v, i) => [String(i), v] as const) : Object.entries(item);
    for (const [key, child] of entries) {
      const prefix = (out.length > 1 ? ',' : '') + (array ? '' : JSON.stringify(key) + ':');
      const remaining = budget - Buffer.byteLength(out + prefix + ',' + tail) - 1;
      const encoded = encode(child, remaining);
      if (encoded === undefined) break;
      out += prefix + encoded;
    }
    return out + (out.length > 1 ? ',' : '') + tail + (array ? ']' : '}');
  }
  return JSON.parse(encode(value, OUTPUT_LIMIT) ?? marker);
}

export function outputCaptureFence(): { revision: number; generation: string } | undefined {
  const policy = outputPolicy();
  if (!store || !policy.hours) return;
  try {
    file('00000000-0000-0000-0000-000000000000');
    return { revision: policy.revision, generation: store.generation };
  } catch { return; }
}

/** Bind before work begins; capture only complete, JSON-compatible values. */
export function beginOutputCapture(id: number, owner: string, secrets: OutputSecret[], fence?: ReturnType<typeof outputCaptureFence>): { capture(value: unknown): boolean } | undefined {
  if (one('SELECT 1 FROM audit_outputs WHERE audit_id = ?', id)) return;
  const policy = outputPolicy();
  const parent = one('SELECT output_nonce FROM audit_log JOIN users ON users.id = audit_log.user_id WHERE audit_log.id = ? AND audit_log.user_id = ? AND audit_log.peer_id IS NULL AND audit_log.source != ? AND users.peer_shadow = 0', id, owner, 'plugin');
  if (!parent || !store || !policy.hours || (fence && (fence.revision !== policy.revision || fence.generation !== store.generation))) return;
  const generation = store.generation;
  const nonce = parent.output_nonce;
  if (!nonce) return;
  const captureId = randomUUID();
  let used = false;
  return { capture(value) {
    if (used) return false;
    used = true;
    let preview: unknown;
    let truncated: boolean;
    try {
      const sanitized = sanitizeOutput(value, secrets);
      truncated = Buffer.byteLength(JSON.stringify(sanitized)) > OUTPUT_LIMIT;
      preview = boundedOutput(sanitized);
    } catch { return false; }
    try {
      if (outputPolicy().revision !== policy.revision || !one('SELECT 1 FROM audit_log JOIN users ON users.id = audit_log.user_id WHERE audit_log.id = ? AND audit_log.user_id = ? AND audit_log.output_nonce = ? AND audit_log.peer_id IS NULL AND audit_log.source != ? AND users.peer_shadow = 0', id, owner, nonce, 'plugin') || store?.generation !== generation) return false;
      const capturedAt = Date.now();
      const destination = file(captureId);
      writePreviewFile(store.root, path.basename(destination), encrypt({ preview, truncated, owner, auditId: id, captureId, generation }), store.excluded, store.instance, store.storeId);
      return transaction(() => {
        if (outputPolicy().revision !== policy.revision || !one('SELECT 1 FROM audit_log WHERE id = ? AND user_id = ? AND output_nonce = ?', id, owner, nonce)) return false;
        run('INSERT INTO audit_outputs VALUES(?,?,?,?,?)', id, captureId, generation, capturedAt, capturedAt + policy.hours * 3600_000);
        if (store?.verify) store.verify(previewGeneration(store.root, store.excluded, store.instance));
        run("UPDATE audit_log SET output_state = 'captured' WHERE id = ? AND user_id = ?", id, owner);
        return true;
      });
    } catch { console.warn('Activity output capture omitted: preview storage failed'); return false; }
  } };
}

export function observeOutput(response: Response, id: number, owner: string, secrets: OutputSecret[], projection?:OutputPreviewRule): Response {
  const contentType = response.headers.get('content-type') ?? '';
  const json = /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType);
  const text = /^text\/plain(?:\s*;|$)/i.test(contentType);
  if (projection && (!json || response.status!==200)) return response;
  if (!response.body || (!json && !text)) return response;
  const charsets = contentType.split(';').slice(1).map(part => part.trim()).filter(part => /^charset\b/i.test(part));
  if (charsets.length > 1 || charsets.some(part => !/^charset\s*=\s*(?:utf-?8|"utf-?8")$/i.test(part))) return response;
  const capture = beginOutputCapture(id, owner, secrets);
  if (!capture) return response;
  let size = 0;
  let chunks: Buffer[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      size += chunk.byteLength;
      if (size <= OUTPUT_INPUT_LIMIT) chunks.push(Buffer.from(chunk)); else chunks = [];
      ctrl.enqueue(chunk);
    },
    flush() {
      // No flush on cancellation, interrupted bodies or upstream stream errors.
      if (size > OUTPUT_INPUT_LIMIT) return;
      try {
        if (projection) {
          const value=projectOutput(Buffer.concat(chunks),projection,secrets.map(item=>item.value));
          if (value) capture.capture(value);
          return;
        }
        const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        capture.capture(json ? JSON.parse(body) : body);
      } catch { /* Invalid JSON is omitted without affecting response delivery. */ }
      finally { chunks = []; }
    },
  });
  return new Response(response.body.pipeThrough(stream), { status: response.status, statusText: response.statusText, headers: response.headers });
}

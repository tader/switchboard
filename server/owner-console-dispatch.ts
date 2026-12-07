import { randomToken } from './crypto.ts';
import { getConnectionRow, loadConnection, findMethod } from './connections.ts';
import { plugins } from './plugins/manager.ts';
import type { OwnerFolderPicker } from './plugins/api.ts';
import { OwnerConsoleError, type OwnerConsoleAuthority, type OwnerConsoleDispatch } from './owner-console.ts';

type Handle =
  | { kind: 'location' | 'selection'; value: string }
  | { kind: 'cursor'; value: string; location: string };

interface Draft {
  serviceId: string;
  methodId: string;
  connectionId?: string;
  picker: OwnerFolderPicker;
  handles: Map<string, Handle>;
  lifetime: AbortController;
}

const draftsByChannel = new WeakMap<AbortSignal, Map<string, Draft>>();
const maxHandles = 4096;

function fields(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new OwnerConsoleError('invalid_request');
  return input as Record<string, unknown>;
}

function id(input: unknown) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 200) throw new OwnerConsoleError('invalid_request');
  return input;
}

function methodPicker(serviceId: string, methodId: string) {
  const service = plugins.service(serviceId);
  const method = service && findMethod(service, methodId);
  return method?.privateManagement && !method.unavailable ? method.ownerFolderPicker : undefined;
}

function privateConnection(authority: OwnerConsoleAuthority, connectionId: string) {
  const row = getConnectionRow(authority.userId, connectionId);
  if (row.id !== connectionId || row.peer_id || !row.private_management) throw new OwnerConsoleError('setup_unavailable');
  return row;
}

function verifyDraft(authority: OwnerConsoleAuthority, draft: Draft) {
  authority.assertActive();
  if (draft.lifetime.signal.aborted || methodPicker(draft.serviceId, draft.methodId) !== draft.picker) {
    throw new OwnerConsoleError('draft_expired');
  }
  if (draft.connectionId) {
    const row = privateConnection(authority, draft.connectionId);
    if (row.service_id !== draft.serviceId || row.method_id !== draft.methodId) throw new OwnerConsoleError('draft_expired');
  }
}

function issueHandle(draft: Draft, handle: Handle) {
  if (draft.handles.size >= maxHandles) throw new OwnerConsoleError('draft_expired');
  const opaque = randomToken();
  draft.handles.set(opaque, handle);
  return opaque;
}

async function openDraft(authority: OwnerConsoleAuthority, request: Record<string, unknown>, drafts: Map<string, Draft>) {
  if (drafts.size >= 4) throw new OwnerConsoleError('draft_limit');
  const connectionId = request.connectionId === undefined ? undefined : id(request.connectionId);
  const row = connectionId ? privateConnection(authority, connectionId) : undefined;
  const serviceId = row?.service_id ?? id(request.serviceId);
  const methodId = row?.method_id ?? id(request.methodId);
  const picker = methodPicker(serviceId, methodId);
  if (!picker) throw new OwnerConsoleError('setup_unavailable');

  const lifetime = new AbortController();
  const draft: Draft = { serviceId, methodId, connectionId, picker, handles: new Map(), lifetime };
  const draftId = randomToken();
  drafts.set(draftId, draft);
  try {
    const connection = connectionId ? loadConnection(authority.userId, connectionId, true).conn : undefined;
    const source = await picker.open({ connection, signal: lifetime.signal });
    verifyDraft(authority, draft);
    return { draftId, browseHandle: issueHandle(draft, { kind: 'location', value: source.location }), canSave: false };
  } catch (error) {
    drafts.delete(draftId);
    lifetime.abort();
    throw error;
  }
}

async function browse(authority: OwnerConsoleAuthority, draft: Draft, request: Record<string, unknown>) {
  const browseHandle = id(request.browseHandle);
  const location = draft.handles.get(browseHandle);
  if (location?.kind !== 'location') throw new OwnerConsoleError('invalid_handle');
  const cursor = request.cursor === undefined ? undefined : draft.handles.get(id(request.cursor));
  if (request.cursor !== undefined && (cursor?.kind !== 'cursor' || cursor.location !== browseHandle)) {
    throw new OwnerConsoleError('invalid_handle');
  }
  const page = await draft.picker.browse({ location: location.value, cursor: cursor?.value, signal: draft.lifetime.signal });
  verifyDraft(authority, draft);
  if (page.children.length > 100) throw new OwnerConsoleError('listing_limit');
  return {
    name: page.name,
    parent: page.parent === undefined ? undefined : issueHandle(draft, { kind: 'location', value: page.parent }),
    selection: page.selection === undefined ? undefined : issueHandle(draft, { kind: 'selection', value: page.selection }),
    children: page.children.map(child => ({
      name: child.name, selectable: child.selectable,
      browseHandle: issueHandle(draft, { kind: 'location', value: child.location }),
    })),
    nextCursor: page.nextCursor === undefined ? undefined : issueHandle(draft, { kind: 'cursor', value: page.nextCursor, location: browseHandle }),
  };
}

export const dispatchOwnerConsole: OwnerConsoleDispatch = async (authority, operation, input) => {
  authority.assertActive();
  if (operation === 'status') {
    const implementsPicker = [...plugins.services.values()].some(({ service }) =>
      service.authMethods.some(method => methodPicker(service.id, method.id)));
    return implementsPicker ? { providerReady: false, pickerReady: true } : { providerReady: false };
  }
  const request = fields(input);
  let drafts = draftsByChannel.get(authority.signal);
  if (!drafts) {
    drafts = new Map();
    const channelDrafts = drafts;
    draftsByChannel.set(authority.signal, drafts);
    authority.signal.addEventListener('abort', () => {
      for (const draft of channelDrafts.values()) draft.lifetime.abort();
      channelDrafts.clear();
    }, { once: true });
  }
  if (operation === 'openDraft') return openDraft(authority, request, drafts);
  if (operation !== 'browse' && operation !== 'cancelDraft') throw new OwnerConsoleError('operation_unavailable');

  const draftId = id(request.draftId);
  const draft = drafts.get(draftId);
  if (!draft) throw new OwnerConsoleError('draft_expired');
  if (operation === 'cancelDraft') {
    drafts.delete(draftId);
    draft.lifetime.abort();
    return { cancelled: true };
  }
  verifyDraft(authority, draft);
  return browse(authority, draft, request);
};

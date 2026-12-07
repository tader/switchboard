import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { SessionCtx, type Session } from '../src/auth';
import { type Connection, type FolderAccessChange, type Service } from '../src/api';
import { Button, Providers } from '../src/components/ui';
import { Connections } from '../src/pages/Connections';
import '../src/index.css';

const service: Service = {
  id: 'fixture-folder', kind: 'http', name: 'Local folders', pluginId: 'fixture',
  guides: [], methods: [{ id: 'folder', name: 'Folder', redirect: false, fields: [], folderSettings: true }],
};
const ordinary: Service = {
  id: 'fixture-ordinary', kind: 'http', name: 'Sample service', pluginId: 'fixture',
  guides: [], methods: [{ id: 'key', name: 'API key', redirect: false, fields: [{ key: 'key', label: 'API key', type: 'secret', required: true }] }],
};
const session: Session = {
  user: { id: 'owner', username: 'owner', role: 'user', disabled: false, createdAt: 0, hasPassword: true },
  info: { publicUrl: location.origin, callbackUrl: location.origin } as Session['info'],
  setUser: () => {},
};

function connection(id: string, name: string, type = service): Connection {
  return {
    id, name: type === service ? `folder-${id}` : name, displayLabel: type === service ? name : undefined, readOnly: false,
    kind: 'http', serviceId: type.id, serviceName: type.name, methodId: type.methods[0].id, methodName: type.methods[0].name,
    account: null, config: {}, status: 'ok', statusMessage: null, baseUrl: null, hasOpenapi: false, hasWebSocket: false,
    canIssueToken: false, redirectUri: null, createdAt: 0, updatedAt: 0, lastUsedAt: null, peer: null,
  };
}

const folders = new Map([
  ['start', { name: 'Storage', path: '/Storage', children: [
    { name: 'Documents', location: 'docs', selectable: false },
    { name: 'Reference files', location: 'reference', selectable: true },
  ] }],
  ['docs', { name: 'Documents', path: '/Storage/Documents', parent: 'start', children: [
    { name: 'Project files', location: 'project', selectable: true },
  ] }],
  ['project', { name: 'Project files', path: '/Storage/Documents/Confidential-project-source', parent: 'docs', selection: 'project-selection', children: [] }],
  ['reference', { name: 'Reference files', path: '/Storage/Reference files', parent: 'start', selection: 'reference-selection', children: [] }],
]);
const connections = new Map<string, Connection>();
const settings = new Map<string, { path: string; allowWrite: boolean }>();
const drafts = new Map<string, { connectionId?: string; mutationId: string }>();
const receipts = new Map<string, { status: 'connected'; connection: Connection; revision: string; accessChange?: FolderAccessChange }>();
const accessChanges = new Map<string, FolderAccessChange>();
const fences = new Set<string>();
let sequence = 0;
function startAccessChange(row: Connection, kind: FolderAccessChange['kind']) {
  const change: FolderAccessChange = {
    id: `access-${++sequence}`, connectionId: row.id, label: row.displayLabel ?? row.name,
    kind, createdAt: Date.now(), state: 'pending',
  };
  accessChanges.set(change.id, change);
  return change;
}
let expire = false;
let loseReply = false;
let loseRequest = false;
let pendRevocation = false;
let confirmRevocation = false;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const otherFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return otherFetch(request);
  const path = url.pathname;
  const body = request.method === 'POST' ? await request.json() : {};
  if (path === '/api/services') return json([service, ordinary]);
  if (path === '/api/browser-profiles') return json([]);
  if (path === '/api/connection-folder-access-changes') {
    const changes = [...accessChanges.values()].reverse();
    const cursor = url.searchParams.get('cursor');
    const after = changes.findIndex(change => change.id === cursor);
    if (cursor && after === -1) return json({ error: 'Access change cursor not found' }, 404);
    const page = changes.slice(after + 1, after + 3);
    return json({ changes: page, nextCursor: changes.length > after + 3 ? page.at(-1)?.id : undefined });
  }
  if (path.startsWith('/api/connection-folder-access-changes/')) {
    const change = accessChanges.get(path.split('/').at(-1)!);
    if (!change) return json({ error: 'Access change not found' }, 404);
    if (confirmRevocation) change.state = 'confirmed';
    return json(change);
  }
  if (path === '/api/connections' && request.method === 'GET') return json([...connections.values()]);
  if (request.method === 'DELETE' && path.startsWith('/api/connections/')) {
    const id = path.split('/').at(-1)!;
    const row = connections.get(id);
    if (!row) return json({ error: 'Connection not found' }, 404);
    connections.delete(id);
    settings.delete(id);
    if (!pendRevocation) return json({ ok: true });
    pendRevocation = false;
    return json({ ok: true, accessChange: startAccessChange(row, 'disconnect') });
  }
  if (request.method === 'GET' && path.startsWith('/api/connections/')) {
    const row = connections.get(path.split('/').at(-1)!);
    return row ? json(row) : json({ error: 'Connection not found' }, 404);
  }
  if (path === '/api/connection-folder-drafts') {
    const draftId = `draft-${++sequence}`;
    const mutationId = `mutation-${sequence}`;
    drafts.set(draftId, { connectionId: body.connectionId, mutationId });
    const saved = settings.get(body.connectionId);
    return json({ draftId, mutationId, location: 'start',
      saved: saved ? { ...saved, revision: 'r1' } : undefined }, 201);
  }
  const renew = /^\/api\/connection-folder-drafts\/([^/]+)\/mutation$/.exec(path);
  if (renew) {
    const draft = drafts.get(renew[1]);
    if (!draft) return json({ error: 'folder_draft_expired' }, 409);
    fences.add(draft.mutationId);
    draft.mutationId = `mutation-${++sequence}`;
    return json({ mutationId: draft.mutationId });
  }
  const browse = /^\/api\/connection-folder-drafts\/([^/]+)(\/browse)?$/.exec(path);
  if (browse) {
    if (request.method === 'DELETE') {
      const draft = drafts.get(browse[1]);
      if (draft) fences.add(draft.mutationId);
      drafts.delete(browse[1]);
      return json({ cancelled: true });
    }
    if (!drafts.has(browse[1]) || expire) {
      expire = false;
      drafts.delete(browse[1]);
      return json({ error: 'folder_draft_expired' }, 409);
    }
    return folders.has(body.location) ? json(folders.get(body.location)) : json({ error: 'Invalid folder handle' }, 400);
  }
  const lookup = /^\/api\/connection-folder-mutations\/([^/]+)$/.exec(path);
  if (lookup) {
    const result = receipts.get(lookup[1]);
    return json(result
      ? { state: 'committed', connectionId: result.connection.id, revision: result.revision, accessChange: result.accessChange }
      : { state: fences.has(lookup[1]) ? 'uncommitted' : 'unknown' });
  }
  const edit = /^\/api\/connections\/([^/]+)\/reconnect$/.exec(path);
  if (request.method === 'POST' && (path === '/api/connections' || edit)) {
    if (body.service === ordinary.id) {
      const connected = connection(`ordinary-${++sequence}`, 'Sample account', ordinary);
      connections.set(connected.id, connected);
      return json({ status: 'connected', connection: connected });
    }
    if (loseRequest) {
      loseRequest = false;
      throw new TypeError('Fixture dropped request');
    }
    const change = body.folderSettings;
    const draft = drafts.get(change?.draftId);
    if (!draft || draft.mutationId !== change.mutationId || draft.connectionId !== edit?.[1]) return json({ error: 'folder_draft_expired' }, 409);
    const selected = [...folders.values()].find(folder => 'selection' in folder && folder.selection === change.selection);
    const saved = change.keepCurrent && edit ? settings.get(edit[1]) : undefined;
    if (!selected && !saved) return json({ error: 'folder_selection_unavailable' }, 409);
    const connected = connection(edit?.[1] ?? `connection-${++sequence}`, body.name);
    const result = { status: 'connected' as const, connection: connected, revision: 'r1',
      accessChange: pendRevocation ? startAccessChange(connected, change.keepCurrent ? 'reduce' : 'replace') : undefined };
    connections.set(connected.id, connected);
    settings.set(connected.id, { path: (selected ?? saved)!.path, allowWrite: change.allowWrite });
    drafts.delete(change.draftId);
    receipts.set(change.mutationId, result);
    pendRevocation = false;
    if (loseReply) {
      loseReply = false;
      throw new TypeError('Fixture dropped acknowledgement');
    }
    return json(result);
  }
  return json({ error: 'Unexpected fixture route' }, 404);
};

createRoot(document.getElementById('root')!).render(<SessionCtx.Provider value={session}>
  <BrowserRouter><Providers><div className="mx-auto max-w-3xl space-y-4 p-4">
    <div className="flex flex-wrap gap-2" aria-label="Fixture controls">
      <Button onClick={() => { expire = true; }}>Expire next browse</Button>
      <Button onClick={() => { loseReply = true; }}>Drop next save reply</Button>
      <Button onClick={() => { loseRequest = true; }}>Drop next save request</Button>
      <Button onClick={() => { pendRevocation = true; confirmRevocation = false; }}>Hold next access change</Button>
      <Button onClick={() => { confirmRevocation = true; }}>Confirm access change</Button>
    </div>
    <Connections />
  </div></Providers></BrowserRouter>
</SessionCtx.Provider>);

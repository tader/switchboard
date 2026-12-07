import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { SessionCtx, type Session } from '../src/auth';
import { type Connection, type Service } from '../src/api';
import { Button, Providers } from '../src/components/ui';
import { Connections } from '../src/pages/Connections';
import '../src/index.css';

const service: Service = {
  id: 'fixture-folder', kind: 'http', name: 'Local folders', pluginId: 'fixture',
  guides: [], methods: [{ id: 'folder', name: 'Folder', redirect: false, fields: [], folderSettings: {} }],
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
    id, name, readOnly: false, canManageFolderSettings: type === service,
    kind: 'http', serviceId: type.id, serviceName: type.name, methodId: type.methods[0].id, methodName: type.methods[0].name,
    account: null, config: {}, status: 'ok', statusMessage: null, baseUrl: null, hasOpenapi: false, hasWebSocket: false,
    canIssueToken: false, redirectUri: null, createdAt: 0, updatedAt: 0, lastUsedAt: null, peer: null,
  };
}

const folders = new Map([
  ['start', { path: '/Storage', children: [
    { name: 'Documents', location: 'docs', selectable: false },
    { name: 'Reference files', location: 'reference', selectable: true },
  ] }],
  ['docs', { path: '/Storage/Documents', parent: 'start', children: [
    { name: 'Project files', location: 'project', selectable: true },
  ] }],
  ['project', { path: '/Storage/Documents/Confidential-project-source', parent: 'docs', selection: 'project-selection', children: [] }],
  ['reference', { path: '/Storage/Reference files', parent: 'start', selection: 'reference-selection', children: [] }],
]);
const connections = new Map<string, Connection>();
const settings = new Map<string, { path: string; allowWrite: boolean }>();
const drafts = new Map<string, { connectionId?: string; mutationId: string }>();
const receipts = new Map<string, { status: 'connected'; connection: Connection; accessChange?: 'pending' | 'confirmed' }>();
let sequence = 0;
let expire = false;
let loseReply = false;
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
  if (path === '/api/connections' && request.method === 'GET') return json([...connections.values()]);
  if (path === '/api/connection-folder-drafts') {
    const draftId = `draft-${++sequence}`;
    const mutationId = `mutation-${sequence}`;
    drafts.set(draftId, { connectionId: body.connectionId, mutationId });
    return json({ draftId, mutationId, location: 'start', revision: body.connectionId ? 'r1' : undefined,
      saved: settings.get(body.connectionId) });
  }
  const browse = /^\/api\/connection-folder-drafts\/([^/]+)(\/browse)?$/.exec(path);
  if (browse) {
    if (request.method === 'DELETE') {
      drafts.delete(browse[1]);
      return json({ cancelled: true });
    }
    if (!drafts.has(browse[1]) || expire) {
      expire = false;
      drafts.delete(browse[1]);
      return json({ code: 'draft_expired' }, 409);
    }
    return folders.has(body.location) ? json(folders.get(body.location)) : json({ code: 'invalid_handle' }, 400);
  }
  const lookup = /^\/api\/connection-folder-mutations\/([^/]+)$/.exec(path);
  if (lookup) {
    const result = receipts.get(lookup[1]);
    if (result?.accessChange === 'pending' && confirmRevocation) result.accessChange = 'confirmed';
    return json(result ? { status: 'committed', result } : { status: 'unknown' });
  }
  const edit = /^\/api\/connections\/([^/]+)\/reconnect$/.exec(path);
  if (request.method === 'POST' && (path === '/api/connections' || edit)) {
    if (body.service === ordinary.id) {
      const connected = connection(`ordinary-${++sequence}`, 'Sample account', ordinary);
      connections.set(connected.id, connected);
      return json({ status: 'connected', connection: connected });
    }
    const change = body.folderSettings;
    const draft = drafts.get(change?.draftId);
    if (!draft || draft.mutationId !== change.mutationId || draft.connectionId !== edit?.[1]) return json({ code: 'draft_expired' }, 409);
    const selected = [...folders.values()].find(folder => 'selection' in folder && folder.selection === change.selection);
    const saved = change.keepCurrent && edit ? settings.get(edit[1]) : undefined;
    if (!selected && !saved) return json({ code: 'reselection_required' }, 422);
    const connected = connection(edit?.[1] ?? `connection-${++sequence}`, body.name);
    const result = { status: 'connected' as const, connection: connected, accessChange: pendRevocation ? 'pending' as const : undefined };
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
      <Button onClick={() => { pendRevocation = true; confirmRevocation = false; }}>Hold next access change</Button>
      <Button onClick={() => { confirmRevocation = true; }}>Confirm access change</Button>
    </div>
    <Connections />
  </div></Providers></BrowserRouter>
</SessionCtx.Provider>);

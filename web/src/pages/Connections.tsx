import { FolderSettingsForm } from '../components/FolderSettingsForm';
import { PeerConnectionName } from '../components/PeerConnectionName';
import QRCode from 'qrcode';
import { ListToolbar, SortHeader, useList, useViewState } from '../components/ListControls';
import { CredentialPicker, type CredentialCandidate } from '../components/CredentialPicker';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { BookOpen, Code2, ExternalLink, FileKey, History, KeyRound, Laptop, LayoutGrid, List, LockKeyhole, MoreHorizontal, Pencil, Plug, Plus, RefreshCw, Search, Server, ShieldCheck, SquareTerminal, Trash2, Unlock } from 'lucide-react';
import { ConnectionSharing } from '../components/ConnectionSharing';
import { ApiError, api, folderAccessChange, listFolderAccessChanges, type BrowserProfile, type Connection, type FlowResult, type FolderAccessChange, type PendingFlowResult, type Service } from '../api';
import { useSession } from '../auth';
import { FieldsForm, initialValues } from '../components/forms';
import {
  Alert, Avatar, Badge, Button, Card, CopyField, Dialog, Empty, FormField, IconButton, Input, Menu, PageHeader, Select, ServiceIcon, Spinner, Table, useConfirm, useToast,
} from '../components/ui';
import { ago, cx, useResource } from '../lib';

const connectionLinkId = (id: string) => `connection-link-${id}`;
const accessChangeId = (id: string) => `folder-access-change-${id}`;
function mergeAccessChanges(previous: FolderAccessChange[], changes: FolderAccessChange[]) {
  const byId = new Map(previous.map(change => [change.id, change]));
  for (const change of changes) {
    if (byId.get(change.id)?.state !== 'confirmed') byId.set(change.id, change);
  }
  return [...byId.values()].sort((left, right) => right.createdAt - left.createdAt);
}

export function Connections() {
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const connections = useResource(() => api<Connection[]>('/connections'));
  const services = useResource(() => api<Service[]>('/services'));
  const [connect, setConnect] = useState<{ service?: Service; connection?: Connection; independent?: boolean; retryError?: string } | null>(null);
  const [sharing, setSharing] = useState<Connection | null>(null);
  const [rename, setRename] = useState<Connection | null>(null);
  const [profileConnection, setProfileConnection] = useState<Connection | null>(null);
  const [scripts, setScripts] = useState<Connection | null>(null);
  const [layout, setLayout] = useViewState('connections-layout', { view: 'normal' });
  const view = layout.view === 'compact' ? 'compact' : 'normal';
  const changeView = (view: 'normal' | 'compact') => setLayout({ view });
  const [highlight, setHighlight] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<string>();
  const [accessChanges, setAccessChanges] = useState<FolderAccessChange[]>([]);
  const accessFeed = useResource(() => listFolderAccessChanges());
  const [accessCursor, setAccessCursor] = useState<string>();
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState(false);
  useEffect(() => {
    const page = accessFeed.data;
    if (!page) return;
    setAccessChanges(previous => mergeAccessChanges(previous, page.changes));
    setAccessCursor(page.nextCursor);
  }, [accessFeed.data]);
  const [checkingAccess, setCheckingAccess] = useState<string>();
  const [accessError, setAccessError] = useState<string>();
  const [wasReconnect, setWasReconnect] = useState(false);
  const announced = useRef<string | null>(null);
  const [peerSignIn, setPeerSignIn] = useState<Connection | null>(null);

  // Coming back from an OAuth redirect.
  useEffect(() => {
    const connected = params.get('connected');
    const error = params.get('error');
    if (!connected && !error) return;
    const retryId = params.get('reconnect');
    if (retryId && (connections.loading || services.loading) && (!connections.data || !services.data)) return;
    const connection = connections.data?.find(c => c.id === retryId && !c.readOnly);
    const service = services.data?.find(s => s.id === connection?.serviceId);
    if (connection && service) setConnect({ service, connection, retryError: error ?? undefined });
    else if (error) toast(error, 'error');
    if (connected) { announced.current = null; setWasReconnect(params.get('reconnected') === '1'); setHighlight(connected); }
    const next = new URLSearchParams(params); next.delete('connected'); next.delete('error'); next.delete('reconnected'); next.delete('reconnect'); setParams(next, { replace: true });
  }, [params, setParams, toast, connections.data, services.data, connections.loading, services.loading]);

  useEffect(() => {
    if (!highlight || !connections.data) return;
    const c = connections.data.find((x) => x.id === highlight);
    if (c && announced.current !== highlight) {
      announced.current = highlight;
      toast(<>{wasReconnect ? 'Reconnected' : 'Connected'} <b>{c.displayLabel ?? c.account?.label ?? c.name}</b></>);
    }
    const t = setTimeout(() => setHighlight(null), 2500);
    return () => clearTimeout(t);
  }, [highlight, connections.data, toast, wasReconnect]);

  const list = useList('connections', connections.data ?? [], {
    search: c => [c.displayLabel, c.name, c.peer?.connectionName ?? '', c.serviceName, c.account?.label, c.peer?.name],
    sorts: { service: c => `${c.serviceName} ${c.name}`, name: c => c.displayLabel ?? c.name, status: c => c.status, used: c => c.lastUsedAt },
    filters: { status: '', service: '', location: '' },
    filter: (c, f) => (!f.status || c.status === f.status) && (!f.service || c.serviceId === f.service) && (!f.location || (f.location === 'local' ? !c.peer : c.peer?.id === f.location)),
  });
  const visible = list.visible;

  useEffect(() => {
    if (!focusTarget || connect) return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(focusTarget);
      if (element) {
        element.focus();
        setFocusTarget(undefined);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTarget, connect, connections.data, view, params]);

  function recordAccessChange(change: FolderAccessChange) {
    setAccessChanges(previous => mergeAccessChanges(previous, [change]));
  }

  async function loadEarlierAccessChanges(control: HTMLButtonElement) {
    if (!accessCursor || loadingEarlier) return;
    setLoadingEarlier(true);
    setEarlierError(false);
    try {
      const page = await listFolderAccessChanges(accessCursor);
      const knownIds = new Set(accessChanges.map(item => item.id));
      const firstAdded = page.changes.find(change => !knownIds.has(change.id));
      setAccessChanges(previous => mergeAccessChanges(previous, page.changes));
      setAccessCursor(page.nextCursor);
      if (document.activeElement === control && firstAdded) setFocusTarget(accessChangeId(firstAdded.id));
    } catch {
      setEarlierError(true);
    } finally {
      setLoadingEarlier(false);
    }
  }

  async function checkAccessChange(change: FolderAccessChange, control: HTMLButtonElement) {
    setCheckingAccess(change.id);
    setAccessError(undefined);
    try {
      const result = await folderAccessChange(change.id);
      recordAccessChange(result);
      if (result.state === 'confirmed') {
        if (document.activeElement === control) setFocusTarget(accessChangeId(change.id));
        connections.reload();
      }
    } catch {
      setAccessError(change.id);
    } finally {
      setCheckingAccess(undefined);
    }
  }

  const byService = useMemo(() => {
    const groups = new Map<string, Connection[]>();
    for (const c of visible) groups.set(c.serviceId, [...(groups.get(c.serviceId) ?? []), c]);
    return [...groups];
  }, [visible]);

  useEffect(() => { const timer = setInterval(connections.reload, 10_000); return () => clearInterval(timer); }, []);

  const serviceById = (id: string) => services.data?.find((s) => s.id === id);

  const remove = async (c: Connection) => {
    const ok = await confirm({
      title: `${c.peer ? 'Remove local connection' : 'Disconnect'} ${c.displayLabel ?? c.account?.label ?? c.name}?`,
      message: c.peer ? 'Remove this stale connection from this device. Saved calls are kept. The remote connection is unchanged.' : `Scripts using this connection will stop working. Saved calls are kept.${c.browserProfile ? c.browserProfile.connections.length === 1 ? ' This is the last connection using its browser profile. The profile and its saved sign-ins will be deleted.' : ' Its browser profile and saved sign-ins remain available to the other connections.' : ''}`,
      confirm: c.peer ? 'Remove' : 'Disconnect',
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await api<{ ok: boolean; accessChange?: FolderAccessChange }>(`/connections/${c.id}`, { method: 'DELETE' });
      if (result.accessChange) {
        recordAccessChange(result.accessChange);
        setFocusTarget(accessChangeId(result.accessChange.id));
      } else {
        toast(c.peer ? 'Local connection removed' : 'Disconnected');
      }
      connections.setData((d) => d?.filter((x) => x.id !== c.id));
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const reconnectButton = (c: Connection, service?: Service, className?: string) => {
    if (c.status !== 'error' || c.readOnly || !service || service.methods.some(m => m.id === c.methodId && m.folderSettings)) return null;
    return <Button size="sm" className={className} icon={<RefreshCw className="size-3.5" />} onClick={() => setConnect({ service, connection: c })}>Reconnect</Button>;
  };

  const connectionMenu = (c: Connection, service?: Service) => <Menu trigger={p => <IconButton label={`Actions for ${c.displayLabel ?? c.name}`} {...p}><MoreHorizontal className="size-4" /></IconButton>} items={[
    { label: 'Open in console', icon: <SquareTerminal />, onSelect: () => navigate(`/console?connection=${c.id}`), disabled: c.status === 'unavailable' },
    { label: 'Activity', icon: <History />, onSelect: () => navigate(`/activity?connection=${c.id}`) },
    { label: 'Use from scripts', icon: <Code2 />, onSelect: () => setScripts(c) },
    { label: 'Share with peers', icon: <Server />, onSelect: () => setSharing(c) },
    { label: 'Browser profile', icon: <Laptop />, onSelect: () => setProfileConnection(c), hidden: c.readOnly || !c.browserProfile },
    { label: c.peer ? 'Rename locally' : 'Rename', icon: <Pencil />, onSelect: () => setRename(c), hidden: (c.readOnly && !c.peer) || (!c.peer && !!service?.methods.some(m => m.id === c.methodId && m.folderSettings)) },
    { label: 'Folder settings', icon: <Pencil />, onSelect: () => setConnect({ service, connection: c }), hidden: !service || !!c.peer || c.readOnly || !service.methods.some(m => m.id === c.methodId && m.folderSettings) },
    { label: c.credential?.kind === 'static' ? 'Rotate shared credential' : 'Reconnect', icon: <RefreshCw />, onSelect: () => c.credential?.kind === 'static' ? navigate(`/credentials?credential=${c.credential.id}`) : setConnect({ service, connection: c }), hidden: !service || c.readOnly || service.methods.some(m => m.id === c.methodId && m.folderSettings) },
    { label: 'Reconnect on owning Switchboard', icon: <RefreshCw />, onSelect: () => setPeerSignIn(c), hidden: !c.peer },
    { label: 'Manage credentials', icon: <KeyRound />, onSelect: () => navigate(`/credentials?connection=${c.id}`), hidden: c.readOnly || !c.reusable },
    { label: 'Make independent', icon: <KeyRound />, onSelect: async () => { if (c.credential?.kind === 'oauth') setConnect({ service, connection: c, independent: true }); else { try { await api(`/connections/${c.id}/credential/independent`, { body: {} }); connections.reload(); } catch (e: any) { toast(e.message, 'error'); } } }, hidden: !c.credential || c.readOnly },
    'separator',
    { label: c.peer ? 'Remove local connection' : 'Disconnect', icon: <Trash2 />, onSelect: () => remove(c), danger: true, hidden: c.readOnly && !c.canRemove },
  ]} />;

  const hasPeers = connections.data?.some(c => c.peer) ?? false;
  const loading = connections.loading && !connections.data;

  return (
    <>
      {profileConnection && <BrowserProfileDialog connection={profileConnection} onClose={() => setProfileConnection(null)} onDone={() => { connections.reload(); setProfileConnection(null); }} />}
      {peerSignIn?.peer && <Dialog open onClose={() => setPeerSignIn(null)} size="md" title={`Reconnect on ${peerSignIn.peer.name}`}>
        <BrowserProfileDisclosure owner={peerSignIn.peer} />
      </Dialog>}
      {sharing && <ConnectionSharing connection={sharing} onClose={() => setSharing(null)} />}
      <PageHeader
        title="Connections"
        actions={
          (connections.data?.length ?? 0) > 0 && (
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setConnect({})}>
              Connect
            </Button>
          )
        }
      />
      {accessFeed.error && !(accessFeed.error instanceof ApiError && accessFeed.error.status === 404) &&
        <Button size="sm" onClick={accessFeed.reload}>Retry loading folder access changes</Button>}
      {accessChanges.length > 0 && <section aria-label="Folder access changes" className="mb-4 space-y-3">
        {accessChanges.map(change => <Card key={change.id} className="space-y-2 p-3">
          <h2 id={accessChangeId(change.id)} tabIndex={-1}
            className="text-sm font-medium [overflow-wrap:anywhere]">
            {change.label} · {change.state === 'pending' ? 'Access change pending' : 'Access change confirmed'}
          </h2>
          {change.state === 'pending' && <Button size="sm" aria-disabled={!!checkingAccess}
            onClick={event => { if (!checkingAccess) void checkAccessChange(change, event.currentTarget); }}>
            {checkingAccess === change.id ? 'Checking…' : 'Check access status'}
          </Button>}
          {accessError === change.id && <p role="alert">Could not check access status. Try again.</p>}
        </Card>)}
        {earlierError && <p role="alert">Could not load earlier access changes. Try again.</p>}
        {accessCursor && <Button size="sm" aria-disabled={loadingEarlier}
          onClick={event => void loadEarlierAccessChanges(event.currentTarget)}>
          {loadingEarlier ? 'Loading earlier access changes…' : 'Load earlier access changes'}
        </Button>}
      </section>}
      {loading ? (
        <div className="flex justify-center py-20">
          <Spinner className="size-5" />
        </div>
      ) : connections.error ? (
        <Alert>{connections.error.message}</Alert>
      ) : (connections.data?.length ?? 0) === 0 ? (
        <div className="space-y-6">
          <Empty icon={<Plug className="size-5" />} title="Connect your first account">
            Sign in once here, then use the account from any script with a Switchboard token.
          </Empty>
          {services.data && <ServiceGrid services={services.data} onPick={(s) => setConnect({ service: s })} />}
        </div>
      ) : (
        <div className="space-y-3">
          <ListToolbar list={list} label="connections" sorts={[{ value: 'service', label: 'Service' }, { value: 'name', label: 'Name' }, { value: 'status', label: 'Status' }, { value: 'used', label: 'Last used' }]}>
            <Select aria-label="Connection status" value={list.state.status} onChange={e => list.set({ status: e.target.value })} className="w-36"><option value="">Any status</option><option value="ok">Connected</option><option value="error">Error</option><option value="unavailable">Unavailable</option></Select>
            <Select aria-label="Service" value={list.state.service} onChange={e => list.set({ service: e.target.value })} className="w-40"><option value="">All services</option>{[...new Map((connections.data ?? []).map(c => [c.serviceId, c.serviceName])).entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Select>
            <Select aria-label="Location" value={list.state.location} onChange={e => list.set({ location: e.target.value })} className="w-36"><option value="">All locations</option><option value="local">Local</option>{[...new Map((connections.data ?? []).filter(c => c.peer).map(c => [c.peer!.id, c.peer!.name])).entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Select>
          </ListToolbar>
          <div role="group" aria-label="Connection view" className="flex justify-end gap-1">
            <Button size="sm" variant={view === 'normal' ? 'secondary' : 'ghost'} aria-pressed={view === 'normal'} icon={<LayoutGrid className="size-3.5" />} onClick={() => changeView('normal')}>Normal</Button>
            <Button size="sm" variant={view === 'compact' ? 'secondary' : 'ghost'} aria-pressed={view === 'compact'} icon={<List className="size-3.5" />} onClick={() => changeView('compact')}>Compact</Button>
          </div>
          {view === 'compact' ? <Table label="Connections">
            <thead><tr>
              <SortHeader list={list} field="service" className="w-14 sm:w-[22%]">Service</SortHeader>
              <SortHeader list={list} field="name">Connection</SortHeader>
              {hasPeers && <th scope="col" className="hidden w-[18%] lg:table-cell">Location</th>}
              <SortHeader list={list} field="status" className="w-24">Status</SortHeader>
              <SortHeader list={list} field="used" className="hidden w-28 md:table-cell">Last used</SortHeader>
              <th scope="col" className="w-11"><span className="sr-only">Actions</span></th>
            </tr></thead>
            <tbody>{visible.map(c => {
              const service = serviceById(c.serviceId);
              const status = c.status === 'ok' ? 'Connected' : c.status === 'error' ? 'Error' : 'Unavailable';
              const location = c.peer?.name ?? 'Local';
              const LocationIcon = c.peer ? Laptop : Server;
              return <tr key={c.id} className={cx(highlight === c.id && 'bg-indigo-50/70 dark:bg-indigo-500/10')}>
                <td><div className="flex min-w-0 items-center gap-2.5" title={c.serviceName}>
                  <ServiceIcon icon={c.icon ?? service?.icon} name={c.serviceName} size="sm" />
                  <span className="hidden truncate text-zinc-600 sm:block dark:text-zinc-300">{c.serviceName}</span>
                  <span className="sr-only sm:hidden">{c.serviceName}</span>
                </div></td>
                <td>
                  <div className="flex min-w-0 items-center gap-2">
                    <Link id={connectionLinkId(c.id)} to={`/console?connection=${c.id}`} className="truncate font-medium hover:text-indigo-600 dark:hover:text-indigo-400" title={c.displayLabel ?? c.name}>{c.displayLabel ?? c.name}</Link>
                    <AuthIndicator connection={c} service={service} />
                  </div>
                  <PeerConnectionName connection={c} />
                  <ConnectionPolicyStatus connection={c} service={service} unavailable={!!connections.error} />
                  {c.account?.label && c.account.label !== c.name && <div className="mt-0.5 truncate text-xs text-zinc-500" title={c.account.label}>{c.account.label}</div>}
                  {c.peer && <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500 lg:hidden" title={`Peer: ${location}`}><Laptop className="size-3 shrink-0" aria-hidden="true" /><span className="truncate">{location}</span></div>}
                  {c.status !== 'ok' && c.statusMessage && <div className="mt-0.5 truncate text-xs text-rose-600 dark:text-rose-400" title={c.statusMessage}>{c.statusMessage}</div>}
                  {reconnectButton(c, service, 'mt-1')}
                </td>
                {hasPeers && <td className="hidden lg:table-cell"><div className="flex min-w-0 items-center gap-2 text-xs text-zinc-500" title={c.peer ? `Peer: ${location}${c.peer.online ? '' : ' (offline)'}` : location}><LocationIcon className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{location}</span></div></td>}
                <td><span className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400" title={[status, c.statusMessage].filter(Boolean).join(' · ')}>
                  <span className={cx('size-1.5 shrink-0 rounded-full', c.status === 'ok' ? 'bg-emerald-500' : c.status === 'error' ? 'bg-rose-500' : 'bg-amber-500')} aria-hidden="true" />
                  <span className="sr-only sm:not-sr-only">{status}</span>
                </span></td>
                <td className="hidden whitespace-nowrap text-xs tabular-nums text-zinc-500 md:table-cell" title={c.lastUsedAt ? new Date(c.lastUsedAt).toLocaleString() : undefined}>{c.lastUsedAt ? ago(c.lastUsedAt) : 'Never'}</td>
                <td>{connectionMenu(c, service)}</td>
              </tr>;
            })}</tbody>
          </Table> : <div className="space-y-5">{byService.map(([serviceId, list]) => {
            const service = serviceById(serviceId);
            return <Card key={serviceId} className="overflow-hidden">
              <div className="flex items-center gap-3 border-b border-zinc-100 px-4 py-3 dark:border-zinc-800">
                <ServiceIcon icon={list[0].icon ?? service?.icon} name={list[0].serviceName} size="sm" />
                <h2 className="flex-1 text-[13px] font-semibold">{list[0].serviceName}</h2>
                {service && <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setConnect({ service })}>Add account</Button>}
              </div>
              <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">{list.map(c => <li key={c.id} className={cx('flex items-center gap-3 px-4 py-3 transition-colors', highlight === c.id && 'bg-indigo-50/70 dark:bg-indigo-500/10')}>
                <Avatar src={c.account?.avatarUrl} label={c.account?.label ?? c.name} className="size-8" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <Link id={connectionLinkId(c.id)} to={`/console?connection=${c.id}`} className="truncate font-medium hover:text-indigo-600 dark:hover:text-indigo-400">{c.displayLabel ?? c.account?.label ?? c.name}</Link>
                    {c.account?.label && c.account.label !== c.name && <code className="max-w-full truncate rounded bg-zinc-100 px-1.5 py-px font-mono text-[11.5px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">{c.name}</code>}
                  </div>
                  <PeerConnectionName connection={c} />
                  <ConnectionPolicyStatus connection={c} service={service} unavailable={!!connections.error} />
                  <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                    <span className="inline-flex min-w-0 max-w-[45%] items-center gap-1 shrink-0" title={c.peer ? `Peer: ${c.peer.name}${c.peer.online ? '' : ' (offline)'}` : 'Local'}>
                      {c.peer ? <Laptop className="size-3 shrink-0" aria-hidden="true" /> : <Server className="size-3 shrink-0" aria-hidden="true" />}
                      <span className="truncate">{c.peer?.name ?? 'Local'}</span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate" title={c.status === 'ok' ? `${c.methodName} · ${c.lastUsedAt ? `Used ${ago(c.lastUsedAt).toLowerCase()}` : 'Not used yet'}` : c.statusMessage ?? undefined}>{c.status === 'ok' ? `${c.methodName} · ${c.lastUsedAt ? `Used ${ago(c.lastUsedAt).toLowerCase()}` : 'Not used yet'}` : <span className="text-rose-600 dark:text-rose-400">{c.statusMessage}</span>}</span>
                  </div>
                </div>
                {reconnectButton(c, service)}
                {c.status === 'unavailable' && <Badge tone="amber">Unavailable</Badge>}
                {connectionMenu(c, service)}
              </li>)}</ul>
            </Card>;
          })}</div>}
          {!visible.length && <p className="py-6 text-center text-zinc-500">No connections match these filters.</p>}
        </div>
      )}

      <ConnectDialog
        open={!!connect}
        services={services.data ?? []}
        initial={connect ?? {}}
        onClose={() => {
          const pending = accessChanges.find(item => item.state === 'pending' && item.connectionId === connect?.connection?.id);
          if (pending) setFocusTarget(accessChangeId(pending.id));
          setConnect(null);
        }}
        onAccessChange={recordAccessChange}
        onConnected={(c) => {
          announced.current = null;
          setWasReconnect(!!connect?.connection);
          setConnect(null);
          connections.setData(current => [...(current ?? []).filter(connection => connection.id !== c.id), c]);
          connections.reload();
          setHighlight(c.id);
          if (list.filtered) list.set({ q: '', status: '', service: '', location: '' });
          setFocusTarget(connectionLinkId(c.id));
        }}
      />
      <RenameDialog
        connection={rename}
        onClose={() => setRename(null)}
        onDone={(c) => {
          connections.setData((d) => d?.map((x) => (x.id === c.id ? c : x)));
          setRename(null);
        }}
      />
      <ScriptsDialog connection={scripts} onClose={() => setScripts(null)} />
    </>
  );
}

function ConnectionPolicyStatus({ connection, service, unavailable }: { connection: Connection; service?: Service; unavailable: boolean }) {
  const policies = connection.connectionPolicyLabels ?? service?.connectionPolicies ?? Object.keys(connection.connectionPolicies ?? {}).map(key => ({ key, label: key }));
  return <>{policies.map(policy => {
    const value = unavailable || connection.peer ? undefined : connection.connectionPolicies?.[policy.key];
    return <div key={policy.key} className="mt-1 text-xs text-zinc-600 dark:text-zinc-400"><span>{policy.label}: {value === undefined ? 'Write status unavailable' : value ? 'Enabled' : 'Disabled'}</span>{value === false && <p className="mt-0.5">Contact your Switchboard administrator to enable writes for this connection.</p>}</div>;
  })}</>;
}

function AuthIndicator({ connection: c, service }: { connection: Connection; service?: Service }) {
  const method = service?.methods.find(m => m.id === c.methodId);
  const name = `${c.methodId} ${c.methodName}`.toLowerCase();
  const Icon = method?.redirect || /oauth|device|client.credentials/.test(name) ? ShieldCheck
    : /service.account/.test(name) ? FileKey
    : /basic|password/.test(name) ? LockKeyhole
    : /token|api.key|header|query|bearer/.test(name) ? KeyRound
    : /none|no auth|unauthenticated/.test(name) ? Unlock
    : /command|shell/.test(name) ? SquareTerminal : Plug;
  return <span tabIndex={0} role="img" aria-label={`Sign-in: ${c.methodName}${c.credential ? ` · shared ${c.credential.name}` : ''}`} title={`Sign-in: ${c.methodName}${c.credential ? ` · shared ${c.credential.name}` : ''}`} className="shrink-0 rounded text-zinc-400 outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-zinc-500"><Icon className="size-3.5" aria-hidden="true" /></span>;
}

function ServiceGrid({ services, onPick, filter = '' }: { services: Service[]; onPick: (s: Service) => void; filter?: string }) {
  const q = filter.trim().toLowerCase();
  const list = services.filter((s) => !q || s.name.toLowerCase().includes(q) || s.description?.toLowerCase().includes(q) || s.id.includes(q));
  if (!list.length) return <p className="py-8 text-center text-[13px] text-zinc-500">{filter ? `No services match “${filter}”.` : 'No services are available on this Switchboard.'}</p>;
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {list.map((s) => (
        <button
          key={s.id}
          type="button"
          onClick={() => onPick(s)}
          className="flex items-center gap-3 rounded-xl bg-white p-3 text-left ring-1 ring-zinc-200 transition hover:ring-indigo-300 hover:shadow-sm dark:bg-zinc-900 dark:ring-zinc-800 dark:hover:ring-indigo-500/50"
        >
          <ServiceIcon icon={s.icon} name={s.name} />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium">{s.name}</span>
            {s.description && <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">{s.description}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

type Step =
  | { kind: 'pick' }
  | { kind: 'form' }
  | { kind: 'device'; flowId: string; device: Extract<FlowResult, { status: 'device' }>['device'] }
  | { kind: 'paste'; flowId: string; url: string; redirectUri: string };

export function ConnectDialog({
  open, onClose, services, initial, onConnected, onAccessChange,
}: { open: boolean; onClose: () => void; services: Service[]; initial: { service?: Service; connection?: Connection; independent?: boolean; credentialId?: string; retryError?: string }; onConnected: (c: Connection) => void; onAccessChange?: (change: FolderAccessChange) => void }) {
  const { info } = useSession();
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [service, setService] = useState<Service | undefined>();
  const [methodId, setMethodId] = useState<string>('');
  const [values, setValues] = useState<Record<string, any>>({});
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState('local');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [folderSaveLocked, setFolderSaveLocked] = useState(false);
  const reconnecting = initial.connection;
  const attempt = useRef(0);
  const starting = useRef(false);
  const cancelledFlow = useRef<string | null>(null);
  const [retry, setRetry] = useState('');
  const [credentialChoice, setCredentialChoice] = useState<CredentialCandidate | null>(null);
  const [affected, setAffected] = useState<string[]>([]);
  const targets = useMemo(() => {
    const peers = new Map<string, { id: string; name: string; online: boolean }>();
    for (const s of services) if (s.peer) peers.set(s.peer.id, s.peer);
    return [{ id: 'local', name: 'Local', online: true }, ...[...peers.values()].sort((a, b) => a.name.localeCompare(b.name))];
  }, [services]);
  const targetServices = services.filter((s) => target === 'local' ? !s.peer : s.peer?.id === target);

  const choose = (s: Service, preferMethod?: string, config?: Record<string, any>) => {
    setService(s);
    const m = s.methods.find((x) => x.id === preferMethod) ?? s.methods.find((x) => !x.unavailable) ?? s.methods[0];
    setMethodId(m.id);
    setValues({ ...initialValues(m.fields, config), __redirectUri: m.id === initial.connection?.methodId ? initial.connection?.redirectUri ?? '' : '' });
    setError('');
    setStep({ kind: 'form' });
  };

  useEffect(() => {
    if (!open) return;
    setCredentialChoice(null); setAffected([]);
    if ((initial.connection?.credential || initial.credentialId)) api<{ connections: { name: string }[] }>(`/credentials/${initial.credentialId ?? initial.connection?.credential?.id}`).then(value => setAffected(value.connections.map(connection => connection.name))).catch(() => {});
    setSearch('');
    setTarget(initial.service?.peer?.id ?? initial.connection?.peer?.id ?? 'local');
    setError('');
    setBusy(false);
    setFolderSaveLocked(false);
    setRetry('');
    starting.current = false;
    if (initial.service) {
      choose(initial.service, initial.connection?.methodId, initial.connection?.config);
      if (initial.retryError) {
        setError(initial.retryError);
        setRetry('Try again');
      }
    } else {
      setService(undefined);
      setStep({ kind: 'pick' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (credentialChoice?.kind !== 'credential') return;
    const controller = new AbortController();
    api<{ connections: { name: string }[] }>(`/credentials/${credentialChoice.id}`, { signal: controller.signal }).then(value => setAffected(value.connections.map(connection => connection.name))).catch(() => {});
    return () => controller.abort();
  }, [credentialChoice?.id]);
  const [browserProfileId, setBrowserProfileId] = useState('');
  const [browserProfileName, setBrowserProfileName] = useState('');
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  useEffect(() => { if (open) { setBrowserProfileId(''); setBrowserProfileName(''); api<BrowserProfile[]>('/browser-profiles').then(setProfiles).catch(() => setProfiles([])); } }, [open]);
  const method = service?.methods.find((m) => m.id === methodId);

  const usesDeviceCode = !!method?.deviceVerification;
  const account = reconnecting?.account?.label;
  const needsAuthorization = !credentialChoice || credentialChoice.needsConsent || credentialChoice.status !== 'ok';
  const showBrowser = method && !method.unavailable && !method.browserProfile && needsAuthorization && (method.redirect || usesDeviceCode);

  const handle = (r: FlowResult, redirectUri?: string) => {
    if (r.status === 'connected') onConnected(r.connection);
    else if (r.status === 'redirect' && r.manual) setStep({ kind: 'paste', flowId: r.flowId, url: r.url, redirectUri: redirectUri ?? '' });
    else if (r.status === 'redirect') location.href = r.url;
    else setStep({ kind: 'device', flowId: r.flowId, device: r.device });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!service || !method || starting.current) return;
    starting.current = true;
    const currentAttempt = ++attempt.current;
    let navigating = false;
    setRetry('');
    setBusy(true);
    setError('');
    const { __name, __redirectUri, ...config } = values;
    try {
      let credentialId = initial.credentialId ?? (credentialChoice?.kind === 'credential' ? credentialChoice.id : undefined);
      if (credentialChoice?.kind === 'connection') {
        const source = await api<{ id: string }>('/credentials', { body: { connection: credentialChoice.id, name: `${credentialChoice.name} credentials` } });
        if (attempt.current !== currentAttempt) return;
        credentialId = source.id;
      }
      const body = { browserProfileId: method.browserProfile && !reconnecting ? browserProfileId || undefined : undefined, browserProfileName: method.browserProfile && !reconnecting && browserProfileId ? browserProfileName : undefined, independent: initial.independent, credentialId, service: service.id, method: method.id, config, name: __name || undefined, redirectUri: method.redirect ? __redirectUri || undefined : undefined };
      if (credentialChoice) for (const field of method.fields) if (field.type === 'secret' || field.key === 'username') delete body.config[field.key];
      const r = reconnecting
        ? await api<FlowResult>(`/connections/${reconnecting.id}/reconnect`, { body })
        : await api<FlowResult>('/connections', { body });
      if (attempt.current !== currentAttempt) {
        if (r.status !== 'connected') cancelAuthorization(r.flowId);
        return;
      }
      handle(r, __redirectUri);
      navigating = r.status === 'redirect' && !r.manual;
    } catch (err: any) {
      if (attempt.current === currentAttempt) setError(err.message);
    } finally {
      if (attempt.current === currentAttempt && !navigating) {
        starting.current = false;
        setBusy(false);
      }
    }
  };

  // Device flow polling
  useEffect(() => {
    if (step.kind !== 'device' || !open) return;
    let stopped = false;
    let delay = Math.max(1, step.device.interval) * 1000;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const r = await api<FlowResult | PendingFlowResult>(`/connect/${step.flowId}/poll`, { method: 'POST' });
        if (stopped || cancelledFlow.current === step.flowId) return;
        if (r.status === 'pending') {
          const interval = r.interval ?? r.device?.interval;
          if (interval) delay = Math.max(1, interval) * 1000;
          const device = r.device;
          if (device) setStep(current => current.kind === 'device' && current.flowId === step.flowId ? { ...current, device } : current);
          timer = setTimeout(poll, delay);
        } else handle(r as FlowResult);
      } catch (err: any) {
        if (!stopped && cancelledFlow.current !== step.flowId) {
          const expired = usesDeviceCode && /expired/i.test(err.message);
          setError(expired ? 'This code expired. Start again to get a new code.' : /access was denied/i.test(err.message) ? 'Access wasn’t approved.' : err.message);
          setRetry(expired ? 'Start again' : 'Try again');
          cancelAuthorization(step.flowId);
          setStep({ kind: 'form' });
        }
      }
    };
    timer = setTimeout(poll, delay);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step.kind, step.kind === 'device' ? step.flowId : undefined, open]);

  const cancel = () => {
    ++attempt.current;
    if (step.kind === 'device' || step.kind === 'paste') {
      cancelledFlow.current = step.flowId;
      cancelAuthorization(step.flowId);
    }
  };
  const close = () => { if (!folderSaveLocked) { cancel(); onClose(); } };
  const restart = () => { cancel(); setStep({ kind: 'form' }); };

  const fields = method
    ? [
        ...method.fields,
        ...(reconnecting
          ? []
          : [{ key: '__name', label: 'Name', advanced: true, placeholder: 'Generated from the account', description: 'How scripts refer to this connection.' }]),
        ...(method.redirect
          ? [
              {
                key: '__redirectUri',
                label: 'Redirect URI',
                type: 'url' as const,
                advanced: true,
                placeholder: info.callbackUrl,
                description: 'Only if the provider has a different redirect URI registered, such as http://localhost:8080/callback. After signing in, you paste the address you are sent to.',
              },
            ]
          : []),
      ]
    : [];

  return (
    <Dialog
      open={open}
      onClose={close}
      size="md"
      title={
        step.kind === 'pick' ? (
          'Connect an account'
        ) : (
          <span className="flex items-center gap-2.5 [overflow-wrap:anywhere]">
            {service && <ServiceIcon icon={service.icon} name={service.name} size="sm" />}
            {reconnecting && method?.folderSettings ? 'Folder settings' : reconnecting ? `Reconnect ${reconnecting.account?.label ?? reconnecting.name}` : `Connect ${service?.name}`}
          </span>
        )
      }
    >
      {step.kind === 'pick' && (
        <div className="space-y-3">
          {targets.length > 1 && <FormField label="Switchboard" htmlFor="connection-target">
            <Select id="connection-target" value={target} onChange={(e) => { setTarget(e.target.value); setSearch(''); }}>
              {targets.map((t) => <option key={t.id} value={t.id}>{t.name}{t.online ? '' : ' (offline)'}</option>)}
            </Select>
          </FormField>}
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-zinc-400" />
            <Input autoFocus placeholder="Search services" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" />
          </div>
          <ServiceGrid services={targetServices} filter={search} onPick={(s) => choose(s)} />
        </div>
      )}

      {step.kind === 'form' && service && (
        <div className="space-y-5">
          {service.methods.length > 1 && (
            <div role="radiogroup" aria-label="Sign-in method" className="grid gap-2" onKeyDown={e => {
              const direction = ['ArrowDown', 'ArrowRight'].includes(e.key) ? 1 : ['ArrowUp', 'ArrowLeft'].includes(e.key) ? -1 : 0;
              if (!direction) return;
              const radios = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
              const current = radios.indexOf(document.activeElement as HTMLButtonElement);
              if (current < 0) return;
              e.preventDefault();
              const next = radios[(current + direction + radios.length) % radios.length];
              next.focus();
              next.click();
            }}>
              {service.methods.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={m.id === methodId}
                  tabIndex={m.id === (method?.unavailable ? service.methods.find(candidate => !candidate.unavailable)?.id : methodId) ? 0 : -1}
                  disabled={busy || folderSaveLocked || !!m.unavailable}
                  onClick={() => {
                    setMethodId(m.id);
                    setCredentialChoice(null);
                    setRetry('');
                    setValues({ ...initialValues(m.fields, m.id === reconnecting?.methodId ? reconnecting.config : undefined), __redirectUri: m.id === reconnecting?.methodId ? reconnecting.redirectUri ?? '' : '' });
                    setError('');
                  }}
                  className={cx(
                    'flex items-start gap-3 rounded-xl px-3.5 py-2.5 text-left ring-1 transition',
                    m.id === methodId
                      ? 'bg-indigo-50/60 ring-2 ring-indigo-500 dark:bg-indigo-500/10 dark:ring-indigo-400'
                      : 'ring-zinc-200 hover:ring-zinc-300 disabled:hover:ring-zinc-200 dark:ring-zinc-800 dark:hover:ring-zinc-700',
                    m.unavailable && 'cursor-not-allowed opacity-60',
                  )}
                >
                  <span
                    className={cx(
                      'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full ring-1',
                      m.id === methodId ? 'bg-indigo-600 ring-indigo-600' : 'ring-zinc-300 dark:ring-zinc-600',
                    )}
                  >
                    {m.id === methodId && <span className="size-1.5 rounded-full bg-white" />}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium">{m.name}</span>
                    {(m.unavailable || m.description) && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{m.unavailable ?? m.description}</span>}
                  </span>
                </button>
              ))}
            </div>
          )}
          {method?.folderSettings ? (
            service.peer || reconnecting?.peer ? <div className="space-y-3">
              <p>Open Connections on {(service.peer ?? reconnecting?.peer)?.name} to manage this folder.</p>
              {connectionsAddress((service.peer ?? reconnecting?.peer)?.consoleUrl) && <a className="underline" href={connectionsAddress((service.peer ?? reconnecting?.peer)?.consoleUrl)}>Open owning Switchboard</a>}
              <Button variant="ghost" onClick={initial.service ? close : () => setStep({ kind: 'pick' })}>Back</Button>
            </div> : method.unavailable || reconnecting?.readOnly ? <div className="space-y-3">
              <Alert tone="amber">{method.unavailable ?? 'Folder settings are unavailable for this connection.'}</Alert>
              <Button variant="ghost" onClick={initial.service ? close : () => setStep({ kind: 'pick' })}>Back</Button>
            </div> : <FolderSettingsForm key={method.id} service={service} methodId={method.id}
              connection={reconnecting} onBack={initial.service ? close : () => setStep({ kind: 'pick' })} onConnected={onConnected}
              onAccessChange={onAccessChange} onSaveLockChange={setFolderSaveLocked} />
          ) : <form onSubmit={submit} className="space-y-5">
          {service.methods.length === 1 && method?.unavailable && <Alert tone="amber">{method.unavailable}</Alert>}
          {showBrowser && <section className="space-y-2 text-[13px] [overflow-wrap:anywhere]">
            <h3 className="font-medium">{usesDeviceCode ? 'Approve sign-in in a browser' : 'Sign in with this browser'}</h3>
            <p className="text-zinc-600 dark:text-zinc-300">{usesDeviceCode
              ? 'You can use another profile or device. Keep this tab open after you continue.'
              : `If you’re already signed in to ${service.name} in this browser profile, you may be able to use that session. ${service.name} may ask you to choose an account, sign in again, verify your identity, or approve access.`}</p>
            {account && !usesDeviceCode && <p>Choose <b>{account}</b> on the {service.name} sign-in page.</p>}
            <BrowserProfileDisclosure key={method.id} owner={reconnecting?.peer ?? service.peer} localUrl={info.publicUrl} />
          </section>}
          {service.guides.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
              <BookOpen className="size-4 text-zinc-400" />
              {service.guides.map((g) => (
                <a key={g.id} href={`/docs/${g.id}`} target="_blank" rel="noreferrer" className="font-medium text-indigo-600 hover:underline dark:text-indigo-400">
                  {g.title}
                </a>
              ))}
            </div>
          )}
          {method?.browserProfile && (reconnecting ? <p className="text-[13px] text-zinc-600 dark:text-zinc-300">Reconnect uses the original Switchboard-managed profile, <b>{reconnecting.browserProfile?.name || reconnecting.browserProfile?.connections.map(c => c.name).join(', ') || 'this connection'}</b>.</p> : <div className="space-y-3">
            <FormField label="Switchboard-managed browser profile" htmlFor="browser-profile" description="Profiles keep saved sign-ins on this device and belong only to you.">
              <Select id="browser-profile" value={browserProfileId} onChange={e => { setBrowserProfileId(e.target.value); setBrowserProfileName(profiles.find(p => p.id === e.target.value)?.name ?? ''); }}>
                <option value="">New independent profile</option>
                {profiles.map(p => <option key={p.id} value={p.id}>{p.name || `Used by ${p.connections.map(c => c.name).join(', ')}`}</option>)}
              </Select>
            </FormField>
            {browserProfileId && <>
              <p className="break-words text-[13px] text-zinc-600 dark:text-zinc-300">Reuse saved sign-ins from: {profiles.find(p => p.id === browserProfileId)?.connections.map(c => c.name).join(', ')}. A service may still require MFA.</p>
              <FormField label="Profile name (optional)" htmlFor="browser-profile-name"><Input id="browser-profile-name" value={browserProfileName} maxLength={100} placeholder="Work" onChange={e => setBrowserProfileName(e.target.value)} /></FormField>
            </>}
          </div>)}
          {(reconnecting?.credential || initial.credentialId || credentialChoice?.needsConsent) && !initial.independent && <Alert tone="amber">Changes update the shared credential used by: {affected.join(', ') || reconnecting?.credential?.name || credentialChoice?.name || 'the selected credential'}.</Alert>}
          {initial.independent && <Alert tone="amber">A fresh authorization makes this connection independent. The shared credential remains available to the other connections.</Alert>}
          {method?.reusable && !reconnecting?.credential && !initial.credentialId && <CredentialPicker connection={reconnecting?.id} service={service.id} method={method.id} config={values} value={credentialChoice} onChange={setCredentialChoice} />}
          {credentialChoice && <p className="text-xs text-zinc-500">Use {credentialChoice.name} to authenticate to {String(values.site ?? values.baseUrl ?? service.name)}.{credentialChoice.needsConsent ? ' The provider will ask for additional permissions.' : ''}</p>}
          {method && fields.length > 0 && <FieldsForm key={method.id} fields={credentialChoice ? fields.filter(field => field.type !== 'secret' && field.key !== 'username') : fields} values={values} onChange={setValues} idPrefix={`${service.id}-${method.id}`} />}
          {error && <div role="alert" className="[overflow-wrap:anywhere]"><Alert>{error}</Alert></div>}
          <div className="flex items-center justify-between gap-2 pt-1">
            {!initial.service ? (
              <Button variant="ghost" disabled={busy} onClick={() => setStep({ kind: 'pick' })}>
                Back
              </Button>
            ) : (
              <span />
            )}
            <Button type="submit" variant="primary" loading={busy} disabled={!method || !!method.unavailable}>
              {busy ? 'Starting sign-in…' : retry || 'Continue'}
            </Button>
          </div>
          </form>}
        </div>
      )}

      {step.kind === 'paste' && <PasteStep step={step} onConnected={c => { if (cancelledFlow.current !== step.flowId) onConnected(c); }} onRestart={restart} />}

      {step.kind === 'device' && (
        <div className="space-y-5 py-2 text-center">
          <PairingInstructions device={step.device} showVerification={usesDeviceCode} />
          <p role="status" className="flex items-center justify-center gap-2 text-xs text-zinc-500">
            <Spinner className="size-3.5" />
            {step.device.browser ? 'Waiting for sign-in to complete…' : 'Waiting for approval…'}
          </p>
          <Button variant="ghost" onClick={restart}>Cancel sign-in</Button>
        </div>
      )}
    </Dialog>
  );
}

function cancelAuthorization(flowId: string) {
  void api(`/connect/${flowId}`, { method: 'DELETE' }).catch(() => {});
}

function connectionsAddress(base?: string) {
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/connections`;
    return url.href;
  } catch {
    return undefined;
  }
}

function BrowserProfileDisclosure({ owner, localUrl }: { owner?: { name: string; consoleUrl?: string }; localUrl?: string }) {
  const [expanded, setExpanded] = useState(!localUrl);
  const id = useId();
  const address = connectionsAddress(owner ? owner.consoleUrl : localUrl);
  return <div className="space-y-2 text-[13px] [overflow-wrap:anywhere]">
    {localUrl && <Button size="sm" variant="secondary" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>
      Use another browser profile
    </Button>}
    <div id={id} hidden={!expanded} className="space-y-2">
      {address ? <>
        <p>{owner && <>Open Connections on <b>{owner.name}</b>. </>}Switch profiles in your browser, then paste this address into the new profile. Sign in to Switchboard if asked. For setup, choose <b>Connect</b>. To renew access, find the connection and choose <b>Reconnect</b>.</p>
        <SelectableCopyField label="Connections address" value={address} copyLabel="Copy address" />
      </> : <p>Open Connections on {owner?.name ?? 'this Switchboard'} in the browser profile you want to use.</p>}
    </div>
  </div>;
}

function SelectableCopyField({ label, value, copyLabel }: { label: string; value: string; copyLabel: string }) {
  const id = useId();
  const [message, setMessage] = useState('');
  return <FormField label={label} htmlFor={id}>
    <div className="flex flex-wrap items-center gap-2">
      <Input id={id} readOnly value={value} className="min-w-0 flex-[1_1_12rem] font-mono" />
      <Button onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setMessage(`${label} copied.`);
        } catch {
          setMessage(`Couldn’t copy automatically. Select and copy the ${label.toLowerCase()} above.`);
        }
      }}>{copyLabel}</Button>
    </div>
    <p role="status" className="text-xs text-zinc-600 dark:text-zinc-300">{message}</p>
  </FormField>;
}

function PairingInstructions({ device, showVerification }: { showVerification: boolean; device: Extract<FlowResult, { status: 'device' }>['device'] }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const [image, setImage] = useState('');
  const [error, setError] = useState(false);
  const [expired, setExpired] = useState(false);
  const payload = device.qrCode;
  useEffect(() => {
    const deadline = device.qrExpiresAt;
    setExpired(deadline !== undefined && deadline <= Date.now());
    if (deadline === undefined || deadline <= Date.now()) return;
    const timer = setTimeout(() => setExpired(true), Math.min(deadline - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [payload, device.qrExpiresAt]);
  useEffect(() => {
    let active = true;
    setImage('');
    setError(false);
    if (payload) QRCode.toDataURL(payload, { width: 280, margin: 4, errorCorrectionLevel: 'M' })
      .then(value => { if (active) setImage(value); })
      .catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [payload]);
  if (device.browser) return <p className="text-[13px] text-zinc-600 dark:text-zinc-300">{device.instructions}</p>;
  if (device.qrCode !== undefined) return <div className="space-y-4">
    <p className="text-[13px] text-zinc-600 dark:text-zinc-300">{device.instructions ?? 'Scan this QR code with your device to connect.'}</p>
    {expired ? <div className="flex h-[280px] items-center justify-center gap-2 text-sm text-zinc-500"><Spinner />Refreshing QR code…</div> : error ? <Alert>Could not display the pairing code. Close this dialog and try again.</Alert> : image ?
      <img src={image} alt="Device pairing QR code" className="mx-auto size-[280px] max-w-full rounded-lg bg-white" /> :
      <div className="flex h-[280px] items-center justify-center"><Spinner /></div>}
  </div>;
  if (showVerification && device.verificationUri && device.userCode) return <div className="space-y-4 text-left [overflow-wrap:anywhere]">
    <h3 tabIndex={-1} ref={heading} className="font-medium">Approve sign-in at {safeHost(device.verificationUri)}</h3>
    <p className="text-[13px] text-zinc-600 dark:text-zinc-300">Open the verification page and enter this code. Keep this tab open while you approve access.</p>
    <SelectableCopyField label="Verification code" value={device.userCode} copyLabel="Copy code" />
    <a className="inline-block text-sm font-medium text-indigo-700 underline dark:text-indigo-300" href={device.verificationUriComplete ?? device.verificationUri} target="_blank" rel="noopener noreferrer">Open verification page (opens in a new tab)</a>
    <SelectableCopyField label="Verification address" value={device.verificationUri} copyLabel="Copy address" />
  </div>;
  return <div className="space-y-5">
    <p className="text-[13px] text-zinc-600 dark:text-zinc-300">Enter this code on the sign-in page:</p>
    <code className="inline-block rounded-xl bg-zinc-100 px-5 py-3 font-mono text-2xl font-semibold tracking-[0.2em] dark:bg-zinc-800">{device.userCode}</code>
    <div className="flex justify-center">
      <Button variant="primary" icon={<ExternalLink className="size-4" />} onClick={() => {
        navigator.clipboard?.writeText(device.userCode).catch(() => {});
        window.open(device.verificationUriComplete ?? device.verificationUri, '_blank', 'noopener');
      }}>Copy code and open {safeHost(device.verificationUri)}</Button>
    </div>
  </div>;
}

function PasteStep({ step, onConnected, onRestart }: { step: Extract<Step, { kind: 'paste' }>; onConnected: (c: Connection) => void; onRestart: () => void }) {
  const [pasted, setPasted] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const target = safeHost(step.redirectUri);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api<{ connection: Connection }>(`/connect/${step.flowId}/complete`, { body: { url: pasted } });
      onConnected(r.connection);
    } catch (err: any) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-5">
      <ol className="space-y-4 text-[13px] text-zinc-600 dark:text-zinc-300">
        <li className="flex gap-3">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-[11px] font-semibold text-white">1</span>
          <div className="space-y-2">
            <p>Sign in on the provider’s page.</p>
            <a autoFocus href={step.url} target="_blank" rel="noopener noreferrer" className="font-medium text-indigo-700 underline dark:text-indigo-300">
              Open sign-in page (opens in a new tab)
            </a>
          </div>
        </li>
        <li className="flex gap-3">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-[11px] font-semibold text-white">2</span>
          <p>
            After approval, copy the full address from the browser’s address bar. The destination page at <b className="break-all">{target}</b> may fail to load.
          </p>
        </li>
        <li className="flex gap-3">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-[11px] font-semibold text-white">3</span>
          <div className="min-w-0 flex-1 space-y-2">
            <label htmlFor="manual-return-address">Address after signing in</label>
            <Input
              id="manual-return-address"
              aria-describedby={error ? 'manual-return-error' : undefined}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={`${step.redirectUri}?code=…`}
              className="font-mono text-[12.5px]"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
        </li>
      </ol>
      {error && <div id="manual-return-error" role="alert"><Alert>{error}</Alert></div>}
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" onClick={onRestart}>
          Back
        </Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!pasted.trim()}>
          Complete sign-in
        </Button>
      </div>
    </form>
  );
}

function safeHost(u: string) {
  try {
    return new URL(u).host;
  } catch {
    return 'sign-in page';
  }
}

function RenameDialog({ connection, onClose, onDone }: { connection: Connection | null; onClose: () => void; onDone: (c: Connection) => void }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (connection) {
      setName(connection.name);
      setError('');
    }
  }, [connection]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      onDone(await api<Connection>(`/connections/${connection!.id}`, { method: 'PATCH', body: { name } }));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!connection} onClose={onClose} title={connection?.peer ? 'Rename locally' : 'Rename connection'} size="sm">
      <form onSubmit={submit} className="space-y-4">
        {connection?.peer && <div className="text-sm text-zinc-600 dark:text-zinc-400"><p>This changes your local name only. The connection on the peer and other users’ names stay the same.</p><PeerConnectionName connection={connection} always /></div>}
        <FormField label="Name" htmlFor="conn-name" description="Update scripts that use the old name. Connection IDs and saved calls stay unchanged.">
          <Input id="conn-name" value={name} onChange={(e) => setName(e.target.value)} className="font-mono" autoFocus spellCheck={false} />
        </FormField>
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ScriptsDialog({ connection: c, onClose }: { connection: Connection | null; onClose: () => void }) {
  const { info } = useSession();
  if (!c) return null;
  if (c.kind === 'mcp') return <Dialog open onClose={onClose} title="Use from scripts" description={`${c.name} · ${c.serviceName}`} size="lg">
    <div className="space-y-4 text-[13px]">
      <CopyField multiline value={`curl -X POST "${info.publicUrl}/api/connections/${c.id}/mcp/tools/list" -H "Authorization: Bearer $SWITCHBOARD_TOKEN" -H "Content-Type: application/json" --data '{}'`} />
      <CopyField multiline value={`curl -X POST "${info.publicUrl}/api/connections/${c.id}/mcp/tools/call" -H "Authorization: Bearer $SWITCHBOARD_TOKEN" -H "Content-Type: application/json" --data '{"name":"tool_name","arguments":{}}'`} />
      <Link to="/tokens" onClick={onClose} className="text-indigo-600 dark:text-indigo-400">Create a token limited to this connection</Link>
    </div>
  </Dialog>;
  const proxy = `${info.publicUrl}/proxy/${c.name}`;
  const examplePath = c.serviceId === 'gmail' ? '/gmail/v1/users/me/profile' : c.serviceId === 'github' ? '/user' : '/';
  return (
    <Dialog open onClose={onClose} title="Use from scripts" description={`${c.account?.label ?? c.name} · ${c.serviceName}`} size="lg">
      <div className="space-y-5 text-[13px]">
        <section className="space-y-2">
          <h3 className="font-medium">Through Switchboard</h3>
          <p className="text-zinc-500 dark:text-zinc-400">
            Send requests to the proxy URL with your Switchboard token. Paths are relative to <code className="font-mono text-xs">{c.baseUrl ?? 'the service'}</code>; Switchboard adds the
            credentials.
          </p>
          <CopyField value={proxy} />
          <CopyField multiline value={`curl -H "Authorization: Bearer $SWITCHBOARD_TOKEN" \\\n  ${proxy}${examplePath}`} />
        </section>
        {c.canIssueToken && (
          <section className="space-y-2">
            <h3 className="font-medium">Access token for an SDK</h3>
            <p className="text-zinc-500 dark:text-zinc-400">Returns a fresh access token. It is refreshed when needed, so ask for a new one instead of storing it.</p>
            <CopyField multiline value={`curl -H "Authorization: Bearer $SWITCHBOARD_TOKEN" \\\n  ${info.publicUrl}/api/connections/${c.name}/token`} />
          </section>
        )}
        <p className="text-zinc-500 dark:text-zinc-400">
          Need a token?{' '}
          <Link to="/tokens" onClick={onClose} className="font-medium text-indigo-600 hover:underline dark:text-indigo-400">
            Create one
          </Link>{' '}
          and limit it to this connection.
        </p>
      </div>
    </Dialog>
  );
}

function BrowserProfileDialog({ connection, onClose, onDone }: { connection: Connection; onClose: () => void; onDone: () => void }) {
  const [profile, setProfile] = useState(connection.browserProfile!);
  const [name, setName] = useState(profile.name ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<BrowserProfile[]>('/browser-profiles').then(list => { const current = list.find(p => p.id === profile.id); if (current) setProfile(current); }).catch(e => setError(e.message)); }, []);
  return <Dialog open onClose={onClose} title="Browser profile" size="sm">
    <form className="space-y-4" onSubmit={async e => { e.preventDefault(); setBusy(true); try { await api(`/browser-profiles/${profile.id}`, { method: 'PATCH', body: { name } }); onDone(); } catch (e: any) { setError(e.message); } finally { setBusy(false); } }}>
      <FormField label="Profile name" htmlFor="profile-name" description="Optional. A name helps you recognize saved sign-ins."><Input id="profile-name" autoFocus value={name} maxLength={100} placeholder="Work" onChange={e => setName(e.target.value)} /></FormField>
      <div><p className="mb-2 text-[13px] font-medium">Used by</p><ul className="space-y-1 text-[13px] text-zinc-600 dark:text-zinc-300">{profile.connections.map(c => <li className="break-words" key={c.id}>{c.name}</li>)}</ul></div>
      <p className="text-[13px] text-zinc-600 dark:text-zinc-300">Saved sign-ins stay on this device. Disconnecting the last connection deletes this profile.</p>
      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" loading={busy}>Save</Button></div>
    </form>
  </Dialog>;
}

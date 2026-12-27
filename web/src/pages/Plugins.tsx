import { useVisibleColumns, ListToolbar, ListFeedback, SortHeader, useList, useViewState } from '../components/ListControls';
import { Fragment, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ArrowUpCircle, ChevronDown, Download, GitBranch, MoreHorizontal, Power, PowerOff, Puzzle, RefreshCw, ScrollText, Settings2, Trash2, X } from 'lucide-react';
import { api, type Field, type PluginInfo } from '../api';
import { batchTargets, runPluginBatch, type BatchAction } from '../plugin-batch';
import { rememberUpdates, remembersUpdates, planWithRememberedAccess } from '../plugin-update';
import { useSession } from '../auth';
import { FieldsForm, initialValues } from '../components/forms';
import {
  ErrorReportAction, Alert, Badge, Button, Checkbox, CopyField, Dialog, Empty, FormField, IconButton, Menu, PageHeader, ServiceIcon, Spinner, Switch, Select, Table, Tabs, useConfirm, useToast,
} from '../components/ui';
import { ago, cx, useResource } from '../lib';
import { AccessDialog, CommunityPlugins, PluginChangeDialog, pluginSourceLabel, type PluginChangeRequest } from '../components/PluginChanges';

type UpdateInfo = { id: string; ref: string | null; current: string; latest?: string; updateAvailable: boolean; error?: string };

function sourceName(p: PluginInfo) {
  return p.source?.repo ?? (p.origin === 'builtin' ? 'Built in' : 'Local');
}

const STATUS: Record<PluginInfo['status'], { label: string; tone: 'green' | 'red' | 'amber' | 'neutral' }> = {
  active: { label: 'Active', tone: 'green' },
  error: { label: 'Error', tone: 'red' },
  blocked: { label: 'Waiting', tone: 'amber' },
  disabled: { label: 'Disabled', tone: 'neutral' },
};

export function Plugins() {
  const { headerRef, columns } = useVisibleColumns();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const plugins = useResource(() => api<PluginInfo[]>('/admin/plugins'));

  const [review, setReview] = useState<PluginInfo | null>(null);
  const [details, setDetails] = useState<PluginInfo | null>(null);
  const [view, setView] = useViewState('plugins', { tab: 'installed' });
  const tab = view.tab === 'community' ? 'community' : 'installed';
  const setTab = (tab: 'installed' | 'community') => setView({ tab });
  const [changeRequest, setChangeRequest] = useState<PluginChangeRequest | null>(null);
  const [settings, setSettings] = useState<PluginInfo | null>(null);
  const [logs, setLogs] = useState<PluginInfo | null>(null);
  const [updates, setUpdates] = useState<Record<string, UpdateInfo>>({});
  const [checking, setChecking] = useState(false);
  const [automaticUpdate, setAutomaticUpdate] = useState(false);
  const updating = changeRequest?.kind === 'update' || automaticUpdate;
  const [updateErrors, setUpdateErrors] = useState<UpdateInfo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchAction, setBatchAction] = useState<BatchAction | null>(null);
  const [batchError, setBatchError] = useState<{ title: string; messages: string[] } | null>(null);
  const locked = updating || !!batchAction || !!busy;

  const run = async (id: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(id);
    try {
      await fn();
      setSelectedIds(ids => ids.filter(selected => selected !== id));
      if (done) toast(done);
    } catch (e: any) {
      toast(e, 'error', 'Plugins', e, undefined, `plugin:${id}`);
    } finally {
      setBusy(null);
      plugins.reload();
    }
  };

  const checkUpdates = async (event: React.MouseEvent<HTMLButtonElement>) => {
    const origin = event.currentTarget;
    setChecking(true);
    setUpdateErrors([]);
    try {
      const list = await api<UpdateInfo[]>('/admin/plugins/check-updates', { method: 'POST' });
      setUpdates(Object.fromEntries(list.map((u) => [u.id, u])));
      setUpdateErrors(list.filter(u => u.error));
      const n = list.filter(u => u.updateAvailable && plugins.data?.some(p => p.id === u.id && p.source?.commit === u.current && (p.source?.ref ?? null) === u.ref)).length;
      if (n || !list.some(u => u.error)) toast(list.length ? (n ? `${n} update${n > 1 ? 's' : ''} available` : 'Everything is up to date') : 'No plugins installed from GitHub', 'info');
    } catch (e: any) {
      toast(e, 'error', 'Plugins', e, origin);
    } finally {
      setChecking(false);
    }
  };

  const updateFor = (plugin: PluginInfo) => {
    const checked = updates[plugin.id];
    return plugin.source && checked?.current === plugin.source.commit && checked.ref === (plugin.source.ref ?? null) ? checked : undefined;
  };
  const list = useList('plugins-installed', plugins.data ?? [], {
    search: p => [p.name, p.description, p.id, p.services.map(s => s.name).join(' ')],
    sorts: { name: p => p.name, status: p => p.status, source: sourceName },
    filters: { status: '', origin: '', updates: '', access: '' },
    filter: (p, f) => (!f.access || (!!p.access && f.access === (!p.access.approved ? 'pending' : p.access.permissions ? 'isolated' : 'unrestricted'))) && (!f.status || p.status === f.status) && (!f.origin || p.origin === f.origin) && (!f.updates || !!updateFor(p)?.updateAvailable),
  });
  const availableUpdates = (plugins.data ?? []).filter(p => updateFor(p)?.updateAvailable);
  const applied = (list: PluginInfo[], remember = false) => {
    if (remember) rememberUpdates(true);
    setChangeRequest(null);
    setSelectedIds([]);
    setUpdates({});
    plugins.reload();
    toast(`Applied changes to ${list.map((p) => p.name).join(', ')}`);
  };
  const startUpdate = async (selected: PluginInfo[]) => {
    if (locked || checking || !selected.length) return;
    if (!remembersUpdates()) { setChangeRequest({ kind: 'update', plugins: selected }); return; }
    setAutomaticUpdate(true);
    try {
      const plan = await planWithRememberedAccess(selected, api);
      setChangeRequest({ kind: 'update', plugins: selected, initialPlan: plan });
    } catch (e: any) {
      rememberUpdates(false);
      setChangeRequest({ kind: 'update', plugins: selected, initialError: e });
    } finally { setAutomaticUpdate(false); }
  };
  const updateAll = () => { void startUpdate(availableUpdates); };

  const byId = new Map(plugins.data?.map((p) => [p.id, p]));
  const selected = (plugins.data ?? []).filter(p => selectedIds.includes(p.id));
  const visibleSelected = list.visible.filter(p => selectedIds.includes(p.id)).length;
  const targets = batchTargets(selected);
  const countLabel = (label: string, rows: PluginInfo[]) => rows.length === selected.length ? label : `${label} (${rows.length})`;

  const runBatch = async (action: BatchAction) => {
    const rows = targets[action];
    if (locked || checking || !rows.length) return;
    if (action === 'Disable' || action === 'Uninstall') {
      const removing = action === 'Uninstall';
      const affected = new Set(rows.flatMap(p => p.dependents).filter(id => byId.get(id)?.enabled && !rows.some(p => p.id === id)));
      const overrides = rows.filter(p => p.overridesBuiltin);
      const ok = await confirm({
        title: `${action} ${rows.length} plugin${rows.length === 1 ? '' : 's'}?`,
        message: <div className="space-y-2">
          <p className="break-words font-medium">{rows.map(p => p.name).join(', ')}</p>
          {removing && !!overrides.length && <p>Switchboard will restore the built-in version of {overrides.map(p => p.name).join(', ')}.</p>}
          {(!removing || overrides.length < rows.length) && <p>Connections using these plugins will stop working until the plugins are {removing ? 'reinstalled' : 'enabled again'}. Connections are kept.</p>}
          {!!affected.size && <p>Dependent plugins may also stop working: {[...affected].map(id => byId.get(id)?.name).join(', ')}.</p>}
        </div>,
        confirm: action, danger: removing,
      });
      if (!ok) return;
    }
    setBatchAction(action);
    try {
      const failures = await runPluginBatch(action, rows, api);
      setSelectedIds([...failures.keys()]);
      if (failures.size) {
        setBatchError({
          title: rows.length === 1 ? `${action} failed` : `${action} failed for ${failures.size} of ${rows.length} plugins`,
          messages: [...failures].map(([id, error]) => `${byId.get(id)?.name ?? id}: ${error}`),
        });
      } else {
        const verb = { Reload: 'Reloaded', Enable: 'Enabled', Disable: 'Disabled', Uninstall: 'Uninstalled' }[action];
        toast(`${verb} ${rows.length} plugin${rows.length === 1 ? '' : 's'}`);
      }
    } catch (e) {
      setBatchError({ title: `${action} failed`, messages: [e instanceof Error ? e.message : String(e)] });
    } finally {
      await plugins.reload();
      setBatchAction(null);
    }
  };

  return (
    <>
      <PageHeader
        title="Plugins"
        actions={
          <>
            {availableUpdates.length ? <Button icon={<ArrowUpCircle className="size-4" />} loading={automaticUpdate} disabled={checking || locked} onClick={updateAll}>
              {`Update all (${availableUpdates.length})`}
            </Button> : <Button icon={<RefreshCw className="size-4" />} loading={checking} disabled={checking || locked} onClick={checkUpdates}>
              Check for updates
            </Button>}
            <Button variant="primary" icon={<Download className="size-4" />} disabled={locked} onClick={() => setChangeRequest({ kind: 'install' })}>
              Install
            </Button>
          </>
        }
      />
      {review?.access && <AccessDialog key={review.id} plugin={review} access={review.access} close={() => setReview(null)} saved={() => {setReview(null); plugins.reload();}}/>}
      {plugins.data?.some(p => p.access && !p.access.approved) && <Alert tone="amber" className="mb-4">
        <strong>Review plugin access</strong>
        <p>These plugins cannot start until you approve their permissions. You can leave any plugin blocked.</p>
        <div className="mt-2 flex flex-wrap gap-2">{plugins.data.filter(p => p.access && !p.access.approved).map(p =>
          <Button size="sm" key={p.id} onClick={() => setReview(p)}>Review {p.name}</Button>)}</div>
      </Alert>}
      {updateErrors.length > 0 && <ul className="space-y-1">{updateErrors.map(item => (
        <li key={item.id}><Alert reportOrigin={`plugin:${item.id}`} site="update" failure={item}>{byId.get(item.id)?.name ?? item.id}: {item.error}</Alert></li>
      ))}</ul>}
      {plugins.data?.filter(p => p.connectionPolicyNotice).map(p => <Alert key={p.id} tone="amber" className="mb-4"><p className="font-semibold">{p.name} writes paused after upgrade.</p><p>Review your connections and enable confirmed business writes where needed.</p><div className="mt-2 flex flex-wrap items-center gap-3"><Link className="font-medium underline underline-offset-4" to={`/admin/plugins/${encodeURIComponent(p.id)}/connections/${encodeURIComponent(p.connectionPolicyNotice!.serviceId)}/policies`}>Review {p.name} connections</Link><Button size="sm" disabled={locked} onClick={() => run(p.id, () => api(`/admin/plugins/${encodeURIComponent(p.id)}/connection-policy-notice/acknowledge`, { body: { version: p.connectionPolicyNotice!.version } }), 'Upgrade notice acknowledged')}>Acknowledge notice</Button></div></Alert>)}
      <Tabs value={tab} onChange={value => { if (!batchAction) { setSelectedIds([]); setTab(value); } }} tabs={[{ value: 'installed', label: 'Installed' }, { value: 'community', label: 'Community' }]} className="mb-4" />
      {plugins.error && <Alert site="offline" failure={plugins.error} recovery={<Button size="sm" variant="ghost" onClick={plugins.reload}>Try again</Button>} />}
      {tab === 'community' ? <CommunityPlugins installed={plugins.data ?? []} onInstall={(listings) => setChangeRequest(listings.length === 1 ? { kind: 'install', initial: listings[0] } : { kind: 'install', listings })} /> : plugins.loading && !plugins.data ? (
        <div className="flex justify-center py-20">
          <Spinner className="size-5" />
        </div>
      ) : plugins.error && !plugins.data ? null : !plugins.data?.length ? (
        <Empty icon={<Puzzle className="size-5" />} title="No plugins" action={<Button variant="primary" onClick={() => setChangeRequest({ kind: 'install' })}>Install from GitHub</Button>} />
      ) : (
        <div className="space-y-3">
          <ListToolbar list={list} label="plugins" sorts={[{ value: 'name', label: 'Name' }, { value: 'status', label: 'Status' }, { value: 'source', label: 'Source' }]}>
            <Select aria-label="Plugin status" value={list.state.status} onChange={e => list.set({ status: e.target.value })} className="w-36"><option value="">Any status</option>{Object.entries(STATUS).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}</Select>
            <Select aria-label="Plugin origin" value={list.state.origin} onChange={e => list.set({ origin: e.target.value })} className="w-36"><option value="">Any source</option><option value="builtin">Built in</option><option value="installed">Installed</option></Select>
            <Select aria-label="Plugin access" value={list.state.access} onChange={e => list.set({ access:e.target.value })} className="w-44">
              <option value="">All access</option><option value="pending">Awaiting approval</option><option value="isolated">Isolated access</option><option value="unrestricted">Unrestricted access</option>
            </Select>
            <Select aria-label="Plugin updates" value={list.state.updates} onChange={e => list.set({ updates: e.target.value })} className="w-40"><option value="">All updates</option><option value="available">Update available</option></Select>
          </ListToolbar>
          {!!selected.length && <div className="sticky top-2 z-10 flex items-center gap-3 rounded-xl bg-white p-2 shadow-md ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-700">
            <Menu align="start" width={240}
              trigger={props => <Button {...props} variant="primary" size="sm" loading={!!batchAction} disabled={locked || checking || plugins.loading}>
                Batch actions <ChevronDown className="size-3.5" />
              </Button>}
              items={[
                { label: countLabel('Track latest release', targets.Update), icon: <GitBranch />, hidden: !targets.Update.length,
                  onSelect: () => setChangeRequest({ kind: 'update', plugins: targets.Update, mode: 'latest' }) },
                { label: countLabel('Update', targets.Update), icon: <ArrowUpCircle />, hidden: !targets.Update.length, onSelect: () => void startUpdate(targets.Update) },
                { label: 'Reload', icon: <RefreshCw />, onSelect: () => void runBatch('Reload') },
                { label: countLabel('Enable', targets.Enable), icon: <Power />, hidden: !targets.Enable.length, onSelect: () => void runBatch('Enable') },
                { label: countLabel('Disable', targets.Disable), icon: <PowerOff />, hidden: !targets.Disable.length, onSelect: () => void runBatch('Disable') },
                ...(targets.Uninstall.length ? ['separator' as const, {
                  label: countLabel('Uninstall', targets.Uninstall), icon: <Trash2 />, danger: true, onSelect: () => void runBatch('Uninstall'),
                }] : []),
              ]}
            />
            <span className="text-[13px] font-medium tabular-nums" role="status">
              {selected.length} selected{visibleSelected < selected.length && ` (${selected.length - visibleSelected} hidden)`}
            </span>
            <IconButton label="Clear selection" className="ml-auto" disabled={!!batchAction} onClick={() => setSelectedIds([])}><X className="size-4" /></IconButton>
          </div>}
          <ListFeedback empty={!list.visible.length} filtered={list.filtered} label="plugins" retry={plugins.reload} reset={list.reset} />
          {!!list.visible.length && <Table label="Plugins"><thead><tr ref={headerRef}>
            <th scope="col" className="w-10"><Checkbox aria-label="Select all visible plugins" disabled={!!batchAction}
              checked={visibleSelected === list.visible.length}
              indeterminate={visibleSelected > 0 && visibleSelected < list.visible.length}
              onChange={checked => {
                const visible = new Set(list.visible.map(p => p.id));
                setSelectedIds(ids => checked ? [...new Set([...ids, ...visible])] : ids.filter(id => !visible.has(id)));
              }} /></th>
            <SortHeader list={list} field="name">Plugin</SortHeader>
            <th scope="col" className="hidden w-20 sm:table-cell">Version</th>
            <SortHeader list={list} field="status" className="hidden w-24 sm:table-cell">Status</SortHeader>
            <SortHeader list={list} field="source" className="hidden w-[28%] lg:table-cell">Source</SortHeader>
            <th scope="col" className="w-32"><span className="sr-only">Actions</span></th>
          </tr></thead><tbody>
          {list.visible.map((p) => {
            const st = STATUS[p.status];
            const upd = updateFor(p);
            const checked = selectedIds.includes(p.id);
            const status = <><Badge tone={st.tone}>{st.label}</Badge>{upd?.updateAvailable && <Badge tone="indigo">Update</Badge>}</>;
            return (
              <Fragment key={p.id}><tr className={cx(checked && 'bg-indigo-50 dark:bg-indigo-500/10', !p.enabled && !checked && 'opacity-70')}>
                <td><Checkbox aria-label={`Select ${p.name}`} checked={checked} disabled={!!batchAction}
                  onChange={value => setSelectedIds(ids => value ? [...ids, p.id] : ids.filter(id => id !== p.id))} /></td>
                <td><div className="flex min-w-0 items-center gap-2"><span className="hidden sm:block"><ServiceIcon icon={p.icon} name={p.name} size="sm" /></span><div className="min-w-0 flex-1">
                  <button type="button" onClick={() => setDetails(p)} className="block max-w-full truncate font-semibold hover:text-indigo-600 dark:hover:text-indigo-400" title={p.name}>{p.name}</button>
                  <div className="mt-1 flex flex-wrap gap-1 sm:hidden">{status}</div>
                  {p.description && <div className="hidden truncate text-xs text-zinc-500 sm:block" title={p.description}>{p.description}</div>}
                  {p.access && <button className="block text-xs underline underline-offset-2" onClick={() => setReview(p)}>{p.access.approved ? p.access.permissions ? 'Isolated access' : 'Unrestricted access' : 'Review access'}</button>}
                  {p.error && p.status !== 'disabled' && <div className="truncate text-xs text-rose-600 dark:text-rose-400" title={p.error}>{p.error}</div>}
                </div></div>
                </td>
                <td className="hidden font-mono text-xs text-zinc-500 sm:table-cell">{p.version}</td>
                <td className="hidden sm:table-cell"><div className="flex flex-wrap gap-1">{status}</div></td>
                <td className="hidden lg:table-cell">{p.source ? <a href={`https://github.com/${p.source.repo}/tree/${p.source.commit}/${p.source.path}`} target="_blank" rel="noreferrer" className="block min-w-0 hover:text-indigo-600 dark:hover:text-indigo-400" title={`${p.source.repo}/${p.source.path}`}><span className="block truncate text-xs">{p.source.repo}{p.source.path && `/${p.source.path}`}</span><span className="block truncate text-xs text-zinc-500">{pluginSourceLabel(p.source)} <span className="font-mono">@{p.source.commit.slice(0, 7)}</span></span></a> : <span className="text-xs text-zinc-500">{sourceName(p)}</span>}</td>
                <td><div className="flex items-center justify-end gap-1">

                    {busy === p.id && <Spinner className="mr-1" />}
                    {p.hasSettings && (
                      <IconButton label={`Settings for ${p.name}`} disabled={locked} onClick={() => setSettings(p)}><Settings2 className="size-3.5" /></IconButton>
                    )}
                    <Switch
                      label={`${p.enabled ? 'Disable' : 'Enable'} ${p.name}`}
                      checked={p.enabled}
                      disabled={locked}
                      onChange={async (v) => {
                        if (!v && p.dependents.length) {
                          const ok = await confirm({
                            title: `Disable ${p.name}?`,
                            message: <>These plugins depend on it and will stop too: {p.dependents.join(', ')}.</>,
                            confirm: 'Disable',
                          });
                          if (!ok) return;
                        }
                        run(p.id, () => api(`/admin/plugins/${p.id}`, { method: 'PATCH', body: { enabled: v } }));
                      }}
                    />
                    <Menu
                      trigger={(t) => (
                        <IconButton label={`Actions for ${p.name}`} disabled={locked} {...t}>
                          <MoreHorizontal className="size-4" />
                        </IconButton>
                      )}
                      items={[
                        ...p.services.filter(s => s.connectionPolicies?.length).map(s => ({ label: p.services.filter(item => item.connectionPolicies?.length).length > 1 ? `Manage ${s.name} connection writes` : 'Manage connection writes', icon: <Settings2 />, onSelect: () => navigate(`/admin/plugins/${encodeURIComponent(p.id)}/connections/${encodeURIComponent(s.id)}/policies`) })),
                        {
                          label: upd?.updateAvailable ? 'Update now' : 'Update',
                          icon: <ArrowUpCircle />,
                          hidden: !p.source,
                          onSelect: () => { void startUpdate([p]); },
                        },
                        { label: 'Version & updates…', icon: <GitBranch />, hidden: !p.source, onSelect: () => setChangeRequest({ kind: 'update', plugins: [p], mode: 'edit' }) },
                        { label: 'Reload', icon: <RefreshCw />, onSelect: () => run(p.id, () => api(`/admin/plugins/${p.id}/reload`, { method: 'POST' }), `${p.name} reloaded`) },
                        { label: 'Log', icon: <ScrollText />, onSelect: () => setLogs(p) },
                        ...(p.origin === 'installed'
                          ? [
                              'separator' as const,
                              {
                                label: 'Uninstall',
                                icon: <Trash2 />,
                                danger: true,
                                onSelect: async () => {
                                  const ok = await confirm({
                                    title: `Uninstall ${p.name}?`,
                                    message: p.overridesBuiltin
                                      ? 'The built-in version will be used again.'
                                      : 'Connections that use its services stop working until it is installed again. They are not deleted.',
                                    confirm: 'Uninstall',
                                    danger: true,
                                  });
                                  if (ok) run(p.id, () => api(`/admin/plugins/${p.id}`, { method: 'DELETE' }), `${p.name} uninstalled`);
                                },
                              },
                            ]
                          : []),
                      ]}
                    />
                </div></td>
              </tr>
                {(p.status === 'error' || (!!p.error && p.status !== 'disabled')) && <tr><td colSpan={columns}><ErrorReportAction site="plugin" reportOrigin={`plugin:${p.id}`} label="Plugin failed to load" /></td></tr>}
              </Fragment>
            );
          })}
          </tbody></Table>}
        </div>
      )}
      <Dialog open={!!batchError} onClose={() => setBatchError(null)} title={batchError?.title}>
        <Alert site="Plugins" reportOrigin="unknown"><ul className="space-y-1">{batchError?.messages.map((error, i) => <li key={i}>{error}</li>)}</ul></Alert>
      </Dialog>
      <Dialog reportOrigin={details ? `plugin:${details.id}` : undefined} open={!!details} onClose={() => setDetails(null)} title={details?.name ?? 'Plugin'}>
        {details && <div className="space-y-3 text-[13px]">
          <p className="text-zinc-500">{details.description}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
            <dt className="text-zinc-500">Version</dt><dd>{details.version}</dd>
            <dt className="text-zinc-500">Source</dt><dd className="break-all">{details.source ? <a href={`https://github.com/${details.source.repo}/tree/${details.source.commit}/${details.source.path}`} target="_blank" rel="noreferrer" className="text-indigo-600 dark:text-indigo-400">{details.source.repo}/{details.source.path} · {pluginSourceLabel(details.source)} @{details.source.commit.slice(0, 7)}</a> : sourceName(details)}{details.overridesBuiltin && ' · Replaces the built-in version'}</dd>
            <dt className="text-zinc-500">Uses</dt><dd>{details.dependencies.length ? details.dependencies.map(d => <span key={d} className={cx('mr-2', byId.get(d)?.status !== 'active' && 'text-rose-600 dark:text-rose-400')}>{d}{details.dependencyVersions?.[d] && ` ${details.dependencyVersions[d]}`}</span>) : 'None'}</dd>
            <dt className="text-zinc-500">Provides</dt><dd>{details.services.map(s => s.name).join(', ') || 'No services'}</dd>
          </dl>
          {details.error && <Alert site="Plugins" failure={details.error} />}
        </div>}
      </Dialog>
      <PluginChangeDialog request={changeRequest} onClose={() => setChangeRequest(null)} onApplied={(list) => applied(list, changeRequest?.kind === 'update')} />
      {settings && <SettingsDialog key={settings.id} plugin={settings} onClose={() => setSettings(null)} onSaved={() => { setSettings(null); plugins.reload(); toast('Settings saved'); }} />}
      <LogDialog plugin={logs} onClose={() => setLogs(null)} />
    </>
  );
}

function SettingsDialog({ plugin, onClose, onSaved }: { plugin: PluginInfo | null; onClose: () => void; onSaved: () => void }) {
  const { info } = useSession();
  const [data, setData] = useState<{ fields: Field[]; values: Record<string, any>; secretsSet: string[]; usesRedirect: boolean } | null>(null);
  const [removeSecret, setRemoveSecret] = useState(false);
  const [values, setValues] = useState<Record<string, any>>({});
  const [error, setError] = useState<string | Error>('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!plugin) return;
    setData(null);
    setRemoveSecret(false);
    setValues({});
    setError('');
    api(`/admin/plugins/${plugin.id}/settings`).then(
      (d) => {
        setData(d);
        setValues(initialValues(d.fields, d.values));
      },
      (e) => setError(e),
    );
  }, [plugin]);
  const oauthKey = data?.fields.find(f => f.key.startsWith('sbOAuth_'))?.key;
  const usesOAuth = plugin && (oauthKey || plugin.id === 'oauth2' || plugin.dependencies.includes('oauth2') || data?.usesRedirect);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    // Empty secret fields keep their stored value.
    const body = Object.fromEntries(Object.entries(values).filter(([k, v]) => !(data!.secretsSet.includes(k) && v === '')));
    if (oauthKey && removeSecret) body[oauthKey] = '';
    try {
      await api(`/admin/plugins/${plugin!.id}/settings`, { method: 'PUT', body });
      onSaved();
    } catch (err: any) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog reportOrigin={plugin ? `plugin:${plugin.id}` : undefined} open={!!plugin} onClose={onClose} title={`${plugin?.name} settings`} description="Shared by everyone using this plugin.">
      {!data ? (
        error ? <Alert site="Plugins" failure={error} /> : <div className="flex justify-center py-8"><Spinner /></div>
      ) : (
        <form onSubmit={submit} className="space-y-5">
          {usesOAuth && (
            <FormField label="Redirect URI" description="Register this at the provider for the OAuth client.">
              <CopyField value={info.callbackUrl} />
            </FormField>
          )}
          {!removeSecret && <FieldsForm fields={data.fields} values={values} onChange={setValues} secretsSet={data.secretsSet} idPrefix={`settings-${plugin?.id}`} />}
          {error && <Alert site="Plugins" failure={error} />}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy}>
              Save
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function LogDialog({ plugin, onClose }: { plugin: PluginInfo | null; onClose: () => void }) {
  const detail = useResource(async () => (plugin ? api<PluginInfo>(`/admin/plugins/${plugin.id}`) : null), [plugin?.id]);
  return (
    <Dialog reportOrigin={plugin ? `plugin:${plugin.id}` : undefined} open={!!plugin} onClose={onClose} title={`${plugin?.name} log`} description={detail.data?.loadedAt ? `Loaded ${ago(detail.data.loadedAt).toLowerCase()}` : undefined} size="lg">
      {detail.error ? <Alert site="Plugins" failure={detail.error} /> : !detail.data ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : !detail.data.logs?.length ? (
        <p className="text-[13px] text-zinc-500">Nothing logged yet.</p>
      ) : (
        <div className="rounded-lg bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-200">
          {detail.data.logs.map((l, i) => (
            <div key={i} className="flex flex-wrap gap-3">
              <span className="shrink-0 text-zinc-500">{new Date(l.at).toLocaleTimeString()}</span>
              <span className={cx('break-all', l.level === 'error' && 'text-rose-400', l.level === 'warn' && 'text-amber-300')}>{l.message}</span>
              {l.level === 'error' && <ErrorReportAction site="log" label="Plugin log error" />}
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

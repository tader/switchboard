import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api, type ConnectionPolicy, type ConnectionPolicyList, type ConnectionPolicyRow, type PluginInfo } from '../api';
import { useResource } from '../lib';
import { Alert, Badge, Button, Dialog, Empty, PageHeader, Spinner } from '../components/ui';

export function ConnectionPolicies() {
  const { pluginId = '', serviceId = '' } = useParams();
  const data = useResource(() => api<ConnectionPolicyList>(`/admin/services/${encodeURIComponent(serviceId)}/connection-policies`), [serviceId]);
  const plugin = useResource(() => api<PluginInfo>(`/admin/plugins/${encodeURIComponent(pluginId)}`), [pluginId]);
  const [selection, setSelection] = useState<{ row: ConnectionPolicyRow; policy: ConnectionPolicy } | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | Error>('');
  const [message, setMessage] = useState('');
  const inFlight = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!selection) return;
    const frame = requestAnimationFrame(() => cancel.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [selection]);
  const actionId = (id: string, key: string) => `policy-${id}-${key}`;
  const restoreFocus = (id?: string) => requestAnimationFrame(() => (id && document.getElementById(id) || heading.current)?.focus());
  const close = () => {
    if (inFlight.current) return;
    const id = selection && actionId(selection.row.id, selection.policy.key);
    setSelection(null); restoreFocus(id || undefined);
  };
  const save = async (row: ConnectionPolicyRow, policy: ConnectionPolicy, value: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true; setSaving(row.id); setError(''); setMessage('');
    try {
      const saved = await api<Pick<ConnectionPolicyRow, 'id' | 'bindingRevision' | 'policies'>>(`/admin/connections/${encodeURIComponent(row.id)}/policies/${encodeURIComponent(policy.key)}`, {
        method: 'PUT', body: { value, bindingRevision: row.bindingRevision }, signal: AbortSignal.timeout(15000),
      });
      data.setData(current => current && ({ ...current, connections: current.connections.map(item => item.id === saved.id ? { ...item, ...saved } : item) }));
      setSelection(null); setMessage(`${policy.label} ${saved.policies[policy.key] ? 'enabled' : 'disabled'} for ${row.name}.`);
    } catch (e: any) {
      setSelection(null);
      setError(e.status === 409 || e.status === 404 ? 'This connection changed or was removed. Select it again and confirm the current identity before enabling writes.' : `Couldn’t save connection write settings. ${e.message} The current state has been requested again; review it before retrying.`);
      await data.reload();
    } finally {
      inFlight.current = false; setSaving(null); restoreFocus(actionId(row.id, policy.key));
    }
  };
  const name = plugin.data?.name ?? 'Plugin';
  return <>
    <Link to="/admin/plugins" className="mb-4 inline-block text-[13px] text-indigo-600 underline-offset-4 hover:underline dark:text-indigo-400">Back to Plugins</Link>
    <PageHeader title={`${name} connection writes`} description={`Allow confirmed business writes for individual ${name} connections on this instance.`} />
    <h2 ref={heading} tabIndex={-1} className="sr-only">Local connections</h2>
    <p role="status" className="mb-3 text-[13px] text-zinc-600 empty:hidden dark:text-zinc-300">{message}</p>
    {error && <div className="mb-4"><Alert site="ConnectionPolicies" failure={error} /></div>}
    {data.loading && !data.data ? <div role="status" className="flex items-center gap-2 py-12"><Spinner />Loading connection write settings…</div> : data.error ? <Alert site="ConnectionPolicies" failure={data.error} recovery={<Button size="sm" onClick={data.reload}>Retry</Button>}>Couldn’t load connection write settings. Retry to see the current state. Connection write management requires compatible Switchboard and plugin versions.</Alert> : !data.data?.connections.length ? <Empty title={`No eligible local ${name} connections`} /> : data.data.policies.map(policy => <section key={policy.key} aria-label={policy.label} className="mb-6">
      <h2 className="mb-2 text-sm font-semibold">{policy.label}</h2>
      {policy.description && <p className="mb-3 text-[13px] text-zinc-600 dark:text-zinc-400">{policy.description}</p>}
      <div className="hidden grid-cols-[minmax(0,1fr)_12rem_10rem] gap-4 px-4 pb-2 text-xs font-medium text-zinc-500 dark:text-zinc-400 md:grid"><span>Connection</span><span>{policy.label}</span><span className="text-right">Action</span></div>
      <ul className="divide-y divide-zinc-200 rounded-xl bg-white ring-1 ring-zinc-200 dark:divide-zinc-800 dark:bg-zinc-900 dark:ring-zinc-800">
        {data.data!.connections.map(row => <li key={row.id} className="grid min-w-0 gap-4 p-4 md:grid-cols-[minmax(0,1fr)_12rem_10rem] md:items-center">
          <div className="min-w-0 text-[13px]">
            <h3 className="break-words font-semibold">{row.name}</h3>
            <p className="mt-1 break-words text-zinc-600 dark:text-zinc-400">{row.account ?? 'Account label unavailable'} · Owner: {row.owner}</p>
            <p className="mt-1 break-all font-mono text-xs text-zinc-500 dark:text-zinc-400">Reference: {row.id}</p>
          </div>
          <div><Badge tone={row.policies[policy.key] ? 'green' : 'neutral'}>{row.policies[policy.key] ? 'Enabled' : 'Disabled'}</Badge><span className="ml-2 text-xs text-zinc-500 dark:text-zinc-400 md:hidden">{policy.label}</span></div>
          <Button id={actionId(row.id, policy.key)} className="justify-self-start md:justify-self-end" loading={saving === row.id} disabled={!!saving || data.loading} aria-label={`${row.policies[policy.key] ? 'Disable' : 'Enable'} writes for ${row.name}, owner ${row.owner}, reference ${row.id}`} onClick={() => row.policies[policy.key] ? void save(row, policy, false) : setSelection({ row, policy })}>{row.policies[policy.key] ? 'Disable writes' : 'Enable writes'}</Button>
        </li>)}
      </ul>
    </section>)}
    <Dialog open={!!selection} onClose={close} title="Enable confirmed business writes?" footer={<><Button ref={cancel} autoFocus disabled={!!saving} onClick={close}>Cancel</Button><Button variant="primary" loading={!!saving} disabled={!!saving} onClick={() => selection && void save(selection.row, selection.policy, true)}>Enable writes</Button></>}>
      {selection && <div className="space-y-3 text-[13px]"><p className="break-words font-semibold">{selection.row.name}</p><p className="break-words">{selection.row.account ?? 'Account label unavailable'} · Owner: {selection.row.owner}</p><p className="break-all font-mono text-xs text-zinc-500 dark:text-zinc-400">Reference: {selection.row.id}</p><p>People and integrations already authorized to use this connection can submit business writes after confirming each action.</p></div>}
    </Dialog>
  </>;
}

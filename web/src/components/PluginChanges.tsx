import { MigrationImpact, MigrationResult, type AppliedChanges } from './PluginMigration';
import { ListToolbar, ListFeedback, SortHeader, useList } from './ListControls';
import { useEffect, useState } from 'react';
import { ChevronRight, Download, RefreshCw } from 'lucide-react';
import { api, type CatalogSource, type CommunityPlugin, type Connection, type PluginCatalog, type PluginInfo, type PluginGrant, type PluginPlan } from '../api';
import { Alert, Badge, Button, Checkbox, Dialog, FormField, Input, Select, Spinner, Table, ServiceIcon } from './ui';

export type PluginChangeRequest =
  | { kind: 'install'; initial?: CommunityPlugin; listings?: CommunityPlugin[] }
  | { kind: 'update'; plugins: PluginInfo[]; mode?: 'edit' | 'latest'; initialError?: string | Error; initialPlan?: PluginPlan };

export function CommunityPlugins({ installed, onInstall }: { installed: PluginInfo[]; onInstall: (listings: CommunityPlugin[]) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [managing, setManaging] = useState(false);
  const [catalog, setCatalog] = useState<PluginCatalog | null>(null);
  const [details, setDetails] = useState<CommunityPlugin | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | Error>('');
  const load = async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try { setCatalog(await api<PluginCatalog>('/admin/plugins/community', { signal })); }
    catch (e: any) { if (!signal?.aborted) setError(e); }
    finally { if (!signal?.aborted) setLoading(false); }
  };
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, []);
  const installation = (p: CommunityPlugin) => { const present = installed.find(i => i.id === p.id); return present?.origin === 'installed' ? 'installed' : present ? 'builtin' : 'available'; };
  const list = useList('plugins-community', catalog?.plugins ?? [], { search: p => [p.id, p.name, p.description, p.repo], sorts: { name: p => p.name, source: p => p.repo, status: installation }, filters: { status: '', source: '', catalog: '' }, filter: (p, f) => (!f.catalog || p.catalogSource === f.catalog) && (!f.status || installation(p) === f.status) && (!f.source || p.repo === f.source) });
  const eligible = list.visible.filter(p => installation(p) !== 'installed');
  const chosen = (catalog?.plugins ?? []).filter(p => selected.includes(p.id) && installation(p) !== 'installed');
  return <div className="space-y-3">
    <ListToolbar list={list} label="community plugins" placeholder="Search plugins…" sorts={[{ value: 'name', label: 'Name' }, { value: 'source', label: 'Source' }, { value: 'status', label: 'Status' }]}>
      <Select aria-label="Community installation state" value={list.state.status} onChange={e => list.set({ status: e.target.value })} className="w-40"><option value="">Any status</option><option value="available">Not installed</option><option value="installed">Installed</option><option value="builtin">Built in only</option></Select>
      <Select aria-label="Community repository" value={list.state.source} onChange={e => list.set({ source: e.target.value })} className="w-44"><option value="">All repositories</option>{[...new Set(catalog?.plugins.map(p => p.repo))].sort().map(repo => <option key={repo} value={repo}>{repo}</option>)}</Select>
      <Select aria-label="Curated list" value={list.state.catalog} onChange={e => list.set({ catalog: e.target.value })} className="w-44"><option value="">All curated lists</option>{catalog?.sources?.map(source => <option key={JSON.stringify([source.repo.toLowerCase(), source.path, source.ref])} value={JSON.stringify([source.repo.toLowerCase(), source.path, source.ref])}>{source.name}</option>)}</Select>
      <Button onClick={() => setManaging(true)}>Manage lists</Button>
      <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => void load()}>Refresh</Button>
    </ListToolbar>
    {!!catalog?.warnings?.length && <Alert tone="amber"><ul>{catalog.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul></Alert>}
    {!!chosen.length && <div className="flex flex-wrap items-center gap-2"><Button variant="primary" onClick={() => onInstall(chosen)}>Install selected ({chosen.length})</Button><Button variant="ghost" onClick={() => setSelected([])}>Clear selection</Button></div>}
    <ListFeedback loading={loading && !catalog} error={error instanceof Error ? error : error ? new Error(error) : undefined} empty={!list.visible.length} filtered={list.filtered} label="community plugins" retry={() => void load()} reset={list.reset} />
    {!!list.visible.length && <Table label="Community plugins"><thead><tr><th className="w-10"><Checkbox aria-label="Select all available visible plugins" checked={!!eligible.length && eligible.every(p => selected.includes(p.id))} disabled={!eligible.length} onChange={checked => setSelected(ids => checked ? [...new Set([...ids, ...eligible.map(p => p.id)])] : ids.filter(id => !eligible.some(p => p.id === id)))} /></th><SortHeader list={list} field="name">Plugin</SortHeader><SortHeader list={list} field="status" className="w-28">Status</SortHeader><SortHeader list={list} field="source" className="hidden w-[28%] lg:table-cell">Source</SortHeader><th className="w-12 sm:w-32"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{list.visible.map(p => { const state = installation(p); return <tr key={p.id}>
        <td><Checkbox aria-label={`Select ${p.name}`} checked={state !== 'installed' && selected.includes(p.id)} disabled={state === 'installed'} onChange={checked => setSelected(ids => checked ? [...ids, p.id] : ids.filter(id => id !== p.id))} /></td>
        <td><div className="flex min-w-0 items-center gap-2"><ServiceIcon icon={p.icon} name={p.name} size="sm" /><div className="min-w-0"><button type="button" onClick={() => setDetails(p)} className="block max-w-full truncate text-left font-semibold hover:text-indigo-600 dark:hover:text-indigo-400" title={p.name}>{p.name}</button><div className="truncate text-xs text-zinc-500" title={p.description}>{p.description}</div></div></div></td>
        <td><Badge tone={state === 'installed' ? 'green' : 'neutral'}>{state === 'installed' ? 'Installed' : state === 'builtin' ? 'Built in' : 'Available'}</Badge></td><td className="hidden lg:table-cell"><a className="block truncate text-xs text-zinc-500 hover:text-indigo-600 dark:hover:text-indigo-400" href={`https://github.com/${p.repo}`} target="_blank" rel="noreferrer" title={p.repo}>{p.repo}</a></td>
        <td className="text-right">{state !== 'installed' && <Button size="sm" aria-label={`Install ${p.name}`} icon={<Download className="size-3.5" />} title={state === 'builtin' ? 'Install external version' : undefined} onClick={() => onInstall([p])}><span className="hidden sm:inline">Install</span></Button>}</td>
      </tr>; })}</tbody>
    </Table>}
    <CatalogSourcesDialog open={managing} onClose={() => setManaging(false)} onSaved={() => { setManaging(false); setSelected([]); void load(); }} />
    <Dialog open={!!details} onClose={() => setDetails(null)} title={details?.name ?? 'Plugin'}>{details && <div className="space-y-3 text-[13px]"><p className="text-zinc-500">{details.description}</p><a href={`https://github.com/${details.repo}`} target="_blank" rel="noreferrer" className="break-all text-indigo-600 dark:text-indigo-400">{details.repo}</a><div className="flex justify-end"><Button onClick={() => setDetails(null)}>Done</Button></div></div>}</Dialog>
  </div>;
}

function CatalogSourcesDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const [sources, setSources] = useState<CatalogSource[] | null>(null);
  const [error, setError] = useState<string | Error>('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setSources(null); setError('');
    const controller = new AbortController();
    api<CatalogSource[]>('/admin/plugins/community/sources', { signal: controller.signal }).then(setSources, e => { if (!controller.signal.aborted) setError(e); });
    return () => controller.abort();
  }, [open]);
  const change = (index: number, field: keyof CatalogSource, value: string) => setSources(items => items!.map((s, i) => i === index ? { ...s, [field]: value } : s));
  return <Dialog open={open} onClose={() => { if (!busy) onClose(); }} title="Curated plugin lists">
    <form className="space-y-4" onSubmit={async e => {
      e.preventDefault(); setBusy(true); setError('');
      try { await api('/admin/plugins/community/sources', { method: 'PUT', body: { sources: sources!.slice(1) } }); onSaved(); }
      catch (e: any) { setError(e); } finally { setBusy(false); }
    }}>
      <p className="text-[13px] text-zinc-500">Public GitHub JSON catalogs using the community catalog format. Lists are shared by all administrators. Earlier lists take precedence for duplicate plugin IDs.</p>
      {!sources && !error && <Spinner />}
      {sources?.map((source, i) => <fieldset key={i} disabled={busy || i === 0} className="space-y-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
        {i === 0 ? <p className="text-[13px]">{source.name} · {source.repo}</p> : <>
          <FormField label="Name" htmlFor={`catalog-name-${i}`}><Input id={`catalog-name-${i}`} required maxLength={100} value={source.name} onChange={e => change(i, 'name', e.target.value)} /></FormField>
          <FormField label="GitHub repository" htmlFor={`catalog-repo-${i}`}><Input id={`catalog-repo-${i}`} required placeholder="owner/repo" value={source.repo} onChange={e => change(i, 'repo', e.target.value)} /></FormField>
          <FormField label="JSON file path" htmlFor={`catalog-path-${i}`}><Input id={`catalog-path-${i}`} required value={source.path} onChange={e => change(i, 'path', e.target.value)} /></FormField>
          <FormField label="Branch or tag" htmlFor={`catalog-ref-${i}`}><Input id={`catalog-ref-${i}`} required value={source.ref} onChange={e => change(i, 'ref', e.target.value)} /></FormField>
          <Button onClick={() => setSources(items => items!.filter((_, index) => index !== i))}>Remove list</Button>
        </>}
      </fieldset>)}
      {sources && <Button disabled={busy || sources.length >= 21} onClick={() => setSources(items => [...items!, { name: '', repo: '', path: 'plugins.json', ref: 'main' }])}>Add list</Button>}
      {error && <Alert site="PluginChanges" failure={error} />}
      <div className="flex justify-end gap-2"><Button disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!sources}>Save</Button></div>
    </form>
  </Dialog>;
}

function supported(grant: PluginGrant) {
  return ['browser','program','filesystem','storage','secrets.read','network.http','network.connect','network.local'].includes(grant.type);
}

export function UnrestrictedNotice() {
  return <p>This plugin runs inside Switchboard. It can read all credentials, access files, reach local networks and start other programs with the server account’s permissions. Updates retain full access unless the source changes or a dependency is added. Revocation cannot undo copied data or stop independent processes.</p>;
}

export function GrantList({ grants, site }: { grants: PluginGrant[]; site?:Permissions['connectionSite'] }) {
  const display = (text:string) => site ? text.replaceAll('https://tenant.invalid', 'https://*.'+site.domain).replaceAll('/__page__',site.page) : text;
  return <ul className="space-y-1 [overflow-wrap:anywhere] text-xs">
    {grants.map((grant, i) => <li key={i}>
      {grant.type === 'secrets.read' && <strong>Read the value of {grant.name} supplied for this connection. Revoking access cannot erase copies.</strong>}
      {grant.type === 'filesystem' && <p>Folder {grant.root} · {grant.mode}{grant.contractOnly && " · Host-handled only. Plugin code receives no file access from this grant."}{grant.listing && " · Authorized clients can list and read files if the owner enables sharing."}{grant.clientCreate && " Clients may also create new files with separate owner approval."}{grant.clientModify && <strong> Clients can also replace and permanently delete existing files with separate host and owner approval.</strong>}</p>}
      {grant.type === 'browser' && <div className="space-y-1"><strong>{grant.mode === 'background' ? 'Background browser' : 'Interactive browser'}</strong>
        <p>Starts at {grant.start && display(grant.start)}</p>
        <p>Redirects and page resources can reach the internet and local network, including localhost, even without network permissions.</p>
        {grant.complete && <p>Return path {grant.complete}</p>}
        {grant.oidc && <p>Share the ID and refresh tokens with this plugin as {grant.oidc.secret} for issuer {grant.oidc.issuer} and client IDs {grant.oidc.clientIds.join(', ')}. The plugin can retain copies.</p>}
        {grant.sessionQuery && <>
          <p>Use {grant.sessionQuery.cookies.join(', ')} for lookups at POST {grant.sessionQuery.path}. A lookup verifies access without establishing account identity.</p>
          <p>Check access with <code>{JSON.stringify(grant.sessionQuery.probe)}</code>. The plugin can read the {grant.sessionQuery.result} collection.</p>
        </>}
        {grant.operation && <>
          <p>Use a separate temporary browser at {grant.operation.page}. Switchboard checks the account at GET {grant.operation.identity.path}. The plugin receives the account ID and approved responses.</p>
          <p>Copy cookies {grant.operation.cookies.join(', ')}{grant.operation.localStorage?.length ? ' and local storage entries '+grant.operation.localStorage.join(', ') : ''} from this site.</p>
          <p>Read the account from {grant.operation.subject.join(' or ')}. Compare it with {grant.operation.identity.id} and display {grant.operation.identity.label.join(' or ')}.</p>
          {grant.operation.projection && <div>
            <p>Read form {grant.operation.projection.name} at {grant.operation.page} with query {JSON.stringify(grant.operation.projection.query)}. The administrator must install a separate page script with SHA-256 <code className="break-all">{grant.operation.projection.sha256}</code>.</p>
            {grant.operation.projection.assets.map(asset=><p key={asset.path}>Load local script {asset.path} with SHA-256 <code className="break-all">{asset.sha256}</code>.</p>)}
          </div>}
          {grant.operation.headers.map(h=><p key={h.name}>Send {h.fields.join(' or ')} as {h.name}{h.path?' on paths beginning with '+h.path:''}.</p>)}
        </>}
        {grant.passwordForm && <p>Store your username and password and enter them on {grant.start && display(grant.start)}. This site can read them.</p>}
        {grant.sessionCheck && <p>Switchboard sends a session check to GET {grant.start && display(new URL(grant.start).origin)}{grant.sessionCheck.path}. The plugin reads the response to identify the account. Cookie scope starts at {grant.sessionCheck.cookiePath}.{grant.sessionCheck.extraCookies?.length ? ' Additional cookies include '+grant.sessionCheck.extraCookies.join(', ')+'.' : ''}</p>}
        {grant.sessionCookie && <p>Switchboard can send the {grant.sessionCookie} cookie to approved HTTPS paths on the same origin.</p>}
      </div>}
      {grant.type === 'program' && grant.fixedCommand && <p>Run a fixed shell command with the server account’s full permissions. It can access files, credentials and networks. A host administrator must approve the exact command for each owner. Independent processes may survive revocation.</p>}
      {grant.type === 'program' && grant.bridge && <p>Allow {grant.actions?.join(', ')} access through the external program {grant.name}. {grant.bridge.pairing && 'This program runs in the background, links your device, stores local sessions and can send data over the network. '}It runs with the server account’s full permissions and can access files, credentials and networks. A host administrator must approve its files and actions for each owner. Independent processes may survive revocation.</p>}
      {grant.type === 'program' && grant.bridge?.gateway && <div>
        <p>Share profile keys with this background program. Use only endpoints approved by your administrator. The program can contact local and internet services.</p>
        <p className="break-all">POST {grant.bridge.gateway[grant.actions?.[0]==='write'?'write':'read'].join(', ')}</p>
      </div>}
      {grant.type === 'program' && !grant.bridge && !grant.fixedCommand && <div className="space-y-1">Run {grant.name} {grant.background ? 'in the background until stopped or revoked' : 'in the foreground'} from {grant.repository} with the server account’s full permissions. Actions include {grant.actions?.join(', ')}. This program can access files, credentials and networks outside the plugin’s permissions. Separate host approval is required. Independent child processes may keep running after revocation.
        {grant.authority && <p>Use a session from {grant.authority.provider} for {grant.authority.consumer}. Verify the account at {grant.authority.origin}{grant.authority.identity}. The external sign-in program handles session credentials. Browser sign-in can reach both public and local networks. Desktop import reads local application files and a macOS Keychain item.</p>}
        {grant.authority?.client && <p>Switchboard sends credentials to {grant.authority.origin}. Approved paths and scopes by action</p>}
        {grant.authority?.client && <pre className="whitespace-pre-wrap break-all">{JSON.stringify(grant.authority.client,null,2)}</pre>}
        {grant.workflow && <p>Transfer approved browser lookup cookies to this program. POST {grant.workflow.base}/{'{id}'}/preview starts a five-minute session. Commit requires the exact preview. Cancel closes the session.</p>}</div>}
      {grant.type === 'network.connect' && <strong>Internet access to a server chosen per connection, including all paths and methods.</strong>}
      {grant.type === 'network.local' && <strong>Local network access including localhost, all paths and methods on the chosen server.</strong>}
      {grant.type === 'storage' && <p>Own storage per connection. Persistent data is backed up. Private data stays on this device. Cache may be cleared.</p>}
      {grant.formLogin && <div className="space-y-1">
        <strong>HTTP sign-in with a password and authenticator code</strong>
        <p>Switchboard sends both factors to {grant.formLogin.issuer}. The connection owner can store the password and authenticator setup key together for automatic sign-in.</p>
        <p>Sign-in can load pages on {display(grant.formLogin.origin)}, {grant.formLogin.issuer}{grant.formLogin.relay && ' and '+grant.formLogin.relay}. The plugin reads the account page at {display(grant.formLogin.origin)}{grant.formLogin.sessionCheck.path}.</p>
        <details>
          <summary className="cursor-pointer">Review sign-in destinations, form fields and cookies</summary>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{display(JSON.stringify(grant.formLogin,null,2))}</pre>
        </details>
      </div>}
      {grant.rules?.map((rule, j) => <div key={j} className="mt-1">
        <span className="font-medium">{rule.profile && rule.origin==='https://tenant.invalid'?'Server chosen per connection':rule.local ? 'Local network' : 'Internet'}</span>
        <code className="block">{rule.methods.join(', ')} {rule.hostApi?.profiles?'https://*.'+rule.hostApi.profiles.domain:display(rule.origin+rule.path)}</code>
        {rule.handler === 'request' && <p>During a client {(rule.incoming ?? ['GET']).join(' or ')} request, {rule.shareWith ?? 'the plugin'} can call this route{rule.form ? ' with form data' : rule.xml ? ' with XML' : ''}. {rule.maxPosts && 'Up to '+rule.maxPosts+' POST requests per operation. '}{rule.path.includes('{id}') && '{id} accepts digits only. '}{rule.path.includes('{slug}') && '{slug} accepts letters, digits, underscores and hyphens. '}{rule.headers?.length ? 'Allowed headers: '+rule.headers.join(', ') : ''}</p>}
        {rule.navigation && <div className="mt-1">
          {rule.incoming?.includes('GET') && <p>A read can send one POST. Check that the destination treats this as navigation.</p>}
          <details>
            <summary className="cursor-pointer">Review XML request template</summary>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{display(JSON.stringify(rule.navigation,null,2))}</pre>
          </details>
        </div>}
            {(rule.hostApi?.contracts || rule.webApi?.contracts) && <div>
              <p>Plugin code can read the responses below during contract calls.{(rule.hostApi?.contracts ?? rule.webApi?.contracts)?.storage?' It can save data for this connection.':''}</p>
              {(rule.hostApi?.contracts ?? rule.webApi?.contracts)?.operations.map(op=><details key={op.name}>
                <summary>{op.name} · {op.access.join(', ')}</summary>
                {op.extended && <p>Up to 256 calls and 25 MiB per message. The same write can retry up to three times after HTTP 429.</p>}
                {op.routes.map((route,i)=><p key={i}>{route.methods.join(', ')} {route.origin}{route.path}
                  {route.query?.length?' · Query '+route.query.join(', '):''}
                  {route.fixed?' · '+new URLSearchParams(route.fixed).toString():''}
                  {route.headers?.length?' · Headers '+route.headers.join(', '):''}</p>)}
              </details>)}
            </div>}
        {rule.webApi && <div className="space-y-1">
          <strong>Delegated access to {rule.webApi.service}</strong>
          {rule.webApi.relay && <>
            <p>The isolated adapter can read responses, store data for each connection and request writes with {rule.webApi.relay.write} access.</p>
            <code className="block">Exchange · POST {rule.webApi.relay.exchange.origin}{rule.webApi.relay.exchange.path}</code>
            <p>Approved services include a regional server under {rule.webApi.relay.exchange.domain} and {[...new Set(rule.webApi.relay.routes.map(r=>r.origin).filter(Boolean))].join(', ')}.</p>
          </>}
          {rule.webApi.mapper && <p>The adapter in {rule.webApi.app?.owner} can read API responses to process your requests. {rule.webApi.mapper.write.length?'It can upload changes during a write request. ':''}Review the approved destinations and routes below.</p>}
          {(rule.webApi.mapper?.redirects || rule.webApi.download) && <p>Switchboard can follow file links to these domains and their subdomains without forwarding authorization headers. {(rule.webApi.mapper?.redirects ?? rule.webApi.download?.redirects)?.join(', ')}</p>}
          <p>Switchboard can use the account you select, including a shared browser account, to send authenticated requests to {rule.webApi.mapper||rule.webApi.relay?'the routes listed below':'paths under this API with any query'}. The worker does not receive tokens.</p>
          <code className="block">Identity check · GET {rule.origin}{rule.webApi.identityPath}{rule.webApi.account.identity.query ? '?'+rule.webApi.account.identity.query : ''}</code>
          <code className="block">Renew · POST {rule.webApi.account.issuer}/&lt;tenant&gt;{rule.webApi.account.tokenPath}</code>
          <p>Browser account scopes include {rule.webApi.account.scopes.join(', ')}.</p>
          {rule.webApi.fallback && <p>If needed, Switchboard can also obtain a token with {rule.webApi.fallback.scopes.join(', ')} and send it to {rule.webApi.fallback.origin}{rule.webApi.fallback.path}.</p>}
          {rule.webApi.app && !rule.webApi.mapper && <>
            <p>Use your application or the one configured for {rule.webApi.app.owner}. Sign in at {rule.webApi.account.issuer}/&lt;tenant&gt;{rule.webApi.app.authorizePath} or request a code at {rule.webApi.account.issuer}/&lt;tenant&gt;{rule.webApi.app.devicePath}.</p>
            <p>Application permissions include {rule.webApi.app.scopes.join(', ')}.</p>
          </>}
          {rule.webApi.custom ? <p>You choose additional permissions when connecting. OAuth grants access to the full API within the permissions you consent to.</p> :
            rule.webApi.access.map(level=><p key={level.value}>{level.label} · {level.scopes.join(', ')}</p>)}
          <details>
            <summary className="cursor-pointer">Review account, routes and request limits</summary>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(rule.webApi,null,2)}</pre>
          </details>
        </div>}
        {rule.webAccount && <div className="space-y-1">
          <strong>Browser account and renewable credentials</strong>
          <p>Switchboard captures a refresh token from a successful sign-in. Only the first client is used for new sign-ins. Other listed clients can renew existing accounts.</p>
          {rule.webAccount.clients.map(c=><code className="block" key={c.id}>{c.id} from {c.origins.join(', ')}</code>)}
          {rule.webAccount.capturePaths.map(path=><code className="block" key={path}>Observe POST {rule.webAccount!.issuer}/&lt;tenant&gt;{path}</code>)}
          <code className="block">Renew with POST {rule.webAccount.issuer}/&lt;tenant&gt;{rule.webAccount.tokenPath}</code>
          <p>Requested scopes include {rule.webAccount.scopes.join(', ')}.</p>
          {rule.webAccount.audiences?.map(a=><p key={a.backend}>Linked services can also obtain tokens for {a.origin} with {a.scopes.join(', ')}.</p>)}
          <p>Switchboard checks {rule.webAccount.tenantClaim} and {rule.webAccount.subjectClaim} against the identity endpoint{rule.webAccount.identity.query ? ' with ?'+rule.webAccount.identity.query : ''}. The plugin cannot read tokens. Compatible connections and explicitly trusted peers can use these credentials.</p>
        </div>}
        {rule.pairing && <div className="space-y-1">
          <strong>Device pairing and server discovery</strong>
          <p>Switchboard sends the account token in {rule.pairing.tokenHeader} to this origin. Clients can request all paths with any query.</p>
          <p>Pair with POST {rule.origin}{routeText(rule.pairing.device.start)} or {rule.origin}{routeText(rule.pairing.browser.start)}. Check the pairing code with GET {rule.origin}{rule.pairing.poll}/&lt;id&gt;.</p>
          <p>Open {rule.pairing.browser.authorize} or {rule.pairing.device.verification} in the browser. Switchboard adds the temporary code and callback URL.</p>
          <p>The plugin sees {rule.pairing.publicFields.join(', ')} from GET {rule.origin}{rule.pairing.account} and ranks server metadata from GET {rule.origin}{routeText(rule.pairing.registry)}.</p>
          <p>Switchboard can check servers with GET {rule.pairing.probe}. Each connection may use one server in the approved list or an optional network, with the methods above. A manually selected server may receive the account token. Local HTTP is unencrypted.</p>
          {!!rule.pairing.suffixes.length && <p>With internet access, owners may also send the account token to public HTTPS subdomains of {rule.pairing.suffixes.join(', ')}.</p>}
          <p>Read the API reference without credentials at {rule.pairing.reference}</p>
        </div>}
        {rule.profile && <div className="space-y-1">
          <strong>{rule.profile.name} · {rule.profile.label} ({rule.profile.auth})</strong>
          <p>Switchboard sends credentials to this path and all paths below it with any query. The plugin reads the account check responses.</p>
          {rule.profile.auth!=='oauth' && <p>Owners may link a named static credential to this server.</p>}
          {rule.profile.subdomain && <p>Each connection selects one subdomain of {new URL(rule.origin).hostname}.</p>}
          {rule.origin==='https://tenant.invalid' && <p>Choose exact HTTPS servers above or grant wider access below. Each connection uses one server and may include a context path. Local HTTP sends credentials in plain text.</p>}
          {rule.profile.chooseSite && <p>The authorized site determines the final path segment.</p>}
          {rule.profile.checks.map((check,i)=><code className="block" key={i}>GET {rule.origin}{check.path}{check.query?'?'+new URLSearchParams(check.query):''}</code>)}
          {rule.profile.login && <>
            <p>Browser sign-in <code>{rule.profile.login.authorizeUrl}</code></p>
            <p>Token exchange and renewal <code>{rule.profile.login.tokenUrl}</code>{rule.profile.login.publicClient?' (public client)':' (includes application secret)'}</p>
            {rule.profile.login.revokeUrl && <p>Revoke tokens at {rule.profile.login.revokeUrl}</p>}
            <p>Scopes · {rule.profile.login.scopes.join(', ') || 'Set by the server'}</p>
            {rule.profile.login.pkce===false && <p>Authorization codes do not use PKCE.</p>}
          </>}
          {rule.profile.preview && <p>Allow output previews of {rule.profile.preview.field} from GET {rule.profile.preview.path}.</p>}
          {rule.profile.socket && <p>Authenticate WebSocket access at {rule.profile.socket.path}. Plugin code can send and read messages after authentication. {rule.profile.socket.proxy && 'Includes raw proxy access.'}</p>}
          {rule.profile.reference && <p>Read the public API reference without credentials at {rule.profile.reference.url}</p>}
        </div>}
        {rule.adapterRoute && <p>Authenticated client requests {rule.adapterRoute==='prefix'?'to this path and all paths below it, with any query.':'to this path only, without query parameters.'}</p>}
        {rule.adapterRoute && rule.path.includes('{slugs}') && <p>Each list can contain up to 32 comma-separated identifiers.</p>}
        {rule.adapter && <div className="space-y-1">
          {rule.adapter.tenant && <strong>Each connection selects one subdomain of {new URL(rule.origin).hostname} for all API and sign-in requests.</strong>}
          <p>The isolated plugin can read these sign-in fields and stored credentials.</p>
          {rule.adapter.methods.map(m=><p key={m.id}>{m.name} · {m.fields.map(f=>f.key).join(', ')}</p>)}
          <p>Credentials · {rule.adapter.credentials.join(', ')}</p>
          <p>Request headers · {rule.adapter.headers.join(', ')}</p>
          <p>During sign-in and renewal, the plugin can call these addresses and read their responses.</p>
          {rule.adapter.requests.map(r=><p key={r.url}><code>{r.methods.join(', ')} {r.url}</code>
            {r.query?.length?' · Query '+r.query.join(', '):''}{r.headers?.length?' · Headers '+r.headers.join(', '):''}
            {r.cookies?' · Read cookies':''}{r.location?' · Read redirects':''}</p>)}
          {rule.adapter.oauth && <p>Open <code>{rule.adapter.oauth.authorizeUrl}</code> in your browser. Switchboard can add the client secret to requests to <code>{rule.adapter.oauth.tokenUrl}</code>.</p>}
        </div>}
        {rule.queryBody && <p>Only these lookup fields are allowed. <code>{JSON.stringify(rule.queryBody)}</code> Text limits are in characters. Numeric fields accept 1 to 32 digits between any specified prefix and suffix.</p>}
        {rule.viaBrowser && <p>Use the temporary browser session{rule.viaBrowser.projectForm?' to prepare and submit form changes':''}{rule.viaBrowser.incomingPath?' only for '+rule.viaBrowser.incomingPath:''}.{rule.viaBrowser.singleItem?' Require one JSON item with '+rule.viaBrowser.singleItem.key+' set to '+rule.viaBrowser.singleItem.value+'.':''}</p>}
        {rule.hostApi && <div className="mt-2 space-y-3">
          {rule.hostApi.profiles ? <div className="space-y-1">
            <strong>Administrator-approved API profiles</strong>
            <p>Each connection uses one approved HTTPS host, one path and its descendants, with any query. The administrator sets the allowed methods and scopes. No profiles means no access.</p>
            <p>Switchboard sends credentials directly. It can fetch an approved public API reference without credentials. The plugin cannot read requests or responses.</p>
            {rule.hostApi.profiles.serviceAccounts && <p>For a service account, Switchboard signs assertions with your private key on this instance and sends them to the token endpoint.</p>}
          </div> : <div className="space-y-1">Switchboard sends credentials to this path and all paths below it, with any query. {rule.hostApi.contracts?'Credentials stay on the host. Contract calls can return data to the plugin.':'The plugin cannot read credentials or responses.'}</div>}
          <div className="space-y-1">
            {rule.hostApi.identityPath && <p><strong>Account check</strong> <code className="block">{rule.hostApi.identityOrigin ?? rule.origin}{rule.hostApi.identityPath}</code></p>}
            {rule.hostApi.serviceAccount && <>
              <p><strong>Delegated service account</strong> Switchboard signs requests for the selected user with your private key. The key stays on this instance.</p>
              <p>Signed assertions go to <code className="block">{rule.hostApi.serviceAccount.tokenUrl}</code></p>
              {rule.hostApi.serviceAccount.access.map(a=><p key={a.scope}>{a.readOnly?'Read only':'Read and write'} · <code>{a.scope}</code></p>)}
            </>}
            {rule.hostApi.preview && <p>Activity previews may include up to {rule.hostApi.preview.limit} bytes of <code>{rule.hostApi.preview.field}</code> from GET <code>{rule.origin}{rule.hostApi.preview.path}</code>.</p>}
            {rule.hostApi.personalToken && <p>Accept personal API tokens for this service.</p>}
            {rule.hostApi.uploadOrigin && <p><strong>Authenticated POST uploads</strong> <code className="block">{rule.hostApi.uploadOrigin}{rule.path}</code></p>}
            {rule.hostApi.reference && <p><strong>API reference without credentials</strong> <code className="block">{rule.hostApi.reference.url}</code></p>}
          </div>
          {rule.hostApi.signIn && <>
            <div className="space-y-1">
              <p><strong>Browser sign-in</strong> <code className="block">{rule.hostApi.signIn.authorizeUrl}</code></p>
              <p>Browser navigation is outside the network filter.</p>
              <p><strong>Token exchange and renewal</strong> <code className="block">{rule.hostApi.signIn.tokenUrl}</code></p>
              <p>Switchboard sends any configured client secret to this endpoint.</p>
              {rule.hostApi.signIn.deviceUrl && <p><strong>Device codes</strong> <code className="block">{rule.hostApi.signIn.deviceUrl}</code></p>}
              {rule.hostApi.signIn.clientCredentials && <p>Allow application-only access.</p>}
              {rule.hostApi.signIn.pkce===false && <div className="space-y-1">Authorization codes do not use PKCE.</div>}
              {rule.hostApi.signIn.offlineConsent && <p>Request offline access and account selection.</p>}
            </div>
            {rule.hostApi.signIn.access ? <div>
              {!!rule.hostApi.signIn.scopes.length && <p><strong>Required scopes</strong> {rule.hostApi.signIn.scopes.join(', ')}</p>}
              <p>The connection owner selects one access option.</p>
              <ul className="ml-4 list-disc">{rule.hostApi.signIn.access.map(choice=><li key={choice.scope}>
                <code>{[choice.scope,...(choice.additional??[])].join(', ')}</code>{choice.readOnly && ' (GET and HEAD only)'}
                {choice.writes && <details><summary>Allowed writes ({choice.writes.length})</summary>
                  {choice.writes.map((w,i)=><code className="block" key={i}>{w.method} {w.path}</code>)}</details>}
              </li>)}</ul>
            </div> : <div>
              <p><strong>{rule.hostApi.profiles?'Required OAuth scopes':'Available scopes'}</strong> {rule.hostApi.signIn.scopes.join(', ') || 'None'}</p>
              {rule.hostApi.signIn.defaults && <p><strong>Default scopes</strong> {rule.hostApi.signIn.defaults.join(', ') || 'None'}</p>}
            </div>}
          </>}
        </div>}
        {rule.oauth && <div className="space-y-1">
          <p>OAuth sign-in for client <code>{rule.oauth.clientId}</code> with scopes {rule.oauth.scopes.join(', ')}.</p>
          {rule.oauth.confidential && <p>Switchboard sends the administrator’s client secret only to the token endpoint below.</p>}
          <p>Open <code>{rule.oauth.authorizeUrl}</code> in your browser.</p>
          <p>Exchange and refresh tokens with POST <code>{rule.oauth.tokenUrl}</code>. Send the access token to the route above and verify the account with GET <code>{rule.origin}{rule.oauth.identityPath}</code>. Only approve trusted endpoints.</p>
        </div>}
        {rule.shareWith && <p>Allow {rule.shareWith} to use the session for the route above if the owner agrees. The receiving plugin can read the response.</p>}
        {rule.peerSession && <p>Allow the selected route over a directly shared authentication connection. The peer can read responses and perform approved actions. The session cookie stays on the sign-in device.</p>}
        {rule.sessionFrom && <p>Use a session from {rule.sessionFrom} for the route above. The owner chooses the connection. The endpoint may echo credentials.</p>}
        {rule.duplex && <div className="space-y-1">Clients with access to this connection can send and receive arbitrary WebSocket messages at this address, including commands that change data.</div>}
        {rule.handler === 'collect' && <p>Check for updates in the background while a subscription is active or during a manual refresh.</p>}
        {rule.handler === 'watch' && <div className="space-y-1">Receive live messages in the background with owner approval. The plugin processes each message. Reception can continue for 15 minutes after activity ends.</div>}
        {rule.handler && rule.handler !== 'request' && rule.handler !== 'watch' && rule.handler !== 'collect' && <p>Only when running <code>{rule.handler}</code>. The plugin supplies the request data.</p>}
        {rule.bearer && <strong>Send the connection’s {rule.bearer} bearer token to this endpoint.</strong>}
        {!!rule.query.length && <span>Query fields: {rule.query.join(', ')}</span>}
      </div>)}
      {!supported(grant) && <span className="font-medium text-amber-700 dark:text-amber-400">{grant.type} is unavailable in this runtime</span>}
    </li>)}
  </ul>;
}

function routeText(route:{path:string;query?:Record<string,string>}) {
  const query=new URLSearchParams(route.query).toString();
  return route.path+(query?'?'+query:'');
}

function servers(text:string) {
  return text.trim().split(/[\s,]+/).filter(Boolean);
}
function validServers(text:string,page=false,optional=false) {
  const values=servers(text);
  const origins=new Set<string>();
  return (optional || values.length>0) && values.length<=16 && new Set(values).size===values.length && values.every(value=>{
    try {
      const url=new URL(value);
      if (origins.has(url.origin)) return false;
      origins.add(url.origin);
      const matches=page ? value===url.origin+url.pathname && /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(url.pathname) && url.pathname!=='/__page__' : url.origin===value;
      return value.length<=512 && url.protocol==='https:' && matches && !value.includes('*') && !url.hostname.endsWith('.invalid');
    } catch { return false; }
  });
}
type Change = PluginPlan['changes'][number];
type Permissions = NonNullable<Change['permissions']>;

function optionalServers(permissions: Permissions) {
  return permissions.required.some(g => g.type === 'network.http' && g.rules?.some(r => r.profile || r.pairing));
}

function serverError(permissions: Permissions, value: string) {
  if (!permissions.tenant || permissions.connectionSite || validServers(value, permissions.tenantPage, optionalServers(permissions))) return;
  if (!servers(value).length) return permissions.tenantPage ? 'Enter an approved HTTPS page.' : 'Enter an approved HTTPS server.';
  return permissions.tenantPage ? 'Use one HTTPS page per server, with a path of letters, digits, underscores and hyphens.'
    : 'Use unique HTTPS origins without a path, trailing slash or query.';
}

export function reviewIssue(change: Change, approved: boolean, value: string) {
  const permissions = change.permissions;
  if (permissions) {
    const unsupported = permissions.required.find(g => !supported(g));
    if (unsupported) return { target: 'plugin', message: `Required permission ${unsupported.type} is unavailable in this runtime.` };
    const error = serverError(permissions, value);
    if (error) return { target: 'server', message: error };
  }
  if (change.approvalRequired && !approved) return { target: 'approval', message: 'Approval required.' };
}

function ServerList({value,onChange,disabled,permissions,id}:{permissions:Permissions;id?:string;value:string;onChange:(text:string)=>void;disabled:boolean}) {
  const site = permissions.connectionSite;
  if (site) return <p className="break-words">The sign-in connection chooses one HTTPS site under <strong>*.{site.domain}</strong>. Linked connections use that same site automatically.</p>;
  const page = permissions.tenantPage;
  const optional = optionalServers(permissions);
  const error = serverError(permissions, value);
  return <label className="block space-y-1">
    <strong>Approved HTTPS servers {optional ? '(optional)' : '(required)'}</strong>
    <span className="block">{optional?'Leave blank if no servers need to be approved here.':page?'Enter one exact page per server. Its path replaces /__page__ in the routes and XML templates below.':'Each address replaces https://tenant.invalid in the permissions below.'} Users choose one server per connection. Enter up to 16 addresses separated by commas.</span>
    <Input id={id} aria-invalid={!!error} required={!optional} value={value} onChange={event=>onChange(event.target.value)} disabled={disabled}
      placeholder={page?'https://one.example.org/items':'https://one.example.org, https://two.example.org'} autoComplete="off" spellCheck={false}/>
    {error && <span className="block text-red-600 dark:text-red-400">{error}</span>}
  </label>;
}

export function bulkApproval(changes: PluginPlan['changes'], choices: Map<string, string[]>) {
  const next = new Map(choices);
  let total = 0, selected = 0, unrestricted = 0, optional = 0;
  for (const change of changes) {
    const { id, permissions, approvalRequired } = change;
    if (!permissions && (!approvalRequired || 'contract' in change)) continue;
    if (permissions && !permissions.required.every(supported)) continue;
    if (approvalRequired) {
      total++;
      if (choices.has(id)) selected++;
      if (!permissions) unrestricted++;
    }
    const features = choices.get(id) ?? change.features ?? [];
    const available = permissions?.optional.filter(o => o.grants.every(supported)) ?? [];
    const missing = available.filter(o => !features.includes(o.feature));
    optional += available.length;
    total += available.length;
    selected += available.length - missing.length;
    if (approvalRequired || missing.length) next.set(id, [...features, ...missing.map(o => o.feature)]);
  }
  return { next, total, selected, unrestricted, optional };
}

export function permissionRisk(change: Change, features: string[]) {
  const permissions = change.permissions;
  if (!permissions) return 'contract' in change ? 'Low' : 'High';
  const grants = [...permissions.required, ...permissions.optional.filter(o => features.includes(o.feature)).flatMap(o => o.grants)];
  if (grants.some(g => g.type === 'program' || !supported(g))) return 'High';
  if (permissions.tenant || grants.some(g => g.type !== 'storage' && (g.type !== 'network.http' ||
    g.rules?.some(r => r.local || r.origin.includes('*') || r.profile || r.pairing || r.adapter?.tenant ||
      r.webAccount || r.webApi || r.hostApi?.profiles || r.viaBrowser)))) return 'Medium';
  return 'Low';
}

const riskStyle = {
  Low:'text-emerald-700 dark:text-emerald-400',
  Medium:'text-amber-700 dark:text-amber-400',
  High:'text-red-700 dark:text-red-400',
};
export function PluginChangeDialog({ request, onClose, onApplied }: { request: PluginChangeRequest | null; onClose: () => void; onApplied: (plugins: PluginInfo[]) => void }) {
  const [repo, setRepo] = useState('');
  const [ref, setRef] = useState('');
  const [subpath, setSubpath] = useState('');
  const [channel, setChannel] = useState<'latest' | 'release' | 'branch'>('latest');
  const [releases, setReleases] = useState<{ tag: string; name: string; prerelease: boolean }[]>([]);
  const [releaseError, setReleaseError] = useState<string | Error>('');
  const [loadingReleases, setLoadingReleases] = useState(false);
  const [connection, setConnection] = useState('automatic');
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionError, setConnectionError] = useState<string | Error>('');
  const [error, setError] = useState<string | Error>('');
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<PluginPlan | null>(null);
  const [reviewedPlan, setReviewedPlan] = useState<string>();
  const [applied, setApplied] = useState<AppliedChanges>();
  const [choices, setChoices] = useState(new Map<string, string[]>());
  const [addresses,setAddresses]=useState(new Map<string,string>());
  const [expanded,setExpanded]=useState(new Set<string>());
  useEffect(() => { setChoices(bulkApproval(plan?.changes ?? [], new Map()).next); setAddresses(new Map()); setExpanded(new Set()); }, [plan]);
  const addressText=(c:PluginPlan['changes'][number])=>addresses.get(c.id) ?? c.tenants?.join(', ') ?? '';
  const bulk = bulkApproval(plan?.changes ?? [], choices);
  const issues = plan?.changes.flatMap(change => {
    const issue = reviewIssue(change, choices.has(change.id), addressText(change));
    return issue ? [{ ...issue, change }] : [];
  }) ?? [];
  const first = issues[0];
  function showIssue() {
    const { change, target } = first;
    const element = document.getElementById(`review-${target}-${change.id}`) ?? document.getElementById(`review-plugin-${change.id}`);
    setExpanded(new Set(expanded).add(change.id));
    requestAnimationFrame(() => {
      element?.focus({ preventScroll: true });
      element?.scrollIntoView({ block: 'center' });
    });
  }
  useEffect(() => {
    setReviewedPlan(undefined);
    if (!request) { setPlan(null); return; }
    const initial = request.kind === 'install' ? request.initial : undefined;
    const source = request.kind === 'update' && request.plugins.length === 1 ? request.plugins[0].source : undefined;
    setRepo(initial?.repo ?? source?.repo ?? ''); setSubpath(initial?.path ?? source?.path ?? ''); setRef(initial?.ref ?? source?.ref ?? '');
    setChannel(source?.channel ?? (source?.ref || initial?.ref ? 'branch' : 'latest')); setReleases([]); setReleaseError(''); setConnection(request.kind === 'update' ? 'remembered' : 'automatic');
    setPlan(request.kind === 'update' ? request.initialPlan ?? null : null); setError(request.kind === 'update' ? request.initialError ?? '' : ''); setConnectionError(''); setConnections([]);
    const controller = new AbortController();
    api<Connection[]>('/connections', { signal: controller.signal }).then((list) => {
      setConnections(list.filter((c) => c.kind === 'http' && (c.peer ? /^(?:peer\/[A-Za-z0-9_-]+\/)+github$/.test(c.serviceId) : c.serviceId === 'github') && c.status !== 'unavailable'));
    }, (e) => { if (!controller.signal.aborted) setConnectionError(e); });
    return () => controller.abort();
  }, [request]);
  const batch = request?.kind === 'install' && !!request.listings;
  const choosingChannel = (request?.kind === 'install' && !batch) || (request?.kind === 'update' && request.mode === 'edit');
  useEffect(() => {
    setReleases([]); setReleaseError('');
    if (!request || !choosingChannel || channel === 'branch' || !repo.trim()) { setLoadingReleases(false); return; }
    const controller = new AbortController();
    setLoadingReleases(true);
    const timer = setTimeout(() => {
      void api<typeof releases>('/admin/plugins/releases', { signal: controller.signal, body: {
        repo, path: subpath, githubConnectionId: connection === 'remembered' ? undefined : connection === 'automatic' ? null : connection,
        pluginId: request.kind === 'update' ? request.plugins[0]?.id : undefined,
      } }).then((list) => { if (!controller.signal.aborted) setReleases(list); }, (e) => {
        if (!controller.signal.aborted) setReleaseError(e);
      }).finally(() => { if (!controller.signal.aborted) setLoadingReleases(false); });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [request, choosingChannel, channel, repo, subpath, connection]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!request || first || busy || applied || (plan?.migration && (plan.migration.blocked || reviewedPlan !== plan.planId))) return;
    setBusy(true); setError('');
    try {
      if (plan) {
        const result = await api<AppliedChanges>('/admin/plugins/apply', { body: { planId: plan.planId, migrationReviewed: plan.migration ? true : undefined, approvals: plan.changes.flatMap(c =>
          choices.has(c.id) ? [{id:c.id, features:choices.get(c.id), tenants:c.permissions?.tenant && !c.permissions.connectionSite?servers(addressText(c)):undefined, unrestricted:c.permissions ? undefined : true}] : []) } });
        if (result.backupId || plan.migration) setApplied(result);
        else onApplied(result.plugins);
      } else {
        const githubConnectionId = connection === 'remembered' ? undefined : connection === 'automatic' ? null : connection;
        if (request.kind === 'install') {
          if (request.listings) setPlan(await api<PluginPlan>('/admin/plugins/install/plan', { body: { installs: request.listings.map(p => ({ repo: p.repo, path: p.path, ref: p.ref, expectedId: p.id })), githubConnectionId } }));
          else setPlan(await api<PluginPlan>('/admin/plugins/install/plan', { body: { repo, channel, ...(channel !== 'latest' && ref.trim() ? { ref: ref.trim() } : {}), path: subpath, githubConnectionId, expectedId: request.initial?.id } }));
        } else {
          const policy = request.mode === 'latest' ? { channel: 'latest' }
            : request.mode === 'edit' ? { channel, ...(channel !== 'latest' ? { ref: ref.trim() || null } : {}) }
            : {};
          const updates = request.plugins.map(p => ({ id: p.id, ...policy, githubConnectionId }));
          setPlan(await api<PluginPlan>('/admin/plugins/update/plan', { body: { updates } }));
        }
      }
    } catch (e: any) {
      setError(e);
      if (e.status === 409) setPlan(null);
    } finally { setBusy(false); }
  };
  if (applied) {
    const finish = () => { setApplied(undefined); onApplied(applied.plugins); };
    return <MigrationResult result={applied} migration={plan?.migration} onClose={finish} />;
  }
  if (plan?.migration && (plan.migration.blocked || reviewedPlan !== plan.planId)) {
    return <MigrationImpact plan={plan} migration={plan.migration} open={!!request} onClose={onClose}
      onBack={() => { setPlan(null); setError(''); }} onNext={() => setReviewedPlan(plan.planId)} />;
  }
  const updating = request?.kind === 'update';
  const title = plan ? 'Review plugin changes' : updating ? request.plugins.length > 1 ? `Update ${request.plugins.length} plugins` : `Update ${request.plugins[0]?.name ?? 'plugin'}` : batch ? `Install ${request?.kind === 'install' ? request.listings?.length : 0} plugins` : 'Install from GitHub';
  return <Dialog size={plan ? "lg" : "md"} reportOrigin={request?.kind === 'update' ? request.plugins.length === 1 ? `plugin:${request.plugins[0].id}` : 'unknown' : undefined} open={!!request} onClose={() => { if (!busy) onClose(); }} title={title}>
    <form onSubmit={submit} className="space-y-4">
      {plan ? <>
        {plan.migration ? <p role="status" className="text-sm">
          {busy ? 'Applying the update and checking migrations…' : 'Switchboard will create a backup before applying these changes.'}
        </p> : plan.changes.some(c => c.upgradeNotice) && <p className="text-sm">
          Back up the instance and its encryption key before updating. Keep existing connections until you’ve checked
          whether they need migration. <a className="underline" href="/docs/guides/plugin-upgrades" target="_blank" rel="noopener noreferrer">Plugin upgrade guide (opens in a new tab)</a>
        </p>}
        <div className="flex items-center justify-between gap-2 text-sm">
          <span>{bulk.selected} of {bulk.total} approvals selected</span>
          {bulk.selected < bulk.total && <Button disabled={busy} onClick={() => setChoices(bulk.next)}>Select all</Button>}
        </div>
        <div className="overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-800">
          <table className="w-full table-fixed text-left text-[13px] [overflow-wrap:anywhere]">
            <thead className="bg-zinc-50 text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
              <tr><th className="py-2 pl-7">Plugin</th><th className="w-[33%]">Version</th><th className="w-20">Risk</th></tr>
            </thead>
          {plan.changes.map(c => {
            const selected = choices.get(c.id) ?? c.features ?? [];
            const risk = permissionRisk(c,selected);
            const open = expanded.has(c.id);
            return <tbody key={c.id} className="border-t border-zinc-200 dark:border-zinc-800">
              <tr className="relative hover:bg-zinc-50 dark:hover:bg-zinc-800">
                <th scope="row" className="p-2">
                <button type="button" id={`review-plugin-${c.id}`} aria-expanded={open} aria-controls={`permissions-${c.id}`}
                  className="flex w-full items-center gap-1 text-left font-medium after:absolute after:inset-0"
                  onClick={() => {
                    const next = new Set(expanded);
                    if (open) next.delete(c.id); else next.add(c.id);
                    setExpanded(next);
                  }}>
                  <ChevronRight className={'size-4 shrink-0 '+(open?'rotate-90':'')}/>
                  <span className="[overflow-wrap:anywhere]">{c.name}
                    {c.dependency && <small className="block text-zinc-500">Dependency</small>}
                    {c.accessChanges?.sourceChanged && <small className="block text-red-600">Source changed</small>}
                    {c.upgradeNotice && <small className="block">Migration notice</small>}
                    {c.connectionPolicyAdvisory && <small className="block">Policy change</small>}
                  </span>
                </button></th>
                <td className="py-3 pr-1 text-xs tabular-nums">{c.fromVersion ? c.fromVersion+' → ' : 'New · '}{c.version}</td>
                <td><span className={'flex w-16 items-center gap-1 font-medium '+riskStyle[risk]}><span className="size-2 shrink-0 rounded-full bg-current"/>{risk}</span></td>
              </tr>
              <tr id={`permissions-${c.id}`} hidden={!open}><td colSpan={3} className="px-3 pb-4">
          <p className="mt-1 break-all text-xs text-zinc-500">{c.source.repo}{c.source.path && `/${c.source.path}`} · {pluginSourceLabel(c.source)} @{c.source.commit.slice(0, 7)}</p>
          {!!c.dependencies?.length && <p className="mt-2 text-sm">Depends on {c.dependencies.join(', ')}.</p>}
          {c.accessChanges?.sourceChanged && <Alert tone="amber" className="mt-2">The repository or folder changed. Review access for the new source.</Alert>}
          {!!c.accessChanges?.added.length && <div className="mt-3 text-sm">
            <strong>New or expanded requests</strong>
            <GrantList site={c.permissions?.connectionSite} grants={c.accessChanges.added}/>
          </div>}
          {!!c.accessChanges?.removed.length && <details className="mt-2 text-sm">
            <summary className="cursor-pointer">Previous access being removed or narrowed</summary>
            <GrantList grants={c.accessChanges.removed}/>
          </details>}
          {c.permissions && <div className="mt-3 space-y-3 border-t border-zinc-200 pt-3 text-[13px] dark:border-zinc-800">
            {c.permissions.tenant && <ServerList id={`review-server-${c.id}`} permissions={c.permissions} value={addressText(c)} disabled={busy || !c.approvalRequired}
              onChange={text=>setAddresses(new Map(addresses).set(c.id,text))}/>}
            <div><strong>Isolated plugin</strong>
              {c.permissions.required.length ? <GrantList site={c.permissions.connectionSite} grants={c.permissions.required}/> : <p>No required permissions</p>}
            </div>
            {c.approvalRequired && <label className="flex items-center gap-2 font-medium">
              <Checkbox id={`review-approval-${c.id}`} checked={choices.has(c.id)} disabled={busy || !c.permissions.required.every(supported)}
                onChange={v => {const next = new Map(choices); if (v) next.set(c.id, c.features ?? []); else next.delete(c.id); setChoices(next); }}/>
              Approve this plugin and its required permissions
            </label>}
            {c.permissions.optional.map(option => {
              const selected = choices.get(c.id) ?? c.features ?? [];
              return <label key={option.feature} className="flex items-start gap-2">
                <Checkbox className="mt-0.5" checked={selected.includes(option.feature)}
                  disabled={busy || !option.grants.every(supported) || (c.approvalRequired && !choices.has(c.id))}
                  onChange={v => setChoices(new Map(choices).set(c.id, v ? [...selected, option.feature] : selected.filter(f => f !== option.feature)))}/>
                <div className="min-w-0"><span className="break-words">{option.reason} (optional)</span><GrantList site={c.permissions?.connectionSite} grants={option.grants}/></div>
              </label>;
            })}
          </div>}
          {!c.permissions && !('contract' in c) && <Alert tone="amber" className="mt-3"><UnrestrictedNotice/>
            {c.approvalRequired && <label className="mt-2 flex items-center gap-2 font-semibold"><Checkbox id={`review-approval-${c.id}`} disabled={busy} checked={choices.has(c.id)} onChange={v => {
              const next = new Map(choices);
              if (v) next.set(c.id, []); else next.delete(c.id);
              setChoices(next);
            }}/>Allow unrestricted access for {c.name}</label>}</Alert>}
          {c.upgradeNotice && <p className="mt-3 text-sm font-medium">{c.upgradeNotice}</p>}
          {c.connectionPolicyAdvisory && <Alert tone="amber" className="mt-3">{c.connectionPolicyAdvisory}</Alert>}
              </td></tr>
            </tbody>;
          })}
          </table>
        </div>
        <div className="space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
          <p><strong className={riskStyle.Low}>Low</strong> · Fixed internet destinations or private plugin storage</p>
          <p><strong className={riskStyle.Medium}>Medium</strong> · Variable destinations, local network, browser, secrets or scoped folders</p>
          <p><strong className={riskStyle.High}>High</strong> · External programs, unrestricted access or unknown permissions</p>
        </div>
        {plan.affectedDependents.length > 0 && <p className="text-[13px] text-zinc-500">Also reloads: {plan.affectedDependents.join(', ')}.</p>}
        {plan.changes.some(c => c.dependency && c.action === 'update') && <Alert tone="amber">This upgrades a shared dependency. Switchboard checked the version requirements of the enabled plugins that use it.</Alert>}
      </> : <>
        {batch && request?.kind === 'install' && <div className="space-y-2">{request.listings?.map(p => <div key={p.id}><p className="text-[13px] font-semibold">{p.name}</p><p className="break-all text-xs text-zinc-500">{p.repo}{p.path && `/${p.path}`} · {p.ref || 'Latest release'}</p></div>)}</div>}
        {!updating && !batch && <>
          <FormField label="Repository" htmlFor="plugin-repo" description="owner/repo or a GitHub folder URL. Without a folder, every plugin in the repository is selected.">
            <Input id="plugin-repo" value={repo} onChange={(e) => setRepo(e.target.value)} required autoFocus disabled={busy} spellCheck={false} />
          </FormField>
          <FormField label="Folder" htmlFor="plugin-path" optional><Input id="plugin-path" value={subpath} onChange={(e) => setSubpath(e.target.value)} placeholder="/" disabled={busy} spellCheck={false} /></FormField>
        </>}
        {request?.kind === 'update' && <>
          <p className="break-all text-[13px] text-zinc-500">{request.plugins.map((p) => p.name).join(', ')}</p>
          {request.mode === 'latest' && <p className="text-[13px]">Switch to the latest stable release of each plugin. Future updates will follow stable releases, replacing any pins or branch settings.</p>}
          {!request.mode && <p className="text-xs text-zinc-500">Each plugin keeps its release or development branch setting. Pinned releases stay pinned.</p>}
        </>}
        {choosingChannel && <>
          <FormField label="Updates" htmlFor="plugin-channel">
            <Select id="plugin-channel" value={channel} onChange={(e) => { setChannel(e.target.value as typeof channel); setRef(''); }} disabled={busy}>
              <option value="latest">Latest release (recommended)</option>
              <option value="release">Pin a release</option>
              <option value="branch">Development branch</option>
            </Select>
          </FormField>
          {channel === 'latest' && <p className="text-xs text-zinc-500">Installs the latest stable release. Future updates follow new stable releases.</p>}
          {channel === 'release' && <FormField label="Release" htmlFor="plugin-release" description="Pinned releases are excluded from update checks.">
            <Select id="plugin-release" value={ref} onChange={(e) => setRef(e.target.value)} required disabled={busy || loadingReleases}>
              <option value="">Choose a release…</option>
              {releases.map((release) => <option key={release.tag} value={release.tag}>{release.tag}{release.prerelease ? ' (prerelease)' : ''}{release.name !== release.tag ? ` — ${release.name}` : ''}</option>)}
            </Select>
          </FormField>}
          {channel === 'branch' && <FormField label="Branch" htmlFor="plugin-ref" description="Leave empty to follow the repository’s default branch.">
            <Input id="plugin-ref" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Default branch" disabled={busy} spellCheck={false} />
          </FormField>}
          {loadingReleases && <p className="flex items-center gap-2 text-xs text-zinc-500"><Spinner /> Loading releases…</p>}
          {releaseError && <Alert site="PluginChanges" failure={releaseError} />}
          {channel !== 'branch' && repo.trim() && !loadingReleases && !releaseError && !releases.some((r) => channel === 'release' || !r.prerelease) && <Alert>No {channel === 'latest' ? 'stable ' : ''}releases available. For repositories with separate plugin releases, choose a plugin folder. You can also select a development branch.</Alert>}
        </>}
        <FormField label="GitHub access" htmlFor="plugin-connection" description="Automatic access tries public access, the configured token, and your accessible GitHub connections, including shared peer connections.">
          <Select id="plugin-connection" value={connection} onChange={(e) => setConnection(e.target.value)} disabled={busy}>
            {updating && <option value="remembered">Remembered choices, then automatic</option>}
            <option value="automatic">Automatic</option>
            {connections.map((c) => <option key={c.id} value={c.id}>{c.name}{c.peer ? ` (${c.peer.name})` : c.account?.label ? ` (${c.account.label})` : ''}</option>)}
          </Select>
        </FormField>
        {connectionError && <Alert reportOrigin="core" site="PluginChanges" failure={connectionError}>Could not load the GitHub connection picker: {connectionError instanceof Error ? connectionError.message : connectionError}</Alert>}
      </>}
      {!plan && <Alert tone="amber">Legacy plugins run with full access to Switchboard and its stored credentials. Only install plugins you trust.</Alert>}
      {error && <Alert site="PluginChanges" failure={error} />}
      {first && <div role="status" className="text-sm">
        <button type="button" className="text-left text-indigo-700 underline underline-offset-2 dark:text-indigo-300" onClick={showIssue}>
          {first.change.name} · {first.message}
        </button>
        {issues.length > 1 && <span> (+{issues.length - 1} more)</span>}
      </div>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        {plan && <Button disabled={busy} onClick={() => { if (plan.migration) setReviewedPlan(undefined); else setPlan(null); setError(''); }}>Back</Button>}
        <Button type="submit" variant="primary" loading={busy} disabled={!!first}>{plan ? updating ? 'Approve & update' : 'Approve & install' : 'Review changes'}</Button>
      </div>
    </form>
  </Dialog>;
}

export function pluginSourceLabel(source: NonNullable<PluginInfo['source']>): string {
  const channel = source.channel ?? (source.ref ? 'branch' : 'latest');
  return channel === 'latest' ? `Latest release${source.ref ? ` · ${source.ref}` : ''}` : channel === 'release' ? `Pinned · ${source.ref}` : `Development · ${source.ref ?? 'Default branch'}`;
}

export function AccessDialog({plugin,access,close,saved}:{
  plugin:PluginInfo; access:NonNullable<PluginInfo['access']>; close:()=>void; saved:()=>void;
}) {
  const permissions = access.permissions;
  const [addresses,setAddresses]=useState(access.tenants?.join(', ') ?? '');
  const [features,setFeatures] = useState(() => {
    const options = permissions?.optional ?? [];
    return options.filter(o => o.grants.every(supported) && (!access.approved || access.features?.includes(o.feature)))
      .map(o => o.feature);
  });
  const approveLabel = !permissions?.optional.length ? 'Approve permissions'
    : permissions.optional.every(o => features.includes(o.feature)) ? 'Approve all permissions'
    : 'Approve selected permissions';
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  async function submit(action:'isolated'|'unrestricted'|'revoke') {
    setBusy(true);
    try {
      await api('/admin/plugins/'+encodeURIComponent(plugin.id)+'/access',{body:{action,revision:access.revision,features,tenants:permissions?.tenant && !permissions.connectionSite && action==='isolated'?servers(addresses):undefined}});
      saved();
    } catch (e:any) { setError(e.message); setBusy(false); }
  }
  return <Dialog open title="Review plugin access" onClose={() => { if (!busy) close(); }}>
    <div className="space-y-4 text-sm">
      <div className="break-all"><strong>{plugin.name} · {plugin.version}</strong>
        <p>{plugin.id} · {plugin.source ? [plugin.source.repo,plugin.source.path].filter(Boolean).join('/') : 'Manual installation'}</p>
        {!!plugin.dependencies?.length && <p>Depends on {plugin.dependencies.join(', ')}.</p>}
        <p className="text-xs text-zinc-500">SHA-256 {access.digest}</p>
      </div>
      {permissions ? <>
        {permissions.tenant && <ServerList permissions={permissions} value={addresses} disabled={busy} onChange={setAddresses}/>}
        <strong>Required permissions</strong>
        {permissions.required.length ? <GrantList site={permissions.connectionSite} grants={permissions.required}/> : <p>None</p>}
        {permissions.optional.map(o => <label key={o.feature} className="flex items-start gap-2">
          <Checkbox checked={features.includes(o.feature)} disabled={busy || !o.grants.every(supported)}
            onChange={v=>setFeatures(v ? [...features,o.feature] : features.filter(f=>f!==o.feature))}/>
          <div>{o.reason} (optional)<GrantList site={permissions.connectionSite} grants={o.grants}/></div>
        </label>)}
      </> : <UnrestrictedNotice/>}
      {error && <Alert>{error}</Alert>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={close}>Cancel</Button>
        {access.approved && <Button disabled={busy} onClick={()=>submit('revoke')}>Revoke access</Button>}
        {(permissions || !access.approved) && <Button variant="primary" disabled={busy || (permissions && !!serverError(permissions,addresses)) || (permissions && !permissions.required.every(supported))}
          onClick={()=>submit(permissions?'isolated':'unrestricted')}>{permissions?approveLabel:'Allow unrestricted access'}</Button>}
      </div>
    </div>
  </Dialog>;
}

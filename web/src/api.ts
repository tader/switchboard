import { formatReport, project, type Site } from '../../shared/reports.ts';

let scope = 0;
let session = 0;
export const sessionScope = () => session;
const listeners = new Set<() => void>();
export const reportScope = () => scope;
export function subscribeScope(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export function clearReports(newSession = true) {
  if (newSession) session++;
  scope++;
  listeners.forEach(fn => fn());
}

// Only attach evidence at the API boundary, never by duck typing thrown values or tool results.
let occurrence = 0;
const evidence = new WeakMap<object, { scope: number; id: number; diagnostic?: ReturnType<typeof project>; status?: number }>();
function remember(value: object, diagnostic: unknown, status?: number) {
  evidence.set(value, { scope, id: ++occurrence, diagnostic: project(diagnostic), status });
}
export function reportFor(site: Site, value?: unknown) {
  const item = value && typeof value === 'object' ? evidence.get(value) : undefined;
  const current = item?.scope === scope ? item : undefined;
  return { text: formatReport(site, current?.diagnostic, current?.status), id: current?.id };
}

export function hasEvidence(value: object) {
  const item = evidence.get(value);
  return item?.scope === scope && !!item.diagnostic;
}

export class ApiError extends Error {
  readonly diagnostic?: ReturnType<typeof project>;
  status: number;
  code?: string;
  plan?: PluginPlan;
  constructor(status: number, message: string, details?: { code?: string; plan?: PluginPlan; diagnostic?: unknown }) {
    super(message);
    this.diagnostic = project(details?.diagnostic);
    remember(this, this.diagnostic, status);
    this.status = status;
    this.code = details?.code;
    this.plan = details?.plan;
  }
}

export const unauthorized = new EventTarget();

// Only these routes return core error envelopes. Saved runs and plugin
// facades can pass through an upstream JSON body even on non-2xx responses.
function coreErrorPath(path: string) {
  return /^\/(call|services|connections|tokens|credentials|peers|audit(\/histogram)?)$/.test(path)
    || /^\/admin\/(plugins|users|peers|updates|certificates|activity-retention)(\/.*)?$/.test(path)
    || /^\/connect\/[^/]+\/(complete|poll)$/.test(path)
    || /^\/connections\/[^/]+\/(reconnect|(?:mcp|websocket)\/.+)$/.test(path);
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal; cache?: RequestCache } = {}): Promise<T> {
  const initial = scope, started = session;
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
    headers: opts.body === undefined ? {} : { 'content-type': 'application/json' },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    credentials: 'same-origin',
    signal: opts.signal,
    cache: opts.cache,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (session !== started) throw new DOMException('Session changed', 'AbortError');
  const pathname = new URL('/api' + path, 'http://localhost').pathname;
  const endpoint = !res.redirected && pathname.startsWith('/api/') ? pathname.slice(4) : '';
  if (!res.ok) {
    if ([401, 403, 410].includes(res.status) || (res.status === 404 && path.startsWith('/connections/'))) clearReports(false);
    if (res.status === 401 && !path.startsWith('/auth/')) unauthorized.dispatchEvent(new Event('401'));
    throw new ApiError(res.status, typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`,
      { code: data?.code, plan: data?.plan, diagnostic: !coreErrorPath(endpoint) || initial !== scope || [401, 403, 404, 410].includes(res.status) ? undefined : data?.diagnostic });
  }
  if (endpoint && initial === scope && data && typeof data === 'object') {
    if (endpoint === '/admin/plugins/check-updates' && Array.isArray(data)) {
      for (const item of data) if (item?.error) remember(item, item.diagnostic);
    }
    if (endpoint === '/call' && data.status >= 400) remember(data, data.diagnostic, data.status);
    if (endpoint === '/connect/recovery' && project(data.diagnostic) && typeof data.independent === 'boolean' && (data.connection === undefined || typeof data.connection === 'string')) remember(data, data.diagnostic);
    if (/^\/connections\/[^/]+\/mcp\/tools\/call$/.test(endpoint) && data.isError === true) {
      try { remember(data, JSON.parse(res.headers.get('Switchboard-Diagnostic') ?? 'null')); } catch { /* optional */ }
    }
  }
  return data as T;
}

export interface User {
  id: string;
  username: string;
  role: 'admin' | 'user';
  disabled: boolean;
  hasPassword: boolean;
  createdAt: number;
}

export interface Field {
  key: string;
  label: string;
  type?: 'text' | 'secret' | 'url' | 'textarea' | 'select' | 'boolean' | 'credential-source' | 'folder';
  description?: string;
  placeholder?: string;
  required?: boolean;
  /** Access level covering all listed options for a new connection. */
  fullAccessValue?: string;
  default?: string | boolean;
  credentialFormat?: string;
  options?: { value: string; label: string }[];
  advanced?: boolean;
}

export interface AuthMethod {
  reusable?: boolean;
  id: string;
  name: string;
  description?: string;
  fields: Field[];
  unavailable?: string;
  /** Signs in through a browser redirect, so the redirect URI can be overridden. */
  redirect: boolean;
  deviceVerification?: boolean;
  browserProfile?: boolean;
}

export interface Service {
  connectionPolicies?: ConnectionPolicy[];
  kind: 'http' | 'mcp';
  id: string;
  name: string;
  description?: string;
  icon?: string;
  docsUrl?: string;
  pluginId: string;
  methods: AuthMethod[];
  /** Setup guides for this service. */
  guides: { id: string; title: string }[];
  peer?: { id: string; name: string; online: boolean; consoleUrl?: string };
}

export interface Credential {
  serviceId: string;
  id: string; name: string; kind: 'static' | 'oauth'; status: string; statusMessage: string | null; version: number;
  account: { id?: string; label: string } | null;
  connections: { id: string; name: string; serviceId: string; status: string; statusMessage?: string }[];
  fields?: Field[]; updatedAt: number;
}

export interface BrowserProfile { id: string; name: string | null; connections: {id:string;name:string;serviceId:string}[] }

export interface Connection {
  needsLocalMigration?: boolean;
  views?: { id: string; title: string; version: 1 }[];
  connectionPolicyLabels?: ConnectionPolicy[];
  bindingRevision?: string;
  connectionPolicies?: Record<string, boolean>;
  browserProfile?: BrowserProfile;
  credentialProvider?: boolean;
  credential?: { id: string; name: string; kind: string; version: number } | null;
  reusable?: boolean;
  icon?: string;
  readOnly: boolean;
  canRemove?: boolean;
  kind: 'http' | 'mcp';
  id: string;
  name: string;
  serviceId: string;
  serviceName: string;
  methodId: string;
  methodName: string;
  account: { id?: string; label: string; avatarUrl?: string } | null;
  config: Record<string, any>;
  status: 'ok' | 'error' | 'unavailable';
  statusMessage: string | null;
  baseUrl: string | null;
  hasOpenapi: boolean;
  hasWebSocket: boolean;
  redirectUri: string | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  peer: { id: string; name: string; connectionName?: string; consoleUrl?: string; online: boolean; lastSeenAt: number | null } | null;
}

export type DeviceAuthorization = {
  /** Seconds until pairing expires. */
  expiresIn?: number;
  /** Seconds between polls. */
  interval: number;
} & ({
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  qrCode?: never;
  qrExpiresAt?: never;
  browser?: never;
} | {
  /** Raw pairing text. The browser renders it locally, never via a third party. */
  qrCode: string;
  /** Unix milliseconds when this QR expires, independent of the overall flow. */
  qrExpiresAt?: number;
  instructions?: string;
  browser?: never;
  userCode?: never;
  verificationUri?: never;
  verificationUriComplete?: never;
} | {
  /** Authentication is managed by a browser launched by the plugin. */
  browser: true;
  instructions: string;
  userCode?: never;
  verificationUri?: never;
  verificationUriComplete?: never;
  qrCode?: never;
  qrExpiresAt?: never;
});


export type PendingFlowResult = { status: 'pending'; interval?: number; device?: DeviceAuthorization };

export type FlowResult =
  | { status: 'connected'; connection: Connection }
  | { status: 'redirect'; flowId: string; url: string; manual?: boolean }
  | { status: 'device'; flowId: string; device: DeviceAuthorization };

export interface Pair {
  key: string;
  value: string;
  enabled?: boolean;
}

export interface SavedCall {
  websocketRequest: { operationId: string; arguments: Record<string, unknown> } | null;
  id: string;
  kind: 'http' | 'mcp' | 'websocket';
  mcpRequest: { operation: 'tools/call' | 'resources/read' | 'prompts/get'; name?: string; uri?: string; arguments?: Record<string, unknown> } | null;
  name: string;
  connectionId: string | null;
  method: string;
  url: string;
  pathParams: Record<string, string>;
  query: Pair[];
  headers: Pair[];
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface CallResult {
  status: number;
  statusText: string;
  url: string;
  headers: [string, string][];
  durationMs: number;
  size: number;
  bodyEncoding: 'utf8' | 'base64';
  body: string;
  /** What Switchboard sent to the provider; credentials it added are masked. */
  request: {
    method: string;
    url: string;
    headers: { name: string; value: string; byHub: boolean }[];
    retried: boolean;
    body: string;
    bodyEncoding: 'utf8' | 'base64';
    size: number;
    truncated: boolean;
  };
}

export interface Param {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  description?: string;
  type?: string;
  enum?: string[];
  example?: string;
}

export interface Operation {
  id: string;
  method: string;
  path: string;
  summary?: string;
  description?: string;
  tag: string;
  deprecated?: boolean;
  params: Param[];
  body?: { contentType: string; example?: string; required: boolean };
}

export interface ApiDescription {
  title?: string;
  version?: string;
  server: string;
  operations: Operation[];
}

export interface ClientRole {
  id: string;
  name: string;
  connectionIds: string[];
}

export interface ApiToken {
  roleId: string | null;
  id: string;
  name: string;
  prefix: string;
  connectionIds: string[] | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  refreshExpiresAt?: number | null;
  audience: string | null;
  clientName: string | null;
}

export interface PluginInfo {
  access?: {tenants?:string[]; revision:string; digest:string; approved:boolean; permissions?:PluginPlan['changes'][number]['permissions']; features?:string[]};
  connectionPolicyNotice?: { version: string; serviceId: string } | null;
  id: string;
  name: string;
  version: string;
  description?: string;
  dependencies: string[];
  dependencyVersions?: Record<string, string>;
  dependents: string[];
  origin: 'builtin' | 'installed';
  overridesBuiltin: boolean;
  source?: { channel?: 'latest' | 'release' | 'branch'; type: 'github'; repo: string; ref?: string; path: string; commit: string; githubConnectionId?: string };
  enabled: boolean;
  status: 'active' | 'error' | 'disabled' | 'blocked';
  error?: string;
  hasSettings: boolean;
  services: { id: string; name: string; connectionPolicies?: ConnectionPolicy[]; methods: { id: string; name: string; unavailable?: string }[] }[];
  icon?: string;
  loadedAt?: number;
  logs?: { at: number; level: string; message: string }[];
}

export interface AdminUser extends User {
  connections: number;
  inviteExpiresAt: number | null;
}

export interface PeerSummary {
  id: string; name: string; url: string | null; disabled: boolean;
  state: 'disabled' | 'connecting' | 'online' | 'offline'; direction: 'incoming' | 'outgoing';
  remoteInstanceId: string | null; lastSeenAt: number | null; sharedConnections: number; receivedConnections: number;
}

export interface Peer {
  id: string;
  name: string;
  ownerUserId: string;
  direction: 'incoming' | 'outgoing';
  url: string | null;
  remoteInstanceId: string | null;
  sharedConnections: number;
  state: 'disabled' | 'connecting' | 'online' | 'offline';
  lastError: string | null;
  nextRetryAt: number | null;
  disabled: boolean;
  online: boolean;
  connectedAt: number | null;
  lastSeenAt: number | null;
  catalogVersion: string | null;
  connections: { id: string; name: string; kind: 'http' | 'mcp' }[];
  userIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface Info {
  localManagement?: boolean;
  publicUrl: string;
  callbackUrl: string;
  build?: { version: string; mode: 'checkout' | 'compose' | 'runtime' | 'unmanaged'; platform: string };
}

export interface CatalogSource { name: string; repo: string; path: string; ref: string }
export interface CommunityPlugin {
  catalogSource?: string;
  icon?: string;
  id: string;
  name: string;
  description: string;
  repo: string;
  ref?: string;
  path?: string;
}
export interface PluginCatalog { schemaVersion: 1; plugins: CommunityPlugin[]; sources?: CatalogSource[]; warnings?: string[] }
type PairingMethod={id:string;label:string}
type PairingRoute={path:string;query?:Record<string,string>}
export interface ServerPairing {
  account:string;publicFields:string[];registry:PairingRoute;probe:string;reference:string
  device:PairingMethod & {start:PairingRoute;verification:string}
  browser:PairingMethod & {start:PairingRoute;authorize:string;redirect:{client:string;code:string;callback:string;product:string}}
  manual:PairingMethod;poll:string
  tokenHeader:string;clientHeader:string;productHeader:string
  response:{id:string;code:string;expires:string;token:string}
  resources:{token:string;connections:string;url:string;name:string;kind:string;owned:string;relay:string;local:string}
  suffixes:string[]
}

export interface IsolatedProfile {
  service:string; name:string; id:string; label:string; description?:string
  auth:'basic'|'bearer'|'oauth'; site?:'url'|'site'; subdomain?:true; chooseSite?:true; accountLabel?:true
  login?:{authorizeUrl:string;tokenUrl:string;revokeUrl?:string;basic?:true;publicClient?:true;pkce?:false;scopes:string[];audience?:string;consent?:true}
  checks:{path:string;query?:Record<string,string>;optional?:true}[]
  reference?:{url:string;base?:string;augment?:true}
  socket?:{path:string;field:string;greeting:string;reply:string;token:string;accepted:string;rejected:string;proxy?:true}
  preview?:{path:string;field:string;limit:number}
}

export interface AuthAdapter {
  base:string
  tenant?:string
  headers:string[]
  config:string[]
  credentials:string[]
  requests:{url:string;methods:('GET'|'POST'|'PUT')[];query?:string[];headers?:string[];form?:true;cookies?:true;location?:true}[]
  oauth?:{authorizeUrl:string;tokenUrl:string}
  methods:{id:string;name:string;description?:string;redirect?:true;fields:{key:string;label:string;description?:string;
    type?:'text'|'secret'|'select';required?:boolean;advanced?:boolean;default?:string;options?:{value:string;label:string}[]}[]}[]
}

export interface ApiContractPolicy {
  storage?:true
  operations:{name:string;access:string[];extended?:true;routes:{origin:string;path:string;methods:string[];headers?:string[];query?:string[];fixed?:Record<string,string>}[];
    omit?:{backend:string;fields:string[]}[]}[]
}
export interface HostApi {
  profiles?:{domain:string;serviceAccounts?:true}
  preview?:{path:string;field:string;limit:number}
  contracts?:ApiContractPolicy
  identityPath?:string
  serviceAccount?:{tokenUrl:string;access:{scope:string;readOnly?:true}[]}
  identityOrigin?:string
  absolutePaths?:true
  personalToken?:true
  uploadOrigin?:string
  reference?:{url:string;format:'json'|'yaml'|'redoc'}
  signIn?:{
    authorizeUrl:string;tokenUrl:string;deviceUrl?:string;clientCredentials?:true;basic?:true
    offlineConsent?:true;access?:{scope:string;readOnly?:true;level?:string;additional?:string[];writes?:{method:string;path:string}[]}[]
    confidential?:true;pkce?:false;showDialog?:true;commaSeparated?:true;scopes:string[];defaults?:string[]
  }
}

export type BrowserQuery={cookies:string[];path:string;probe:Record<string,string|number|boolean>;result:string}
export type QueryFields=Record<string,string|number|boolean|{text:number}|{digits:true;prefix?:string;suffix?:string}>
export interface BrowserOperation {
  projection?:{name:string;sha256:string;query:Record<string,string>;assets:{path:string;sha256:string}[]};
  page:string; cookies:string[]; localStorage?:string[]; subject:string[];
  identity:{path:string; id:string; label:string[]; reject?:{field:string; value:string}};
  headers:{name:string; fields:string[]; path?:string}[];
}
export interface PluginGrant {
  formLogin?:{origin:string;issuer:string;relay?:string;sessionCookie:string;sessionCheck:{path:string;extraCookies?:string[]}};
  complete?:string; oidc?:{issuer:string;clientIds:string[];secret:string}; sessionQuery?:BrowserQuery; operation?:BrowserOperation; passwordForm?:true; sessionCheck?:{path:string;cookiePath:string;extraCookies?:string[]}; sessionCookie?:string; background?:boolean; workflow?:{base:string}; fixedCommand?:true; authority?:{origin:string;identity:string;cookie:string;provider:string;consumer:string;client?:{authorize:string;token:string;read:string[];write:string[];readScopes:string[];writeScopes:string[];userSocket:string;appSocket:string;appEvents:string;socketOrigin:string}}; bridge?:{account?:true;gateway?:{suffix?:string;read:string[];write:string[]};pairing?:('qr'|'phone')[]}; name?:string; root?:string; listing?:true; clientCreate?:true; clientModify?:true; contractOnly?:true; mode?:string; repository?:string; start?:string; actions?:string[];
  type: string;
  rules?: { origin: string; webApi?:WebApi; webAccount?:WebAccount; pairing?:ServerPairing; profile?:IsolatedProfile; adapter?:AuthAdapter; adapterRoute?:"exact"|"prefix"; hostApi?:HostApi; headers?:string[]; incoming?:string[]; maxPosts?:number; queryBody?:QueryFields; viaBrowser?:{projectForm?:true;incomingPath?:string;singleItem?:{key:string;value:string}}; form?:true; xml?:true; navigation?:unknown[]; oauth?:{confidential?:true;identityPath:string;authorizeUrl:string;tokenUrl:string;clientId:string;scopes:string[]}; peerSession?:true; sessionFrom?: string; shareWith?: string; duplex?: true; handler?: string; bearer?: string; path: string; methods: string[]; query: string[]; local: boolean }[];
}
export interface PluginMigration {
  blocked: boolean;
  services: {
    plugin: string;
    service: string;
    count: number;
    owners: number;
    ownerNames: string[];
    action: 'review' | 'local' | 'host' | 'reconnect' | 'blocked';
    reason: string;
  }[];
}

export interface PluginPlan {
  migration?: PluginMigration;
  planId: string;
  expiresAt: number;
  requiresReview: boolean;
  affectedDependents: string[];
  changes: { dependencies?: string[]; accessChanges?: {sourceChanged:boolean; added:PluginGrant[]; removed:PluginGrant[]}; tenants?:string[]; permissions?: { tenant?:true; tenantPage?:true; connectionSite?:{domain:string;page:string}; required: PluginGrant[]; optional: {feature:string; reason:string; grants:PluginGrant[]}[] }; approvalRequired?: boolean; features?: string[]; id: string; name: string; fromVersion: string | null; version: string; action: 'install' | 'update'; dependency: boolean; source: NonNullable<PluginInfo['source']>; upgradeNotice?: string; connectionPolicyAdvisory?: string }[];
}

export interface ConnectionPolicy { key: string; label: string; description?: string }
export interface ConnectionPolicyRow { id: string; name: string; owner: string; account: string | null; bindingRevision: string; policies: Record<string, boolean> }
export interface ConnectionPolicyList { serviceId: string; policies: ConnectionPolicy[]; connections: ConnectionPolicyRow[] }


export interface WebAccount {
  audiences?:{backend:string;origin:string;scopes:string[]}[]
  format:string
  issuer:string
  tokenPath:string
  capturePaths:string[]
  clients:{id:string;origins:string[]}[]
  tenantClaim:string
  subjectClaim:string
  identity:{id:string; labels:string[]; query?:string}
  scopes:string[]
}


export interface WebApiRoute {
  exact?:true; prefixes:string[]; access?:string[]; read:string[]; write:string[]; send?:string[]; sendPaths?:string[]
}
type TransferPattern=(string|{prefix?:string;suffix?:string;owner?:true})[]
type RelayRequest={path:string;method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE'}
export interface WebApi {
  relay?:{
    client:string;write:string;readPost:string[]
    exchange:{origin:string;path:string;audience:string;header:string;value:string;result:string[];lifetime:string[]
      subject:string;subjectPrefix:string;zone:string;server:string[];domain:string;credential:'authentication'|'authorization';prefix:string}
    routes:(RelayRequest & {origin?:string;audience?:string;readPost?:true;query?:string[];fixed?:Record<string,string>
      when?:string[];selfPrefix?:string;invoke?:RelayRequest[]})[]
  }
  mapper?:{
    routes:{path:TransferPattern;action:'read'|'download'|'replace'|'create';fixed?:Record<string,string>;query?:string[]}[]
    write:string[];redirects?:string[]
    owner?:{path:string[];query:Record<string,string>;field:string;except:string[]}
  }
  download?:{service:string;label:string;request:TransferPattern;target:TransferPattern;redirects:string[];reference:string}
  contracts?:ApiContractPolicy
  service:string; backend:string; account:WebAccount; identityPath:string; identityScope:string
  app?:{owner:string; authorizePath:string; devicePath:string; verification:string[]; tenant:string; scopes:string[]; products:string[]}
  access:{value:string; label:string; scopes:string[]}[]
  custom?:{oauth:string[]; linked:string[]}
  implications:Record<string,string[]>
  preview?:{path:string;field:string;maxBytes:number}
  routes:WebApiRoute[]
  fallback?:{backend:string; origin:string; path:string; scopes:string[]; routes:WebApiRoute[]}
  reference?:string; alternatives?:string[]; headers?:string[]
}

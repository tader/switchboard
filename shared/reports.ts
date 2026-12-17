// Fixed vocabulary. Neither exception text nor provider data is a report field.
export const sites = {
  feedback: ['REPORT_ISSUE', 'PREPARE_OR_SUBMIT', 'Feedback', 'REPORT_FAILED'],
  view: ['CONNECTION_VIEW', 'RENDER_OR_SUBMIT', 'ConnectionView', 'VIEW_FAILED'],
  reconnect: ['RECONNECT', 'COMPLETE_SIGN_IN', 'Connections', 'SIGN_IN_INCOMPLETE'],
  independent: ['MAKE_INDEPENDENT', 'COMPLETE_SIGN_IN', 'Connections', 'SIGN_IN_INCOMPLETE'],
  connect: ['CONNECT', 'COMPLETE_SIGN_IN', 'Connections', 'SIGN_IN_INCOMPLETE'],
  unmatched: ['CONNECT', 'REDIRECT_RETURN', 'Connections', 'SIGN_IN_INCOMPLETE'],
  offline: ['LOAD_PLUGINS', 'FETCH_LIST', 'Plugins', 'FETCH_FAILED'],
  inline: ['SAVE_RETENTION', 'VALIDATE_HOURS', 'ActivityRetention', 'INVALID_HOURS'],
  toast: ['SAVE_PEER', 'UPDATE_SETTINGS', 'Peers', 'UPDATE_FAILED'],
  gateway: ['RUN_REQUEST', 'READ_RESPONSE', 'Console', 'HTTP_ERROR'],
  boundary: ['OPEN_PAGE', 'RENDER_VIEW', 'App', 'RENDER_FAILED'],
  validate: ['SUBMIT_FORM', 'VALIDATE_FIELDS', 'Form', 'INVALID_INPUT'],
  json: ['RUN_REQUEST', 'PARSE_JSON', 'Console', 'INVALID_INPUT'],
  tool: ['RUN_TOOL', 'READ_RESULT', 'McpConsole', 'TOOL_ERROR'],
  socket: ['USE_SOCKET', 'READ_EVENT', 'WebSocketConsole', 'SOCKET_ERROR'],
  preview: ['VIEW_OUTPUT', 'REVEAL', 'OutputPreview', 'FETCH_FAILED'],
  chart: ['LOAD_ACTIVITY', 'FETCH_HISTOGRAM', 'ActivityChart', 'FETCH_FAILED'],
  source: ['LOAD_CREDENTIALS', 'FETCH_PROVIDERS', 'FieldsForm', 'FETCH_FAILED'],
  log: ['RUN_PLUGIN', 'READ_LOG', 'Plugins', 'PLUGIN_ERROR'],
  plugin: ['LOAD_PLUGIN', 'INITIALIZE', 'Plugins', 'PLUGIN_ERROR'],
  row: ['USE_CONNECTION', 'CHECK_STATUS', 'Connections', 'UNKNOWN'],
  event: ['VIEW_ACTIVITY', 'READ_OUTCOME', 'Activity', 'UNKNOWN'],
  qr: ['CONNECT', 'DISPLAY_QR', 'Connections', 'RENDER_FAILED'],
  start: ['CONNECT', 'START_SIGN_IN', 'Connections', 'SIGN_IN_INCOMPLETE'],
  device: ['CONNECT', 'POLL_DEVICE', 'Connections', 'SIGN_IN_INCOMPLETE'],
  manual: ['CONNECT', 'PASTE_RETURN', 'Connections', 'SIGN_IN_INCOMPLETE'],
  update: ['UPDATE_PLUGIN', 'CHECK_VERSION', 'Plugins', 'UPDATE_FAILED'],
  revoke: ['REVOKE_CREDENTIAL', 'REVOKE_PROVIDER', 'Credentials', 'UPDATE_FAILED'],
  list: ['LOAD_DATA', 'FETCH_LIST', 'ListFeedback', 'FETCH_FAILED'],
  Activity: ['LOAD_ACTIVITY', 'REQUEST', 'Activity', 'UNKNOWN'],
  ActivityRetention: ['SAVE_RETENTION', 'REQUEST', 'ActivityRetention', 'UNKNOWN'],
  AuthenticationSharing: ['SHARE_AUTHENTICATION', 'REQUEST', 'AuthenticationSharing', 'UNKNOWN'],
  Authorize: ['AUTHORIZE', 'REQUEST', 'Authorize', 'UNKNOWN'],
  Certificates: ['MANAGE_CERTIFICATES', 'REQUEST', 'Certificates', 'UNKNOWN'],
  ConnectionPolicies: ['UPDATE_POLICIES', 'REQUEST', 'ConnectionPolicies', 'UNKNOWN'],
  Connections: ['MANAGE_CONNECTION', 'REQUEST', 'Connections', 'UNKNOWN'],
  Console: ['RUN_REQUEST', 'REQUEST', 'Console', 'UNKNOWN'],
  Credentials: ['MANAGE_CREDENTIAL', 'REQUEST', 'Credentials', 'UNKNOWN'],
  Docs: ['LOAD_GUIDE', 'REQUEST', 'Docs', 'UNKNOWN'],
  Invite: ['ACCEPT_INVITE', 'REQUEST', 'Invite', 'UNKNOWN'],
  Layout: ['CHANGE_PASSWORD', 'REQUEST', 'Layout', 'UNKNOWN'],
  Login: ['SIGN_IN', 'REQUEST', 'Login', 'UNKNOWN'],
  McpConsole: ['RUN_MCP', 'REQUEST', 'McpConsole', 'UNKNOWN'],
  Peers: ['MANAGE_PEER', 'REQUEST', 'Peers', 'UNKNOWN'],
  PluginChanges: ['INSTALL_PLUGIN', 'REQUEST', 'PluginChanges', 'UNKNOWN'],
  Plugins: ['MANAGE_PLUGIN', 'REQUEST', 'Plugins', 'UNKNOWN'],
  SharingMatrix: ['UPDATE_SHARING', 'REQUEST', 'SharingMatrix', 'UNKNOWN'],
  Tokens: ['MANAGE_TOKEN', 'REQUEST', 'Tokens', 'UNKNOWN'],
  Updates: ['UPDATE_APPLICATION', 'REQUEST', 'Updates', 'UNKNOWN'],
  Users: ['MANAGE_USER', 'REQUEST', 'Users', 'UNKNOWN'],
  WebSocketConsole: ['USE_SOCKET', 'REQUEST', 'WebSocketConsole', 'UNKNOWN'],
} as const;
export type Site = keyof typeof sites;
const codes = new Set<string>([...Object.values(sites).map((v) => v[3]), 'AUTHORIZATION_DECLINED', 'REQUEST_FAILED']);
const sources = new Set(['client', 'server', 'plugin', 'upstream']);
export const modules = ['proxy', 'connections', 'routes/connections', 'provider-mcp', 'main'] as const;
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Only call with a diagnostic from a core envelope. Bound work before walking arrays.
// The finite catalogs, numeric coordinates and array limits fit comfortably in 8 KiB.
export function project(input: unknown) {
  const d = input as any;
  if (typeof d?.correlationId !== 'string' || !uuid.test(d.correlationId) || !Array.isArray(d.causes) || !d.causes.length) return;
  let partial = d.partial !== false || d.causes.length > 4;
  const causes = [];
  for (const c of d.causes.slice(0, 4)) {
    if (!codes.has(c?.code) || !sources.has(c.source)) return;
    causes.push({ code: String(c.code), source: String(c.source) });
  }
  const frames = [];
  if (d.frames !== undefined) {
    if (!Array.isArray(d.frames) || d.frames.length > 8) partial = true;
    if (Array.isArray(d.frames))
      for (const f of d.frames.slice(0, 8)) {
        if (!modules.includes(f?.module) || !positive(f.line) || (f.column !== undefined && !positive(f.column))) {
          partial = true;
          continue;
        }
        frames.push({ module: String(f.module), line: Number(f.line), ...(f.column ? { column: Number(f.column) } : {}) });
      }
  }
  return { correlationId: String(d.correlationId), causes, frames, partial };
}

export function formatReport(site: Site, diagnostic?: unknown, statusCode?: number) {
  const [operation, step, component, code] = sites[site];
  const d = project(diagnostic);
  const status =
    statusCode && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600
      ? { value: statusCode, source: site === 'gateway' ? 'upstream' : 'switchboard' }
      : undefined;
  return JSON.stringify(
    {
      version: 1,
      operation,
      step,
      component,
      causes: d?.causes ?? [{ code, source: site === 'gateway' || site === 'tool' ? 'upstream' : 'client' }],
      context: d ? 'correlated' : 'partial',
      partial: d?.partial ?? true,
      correlationId: d?.correlationId,
      status,
      frames: d?.frames.length ? d.frames : undefined,
    },
    null,
    2,
  );
}

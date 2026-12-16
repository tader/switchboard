// Import node:http first so Node initializes its built-in fetch dispatcher.
// Only the packaged Node environment dispatcher has reproducible routing.
// An existing custom dispatcher can enforce TLS policy we cannot reconstruct.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Dispatcher, getGlobalDispatcher } from 'undici';

export const launcherDispatcher = getGlobalDispatcher();
const initial: object = launcherDispatcher;
const systemProxy = initial.constructor?.name === 'EnvHttpProxyAgent';
const proxyEnv = (agent: http.Agent & { options?: object }) =>
  (agent.options as { proxyEnv?: NodeJS.ProcessEnv } | undefined)?.proxyEnv;
const httpEnv = proxyEnv(http.globalAgent);
const httpsEnv = proxyEnv(https.globalAgent);
const startup = httpsEnv ?? httpEnv;
const env = process.env;
const rollback = (env.SWITCHBOARD_OUTBOUND_CA ?? 'enabled') !== 'enabled';

export const unknownPolicy = !!(
  initial instanceof Dispatcher ||
  (systemProxy ? !startup : initial.constructor?.name !== 'Agent' || !!startup) ||
  (httpEnv && httpsEnv && httpEnv !== httpsEnv) ||
  https.globalAgent.constructor !== https.Agent ||
  !https.globalAgent.options ||
  ['ca', 'cert', 'key', 'checkServerIdentity', 'secureContext', 'minVersion', 'ciphers'].some(
    (k) => k in https.globalAgent.options,
  )
);
export const disabledReason = rollback
  ? 'Outbound CA trust is disabled by the administrator. Saved approvals are inactive.'
  : unknownPolicy
    ? 'The launcher controls HTTPS policy. Additional CA trust and URL inspection are disabled.'
    : undefined;

export const inspectionEnabled =
  !disabledReason &&
  (env.SWITCHBOARD_CA_INSPECTION ?? 'auto') === 'auto' &&
  ![env, httpEnv, httpsEnv].some(
    (e) =>
      e && ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'ALL_PROXY', 'all_proxy'].some((k) => e[k]),
  );

// Node's startup dispatcher reads the process environment. A launcher calling
// setGlobalProxyFromEnv passes explicit options, possibly for HTTP alone.
const launcher = startup !== env ? startup : undefined;
const fetchEndpoint =
  systemProxy &&
  startup &&
  (((launcher?.https_proxy || launcher?.HTTPS_PROXY) ?? env.https_proxy ?? env.HTTPS_PROXY) ||
    ((launcher?.http_proxy || launcher?.HTTP_PROXY) ?? env.http_proxy ?? env.HTTP_PROXY));
const bypass = (launcher?.no_proxy || launcher?.NO_PROXY) ?? env.no_proxy ?? env.NO_PROXY ?? '';
const pinnedEndpoint = httpsEnv?.https_proxy || httpsEnv?.HTTPS_PROXY;
const nativeEntries = (httpsEnv?.no_proxy || httpsEnv?.NO_PROXY || '')
  .toLowerCase()
  .split(',')
  .map((s) => s.trim());

function numeric(ip: string) {
  return ip.split('.').reduce((value, part) => value * 256 + Number(part), 0);
}

// Native HTTPS uses exact bare names, explicit suffixes and IPv4 ranges.
// Fetch also treats bare names as suffixes. Match before pinning the address.
export function viaProxy(host: string, port: number, pinned: boolean) {
  if (pinned) {
    if (!pinnedEndpoint) return;
    for (const entry of nativeEntries) {
      if (entry === '*' || entry === host || entry === host + ':' + port) return;
      if (entry.startsWith('.') && (host === entry.slice(1) || host.endsWith(entry))) return;
      if (entry.startsWith('*.') && host.endsWith(entry.slice(1))) return;
      if (entry.includes('-') && net.isIPv4(host)) {
        const [start, end] = entry.split('-').map((s) => s.trim());
        if (
          net.isIPv4(start) &&
          net.isIPv4(end) &&
          numeric(host) >= numeric(start) &&
          numeric(host) <= numeric(end)
        )
          return;
      }
    }
    return new URL(pinnedEndpoint);
  }
  if (!fetchEndpoint || bypass === '*') return;
  if (net.isIPv6(host)) host = '[' + host + ']';
  for (const entry of bypass
    .toLowerCase()
    .split(/[,\s]+/)
    .filter(Boolean)) {
    const match = entry.match(/^(.+):(\d+)$/);
    if (match && Number(match[2]) && Number(match[2]) !== port) continue;
    const name = (match?.[1] ?? entry).replace(/^\*?\./, '');
    if (host === name || host.endsWith('.' + name)) return;
  }
  return new URL(fetchEndpoint);
}

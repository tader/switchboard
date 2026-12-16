import { disabledReason, unknownPolicy, launcherDispatcher, viaProxy } from './launcher-policy.ts';
export { inspectionEnabled } from './launcher-policy.ts';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once, setMaxListeners } from 'node:events';
import { Agent, Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { HttpError } from './http.ts';
export function certificateFailure(error: any): boolean {
  return [
    'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  ].includes(error?.code ?? error?.cause?.code);
}

function tunnel(proxy: URL, address: string, port: number, signal: AbortSignal) {
  return new Promise<net.Socket>((resolve, reject) => {
    const target = (net.isIPv6(address) ? '[' + address + ']' : address) + ':' + port;
    const headers: Record<string, string> = { host: target };
    if (proxy.username || proxy.password)
      headers['proxy-authorization'] =
        'Basic ' +
        Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString(
          'base64',
        );
    const transport = proxy.protocol === 'https:' ? https : http;
    const req = transport.request(proxy, {
      agent: new transport.Agent(),
      method: 'CONNECT',
      path: target,
      headers,
      signal,
      rejectUnauthorized: true,
      auth: undefined,
    });
    req.once('error', reject);
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy();
        reject(new Error('HTTPS proxy tunnel failed'));
      } else resolve(socket as net.Socket);
    });
    req.end();
  });
}

const paused = () => new HttpError(503, 'Managed HTTPS is paused. Retry after certificate activation.');
class Generation {
  readonly controller = new AbortController();
  readonly agent = new Agent({
    connect: (options, callback) => {
      const host = options.hostname.replace(/^\[|\]$/g, '');
      this.connect(host, Number(options.port || 443), host, AbortSignal.timeout(10000)).then(
        (socket) => {
          if (this.controller.signal.aborted) {
            socket.destroy();
            callback(paused(), null);
          } else callback(null, socket);
        },
        (error) => callback(error, null),
      );
    },
  });
  readonly anchors: string[];
  constructor(anchors: string[]) {
    this.anchors = anchors;
    // Each live pooled socket listens for retirement, until the socket closes.
    setMaxListeners(0, this.controller.signal);
  }
  async connect(
    host: string,
    port: number,
    address: string,
    request: AbortSignal,
    legacy?: string[],
    pinned = false,
  ) {
    const signal = AbortSignal.any([request, this.controller.signal]);
    const proxy = viaProxy(host, port, pinned);
    // Keep partial-chain verification isolated from the default root set.
    for (const ca of [legacy, ...(this.anchors.length ? [this.anchors] : [])]) {
      signal.throwIfAborted();
      const raw = proxy ? await tunnel(proxy, address, port, signal) : undefined;
      if (signal.aborted) {
        raw?.destroy();
        signal.throwIfAborted();
      }
      const socket = tls.connect({
        host: address,
        port,
        socket: raw,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: true,
        ca,
        allowPartialTrustChain: !!ca,
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
      });
      const abort = () => socket.destroy();
      signal.addEventListener('abort', abort, { once: true });
      socket.once('close', () => signal.removeEventListener('abort', abort));
      try {
        await once(socket, 'secureConnect', { signal });
        signal.throwIfAborted();
        if (address !== host && socket.remoteAddress !== address && !proxy)
          throw new Error('Unexpected HTTPS peer');
        if (!pinned) {
          // The connect deadline must not end a pooled connection.
          signal.removeEventListener('abort', abort);
          this.controller.signal.addEventListener('abort', abort, { once: true });
          socket.once('close', () => this.controller.signal.removeEventListener('abort', abort));
        }
        return socket;
      } catch (error) {
        socket.destroy();
        if (ca === this.anchors || !certificateFailure(error) || !this.anchors.length) throw error;
      }
    }
    throw paused();
  }
}

let active: Generation | undefined;
let installed = false;
function generation() {
  if (!active) throw paused();
  return active;
}
export async function retire() {
  const previous = active;
  active = undefined;
  previous?.controller.abort(paused());
  await previous?.agent.destroy(paused());
}
export function installTransport() {
  if (!disabledReason && !installed) {
    const baseline = getGlobalDispatcher();
    if (baseline !== launcherDispatcher) throw new Error('HTTPS policy changed during startup');
    class Managed extends Dispatcher {
      dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
        if (!String(options.origin).startsWith('https:') || options.upgrade)
          return baseline.dispatch(options, handler);
        return generation().agent.dispatch(options, handler);
      }
    }
    setGlobalDispatcher(new Managed());
    installed = true;
  }
}
export function activate(anchors: string[], beforeOpen: () => void) {
  if (disabledReason) throw new Error(disabledReason);
  installTransport();
  if (active) throw new Error('Retire the current HTTPS transport first');
  const next = new Generation(anchors);
  beforeOpen();
  active = next;
}
// During rollback keep native proxy routing and numeric CONNECT pinning,
// without installing a fetch dispatcher or loading outbound grants.
const rollbackTransport = disabledReason && !unknownPolicy ? new Generation([]) : undefined;
export function pinnedGeneration() {
  if (unknownPolicy) throw new HttpError(503, 'Cannot safely pin HTTPS with the current launcher policy.');
  return installed ? generation() : rollbackTransport;
}

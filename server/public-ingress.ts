import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { Duplex } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import { requestOrigin, type PublicOrigin } from './request-origin.ts';
import { attachWebSocketProxy } from './websocket-proxy.ts';
import { accessChanged } from './access-events.ts';
import { run } from './db.ts';

import { SHARING_PROTOCOL, type SharingCapabilities, type SharingStatus } from '../shared/public-sharing.ts';
export { SHARING_PROTOCOL } from '../shared/public-sharing.ts';
export const PROBE_PATH = '/.well-known/switchboard-ingress-proof';
const random = () => randomBytes(32).toString('base64url');
const error = (code: string, status = 409) => Response.json({ error: code }, { status, headers: { 'cache-control': 'no-store' } });
export function sharingOrigin(value: unknown, mode: 'instant' | 'stable'): string {
  if (typeof value !== 'string' || value.length > 253) throw Error('Invalid public origin');
  // Match the supplied authority before URL normalization (including :443 and trailing dots).
  const match = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\/?$/.exec(value);
  if (!match || match[1].split('.').some(label => label.length > 63)) throw Error('Invalid public origin');
  const host = match[1];
  if (/^[\d.]+$/.test(host) || host.endsWith('.localhost') || host.endsWith('.local')) throw Error('Invalid public origin');
  if (mode === 'instant' && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com$/.test(host)) throw Error('Invalid Instant Link origin');
  return `https://${host}`;
}

type Generation = {
  id: string; mode: 'instant' | 'stable'; server: Server; sockets: Set<Duplex>;
  controller: AbortController; stopUpgrade: () => void;
  origin?: string; challenge?: string; response?: string; expires: number;
  expiry: NodeJS.Timeout; port: number; fingerprint: string;
};
type FetchApp = (request: Request) => Response | Promise<Response>;

/** Only the owning Node IPC parent can call this controller. It has no HTTP control surface. */
export class PublicIngress {
  readonly instance = randomUUID();
  private active?: Generation;
  private staged?: Generation;
  private stopped = false;
  private app: FetchApp;
  private ready: () => boolean;
  constructor(app: FetchApp, ready: () => boolean) { this.app = app; this.ready = ready; }

  capabilities(): SharingCapabilities {
    return { protocol: SHARING_PROTOCOL, instance: this.instance, modes: ['instant', 'stable'],
      ingress: 'loopback-tls', proof: 'manager-https-v1', instantSse: false };
  }
  status(): SharingStatus {
    const g = this.active;
    return { ...this.capabilities(), state: g ? 'online' : 'off', generation: g?.id,
      ...(g ? { mode: g.mode, urls: { web: `${g.origin}/`, api: `${g.origin}/api`, mcp: `${g.origin}/mcp` } } : {}) };
  }
  async action(input: any): Promise<unknown> {
    if (input?.protocol !== SHARING_PROTOCOL || input.instance !== this.instance) throw Error('Sharing contract mismatch');
    if (input.operation === 'status') return this.status();
    if (input.operation === 'revoke') {
      // Generation-qualified: a delayed helper exit must not close a replacement.
      const g = this.find(input.generation);
      this.close(g);
      return this.status();
    }
    if (this.stopped || !this.ready()) throw Error('Sharing unavailable until local sign-in and readiness');
    if (input.operation === 'prepare') return this.prepare(input);
    const g = this.staged;
    if (!g || input.generation !== g.id || g.expires <= Date.now()) throw Error('Stale sharing generation');
    if (input.operation === 'stage') {
      if (g.origin) throw Error('Generation already staged');
      const origin = sharingOrigin(input.origin, g.mode);
      if (origin === this.active?.origin) throw Error('Retire this origin before starting it again');
      g.origin = origin;
      g.challenge = random(); g.response = random();
      return { generation: g.id, probeUrl: `${g.origin}${PROBE_PATH}?challenge=${g.challenge}`,
        expectedResponse: g.response, expiresAt: g.expires };
    }
    if (input.operation === 'commit') {
      // The trusted manager attests its bounded, redirect-free, certificate-validated HTTPS probe.
      if (!g.origin || input.proof !== g.response || typeof input.proof !== 'string') throw Error('Unverified sharing generation');
      const previous = this.active;
      clearTimeout(g.expiry);
      this.staged = undefined; this.active = g;
      if (previous) this.close(previous);
      return this.status();
    }
    throw Error('Unknown sharing operation');
  }
  private find(id: unknown) {
    const g = [this.active, this.staged].find(g => g && g.id === id);
    if (!g) throw Error('Stale sharing generation');
    return g;
  }
  private async prepare(input: any) {
    if (this.staged) throw Error('A sharing generation is already pending');
    if (this.active && (this.active.mode !== 'stable' || input.mode !== 'stable')) throw Error('Retire the active generation before switching or restarting Instant Link');
    if (!['instant', 'stable'].includes(input.mode)) throw Error('Invalid sharing mode');
    // Installation-specific TLS identity is delivered on the private pipe, never argv/env.
    if (typeof input.cert !== 'string' || typeof input.key !== 'string' || input.cert.length > 32768 || input.key.length > 32768) throw Error('TLS identity required');
    const cert = new X509Certificate(input.cert);
    if (Date.parse(cert.validTo) <= Date.now() || Date.parse(cert.validFrom) > Date.now()) throw Error('TLS identity expired');
    const id = randomUUID();
    const server = createServer({ cert: input.cert, key: input.key, minVersion: 'TLSv1.2' });
    const g: Generation = { id, mode: input.mode, server, sockets: new Set(), controller: new AbortController(),
      stopUpgrade: () => {}, expires: Date.now() + 60_000, expiry: undefined!, port: 0, fingerprint: cert.fingerprint256 };
    this.staged = g;
    g.expiry = setTimeout(() => this.close(g), 60_000); g.expiry.unref();
    server.on('connection', socket => { g.sockets.add(socket); socket.once('close', () => g.sockets.delete(socket)); });
    const listener = getRequestListener(request => this.dispatch(g, request));
    server.on('request', (req, res) => {
      if (req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length !== 1) {
        res.writeHead(421, { 'cache-control': 'no-store' }); res.end(); return;
      }
      void listener(req, res);
    });
    // Only the authenticated application proxy upgrade is allowed. No peer/control upgrades.
    server.on('upgrade', (req, socket, head) => {
      if (req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length !== 1 || !this.isActive(g) || req.headers.host !== new URL(g.origin!).host ||
          !/^\/api\/connections\/[^/?]+\/websocket\/proxy$/.test(req.url ?? '')) {
        socket.destroy(); return;
      }
      for (const key of Object.keys(req.headers)) if (key === 'forwarded' || key.startsWith('x-forwarded-') || key.startsWith('cf-')) delete req.headers[key];
      requestOrigin.run(this.context(g), () => upgrade.emit('upgrade', req, socket, head));
    });
    // Reuse the normal authentication/scope/revalidation path on an isolated event emitter.
    const upgrade = createServer();
    g.stopUpgrade = attachWebSocketProxy(upgrade);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      if (g.controller.signal.aborted) throw Error('Generation cancelled');
      g.port = (server.address() as import('node:net').AddressInfo).port;
      return { generation: id, ingressUrl: `https://127.0.0.1:${g.port}`, fingerprint256: g.fingerprint, expiresAt: g.expires };
    } catch (e) { this.close(g); throw e; }
  }
  private context(g: Generation): PublicOrigin {
    return { url: g.origin!, generation: g.id, mode: g.mode, signal: g.controller.signal };
  }
  private isActive(g: Generation) { return this.active === g && !g.controller.signal.aborted && this.ready(); }
  private async dispatch(g: Generation, request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!g.origin || request.headers.get('host') !== new URL(g.origin).host || url.host !== new URL(g.origin).host) return error('public_authority_mismatch', 421);
    if (this.staged === g && !g.controller.signal.aborted && g.expires > Date.now()) {
      if (request.method === 'GET' && url.pathname === PROBE_PATH && url.search === `?challenge=${g.challenge}`)
        return new Response(g.response, { headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' } });
      return error('public_ingress_not_verified', 503);
    }
    if (!this.isActive(g)) return error('public_generation_retired', 410);
    const p = url.pathname;
    // Deny private paths before SPA fallback, including aliases with encoded separators.
    let decoded: string;
    try { decoded = decodeURIComponent(p); } catch { return error('invalid_path', 400); }
    if (/%(?:2f|5c|25)/i.test(p) || p.includes('\\') || /\/\//.test(p) ||
        /^\/(?:healthz|readyz)(?:\/|$)/.test(decoded) ||
        /^\/(?:api\/admin\/updates|api\/updater|admin\/updates)(?:\/|$)/.test(decoded) ||
        !(p === '/' || /^\/(?:api|proxy|oauth|assets|\.well-known)(?:\/|$)/.test(p) ||
          /^\/(?:login|invite|connections|credentials|console|peers|activity|tokens|docs|admin|settings|mcp)(?:\/|$)/.test(p))) return error('not_found', 404);
    const headers = new Headers(request.headers);
    for (const key of [...headers.keys()]) if (key === 'forwarded' || key.startsWith('x-forwarded-') || key.startsWith('cf-')) headers.delete(key);
    const clean = new Request(request, { headers, signal: AbortSignal.any([request.signal, g.controller.signal]) });
    return requestOrigin.run(this.context(g), async () => {
      const response = await this.app(clean);
      if (!this.isActive(g)) { await response.body?.cancel().catch(() => {}); return error('public_generation_retired', 410); }
      if (g.mode === 'instant' && response.ok && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream') {
        await response.body?.cancel().catch(() => {});
        return Response.json({ error: 'Live event streams require Stable Link or local access', code: 'unsupported_transport', transport: 'sse' }, { status: 409, headers: { 'cache-control': 'no-store' } });
      }
      const out = new Response(response.body, response);
      out.headers.set('cache-control', 'no-store');
      return out;
    });
  }
  private close(g: Generation) {
    if (this.active === g) this.active = undefined;
    if (this.staged === g) this.staged = undefined;
    clearTimeout(g.expiry); g.controller.abort(); g.stopUpgrade();
    for (const socket of g.sockets) socket.destroy();
    g.server.close();
    if (g.origin) {
      const binding = `${g.origin}#${g.id}`;
      run('DELETE FROM sessions WHERE origin_key = ?', binding);
      run('DELETE FROM oauth_codes WHERE origin_key = ?', binding);
      run('DELETE FROM api_tokens WHERE origin_key = ?', binding);
      // Normal flow sweep releases browser profiles and invokes plugin cancellation.
      run('UPDATE connect_flows SET expires_at = 0 WHERE origin_key = ?', binding);
      accessChanged();
    }
  }
  stop() {
    this.stopped = true;
    for (const g of [this.staged, this.active]) if (g) this.close(g);
  }
}

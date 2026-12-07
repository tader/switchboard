import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { Duplex } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import { requestOrigin, type PublicOrigin } from './request-origin.ts';
import { attachWebSocketProxy } from './websocket-proxy.ts';
import { accessChanged } from './access-events.ts';
import { run } from './db.ts';

import { SHARING_PROTOCOL, STABLE_ENDPOINT_RECOVERY_CODE, type SharingCapabilities, type SharingStatus } from '../shared/public-sharing.ts';
export { SHARING_PROTOCOL } from '../shared/public-sharing.ts';
export const PROBE_PATH = '/.well-known/switchboard-ingress-proof';
const random = () => randomBytes(32).toString('base64url');
const recoveryError = () => Object.assign(Error('Stable endpoint requires local recovery'), { code: STABLE_ENDPOINT_RECOVERY_CODE });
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

type Listener = { server: Server; sockets: Set<Duplex>; port: number; fingerprint: string; stable: boolean };
type Generation = {
  id: string; mode: 'instant' | 'stable'; listener: Listener; sockets: Set<Duplex>;
  controller: AbortController; stopUpgrade: () => void; upgrade: Server;
  origin?: string; challenge?: string; response?: string; expires: number;
  expiry?: NodeJS.Timeout; verified: boolean; proofRequestSeen?: boolean;
};
type FetchApp = (request: Request) => Response | Promise<Response>;

/** Only the owning Node IPC parent can call this controller. No HTTP control surface. */
export class PublicIngress {
  readonly instance = randomUUID();
  epoch = 0;
  private active?: Generation;
  private staged?: Generation;
  private stableListener?: Listener;
  private stopped = false;
  private preparing = false;
  private app: FetchApp;
  private ready: () => boolean;
  constructor(app: FetchApp, ready: () => boolean) { this.app = app; this.ready = ready; }
  capabilities(): SharingCapabilities {
    return { protocol: SHARING_PROTOCOL, instance: this.instance, modes: ['instant', 'stable'],
      ingress: 'loopback-tls', proof: 'manager-https-v2', instantSse: false, priorityStop: true };
  }
  status(): SharingStatus {
    const g = this.active;
    const online = g?.verified && this.ready();
    return { ...this.capabilities(), state: g ? online ? 'online' : 'suspended' : 'off', generation: g?.id,
      ...(g ? { mode: g.mode } : {}),
      ...(online ? { urls: { web: `${g.origin}/`, api: `${g.origin}/api`, mcp: `${g.origin}/mcp` } } : {}) };
  }
  async action(input: any): Promise<unknown> {
    if (input?.protocol !== SHARING_PROTOCOL || input.instance !== this.instance) throw Error('Sharing contract mismatch');
    if (input.operation === 'status') return this.status();
    if (input.operation === 'stop') return this.retireAll();
    if (input.operation === 'revoke') {
      const g = this.find(input.generation);
      // A diagnostic only: snapshot before retirement clears the challenge.
      const seen = g.mode === 'stable' && g.expires > Date.now() ? g.proofRequestSeen : undefined;
      let status: SharingStatus;
      if (g === this.active) status = this.retireAll(); // Also invalidates a staged rotation.
      else { this.close(g); status = this.status(); }
      return { ...status, ...(seen === undefined ? {} : { proofRequestSeen: seen }) };
    }
    if (this.stopped || !this.ready()) throw Error('Sharing unavailable until local sign-in and readiness');
    if (input.operation === 'prepare') return this.prepare(input);
    const g = this.find(input.generation);
    if (input.operation === 'suspend' || input.operation === 'recover') {
      if (g !== this.active) throw Error('Only the retained active helper can recover');
      this.suspend(g);
      return input.operation === 'recover' ? this.issueProof(g) : this.status();
    }
    if (input.operation === 'stage') {
      if (g !== this.staged || g.origin || g.expires <= Date.now()) throw Error('Generation already staged or expired');
      const origin = sharingOrigin(input.origin, g.mode);
      if (origin === this.active?.origin) throw Error('Retire this origin before starting it again');
      g.origin = origin;
      return this.issueProof(g);
    }
    if (input.operation === 'commit') {
      if (g.verified || !g.origin || !g.response || input.proof !== g.response || g.expires <= Date.now()) throw Error('Unverified sharing generation');
      const previous = this.active;
      this.clearProof(g); g.verified = true;
      this.staged = undefined; this.active = g;
      if (previous && previous !== g) this.close(previous);
      return this.status();
    }
    throw Error('Unknown sharing operation');
  }
  private find(id: unknown) {
    const g = [this.active, this.staged].find(g => g && g.id === id);
    if (!g) throw Error('Stale sharing generation');
    return g;
  }
  private clearProof(g: Generation) {
    clearTimeout(g.expiry); g.expiry = undefined; g.challenge = undefined; g.response = undefined; g.proofRequestSeen = undefined;
  }
  private issueProof(g: Generation) {
    this.clearProof(g); if (g.mode === 'stable') g.proofRequestSeen = false; g.challenge = random(); g.response = random(); g.expires = Date.now() + 60_000;
    g.expiry = setTimeout(() => { if (this.staged === g) this.close(g); else this.clearProof(g); }, 60_000); g.expiry.unref();
    return { generation: g.id, probeUrl: `${g.origin}${PROBE_PATH}?challenge=${g.challenge}`, expectedResponse: g.response, expiresAt: g.expires };
  }
  private suspend(g: Generation) {
    this.epoch++;
    if (this.staged) this.close(this.staged);
    g.verified = false; this.clearProof(g);
    g.controller.abort(); g.stopUpgrade();
    for (const socket of g.sockets) socket.destroy();
    g.sockets.clear(); g.controller = new AbortController(); this.attachUpgrade(g);
  }
  private attachUpgrade(g: Generation) {
    g.upgrade = createServer(); g.stopUpgrade = attachWebSocketProxy(g.upgrade);
  }
  private select(listener: Listener, authority: string | undefined) {
    return [this.staged, this.active].find(g => g && g.listener === listener && g.origin && new URL(g.origin).host === authority);
  }
  private async openListener(input: any): Promise<Listener> {
    if (typeof input.cert !== 'string' || typeof input.key !== 'string' || input.cert.length > 32768 || input.key.length > 32768) throw Error('TLS identity required');
    const cert = new X509Certificate(input.cert);
    if (Date.parse(cert.validTo) <= Date.now() || Date.parse(cert.validFrom) > Date.now()) throw Error('TLS identity expired');
    const stable = input.mode === 'stable';
    const file = path.join(config.dataDir, 'public-ingress.json');
    let hasMetadata = false;
    let saved: { version: 1; port: number; fingerprint256: string } | undefined;
    if (stable) {
      let info: fs.Stats | undefined;
      try { info = fs.lstatSync(file); }
      catch (e: any) { if (e.code !== 'ENOENT') throw recoveryError(); }
      if (info) {
        hasMetadata = true;
        if (!info.isFile() || info.size > 4096) throw recoveryError();
        try {
          const value = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 || value.version !== 1
              || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
              || value.fingerprint256 !== cert.fingerprint256) throw recoveryError();
          saved = value;
        } catch { throw recoveryError(); }
      }
      if (this.stableListener) {
        if (!hasMetadata || saved!.port !== this.stableListener.port || cert.fingerprint256 !== this.stableListener.fingerprint) throw recoveryError();
        return this.stableListener;
      }
    }
    const server = createServer({ cert: input.cert, key: input.key, minVersion: 'TLSv1.2' });
    const listener: Listener = { server, sockets: new Set(), port: 0, fingerprint: cert.fingerprint256, stable };
    server.on('connection', socket => { listener.sockets.add(socket); socket.once('close', () => listener.sockets.delete(socket)); });
    const dispatch = getRequestListener(request => {
      const g = this.select(listener, request.headers.get('host') ?? undefined);
      return g ? this.dispatch(g, request) : error('public_authority_mismatch', 421);
    });
    server.on('request', (req, res) => {
      if (req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length !== 1) {
        res.writeHead(421, { 'cache-control': 'no-store' }); res.end(); return;
      }
      const g = this.select(listener, req.headers.host);
      if (g && !g.sockets.has(req.socket)) { g.sockets.add(req.socket); req.socket.once('close', () => g.sockets.delete(req.socket)); }
      void dispatch(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      const g = this.select(listener, req.headers.host);
      if (!g || !this.isActive(g) || req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length !== 1 ||
          !/^\/api\/connections\/[^/?]+\/websocket\/proxy$/.test(req.url ?? '')) { socket.destroy(); return; }
      g.sockets.add(socket); socket.once('close', () => g.sockets.delete(socket));
      for (const key of Object.keys(req.headers)) if (key === 'forwarded' || key.startsWith('x-forwarded-') || key.startsWith('cf-')) delete req.headers[key];
      requestOrigin.run(this.context(g), () => g.upgrade.emit('upgrade', req, socket, head));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(saved?.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      listener.port = (server.address() as import('node:net').AddressInfo).port;
      if (this.stopped) throw Error('Sharing stopped');
      if (stable) {
        if (!hasMetadata) {
          // Exclusive creation also preserves a file introduced while listen() was pending.
          try { fs.writeFileSync(file, JSON.stringify({ version: 1, port: listener.port, fingerprint256: cert.fingerprint256 }), { mode: 0o600, flag: 'wx' }); }
          catch { throw recoveryError(); }
        }
        this.stableListener = listener;
      }
      return listener;
    } catch (e) { this.closeListener(listener); throw e; }
  }
  private async prepare(input: any) {
    if (this.staged || this.preparing) throw Error('A sharing generation is already pending');
    if (this.active && (this.active.mode !== 'stable' || input.mode !== 'stable' || !this.active.verified)) throw Error('Retire the active generation before switching or restarting Instant Link');
    if (!['instant', 'stable'].includes(input.mode)) throw Error('Invalid sharing mode');
    this.preparing = true; const epoch = this.epoch;
    try {
      const listener = await this.openListener(input);
      if (this.stopped || epoch !== this.epoch) { if (!listener.stable) this.closeListener(listener); throw Error('Sharing preparation cancelled'); }
      const g: Generation = { id: randomUUID(), mode: input.mode, listener, sockets: new Set(), controller: new AbortController(),
        stopUpgrade: () => {}, upgrade: undefined!, expires: Date.now() + 60_000, verified: false };
      this.attachUpgrade(g); this.staged = g;
      g.expiry = setTimeout(() => this.close(g), 60_000); g.expiry.unref();
      return { generation: g.id, ingressUrl: `https://127.0.0.1:${listener.port}`, fingerprint256: listener.fingerprint, expiresAt: g.expires };
    } finally { this.preparing = false; }
  }
  private context(g: Generation): PublicOrigin {
    return { url: g.origin!, generation: g.id, mode: g.mode, signal: g.controller.signal };
  }
  private isActive(g: Generation) { return this.active === g && g.verified && !g.controller.signal.aborted && this.ready(); }
  private async dispatch(g: Generation, request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!g.origin || request.headers.get('host') !== new URL(g.origin).host || url.host !== new URL(g.origin).host) return error('public_authority_mismatch', 421);
    if (!g.verified && g.challenge && !g.controller.signal.aborted && g.expires > Date.now()) {
      if (request.method === 'GET' && url.pathname === PROBE_PATH && url.search === `?challenge=${g.challenge}`) {
        if (g.mode === 'stable') g.proofRequestSeen = true;
        return new Response(g.response, { headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' } });
      }
      return error('public_ingress_not_verified', 503);
    }
    if (this.active === g && !g.verified) return error('public_ingress_not_verified', 503);
    if (!this.isActive(g)) return error('public_generation_retired', 410);
    const p = url.pathname;
    // The proxy target is data for the authorized proxy handler, not a local route.
    const guardPath = p.match(/^\/proxy\/[^/]+/)?.[0] ?? p;
    // Deny private paths before SPA fallback, including aliases with encoded separators.
    let decoded: string;
    try { decoded = decodeURIComponent(guardPath); } catch { return error('invalid_path', 400); }
    if (/%(?:2f|5c|25)/i.test(guardPath) || guardPath.includes('\\') || /\/\//.test(guardPath) ||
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
  private closeListener(listener: Listener) {
    for (const socket of listener.sockets) socket.destroy();
    listener.server.close();
  }
  private close(g: Generation) {
    if (this.active === g) this.active = undefined;
    if (this.staged === g) this.staged = undefined;
    this.clearProof(g); g.controller.abort(); g.stopUpgrade();
    for (const socket of g.sockets) socket.destroy();
    if (!g.listener.stable) this.closeListener(g.listener);
    if (g.origin) {
      const binding = `${g.origin}#${g.id}`;
      run('DELETE FROM sessions WHERE origin_key = ?', binding);
      run('DELETE FROM oauth_codes WHERE origin_key = ?', binding);
      run('DELETE FROM api_tokens WHERE origin_key = ?', binding);
      run('UPDATE connect_flows SET expires_at = 0 WHERE origin_key = ?', binding);
      accessChanged();
    }
  }
  /** Emergency Stop fences queued work and invalidates every candidate, without disabling a later Start. */
  retireAll() {
    this.epoch++;
    for (const g of [this.staged, this.active]) if (g) this.close(g);
    return this.status();
  }
  stop() {
    this.stopped = true; this.retireAll();
    if (this.stableListener) this.closeListener(this.stableListener);
  }
}

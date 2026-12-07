import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import { attachOwnerConsoleChannel, isOwnerConsoleAsset, type OwnerConsoleDispatch } from './owner-console.ts';

export const desktopOwnerConsoleProofPath = '/api/owner-console/desktop-proof';
const handoffTtlMs = 120_000;

function secret() {
  return randomBytes(32).toString('base64url');
}

export function desktopOwnerConsole(dispatch: OwnerConsoleDispatch, serveWeb: RequestListener) {
  const windows = new Map<string, () => void>();
  let retired = false;

  async function open() {
    if (retired || windows.size >= 8) throw new Error('Owner console unavailable');
    const windowId = secret();
    const challenge = secret();
    const expiresAt = Date.now() + handoffTtlMs;
    let origin = '';
    let detach: (() => void) | undefined;
    let acceptedBinding: string | undefined;
    let pending: { binding: string; accept(): void; reject(): void; verifyAdmission(): void } | undefined;

    const server = createServer((request, response) => {
      if (!origin || request.headers.host !== new URL(origin).host ||
          request.headers['sec-fetch-site'] === 'cross-site') {
        response.writeHead(403).end();
        return;
      }
      if (request.url === desktopOwnerConsoleProofPath && request.method === 'POST') {
        response.setHeader('cache-control', 'no-store');
        const proof = request.headers['x-switchboard-owner-proof'];
        const binding = request.headers['x-switchboard-owner-binding'];
        if (request.headers.origin !== origin || request.headers['sec-fetch-site'] !== 'same-origin' ||
            typeof proof !== 'string' || Buffer.byteLength(proof) !== challenge.length ||
            !timingSafeEqual(Buffer.from(proof), Buffer.from(challenge))) {
          response.writeHead(403).end();
          return;
        }
        if (acceptedBinding && binding === acceptedBinding) {
          response.once('finish', close);
          response.writeHead(403).end();
          return;
        }
        if (acceptedBinding || Date.now() >= expiresAt || !pending || binding !== pending.binding) {
          response.writeHead(403).end();
          return;
        }
        try { pending.verifyAdmission(); }
        catch {
          response.once('finish', close);
          response.writeHead(403).end();
          return;
        }
        acceptedBinding = pending.binding;
        clearTimeout(timeout);
        pending.accept();
        response.writeHead(204).end();
        return;
      }
      if ((request.method === 'GET' || request.method === 'HEAD') && isOwnerConsoleAsset(request.url)) {
        response.setHeader('content-security-policy', "frame-ancestors 'none'");
        response.setHeader('referrer-policy', 'no-referrer');
        serveWeb(request, response);
        return;
      }
      response.writeHead(404).end();
    });
    function close() {
      if (!windows.delete(windowId)) return;
      clearTimeout(timeout);
      pending?.reject();
      detach?.();
      server.closeAllConnections();
      server.close();
    }
    const timeout = setTimeout(close, handoffTtlMs);
    windows.set(windowId, close);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!windows.has(windowId) || !address || typeof address === 'string') throw new Error('Owner console unavailable');
      origin = `http://127.0.0.1:${address.port}`;
      detach = attachOwnerConsoleChannel(server, origin, dispatch, {
        authorize(signal, notify, verifyAdmission) {
          if (acceptedBinding || pending || signal.aborted || Date.now() >= expiresAt) throw new Error('Owner console unavailable');
          return new Promise<void>((resolve, reject) => {
            const binding = secret();
            function clear() {
              pending = undefined;
              signal.removeEventListener('abort', abort);
            }
            function abort() {
              clear();
              reject(new Error('Owner console unavailable'));
            }
            pending = { binding, verifyAdmission, accept() { clear(); resolve(); }, reject: abort };
            signal.addEventListener('abort', abort, { once: true });
            notify(binding);
          });
        },
        onSessionClosed: close,
      });
      return { windowId, origin, challenge, expiresAt };
    } catch (error) {
      close();
      throw error;
    }
  }

  return {
    open,
    get available() { return !retired; },
    close(windowId: string) { windows.get(windowId)?.(); },
    retire() {
      retired = true;
      for (const close of windows.values()) close();
    },
  };
}

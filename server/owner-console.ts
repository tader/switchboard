import { createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { chmod, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { type Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { onAccessChange } from './access-events.ts';
import { loginAllowed, loginFailed, loginSucceeded } from './auth.ts';
import { one } from './db.ts';
import { requestOrigin } from './request-origin.ts';
import { checkLogin, getUser } from './users.ts';

export const ownerConsoleOrigin = 'http://127.0.0.1:18770';
export const ownerConsoleChannelPath = '/api/owner-console/channel';
const loginTimeout = 60_000;
const sessionTimeout = 15 * 60_000;

export interface OwnerConsoleAuthority {
  readonly userId: string;
  readonly signal: AbortSignal;
  /** Call again at the commit boundary after asynchronous preparation. */
  assertActive(): void;
}

export type OwnerConsoleDispatch = (authority: OwnerConsoleAuthority, operation: string, input: unknown) => Promise<unknown>;

type OwnerConsoleErrorCode = 'invalid_request' | 'invalid_handle' | 'operation_unavailable' | 'setup_unavailable' |
  'draft_expired' | 'draft_limit' | 'listing_limit';

export class OwnerConsoleError extends Error {
  readonly code: OwnerConsoleErrorCode;
  constructor(code: OwnerConsoleErrorCode) {
    super(code);
    this.code = code;
  }
}

function privateLoginGeneration(userId: string): string | undefined {
  return one<{ private_login_generation: string }>(
    'SELECT private_login_generation FROM users WHERE id = ? AND password_hash IS NOT NULL AND disabled = 0 AND COALESCE(peer_shadow, 0) = 0 AND role = ?',
    userId, 'admin',
  )?.private_login_generation;
}

function readPublicKey(value: unknown): KeyObject {
  if (typeof value !== 'string' || value.length > 200 || !/^[\w-]+$/.test(value)) throw new Error('Invalid key');
  const key = createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Invalid key');
  return key;
}

function challenge() {
  return randomBytes(32).toString('base64url');
}

interface DesktopAdmission {
  authorize(signal: AbortSignal, notify: (binding: string) => void, verifyAdmission: () => void): Promise<void>;
  onSessionClosed(): void;
}

/** Attach only to an OS-authorized private acceptor. Ordinary ingress never calls this. */
export function attachOwnerConsoleChannel(server: Server, origin: string, dispatch: OwnerConsoleDispatch, desktop?: DesktopAdmission) {
  const host = new URL(origin).host;
  const channels = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (request.url !== ownerConsoleChannelPath || request.headers.host !== host ||
        request.headers.origin !== origin || requestOrigin.getStore() || channels.clients.size >= 16) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    channels.handleUpgrade(request, socket, head, channel => channels.emit('connection', channel));
  };
  server.on('upgrade', upgrade);
  channels.on('connection', channel => {
    const controller = new AbortController();
    const close = () => {
      controller.abort();
      channel.terminate();
    };
    let deadline = Date.now() + loginTimeout;
    let alive = true;
    let admitted = false;
    let busy = false;
    let login: { userId: string; generation: string; key: KeyObject } | undefined;
    let nonce = challenge();

    const assertActive = () => {
      if (controller.signal.aborted || channel.readyState !== WebSocket.OPEN || Date.now() >= deadline ||
          !login || privateLoginGeneration(login.userId) !== login.generation) {
        close();
        throw new Error('Private session lost');
      }
    };
    const heartbeat = setInterval(() => {
      if (!alive || Date.now() >= deadline) { close(); return; }
      if (login) {
        try { assertActive(); } catch { return; }
      }
      alive = false;
      channel.ping();
    }, 5_000);
    channel.on('pong', () => { alive = true; });
    const unsubscribe = onAccessChange(() => {
      if (login && privateLoginGeneration(login.userId) !== login.generation) close();
    });
    channel.once('close', () => {
      unsubscribe();
      controller.abort();
      clearInterval(heartbeat);
      if (admitted) desktop?.onSessionClosed();
    });
    channel.on('error', close);
    const send = (message: object) => {
      if (channel.readyState === WebSocket.OPEN) channel.send(JSON.stringify(message));
    };
    send({ type: 'challenge', nonce });

    channel.on('message', async (raw, binary) => {
      if (busy || binary || Date.now() >= deadline) { close(); return; }
      busy = true;
      const usedNonce = nonce;
      nonce = challenge();
      try {
        const message = JSON.parse(raw.toString());
        if (!login) {
          if (message.type !== 'login' || typeof message.username !== 'string' ||
              typeof message.password !== 'string' || message.username.length > 128 ||
              message.password.length > 4096) { close(); return; }
          const key = readPublicKey(message.publicKey);
          if (!matchesSignature(key, origin, usedNonce, 'login', message.payload, message.signature) ||
              message.payload !== message.username) { close(); return; }
          const throttle = 'owner-console|' + message.username.trim().toLowerCase();
          if (!loginAllowed(throttle)) { close(); return; }
          const user = checkLogin(message.username, message.password);
          const generation = user && privateLoginGeneration(user.id);
          if (!user || generation === undefined) {
            loginFailed(throttle);
            send({ type: 'error', code: 'sign_in_failed', nonce });
            return;
          }
          loginSucceeded(throttle);
          login = { userId: user.id, generation, key };
          if (desktop) {
            try {
              await desktop.authorize(controller.signal, binding => send({ type: 'desktop_proof_required', binding }), assertActive);
              admitted = true;
              assertActive();
            } catch {
              if (admitted) desktop.onSessionClosed();
              close();
              return;
            }
          }
          deadline = Date.now() + sessionTimeout;
          send({ type: 'signed_in', user: getUser(user.id), nonce });
          return;
        }

        assertActive();
        const { operation, payload, signature } = message;
        if (message.type !== 'call' || typeof operation !== 'string' || !/^[a-z][a-zA-Z]{0,63}$/.test(operation) ||
            !matchesSignature(login.key, origin, usedNonce, operation, payload, signature)) { close(); return; }
        if (operation === 'logout') { close(); return; }
        const authority: OwnerConsoleAuthority = Object.freeze({ userId: login.userId, signal: controller.signal, assertActive });
        const result = await dispatch(authority, operation, JSON.parse(payload));
        assertActive();
        send({ type: 'result', result, nonce });
      } catch (error) {
        send({ type: 'error', code: error instanceof OwnerConsoleError ? error.code : 'request_failed', nonce });
      } finally {
        busy = false;
      }
    });
  });
  return () => {
    server.off('upgrade', upgrade);
    for (const channel of channels.clients) channel.terminate();
    channels.close();
  };
}

/** Start the headless acceptor inside a directory accessible only to the service/SSH UID. */
export async function listenForOwnerConsole(socketPath: string, dispatch: OwnerConsoleDispatch, serveWeb: RequestListener) {
  const uid = process.getuid?.();
  const directory = path.dirname(socketPath);
  const stat = await lstat(directory);
  if (uid === undefined || !path.isAbsolute(socketPath) || await realpath(directory) !== directory ||
      !stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error('Owner console requires a private socket directory owned by the service user');
  }
  for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
    const ancestor = await lstat(parent);
    if (!ancestor.isDirectory() || (ancestor.uid !== 0 && ancestor.uid !== uid) ||
        ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) {
      throw new Error('Owner console socket has an untrusted ancestor');
    }
    if (parent === path.dirname(parent)) break;
  }
  const server = createServer((request, response) => {
    if (request.headers.host !== new URL(ownerConsoleOrigin).host ||
        request.headers['sec-fetch-site'] === 'cross-site' ||
        (request.method !== 'GET' && request.method !== 'HEAD') ||
        !isOwnerConsoleAsset(request.url)) {
      response.writeHead(404).end();
      return;
    }
    serveWeb(request, response);
  });
  const detach = attachOwnerConsoleChannel(server, ownerConsoleOrigin, dispatch);
  const stop = () => {
    detach();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o600);
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}

export function isOwnerConsoleAsset(url: string | undefined) {
  return /^\/(?:assets\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)?(?:\?.*)?$/.test(url ?? '');
}

function matchesSignature(key: KeyObject, origin: string, nonce: string, operation: string, payload: unknown, signature: unknown) {
  if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature)) return false;
  const signed = JSON.stringify([origin, nonce, operation, payload]);
  return verify('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
}

import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

export async function beginDesktopOwnerLogin(window: { origin: string; challenge: string }, cookie?: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const socket = new WebSocket(window.origin.replace('http:', 'ws:') + '/api/owner-console/channel', {
    origin: window.origin, headers: cookie ? { cookie } : undefined,
  });
  const frame = async () => JSON.parse((await once(socket, 'message'))[0].toString());
  const signature = (nonce: string, operation: string, payload: string) => sign('sha256',
    Buffer.from(JSON.stringify([window.origin, nonce, operation, payload])),
    { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');

  try {
    const { nonce } = await frame();
    const username = 'admin';
    assert.equal(typeof nonce, 'string');
    socket.send(JSON.stringify({
      type: 'login', username, password: 'fixture-password', payload: username,
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      signature: signature(nonce, 'login', username),
    }));
    const required = await frame();
    assert.equal(required.type, 'desktop_proof_required');
    function prove(overrides: Record<string, string> = {}) {
      return fetch(window.origin + '/api/owner-console/desktop-proof', {
        method: 'POST',
        headers: {
          origin: window.origin, 'sec-fetch-site': 'same-origin',
          'x-switchboard-owner-binding': required.binding, 'x-switchboard-owner-proof': window.challenge,
          ...overrides,
        },
      });
    }
    function call(nonce: string, operation: string) {
      const payload = '{}';
      socket.send(JSON.stringify({ type: 'call', operation, payload, signature: signature(nonce, operation, payload) }));
      return frame();
    }
    return { socket, frame, prove, call };
  } catch (error) {
    socket.terminate();
    throw error;
  }
}

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert, Button, FormField, Input } from '../components/ui';

interface DesktopProof {
  postMessage(binding: string): Promise<unknown>;
}

export function desktopProofHandler(): DesktopProof | undefined {
  const view = window as Window & { webkit?: { messageHandlers?: { switchboardOwnerProof?: DesktopProof } } };
  return window.top === window ? view.webkit?.messageHandlers?.switchboardOwnerProof : undefined;
}

function base64url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function sign(key: CryptoKey, nonce: string, operation: string, payload: string) {
  const input = new TextEncoder().encode(JSON.stringify([location.origin, nonce, operation, payload]));
  return base64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, input));
}

type Phase = 'connecting' | 'login' | 'signing-in' | 'checking' | 'ready' | 'disconnected';

interface Connection {
  login(username: string, password: string): void;
  logout(): void;
}

export function PrivateConsole({ proof }: { proof: DesktopProof }) {
  const [phase, setPhase] = useState<Phase>('connecting');
  const [error, setError] = useState('');
  const [providerReady, setProviderReady] = useState(false);
  const channel = useRef<Connection>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const target = new URL('/api/owner-console/channel', location.origin);
    target.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(target);
    let nonce = '';
    let current: Phase = 'connecting';
    let mounted = true;
    const keys = crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);

    const transition = (next: Phase) => {
      current = next;
      if (mounted) setPhase(next);
    };
    const close = () => { socket.close(); transition('disconnected'); };
    const call = async (operation: string) => {
      const payload = '{}';
      const signature = await sign((await keys).privateKey, nonce, operation, payload);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'call', operation, payload, signature }));
    };

    let events = Promise.resolve();
    socket.onmessage = event => {
      events = events.then(async () => {
        if (!mounted || current === 'disconnected') return;
        const frame = JSON.parse(event.data);
        if (typeof frame.nonce === 'string') nonce = frame.nonce;
        if (current === 'connecting' && frame.type === 'challenge' && nonce) transition('login');
        else if (current === 'signing-in' && frame.type === 'error' && frame.code === 'sign_in_failed' && nonce) {
          setError('Sign-in failed. Check your administrator username and password.');
          transition('login');
        } else if (current === 'signing-in' && frame.type === 'desktop_proof_required' && typeof frame.binding === 'string') {
          if (await proof.postMessage(frame.binding) !== true) close();
        } else if (current === 'signing-in' && frame.type === 'signed_in' && nonce) {
          transition('checking');
          await call('status');
        } else if (current === 'checking' && frame.type === 'result' && typeof frame.result?.providerReady === 'boolean') {
          setProviderReady(frame.result.providerReady);
          transition('ready');
        } else close();
      }).catch(close);
    };
    socket.onclose = () => transition('disconnected');
    socket.onerror = close;
    window.addEventListener('pagehide', close);
    channel.current = {
      async login(username, password) {
        if (current !== 'login' || socket.readyState !== WebSocket.OPEN) return;
        transition('signing-in');
        setError('');
        try {
          const key = await keys;
          const publicKey = base64url(await crypto.subtle.exportKey('spki', key.publicKey));
          const signature = await sign(key.privateKey, nonce, 'login', username);
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'login', username, password, publicKey, payload: username, signature }));
          }
        } catch { close(); }
      },
      logout() {
        if (current === 'ready') void call('logout').catch(close);
      },
    };
    return () => {
      mounted = false;
      channel.current = null;
      window.removeEventListener('pagehide', close);
      socket.close();
    };
  }, [proof]);

  useEffect(() => {
    if (phase === 'disconnected' || phase === 'ready') heading.current?.focus();
  }, [phase]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = form.elements.namedItem('password');
    if (password instanceof HTMLInputElement) password.value = '';
    channel.current?.login(String(data.get('username') ?? ''), String(data.get('password') ?? ''));
  }

  return <main className="mx-auto max-w-md space-y-4 p-5 pt-12">
    <h1 tabIndex={-1} ref={heading} className="text-xl font-semibold">
      {phase === 'disconnected' ? 'Private console disconnected' : 'Switchboard Private Console'}
    </h1>
    {phase === 'disconnected' && <p>Close this window, then reopen the private console from the Switchboard menu and sign in again.</p>}
    {phase === 'connecting' && <p role="status">Connecting…</p>}
    {(phase === 'login' || phase === 'signing-in') && <form className="space-y-4" onSubmit={submit}>
      <FormField label="Administrator username" htmlFor="private-username">
        <Input id="private-username" name="username" required maxLength={128} autoComplete="username" />
      </FormField>
      <FormField label="Password" htmlFor="private-password">
        <Input id="private-password" name="password" type="password" required maxLength={4096} autoComplete="current-password" />
      </FormField>
      {error && <div role="alert"><Alert>{error}</Alert></div>}
      <Button type="submit" disabled={phase === 'signing-in'}>{phase === 'signing-in' ? 'Signing in…' : 'Sign in'}</Button>
    </form>}
    {phase === 'checking' && <p role="status">Checking provider availability…</p>}
    {phase === 'ready' && <>
      <p role="status">{providerReady ? 'Signed in to the private console.' : 'Signed in. Folder management is unavailable in this runtime.'}</p>
      <Button onClick={() => channel.current?.logout()}>Sign out</Button>
    </>}
  </main>;
}

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AuthenticationBrowserDiagnostics, AuthenticationBrowserFailure } from './plugins/api.ts';
class AdapterError extends Error { browserFailure?: Readonly<AuthenticationBrowserDiagnostics>; code: string; status: number; constructor(code: string, message: string, status: number) { super(message); this.code = code; this.status = status; } }
const exitSignals = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGSYS', 'SIGTERM', 'SIGTRAP', 'SIGXCPU', 'SIGXFSZ', 'SIGBREAK']);
const children = new Set<import('node:child_process').ChildProcess>();
process.once('exit', () => { for (const child of children) child.kill('SIGTERM'); });

export async function findBrowser(configured?: string, family?: string) {
  const candidates = configured ? [configured] : [
    ...(process.platform === 'win32' ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(root => [`${root}/Microsoft/Edge/Application/msedge.exe`, `${root}/Google/Chrome/Application/chrome.exe`]) : []),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  if (!configured && family === 'chrome') candidates.sort((a, b) => Number(/edge/i.test(a)) - Number(/edge/i.test(b)));
  for (const file of candidates) {
    if (await fs.access(file, fs.constants.X_OK).then(() => true, () => false)) return file;
  }
  throw new AdapterError('browser_missing', 'Install Chrome or Edge, or set browserPath to its executable.', 503);
}

// Chrome's private pipe avoids an unauthenticated remote-debugging TCP listener.
export class CDP {
  pending = new Map<number, any>(); listeners = new Set<(event: any) => void>();
  nextId = 0; buffer: Buffer = Buffer.alloc(0); closed = false;
  child: any; exit: Promise<unknown>; private closing?: Promise<void>;
  // failure resolves (never rejects) so consumers can attach after termination.
  failure: Promise<AuthenticationBrowserFailure>; private terminal?: AdapterError; private finishFailure!: (error: AuthenticationBrowserFailure) => void;
  private readyState = false; private readiness?: Promise<void>;
  private pipeDeadline?: ReturnType<typeof setTimeout>;
  private managedOwner: boolean;
  private shutdownRequested = false;
  constructor(executable: string, profile: string, { headless = false, extraArgs = [] as string[], spawnProcess = spawn } = {}) {
    this.managedOwner = spawnProcess === spawn;
    this.failure = new Promise(resolve => { this.finishFailure = resolve; });
    this.pending = new Map();
    this.listeners = new Set();
    this.nextId = 0;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    const args = [
      // Edge's compatibility relaunch discards inherited private pipe handles.
      ...(process.platform === 'win32' && executable.toLowerCase().endsWith('msedge.exe') ? ['--edge-skip-compat-layer-relaunch'] : []),
      `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run',
      '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-background-networking', '--disable-component-update',
      ...(headless ? ['--headless=new'] : []), ...extraArgs, 'about:blank',
    ];
    this.child = spawnProcess === spawn
      ? spawn(process.execPath, [fileURLToPath(new URL('./authentication-browser-host.js', import.meta.url)), executable, ...args], { stdio: process.platform === 'win32' ? ['pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ipc'] : ['ignore', 'ignore', 'ignore', 'pipe', 'pipe', 'ipc'] })
      : spawnProcess(executable, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    if (process.platform === 'win32' && spawnProcess === spawn) { this.child.stdio[3] = this.child.stdin; this.child.stdio[4] = this.child.stdout; }
    children.add(this.child);
    this.child.once('exit', () => children.delete(this.child));
    this.child.once('error', () => children.delete(this.child));
    this.exit = new Promise(resolve => { this.child.once('exit', resolve); this.child.once('error', resolve); });
    this.child.on('message', (message: any) => {
      if (message?.type !== 'browser-lifecycle') return;
      if (message.event === 'spawn-error') this.fail('browser_start_failed');
      else if (message.event === 'control-error') this.fail('browser_control_failed');
      else if (message.event === 'exit') this.fail(message.code === 0 && !message.signal ? 'browser_closed' : 'browser_exited', message.code, message.signal);
    });
    this.child.on('error', () => this.fail('browser_start_failed'));
    // IPC EOF follows the final lifecycle message on the same channel. Process
    // exit alone can arrive before that message has been read.
    if (spawnProcess === spawn) this.child.on('disconnect', () => this.fail('browser_control_failed'));
    else this.child.on('exit', (code: number | null, signal: string | null) => this.fail(code === 0 && !signal ? 'browser_closed' : 'browser_exited', code, signal));
    this.child.stdio[3].on('error', () => this.pipeFailed());
    this.child.stdio[4].on('error', () => this.pipeFailed());
    this.child.stdio[4].on('end', () => this.pipeFailed());
    this.child.stdio[4].on('data', (chunk: Buffer) => {
      if (this.closed) return;
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let end;
      while ((end = this.buffer.indexOf(0)) !== -1) {
        const raw = this.buffer.subarray(0, end).toString();
        this.buffer = this.buffer.subarray(end + 1);
        let message;
        try { message = JSON.parse(raw); } catch { continue; }
        if (message.method) {
          for (const listener of this.listeners) listener(message);
          continue;
        }
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        clearTimeout(waiter.timer);
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new AdapterError('browser_error', 'Authentication browser command failed.', 502));
        else {
          if (waiter.method === 'Browser.getVersion') this.readyState = true;
          waiter.resolve(message.result);
        }
      }
      if (this.buffer.length > 8 * 1024 * 1024) this.fail('browser_control_failed');
    });
  }

  private pipeFailed() {
    if (this.closed || this.pipeDeadline) return;
    // Browsers can close CDP before finishing profile writes and exiting. Wait
    // for the owner's exit record before treating a surviving process as loss
    // of control; the grace period remains bounded for event-only operations.
    this.pipeDeadline = setTimeout(() => this.fail('browser_control_failed'), 5000);
  }

  private fail(code: string, exitCode: unknown = null, signal: unknown = null) {
    if (this.terminal) return;
    if (!this.readyState) code = 'browser_start_failed';
    const messages: Record<string, string> = {
      browser_start_failed: 'Could not start the authentication browser. Close any windows using this profile and try again.',
      browser_closed: 'Authentication browser closed. Try again to sign in.',
      browser_exited: 'Authentication browser stopped unexpectedly. Try again.',
      browser_control_failed: 'Lost contact with the authentication browser. Try again.',
    };
    this.terminal = new AdapterError(code, messages[code], 503);
    this.terminal.browserFailure = Object.freeze({
      exitCode: typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode >= -2147483648 && exitCode <= 4294967295 ? exitCode : null,
      signal: typeof signal === 'string' && exitSignals.has(signal) ? signal : null,
      ready: this.readyState,
      expectedShutdown: this.shutdownRequested,
    });
    this.closed = true;
    clearTimeout(this.pipeDeadline);
    this.finishFailure(this.terminal);
    if (code !== 'browser_closed') this.stopOwner();
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(this.terminal);
    }
    this.pending.clear();
  }

  ready(): Promise<void> {
    return this.readiness ??= this.call('Browser.getVersion', {}, undefined, process.platform === 'win32' ? 60_000 : 20_000)
      .then(() => { if (this.terminal) throw this.terminal; })
      .catch(() => { this.fail('browser_start_failed'); throw this.terminal; });
  }

  subscribe(listener: (event: any) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  call(method: string, params: any = {}, sessionId?: string, timeout = 20_000): Promise<any> {
    if (this.closed) return Promise.reject(this.terminal);
    if (method === 'Browser.close') this.shutdownRequested = true;
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AdapterError('browser_timeout', `${method} timed out.`, 504));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0'); }
      catch { this.pipeFailed(); }
    });
  }

  async page(url: string, browserContextId?: string) {
    await this.ready();
    const { targetId } = await this.call('Target.createTarget', { url, ...(browserContextId ? { browserContextId } : {}) });
    const { sessionId } = await this.call('Target.attachToTarget', { targetId, flatten: true });
    return new Page(this, sessionId, targetId);
  }

  close(): Promise<void> { return this.closing ??= this.closeProcess(); }
  private stopOwner() {
    this.shutdownRequested = true;
    if (this.managedOwner && this.child.connected) {
      // IPC works on Windows too; SIGTERM there can kill the owner outright.
      this.child.send({ type: 'browser-stop' }, () => {});
    }
  }

  private async closeProcess() {
    this.shutdownRequested = true;
    if (this.managedOwner) {
      if (!this.closed) {
        await this.call('Browser.close', {}, undefined, 2000).catch(() => {});
        // Allow a healthy browser to flush its profile before owner escalation.
        let grace: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([this.exit, new Promise(resolve => { grace = setTimeout(resolve, 2000); })]); }
        finally { clearTimeout(grace); }
      }
      this.stopOwner();
      // Only the owner terminates the browser. It escalates after two seconds
      // and exits after reaping it; killing the owner early can orphan Chrome.
      // IPC disconnection also requests shutdown inside the owner.
      await this.exit;
    } else if (this.child.exitCode === null) {
      // A directly injected child has no owner to perform escalation.
      if (!this.closed) await this.call('Browser.close', {}, undefined, 2000).catch(() => {});
      const timer = setTimeout(() => this.child.kill('SIGTERM'), 2000);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.exit, new Promise(resolve => { deadline = setTimeout(resolve, 3000); })]);
      clearTimeout(timer);
      clearTimeout(deadline);
      if (this.child.exitCode === null) { this.child.kill('SIGKILL'); await this.exit; }
    }
    this.fail('browser_closed');
    this.listeners.clear();
  }
}

export class Page {
  cdp: CDP; sessionId: string; targetId: string;
  constructor(cdp: CDP, sessionId: string, targetId: string) { this.cdp = cdp; this.sessionId = sessionId; this.targetId = targetId; }
  call(method: string, params?: any, timeout?: number) { return this.cdp.call(method, params, this.sessionId, timeout); }
}

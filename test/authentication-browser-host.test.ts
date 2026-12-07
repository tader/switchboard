import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const host = fileURLToPath(new URL('../server/authentication-browser-host.js', import.meta.url));
test('browser owner reaps a TERM-resistant browser after its parent is hard-killed', { timeout: 15000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-owner-'));
  const ready = path.join(dir, 'ready');
  const fixture = path.join(dir, 'browser.mjs');
  await fs.writeFile(fixture, `import fs from 'node:fs';process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[2],String(process.pid));setInterval(()=>{},1000);`);
  const source = `const {spawn}=await import('node:child_process');const child=spawn(process.execPath,${JSON.stringify([host, process.execPath, fixture, ready])},{stdio:['pipe','pipe','ignore','pipe','pipe','ipc']});child.on('exit',()=>process.exit());setInterval(()=>{},1000);`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore' });
  let browserPid: number | undefined;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    for (let i = 0; i < 100; i++) {
      try { browserPid = Number(await fs.readFile(ready, 'utf8')); break; } catch {}
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(browserPid, 'browser started');
    const exited = once(parent, 'exit'); parent.kill('SIGKILL'); await exited;
    const started = Date.now();
    while (alive(browserPid) && Date.now() - started < 6000) await new Promise(r => setTimeout(r, 50));
    assert.equal(alive(browserPid), false, 'owner must kill and reap the browser even when TERM is ignored');
  } finally {
    parent.kill('SIGKILL');
    if (browserPid && alive(browserPid)) process.kill(browserPid, 'SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  }
});

for (const outcome of ['spawn-error', 'exit', 'signal'] as const) {
  test(`browser owner forwards ${outcome} over IPC before exiting`, { timeout: 10000, skip: outcome === 'signal' && process.platform === 'win32' }, async () => {
    const missing = path.join(os.tmpdir(), 'missing-browser-executable', 'browser');
    const args = outcome === 'spawn-error' ? [missing] : [process.execPath, '-e', outcome === 'exit' ? 'process.exit(23)' : "process.kill(process.pid, 'SIGTERM')"];
    const owner = spawn(process.execPath, [host, ...args], { stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe', 'ipc'] });
    const messages: any[] = [];
    owner.on('message', message => messages.push(message));
    const [code] = await once(owner, 'exit');
    assert.equal(code, outcome === 'spawn-error' ? 1 : 0);
    assert.deepEqual(messages, [{ type: 'browser-lifecycle', event: outcome === 'spawn-error' ? outcome : 'exit', ...(outcome === 'spawn-error' ? {} : { code: outcome === 'exit' ? 23 : null, signal: outcome === 'signal' ? 'SIGTERM' : null }) }]);
  });
}

test('IPC shutdown reaps the owned browser before owner exit and allows the same profile to restart', { timeout: 15000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-stop-'));
  const pidFile = path.join(dir, 'pid');
  const fixture = path.join(dir, 'browser.mjs');
  await fs.writeFile(fixture, `import fs from 'node:fs';
    const file = process.argv[2];
    try { process.kill(Number(fs.readFileSync(file, 'utf8')), 0); process.exit(42); } catch {}
    process.on('SIGTERM', () => {});
    fs.writeFileSync(file, String(process.pid)); setInterval(() => {}, 1000);`);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const start = () => spawn(process.execPath, [host, process.execPath, fixture, pidFile], { stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe', 'ipc'] });
  let owner = start(), pid: number | undefined;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      for (let i = 0; i < 100; i++) {
        try {
          const next = Number(await fs.readFile(pidFile, 'utf8'));
          if (Number.isSafeInteger(next) && next > 0 && next !== pid) {
            pid = next;
            break;
          }
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(pid && alive(pid), 'browser started on the original disposable profile');
      const exited = once(owner, 'exit');
      owner.send({ type: 'browser-stop' });
      await exited;
      assert.equal(alive(pid), false, 'owner exit is the reaping acknowledgement');
      if (attempt === 0) owner = start();
    }
  } finally {
    if (owner.connected) owner.disconnect();
    if (owner.exitCode === null && owner.signalCode === null) await once(owner, 'exit');
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  }
});

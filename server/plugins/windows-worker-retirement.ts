import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const bootContext = /^[0-9a-f]{64}$/;
const filetime = /^[1-9][0-9]{0,18}$/;
let currentIdentity: string | undefined;

function probe(previous?: { pid: number; boot: string; created: string }) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot)) return;
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const script = readFileSync(new URL('./windows-worker-retirement.ps1', import.meta.url), 'utf8');
    return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: {
        ...process.env,
        SWITCHBOARD_PROCESS_PROBE_SELF: String(process.pid),
        SWITCHBOARD_PROCESS_PROBE_PREVIOUS: previous ? String(previous.pid) : '',
        SWITCHBOARD_PROCESS_PROBE_BOOT: previous?.boot ?? '',
        SWITCHBOARD_PROCESS_PROBE_CREATED: previous?.created ?? '',
      },
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { /* No comparable Windows process evidence. */ }
}

export function windowsWorkerProcessIdentity() {
  if (currentIdentity) return currentIdentity;
  const output = probe();
  const match = output && /^([0-9a-f]{64}) ([1-9][0-9]{0,18})$/.exec(output);
  if (match) {
    currentIdentity = JSON.stringify({ platform: 'win32', format: 2, pid: process.pid, boot: match[1], created: match[2] });
  }
  return currentIdentity;
}

export function windowsWorkerProcessRetired(value: string) {
  try {
    const previous = JSON.parse(value);
    if (previous?.platform !== 'win32' || previous.format !== 2 ||
        !Number.isSafeInteger(previous.pid) || previous.pid < 1 || previous.pid > 0xffffffff ||
        previous.pid === process.pid || typeof previous.boot !== 'string' || !bootContext.test(previous.boot) ||
        typeof previous.created !== 'string' || !filetime.test(previous.created)) return false;
    return probe(previous) === 'retired';
  } catch { return false; }
}

import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { windowsWorkerProcessIdentity } from './windows-worker-retirement.ts';

function linuxContext() {
  if (process.platform !== 'linux') return;
  try {
    if (readlinkSync('/proc/self') !== String(process.pid)) return;
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const namespace = readlinkSync('/proc/self/ns/pid');
    const timeNamespace = readlinkSync('/proc/self/ns/time');
    if (/^time:\[\d+\]$/.test(timeNamespace) && /^[0-9a-f-]{36}$/.test(boot) && /^pid:\[\d+\]$/.test(namespace)) return { boot, namespace, timeNamespace };
  } catch { /* No comparable process namespace. */ }
}

function startTime(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  // The executable name can contain spaces and closing parentheses.
  const tick = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  if (!/^(0|[1-9]\d*)$/.test(tick ?? '')) throw Error('Process start time unavailable');
  return tick;
}

function darwinBootSession() {
  if (process.platform !== 'darwin') return;
  try {
    const boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(boot)) return boot.toLowerCase();
  } catch { /* No comparable boot session. */ }
}

function processAbsent(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

export function workerProcessIdentity() {
  if (process.platform === 'win32') return windowsWorkerProcessIdentity();
  if (process.platform === 'darwin') {
    const boot = darwinBootSession();
    return boot && JSON.stringify({ platform: 'darwin', boot, pid: process.pid });
  }
  const context = linuxContext();
  if (!context) return;
  try { return JSON.stringify({ ...context, pid: process.pid, start: startTime(process.pid) }); }
  catch { return; }
}

export function workerProcessRetired(value: string) {
  // Dismount can release file sharing state while the original core lives.
  // Leave the fence until a separate process-lifetime check is available.
  if (process.platform === 'win32') return false;
  if (process.platform === 'darwin') {
    const boot = darwinBootSession();
    if (!boot) return false;
    try {
      const previous = JSON.parse(value);
      // Darwin's kernel reports ESRCH for absence and EPERM for a live but
      // inaccessible process. A present or recycled PID keeps the fence.
      return previous?.platform === 'darwin' && previous.boot === boot &&
        Number.isSafeInteger(previous.pid) && previous.pid > 0 && processAbsent(previous.pid);
    } catch { return false; }
  }
  const context = linuxContext();
  if (!context) return false;
  try {
    const previous = JSON.parse(value);
    if (previous?.boot !== context.boot || previous.namespace !== context.namespace ||
        previous.timeNamespace !== context.timeNamespace ||
        !Number.isSafeInteger(previous.pid) || previous.pid < 1 ||
        typeof previous.start !== 'string' || !/^(0|[1-9]\d*)$/.test(previous.start)) return false;
    try {
      return startTime(previous.pid) !== previous.start;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      // procfs can hide live processes. Distinguish absence from visibility denial.
      return processAbsent(previous.pid);
    }
  } catch { return false; }
}

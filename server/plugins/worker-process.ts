import { readFileSync, readlinkSync } from 'node:fs';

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
  if (!/^\d+$/.test(tick ?? '')) throw Error('Process start time unavailable');
  return tick;
}

export function workerProcessIdentity() {
  const context = linuxContext();
  if (!context) return;
  try { return JSON.stringify({ ...context, pid: process.pid, start: startTime(process.pid) }); }
  catch { return; }
}

export function workerProcessRetired(value: string) {
  const context = linuxContext();
  if (!context) return false;
  try {
    const previous = JSON.parse(value);
    if (previous?.boot !== context.boot || previous.namespace !== context.namespace ||
        previous.timeNamespace !== context.timeNamespace ||
        !Number.isSafeInteger(previous.pid) || previous.pid < 1 || !/^\d+$/.test(previous.start)) return false;
    try {
      return startTime(previous.pid) !== previous.start;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      // procfs can hide live processes. Distinguish absence from visibility denial.
      try { process.kill(previous.pid, 0); return false; }
      catch (probe) { return (probe as NodeJS.ErrnoException).code === 'ESRCH'; }
    }
  } catch { return false; }
}

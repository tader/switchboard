import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, statSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

// UV_FS_O_EXLOCK from libuv's Windows header. Node does not export the
// constant itself. Verify the sharing denial before issuing any evidence.
const exclusiveSharing = 0x10000000;
const tokenPattern = /^[a-f0-9]{64}$/;
const uintPattern = /^[1-9][0-9]{0,29}$/;
let currentIdentity: string | undefined;

function proofDirectory(create: boolean) {
  const data = realpathSync.native(config.dataDir);
  const root = path.parse(data).root;
  const systemRoot = process.env.SystemRoot;
  if (!/^[a-z]:\\$/i.test(root) || !systemRoot || !/^[a-z]:\\/i.test(systemRoot)) return;
  const dir = path.join(data, 'worker-process-proofs');
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) return;

  // A disconnected remote share can release server-side opens while the
  // publishing process still exists. Restrict proof files to fixed NTFS.
  const powerShell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const fixedNtfs = execFileSync(powerShell, ['-NoProfile', '-NonInteractive', '-Command',
    "$d = [IO.DriveInfo]::new($env:SWITCHBOARD_PROOF_DRIVE); if ($d.DriveType -eq 'Fixed' -and $d.DriveFormat -eq 'NTFS') { 'ntfs' }"],
  { env: { ...process.env, SWITCHBOARD_PROOF_DRIVE: root }, encoding: 'utf8', windowsHide: true,
    timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (fixedNtfs !== 'ntfs') return;
  const device = statSync(root, { bigint: true }).dev;
  if (device <= 0n || statSync(dir, { bigint: true }).dev !== device) return;
  return { dir, device };
}

function fileIdentity(file: BigIntStats, device: bigint) {
  if (!file.isFile() || file.nlink !== 1n || file.dev !== device || file.ino <= 0n ||
      file.birthtimeNs <= 0n || file.size !== 64n) return;
  return { device: String(file.dev), inode: String(file.ino), created: String(file.birthtimeNs) };
}

function confirmsExclusiveSharing(file: string) {
  try {
    const probe = openSync(file, constants.O_RDONLY | exclusiveSharing);
    closeSync(probe);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EBUSY';
  }
}

export function windowsWorkerProcessIdentity() {
  if (currentIdentity) return currentIdentity;
  let descriptor: number | undefined;
  try {
    const directory = proofDirectory(true);
    if (!directory) return;
    const id = randomBytes(32).toString('hex');
    const token = randomBytes(32).toString('hex');
    const file = path.join(directory.dir, id);
    descriptor = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | exclusiveSharing, 0o600);
    writeFileSync(descriptor, token);
    fsyncSync(descriptor);
    const evidence = fileIdentity(fstatSync(descriptor, { bigint: true }), directory.device);
    if (!evidence || !confirmsExclusiveSharing(file)) return;
    currentIdentity = JSON.stringify({ platform: 'win32', format: 1, pid: process.pid, id, token, ...evidence });
    // The main process owns this descriptor until OS teardown. It is never
    // passed to workers or closed by plugin reload, disposal, or shutdown.
    descriptor = undefined;
    return currentIdentity;
  } catch { /* No comparable Windows process evidence. */ }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

export function windowsWorkerProcessRetired(value: string) {
  let descriptor: number | undefined;
  try {
    const previous = JSON.parse(value);
    if (previous?.platform !== 'win32' || previous.format !== 1 ||
        !Number.isSafeInteger(previous.pid) || previous.pid < 1 ||
        typeof previous.id !== 'string' || !tokenPattern.test(previous.id) ||
        typeof previous.token !== 'string' || !tokenPattern.test(previous.token) ||
        ![previous.device, previous.inode, previous.created].every(field =>
          typeof field === 'string' && uintPattern.test(field))) return false;
    const directory = proofDirectory(false);
    if (!directory) return false;
    const file = path.join(directory.dir, previous.id);
    if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) return false;
    // Opening the exact file succeeds only after all conflicting Windows
    // handles are gone. No PID lookup or absence inference is involved.
    descriptor = openSync(file, constants.O_RDONLY | exclusiveSharing);
    const evidence = fileIdentity(fstatSync(descriptor, { bigint: true }), directory.device);
    if (!evidence || evidence.device !== previous.device || evidence.inode !== previous.inode ||
        evidence.created !== previous.created) return false;
    const bytes = Buffer.alloc(64);
    return readSync(descriptor, bytes, 0, bytes.length, 0) === bytes.length &&
      bytes.equals(Buffer.from(previous.token, 'ascii'));
  } catch { return false; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

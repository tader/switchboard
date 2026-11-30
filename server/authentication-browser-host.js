// A separate owner survives a hard-killed Switchboard process long enough to reap
// its browser. IPC disconnect is the lifetime signal; CDP remains on private pipes.
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
const [executable, ...args] = process.argv.slice(2);
// Windows CRT pipe descriptors must be created by the immediate launcher.
// Relay through this owner's private stdin/stdout instead of re-inheriting fd 3/4.
const windows = process.platform === 'win32';
const browser = spawn(executable, args, { stdio: windows ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'ignore', 3, 4] });
if (windows) {
  process.stdin.on('error', controlFailure);
  process.stdin.on('end', controlFailure);
  process.stdout.on('error', controlFailure);
  process.stdin.pipe(browser.stdio[3]);
  browser.stdio[4].pipe(process.stdout);
  browser.stdio[3].on('error', controlFailure);
  browser.stdio[4].on('error', controlFailure);
  browser.stdio[4].on('end', () => {
    // The process exit record wins when EOF is part of normal shutdown.
    pipeDeadline = setTimeout(controlFailure, 5000);
  });
} else {
  // Only the browser should retain these inherited handles. Keeping the owner's
  // copies open hides EOF when a live browser loses its control channel.
  closeSync(3); closeSync(4);
}

let stopping = false;
let deadline;
let pipeDeadline;
function stop() {
  if (stopping) return;
  stopping = true;
  browser.kill('SIGTERM');
  deadline = setTimeout(() => browser.kill('SIGKILL'), 2000);
}
process.on('message', message => { if (message?.type === 'browser-stop') stop(); });
process.on('disconnect', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
// Flush the lifecycle record before the owner exits. Never forward browser
// stderr, executable paths or profile data over this channel.
function report(event, done) {
  if (process.connected) process.send({ type: 'browser-lifecycle', ...event }, () => done?.());
  else done?.();
}
function controlFailure() { report({ event: 'control-error' }); stop(); }
browser.on('error', () => report({ event: 'spawn-error' }, () => process.exit(1)));
browser.on('exit', (code, signal) => {
  clearTimeout(deadline);
  clearTimeout(pipeDeadline);
  report({ event: 'exit', code, signal }, () => process.exit(0));
});
if (!process.connected) stop();

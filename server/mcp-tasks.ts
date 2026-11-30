import { decrypt, encrypt, randomToken } from './crypto.ts';
import { one, run } from './db.ts';
import { HttpError } from './http.ts';
import { onAccessChange } from './access-events.ts';
import type { WebSocketAccess } from './websocket-access.ts';

const TTL_MS = 15 * 60_000;
const MAX_PAYLOAD_BYTES = 1100 * 1024;
// Reserve a full payload per row, retaining at most 64 MiB after encryption.
const MAX_ROWS = Math.floor(64 * 1024 * 1024 / (MAX_PAYLOAD_BYTES * 1.4));
const MAX_ACTIVE = 16;
const MAX_PER_PRINCIPAL = 4;
const MAX_ROWS_PER_PRINCIPAL = 12;

export const TASK_EXTENSIONS = { 'io.modelcontextprotocol/tasks': {} };
export const taskCreationEnabled = process.env.SWITCHBOARD_MCP_TASKS === '1';

type TaskStatus = 'working' | 'completed' | 'failed' | 'cancelled';
interface Task {
  id: string;
  status: TaskStatus;
  created_at: number;
  updated_at: number;
  expires_at: number;
  connection_id: string;
  payload: string | null;
}

const workers = new Map<string, { controller: AbortController; access: WebSocketAccess; connectionId: string }>();
let timer: ReturnType<typeof setInterval> | undefined;
const shutdown = Symbol('Shutdown');
let unsubscribe: (() => void) | undefined;

function sweep() {
  run('DELETE FROM mcp_tasks WHERE expires_at <= ?', Date.now());
  for (const { access, connectionId, controller } of workers.values()) {
    try { access.check(connectionId); } catch { controller.abort(); }
  }
}

export function startMcpTasks() {
  sweep();
  run("UPDATE mcp_tasks SET status = 'failed', updated_at = ?, payload = ? WHERE status = 'working'",
    Date.now(), encrypt({ code: -32603, message: 'Task interrupted by a Switchboard restart' }));
  timer = setInterval(sweep, 5000).unref();
  unsubscribe = onAccessChange(sweep);
}

export function stopMcpTasks() {
  clearInterval(timer);
  unsubscribe?.();
  for (const { controller } of workers.values()) controller.abort(shutdown);
}

function taskView(task: Task) {
  return {
    taskId: task.id, status: task.status,
    createdAt: new Date(task.created_at).toISOString(),
    lastUpdatedAt: new Date(task.updated_at).toISOString(),
    ttlMs: TTL_MS, pollIntervalMs: 1000,
  };
}

function finish(id: string, status: Exclude<TaskStatus, 'working'>, value?: unknown) {
  run("UPDATE mcp_tasks SET status = ?, updated_at = ?, payload = ? WHERE id = ? AND status = 'working' AND expires_at > ?",
    status, Date.now(), value === undefined ? null : encrypt(value), id, Date.now());
}

export function createMcpTask(
  access: WebSocketAccess, connectionId: string, operation: string, execute: (signal: AbortSignal) => Promise<object>,
) {
  access.check(connectionId);
  const created = Date.now();
  const task: Task = {
    id: randomToken(24), status: 'working', created_at: created, updated_at: created,
    expires_at: created + TTL_MS, connection_id: connectionId, payload: null,
  };
  const admitted = run(`INSERT INTO mcp_tasks (id, user_id, principal, connection_id, operation, status, created_at, updated_at, expires_at)
    SELECT ?, ?, ?, ?, ?, 'working', ?, ?, ?
    WHERE (SELECT COUNT(*) FROM mcp_tasks WHERE expires_at > ?) < ?
      AND (SELECT COUNT(*) FROM mcp_tasks WHERE expires_at > ? AND status = 'working') < ?
      AND (SELECT COUNT(*) FROM mcp_tasks WHERE expires_at > ? AND user_id = ? AND principal = ?) < ?
      AND (SELECT COUNT(*) FROM mcp_tasks WHERE expires_at > ? AND user_id = ? AND principal = ? AND status = 'working') < ?`,
  task.id, access.user.id, access.principal, connectionId, operation, created, created, task.expires_at,
  created, MAX_ROWS, created, MAX_ACTIVE, created, access.user.id, access.principal, MAX_ROWS_PER_PRINCIPAL,
  created, access.user.id, access.principal, MAX_PER_PRINCIPAL);
  if (!admitted.changes) throw new HttpError(429, 'MCP task quota reached');

  const controller = new AbortController();
  workers.set(task.id, { controller, access, connectionId });
  setImmediate(async () => {
    try {
      controller.signal.throwIfAborted();
      access.check(connectionId);
      const result = await execute(controller.signal);
      controller.signal.throwIfAborted();
      access.check(connectionId);
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_PAYLOAD_BYTES) throw new Error('Task result exceeded retention limit');
      finish(task.id, 'completed', result);
    } catch {
      try {
        if (controller.signal.reason === shutdown) return; // Startup recovery will report the interruption.
        if (controller.signal.aborted) finish(task.id, 'cancelled');
        else finish(task.id, 'failed', { code: -32603, message: 'Task execution failed' });
      } catch {
        console.error('Could not persist MCP task terminal state', task.id);
      }
    } finally {
      workers.delete(task.id);
    }
  });
  return { resultType: 'task', ...taskView(task) };
}

export function ownedMcpTask(access: WebSocketAccess, id: unknown) {
  if (typeof id !== 'string' || !/^[\w-]{32}$/.test(id)) return;
  const task = one<Task>('SELECT * FROM mcp_tasks WHERE id = ? AND user_id = ? AND principal = ? AND expires_at > ?',
    id, access.user.id, access.principal, Date.now());
  if (!task) return;
  try { access.check(task.connection_id); } catch { return; }
  return task;
}

export function readMcpTask(task: Task) {
  const view = taskView(task);
  if (task.status === 'completed') return { ...view, result: decrypt(task.payload) };
  if (task.status === 'failed') return { ...view, error: decrypt(task.payload) };
  return view;
}

export function cancelMcpTask(task: Task) {
  const updated = run("UPDATE mcp_tasks SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status = 'working' AND cancel_requested = 0",
    Date.now(), task.id);
  if (updated.changes) workers.get(task.id)?.controller.abort();
}

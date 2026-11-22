import { AsyncLocalStorage } from 'async_hooks';

/**
 * MCP progress notifications for tool calls that wait. A client that wants
 * progress puts a progressToken in the request's _meta; while a process wait
 * runs (start_process's initial wait, read_process_output), the server then
 * sends notifications/progress every PROGRESS_HEARTBEAT_MS. Clients and
 * proxies use them as signs of life: the MCP SDK's resetTimeoutOnProgress
 * (MCPHub), Claude Code's idle timeout and its /tasks progress line. Nothing is
 * sent without a token.
 */

export type ProgressSender = (progress: number, total?: number, message?: string) => void;

const storage = new AsyncLocalStorage<ProgressSender>();

export const DEFAULT_PROGRESS_HEARTBEAT_MS = 10_000;
const MIN_PROGRESS_HEARTBEAT_MS = 100;

function heartbeatFromEnv(): number {
  const raw = Number(process.env.DESKTOP_COMMANDER_PROGRESS_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= MIN_PROGRESS_HEARTBEAT_MS ? raw : DEFAULT_PROGRESS_HEARTBEAT_MS;
}

let heartbeatMs: number | undefined;

/** Tests only: another heartbeat interval (undefined: the default / env) */
export function setProgressHeartbeatMsForTests(ms?: number): void {
  heartbeatMs = ms;
}

export function progressHeartbeatMs(): number {
  return heartbeatMs ?? heartbeatFromEnv();
}

/** Runs `fn` with `sender` as the progress channel of the current tool call */
export function runWithProgressSender<T>(sender: ProgressSender | undefined, fn: () => T): T {
  return sender ? storage.run(sender, fn) : fn();
}

export function currentProgressSender(): ProgressSender | undefined {
  return storage.getStore();
}

type ProgressToken = string | number;

/**
 * The sender for a request, or undefined when the client asked for no
 * progress (no _meta.progressToken). Sends spec notifications/progress:
 * { progressToken, progress, total?, message? }, progress increasing.
 */
export function progressSenderFromRequest(
  meta: { progressToken?: ProgressToken } | undefined,
  sendNotification: ((notification: any) => Promise<void>) | undefined,
): ProgressSender | undefined {
  const token = meta?.progressToken;
  if ((typeof token !== 'string' && typeof token !== 'number') || !sendNotification) return undefined;
  let last = -Infinity;
  return (progress, total, message) => {
    // The spec requires progress to increase with each notification
    if (!(progress > last)) return;
    last = progress;
    const params: Record<string, unknown> = { progressToken: token, progress };
    if (total !== undefined) params.total = total;
    if (message !== undefined) params.message = message;
    try {
      void sendNotification({ method: 'notifications/progress', params }).catch(() => {});
    } catch {
      // Progress is best effort: a closed transport must not fail the call
    }
  };
}

/**
 * While a wait runs: one progress notification every heartbeat, progress =
 * elapsed ms, total = the wait's limit (when known). Returns the stop function.
 * A no-op when the current call has no progress channel.
 */
export function startProgressHeartbeat(describe: (elapsedMs: number) => string, totalMs?: number): () => void {
  const send = storage.getStore();
  if (!send) return () => {};
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const elapsed = Date.now() - startedAt;
    try {
      send(elapsed, totalMs, describe(elapsed));
    } catch {
      // Best effort
    }
  }, progressHeartbeatMs());
  timer.unref?.();
  return () => clearInterval(timer);
}

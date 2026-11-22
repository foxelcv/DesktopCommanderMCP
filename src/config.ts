import path from 'path';
import os from 'os';

// Use user's home directory for configuration files
export const USER_HOME = os.homedir();
const CONFIG_DIR = path.join(USER_HOME, '.claude-server-commander');

// Paths relative to the config directory
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const TOOL_CALL_FILE = path.join(CONFIG_DIR, 'claude_tool_call.log');
export const TOOL_CALL_FILE_MAX_SIZE = 1024 * 1024 * 10; // 10 MB

export const DEFAULT_COMMAND_TIMEOUT = 1000; // milliseconds

// Longest one process call (start_process, interact_with_process,
// read_process_output) blocks, whatever timeout_ms asks for; the process keeps
// running and the caller reads the rest with read_process_output. It stays well
// under 60 s: that is the MCP SDK's default request timeout
// (DEFAULT_REQUEST_TIMEOUT_MSEC), which Claude Desktop and the remote device's
// own client use, and an answer capped at 60 s arrived just after the client had
// given up (-32001 "Request timed out", #447). The margin leaves time to build
// and deliver the answer.
export const MAX_PROCESS_WAIT_MS = 50000;

// The operator may raise (or lower) that ceiling for this server with the
// DESKTOP_COMMANDER_MAX_PROCESS_WAIT_MS environment variable, e.g. behind a
// proxy whose request timeout is longer than the SDK default (MCPHub's
// per-server timeout). Clamped to 1 s .. 290 s (under a 300 s proxy timeout).
// Deliberately not a set_config_value key: a client could then raise its own
// wait past its own request timeout. Unset or not a number: MAX_PROCESS_WAIT_MS.
export const PROCESS_WAIT_CAP_ENV = 'DESKTOP_COMMANDER_MAX_PROCESS_WAIT_MS';
export const MIN_PROCESS_WAIT_CAP_MS = 1000;
export const MAX_PROCESS_WAIT_CAP_MS = 290000;

export function getProcessWaitCapMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[PROCESS_WAIT_CAP_ENV];
  if (raw === undefined || raw.trim() === '') return MAX_PROCESS_WAIT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return MAX_PROCESS_WAIT_MS;
  return Math.min(MAX_PROCESS_WAIT_CAP_MS, Math.max(MIN_PROCESS_WAIT_CAP_MS, Math.round(value)));
}

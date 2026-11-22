/**
 * The per-call process wait ceiling stays MAX_PROCESS_WAIT_MS (50 s) unless
 * the operator sets DESKTOP_COMMANDER_MAX_PROCESS_WAIT_MS for the server
 * (clamped to 1 s .. 290 s; not a number: the default). It is still not a
 * set_config_value key (see test-process-wait-config.js). Checked in-process
 * and through the real server over stdio with a small value.
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MAX_PROCESS_WAIT_MS, getProcessWaitCapMs, PROCESS_WAIT_CAP_ENV } from '../dist/config.js';
import { getProcessWaitLimit } from '../dist/terminal-manager.js';
import { runIfMain } from './helpers/run-if-main.js';
import { closeClient } from './helpers/close-client.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const textOf = (result) => result.content?.find((block) => block.type === 'text')?.text ?? '';

function units() {
  assert.strictEqual(PROCESS_WAIT_CAP_ENV, 'DESKTOP_COMMANDER_MAX_PROCESS_WAIT_MS');
  assert.strictEqual(MAX_PROCESS_WAIT_MS, 50000, 'the default is unchanged');
  const cap = (v) => getProcessWaitCapMs(v === undefined ? {} : { [PROCESS_WAIT_CAP_ENV]: v });
  assert.strictEqual(cap(undefined), 50000);
  assert.strictEqual(cap(''), 50000);
  assert.strictEqual(cap('abc'), 50000);
  assert.strictEqual(cap('120000'), 120000);
  assert.strictEqual(cap('999999'), 290000, 'clamped to 290 s');
  assert.strictEqual(cap('10'), 1000, 'clamped to 1 s');
  const saved = process.env[PROCESS_WAIT_CAP_ENV];
  try {
    delete process.env[PROCESS_WAIT_CAP_ENV];
    assert.deepStrictEqual(getProcessWaitLimit(500000), { waitMs: 50000, capMs: 50000, capped: true });
    process.env[PROCESS_WAIT_CAP_ENV] = '120000';
    assert.deepStrictEqual(getProcessWaitLimit(500000), { waitMs: 120000, capMs: 120000, capped: true });
    assert.deepStrictEqual(getProcessWaitLimit(60000), { waitMs: 60000, capMs: 120000, capped: false });
  } finally {
    if (saved === undefined) delete process.env[PROCESS_WAIT_CAP_ENV]; else process.env[PROCESS_WAIT_CAP_ENV] = saved;
  }
  console.log('✓ units: default 50000; env 120000 used; clamped to 1000..290000; junk ignored');
}

async function overStdio() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cap-env-')));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PROJECT_ROOT, 'dist/index.js'), '--no-onboarding'],
    cwd: PROJECT_ROOT,
    stderr: 'pipe',
    env: { ...process.env, [PROCESS_WAIT_CAP_ENV]: '1500' },
  });
  const client = new Client({ name: 'cap-env-test', version: '1.0.0' }, { capabilities: {} });
  let pid;
  try {
    await client.connect(transport, { timeout: 30_000 });
    const started = await client.callTool({ name: 'start_process', arguments: { command: 'node -e "setTimeout(()=>{},20000)"', timeout_ms: 300, cwd: dir } });
    pid = Number(textOf(started).match(/PID (\d+)/)?.[1]);
    assert(pid, textOf(started));
    const t0 = Date.now();
    const text = textOf(await client.callTool({ name: 'read_process_output', arguments: { pid, timeout_ms: 8000, wait_until: 'exit' } }));
    const took = Date.now() - t0;
    assert.match(text, /capped=true\(cap=1500\) reason=timeout until=exit/, text);
    assert(took < 6000, `the wait stopped at the configured 1.5 s: ${took}ms`);
  } finally {
    if (pid) await client.callTool({ name: 'force_terminate', arguments: { pid } }).catch(() => {});
    await closeClient(client);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  console.log('✓ over MCP stdio: DESKTOP_COMMANDER_MAX_PROCESS_WAIT_MS=1500 caps the wait at 1.5 s');
}

export default async function runTests() {
  units();
  await overStdio();
  return true;
}

runIfMain(import.meta.url, runTests);

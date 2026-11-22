/**
 * Progress notifications while a process wait runs: spec
 * notifications/progress ({ progressToken, progress, total, message }) every
 * heartbeat, only when the request carries a progressToken. In-process with a
 * short heartbeat, then through the real server over stdio with an SDK
 * client's onprogress (DESKTOP_COMMANDER_PROGRESS_INTERVAL_MS shortens it).
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startProcess, readProcessOutput, forceTerminate } from '../dist/tools/improved-process-tools.js';
import { runWithProgressSender, progressSenderFromRequest, setProgressHeartbeatMsForTests, startProgressHeartbeat, DEFAULT_PROGRESS_HEARTBEAT_MS } from '../dist/utils/tool-progress.js';
import { runIfMain } from './helpers/run-if-main.js';
import { closeClient } from './helpers/close-client.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const textOf = (result) => result.content?.find((block) => block.type === 'text')?.text ?? '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function senderShape() {
  const sent = [];
  const sender = progressSenderFromRequest({ progressToken: 'tok-1' }, async (n) => { sent.push(n); });
  sender(100, 5000, 'a');
  sender(100, 5000, 'same progress is dropped');
  sender(50, 5000, 'lower progress is dropped');
  sender(200);
  assert.deepStrictEqual(sent, [
    { method: 'notifications/progress', params: { progressToken: 'tok-1', progress: 100, total: 5000, message: 'a' } },
    { method: 'notifications/progress', params: { progressToken: 'tok-1', progress: 200 } },
  ]);
  assert.strictEqual(progressSenderFromRequest({}, async () => {}), undefined, 'no token: no sender');
  assert.strictEqual(progressSenderFromRequest(undefined, async () => {}), undefined);
  assert.strictEqual(DEFAULT_PROGRESS_HEARTBEAT_MS, 10000);
  // A failing transport doesn't throw into the wait
  const failing = progressSenderFromRequest({ progressToken: 7 }, async () => { throw new Error('closed'); });
  failing(1);
  // Without a sender the heartbeat is a no-op
  startProgressHeartbeat(() => 'x')();
  console.log('✓ sender: spec fields, increasing progress only, no token no sender, transport errors swallowed');
}

async function inProcess(dir) {
  setProgressHeartbeatMsForTests(150);
  const started = await startProcess({ command: 'node -e "setTimeout(()=>console.log(\'end\'),1500)"', timeout_ms: 200, cwd: dir }, 200);
  const pid = started.structuredContent?.pid;
  try {
    const got = [];
    const text = textOf(await runWithProgressSender((progress, total, message) => got.push({ progress, total, message }),
      () => readProcessOutput({ pid, timeout_ms: 5000, wait_until: 'exit' }, 5000)));
    assert.match(text, /end/, text);
    assert(got.length >= 4, `heartbeats during a ~1.3s wait at 150ms: ${got.length}`);
    for (let i = 1; i < got.length; i++) assert(got[i].progress > got[i - 1].progress, 'progress increases');
    assert.strictEqual(got[0].total, 5000);
    assert.match(got[0].message, new RegExp(`read_process_output pid=${pid}: waiting \\(exit\\), \\d+s of 5s`));
    const n = got.length;
    await sleep(500);
    assert.strictEqual(got.length, n, 'no heartbeat after the read returned');
  } finally {
    setProgressHeartbeatMsForTests(undefined);
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ in-process: heartbeats while read_process_output waits, increasing, stop when it returns');
}

async function overStdio(dir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PROJECT_ROOT, 'dist/index.js'), '--no-onboarding'],
    cwd: PROJECT_ROOT,
    stderr: 'pipe',
    env: { ...process.env, DESKTOP_COMMANDER_PROGRESS_INTERVAL_MS: '300' },
  });
  const client = new Client({ name: 'progress-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: 30_000 });
    const started = await client.callTool({ name: 'start_process', arguments: { command: 'node -e "setTimeout(()=>console.log(\'DONE\'),2500)"', timeout_ms: 300, cwd: dir } });
    const pid = Number(textOf(started).match(/PID (\d+)/)?.[1]);
    assert(pid, textOf(started));
    const progress = [];
    const final = await client.callTool(
      { name: 'read_process_output', arguments: { pid, timeout_ms: 10000, wait_until: 'exit' } },
      undefined,
      { onprogress: (p) => progress.push(p), timeout: 30_000 });
    assert.match(textOf(final), /DONE/, textOf(final));
    assert(progress.length >= 3, `the client got progress while the read waited: ${JSON.stringify(progress)}`);
    assert.strictEqual(typeof progress[0].progress, 'number');
    assert.strictEqual(progress[0].total, 10000);
    assert.match(progress[0].message, /read_process_output pid=\d+: waiting \(exit\)/);
    console.log(`  e.g. ${JSON.stringify(progress[0])}`);
    // No token, no notifications (and no protocol error)
    const plain = await client.callTool({ name: 'read_process_output', arguments: { pid, timeout_ms: 500 } });
    assert.notStrictEqual(plain.isError, true);
  } finally {
    await closeClient(client);
  }
  console.log('✓ over MCP stdio: onprogress receives spec progress notifications during wait_until=exit');
}

export default async function runTests() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-progress-')));
  try {
    await senderShape();
    await inProcess(dir);
    await overStdio(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return true;
}

runIfMain(import.meta.url, runTests);

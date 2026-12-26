/**
 * interact_with_process_lines: a pause between two lines (settle_ms) that the
 * wait ceiling cuts short ends the call before the next line.
 * Node's timers can fire up to 1 ms early, so at the end of such a pause the
 * clock may not have reached the ceiling yet, and the next line was still sent.
 */
import assert from 'node:assert';
import { test } from 'node:test';
import { startProcess, interactWithProcessLines, forceTerminate } from '../dist/tools/improved-process-tools.js';

const CAP_MS = 400;
const EARLY_MS = 20;

/** Makes the timers that wait for the ceiling fire early, far more than Node does, so that it shows every time. */
function fireLongTimersEarly(t) {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    realSetTimeout(callback, delay > CAP_MS / 2 && delay <= CAP_MS ? delay - EARLY_MS : delay, ...args));
}

async function startSilentProcess(t) {
  const started = await startProcess({
    command: 'node -e "process.stdin.resume(); setTimeout(() => {}, 20000)"',
    timeout_ms: 500,
  });
  const pid = started.structuredContent?.pid;
  assert.ok(pid > 0, `start_process should start node, got: ${started.content[0].text}`);
  t.after(() => forceTerminate({ pid }));
  return pid;
}

const twoLines = [{ input: 'first', delay_after_ms: 0 }, { input: 'second', delay_after_ms: 0 }];

test('a pause the wait ceiling cuts short stops the call before the next line, even when its timer fires early', async (t) => {
  const pid = await startSilentProcess(t);
  fireLongTimersEarly(t);
  const answer = await interactWithProcessLines({ pid, settle_ms: 5000, lines: twoLines }, CAP_MS);
  const text = answer.content[0].text;
  assert.match(text, /Sent 1\/2 lines/, `the second line must not be sent: ${text}`);
  assert.match(text, /Stopped before line 2: this call reached its 400ms wait ceiling/);
});

test('a pause that fits under the wait ceiling still sends the next line', async (t) => {
  const pid = await startSilentProcess(t);
  const answer = await interactWithProcessLines({ pid, settle_ms: 50, lines: twoLines }, 10000);
  assert.match(answer.content[0].text, /✅ Sent 2\/2 lines/);
});

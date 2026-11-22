/**
 * Orphaned descendants and the inherited-handle hint. A command that starts a
 * process which outlives its parent (Start-Process -NoNewWindow
 * -RedirectStandardOutput under *>, start /b, `cmd &` inside $(...)) leaves
 * the shell alone, idle and not exited: it waits on a pipe the detached
 * process inherited. The status block lists processes that were started
 * under the session but left its tree (orphans), and hints at the inherited
 * handle. Hints only: nothing is terminated.
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startProcess, readProcessOutput, forceTerminate } from '../dist/tools/improved-process-tools.js';
import { findOrphans, shellsOnlyIdle, formatOrphanLine } from '../dist/utils/process-activity.js';
import { runIfMain } from './helpers/run-if-main.js';

const textOf = (result) => result.content?.find((block) => block.type === 'text')?.text ?? '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function units() {
  const p = (pid, ppid, name, cpuMs = 0) => ({ pid, ppid, name, cpuMs });
  const shell = p(10, 1, 'pwsh.exe');
  // inner pwsh 11 (seen earlier) exited; ping 12 now has a dead parent; ping's child 13 counts too
  const all = [shell, p(12, 11, 'PING.EXE'), p(13, 12, 'conhost.exe'), p(14, 99, 'unrelated.exe'), p(99, 1, 'explorer.exe')];
  const known = new Map([[10, 'pwsh.exe'], [11, 'pwsh.exe']]);
  assert.deepStrictEqual(findOrphans(all, [shell], known).map((x) => x.pid), [12, 13], 'children of a seen, exited parent');
  // A process seen in the tree whose parent is alive elsewhere (reparented) is an orphan by its own sighting
  const known2 = new Map([[10, 'pwsh.exe'], [14, 'unrelated.exe']]);
  assert.deepStrictEqual(findOrphans(all, [shell], known2).map((x) => x.pid), [14]);
  // A reused pid with another name is not
  const known3 = new Map([[10, 'pwsh.exe'], [14, 'node.exe']]);
  assert.deepStrictEqual(findOrphans(all, [shell], known3), []);
  assert.match(formatOrphanLine({ at: 0, rootPid: 10, processes: [shell], orphans: [all[1]] }), /^orphans: 1 started under this process, now outside its tree \(parent exited\): PING\.EXE 12 \(parent 11\)$/);
  assert.strictEqual(formatOrphanLine({ at: 0, rootPid: 10, processes: [shell], orphans: [] }), undefined);

  const s = (at, procs) => ({ at, rootPid: 10, processes: procs });
  assert.strictEqual(shellsOnlyIdle(s(0, [p(10, 1, 'sh', 100)]), s(2000, [p(10, 1, 'sh', 105)])), true, 'a shell alone, ~0 CPU');
  assert.strictEqual(shellsOnlyIdle(s(0, [p(10, 1, 'pwsh.exe', 100), p(11, 10, 'conhost.exe', 5)]), s(2000, [p(10, 1, 'pwsh.exe', 101), p(11, 10, 'conhost.exe', 5)])), true, 'shells and conhost, ~0 CPU');
  assert.strictEqual(shellsOnlyIdle(s(0, [p(10, 1, 'sh', 100)]), s(2000, [p(10, 1, 'sh', 900)])), false, 'busy');
  assert.strictEqual(shellsOnlyIdle(s(0, [p(10, 1, 'sh', 100), p(11, 10, 'sleep', 0)]), s(2000, [p(10, 1, 'sh', 100), p(11, 10, 'sleep', 0)])), false, 'a program child (sleep) is the expected wait');
  assert.strictEqual(shellsOnlyIdle(s(0, [p(10, 1, 'sh', 100)]), s(2000, [p(10, 1, 'sh', 100), p(12, 10, 'sh', 0)])), false, 'tree changed');
  assert.strictEqual(shellsOnlyIdle(s(0, [p(10, 1, 'sh', null)]), s(2000, [p(10, 1, 'sh', 1)])), false, 'unknown CPU');
  assert.strictEqual(shellsOnlyIdle(undefined, s(2000, [p(10, 1, 'sh', 1)])), false, 'one sample');
  console.log('✓ units: orphans by seen parent / own sighting, reused pid ignored; shells-only idle needs two samples, same tree, shells only, known low CPU');
}

/** The shell waits on a pipe a detached process holds: the hint names it, nothing is killed */
async function inheritedHandle(dir) {
  let command, shell, expectRuntimeMs;
  if (process.platform === 'win32') {
    // r5 repro: the outer pwsh's *> waits for the pipe ping inherited from the inner pwsh
    const child = path.join(dir, 'child.txt');
    const log = path.join(dir, 'outer.log');
    command = `pwsh -NoProfile -Command "Start-Process ping -ArgumentList '-n 12 127.0.0.1' -RedirectStandardOutput '${child}' -NoNewWindow; 'inner-started'" *> '${log}'`;
    shell = undefined;
    expectRuntimeMs = 11000;
  } else {
    // $(...) waits for EOF on a pipe the backgrounded sleep inherited
    command = `x=$(sh -c 'sleep 9 & echo inner'); echo "done $x"`;
    shell = '/bin/sh';
    expectRuntimeMs = 9000;
  }
  const started = await startProcess({ command, timeout_ms: 500, cwd: dir, ...(shell ? { shell } : {}) }, 500);
  const pid = started.structuredContent?.pid;
  assert(pid > 0, textOf(started));
  const t0 = Date.now();
  try {
    await sleep(1500);
    const texts = [];
    for (let i = 0; i < 3 && Date.now() - t0 < expectRuntimeMs - 3500; i++) {
      texts.push(textOf(await readProcessOutput({ pid, timeout_ms: 2500 }, 2500)));
      if (/runs only shells, which used no CPU/.test(texts.at(-1))) break;
    }
    const hinted = texts.find((t) => /runs only shells, which used no CPU/.test(t));
    assert(hinted, `the inherited-handle hint should appear while the shell waits:\n${texts.join('\n-----\n')}`);
    assert.match(hinted, /state=running/, hinted);
    assert.match(hinted, /inherited handle/, hinted);
    const orphans = hinted.match(/orphans: .*/)?.[0];
    console.log(`  (orphans line ${orphans ? `seen: ${orphans}` : 'not seen: the intermediate parent exited before a sample'})`);
    // Not killed: it ends on its own when the detached process ends
    const final = textOf(await readProcessOutput({ pid, timeout_ms: 15000, wait_until: 'exit' }, 15000));
    assert.match(final, /state=exited/, final);
    assert(Date.now() - t0 >= expectRuntimeMs - 2500, 'the shell waited for the detached process (not killed)');
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ a shell blocked on an inherited pipe: alone+idle hint while it waits, ends on its own (no kill)');
}

/** A shell with a working child gets no such hint */
async function busyChildNoHint(dir) {
  const command = 'node -e "const t=Date.now();while(Date.now()-t<6000){}"';
  const started = await startProcess({ command, timeout_ms: 300, cwd: dir }, 300);
  const pid = started.structuredContent?.pid;
  try {
    await sleep(1200);
    let text = '';
    for (let i = 0; i < 2; i++) text += textOf(await readProcessOutput({ pid, timeout_ms: 2000 }, 2000));
    assert(!/runs only shells, which used no CPU/.test(text), `a busy process gets no inherited-handle hint: ${text}`);
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ a busy process gets no inherited-handle hint');
}

export default async function runTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-orphan-'));
  try {
    units();
    await inheritedHandle(dir);
    await busyChildNoHint(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return true;
}

runIfMain(import.meta.url, runTests);

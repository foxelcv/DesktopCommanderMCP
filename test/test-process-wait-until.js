/**
 * read_process_output until_pattern / until_file / until_file_contains: the
 * wait ends when the condition holds (not at the first output), when the
 * process exits, or at the per-call limit (with a call-again hint). The
 * status block reports the condition on an until: line.
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startProcess, readProcessOutput, forceTerminate } from '../dist/tools/improved-process-tools.js';
import { runIfMain } from './helpers/run-if-main.js';

const textOf = (result) => result.content?.find((block) => block.type === 'text')?.text ?? '';
const q = (p) => JSON.stringify(p);

async function start(dir, source, extra = {}) {
  const script = path.join(dir, `s${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(script, source);
  const result = await startProcess({ command: `node ${q(script)}`, timeout_ms: 300, cwd: dir, ...extra }, 300);
  const pid = result.structuredContent?.pid;
  assert(pid > 0, textOf(result));
  return pid;
}

async function pattern(dir) {
  // Prints every 200ms; READY after ~1.5s
  const pid = await start(dir, `let i=0;const t=setInterval(()=>{i++;console.log(i===7?'server READY on 8080':'tick '+i);if(i>=12)clearInterval(t)},200)`);
  try {
    const t0 = Date.now();
    const text = textOf(await readProcessOutput({ pid, timeout_ms: 8000, until_pattern: 'READY on (\\d+)' }, 8000));
    const took = Date.now() - t0;
    assert.match(text, /server READY on 8080/, text);
    assert.match(text, /reason=pattern/, text);
    assert.match(text, /until: pattern=\/READY on \(\\d\+\)\/ matched=yes\(line \d+\)/, text);
    assert(took < 4000, `ended at the match, not at the first output or the timeout: ${took}ms`);
    assert(!/\btick 1\b/.test(text) || /tick 6/.test(text), 'the whole unread output is returned');
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ until_pattern: the wait ends at the match (not at the first output), reason=pattern, until: line');
}

async function patternAlreadyThere(dir) {
  const pid = await start(dir, `console.log('DONE early');setTimeout(()=>{},5000)`);
  try {
    await new Promise((r) => setTimeout(r, 800));
    const t0 = Date.now();
    const text = textOf(await readProcessOutput({ pid, timeout_ms: 5000, until_pattern: '^DONE' }, 5000));
    assert(Date.now() - t0 < 1500, 'output already unread matches at once');
    assert.match(text, /reason=pattern/, text);
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ until_pattern: output that arrived before the read (unread) matches at once');
}

async function timeoutAndCap(dir) {
  const pid = await start(dir, `setInterval(()=>console.log('noise'),100)`);
  try {
    const text = textOf(await readProcessOutput({ pid, timeout_ms: 5000, until_pattern: 'NEVER' }, 700));
    assert.match(text, /capped=true\(cap=700\) reason=timeout/, text);
    assert.match(text, /until: pattern=\/NEVER\/ matched=no/, text);
    assert.match(text, /\[hint\] The condition did not hold within this wait \(stopped at the per-call limit 700ms\)[^\n]*until_pattern="NEVER"/, text);
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ until_pattern: not matched within the limit: reason=timeout, matched=no, call-again hint with the same until_*');
}

async function exitEnds(dir) {
  const pid = await start(dir, `setTimeout(()=>{console.log('bye');process.exit(3)},600)`);
  const text = textOf(await readProcessOutput({ pid, timeout_ms: 8000, until_pattern: 'NEVER' }, 8000));
  assert.match(text, /reason=exit/, text);
  assert.match(text, /state=exited/, text);
  assert.match(text, /\[hint\] The process ended before the condition held/, text);
  console.log('✓ until_pattern: the exit ends the wait, with an ended-before hint');
}

async function file(dir) {
  const target = path.join(dir, 'result.json');
  const pid = await start(dir, `const fs=require('fs');setTimeout(()=>fs.writeFileSync(${q(target)},'{"status":"pending"}'),500);setTimeout(()=>fs.writeFileSync(${q(target)},'{"status":"done"}'),1600);setTimeout(()=>{},6000)`);
  try {
    const exists = textOf(await readProcessOutput({ pid, timeout_ms: 8000, until_file: 'result.json' }, 8000));
    assert.match(exists, /reason=file/, exists);
    assert.match(exists, /until: file=.*result\.json exists=yes/, exists);
    const t0 = Date.now();
    const done = textOf(await readProcessOutput({ pid, timeout_ms: 8000, until_file: target, until_file_contains: '"status":"done"' }, 8000));
    assert.match(done, /reason=file/, done);
    assert.match(done, /contains=\/"status":"done"\/ matched=yes/, done);
    assert(Date.now() - t0 < 4000, 'ends soon after the file has the text');
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ until_file / until_file_contains: relative to the cwd; ends when the file exists, then when it has the text');
}

async function errors(dir) {
  const pid = await start(dir, `setTimeout(()=>{},3000)`);
  try {
    const bad = await readProcessOutput({ pid, until_pattern: '(' }, 500);
    assert.strictEqual(bad.isError, true);
    assert.match(textOf(bad), /not a valid regular expression/);
    const noFile = await readProcessOutput({ pid, until_file_contains: 'x' }, 500);
    assert.strictEqual(noFile.isError, true);
    assert.match(textOf(noFile), /needs until_file/);
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ errors: invalid regex, until_file_contains without until_file');
}

async function defaultsUnchanged(dir) {
  const pid = await start(dir, `setTimeout(()=>console.log('first'),300);setTimeout(()=>console.log('second'),2500)`);
  try {
    const t0 = Date.now();
    const text = textOf(await readProcessOutput({ pid, timeout_ms: 5000 }, 5000));
    assert(Date.now() - t0 < 2000, 'without until_* a read still returns at the first output');
    assert(!text.includes('until:'), text);
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ without until_*: unchanged (returns at the first output, no until: line)');
}

export default async function runTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-until-'));
  try {
    await pattern(dir);
    await patternAlreadyThere(dir);
    await timeoutAndCap(dir);
    await exitEnds(dir);
    await file(dir);
    await errors(dir);
    await defaultsUnchanged(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return true;
}

runIfMain(import.meta.url, runTests);

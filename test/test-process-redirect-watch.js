/**
 * Redirect targets: a command that sends its output to a file (`> out.log`,
 * `*> run.log`, Tee-Object, -RedirectStandardOutput ...) prints nothing to its
 * pipes, so read_process_output's status block watches the file instead:
 * its size, growth since the previous read, its last lines, and a hint to
 * read the file instead of polling the empty output. Hints only.
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startProcess, readProcessOutput, forceTerminate } from '../dist/tools/improved-process-tools.js';
import { findRedirectTargets, expandTargetPath, inspectRedirectTarget } from '../dist/utils/redirect-targets.js';
import { runIfMain } from './helpers/run-if-main.js';

const textOf = (result) => result.content?.find((block) => block.type === 'text')?.text ?? '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const q = (p) => JSON.stringify(p);

function parsing() {
  const cwd = path.resolve(os.tmpdir(), 'rt-cwd');
  const env = { TEMP: path.resolve(os.tmpdir(), 'rt-temp') };
  const home = path.resolve(os.tmpdir(), 'rt-home');
  const o = { cwd, env, home };
  const r = (c) => findRedirectTargets(c, o);
  const at = (...p) => path.resolve(...p);
  assert.deepStrictEqual(r('node a.js > out.log 2>&1'), [at(cwd, 'out.log')]);
  assert.deepStrictEqual(r('echo hi>o.txt'), [at(cwd, 'o.txt')]);
  assert.deepStrictEqual(r('a >> b.log'), [at(cwd, 'b.log')]);
  assert.deepStrictEqual(r('x 2>> "err file.txt"'), [at(cwd, 'err file.txt')]);
  assert.deepStrictEqual(r('pwsh -c x *> $env:TEMP/r.log'), [at(env.TEMP, 'r.log')]);
  assert.deepStrictEqual(r('cmd /c x > %TEMP%/y.txt'), [at(env.TEMP, 'y.txt')]);
  assert.deepStrictEqual(r('x | Tee-Object -FilePath t.log'), [at(cwd, 't.log')]);
  assert.deepStrictEqual(r('x | Out-File -Encoding utf8 o2.txt'), [at(cwd, 'o2.txt')]);
  assert.deepStrictEqual(r('make | tee -a ~/b.log'), [at(home, 'b.log')]);
  // A nested -Command "...": its -RedirectStandardOutput counts, `$env: escaping stripped
  assert.deepStrictEqual(
    r("pwsh -Command \"Start-Process ping -RedirectStandardOutput `$env:TEMP/child.txt -NoNewWindow\" *> $env:TEMP/outer.log"),
    [at(env.TEMP, 'outer.log'), at(env.TEMP, 'child.txt')]);
  // Not redirects: quoted code, comparisons, stream merges, null devices, unknown variables
  for (const c of ['node -e "setTimeout(()=>{},1)"', 'if ($a -gt 3) { }', 'x 2>&1 | Select -Last 3', 'a > $null', 'a > /dev/null', 'a > NUL', 'a > $foo', 'echo "a > b"']) {
    assert.deepStrictEqual(r(c), [], `no target in ${c}`);
  }
  assert.strictEqual(expandTargetPath('%NOPE_UNSET_X%/a', o), null);
  console.log('✓ redirect targets parsed: >, >>, 2>>, *>, %VAR%, $env:, ~, Tee-Object, Out-File, tee -a, nested -RedirectStandardOutput; code/null/merges ignored');
}

async function tailDecoding(dir) {
  const utf16 = path.join(dir, 'ps5.log');
  fs.writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('first\r\nsecond line\r\n', 'utf16le')]));
  const s = await inspectRedirectTarget(utf16, undefined);
  assert.deepStrictEqual(s.tail, ['first', 'second line'], `UTF-16LE (PowerShell 5 >) decoded: ${JSON.stringify(s.tail)}`);
  const missing = await inspectRedirectTarget(path.join(dir, 'nope.log'), undefined);
  assert.strictEqual(missing.exists, false);
  console.log('✓ tail decoding: UTF-16LE with BOM; a missing file is reported, not thrown');
}

async function watchesTheFile(dir) {
  const script = path.join(dir, 'writer.js');
  fs.writeFileSync(script, `let i=0;const t=setInterval(()=>{console.log('step '+(++i));if(i===8){clearInterval(t);}},400);`);
  const log = path.join(dir, 'out.log');
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const started = await startProcess({ command: `node ${q(script)} > ${q(log)} 2>&1`, timeout_ms: 300, cwd: dir, shell }, 300);
  const pid = started.structuredContent?.pid;
  assert(pid > 0, textOf(started));
  try {
    await sleep(1200);
    const first = textOf(await readProcessOutput({ pid, timeout_ms: 300 }, 300));
    assert.match(first, /lines: this_read=0 total=0/, first);
    assert.match(first, new RegExp(`redirect: ${log.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} size=\\d+B grew=first_look`), first);
    assert.match(first, /\| step \d/, `the tail shows the file's last lines: ${first}`);
    assert.match(first, /\[hint\] The command redirects its output to .*out\.log, so this output stays empty/, first);
    await sleep(900);
    const second = textOf(await readProcessOutput({ pid, timeout_ms: 300 }, 300));
    assert.match(second, /grew=\+\d+B_since_last_read/, `growth since the previous read: ${second}`);
    const final = textOf(await readProcessOutput({ pid, timeout_ms: 10000, wait_until: 'exit' }, 10000));
    assert.match(final, /state=exited/, final);
    assert.match(final, /\| step 8/, `the exited process's file tail: ${final}`);
  } finally {
    await forceTerminate({ pid }).catch(() => {});
  }
  console.log('✓ a command redirected to a file: size, growth, tail and a read-the-file hint, also after the exit');
}

async function noTargetNoLine(dir) {
  const started = await startProcess({ command: 'node -e "setTimeout(()=>console.log(1),200)"', timeout_ms: 2000, cwd: dir }, 2000);
  const pid = started.structuredContent?.pid;
  const text = textOf(await readProcessOutput({ pid, timeout_ms: 3000, wait_until: 'exit' }, 3000));
  assert(!text.includes('redirect:'), `no redirect line without a redirect: ${text}`);
  console.log('✓ no redirect line for a command without one (quoted => is code)');
}

export default async function runTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-redirect-'));
  try {
    parsing();
    await tailDecoding(dir);
    await watchesTheFile(dir);
    await noTargetNoLine(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return true;
}

runIfMain(import.meta.url, runTests);

// Fork only: decides whether a test run passes, given the failures already known
// on the working branch (known-failures.json).
//
//   node .github/fork/check-results.mjs <results.json>
//
// Exits 1 when the results are missing or empty, when a test file fails that is
// not listed for this platform, or when a listed one fails in another way: its
// signature must be exactly the one recorded. The signature is the names of the
// failed tests in a node:test file; in any other, the lines that start with ✗ or
// FAIL in the end of its output, or else its last line. Numbers become N, since
// process ids change with each run.
// A listed file that passes only gets a warning, so that its entry can be removed.
//
// Every other failed file runs once more, alone: many of these tests time real
// processes, and a runner that is busy or slow to start PowerShell can fail them.
// One that passes then is named as unstable; one that fails again fails the job.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';

const stripColors = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
const failedTests = (file) => (file.tests ?? []).filter(({ status }) => status === 'failed');
const outputLines = (file) => stripColors(file.outputTail ?? '').trimEnd().split('\n').map((line) => line.trim());
const signature = (file) => (failedTests(file).map(({ name }) => name).join(' | ')
  || outputLines(file).filter((line) => /^(✗|FAIL\b)/.test(line)).join(' | ')
  || outputLines(file).at(-1)).replace(/\d+/g, 'N');

const readResults = (file) => JSON.parse(readFileSync(file, 'utf8'));
const results = readResults(process.argv[2]);
const known = JSON.parse(readFileSync(new URL('./known-failures.json', import.meta.url), 'utf8'));
const entryFor = ({ path }) => (known[results.platform] ?? []).find((entry) => entry.path === path);
const isKnown = (file) => entryFor(file)?.failure === signature(file);

/** Runs a file again, alone. Its new result, or undefined when there is none. */
function runAgain(file) {
  const out = 'test-results/retry';
  rmSync(out, { recursive: true, force: true });
  spawnSync(process.execPath, ['test/run-all-tests.js', '--no-build', '--out', out, file.path.replace(/^test\//, '')], { stdio: 'inherit' });
  try {
    return readResults(`${out}/results.json`).files.find(({ path }) => path === file.path);
  } catch {
    return undefined;
  }
}

const lines = [];
const details = [];
let failed = false;
if (!results.files?.length) {
  failed = true;
  lines.push('❌ No test ran');
}
for (const file of results.files ?? []) {
  if (file.success) {
    if (entryFor(file)) lines.push(`⚠️ ${file.path} passes now: remove it from known-failures.json`);
    continue;
  }
  if (isKnown(file)) {
    lines.push(`🟡 Known failure: ${file.path}. ${entryFor(file).reason}`);
    continue;
  }
  const again = runAgain(file);
  if (again?.success) {
    lines.push(`⚠️ Unstable: ${file.path} failed, then passed when run alone. ${signature(file)}`);
    continue;
  }
  failed = true;
  const last = again ?? file;
  lines.push(`❌ ${entryFor(file) ? 'Fails in a new way' : 'New failure'}, twice: ${file.path}. ${signature(last)}`);
  details.push(`\n=== ${last.path}, exit code ${last.exitCode}`,
    ...failedTests(last).map(({ name, message }) => `--- ${name}\n${message}`), last.outputTail ?? '');
}
const passed = (results.files ?? []).filter(({ success }) => success).length;
lines.unshift(`${passed} of ${results.files?.length ?? 0} test files passed (${results.platform})`);

console.log([...lines, ...details].join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `- ${line}`).join('\n')}\n`);
process.exit(failed ? 1 : 0);

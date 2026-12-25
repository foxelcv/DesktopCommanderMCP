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
import { appendFileSync, readFileSync } from 'node:fs';

const stripColors = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
const failedTests = (file) => (file.tests ?? []).filter(({ status }) => status === 'failed');
const outputLines = (file) => stripColors(file.outputTail ?? '').trimEnd().split('\n').map((line) => line.trim());
const signature = (file) => (failedTests(file).map(({ name }) => name).join(' | ')
  || outputLines(file).filter((line) => /^(✗|FAIL\b)/.test(line)).join(' | ')
  || outputLines(file).at(-1)).replace(/\d+/g, 'N');

const results = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const known = JSON.parse(readFileSync(new URL('./known-failures.json', import.meta.url), 'utf8'));
const listed = known[results.platform] ?? [];

const lines = [];
const details = [];
let failed = false;
if (!results.files?.length) {
  failed = true;
  lines.push('❌ No test ran');
}
for (const file of results.files ?? []) {
  const entry = listed.find(({ path }) => path === file.path);
  if (file.success) {
    if (entry) lines.push(`⚠️ ${file.path} passes now: remove it from known-failures.json`);
  } else if (entry && signature(file) === entry.failure) {
    lines.push(`🟡 Known failure: ${file.path}. ${entry.reason}`);
  } else {
    failed = true;
    lines.push(`❌ ${entry ? 'Fails in a new way' : 'New failure'}: ${file.path}. ${signature(file)}`);
    details.push(`\n=== ${file.path}, exit code ${file.exitCode}`,
      ...failedTests(file).map(({ name, message }) => `--- ${name}\n${message}`), file.outputTail ?? '');
  }
}
const passed = (results.files ?? []).filter(({ success }) => success).length;
lines.unshift(`${passed} of ${results.files?.length ?? 0} test files passed (${results.platform})`);

console.log([...lines, ...details].join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `- ${line}`).join('\n')}\n`);
process.exit(failed ? 1 : 0);

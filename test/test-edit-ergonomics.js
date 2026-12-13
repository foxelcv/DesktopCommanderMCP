/**
 * Edit-tool ergonomics found in real decision-card sessions:
 *  - edit_lines replace_range / insert: replacing lines 85..151 took six calls through a temp
 *    file and a PowerShell splice; an insert after the wrong anchor took four more to undo.
 *  - read_file outline: section mode was never used because no tool returned its hash.
 *  - edit_block preview:'none': a loop of edits returned ~20 preview lines per edit.
 *  - write_file: the "chunk into 30-line pieces" advice made callers split whole files.
 */
import path from 'path';
import fs from 'fs/promises';
import assert from 'assert';
import { fileURLToPath } from 'url';
import { applyLineEdit } from '../dist/utils/files/lineEdit.js';
import { buildOutline, splitLines, findHeadings, resolveSection, hashSectionBody } from '../dist/utils/files/markdownSection.js';
import { handleEditLines, handleEditBlock, editBlockMultiple } from '../dist/tools/edit.js';
import { handleReadFile, handleWriteFile } from '../dist/handlers/filesystem-handlers.js';
import { configManager } from '../dist/config-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(__dirname, '_tmp-edit-ergonomics');

let passed = 0;
const ok = (cond, name) => {
  assert.ok(cond, name);
  console.log('  ok ' + name);
  passed++;
};
const write = (p, s) => fs.writeFile(p, s, 'utf8');
const read = (p) => fs.readFile(p, 'utf8');
const textOf = (res) => res.content.map(c => c.text).join('\n');

const DOC = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', ''].join('\n'); // 6 lines + final newline

async function pureCases() {
  // replace_range
  let r = applyLineEdit(DOC, { op: 'replace_range', startLine: 2, endLine: 4, content: 'X\nY\n', expectStart: 'a2', expectEnd: 'a4' }, '\n');
  ok(r.ok && r.content === ['a1', 'X', 'Y', 'a5', 'a6', ''].join('\n'), 'replace_range swaps a block and ignores one trailing newline');
  ok(/lines 2\.\.4 \(3\) replaced with 2 line/.test(r.summary), 'replace_range summary states old and new line counts');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 2, endLine: 3, content: '', expectStart: 'a2', expectEnd: 'a3' }, '\n');
  ok(r.ok && r.content === ['a1', 'a4', 'a5', 'a6', ''].join('\n'), 'replace_range with empty content deletes the range');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 3, endLine: 3, content: 'Z', expectStart: 'a3   ' }, '\n');
  ok(r.ok && r.content.includes('\nZ\n'), 'single-line range needs only expectStart; trailing spaces ignored');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 2, endLine: 4, content: 'X', expectStart: 'a2' }, '\n');
  ok(!r.ok && /requires expectEnd/.test(r.error), 'multi-line range without expectEnd is refused');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 2, endLine: 4, content: 'X' }, '\n');
  ok(!r.ok && /requires expectStart/.test(r.error), 'replace_range without anchors is refused');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 2, endLine: 3, content: 'X', expectStart: 'a4', expectEnd: 'a5' }, '\n');
  ok(!r.ok && /line 2, which reads "a2"/.test(r.error) && /at line 4, so line numbers have shifted by 2/.test(r.error),
     'a drifted anchor is refused and the shift is reported');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 6, endLine: 7, content: 'X', expectStart: 'a6', expectEnd: '' }, '\n');
  ok(!r.ok && /past the last line \(6\)/.test(r.error), 'the phantom line after the final newline is not addressable');

  r = applyLineEdit(DOC, { op: 'replace_range', startLine: 2, endLine: 2, expectStart: 'a2' }, '\n');
  ok(!r.ok && /requires content/.test(r.error), 'replace_range without content is refused');

  // insert
  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 3, content: 'N1\nN2', expectAnchor: 'a3' }, '\n');
  ok(r.ok && r.content === ['a1', 'a2', 'a3', 'N1', 'N2', 'a4', 'a5', 'a6', ''].join('\n'), 'insert lands after the anchored line');

  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 0, content: 'TOP' }, '\n');
  ok(r.ok && r.content.startsWith('TOP\na1'), 'afterLine 0 needs no anchor');

  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 6, content: 'END', expectAnchor: 'a6' }, '\n');
  ok(r.ok && r.content.endsWith('a6\nEND\n'), 'inserting after the last line keeps the final newline');

  r = applyLineEdit('a\nb', { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 2, content: 'c', expectAnchor: 'b' }, '\n');
  ok(r.ok && r.content === 'a\nb\nc', 'insert at the end of a file without a final newline');

  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 3, content: 'N' }, '\n');
  ok(!r.ok && /requires expectAnchor/.test(r.error), 'insert without an anchor is refused');

  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 3, content: 'N', expectAnchor: 'a2' }, '\n');
  ok(!r.ok && /expectAnchor does not match line 3/.test(r.error), 'insert with a wrong anchor writes nothing');

  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 9, content: 'N', expectAnchor: 'x' }, '\n');
  ok(!r.ok && /outside 0\.\.6/.test(r.error), 'insert past the end is refused');

  r = applyLineEdit(DOC, { op: 'insert', startLine: NaN, endLine: NaN, afterLine: 1, content: '', expectAnchor: 'a1' }, '\n');
  ok(!r.ok && /non-empty content/.test(r.error), 'insert with empty content is refused');

  // existing ops without a range now fail cleanly instead of throwing
  r = applyLineEdit(DOC, { op: 'move', startLine: NaN, endLine: NaN, afterLine: 1 }, '\n');
  ok(!r.ok && /must be integers/.test(r.error), 'move without startLine/endLine fails with a clear message');

  // outline
  const MD = ['# Title', '', 'intro', '', '## Alpha', 'a body', '### Sub', 'sub body', '', '## Beta', 'b body', '', '## Beta', 'again', ''].join('\n');
  const rows = buildOutline(MD);
  ok(rows.length === 5, 'outline lists every heading');
  ok(/^L1-14  # Title  sha256:[0-9a-f]{64}$/.test(rows[0]), 'top section spans to the last real line');
  ok(/^  L5-9  ## Alpha  sha256:/.test(rows[1]), 'a section spans its subsections');
  ok(/^    L7-9  ### Sub  sha256:/.test(rows[2]), 'nested heading is indented by level');
  ok(/not unique/.test(rows[3]) && /not unique/.test(rows[4]), 'duplicate headings are marked, not hashed');
  const lines = splitLines(MD);
  const hs = findHeadings(lines);
  ok(rows[1].endsWith(hashSectionBody(lines, resolveSection(lines, hs, 1))), 'outline hash equals the hash section mode checks');
  ok(buildOutline('plain\ntext').length === 0, 'no headings gives an empty outline');
}

async function toolCases() {
  const f = path.join(DIR, 'doc.md');

  // edit_lines replace_range through the tool, CRLF preserved
  await write(f, DOC.replace(/\n/g, '\r\n'));
  let res = await handleEditLines({ file_path: f, op: 'replace_range', startLine: 2, endLine: 3, content: 'X\nY\nZ', expectStart: 'a2', expectEnd: 'a3' });
  let after = await read(f);
  ok(res.isError !== true && after === ['a1', 'X', 'Y', 'Z', 'a4', 'a5', 'a6', ''].join('\r\n'), 'replace_range via the tool keeps CRLF');
  ok(/replaced with 3 line/.test(textOf(res)), 'tool result reports the replacement');

  // insert without startLine/endLine passes the schema
  await write(f, DOC);
  res = await handleEditLines({ file_path: f, op: 'insert', afterLine: 1, content: 'NEW', expectAnchor: 'a1' });
  ok(res.isError !== true && (await read(f)).startsWith('a1\nNEW\na2'), 'insert via the tool needs no startLine/endLine');

  // dry run and refusal write nothing
  await write(f, DOC);
  res = await handleEditLines({ file_path: f, op: 'replace_range', startLine: 1, endLine: 1, content: 'Q', expectStart: 'a1', dry_run: true });
  ok((await read(f)) === DOC && /DRY RUN/.test(textOf(res)), 'replace_range dry_run writes nothing');
  res = await handleEditLines({ file_path: f, op: 'replace_range', startLine: 1, endLine: 2, content: 'Q', expectStart: 'zz', expectEnd: 'a2' });
  ok((await read(f)) === DOC && res.isError === true, 'an anchor mismatch is an error and writes nothing');

  // read_file outline -> section edit with that hash
  const MD = ['# T', '', '## Alpha', 'old body', '', '## Beta', 'beta', ''].join('\n');
  await write(f, MD);
  res = await handleReadFile({ path: f, outline: true });
  const text = textOf(res);
  ok(/Outline of/.test(text) && /## Alpha/.test(text), 'read_file outline:true returns the outline');
  const hash = (text.split('\n').find(l => l.includes('## Alpha')) || '').match(/sha256:[0-9a-f]{64}/);
  ok(!!hash, 'outline line carries the section hash');
  res = await editBlockMultiple([{ file_path: f, range: '## Alpha', content: 'new body\n', expected_section_hash: hash[0] }]);
  ok(res.isError !== true && (await read(f)).includes('new body') && !(await read(f)).includes('old body'),
     'the outline hash is accepted by section mode');
  await write(f, 'no headings here\n');
  res = await handleReadFile({ path: f, outline: true });
  ok(/No markdown headings/.test(textOf(res)), 'outline on a file without headings says so');

  // edit_block preview
  await write(f, 'one\ntwo\nthree\n');
  res = await handleEditBlock({ file_path: f, old_string: 'two', new_string: 'TWO', preview: 'none' });
  ok(/^Replaced 1 occurrence\(s\) in .*first at line 2 \(file now 4 lines\)\.$/.test(textOf(res)), 'preview none returns one line');
  ok((await read(f)) === 'one\nTWO\nthree\n', 'preview none still writes the edit');
  res = await handleEditBlock({ file_path: f, old_string: 'TWO', new_string: 'two' });
  ok(/^\[Reading /.test(textOf(res)), 'default preview is unchanged');

  // write_file no longer advises chunking
  const limit = (await configManager.getConfig()).fileWriteLineLimit ?? 50;
  const big = Array.from({ length: limit + 5 }, (_, i) => 'line ' + i).join('\n');
  const g = path.join(DIR, 'big.txt');
  res = await handleWriteFile({ path: g, content: big });
  const wt = textOf(res);
  ok(!/chunk/i.test(wt) && /written in full/.test(wt), 'an over-limit write states the size without chunking advice');
}

async function run() {
  await fs.mkdir(DIR, { recursive: true });
  const priorAllowed = (await configManager.getConfig()).allowedDirectories;
  await configManager.setValue('allowedDirectories', [DIR]);
  try {
    await pureCases();
    await toolCases();
  } finally {
    await configManager.setValue('allowedDirectories', priorAllowed);
  }
  console.log('\nAll ' + passed + ' edit-ergonomics tests passed');
}

run()
  .then(async () => { await fs.rm(DIR, { recursive: true, force: true }); process.exit(0); })
  .catch(async (e) => {
    console.error('\nFAIL ' + e.message);
    await fs.rm(DIR, { recursive: true, force: true });
    process.exit(1);
  });

import fs from 'fs/promises';
import os from 'os';
import path from 'path';

/**
 * Files a command sends its output to (`> out.log`, `*> run.log`, `2>> err.txt`,
 * `| Tee-Object x`, `Out-File x`, `Start-Process -RedirectStandardOutput x`,
 * `| tee x`). Output redirected there never reaches the process's pipes, so
 * read_process_output shows nothing while the file grows: the status block
 * watches these files instead. A clue, not a fact: a parsed path can be wrong
 * (variables, quoting the parser doesn't model); then the file is reported
 * missing. Only hints, nothing is ever changed or deleted.
 */

export const MAX_REDIRECT_TARGETS = 8;
const NULL_TARGETS = new Set(['$null', 'nul', 'nul:', '/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'con', 'con:']);

interface ResolveOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** Text outside quotes, with quoted parts replaced by spaces (same length, so indexes line up) */
function maskQuoted(command: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === '`' && quote === '"') { out += '  '; i++; continue; }
      if (c === quote) { quote = null; out += ' '; continue; }
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; out += ' '; continue; }
    out += c;
  }
  return out;
}

/** Reads one path token at `start` (quoted or bare) from the original command */
function readToken(command: string, start: number): string | null {
  let i = start;
  while (i < command.length && /\s/.test(command[i])) i++;
  if (i >= command.length) return null;
  const c = command[i];
  if (c === '"' || c === "'") {
    const end = command.indexOf(c, i + 1);
    if (end < 0) return null;
    return command.slice(i + 1, end);
  }
  const match = /^[^\s;|&<>()"'{}]+/.exec(command.slice(i));
  return match ? match[0] : null;
}

function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

/** Expands $env:X, ${env:X}, %X%, $HOME, ~, $PWD; returns null for any other variable */
export function expandTargetPath(raw: string, options: ResolveOptions): string | null {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  let value = raw.replace(/`/g, '').trim();
  if (!value) return null;
  if (NULL_TARGETS.has(value.toLowerCase())) return null;
  if (value.startsWith('&')) return null; // 2>&1
  let unknown = false;
  value = value.replace(/\$\{env:([A-Za-z_][\w]*)\}|\$env:([A-Za-z_][\w]*)/gi, (_m, a, b) => {
    const v = getEnv(env, a ?? b);
    if (v === undefined) unknown = true;
    return v ?? '';
  });
  value = value.replace(/%([A-Za-z_][\w]*)%/g, (m, name) => {
    const v = getEnv(env, name);
    if (v === undefined) { unknown = true; return m; }
    return v;
  });
  value = value.replace(/\$\{?(HOME|PWD)\}?(?![\w])/g, (_m, name) => (name === 'HOME' ? home : options.cwd));
  if (/^~(?=$|[\\/])/.test(value)) value = home + value.slice(1);
  if (unknown || /\$[A-Za-z_{(]/.test(value)) return null;
  if (NULL_TARGETS.has(value.toLowerCase())) return null;
  return path.resolve(options.cwd, value);
}

/**
 * Output files named in a command, resolved against `cwd`, de-duplicated,
 * at most MAX_REDIRECT_TARGETS. `>`-style operators count only outside quotes
 * (a quoted `=>` in `node -e "..."` is code, not a redirect); the named
 * PowerShell parameters/cmdlets also count inside a nested `-Command "..."`.
 */
export function findRedirectTargets(command: string, options: ResolveOptions): string[] {
  const raws: string[] = [];
  const masked = maskQuoted(command);

  // Shell redirect operators outside quotes: >, >>, 1>, 2>, *>, &>, 3>> ...; not >&1, not ->, =>, <>, >=
  const op = /(?<![=\-<>|&*])(?:[*&]|\d)?>>?(?![>&=])/g;
  for (let m: RegExpExecArray | null; (m = op.exec(masked));) {
    const end = m.index + m[0].length;
    const token = readToken(command, end);
    if (token) raws.push(token);
  }

  // Named parameters / cmdlets, inside or outside quotes; inside a nested
  // command, `\`$env:X` escaping is stripped by expandTargetPath
  const named = /-(?:RedirectStandardOutput|RedirectStandardError)\s+|\b(?:Out-File|Tee-Object|Add-Content|Set-Content)\b(?:\s+-(?:Append|Force|NoNewline|NoClobber|Encoding\s+\S+|Width\s+\d+))*\s+(?:-(?:FilePath|LiteralPath|Path)\s+)?|\btee\s+(?:-a\s+|--append\s+)?/gi;
  for (let m: RegExpExecArray | null; (m = named.exec(command));) {
    const token = readToken(command, m.index + m[0].length);
    if (token && !token.startsWith('-')) raws.push(token);
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of raws) {
    // A token read inside a nested quoted command may end with its escaped quote
    const resolved = expandTargetPath(raw.replace(/\\$/, ''), options);
    if (!resolved) continue;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
    if (result.length >= MAX_REDIRECT_TARGETS) break;
  }
  return result;
}

export interface RedirectFileState {
  path: string;
  exists: boolean;
  size: number;
  mtimeMs?: number;
  grewBy?: number;      // Bytes since the previous read that looked (undefined on the first look)
  tail: string[];       // Last lines (at most 3, each at most 160 chars)
}

const TAIL_BYTES = 4096;

/** Decodes a file tail: UTF-16LE (PowerShell 5 `>`) by BOM or NUL bytes, else UTF-8 */
function decodeTail(buf: Buffer, fromStart: boolean, head?: Buffer): string {
  const bom = fromStart ? buf : head;
  const utf16 = Boolean(bom && bom.length >= 2 && bom[0] === 0xff && bom[1] === 0xfe)
    || (buf.length >= 4 && buf[1] === 0 && buf[3] === 0 && buf[0] !== 0);
  if (utf16) {
    let b = buf;
    if (fromStart && b[0] === 0xff && b[1] === 0xfe) b = b.subarray(2);
    if (!fromStart && b.length % 2 === 1) b = b.subarray(1);
    return b.toString('utf16le');
  }
  let text = buf.toString('utf8');
  if (fromStart && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

export async function inspectRedirectTarget(file: string, previousSize: number | undefined): Promise<RedirectFileState> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return { path: file, exists: false, size: 0, tail: [] };
    let tail: string[] = [];
    if (stat.size > 0) {
      const handle = await fs.open(file, 'r');
      try {
        const start = Math.max(0, stat.size - TAIL_BYTES);
        const buf = Buffer.alloc(Math.min(TAIL_BYTES, stat.size));
        await handle.read(buf, 0, buf.length, start);
        let head: Buffer | undefined;
        if (start > 0) { head = Buffer.alloc(2); await handle.read(head, 0, 2, 0); }
        const text = decodeTail(buf, start === 0, head);
        const lines = text.split(/\r?\n|\r/).map((l) => l.trimEnd()).filter((l) => l.length > 0);
        tail = lines.slice(-3).map((l) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
      } finally {
        await handle.close();
      }
    }
    return {
      path: file, exists: true, size: stat.size, mtimeMs: stat.mtimeMs,
      grewBy: previousSize === undefined ? undefined : stat.size - previousSize, tail,
    };
  } catch {
    return { path: file, exists: false, size: 0, tail: [] };
  }
}

function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? '-' : '';
  const n = Math.abs(bytes);
  if (n < 1024) return `${sign}${n}B`;
  if (n < 1024 * 1024) return `${sign}${(n / 1024).toFixed(1)}KB`;
  return `${sign}${(n / 1024 / 1024).toFixed(1)}MB`;
}

function clock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Status-block lines: `redirect: <path> size=… grew=… @hh:mm:ss` and up to 3 `| tail` lines */
export function formatRedirectLines(states: RedirectFileState[]): string[] {
  const lines: string[] = [];
  for (const s of states) {
    if (!s.exists) { lines.push(`redirect: ${s.path} (not found yet)`); continue; }
    const grew = s.grewBy === undefined ? 'first_look' : `${s.grewBy >= 0 ? '+' : ''}${formatBytes(s.grewBy)}_since_last_read`;
    lines.push(`redirect: ${s.path} size=${formatBytes(s.size)} grew=${grew}${s.mtimeMs ? ` @${clock(s.mtimeMs)}` : ''}`);
    for (const t of s.tail) lines.push(`    | ${t}`);
  }
  return lines;
}

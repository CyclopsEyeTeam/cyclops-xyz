// `xyz test`: the project's test files run side by side, and a file whose footprint has not changed since it last passed
// keeps that pass instead of running again. Built in CyclopsCLI by the "full suite test buffering" session (24 Nov 2026,
// 44 min serial → 18.7 min at 6 jobs, an unchanged rerun in 0.3 s) and moved into XYZ so every project has it.
//
//   xyz test [--full] [--jobs N] [--bail] [--log FILE] [--max-age-hours H] [file ...]
//   xyz test --changed   only the files the changed files in Y can affect (by recorded footprint; unbuffered files run too)
//
// Inside a promote's own check (XYZ_VERSION is set by promote, XYZ_PROMOTE_CHANGED lists the files changed vs live), a
// plain `xyz test` runs only the test files those changed files can affect, not the whole suite: the changed test files
// themselves, files whose recorded footprint touches a changed file, and files never buffered. A changed file matching
// "core" (or a "salt" file) means the whole suite runs anyway; `xyz promote --full-check` sends XYZ_PROMOTE_FULL=1 to
// force that. A scoped check is a partial run (it records last-partial.json, never last.json), so it cannot stand in
// for the whole suite's pass.
//
// The project says how in its xyz.json (all optional):
//   "tests": {
//     "files": "tests/*.test.mjs",              one pattern or a list (* is one folder level, ** any depth)
//     "run": ["node", "--test", "{file}"],      how one file runs (a list, or a string for sh -c); {file} is relative
//     "salt": ["scripts/test.sh"],              files the recorder cannot see that every test depends on (a wrapper)
//     "core": ["scripts/test.sh", "src/schema/**"],  changing one of these files affects every test, so a promote check
//                                               runs the whole suite instead of only the tests the change can reach
//     "saltEnv": ["MY_FLAG"],                   environment variables every test depends on (TZ, LANG, LC_ALL always)
//     "unsetEnv": ["MY_HOME"],                  variables taken away before a file runs
//     "env": { "MY_SCRATCH": "{scratch}" },     variables given to every file ({scratch}, {work}, {tree} filled in)
//     "ignore": ["{scratch}/cyt"],              folders whose reads are never noted (shared temporary homes)
//     "scratch": "/fast/disk",                  where each run's own folder goes (else XYZ_TEST_SCRATCH, else the temp dir)
//     "recorder": "node",                       how a file's footprint is seen: "node" (Node processes, fast), "strace"
//                                               (any language, every process; needs strace, ~10–30% slower) or "none"
//                                               (no buffer: just side by side, fresh state each, failures judged alone)
//     "jobs": 6, "maxAgeHours": 24, "memoryMax": "20G",
//     "confirmsCheck": true,                    a green whole run on exactly the promoted content stands in for
//                                               the project's check (use when the check wraps this same suite)
//     "remote": { "host": "me@server", "whenBusy": true, "localOnly": ["tests/gui-*.test.mjs"] }
//                                               another machine over SSH ("boat": "bx_…" for a Boat sandbox); see below
//   }
//
// Remote (src/remote.mjs): `xyz test --remote[=me@server|bx_…]` sends the tree, XYZ and this Node there with rsync and
// runs the suite with that machine's own buffer and queue; the result lands in last-remote.json, never last.json.
// whenBusy goes there instead of waiting for the queue here; localOnly files run here at the same time (a split run,
// whose merged result is the suite's own last.json). --local never goes remote.
//
// What it asks of the tests: one command runs one test file; files are independent of each other given fresh state; and
// nothing relies on the clock or the network beyond what the max age covers. (Prior art for the idea: Go's test cache,
// pytest-testmon.)
//
// Each file runs in its own XDG homes, so files cannot see each other's state. src/footprint.mjs rides along in every Node
// process the file starts and notes what it loads, reads, checks, lists and hands to other programs. When the file
// passes, a fingerprint of each of those is kept with the pass in Z/test-buffer, shared by Y, every lane and promote's
// check copy (paths inside the tree are kept relative). Next time, a file whose fingerprints all still match counts
// from the buffer; the rest run. What keeps it honest:
// - Only passes are kept; a failure always runs again. A pass is kept only when nothing it used changed while it ran.
// - The whole buffer starts over when Node, the salt files, the salt env or this runner's VERSION change.
// - A pass older than maxAgeHours (default 24) runs again anyway: the buffer cannot see the clock, the network, git, or
//   files read by programs that are not Node (beyond the scripts handed to them).
// - A file that fails beside others runs again alone; if it passes alone it is counted as passed and runs alone from
//   then on (load-sensitive). With --bail, nothing new starts after a file fails alone.
// - The latest whole-suite run goes to Z/tests/last.json (and last-check.json for promote's check), which `xyz arrive`
//   and `xyz lanes` show. A green whole run on a tree that held still also records the tree's content hash and salt:
//   promote of exactly that content can stand on it instead of running the suite again (suitePass in src/live.mjs).
// - --full (or XYZ_TEST_FULL=1) ignores the buffer and refills it.
// - It shares the machine: with no --jobs/XYZ_TEST_JOBS it decides before every file how many may run (cores minus the
//   load that isn't its own), waits (up
//   to 10 min, XYZ_TEST_QUIET_WAIT_S) for the load to drop below the core count before each alone re-judge, and names
//   the load on every failure (FAIL line, last.json failedLoad), so a failure under load reads as one. A file that
//   fails alone on a busy machine gets one more try once it is quiet before it counts as failed.
// - memoryMax runs the whole thing in a memory-capped systemd scope, when one is to be had.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { RECORDER_IMPORT, RECORDER_URL } from './footprint.mjs';
import { takeTurn, queueNow } from './queue.mjs';
import { startOf } from './lock.mjs';
import { remoteAsked, remoteWhenBusy, runRemote, localOnlyOf, targetOf } from './remote.mjs';
import { scan, diff as diffTrees, treeHash } from './scan.mjs';
import { latestSnapshot, loadSnapshot } from './save.mjs';
import { packArchive, FLAGS } from './xyz-archive.mjs';
import { LOADER_URL, LOADER_IMPORT } from './xyz-loader.mjs';
import { RAM } from './try.mjs';

const VERSION = 2;

// --- where and how --------------------------------------------------------------------------------------------------------
/** The tree we stand in: the nearest folder with a .xyz file (Y, a lane, or promote's check copy). */
export function treeRoot(cwd = process.cwd()) {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (fs.statSync(path.join(d, '.xyz'), { throwIfNoEntry: false })?.isFile()) return d;
    if (d === path.dirname(d)) return null;
  }
}

function globRe(rest) {
  let re = '';
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === '*' && rest[i + 1] === '*') { i++; if (rest[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Test files the patterns match, relative to the tree root, sorted. */
export function findFiles(root, patterns) {
  const found = new Set();
  for (const pattern of [patterns].flat()) {
    const parts = pattern.split('/'), i = parts.findIndex(s => /[*?]/.test(s));
    if (i < 0) { if (fs.existsSync(path.join(root, pattern))) found.add(pattern); continue; }
    const base = parts.slice(0, i).join('/'), re = globRe(parts.slice(i).join('/'));
    const walk = (dir, rel) => {
      let names; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (re.test(r)) found.add(base ? `${base}/${r}` : r);
      }
    };
    walk(path.join(root, base), '');
  }
  return [...found].sort();
}

function settings(p, root, flags, files) {
  const c = p.config.tests ?? {};
  const num = (v, d) => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d;
  const writable = d => { try { fs.accessSync(d, fs.constants.W_OK); return fs.statSync(d).isDirectory(); } catch { return false; } };
  const scratch = [process.env.XYZ_TEST_SCRATCH, c.scratch].find(d => d && writable(d)) || os.tmpdir();
  // skipFiles: files this run never counts (a remote's share of a split run leaves out the localOnly files)
  const skip = [c.skipFiles ?? []].flat();
  const all = findFiles(root, c.files ?? 'tests/*.test.mjs').filter((f) => !skip.some((pat) => globRe(pat).test(f)));
  return {
    c, root, p, scratch, all,
    files: files.length ? files.map(f => path.relative(root, path.resolve(f))) : all,
    full: !!flags.full || process.env.XYZ_TEST_FULL === '1',
    bail: !!flags.bail,
    log: typeof flags.log === 'string' ? path.resolve(flags.log) : null,
    jobsAsked: flags.jobs != null || process.env.XYZ_TEST_JOBS != null,
    jobs: Math.max(1, num(flags.jobs, num(process.env.XYZ_TEST_JOBS, num(c.jobs, Math.max(1, Math.min(6, os.availableParallelism() - 2)))))),
    maxAgeHours: num(flags['max-age-hours'], num(process.env.XYZ_TEST_MAX_AGE_HOURS, num(c.maxAgeHours, 24))),
    recorder: c.recorder ?? 'node',
    buffer: path.join(p.z, 'test-buffer'),
    status: path.join(p.z, 'tests'),
  };
}

// --- fingerprints -------------------------------------------------------------------------------------------------------
const sha = (data) => crypto.createHash('sha1').update(data).digest('hex').slice(0, 16);
const BIG = 16 * 1024 * 1024;

// Paths inside the tree are kept relative, so a pass recorded in a lane or a check copy counts in Y and back.
// The root itself is '.', so a test that lists the tree root matches across Y, lanes and check copies.
export const keyer = (root) => ({
  toKey: (kind, abs) => { const rel = path.relative(root, abs); return kind + (rel === '' ? '.' : !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs); },
  fromKey: (key) => { const p = key.slice(1); return [key[0], path.isAbsolute(p) ? p : path.join(root, p)]; },
});

// Content, not mtime: lanes land by copying, so mtimes move while content stays. mtime is only for "changed while it ran".
function fingerprint(kind, abs) {
  let st;
  try { st = fs.statSync(abs); } catch { return { hash: '-', mtime: 0 }; }
  const mtime = st.mtimeMs;
  try {
    if (kind === 'e') return { hash: st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o', mtime: 0 };
    if (kind === 'd' || st.isDirectory()) return { hash: st.isDirectory() ? 'D' + sha(fs.readdirSync(abs).sort().join('\0')) : 'nd', mtime };
    if (kind === 'p') {
      // The script and its neighbours of the same kind: what an interpreter that imports beside it may load.
      const dir = path.dirname(abs); const ext = path.extname(abs);
      const parts = fs.readdirSync(dir).filter((n) => ext && n.endsWith(ext)).sort()
        .map((n) => { const s = fs.statSync(path.join(dir, n)); return n + ':' + (s.size > BIG ? `${s.size}/${s.mtimeMs}` : sha(fs.readFileSync(path.join(dir, n)))); });
      return { hash: 'P' + sha(parts.join('\0') || fs.readFileSync(abs)), mtime: fs.statSync(dir).mtimeMs };
    }
    return { hash: st.size > BIG ? `S${st.size}/${st.mtimeMs}` : sha(fs.readFileSync(abs)), mtime };
  } catch { return { hash: '?', mtime }; }
}

class Prints {
  constructor(fromKey) { this.memo = new Map(); this.fromKey = fromKey; }
  get(key) {
    if (!this.memo.has(key)) { const [kind, abs] = this.fromKey(key); this.memo.set(key, fingerprint(kind, abs)); }
    return this.memo.get(key);
  }
  forget(key) { this.memo.delete(key); }
}

// What every file depends on without the recorder seeing it. Project files a test loads or reads (package.json,
// node_modules) are in its own footprint; keeping them out of here stops whole-buffer wipes.
function saltOf(s) {
  const parts = [`v${VERSION}`, s.recorder, process.version, process.platform, process.arch, JSON.stringify(s.c.run ?? null), JSON.stringify(s.c.env ?? null)];
  for (const f of s.c.salt ?? []) { try { parts.push(f + ':' + sha(fs.readFileSync(path.join(s.root, f)))); } catch { parts.push(f + ':-'); } }
  for (const k of [...(s.c.saltEnv ?? []), 'TZ', 'LANG', 'LC_ALL']) parts.push(k + '=' + (process.env[k] ?? ''));
  return sha(parts.join('\n'));
}

/** The salt a run in this tree uses: promote recomputes it before trusting a recorded whole-suite pass. */
export function testSalt(p, root) {
  const c = p.config.tests ?? {};
  return saltOf({ c, root, recorder: c.recorder ?? 'node' });
}

// The tree's content identity for a confirmation: XYZ's own markers (.xyz-lane, .xyz-version) are not project
// content, so a pass in a lane or a check copy can vouch for the same content in Y or in what promote ships.
function treeNow(p, root) {
  return treeHash(scan(root, p.z, { skip: [...(p.config.skip ?? []), '.xyz-lane', '.xyz-version'], prev: latestSnapshot(p.z)?.files ?? {} }).files);
}

// Test files a set of changed files can affect: the changed test files themselves, every file whose recorded footprint
// loads/reads/checks/lists a changed file, and files with no buffered pass yet. A changed core file (tests.core
// patterns, or tests.salt) or full: true keeps the whole suite. Used by `xyz test --changed` and by a promote check.
export function affectedTestFiles(p, changed, { full = false, all = null, root = p.y } = {}) {
  const c = p.config.tests ?? {};
  const testFiles = all ?? findFiles(root, c.files ?? 'tests/*.test.mjs');
  const changedSet = new Set([...changed ?? []].map(String));
  if (!changedSet.size) return { all: testFiles, files: testFiles, core: [], reason: 'nothing changed' };
  const corePats = [c.core ?? [], c.salt ?? []].flat().filter(Boolean);
  const core = [...changedSet].filter(f => corePats.some(pat => globRe(pat).test(f)));
  if (full) return { all: testFiles, files: testFiles, core, reason: 'full' };
  if (core.length) return { all: testFiles, files: testFiles, core, reason: 'core' };
  const buffer = loadBuffer(path.join(p.z, 'test-buffer'));
  const files = testFiles.filter((f) => {
    if (changedSet.has(f)) return true;
    const entry = buffer.entries[f];
    if (!entry) return true; // never recorded yet: run it
    return entry.deps.some(([key]) => changedSet.has(key.slice(1)));
  });
  return { all: testFiles, files, core: [], reason: null };
}

// --- the buffer ---------------------------------------------------------------------------------------------------------
const bufferFile = (dir) => path.join(dir, 'buffer.json');
export function loadBuffer(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(bufferFile(dir), 'utf8'));
    if (data.version === VERSION) return { entries: data.entries || {}, durations: data.durations || {}, alone: data.alone || {} };
  } catch { /* none yet, or unreadable: start over */ }
  return { entries: {}, durations: {}, alone: {} };
}
// Several runs (Y, a lane, a promote check) may share one buffer: merge with what is there now, newest pass winning.
function saveBuffer(dir, mine) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'buffer.lock');
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 120_000) fs.rmdirSync(lock); } catch { /* gone already */ }
      if (Date.now() > deadline) throw new Error(`the buffer lock ${lock} stayed taken`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    const now = loadBuffer(dir);
    for (const [file, entry] of Object.entries(mine.entries)) {
      if (entry === null) { if ((now.entries[file]?.at ?? 0) <= mine.dropped[file]) delete now.entries[file]; }
      else if (!now.entries[file] || now.entries[file].at <= entry.at) now.entries[file] = entry;
    }
    Object.assign(now.durations, mine.durations);
    Object.assign(now.alone, mine.alone);
    const tmp = path.join(dir, `buffer.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, ...now }));
    fs.renameSync(tmp, bufferFile(dir));
  } finally { fs.rmdirSync(lock); }
}

// Why a file has to run, or null when its buffered pass still holds.
function staleReason(entry, salt, prints, maxAgeMs) {
  if (!entry) return 'new';
  if (entry.salt !== salt) return 'setup changed';
  if (Date.now() - entry.at > maxAgeMs) return 'older than the max age';
  for (const [key, hash] of entry.deps) if (prints.get(key).hash !== hash) return 'changed: ' + key.slice(1);
  return null;
}

// --- running one file ---------------------------------------------------------------------------------------------------
// node --test prints "# tests N" (TAP) or "ℹ tests N" (spec); other runners just give an exit code.
function summaryOf(text) {
  const n = (name) => { const m = text.match(new RegExp(`^(?:#|ℹ) ${name} (\\d+(?:\\.\\d+)?)\\s*$`, 'm')); return m ? Number(m[1]) : 0; };
  return { tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), todo: n('todo'), cancelled: n('cancelled'), ms: n('duration_ms') };
}

const fill = (text, vars) => String(text).replace(/\{(scratch|work|tree|file)\}/g, (m, k) => vars[k] ?? m);

// work: this run's own folder for footprints and XDG homes, made BESIDE the project's scratch use, never above it
// (socket paths under the project's own temp folders are limited to about 108 bytes).
function runFile(s, file, work, index) {
  const state = path.join(work, `${index}`);
  fs.mkdirSync(state, { recursive: true });
  const footprint = path.join(state, 'footprint');
  const output = path.join(state, 'output.log');
  const vars = { scratch: s.scratch, work, tree: s.root, file };
  const env = { ...process.env };
  for (const k of [...(s.c.unsetEnv ?? []), 'NO_COLOR', 'NODE_TEST_CONTEXT', 'XYZ_PROMOTE_CHANGED', 'XYZ_PROMOTE_FULL']) delete env[k]; // NODE_TEST_CONTEXT: a nested node --test would talk to an outer runner; XYZ_PROMOTE_*: a nested xyz must not inherit a promote's scope
  const ignore = [work, ...(s.c.ignore ?? []).map(p => fill(p, vars))];
  const nolist = [os.tmpdir(), process.env.TMPDIR, ...(s.c.nolist ?? []).map(p => fill(p, vars))].filter(Boolean);
  Object.assign(env, Object.fromEntries(Object.entries(s.c.env ?? {}).map(([k, v]) => [k, fill(v, vars)])), {
    TERM: 'dumb', XDG_CONFIG_HOME: path.join(state, 'config'), XDG_STATE_HOME: path.join(state, 'state'), XDG_CACHE_HOME: path.join(state, 'cache'),
    XYZ_TEST_SCRATCH: s.scratch, XYZ_TEST_FOOTPRINT: footprint, XYZ_TEST_RECORDER: RECORDER_URL,
    XYZ_TEST_FOOTPRINT_IGNORE: ignore.join(':'), XYZ_TEST_FOOTPRINT_NOLIST: nolist.join(':'),
  });
  if (s.recorder === 'node') env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${RECORDER_IMPORT}`.trim();
  if (s.bundleArchive) {
    env.XYZ_ARCHIVE = s.bundleArchive;
    env.XYZ_ARCHIVE_ROOT = s.bundleRoot || s.root;
    env.XYZ_LOADER = LOADER_URL;
    if (!String(env.NODE_OPTIONS || '').includes(LOADER_IMPORT)) env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} ${LOADER_IMPORT}`.trim();
  }
  const run = s.c.run ?? ['node', '--test', '{file}'];
  let [cmd, args] = Array.isArray(run) ? [run[0], run.slice(1).map(a => fill(a, vars))] : ['sh', ['-c', fill(run, { ...vars, file: `'${file.replace(/'/g, `'\\''`)}'` })]];
  if (s.recorder === 'strace') { args = ['-f', '-qq', '-e', `trace=${STRACE_CALLS}`, '-o', `${footprint}.strace`, cmd, ...args]; cmd = 'strace'; }
  const fd = fs.openSync(output, 'w');
  const started = Date.now();
  // detached: its own process group, so an interrupt stops everything it started and its wrapper's traps clean up
  const child = spawn(cmd, args, { cwd: s.root, env, stdio: ['ignore', fd, fd], detached: true });
  fs.closeSync(fd);
  const done = new Promise((resolve) => {
    child.on('error', (e) => { fs.appendFileSync(output, `xyz test: could not start ${cmd}: ${e.message}\n`); resolve({ code: 127 }); });
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), signal }));
  });
  return { child, state, footprint, output, started, done, ignore, nolist };
}

// The strace recorder, for tests in any language (and for programs the Node recorder cannot see): what every process
// the file started opened, executed, checked or listed. Writes and failed opens for writing are not dependencies.
const STRACE_CALLS = 'open,openat,openat2,execve,execveat,stat,lstat,newfstatat,statx,access,faccessat,faccessat2,readlink,readlinkat';
function fromStrace(file, root, ignore, nolist) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  const under = (p, list) => list.some(pre => p === pre.replace(/\/$/, '') || p.startsWith(pre.replace(/\/?$/, '/')));
  const skip = ['/proc', '/sys', '/dev', path.dirname(file), ...ignore];
  const lines = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(/^(?:\d+\s+)?(\w+)\((?:AT_FDCWD, |\d+<[^>]*>, )?"((?:[^"\\]|\\.)*)"(.*)\)\s+=\s+(-?\d+)/);
    if (!m) continue;
    const [, call, raw, rest, result] = m;
    let p; try { p = path.resolve(root, JSON.parse(`"${raw}"`)); } catch { continue; }
    if (under(p, skip)) continue;
    let kind;
    if (/^open/.test(call)) {
      if (/O_WRONLY|O_RDWR|O_CREAT|O_TRUNC/.test(rest)) continue;
      kind = /O_DIRECTORY/.test(rest) && Number(result) >= 0 ? 'd' : 'f';
      if (Number(result) < 0) kind = 'e'; // it looked and found nothing: that absence is a dependency
    } else if (/^execve/.test(call)) { if (Number(result) < 0) continue; kind = 'f'; }
    else kind = 'e';
    if ((kind === 'd' || kind === 'e') && under(p, nolist)) continue;
    lines.add(`${kind}\t${p}`);
  }
  return [...lines].join('\n');
}

function readFootprint(file, toKey, extra = '') {
  let text = extra;
  try { text += '\n' + fs.readFileSync(file, 'utf8'); } catch { /* none */ }
  const keys = new Set();
  for (const line of text.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab !== 1) continue;
    keys.add(toKey(line[0], line.slice(2)));
  }
  return [...keys].sort();
}

// The latest whole-suite run, for `xyz arrive` / `xyz lanes` and the next agent. Best effort: a run never fails over it.
function writeStatus(s, who, result, remote = false) {
  let lane = null;
  try { lane = JSON.parse(fs.readFileSync(path.join(s.root, '.xyz-lane'), 'utf8')); } catch { /* not a lane */ }
  let laneWho = null;
  if (lane?.id) { try { laneWho = JSON.parse(fs.readFileSync(path.join(s.p.z, 'lanes', lane.id, 'lane.json'), 'utf8')).who; } catch { /* unknown */ } }
  // Where we stand decides, not only an inherited variable: a project's own tests can run xyz inside a check.
  const tree = lane?.id ? `lane ${lane.id}` : s.root === s.p.y ? 'Y' : process.env.XYZ_CHECK_COPY ? 'check' : s.root;
  const isWhole = sameFiles(s.files, s.all);
  const status = remote
    ? { ...result, who: who || laneWho || result.who || null, version: process.env.XYZ_VERSION || null, tree }
    : { at: new Date().toISOString(), who: who || laneWho || null, version: process.env.XYZ_VERSION || null, tree, full: s.full, ...result };
  // A green whole run on a tree that held still from start to finish is a confirmation: a later promote of
  // exactly this content can stand on it instead of running the suite again. Best effort, like the status itself.
  if (!remote && isWhole && result.passed && !result.interrupted && s.treeAtStart) {
    try {
      const now = treeNow(s.p, s.root);
      if (now === s.treeAtStart) { status.treeHash = now; status.salt = testSalt(s.p, s.root); }
    } catch { /* the confirmation is a bonus, never a reason to fail a run */ }
  }
  try {
    fs.mkdirSync(s.status, { recursive: true });
    // A remote run has its own file: a machine without this one's paths or tools must not repaint the suite here as
    // failed (or passed). Its promote checks still count as the promote check.
    // Whole-suite runs write last.json (local) or last-remote.json (remote); partial runs (spot checks, alone
    // re-judges) write last-partial.json so the caller can still read the result without overwriting the suite.
    const names = isWhole
      ? (remote ? ['last-remote.json'] : ['last.json'])
      : ['last-partial.json'];
    if (isWhole && tree === 'check') names.push('last-check.json');
    for (const name of names) {
      const tmp = path.join(s.status, `${name}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(status, null, 2) + '\n');
      fs.renameSync(tmp, path.join(s.status, name));
    }
  } catch (error) { console.error(`# could not write the run status: ${error.message}`); }
}
const sameFiles = (a, b) => a.length === b.length && [...a].sort().every((f, i) => f === [...b].sort()[i]);

// Runs this command again inside a memory-capped systemd scope; its exit code, or null when there is no cap or no scope.
function inMemoryScope(s) {
  const max = process.env.XYZ_TEST_MEMORY_MAX ?? s.c.memoryMax ?? '0';
  if (!max || max === '0' || process.env.XYZ_TEST_SCOPED === '1') return null;
  const scope = ['--user', '--scope', '--quiet', '-p', `MemoryMax=${max}`, '-p', 'MemorySwapMax=0'];
  // probe first: a missing user bus must not look like a test failure
  if (spawnSync('systemd-run', [...scope, 'true'], { stdio: 'ignore' }).status !== 0) return null;
  const inner = spawnSync('systemd-run', [...scope, process.execPath, ...process.argv.slice(1)],
    { stdio: 'inherit', env: { ...process.env, XYZ_TEST_SCOPED: '1' } });
  return inner.status ?? 130;
}

// --- the machine's load -------------------------------------------------------------------------------------------------
// Other agents' suites, live apps and builds share the machine. A timing test judged "alone" at load 40 on 8 cores is not
// alone, so: start fewer jobs when it is already busy, wait (bounded) for quiet before each alone re-judge, and say the
// load on every failure. XYZ_TEST_LOAD overrides the reading (for tests of this file).
const CORES = os.availableParallelism();
const load = () => Number(process.env.XYZ_TEST_LOAD ?? os.loadavg()[0]);
const loadText = () => `load ${load().toFixed(1)} on ${CORES} cores`;
async function waitForQuiet(say) {
  const maxMs = Number(process.env.XYZ_TEST_QUIET_WAIT_S ?? 600) * 1000, t0 = Date.now();
  if (load() < CORES) return null;
  say(`#   waiting for the machine to quieten (${loadText()}) before judging alone, at most ${Math.round(maxMs / 60000)} min`);
  while (load() >= CORES && Date.now() - t0 < maxMs) await new Promise(r => setTimeout(r, Math.min(3000, maxMs)));
  const waited = Math.round((Date.now() - t0) / 1000);
  return load() < CORES ? `waited ${waited}s for quiet` : `still busy after ${waited}s (${loadText()}), ran anyway`;
}
// When the machine is busy and a remote is configured, send the alone re-judge there instead of waiting.
// Returns the target if we should go remote, null otherwise.
function remoteForAlone(p, flags, file) {
  if (flags.local || process.env.XYZ_TEST_REMOTE === '0' || process.env.XYZ_TEST_REMOTE === 'false') return null;
  if (load() < CORES) return null;
  if (file && matchAny(file, localOnlyOf(p))) return null;
  const r = p.config.tests?.remote ?? {};
  const name = r.boat || r.host || null;
  if (!name) return null;
  const t = targetOf(name);
  if (!t) return null;
  // Only when the project explicitly opts in (whenBusy or whenBusyAlone)
  if (!r.whenBusy && !r.whenBusyAlone) return null;
  return t;
}

/** Relative paths changed in this tree (lane vs base, or Y vs live X / last save). */
function changedPaths(p, root) {
  const skip = [...(p.config.skip ?? []), '.xyz-lane', ...(p.config.deps ?? []), 'node_modules', '.venv', 'venv'];
  let base = null;
  try {
    const { id } = JSON.parse(fs.readFileSync(path.join(root, '.xyz-lane'), 'utf8'));
    base = JSON.parse(fs.readFileSync(path.join(p.z, 'lanes', id, 'base.json'), 'utf8'));
  } catch {
    let cur = null; try { cur = path.basename(fs.readlinkSync(path.join(p.x, 'current'))).replace(/\.xyz$/, ''); } catch {}
    base = cur ? loadSnapshot(p.z, cur).files : (latestSnapshot(p.z)?.files ?? {});
  }
  const now = scan(root, p.z, { skip, prev: base }).files;
  const d = diffTrees(base, now);
  return new Set([...d.added, ...d.changed, ...d.removed]);
}

// --- the run ------------------------------------------------------------------------------------------------------------
export async function testCli({ p, rest, flags, who, fail }) {
  const root = treeRoot() ?? p.y;
  let filesArg = rest;
  if (flags.changed && !rest.length) {
    const tmp = settings(p, root, flags, []);
    const changed = changedPaths(p, root);
    if (!changed.size) { console.log('# xyz test --changed: no changed files; nothing to run.'); return; }
    filesArg = affectedTestFiles(p, changed, { all: tmp.all, root }).files;
    if (!filesArg.length) { console.log(`# xyz test --changed: 0 test files affected by ${changed.size} changed file${changed.size === 1 ? '' : 's'}.`); return; }
    console.log(`# xyz test --changed: ${filesArg.length} test file${filesArg.length === 1 ? '' : 's'} affected by ${changed.size} changed file${changed.size === 1 ? '' : 's'}`);
  }
  // A promote's own check only runs the test files the files changed vs live can affect (XYZ_PROMOTE_CHANGED), unless
  // XYZ_PROMOTE_FULL=1 (--full-check) or a core file changed. --full ignores the scope and runs the whole suite.
  const promoteChanged = String(process.env.XYZ_PROMOTE_CHANGED ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  if (!rest.length && !flags.full && process.env.XYZ_VERSION && process.env.XYZ_PROMOTE_FULL !== '1' && promoteChanged.length) {
    const tmp = settings(p, root, flags, []);
    const aff = affectedTestFiles(p, promoteChanged, { all: tmp.all, root });
    console.log(aff.reason === 'core'
      ? `# xyz test: promote check — core changed (${aff.core.join(', ')}): running the whole suite`
      : `# xyz test: promote check — ${aff.files.length} of ${aff.all.length} test files affected by ${promoteChanged.length} changed file${promoteChanged.length === 1 ? '' : 's'} (${promoteChanged.slice(0, 4).join(', ')}${promoteChanged.length > 4 ? ', …' : ''})`);
    if (!aff.files.length) { console.log('# xyz test: promote check — nothing affected; passing without running tests.'); return; }
    filesArg = aff.files;
  }
  const s = settings(p, root, flags, filesArg);
  if (!s.files.length) fail(`no test files match ${JSON.stringify(s.c.files ?? 'tests/*.test.mjs')} in ${root}. Say where they are in xyz.json: "tests": { "files": "..." }`);
  for (const f of s.files) if (!fs.existsSync(path.join(root, f))) fail(`no test file ${f} in ${root}`);
  if (!['node', 'strace', 'none'].includes(s.recorder)) fail(`xyz.json tests.recorder is "${s.recorder}"; it can be "node", "strace" or "none"`);
  if (s.recorder === 'strace' && spawnSync('strace', ['-V'], { stdio: 'ignore' }).status !== 0) fail('tests.recorder is "strace" but strace is not installed (sudo apt install strace), or use "node" / "none"');
  // a memory cap wraps the whole command (the remote part too), once
  const scoped = inMemoryScope(s);
  if (scoped !== null) { process.exitCode = scoped; return; }
  // one full suite at a time per project (a promote's own check already holds the turn); spot checks don't wait
  // XYZ_VERSION is set only for a promote's own check, which already holds the turn
  const whole = sameFiles(s.files, s.all);
  // The tree's content identity before anything runs: the pass only vouches for a tree that held still throughout.
  if (whole) {
    try { s.treeAtStart = treeNow(p, root); } catch { /* best effort */ }
  }
  // Remote when asked (--remote, XYZ_TEST_REMOTE), or when the queue here is busy and the project says whenBusy
  // (a promote's check sets XYZ_TEST_REMOTE itself when it went there instead of waiting).
  let target = remoteAsked(p, flags, fail);
  const queued = whole && !flags['no-wait'] && !process.env.XYZ_VERSION;
  const busy = !target && queued && !flags.local && queueNow(p).length ? remoteWhenBusy(p) : null;
  if (busy) { console.error(`xyz: the full-suite queue here is busy; going to ${busy.label} instead of waiting`); target = busy; }
  const fallback = process.env.XYZ_TEST_REMOTE_FALLBACK === '1';
  if (fallback) delete process.env.XYZ_TEST_REMOTE_FALLBACK;
  if (target) {
    const pats = localOnlyOf(p);
    const here = whole ? s.all.filter((f) => matchAny(f, pats)) : [];
    if (here.length && here.length < s.all.length) {
      // split: the files that need this machine run here while the rest run there; together, the whole suite
      console.error(`xyz: split run: ${here.length} file${here.length === 1 ? '' : 's'} here (localOnly), ${s.all.length - here.length} on ${target.label}`);
      const prefix = `[${target.label}] `;
      const [r, mine] = await Promise.all([
        runRemote(s, { p, target, who, whole: true, localOnly: pats, prefix }),
        runSuite({ ...s, files: here }, { p, flags, who, fail, label: 'here' }),
      ]);
      if (!r) {
        if (!busy && !fallback) { console.error(`xyz: ${target.label} couldn't be reached; only the localOnly files ran`); process.exitCode = 1; return; }
        console.error('xyz: running the rest here instead');
        const rest = await runSuite({ ...s, files: s.all.filter((f) => !here.includes(f)) }, { p, flags, who, fail, label: 'here' });
        writeStatus(s, who, merge(mine, rest, 'here'));
        process.exitCode = mine.passed && rest.passed ? 0 : 1;
        return;
      }
      const there = r.status ?? { files: s.all.length - here.length, tests: 0, pass: 0, fail: 0, passed: false, failedFiles: [], lost: true };
      writeStatus(s, who, merge(mine, there, `${here.length} here, ${s.all.length - here.length} on ${target.label}`));
      process.exitCode = mine.passed && r.code === 0 ? 0 : 1;
      return;
    }
    const r = await runRemote(s, { p, target, who, whole });
    if (r) {
      if (whole && r.status) writeStatus(s, who, { ...r.status, where: target.label }, true);
      process.exitCode = r.code;
      return;
    }
    if (!busy && !fallback) { process.exitCode = 1; return; }
    console.error('xyz: running here instead, in turn');
  }
  const giveBack = queued || (target && !process.env.XYZ_IN_TURN) ? takeTurn(p, { label: `xyz test${s.full ? ' --full' : ''} in ${path.basename(root)}`, who }) : () => {};
  let ownBundle = null;
  if (process.env.XYZ_ARCHIVE && fs.existsSync(process.env.XYZ_ARCHIVE)) {
    s.bundleArchive = process.env.XYZ_ARCHIVE;
    s.bundleRoot = process.env.XYZ_ARCHIVE_ROOT || root;
  } else if (p.config.bundle && s.recorder === 'node') {
    const ram = RAM(); fs.mkdirSync(ram, { recursive: true });
    ownBundle = path.join(ram, `${p.name}-test-${Date.now()}-${process.pid}.xyz`);
    packArchive(p, { outPath: ownBundle, includeX: false, includeZ: true, zOnlyBuffer: true, yRoot: root, flags: FLAGS.UNSEALED });
    s.bundleArchive = ownBundle;
    s.bundleRoot = root;
  }
  try { await runSuite(s, { p, flags, who, fail }); } finally {
    if (ownBundle) { try { fs.rmSync(ownBundle, { force: true }); } catch {} }
    giveBack();
  }
}

// Two parts of one whole suite (split runs) as one status.
function merge(a, b, where) {
  const sum = (k) => (a[k] || 0) + (b[k] || 0);
  return {
    files: sum('files'), ran: sum('ran'), fromBuffer: sum('fromBuffer'), notRun: sum('notRun'),
    tests: sum('tests'), pass: sum('pass'), fail: sum('fail'),
    failedFiles: [...(a.failedFiles ?? []), ...(b.failedFiles ?? [])], failedLoad: { ...(a.failedLoad ?? {}), ...(b.failedLoad ?? {}) },
    cores: a.cores, passedOnlyAlone: sum('passedOnlyAlone'), seconds: Math.max(a.seconds || 0, b.seconds || 0),
    passed: !!(a.passed && b.passed), interrupted: !!(a.interrupted || b.interrupted), where: `split: ${where}`,
  };
}
const matchAny = (file, patterns) => patterns.some((pat) => globRe(pat).test(file));

async function runSuite(s, { p, flags, who, fail }) {
  const root = s.root;

  const { toKey, fromKey } = keyer(root);
  const salt = saltOf(s);
  // How many files may run now: decided again before every start, so a busy start widens as the machine quietens
  // and narrows when another agent's suite begins. Our own running files are taken out of the load first.
  // An explicit --jobs / XYZ_TEST_JOBS is obeyed as given.
  const maxJobs = s.jobs;
  let running = new Set();
  const jobsNow = () => s.jobsAsked ? maxJobs : Math.max(1, Math.min(maxJobs, Math.floor(CORES - Math.max(0, load() - running.size))));
  const startJobs = jobsNow();
  const jobsNote = s.jobsAsked || maxJobs === 1 ? '' : startJobs < maxJobs ? ` (${startJobs} for now: the machine is busy, ${loadText()}; more as it quietens)` : ', fewer if the machine gets busy';
  const buffer = loadBuffer(s.buffer);
  const prints = new Prints(fromKey);
  const maxAgeMs = s.maxAgeHours * 3600_000;
  const mine = { entries: {}, dropped: {}, durations: {}, alone: {} };

  const work = fs.mkdtempSync(path.join(s.scratch, 'xyzt-'));
  const log = s.log ? (fs.mkdirSync(path.dirname(s.log), { recursive: true }), fs.openSync(s.log, 'a')) : null;
  const say = (line) => { console.log(line); if (log !== null) fs.writeSync(log, line + '\n'); };

  const fromBuffer = [];
  const toRun = [];
  for (const file of s.files) {
    const reason = s.full ? 'full run' : staleReason(buffer.entries[file], salt, prints, maxAgeMs);
    if (reason) toRun.push({ file, reason }); else fromBuffer.push(file);
  }
  const expected = (f) => buffer.durations[f] ?? 30_000; // an unknown file starts early, in case it is a long one
  const together = toRun.filter((t) => !buffer.alone[t.file]).sort((a, b) => expected(b.file) - expected(a.file));
  const alone = toRun.filter((t) => buffer.alone[t.file]);
  say(`# xyz test: ${s.files.length} files — ${fromBuffer.length} from the buffer, ${toRun.length} to run (${together.length} side by side on up to ${maxJobs} job${maxJobs === 1 ? '' : 's'}${jobsNote}, ${alone.length} alone)`);
  for (const t of toRun.slice(0, 40)) say(`#   run ${t.file}: ${t.reason}`);
  if (toRun.length > 40) say(`#   ...and ${toRun.length - 40} more`);

  const results = new Map(); // file -> { ok, summary, loadSensitive }
  const retry = []; // failed beside others: judged alone
  let index = 0;
  let paused = false; // --bail: start nothing new beside others until the failures are judged alone
  let halted = false; // a failure alone with --bail, or an interrupt
  let interrupted = false;
  let finished = 0;
  const t0 = Date.now();
  // A whole-suite run leaves what it is doing in Z/tests/running.json, so `xyz arrive`/`xyz lanes`/`xyz status` can say
  // "Running: 120/728 files · 8 min in" while it runs. Removed when the run ends; a dead pid reads as nothing.
  const isWhole = sameFiles(s.files, s.all);
  const runningFile = path.join(s.status, 'running.json');
  let runTree = null;
  try { const lane = JSON.parse(fs.readFileSync(path.join(s.root, '.xyz-lane'), 'utf8')); if (lane?.id) runTree = `lane ${lane.id}`; } catch { /* not a lane */ }
  runTree ??= s.root === s.p.y ? 'Y' : process.env.XYZ_CHECK_COPY ? 'check' : s.root;
  const writeRunning = () => {
    if (!isWhole) return;
    try {
      fs.mkdirSync(s.status, { recursive: true });
      const tmp = `${runningFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, start: startOf(process.pid), who: who || null, version: process.env.XYZ_VERSION || null, tree: runTree, started: t0, files: s.files.length, total: toRun.length, done: finished, fromBuffer: fromBuffer.length, seconds: Math.round((Date.now() - t0) / 1000) }) + '\n');
      fs.renameSync(tmp, runningFile);
    } catch { /* best effort, like the status */ }
  };
  const clearRunning = () => {
    if (!isWhole) return;
    try {
      const cur = JSON.parse(fs.readFileSync(runningFile, 'utf8'));
      if (cur.pid === process.pid && cur.start === startOf(process.pid)) fs.rmSync(runningFile, { force: true });
    } catch { /* already gone */ }
  };
  // The terminal gets failures and a line every tenth of the way (or every 15 s, whichever comes first); the log gets every file.
  const note = (line) => { if (log !== null) fs.writeSync(log, line + '\n'); };
  const progressMs = Math.max(1, Number(process.env.XYZ_TEST_PROGRESS_S ?? 15)) * 1000;
  let lastProgressAt = t0;
  const progress = () => {
    finished++;
    const step = Math.max(1, Math.round(toRun.length / 10));
    const now = Date.now();
    if (finished % step === 0 || finished === toRun.length || now - lastProgressAt >= progressMs) {
      lastProgressAt = now;
      console.log(`# ${finished}/${toRun.length} run · ${((now - t0) / 1000).toFixed(0)}s`);
    }
    writeRunning();
  };
  writeRunning();

  const keep = (file, run, summary) => {
    const keys = readFootprint(run.footprint, toKey, s.recorder === 'strace' ? fromStrace(`${run.footprint}.strace`, s.root, run.ignore, run.nolist) : '');
    mine.durations[file] = summary.ms || Date.now() - run.started;
    const deps = [];
    for (const key of keys) {
      const print = prints.get(key);
      // Changed while the file ran (or after): this pass cannot vouch for what is there now.
      if (print.mtime >= run.started - 1000) { prints.forget(key); return 'changed while it ran: ' + key.slice(1); }
      deps.push([key, print.hash]);
    }
    if (s.recorder === 'none') return null;
    if (!deps.some(([key]) => key === 'f' + file)) return `no footprint was recorded${s.recorder === 'node' ? ' (not run by Node? try "recorder": "strace")' : ''}`;
    mine.entries[file] = { salt, at: run.started, tests: summary.tests, pass: summary.pass, skipped: summary.skipped, todo: summary.todo, ms: mine.durations[file], deps };
    return null;
  };

  const finish = async (task, run, isAlone) => {
    const { code } = await run.done;
    running.delete(run);
    const text = fs.readFileSync(run.output, 'utf8');
    const summary = summaryOf(text);
    const ok = code === 0 && summary.fail === 0 && !interrupted;
    if (log !== null) fs.writeSync(log, `# xyz test: ${task.file}${isAlone ? ' (alone)' : ''}\n${text}`);
    // stopped by an interrupt: neither a pass nor a failure; it counts as not run
    if (interrupted && !ok) return;
    if (ok) {
      const notKept = keep(task.file, run, summary);
      const loadSensitive = isAlone && task.failedTogether;
      if (loadSensitive) mine.alone[task.file] = true;
      results.set(task.file, { ok: true, summary, loadSensitive });
      const line = `ok   ${task.file} (${((summary.ms || Date.now() - run.started) / 1000).toFixed(1)}s, ${summary.tests} tests${loadSensitive ? ', failed beside others, passed alone' : ''}${notKept ? `; not buffered: ${notKept}` : ''})`;
      if (loadSensitive) say(line); else note(line);
      progress();
    } else if (!isAlone && !interrupted && maxJobs > 1) {
      task.failedTogether = true;
      retry.push(task);
      say(`again ${task.file} failed beside others (exit ${code}, ${summary.fail} failing); it runs again alone`);
      if (s.bail) paused = true;
    } else if (!interrupted && !task.secondTry && load() >= CORES) {
      // failed alone, but on a busy machine: one more try once it is quiet before it counts as a failure
      task.secondTry = true;
      retry.push(task);
      say(`again ${task.file} failed alone at ${loadText()}; one more try once the machine is quiet`);
    } else {
      mine.entries[task.file] = null; mine.dropped[task.file] = Date.now();
      results.set(task.file, { ok: false, summary, output: run.output, load: Number(load().toFixed(1)) });
      say(`FAIL ${task.file} (exit ${code}, ${summary.fail} failing; ${loadText()}${task.quiet ? `; ${task.quiet}` : ''})`);
      if (s.bail) halted = true;
      progress();
    }
  };

  const stopAll = () => { for (const run of running) { try { process.kill(-run.child.pid, 'SIGTERM'); } catch { /* gone */ } } };
  const onSignal = () => { interrupted = true; halted = true; stopAll(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal); // a remote run whose connection dropped

  const runAlone = async (task) => {
    // When the machine is busy and a remote is configured, send the alone re-judge there instead of waiting.
    const aloneTarget = remoteForAlone(p, flags, task.file);
    if (aloneTarget) {
      say(`#   ${task.file}: machine busy (${loadText()}); sending alone re-judge to ${aloneTarget.label}`);
      // whole: false + full: true + jobs: 1 so this single file runs fresh and alone on the remote (no redundant retry)
      const r = await runRemote({ ...s, files: [task.file], full: true, jobs: 1, jobsAsked: true }, { p, target: aloneTarget, who, whole: false, prefix: `[${aloneTarget.label}] ` });
      if (r && r.status) {
        const remoteResult = r.status;
        const passed = r.code === 0 && !!remoteResult.passed && !remoteResult.failedFiles?.includes(task.file);
        const summary = {
          tests: remoteResult.tests || 1,
          pass: passed ? (remoteResult.pass ?? remoteResult.tests ?? 1) : (remoteResult.pass || 0),
          fail: passed ? 0 : (remoteResult.fail || 1),
          skipped: 0,
          todo: 0,
        };
        if (!passed) {
          task.secondTry = true;
          // Don't retry again locally; record the failure
          mine.entries[task.file] = null; mine.dropped[task.file] = Date.now();
          results.set(task.file, { ok: false, summary, output: '/dev/null', load: Number(load().toFixed(1)), remote: aloneTarget.label });
          say(`FAIL ${task.file} (remote ${aloneTarget.label}; ${loadText()})`);
          if (s.bail) halted = true;
          progress();
        } else {
          const loadSensitive = !!task.failedTogether;
          if (loadSensitive) mine.alone[task.file] = true;
          results.set(task.file, { ok: true, summary, loadSensitive, load: Number(load().toFixed(1)), remote: aloneTarget.label });
          say(`PASS ${task.file} (remote ${aloneTarget.label})`);
          progress();
        }
        return;
      }
      // Remote failed; fall back to local wait
      say(`#   ${aloneTarget.label} couldn't be reached; falling back to local wait`);
    }
    task.quiet = await waitForQuiet(say);
    if (halted) return;
    const run = runFile(s, task.file, work, ++index);
    running.add(run);
    await finish(task, run, true);
  };
  // Side by side, longest first. With --bail, a failure beside others pauses new starts until it has been judged alone;
  // only a failure alone stops the rest.
  while (!halted) {
    paused = false;
    await new Promise((resolve) => {
      const next = () => {
        while (!halted && !paused && running.size < jobsNow() && together.length) {
          const task = together.shift();
          const run = runFile(s, task.file, work, ++index);
          running.add(run);
          finish(task, run, false).then(next, (error) => { say(`error ${task.file}: ${error.stack || error}`); halted = true; next(); });
        }
        if (!running.size) resolve();
      };
      next();
    });
    while (retry.length && !halted) await runAlone(retry.shift());
    if (!together.length) break;
  }
  for (const task of alone) { if (halted) break; await runAlone(task); }
  while (retry.length && !halted) await runAlone(retry.shift());

  saveBuffer(s.buffer, mine);

  const ran = [...results.values()];
  const failed = [...results.entries()].filter(([, r]) => !r.ok);
  const notRun = s.files.filter((f) => !results.has(f) && !fromBuffer.includes(f));
  const total = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 };
  for (const r of ran) for (const k of Object.keys(total)) total[k] += r.summary[k] || 0;
  const projected = { tests: 0, pass: 0, skipped: 0, todo: 0 };
  for (const f of fromBuffer) { const e = buffer.entries[f]; for (const k of Object.keys(projected)) projected[k] += e[k] || 0; }
  for (const [file, r] of failed) {
    say(`\n# ---- ${file} ----`);
    say(fs.readFileSync(r.output, 'utf8').split('\n').slice(-200).join('\n'));
  }
  const passed = !failed.length && !notRun.length && !interrupted;
  const loadSensitive = ran.filter((r) => r.loadSensitive).length;
  say(`\n# ran ${ran.length} files: ${total.tests} tests, ${total.pass} pass, ${total.fail} fail, ${total.skipped} skipped, ${total.todo} todo${loadSensitive ? `; ${loadSensitive} passed only alone` : ''}`);
  say(`# from the buffer ${fromBuffer.length} files: ${projected.tests} tests, ${projected.pass} pass (unchanged since they passed)`);
  if (notRun.length) say(`# not run (stopped): ${notRun.length} files`);
  say(`# suite: ${total.tests + projected.tests} tests, ${total.pass + projected.pass} pass, ${total.fail} fail · ${((Date.now() - t0) / 1000).toFixed(0)}s · ${passed ? 'passed' : 'NOT PASSED'}`);
  const result = {
    files: s.files.length, ran: ran.length, fromBuffer: fromBuffer.length, notRun: notRun.length,
    tests: total.tests + projected.tests, pass: total.pass + projected.pass, fail: total.fail,
    failedFiles: failed.map(([file]) => file), failedLoad: Object.fromEntries(failed.map(([file, r]) => [file, r.load])), cores: CORES,
    passedOnlyAlone: loadSensitive,
    seconds: Math.round((Date.now() - t0) / 1000), passed, interrupted,
  };
  writeStatus(s, who, result);
  clearRunning();

  if (process.env.XYZ_TEST_KEEP === '1') say(`# kept ${work}`);
  else { try { fs.rmSync(work, { recursive: true, force: true }); } catch (error) { console.error(`# could not remove ${work}: ${error.message}`); } }
  if (log !== null) fs.closeSync(log);
  process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal); process.removeListener('SIGHUP', onSignal);
  process.exitCode = interrupted ? 130 : failed.length || notRun.length ? 1 : 0;
  return result;
}

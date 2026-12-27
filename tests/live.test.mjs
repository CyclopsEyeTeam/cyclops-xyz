import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, readlinkSync, readdirSync, mkdirSync, chmodSync, utimesSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';

function adopted(files, config = {}) {
  const root = tmp('root-'), folder = tree(join(tmp('work-'), 'LiveApp'), files);
  assert.equal(xyz(root, ['adopt', folder]).code, 0);
  const cfg = join(root, 'LiveApp', 'xyz.json');
  writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, 'utf8')), ...config }));
  return { root, folder, home: join(root, 'LiveApp') };
}

// ---- try in RAM ----
test('try runs a command on a RAM copy of Y and cleans up', () => {
  const { root, folder } = adopted({ 'src/a.js': 'a', 'node_modules/dep/i.js': 'd' }, { deps: ['node_modules'] });
  const r = xyz(root, ['try', `node -e "const f=require('fs');process.exit(f.existsSync('src/a.js')&&f.existsSync('node_modules/dep/i.js')?0:3)"`], { cwd: folder });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(existsSync(join(root, '.ram')) ? readdirSync(join(root, '.ram')) : [], []);
  assert.match(xyz(root, ['liveapp']).out, /Last RAM try: .* passed/);
});

test("a failing try passes its exit code through and is remembered", () => {
  const { root, folder, home } = adopted({ 'a.txt': 'a' });
  const r = xyz(root, ['try', 'exit 7'], { cwd: folder });
  assert.equal(r.code, 7);
  const last = readFileSync(join(home, 'Z', 'tries.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1);
  assert.equal(last.ok, false); assert.equal(last.code, 7);
});

test('a project too big for RAM is refused with its size', () => {
  const { root, folder } = adopted({ 'big.bin': Buffer.alloc(2 * 1024 * 1024) }, { tryMaxMB: 1 });
  const r = xyz(root, ['try', 'true'], { cwd: folder });
  assert.equal(r.code, 1); assert.match(r.out, /2(\.\d)? MB/);
});

// ---- promote and rollback ----
test('promote makes Y live in X, and rollback goes back', () => {
  const { root, folder, home } = adopted({ 'app.js': 'v1' });
  assert.equal(xyz(root, ['promote', '--yes'], { cwd: folder }).code, 0);
  const v1 = readlinkSync(join(home, 'X', 'current'));
  assert.equal(readFileSync(join(home, 'X', 'current', 'app.js'), 'utf8'), 'v1');
  writeFileSync(join(folder, 'app.js'), 'v2');
  assert.equal(xyz(root, ['promote', '--yes'], { cwd: folder }).code, 0);
  assert.equal(readFileSync(join(home, 'X', 'current', 'app.js'), 'utf8'), 'v2');
  const rb = xyz(root, ['rollback', '--yes'], { cwd: folder });
  assert.equal(rb.code, 0, rb.out);
  assert.equal(readlinkSync(join(home, 'X', 'current')), v1);
  assert.equal(readFileSync(join(home, 'X', 'current', 'app.js'), 'utf8'), 'v1');
  assert.match(xyz(root, ['liveapp']).out, /Live: v1 /);
});

test('a failing check leaves X as it was', () => {
  const { root, folder, home } = adopted({ 'app.js': 'v1' }, { check: 'exit 1' });
  const r = xyz(root, ['promote', '--yes'], { cwd: folder });
  assert.equal(r.code, 1); assert.match(r.out, /check failed/i);
  assert.equal(existsSync(join(home, 'X', 'current')), false);
});

test('services are only restarted once they run from X', () => {
  const bin = tmp('bin-'), calls = join(bin, 'calls');
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$@" >> ${calls}\n`); chmodSync(join(bin, 'systemctl'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const a = adopted({ 'app.js': 'v1' }, { services: ['demo.service'] });
  xyz(a.root, ['promote', '--yes'], { cwd: a.folder, env });
  assert.equal(existsSync(calls), false, 'no restart while services still run from Y');
  assert.match(xyz(a.root, ['liveapp']).out, /live services still run from Y/);
  const b = adopted({ 'app.js': 'v1' }, { services: ['demo.service'], servicesFromX: true });
  xyz(b.root, ['promote', '--yes'], { cwd: b.folder, env });
  assert.match(readFileSync(calls, 'utf8'), /--user restart demo\.service/);
});

test('rollback with nothing before says so', () => {
  const { root, folder } = adopted({ 'app.js': 'v1' });
  xyz(root, ['promote', '--yes'], { cwd: folder });
  const r = xyz(root, ['rollback', '--yes'], { cwd: folder });
  assert.equal(r.code, 1); assert.match(r.out, /nothing to roll back to/);
});

test('live versions have plain numbers', () => {
  const { root, folder } = adopted({ 'app.js': 'v1' });
  assert.match(xyz(root, ['promote'], { cwd: folder }).out, /Live now: v1\b/);
  writeFileSync(join(folder, 'app.js'), 'v2');
  assert.match(xyz(root, ['promote'], { cwd: folder }).out, /Live now: v2\b/);
  assert.match(xyz(root, ['rollback'], { cwd: folder }).out, /Live now: v1\b/);
  assert.match(xyz(root, ['liveapp']).out, /Live: v1 /);
});

test('promote --no-check and skipCheckOnly skip the check honestly, while XYZ_PROMOTE_CHANGED names what changed', () => {
  const marker = join(tmp('chk-'), 'changed.txt');
  const { root, folder, home } = adopted(
    { 'app.js': 'v1', 'README.md': 'v1' },
    { check: `printf "%s" "$XYZ_PROMOTE_CHANGED" > "${marker}"`, skipCheckOnly: ['*.md', 'docs/**'] },
  );
  // First promote has no live version yet so check runs.
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  // Changing only a skipCheckOnly file skips the check automatically and notes it.
  writeFileSync(join(folder, 'README.md'), 'v2');
  const docProm = xyz(root, ['promote'], { cwd: folder });
  assert.equal(docProm.code, 0);
  assert.match(docProm.out, /skipCheckOnly/);
  assert.equal(readFileSync(join(home, 'X/current/README.md'), 'utf8'), 'v2');
  // Changing code runs the check and passes XYZ_PROMOTE_CHANGED.
  writeFileSync(join(folder, 'app.js'), 'v2');
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  assert.equal(readFileSync(marker, 'utf8'), 'app.js');
  // --no-check skips even a failing check and notes it in the receipt.
  const b = adopted({ 'app.js': 'v1' }, { check: 'exit 1' });
  const forced = xyz(b.root, ['promote', '--no-check'], { cwd: b.folder });
  assert.equal(forced.code, 0);
  assert.match(forced.out, /check skipped \(--no-check\)/);
  assert.equal(readFileSync(join(b.home, 'X/current/app.js'), 'utf8'), 'v1');
});

test('xyz lane --live starts cleanly from live X even when Y has other changes', () => {
  const { root, folder, home } = adopted({ 'app.js': 'v1', 'notes.md': 'v1' });
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  // Someone edits app.js in Y (unpromoted).
  writeFileSync(join(folder, 'app.js'), 'broken-in-Y');
  xyz(root, ['save', 'wip in Y'], { cwd: folder });
  // Start a lane directly from live X.
  const opened = xyz(root, ['lane', '--live', 'quick doc tweak', '--json'], { cwd: folder });
  assert.equal(opened.code, 0);
  const lane = JSON.parse(opened.out);
  assert.equal(readFileSync(join(lane.path, 'app.js'), 'utf8'), 'v1', 'lane starts from live X, not Y');
  writeFileSync(join(lane.path, 'notes.md'), 'v2');
  assert.equal(xyz(root, ['promote'], { cwd: lane.path }).code, 0);
  assert.equal(readFileSync(join(home, 'X/current/notes.md'), 'utf8'), 'v2');
  assert.equal(readFileSync(join(home, 'X/current/app.js'), 'utf8'), 'v1', 'Y wip stayed out of X');
});

test('promote check runs only the test files the changed files affect, unless a core file changed or --full-check', () => {
  const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;
  const marks = tmp('marks-');
  const mark = (name) => `appendFileSync(${JSON.stringify(join(marks, name))}, 'ran\\n');`;
  const { root, folder, home } = adopted({
    'src/a.mjs': 'export const a = 1;\n',
    'src/b.mjs': 'export const b = 2;\n',
    'tests/a.test.mjs': `import { appendFileSync } from 'node:fs'; import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../src/a.mjs'; ${mark('a')} test('a', () => assert.equal(a, 1));\n`,
    'tests/b.test.mjs': `import { appendFileSync } from 'node:fs'; import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../src/b.mjs'; ${mark('b')} test('b', () => assert.equal(b, 2));\n`,
  }, { tests: { files: 'tests/*.test.mjs', core: ['src/a.mjs'] }, check: `"${process.execPath}" "${BIN}" test --bail` });
  const env = { XYZ_TEST_LOAD: '0', XYZ_CHECK_STREAM: '1' };
  const lines = (name) => { try { return readFileSync(join(marks, name), 'utf8').trim().split('\n').length; } catch { return 0; } };
  const plan = (args = []) => JSON.parse(xyz(root, ['promote', '--dry-run', '--json', ...args], { cwd: folder, env }).out);
  // Back-date file mtimes so a pass right after an edit is buffered (the buffer only keeps files unchanged while they ran).
  const old = new Date(Date.now() - 3600_000);
  const age = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) age(p); else utimesSync(p, old, old); } utimesSync(dir, old, old); };
  const editFile = (rel, body) => { writeFileSync(join(folder, rel), body); utimesSync(join(folder, rel), old, old); };
  age(folder);

  // prime the buffer and promote v1 (nothing live yet: the check runs the whole suite, from the buffer)
  assert.equal(xyz(root, ['test', '--jobs', '2'], { cwd: folder, env }).code, 0);
  assert.equal(xyz(root, ['promote'], { cwd: folder, env }).code, 0);
  assert.deepEqual([lines('a'), lines('b')], [1, 1]);

  // a non-core change: only its test file runs
  editFile('src/b.mjs', 'export const b = 2; // touched\n');
  let p = plan();
  assert.deepEqual(p.check.scope, { mode: 'affected', core: [], tests: 1, total: 2, reason: null });
  assert.deepEqual(p.target.changed, ['src/b.mjs']);
  const v2 = xyz(root, ['promote'], { cwd: folder, env });
  assert.equal(v2.code, 0, v2.out);
  assert.match(v2.out, /Live now: v2/);
  assert.match(v2.out, /promote check — 1 of 2 test files affected by 1 changed file \(src\/b\.mjs\)/);
  assert.match(v2.out, /1 files — 0 from the buffer, 1 to run/);
  assert.match(v2.out, /ran 1 files/);
  assert.deepEqual([lines('a'), lines('b')], [1, 2], 'the unrelated test file did not run');
  assert.equal(existsSync(join(home, 'Z', 'tests', 'last-partial.json')), true, 'a scoped check is a partial run');

  // a core file: the whole suite runs
  editFile('src/a.mjs', 'export const a = 1; // touched\n');
  p = plan();
  assert.equal(p.check.scope.mode, 'full');
  assert.deepEqual(p.check.scope.core, ['src/a.mjs']);
  const v3 = xyz(root, ['promote'], { cwd: folder, env });
  assert.equal(v3.code, 0, v3.out);
  assert.match(v3.out, /Live now: v3/);
  assert.match(v3.out, /promote check — core changed \(src\/a\.mjs\): running the whole suite/);
  assert.match(v3.out, /2 files — 1 from the buffer, 1 to run/);
  assert.deepEqual([lines('a'), lines('b')], [2, 2], 'only the stale test file ran; the other counted from the buffer');

  // --full-check: the whole suite is selected even for a non-core change
  editFile('src/b.mjs', 'export const b = 2; // touched again\n');
  p = plan(['--full-check']);
  assert.equal(p.check.scope.mode, 'full');
  assert.equal(p.check.fullCheck, true);
  const v4 = xyz(root, ['promote', '--full-check'], { cwd: folder, env });
  assert.equal(v4.code, 0, v4.out);
  assert.match(v4.out, /Live now: v4/);
  assert.doesNotMatch(v4.out, /promote check — /);
  assert.match(v4.out, /2 files — 1 from the buffer, 1 to run/);
  assert.match(v4.out, /full check \(--full-check\)/);
  assert.deepEqual([lines('a'), lines('b')], [2, 3]);
});

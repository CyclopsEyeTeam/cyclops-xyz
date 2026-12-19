import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';

function adopted(files, config = {}) {
  const root = tmp('root-'), folder = tree(join(tmp('work-'), 'App'), files);
  assert.equal(xyz(root, ['adopt', folder]).code, 0);
  const home = join(root, 'App');
  if (Object.keys(config).length) {
    const cfg = JSON.parse(readFileSync(join(home, 'xyz.json'), 'utf8'));
    writeFileSync(join(home, 'xyz.json'), JSON.stringify({ ...cfg, ...config }, null, 2));
  }
  return { root, folder, home };
}

test('xyz save --only keeps only the named files and leaves other unsaved work in Y', () => {
  const { root, folder } = adopted({ 'mine.txt': 'v1\n', 'theirs.txt': 'v1\n' });
  writeFileSync(join(folder, 'mine.txt'), 'v2\n');
  writeFileSync(join(folder, 'theirs.txt'), 'wip\n');
  const saved = xyz(root, ['save', 'only my file', '--only=mine.txt', '--json'], { cwd: folder });
  assert.equal(saved.code, 0);
  const r = JSON.parse(saved.out);
  assert.deepEqual(r.changed, ['mine.txt']);
  const left = xyz(root, ['changed', '--json'], { cwd: folder });
  assert.deepEqual(JSON.parse(left.out).map(x => x.file), ['theirs.txt']);
});

test('xyz save --only names a skipped file in, and every later save keeps it', () => {
  const { root, folder, home } = adopted({ 'app.js': 'v1\n', 'build/run.log': 'start\n' });
  const first = JSON.parse(xyz(root, ['save', 'keep the crash log', '--only=build/run.log', '--json'], { cwd: folder }).out);
  assert.deepEqual([first.added, first.named], [['build/run.log'], ['build/run.log']]);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'xyz.json'), 'utf8')).named, ['build/run.log']);
  writeFileSync(join(folder, 'build/run.log'), 'start\nand more\n');
  const next = JSON.parse(xyz(root, ['save', 'the log grew', '--json'], { cwd: folder }).out);
  assert.deepEqual([next.added, next.changed, next.removed], [[], ['build/run.log'], []], 'a named file is not quietly dropped');
});

test('a folder name keeps what is inside it, and a name that cannot be kept is said out loud', () => {
  const { root, folder } = adopted({ 'app.js': 'v1\n', 'logs/a.log': 'a\n', 'logs/b.log': 'b\n' });
  const r = JSON.parse(xyz(root, ['save', 'the logs', '--only=logs,.git/HEAD,logs/gone.log', '--json'], { cwd: folder }).out);
  assert.deepEqual(r.added, ['logs/a.log', 'logs/b.log']);
  assert.deepEqual(r.named, ['logs/']);
  assert.deepEqual(r.naming, { refused: ['.git/HEAD'], missing: ['logs/gone.log'] });
});

test('xyz diff shows unified line diffs for unsaved Y, receipts, lanes, and --live', () => {
  const { root, folder } = adopted({ 'a.txt': 'hello\nworld\n', 'b.txt': 'one\n' });
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  writeFileSync(join(folder, 'a.txt'), 'hello\ncreator zone\n');
  writeFileSync(join(folder, 'b.txt'), 'two\n');
  // Unsaved diff in Y (filtered to a.txt)
  const d1 = xyz(root, ['diff', 'a.txt'], { cwd: folder });
  assert.equal(d1.code, 0);
  assert.match(d1.out, /-world/);
  assert.match(d1.out, /\+creator zone/);
  assert.doesNotMatch(d1.out, /b\.txt/);
  // Save and diff the receipt
  const r = JSON.parse(xyz(root, ['save', 'update a and b', '--json'], { cwd: folder }).out);
  const dr = xyz(root, ['diff', r.id], { cwd: folder });
  assert.equal(dr.code, 0);
  assert.match(dr.out, /\+creator zone/);
  assert.match(dr.out, /\+two/);
  // Diff Y vs live X
  const dl = xyz(root, ['diff', '--live'], { cwd: folder });
  assert.equal(dl.code, 0);
  assert.match(dl.out, /\+creator zone/);
  // Diff inside a lane
  const lane = JSON.parse(xyz(root, ['lane', 'lane diff test', '--json'], { cwd: folder }).out);
  writeFileSync(join(lane.path, 'b.txt'), 'three\n');
  const dLane = xyz(root, ['diff'], { cwd: lane.path });
  assert.equal(dLane.code, 0);
  assert.match(dLane.out, /-two/);
  assert.match(dLane.out, /\+three/);
});

test('xyz promote --check runs a targeted check command and notes it in the receipt', () => {
  const { root, folder, home } = adopted({ 'app.js': 'v1\n' }, { check: 'exit 1' });
  const bad = xyz(root, ['promote', '--check=exit 1'], { cwd: folder });
  assert.equal(bad.code, 1);
  const ok = xyz(root, ['promote', '--check=test -f app.js'], { cwd: folder });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /check: test -f app\.js/);
  assert.equal(readFileSync(join(home, 'X/current/app.js'), 'utf8'), 'v1\n');
});

function age(dir) {
  const old = new Date(Date.now() - 3600_000);
  for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) age(p); utimesSync(p, old, old); }
  utimesSync(dir, old, old);
}

test('xyz test --changed runs only tests whose recorded footprint touches changed files', () => {
  const { root, folder } = adopted({
    'src/a.mjs': 'export const a = 1;\n',
    'src/b.mjs': 'export const b = 2;\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../src/a.mjs'; test('a', () => assert.equal(a, 1));\n",
    'tests/b.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../src/b.mjs'; test('b', () => assert.equal(b, 2));\n",
  }, { tests: { files: 'tests/*.test.mjs' } });
  age(folder);
  // Prime buffer and promote v1
  assert.equal(xyz(root, ['test', '--jobs', '2'], { cwd: folder, env: { XYZ_TEST_LOAD: '0' } }).code, 0);
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  // Touch only src/a.mjs
  writeFileSync(join(folder, 'src/a.mjs'), 'export const a = 1; // touched\n');
  const run = xyz(root, ['test', '--changed', '--jobs', '2'], { cwd: folder, env: { XYZ_TEST_LOAD: '0' } });
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /1 test file affected by 1 changed file/);
  assert.match(run.out, /ran 1 files/);
});

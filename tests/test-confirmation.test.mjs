import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, utimesSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';
import { treeHash } from '../src/scan.mjs';
import { readArchive, FLAGS } from '../src/xyz-archive.mjs';

// Files written just now would read as "changed while it ran": age the whole tree first.
function age(dir) {
  const old = new Date(Date.now() - 3600_000);
  for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) age(p); utimesSync(p, old, old); }
  utimesSync(dir, old, old);
}
function proj(extra = {}, cfg = {}) {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'Suite'), {
    'src/a.js': 'export const a = 1;\n',
    'tests/a.test.mjs': "import { test } from 'node:test'; import assert from 'node:assert'; import { a } from '../src/a.js';\ntest('a', () => assert.equal(a, 1));\n",
    ...extra,
  });
  xyz(root, ['adopt', y]);
  const home = readFileSync(join(y, '.xyz'), 'utf8').trim();
  const f = join(home, 'xyz.json');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ...cfg }));
  age(y);
  return { root, y, home };
}
const run = (root, cwd, args = []) => xyz(root, ['test', '--jobs', '2', ...args], { cwd, env: { XYZ_TEST_LOAD: '0' } });
// A check that leaves a mark when it runs, and a project that says a green xyz test stands in for it.
const marked = (extra = {}) => {
  const marker = join(tmp('chk-'), 'marker');
  const p = proj(extra, { check: `printf ran >> "${marker}"`, tests: { confirmsCheck: true } });
  return { ...p, marker };
};
const lastOf = (home, name = 'last.json') => JSON.parse(readFileSync(join(home, 'Z', 'tests', name), 'utf8'));

test('treeHash is content identity: mtimes and sizes do not matter, content, modes, paths and links do', () => {
  const a = { 'x.js': { hash: 'h1', mode: 0o644, size: 3, mtimeMs: 1 }, 'd/y.txt': { hash: 'h2', mode: 0o644, size: 9, mtimeMs: 2 } };
  const b = { 'd/y.txt': { hash: 'h2', mode: 0o644, size: 90, mtimeMs: 999 }, 'x.js': { hash: 'h1', mode: 0o644, size: 30, mtimeMs: 888 } };
  assert.equal(treeHash(a), treeHash(b));
  assert.notEqual(treeHash(a), treeHash({ ...a, 'x.js': { ...a['x.js'], hash: 'h3' } }));
  assert.notEqual(treeHash(a), treeHash({ ...a, 'x.js': { ...a['x.js'], mode: 0o755 } }));
  assert.notEqual(treeHash(a), treeHash({ ...a, 'z.js': { hash: 'h1', mode: 0o644 } }));
  assert.notEqual(treeHash(a), treeHash({ ...a, 'x.js': { link: 'elsewhere', mode: 0o777 } }));
});

test('a green whole run records the tree it passed on, and promote of exactly that tree skips the check', () => {
  const { root, y, home, marker } = marked();
  assert.equal(run(root, y).code, 0);
  const last = lastOf(home);
  assert.equal(last.passed, true);
  assert.ok(last.treeHash, 'the confirmation carries the tree hash');
  assert.ok(last.salt, 'and the setup salt');
  const r = xyz(root, ['promote'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /check skipped: the full suite already passed on exactly this tree/);
  assert.equal(existsSync(marker), false, 'the check did not run');
  assert.equal(readFileSync(join(home, 'X/current/src/a.js'), 'utf8'), 'export const a = 1;\n');
});

test('a plain `xyz test` check is stood in for without any opt-in; a compound command is not', () => {
  const a = proj({}, { check: 'xyz test --bail' });
  assert.equal(run(a.root, a.y).code, 0);
  const r = xyz(a.root, ['promote'], { cwd: a.y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /check skipped: the full suite already passed/);
  assert.equal(lastOf(a.home).version, null, 'the check never ran, so no check status was written');
  // A check that chains more commands after xyz test may do more than the suite: it still runs.
  const marker = join(tmp('chk-'), 'marker');
  const b = proj({}, { check: `xyz test --bail; printf ran >> "${marker}"` });
  assert.equal(run(b.root, b.y).code, 0);
  assert.equal(xyz(b.root, ['promote'], { cwd: b.y }).code, 0);
  assert.equal(existsSync(marker), true);
});

test('one changed file after the green run makes the check run again', () => {
  const { root, y, marker } = marked();
  run(root, y);
  writeFileSync(join(y, 'NOTES.md'), 'hello\n'); age(y);
  const r = xyz(root, ['promote'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.equal(existsSync(marker), true, 'the tree is not the tested one: the check ran');
  assert.doesNotMatch(r.out, /check skipped: the full suite/);
});

test('a failed run, a spot check, and a tree edited mid-run leave no confirmation', () => {
  const bad = marked({ 'tests/bad.test.mjs': "import { test } from 'node:test';\ntest('bad', () => { throw new Error('no'); });\n" });
  assert.equal(run(bad.root, bad.y).code, 1);
  assert.equal(lastOf(bad.home).treeHash, undefined);
  assert.equal(xyz(bad.root, ['promote'], { cwd: bad.y }).code, 0);
  assert.equal(existsSync(bad.marker), true);

  const spot = marked({ 'tests/b.test.mjs': "import { test } from 'node:test';\ntest('b', () => {});\n" });
  assert.equal(run(spot.root, spot.y, ['tests/a.test.mjs']).code, 0);
  assert.equal(lastOf(spot.home, 'last-partial.json').treeHash, undefined);
  assert.equal(existsSync(join(spot.home, 'Z', 'tests', 'last.json')), false);
  xyz(spot.root, ['promote'], { cwd: spot.y });
  assert.equal(existsSync(spot.marker), true);

  const mid = marked({
    'src/spare.txt': 'before\n',
    'tests/mutate.test.mjs': "import { test } from 'node:test'; import { writeFileSync } from 'node:fs';\ntest('mutate', () => writeFileSync(new URL('../src/spare.txt', import.meta.url), 'after\\n'));\n",
  });
  assert.equal(run(mid.root, mid.y).code, 0, 'the suite itself passes');
  assert.equal(lastOf(mid.home).treeHash, undefined, 'but the tree moved while it ran: no confirmation');
  xyz(mid.root, ['promote'], { cwd: mid.y });
  assert.equal(existsSync(mid.marker), true);
});

test('a confirmation older than the max age, or with a different setup, does not stand in', () => {
  const old = marked();
  run(old.root, old.y);
  const f = join(old.home, 'Z', 'tests', 'last.json'), st = JSON.parse(readFileSync(f, 'utf8'));
  st.at = new Date(Date.now() - 25 * 3600_000).toISOString();
  writeFileSync(f, JSON.stringify(st));
  xyz(old.root, ['promote'], { cwd: old.y });
  assert.equal(existsSync(old.marker), true, 'older than 24 h: the check ran');

  const salted = marked();
  run(salted.root, salted.y);
  const cf = join(salted.home, 'xyz.json'), c = JSON.parse(readFileSync(cf, 'utf8'));
  c.tests = { ...c.tests, env: { SOME_FLAG: '1' } }; // same tree, different setup
  writeFileSync(cf, JSON.stringify(c));
  xyz(salted.root, ['promote'], { cwd: salted.y });
  assert.equal(existsSync(salted.marker), true, 'the setup changed: the check ran');
});

test('--recheck runs the check even with a fresh confirmation; a custom check without confirmsCheck runs with a hint', () => {
  const forced = marked();
  run(forced.root, forced.y);
  const r = xyz(forced.root, ['promote', '--recheck'], { cwd: forced.y });
  assert.equal(r.code, 0, r.out);
  assert.equal(existsSync(forced.marker), true);
  assert.doesNotMatch(r.out, /check skipped: the full suite/);

  const marker = join(tmp('chk-'), 'marker');
  const custom = proj({}, { check: `printf ran >> "${marker}"` });
  run(custom.root, custom.y);
  const c = xyz(custom.root, ['promote'], { cwd: custom.y });
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /the check still runs because it may do more than xyz test/);
  assert.equal(existsSync(marker), true);
});

test('promote --saved of a just-saved green tree skips the check on the exact copy', () => {
  const { root, y, marker } = marked();
  run(root, y);
  assert.equal(xyz(root, ['save', 'green state'], { cwd: y }).code, 0);
  const r = xyz(root, ['promote', '--saved'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /check skipped: the full suite already passed on exactly this tree/);
  assert.equal(existsSync(marker), false);
});

test('a bundle project seals TESTED when a green xyz test stands in for the check', () => {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'Bundled'), {
    'src/calc.mjs': 'export const mul = (a, b) => a * b;\n',
    'tests/calc.test.mjs': "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { mul } from '../src/calc.mjs'; test('mul', () => assert.equal(mul(6, 7), 42));\n",
  });
  xyz(root, ['adopt', y]);
  const home = readFileSync(join(y, '.xyz'), 'utf8').trim();
  const f = join(home, 'xyz.json');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), bundle: true, check: 'xyz test --bail', tests: { files: 'tests/*.test.mjs' } }));
  age(y);
  assert.equal(xyz(root, ['test', '--jobs', '2'], { cwd: y, env: { XYZ_TEST_LOAD: '0' } }).code, 0);
  const r = xyz(root, ['promote'], { cwd: y, env: { XYZ_TEST_LOAD: '0' } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /check skipped: the full suite already passed/);
  const entries = readdirSync(join(home, 'X/versions'));
  assert.equal(entries.length, 1);
  const parsed = readArchive(join(home, 'X/versions', entries[0]));
  assert.equal(parsed.header.flags & FLAGS.TESTED, FLAGS.TESTED);
  assert.equal(parsed.header.flags & FLAGS.PROMOTED, FLAGS.PROMOTED);
});
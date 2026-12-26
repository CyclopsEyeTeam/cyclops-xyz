import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { tmp, tree, xyz } from './helpers.mjs';
import { startOf } from '../src/lock.mjs';

const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;
const CLEAN = 'env -u XYZ_CHECK_COPY -u XYZ_VERSION -u XYZ_HOME -u XYZ_Y -u XYZ_IN_TURN -u XYZ_PROMOTE_CHANGED -u XYZ_ARCHIVE -u XYZ_ARCHIVE_ROOT -u XYZ_LOADER -u NODE_OPTIONS -u XYZ_TEST_PROGRESS_S';
const nested = (...args) => `${CLEAN} "${process.execPath}" "${BIN}" ${args.join(' ')}`;

function project(files = {}) {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'Race'), { 'a.txt': 'one\n', 'other.txt': 'x\n', ...files });
  xyz(root, ['adopt', y]);
  const home = readFileSync(join(y, '.xyz'), 'utf8').trim();
  return { root, y, home };
}
function setCheck(home, cmd) {
  const f = join(home, 'xyz.json'), c = JSON.parse(readFileSync(f, 'utf8'));
  writeFileSync(f, JSON.stringify({ ...c, check: cmd }));
}
const versions = home => { try { return readdirSync(join(home, 'X', 'versions')).filter(n => !n.includes('.tmp')); } catch { return []; } };
const envFor = (root, extra = {}) => ({
  ...process.env,
  XYZ_ROOT: root, XYZ_RAM: join(root, '.ram'), XYZ_WHO: '',
  XYZ_CHECK_COPY: '', XYZ_VERSION: '', XYZ_HOME: '', XYZ_Y: '', XYZ_IN_TURN: '',
  XYZ_TEST_REMOTE: '', XYZ_TEST_REMOTE_FALLBACK: '', XYZ_REMOTE_SHELL: '',
  XYZ_ORIG_HOME: '', XYZ_ORIG_XDG_CONFIG_HOME: '', XYZ_ORIG_XDG_STATE_HOME: '', XYZ_ORIG_XDG_CACHE_HOME: '',
  ...extra,
});

test('a promote whose passing check ran while live moved on to the same work says Already live, makes no new version', () => {
  const { root, y, home } = project();
  assert.equal(xyz(root, ['promote', '--no-check'], { cwd: y }).code, 0); // v1
  writeFileSync(join(y, 'a.txt'), 'two\n');
  const marker = join(tmp('chk-'), 'ran');
  setCheck(home, `${nested('promote', '--saved', '--no-check', '--who', 'other')} && printf ran >> "${marker}" && exit 0`);
  const r = xyz(root, ['promote', '--who', 'tester'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Already live: v2/);
  assert.match(r.out, /nothing was changed/);
  assert.equal(versions(home).length, 2, 'no third version was made');
  assert.equal(readFileSync(join(home, 'X', 'current', 'a.txt'), 'utf8'), 'two\n');
  assert.equal(existsSync(marker), true, 'the check did run');
});

test('a promote whose check fails after live already has the work still reports Already live and exits 0', () => {
  const { root, y, home } = project();
  xyz(root, ['promote', '--no-check'], { cwd: y });
  writeFileSync(join(y, 'a.txt'), 'two\n');
  setCheck(home, `${nested('promote', '--saved', '--no-check', '--who', 'other')}; exit 1`);
  const r = xyz(root, ['promote', '--who', 'tester'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Already live: v2/);
  assert.equal(versions(home).length, 2);
});

test('a genuine check failure after live moved to different work says live moved on and names the failing check output', () => {
  const { root, y, home } = project();
  xyz(root, ['promote', '--no-check'], { cwd: y }); // v1
  writeFileSync(join(y, 'a.txt'), 'two\n');
  setCheck(home, `printf 'y2\\n' > other.txt && ${nested('save', '"newer other"', '--who', 'other')} >/dev/null && ${nested('promote', '--saved', '--no-check', '--who', 'other')} >/dev/null; printf 'the assertion broke\\n'; exit 1`);
  const r = xyz(root, ['promote', '--who', 'tester'], { cwd: y });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /check failed/);
  assert.match(r.out, /nothing went live/);
  assert.match(r.out, /live moved on to v2/);
  assert.match(r.out, /does not include this change/);
  assert.match(r.out, /the assertion broke/);
  assert.equal(readFileSync(join(home, 'X', 'current', 'other.txt'), 'utf8'), 'y2\n', 'live keeps what the other promote shipped');
  assert.equal(versions(home).length, 2, 'the failed promote made no version');
});

test('a failed check reports the failing test file, the failing test names and the assertion message', () => {
  const { root, y, home } = project({
    'tests/a.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('adds up', () => { assert.equal(1 + 1, 3); });",
      "test('throws', () => { throw new Error('boom-detail'); });",
      '',
    ].join('\n'),
  });
  writeFileSync(join(y, 'a.txt'), 'two\n');
  setCheck(home, `"${process.execPath}" "${BIN}" test --jobs 1 tests/a.test.mjs`);
  const r = xyz(root, ['promote', '--who', 'tester'], { cwd: y, env: { XYZ_TEST_LOAD: '0' } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /FAIL tests\/a\.test\.mjs/);
  const line = r.out.split('\n').find(l => l.startsWith('failing:')) ?? '';
  assert.match(line, /adds up/, `failing line: ${line}`);
  assert.match(line, /throws/, `failing line: ${line}`);
  assert.match(r.out, /Expected values to be strictly equal/);
  assert.match(r.out, /nothing went live/);
});

test('a check that streams (XYZ_CHECK_STREAM=1) shows its output while running and still explains a failure', () => {
  const { root, y, home } = project();
  writeFileSync(join(y, 'a.txt'), 'two\n');
  setCheck(home, 'echo STREAMED-LINE; echo FAIL tests/x.test.mjs "(exit 1, 1 failing)"; exit 1');
  const r = xyz(root, ['promote', '--who', 'tester'], { cwd: y, env: { XYZ_CHECK_STREAM: '1' } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /STREAMED-LINE/);
  assert.match(r.out, /FAIL tests\/x\.test\.mjs/);
  assert.match(r.out, /check failed/);
});

test('a promote waiting for its turn is told when live moves ahead and skips the check when it already has the work', async () => {
  const { root, y, home } = project();
  xyz(root, ['promote', '--no-check'], { cwd: y }); // v1
  writeFileSync(join(y, 'a.txt'), 'two\n');
  const marker = join(tmp('chk-'), 'ran');
  setCheck(home, `printf ran >> "${marker}"; exit 0`);
  // someone else holds the full-check turn
  const holder = spawn('sleep', ['60'], { stdio: 'ignore' });
  mkdirSync(join(home, 'Z', 'queue'), { recursive: true });
  writeFileSync(join(home, 'Z', 'queue', `${String(Date.now() - 5000).padStart(15, '0')}-${holder.pid}.json`),
    JSON.stringify({ pid: holder.pid, start: startOf(holder.pid), at: Date.now() - 5000, who: 'Codex', label: 'xyz test' }) + '\n');
  try {
    const child = spawn(process.execPath, [BIN, 'promote', '--who', 'tester'], { cwd: y, env: envFor(root) });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const until = Date.now() + 15000;
    while (!/waiting for my turn/.test(out) && Date.now() < until) await new Promise(r => setTimeout(r, 50));
    assert.match(out, /waiting for my turn/, 'the promote is waiting on the queue');
    // while it waits, another agent promotes the same saved work
    const n = xyz(root, ['promote', '--saved', '--no-check', '--who', 'other'], { cwd: y });
    assert.equal(n.code, 0, n.out);
    assert.match(n.out, /Live now: v2/);
    // the waiting promote notices on its next poll while the turn is still held
    const seen = Date.now() + 10000;
    while (!/live already moved to v2 while this check waits/.test(out) && Date.now() < seen) await new Promise(r => setTimeout(r, 100));
    assert.match(out, /live already moved to v2 while this check waits/);
    holder.kill();
    const code = await new Promise(res => child.on('exit', res));
    assert.equal(code, 0, out);
    assert.match(out, /live already moved to v2 while this check waits/);
    assert.match(out, /Already live: v2/);
    assert.equal(existsSync(marker), false, 'the check was skipped because the work is already live');
    assert.equal(versions(home).length, 2);
  } finally {
    try { holder.kill(); } catch { /* gone */ }
  }
});

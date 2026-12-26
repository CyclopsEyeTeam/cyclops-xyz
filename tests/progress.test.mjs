import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { tmp, tree, xyz } from './helpers.mjs';
import { startOf } from '../src/lock.mjs';

const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;
const envFor = (root, extra = {}) => ({
  ...process.env,
  XYZ_ROOT: root, XYZ_RAM: join(root, '.ram'), XYZ_WHO: '',
  XYZ_CHECK_COPY: '', XYZ_VERSION: '', XYZ_HOME: '', XYZ_Y: '', XYZ_IN_TURN: '',
  XYZ_TEST_REMOTE: '', XYZ_TEST_REMOTE_FALLBACK: '', XYZ_REMOTE_SHELL: '',
  XYZ_ORIG_HOME: '', XYZ_ORIG_XDG_CONFIG_HOME: '', XYZ_ORIG_XDG_STATE_HOME: '', XYZ_ORIG_XDG_CACHE_HOME: '',
  ...extra,
});
const adopt = y => {
  const root = tmp('root-');
  xyz(root, ['adopt', y]);
  return { root, home: readFileSync(join(y, '.xyz'), 'utf8').trim() };
};

test('a whole-suite run leaves Z/tests/running.json while it runs; arrive and status show it, and it is removed at the end', async () => {
  const y = tree(tmp('work-'), {
    'tests/a.test.mjs': [
      "import { test } from 'node:test';",
      "import { existsSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      "const gate = fileURLToPath(new URL('../gate', import.meta.url));",
      "test('waits at the gate', async () => { const end = Date.now() + 30000; while (!existsSync(gate) && Date.now() < end) await new Promise(r => setTimeout(r, 100)); });",
      '',
    ].join('\n'),
    'tests/b.test.mjs': "import { test } from 'node:test';\ntest('b', () => {});\n",
  });
  const { root, home } = adopt(y);
  const child = spawn(process.execPath, [BIN, 'test', '--jobs', '2'], { cwd: y, env: envFor(root, { XYZ_TEST_LOAD: '0' }) });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const rf = join(home, 'Z', 'tests', 'running.json');
  let run = null;
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    try { run = JSON.parse(readFileSync(rf, 'utf8')); break; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  assert.ok(run, `running.json should appear while the suite runs; output:\n${out}`);
  try {
    assert.equal(run.pid, child.pid);
    assert.equal(run.total, 2);
    assert.equal(run.files, 2);
    assert.equal(run.tree, 'Y');
    assert.ok(run.done >= 0 && run.done <= 2);
    const arr = xyz(root, ['arrive'], { cwd: y }).out;
    assert.match(arr, /Running: \d\/2 files · \d+s in · .*Y/);
    assert.match(xyz(root, ['status'], { cwd: y }).out, /Running: \d\/2 files/);
  } finally {
    writeFileSync(join(y, 'gate'), 'go\n');
  }
  const code = await new Promise(res => child.on('exit', res));
  assert.equal(code, 0, out);
  assert.equal(existsSync(rf), false, 'running.json is removed when the run ends');
  assert.doesNotMatch(xyz(root, ['arrive'], { cwd: y }).out, /Running:/);
});

test('running.json is shown only while its process lives, with how long it has been running and who/where', () => {
  const y = tree(tmp('work-'), { 'a.txt': 'one\n' });
  const { root, home } = adopt(y);
  mkdirSync(join(home, 'Z', 'tests'), { recursive: true });
  const rf = join(home, 'Z', 'tests', 'running.json');
  writeFileSync(rf, JSON.stringify({ pid: process.pid, start: startOf(process.pid), who: 'tester', tree: 'lane L3', started: Date.now() - 600_000, files: 10, total: 10, done: 3 }) + '\n');
  let arr = xyz(root, ['arrive'], { cwd: y }).out;
  assert.match(arr, /Running: 3\/10 files · 10 min in · tester, lane L3/);
  assert.match(xyz(root, ['status'], { cwd: y }).out, /Running: 3\/10 files · 10 min in · tester, lane L3/);
  // a dead process reads as nothing
  writeFileSync(rf, JSON.stringify({ pid: 999999, start: '0', who: 'ghost', tree: 'Y', started: Date.now() - 60_000, files: 10, total: 10, done: 5 }) + '\n');
  arr = xyz(root, ['arrive'], { cwd: y }).out;
  assert.doesNotMatch(arr, /Running:/);
  assert.doesNotMatch(xyz(root, ['status'], { cwd: y }).out, /Running:/);
  // under two minutes says seconds
  writeFileSync(rf, JSON.stringify({ pid: process.pid, start: startOf(process.pid), who: null, tree: 'Y', started: Date.now() - 30_000, files: 4, total: 4, done: 1 }) + '\n');
  arr = xyz(root, ['arrive'], { cwd: y }).out;
  assert.match(arr, /Running: 1\/4 files · 3[01]s in · Y/);
});

test('progress is printed on time even before a tenth of the files are done', () => {
  const files = { 'src/a.js': 'export const a = 1;\n' };
  for (let i = 1; i <= 15; i++) {
    files[`tests/t${String(i).padStart(2, '0')}.test.mjs`] = "import { test } from 'node:test';\ntest('slow', async () => { await new Promise(r => setTimeout(r, 1050)); });\n";
  }
  const y = tree(tmp('work-'), files);
  const { root } = adopt(y);
  const r = xyz(root, ['test', '--jobs', '4'], { cwd: y, env: { XYZ_TEST_LOAD: '0', XYZ_TEST_PROGRESS_S: '1' } });
  assert.equal(r.code, 0, r.out);
  // step is round(15/10) = 2, so 1/15 (or another odd count) can only come from the time-based progress
  assert.match(r.out, /# (1|3|5|7|9|11|13)\/15 run · \d+s/, r.out.slice(0, 2000));
});

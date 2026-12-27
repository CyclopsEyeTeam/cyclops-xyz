// Plain-text `xyz diff` always states both endpoints in the exact direction used by --json from/to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';

function adopted(files) {
  const root = tmp('root-'), folder = tree(join(tmp('work-'), 'App'), files);
  assert.equal(xyz(root, ['adopt', folder]).code, 0);
  return { root, folder };
}

/** Assert the two-line direction header agrees with --json from/to, then return the plain text. */
function checkHeader(root, args, { cwd, title, from, to }) {
  const plain = xyz(root, args, { cwd });
  assert.equal(plain.code, 0, plain.out);
  const lines = plain.out.split('\n');
  assert.equal(lines[0], `# ${title} (${from} -> ${to}):`);
  assert.equal(lines[1], `# '-' = ${from}, '+' = ${to}`);
  const json = xyz(root, [...args, '--json'], { cwd });
  assert.equal(json.code, 0, json.out);
  const parsed = JSON.parse(json.out);
  assert.deepEqual([parsed.from, parsed.to], [from, to]);
  assert.doesNotMatch(json.out, /^# /m, 'the direction header belongs to plain text only');
  return plain.out;
}

test('receipt diffs name the introduced direction, so /dev/null and e69de29 read as the empty before side', () => {
  const { root, folder } = adopted({ 'a.txt': 'hello\n', 'b.txt': 'one\n' });
  // A first receipt has no prior snapshot: every file is added from empty.
  const first = checkHeader(root, ['diff', 'r-0001'], {
    cwd: folder, title: 'r-0001 introduced', from: 'empty', to: 'r-0001',
  });
  assert.match(first, /index e69de29\.\.\S+ 100644\n--- \/dev\/null\n\+\+\+ b\/a\.txt/);

  writeFileSync(join(folder, 'a.txt'), 'hello\ncreator zone\n');
  writeFileSync(join(folder, 'b.txt'), 'two\n');
  writeFileSync(join(folder, 'c.txt'), 'new\n');
  const saved = JSON.parse(xyz(root, ['save', 'update a and b', '--json'], { cwd: folder }).out);
  const second = checkHeader(root, ['diff', saved.id], {
    cwd: folder, title: `${saved.id} introduced`, from: `before ${saved.id}`, to: saved.id,
  });
  assert.match(second, /\+creator zone/);
  assert.match(second, /index e69de29\.\.\S+ 100644\n--- \/dev\/null\n\+\+\+ b\/c\.txt/);
});

test('unsaved Y diffs state disk vs last save (last save -> Y)', () => {
  const { root, folder } = adopted({ 'a.txt': 'hello\nworld\n', 'b.txt': 'one\n' });
  writeFileSync(join(folder, 'a.txt'), 'hello\ncreator zone\n');
  const changed = checkHeader(root, ['diff', 'a.txt'], {
    cwd: folder, title: 'disk vs last save', from: 'last save', to: 'Y',
  });
  assert.match(changed, /-world/);
  assert.match(changed, /\+creator zone/);
  assert.doesNotMatch(changed, /b\.txt/);

  assert.equal(xyz(root, ['save', 'update a', '--json'], { cwd: folder }).code, 0);
  const clean = checkHeader(root, ['diff'], {
    cwd: folder, title: 'disk vs last save', from: 'last save', to: 'Y',
  });
  assert.match(clean, /No differences between last save and Y\./);
});

test('--live diffs state disk vs live X (live X -> Y)', () => {
  const { root, folder } = adopted({ 'a.txt': 'hello\n' });
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  const clean = checkHeader(root, ['diff', '--live'], {
    cwd: folder, title: 'disk vs live X', from: 'live X', to: 'Y',
  });
  assert.match(clean, /No differences between live X and Y\./);

  writeFileSync(join(folder, 'a.txt'), 'hello\nlive diff\n');
  const changed = checkHeader(root, ['diff', '--live'], {
    cwd: folder, title: 'disk vs live X', from: 'live X', to: 'Y',
  });
  assert.match(changed, /\+live diff/);
});

test('lane diffs state their exact base, default, and --live directions', () => {
  const { root, folder } = adopted({ 'a.txt': 'hello\n', 'b.txt': 'one\n' });
  assert.equal(xyz(root, ['promote'], { cwd: folder }).code, 0);
  const lane = JSON.parse(xyz(root, ['lane', 'lane diff test', '--json'], { cwd: folder }).out);
  writeFileSync(join(lane.path, 'b.txt'), 'three\n');

  const fromBase = checkHeader(root, ['diff'], {
    cwd: lane.path, title: `${lane.id} vs ${lane.id} base`, from: `${lane.id} base`, to: lane.id,
  });
  assert.match(fromBase, /-one/);
  assert.match(fromBase, /\+three/);
  checkHeader(root, ['diff', lane.id], {
    cwd: folder, title: `${lane.id} vs ${lane.id} base`, from: `${lane.id} base`, to: lane.id,
  });
  checkHeader(root, ['diff', '--live'], {
    cwd: lane.path, title: `${lane.id} vs live X`, from: 'live X', to: lane.id,
  });
  const targetLive = checkHeader(root, ['diff', lane.id, '--live'], {
    cwd: folder, title: `${lane.id} vs live X`, from: 'live X', to: lane.id,
  });
  assert.match(targetLive, /\+three/);
});

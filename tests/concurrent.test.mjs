import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, utimesSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, tree, xyz } from './helpers.mjs';

const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;
const body = n => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

function project(extra = {}) {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'Multi'), { 'a.txt': body(20), 'b.txt': body(20), 'c.txt': 'c\n' });
  assert.equal(xyz(root, ['adopt', y]).code, 0);
  if (Object.keys(extra).length) {
    const f = join(root, 'Multi', 'xyz.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ...extra }));
  }
  return { root, y, z: join(root, 'Multi', 'Z') };
}
const lane = (root, y, why, who, extra = []) => {
  const r = xyz(root, ['lane', why, '--who', who, ...extra, '--json'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  return JSON.parse(r.out);
};
const receipts = (root, y) => JSON.parse(xyz(root, ['receipts', '--json'], { cwd: y }).out);

test('xyz watch --settle defers hot active edits and keeps a signer group atomic', () => {
  const { root, y } = project();
  const old = new Date(Date.now() - 120_000);
  writeFileSync(join(y, 'a.txt'), 'settled by A\n');
  utimesSync(join(y, 'a.txt'), old, old);
  writeFileSync(join(y, 'b.txt'), 'hot by A\n'); // fresh mtime
  assert.equal(xyz(root, ['touch', 'a.txt', 'b.txt', '--who', 'alice'], { cwd: y }).code, 0);
  writeFileSync(join(y, 'c.txt'), 'settled by B\n');
  utimesSync(join(y, 'c.txt'), old, old);
  assert.equal(xyz(root, ['touch', 'c.txt', '--who', 'bob'], { cwd: y }).code, 0);

  // Alice has a hot file (b.txt), so her entire group (a.txt + b.txt) is deferred; Bob's settled c.txt is saved.
  const w1 = xyz(root, ['watch', '--settle=60s'], { cwd: y });
  assert.equal(w1.code, 0, w1.out);
  const rs1 = receipts(root, y).filter(r => r.kind === 'auto');
  assert.equal(rs1.length, 1);
  assert.equal(rs1[0].who, 'bob');
  assert.deepEqual(rs1[0].changed, ['c.txt']);
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /a\.txt[\s\S]*b\.txt/);

  // Once b.txt settles, Alice's whole group saves together in one receipt.
  utimesSync(join(y, 'b.txt'), old, old);
  assert.equal(xyz(root, ['watch', '--settle=60s'], { cwd: y }).code, 0);
  const rs2 = receipts(root, y).filter(r => r.kind === 'auto' && r.who === 'alice');
  assert.equal(rs2.length, 1);
  assert.deepEqual(rs2[0].changed.sort(), ['a.txt', 'b.txt']);

  // Unsigned hot edits are also deferred until settled.
  writeFileSync(join(y, 'c.txt'), 'hot unsigned edit\n');
  assert.equal(xyz(root, ['watch', '--settle=60s'], { cwd: y }).code, 0);
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /~ c\.txt/);
  assert.equal(xyz(root, ['watch', '--settle=0'], { cwd: y }).code, 0);
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /Nothing unsaved/);
});

test('direct xyz touch signs files, and an unsigned overwrite invalidates a stale touch', () => {
  const { root, y } = project();
  writeFileSync(join(y, 'a.txt'), 'by alice\n');
  const t = xyz(root, ['touch', 'a.txt', '--who', 'alice'], { cwd: y });
  assert.equal(t.code, 0, t.out);
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /a\.txt\s+— alice/);

  // Someone without a touch hook overwrites a.txt with different size/content
  writeFileSync(join(y, 'a.txt'), 'overwritten by an unsigned agent with more bytes\n');
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /a\.txt\s+— \(not known\)/, 'stale touch must not blame alice for someone else’s overwrite');
});

test('xyz save --mine keeps strictly files signed by that author and leaves unsigned files alone', () => {
  const { root, y } = project();
  writeFileSync(join(y, 'a.txt'), 'alice file\n');
  assert.equal(xyz(root, ['touch', 'a.txt', '--who', 'alice'], { cwd: y }).code, 0);
  writeFileSync(join(y, 'b.txt'), 'unsigned teammate file\n');

  const s = xyz(root, ['save', 'strict alice', '--who', 'alice', '--mine'], { cwd: y, env: { XYZ_WHO: '' } });
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /Left unsaved \(unsigned\): b\.txt/);
  const r = receipts(root, y).find(x => x.title === 'strict alice');
  assert.deepEqual(r.changed, ['a.txt']);
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /~ b\.txt/, 'unsigned file stayed unsaved');
});

test('xyz promote refuses raw Y when another agent has signed unsaved work, unless --saved or --yes', () => {
  const { root, y } = project();
  writeFileSync(join(y, 'a.txt'), 'bob wip\n');
  assert.equal(xyz(root, ['touch', 'a.txt', '--who', 'bob'], { cwd: y }).code, 0);

  const blocked = xyz(root, ['promote', '--who', 'alice'], { cwd: y, env: { XYZ_WHO: '' } });
  assert.equal(blocked.code, 1);
  assert.match(blocked.out, /other agents have unsaved work in Y \(bob: a\.txt\)/);
  assert.match(blocked.out, /xyz promote --saved/);

  // --saved ships cleanly without bob's WIP
  const saved = xyz(root, ['promote', '--saved', '--who', 'alice'], { cwd: y, env: { XYZ_WHO: '' } });
  assert.equal(saved.code, 0, saved.out);
  assert.doesNotMatch(readFileSync(join(root, 'Multi', 'X', 'current', 'a.txt'), 'utf8'), /bob wip/);
  assert.equal(readFileSync(join(y, 'a.txt'), 'utf8'), 'bob wip\n', 'bob’s unsaved file stays in Y');
});

test('xyz lane skips foreign signed unsaved edits in Y automatically, and --saved always uses saved head', () => {
  const { root, y } = project();
  writeFileSync(join(y, 'a.txt'), 'bob half-done\n');
  assert.equal(xyz(root, ['touch', 'a.txt', '--who', 'bob'], { cwd: y }).code, 0);

  // Alice starts a lane: must NOT inherit bob's signed unsaved WIP
  const a = lane(root, y, 'alice work', 'alice');
  assert.equal(a.fromSaved, true);
  assert.doesNotMatch(readFileSync(join(a.path, 'a.txt'), 'utf8'), /bob half-done/);

  // Explicit --saved also skips unsigned unsaved edits
  writeFileSync(join(y, 'b.txt'), 'unsigned wip\n');
  const c = lane(root, y, 'clean start', 'charlie', ['--saved']);
  assert.equal(c.fromSaved, true);
  assert.doesNotMatch(readFileSync(join(c.path, 'b.txt'), 'utf8'), /unsigned wip/);
});

test('xyz sync pulls saved Y into an open lane (clean merge and clash), without touching Y or closing the lane', () => {
  const { root, y } = project();
  const a = lane(root, y, 'lane a', 'alice'), b = lane(root, y, 'lane b', 'bob');
  writeFileSync(join(a.path, 'a.txt'), body(20).replace('line 2\n', 'line 2 by A\n'));
  writeFileSync(join(a.path, 'c.txt'), 'c by A\n');
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);

  // Bob edited different lines of a.txt: xyz sync auto-merges a.txt and pulls c.txt
  writeFileSync(join(b.path, 'a.txt'), body(20).replace('line 18\n', 'line 18 by B\n'));
  const s = xyz(root, ['sync'], { cwd: b.path });
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /1 updated · 1 auto-merged · 0 clashes/);
  const syncedA = readFileSync(join(b.path, 'a.txt'), 'utf8');
  assert.match(syncedA, /line 2 by A/);
  assert.match(syncedA, /line 18 by B/);
  assert.equal(readFileSync(join(b.path, 'c.txt'), 'utf8'), 'c by A\n');
  assert.doesNotMatch(readFileSync(join(y, 'a.txt'), 'utf8'), /line 18 by B/, 'sync must not modify Y');

  // Now create a real clash in Y and sync again
  writeFileSync(join(y, 'b.txt'), body(20).replace('line 5\n', 'line 5 in Y\n'));
  assert.equal(xyz(root, ['save', 'y edit', '--who', 'alice'], { cwd: y }).code, 0);
  writeFileSync(join(b.path, 'b.txt'), body(20).replace('line 5\n', 'line 5 in B\n'));
  const clash = xyz(root, ['sync'], { cwd: b.path });
  assert.equal(clash.code, 1);
  assert.match(clash.out, /1 clash to settle/);
  assert.match(readFileSync(join(b.path, 'b.txt'), 'utf8'), /<<<<<<< Y \(saved\)/);

  // Settle and land cleanly
  writeFileSync(join(b.path, 'b.txt'), body(20).replace('line 5\n', 'line 5 Y+B\n'));
  const landed = xyz(root, ['land'], { cwd: b.path });
  assert.equal(landed.code, 0, landed.out);
  assert.match(readFileSync(join(y, 'b.txt'), 'utf8'), /line 5 Y\+B/);
  assert.match(readFileSync(join(y, 'a.txt'), 'utf8'), /line 18 by B/);
});

test('xyz land --dry-run previews clean and clashing landings without mutating Y or the lane', () => {
  const { root, y } = project();
  const a = lane(root, y, 'one', 'alice'), b = lane(root, y, 'two', 'bob');
  writeFileSync(join(a.path, 'a.txt'), body(20).replace('line 3\n', 'line 3 A\n'));
  const cleanDry = xyz(root, ['land', '--dry-run'], { cwd: a.path });
  assert.equal(cleanDry.code, 0, cleanDry.out);
  assert.match(cleanDry.out, /Dry run for L1: clean — 1 file would land/);
  assert.doesNotMatch(readFileSync(join(y, 'a.txt'), 'utf8'), /line 3 A/, 'dry-run must not touch Y');
  assert.equal(receipts(root, y).length, 1, 'dry-run must not write a receipt');

  // Land A, then dry-run clashing B
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  writeFileSync(join(b.path, 'a.txt'), body(20).replace('line 3\n', 'line 3 B\n'));
  const clashDry = xyz(root, ['land', '--dry-run'], { cwd: b.path });
  assert.equal(clashDry.code, 1);
  assert.match(clashDry.out, /Dry run for L2: 1 file would clash/);
  assert.doesNotMatch(readFileSync(join(b.path, 'a.txt'), 'utf8'), /<<<<<<</, 'dry-run must not mark files in the lane');
});

test('xyz lanes and xyz arrive warn about overlapping files and behind-Y lanes', () => {
  const { root, y } = project();
  const a = lane(root, y, 'one', 'alice'), b = lane(root, y, 'two', 'bob');
  writeFileSync(join(a.path, 'a.txt'), 'a1\n');
  writeFileSync(join(b.path, 'a.txt'), 'a2\n');
  writeFileSync(join(y, 'c.txt'), 'c updated in Y\n');
  assert.equal(xyz(root, ['save', 'y moved', '--who', 'charlie'], { cwd: y }).code, 0);

  const ls = xyz(root, ['lanes'], { cwd: y }).out;
  assert.match(ls, /Y moved on \(xyz sync\)/);
  assert.match(ls, /⚠ Overlapping files: a\.txt \(L1, L2\)/);
  const ar = xyz(root, ['arrive'], { cwd: y }).out;
  assert.match(ar, /⚠ Overlapping files: a\.txt \(L1, L2\)/);
});

test('clash rebase and land --keep do not leak unrelated unsaved Y edits into the lane', () => {
  const { root, y } = project();
  const a = lane(root, y, 'one', 'alice'), b = lane(root, y, 'two', 'bob');
  writeFileSync(join(a.path, 'a.txt'), body(20).replace('line 4\n', 'line 4 A\n'));
  writeFileSync(join(b.path, 'a.txt'), body(20).replace('line 4\n', 'line 4 B\n'));
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  // Someone has unrelated unsaved WIP in Y's c.txt
  writeFileSync(join(y, 'c.txt'), 'unrelated unsaved WIP in Y\n');
  const clash = xyz(root, ['land'], { cwd: b.path });
  assert.equal(clash.code, 0, clash.out);
  assert.match(clash.out, /1 file clashes/);
  assert.equal(readFileSync(join(b.path, 'c.txt'), 'utf8'), 'c\n', 'unrelated unsaved Y edit must not leak into lane on clash rebase');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, tree, xyz } from './helpers.mjs';
import { pickLanes, laneMenu } from '../src/live.mjs';

const body = n => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
function project() {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'App'), { 'src/a.js': body(20), 'src/b.js': body(20), 'src/c.js': body(20) });
  xyz(root, ['adopt', y]);
  const home = readFileSync(join(y, '.xyz'), 'utf8').trim();
  assert.equal(xyz(root, ['promote', '--yes'], { cwd: y }).code, 0);
  return { root, y, home, live: rel => readFileSync(join(home, 'X', 'current', rel), 'utf8') };
}
const lane = (root, y, why, who) => JSON.parse(xyz(root, ['lane', why, '--who', who, '--json'], { cwd: y }).out);
const edit = (dir, rel, from, to) => writeFileSync(join(dir, rel), body(20).replace(from, to));

test('xyz promote from Y asks which lanes to go live instead of sweeping everyone\'s work in', () => {
  const { root, y, home, live } = project();
  const a = lane(root, y, 'fix a', 'claude-a');
  edit(a.path, 'src/a.js', 'line 3\n', 'line 3 from L1\n');
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  const b = lane(root, y, 'fix b', 'codex');
  edit(b.path, 'src/b.js', 'line 5\n', 'line 5 from L2\n');
  assert.equal(xyz(root, ['land'], { cwd: b.path }).code, 0);
  const c = lane(root, y, 'wip c', 'claude-c');
  edit(c.path, 'src/c.js', 'line 7\n', 'line 7 from L3\n');
  const head = readFileSync(join(home, 'Z', 'head'), 'utf8');

  const r = xyz(root, ['promote'], { cwd: y });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Which lanes should go live\? \(v1 is live now\)/);
  assert.match(r.out, /^\s+1\) L1\s+claude-a\s+"fix a".*landed · in Y, not live yet/m);
  assert.match(r.out, /^\s+2\) L2\s+codex\s+"fix b".*landed · in Y, not live yet/m);
  assert.match(r.out, /^\s+3\) L3\s+claude-c\s+"wip c".*open · not in Y yet — only this lane goes live/m);
  assert.match(r.out, /xyz promote L1 L2 L3/);
  assert.match(r.out, /all of Y as it is: xyz promote --yes/);
  assert.match(r.out, /only what is kept: xyz promote --saved/);
  assert.doesNotMatch(live('src/a.js'), /from L1/, 'nothing went live');
  assert.deepEqual(xyz(root, ['promote', '--dry-run', '--json'], { cwd: y }).code, 0, 'dry-run plans instead of asking');
  assert.doesNotMatch(live('src/a.js'), /from L1/, 'dry-run changed nothing');

  // naming one lane: live + only that lane's work, checked on its copy; Y and its head stay as they were
  const one = xyz(root, ['promote', 'L1', '--no-check'], { cwd: y });
  assert.equal(one.code, 0, one.out);
  assert.match(one.out, /Live now: v2/);
  assert.match(one.out, /Promoted lane L1 \(claude-a, "fix a": 1 file\) on top of v1/);
  assert.doesNotMatch(one.out, /Y doesn't have it/, 'L1 is landed: Y has it already');
  assert.match(live('src/a.js'), /from L1/);
  assert.doesNotMatch(live('src/b.js'), /from L2/);
  assert.doesNotMatch(live('src/c.js'), /from L3/);
  assert.doesNotMatch(readFileSync(join(y, 'src', 'c.js'), 'utf8'), /from L3/, 'the open lane stays out of Y');
  assert.equal(readFileSync(join(home, 'Z', 'head'), 'utf8'), head, 'Y head is untouched');
});

test('xyz promote L1 L2 makes live + only those lanes live; --yes still promotes all of Y', () => {
  const { root, y, home, live } = project();
  edit(y, 'src/c.js', 'line 9\n', 'line 9 direct in Y\n');
  assert.equal(xyz(root, ['save', 'direct work in Y', '--who', 'dave'], { cwd: y }).code, 0);
  const a = lane(root, y, 'fix a', 'claude-a'), b = lane(root, y, 'fix b', 'codex');
  edit(a.path, 'src/a.js', 'line 3\n', 'line 3 from L1\n');
  edit(b.path, 'src/b.js', 'line 5\n', 'line 5 from L2\n');
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  assert.equal(xyz(root, ['land'], { cwd: b.path }).code, 0);
  const head = readFileSync(join(home, 'Z', 'head'), 'utf8');

  const r = xyz(root, ['promote', 'L1', 'L2', '--no-check'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Live now: v2/);
  assert.match(r.out, /Promoted lanes L1 \(claude-a, "fix a": 1 file\) \+ L2 \(codex, "fix b": 1 file\) on top of v1/);
  assert.doesNotMatch(r.out, /Y doesn't have it/, 'both lanes are landed: Y has them');
  assert.match(live('src/a.js'), /from L1/);
  assert.match(live('src/b.js'), /from L2/);
  assert.doesNotMatch(live('src/c.js'), /direct in Y/, 'other work in Y did not ride along');
  assert.equal(readFileSync(join(home, 'Z', 'head'), 'utf8'), head, 'Y head is untouched');
  const rec = JSON.parse(xyz(root, ['receipts', '1', '--json'], { cwd: y }).out)[0];
  assert.equal(rec.title, 'Made v2 live from L1, L2');

  const all = xyz(root, ['promote', '--yes', '--no-check'], { cwd: y });
  assert.equal(all.code, 0, all.out);
  assert.match(all.out, /Live now: v3/);
  assert.match(live('src/c.js'), /direct in Y/, '--yes takes all of Y');

  // Y matches live now: a plain promote neither asks nor needs --yes
  edit(y, 'src/a.js', 'line 11\n', 'line 11 later\n');
  const later = xyz(root, ['promote', '--no-check'], { cwd: y });
  assert.equal(later.code, 0, later.out);
  assert.match(later.out, /Live now: v4/);
  assert.match(live('src/a.js'), /line 11 later/);
});

test('lanes whose work is already live are not asked about again', () => {
  const { root, y, live } = project();
  const a = lane(root, y, 'one', 'claude-a'), b = lane(root, y, 'two', 'codex');
  edit(a.path, 'src/a.js', 'line 2\n', 'line 2 A\n');
  edit(b.path, 'src/b.js', 'line 4\n', 'line 4 B\n');
  assert.equal(xyz(root, ['promote', 'L1', '--no-check'], { cwd: y }).code, 0);
  assert.match(live('src/a.js'), /line 2 A/);
  let r = xyz(root, ['promote'], { cwd: y });
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /^\s+\d+\) L1 /m, 'L1 is live already');
  assert.match(r.out, /^\s+1\) L2 /m);
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  assert.equal(xyz(root, ['land'], { cwd: b.path }).code, 0);
  r = xyz(root, ['promote'], { cwd: y });
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /^\s+\d+\) L1 /m);
  assert.match(r.out, /^\s+1\) L2 /m);
  const pick = xyz(root, ['promote', 'L2', '--no-check'], { cwd: y });
  assert.equal(pick.code, 0, pick.out);
  assert.match(live('src/a.js'), /line 2 A/);
  assert.match(live('src/b.js'), /line 4 B/);
  edit(y, 'src/c.js', 'line 1\n', 'line 1 edit\n');
  const plain = xyz(root, ['promote', '--no-check'], { cwd: y });
  assert.equal(plain.code, 0, plain.out);
  assert.match(plain.out, /Live now: v4/);
});

test('lanes picked together compose on live; a lane promoted with others counts as live once it lands', () => {
  const { root, y, live } = project();
  const a = lane(root, y, 'one', 'claude-a'), b = lane(root, y, 'two', 'codex');
  edit(a.path, 'src/a.js', 'line 2\n', 'line 2 A\n');
  edit(b.path, 'src/a.js', 'line 18\n', 'line 18 B\n');
  let r = xyz(root, ['promote', 'L1', 'L2', '--no-check'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Live now: v2/);
  assert.match(live('src/a.js'), /line 2 A[\s\S]*line 18 B/);
  assert.match(r.out, /Y doesn't have it until L1, L2 land/);
  // both land into Y: their combined work is live, so a plain promote has nothing left to ask about
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  assert.equal(xyz(root, ['land'], { cwd: b.path }).code, 0);
  r = xyz(root, ['promote', '--no-check'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Live now: v3/);
  assert.match(live('src/a.js'), /line 2 A[\s\S]*line 18 B/);
});

test('lanes that clash with what is live refuse together, naming them; one lane alone keeps its own message', () => {
  const { root, y, live } = project();
  const a = lane(root, y, 'one', 'claude-a'), b = lane(root, y, 'two', 'codex');
  edit(a.path, 'src/a.js', 'line 2\n', 'line 2 live\n');
  assert.equal(xyz(root, ['promote', 'L1', '--no-check'], { cwd: y }).code, 0);
  edit(b.path, 'src/a.js', 'line 2\n', 'line 2 B\n');
  const c = lane(root, y, 'three', 'claude-c');
  edit(c.path, 'src/a.js', 'line 2\n', 'line 2 C\n');
  let r = xyz(root, ['promote', 'L2', 'L3', '--no-check'], { cwd: y });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /nothing went live: L2, L3 change a file that also changed in what's live since the lanes started \(src\/a\.js\)/);
  assert.match(live('src/a.js'), /line 2 live/, 'live unchanged');
  r = xyz(root, ['promote', 'L2', '--no-check'], { cwd: y });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /nothing went live: L2 changes a file that also changed in what's live since the lane started \(src\/a\.js\)/);
});

test('promote args: a receipt and lanes cannot be mixed; two receipts are refused', () => {
  const { root, y } = project();
  let r = xyz(root, ['promote', 'r-0001', 'L1'], { cwd: y });
  assert.equal(r.code, 1);
  assert.match(r.out, /name lanes \(xyz promote L5 L7\) or a receipt \(xyz promote r-0042\), not both/);
  r = xyz(root, ['promote', 'r-0001', 'r-0002'], { cwd: y });
  assert.equal(r.code, 1);
  assert.match(r.out, /one receipt at most: xyz promote r-0042/);
});

test('pickLanes reads numbers, ids, all and nothing; candidate order is kept', () => {
  const cands = [
    { lane: { id: 'L1', who: 'a', why: 'one', status: 'landed' }, touched: ['f1'], unresolved: [] },
    { lane: { id: 'L2', who: 'b', why: 'two', status: 'open' }, touched: ['f1', 'f2'], unresolved: [] },
    { lane: { id: 'L7', who: 'c', why: 'seven', status: 'landed' }, touched: ['f3'], unresolved: [] },
  ];
  assert.deepEqual(pickLanes('', cands), { none: true });
  assert.deepEqual(pickLanes('n', cands), { none: true });
  assert.deepEqual(pickLanes('a', cands), { all: true });
  assert.deepEqual(pickLanes('3', cands).lanes.map(c => c.lane.id), ['L7']);
  assert.deepEqual(pickLanes('3 1', cands).lanes.map(c => c.lane.id), ['L1', 'L7'], 'candidate order, not typed order');
  assert.deepEqual(pickLanes('L7, L1', cands).lanes.map(c => c.lane.id), ['L1', 'L7']);
  assert.deepEqual(pickLanes('L7 L7', cands).lanes.map(c => c.lane.id), ['L7']);
  assert.deepEqual(pickLanes('1 L7', cands).lanes.map(c => c.lane.id), ['L1', 'L7']);
  assert.equal(pickLanes('9', cands).bad, '9');
  assert.equal(pickLanes('L9', cands).bad, 'l9');
  assert.equal(pickLanes('nope', cands).bad, 'nope');
  const menu = laneMenu(cands, 'v3').join('\n');
  assert.match(menu, /Which lanes should go live\? \(v3 is live now\)/);
  assert.match(menu, /1\) L1\s+a\s+"one".*landed · in Y, not live yet/);
  assert.match(menu, /2\) L2\s+b\s+"two".*open · not in Y yet/);
  assert.match(menu, /a\) all of Y/);
});

test('in a script, --saved without a lane promotes only what is kept (same as --yes --saved), no picker', () => {
  const { root, y, home, live } = project();
  const a = lane(root, y, 'fix a', 'claude-a');
  edit(a.path, 'src/a.js', 'line 3\n', 'line 3 from L1\n');
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  const b = lane(root, y, 'wip b', 'codex');
  edit(b.path, 'src/b.js', 'line 5\n', 'line 5 from L2\n');
  writeFileSync(join(y, 'src/c.js'), body(20).replace('line 7\n', 'line 7 unsaved\n'));
  const head = readFileSync(join(home, 'Z', 'head'), 'utf8');

  const r = xyz(root, ['promote', '--saved', '--no-check'], { cwd: y });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Live now: v2/);
  assert.match(live('src/a.js'), /from L1/, 'landed kept work went live');
  assert.doesNotMatch(live('src/b.js'), /from L2/, 'open lane stays out');
  assert.doesNotMatch(live('src/c.js'), /unsaved/, 'unsaved edit in Y stays out');
  assert.match(readFileSync(join(y, 'src/c.js'), 'utf8'), /unsaved/, 'Y untouched');
  assert.equal(readFileSync(join(home, 'Z', 'head'), 'utf8'), head, 'Y head untouched');

  // live-not-landed would refuse a plain Y promote; --saved in a script is --yes --saved, so it goes through like --yes
  assert.equal(xyz(root, ['promote', 'L2', '--no-check'], { cwd: y }).code, 0);
  assert.match(live('src/b.js'), /from L2/);
  const plan = JSON.parse(xyz(root, ['promote', '--dry-run', '--saved', '--json'], { cwd: y }).out);
  assert.deepEqual(plan.blockers, [], 'a scripted --saved plans the same way it promotes: no refusal from waiting lanes');
  const again = xyz(root, ['promote', '--saved', '--no-check'], { cwd: y });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Promoted what was kept to X/);
  assert.doesNotMatch(live('src/b.js'), /from L2/, 'same as --yes --saved: ships the kept Y state');
});

test('xyz promote --dry-run and --json print the plan (lanes, files, check scope) and change nothing', () => {
  const { root, y, home, live } = project();
  const a = lane(root, y, 'fix a', 'claude-a');
  edit(a.path, 'src/a.js', 'line 3\n', 'line 3 from L1\n');
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  const b = lane(root, y, 'wip b', 'codex');
  edit(b.path, 'src/b.js', 'line 5\n', 'line 5 from L2\n');
  writeFileSync(join(y, 'src/c.js'), body(20).replace('line 7\n', 'line 7 unsaved\n'));
  const versions = () => readdirSync(join(home, 'X', 'versions')).sort();
  const before = versions(), head = readFileSync(join(home, 'Z', 'head'), 'utf8');

  const dry = xyz(root, ['promote', '--dry-run'], { cwd: y });
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /Promote plan — App \(dry run: nothing was changed\)/);
  assert.match(dry.out, /Live now: v1/);
  assert.match(dry.out, /Lanes waiting to go live:/);
  assert.match(dry.out, /1\) L1\s+claude-a\s+"fix a".*landed · in Y, not live yet/);
  assert.match(dry.out, /2\) L2\s+codex\s+"wip b".*open · not in Y yet/);
  assert.match(dry.out, /Nothing was chosen/);
  assert.deepEqual(versions(), before, 'dry-run made no version');

  // --json with lanes waiting and nothing chosen: the plan as JSON, exit 0, no prompt
  const planned = xyz(root, ['promote', '--json'], { cwd: y });
  assert.equal(planned.code, 0, planned.out);
  const plan = JSON.parse(planned.out);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.wouldAsk, true);
  assert.equal(plan.live.label, 'v1');
  assert.deepEqual(plan.candidates.map(c => c.id), ['L1', 'L2']);
  assert.equal(plan.target, null);
  assert.deepEqual(plan.unsaved.files, ['src/c.js']);
  assert.deepEqual(versions(), before);

  // naming a lane, --saved or --yes gives the concrete plan, still changing nothing
  const one = JSON.parse(xyz(root, ['promote', '--dry-run', 'L1', '--json'], { cwd: y }).out);
  assert.equal(one.target.kind, 'lanes');
  assert.equal(one.target.lanes[0].id, 'L1');
  assert.deepEqual(one.target.changed, ['src/a.js']);
  const kept = JSON.parse(xyz(root, ['promote', '--dry-run', '--saved', '--json'], { cwd: y }).out);
  assert.equal(kept.target.kind, 'saved');
  assert.deepEqual(kept.target.changed, ['src/a.js']);
  const all = JSON.parse(xyz(root, ['promote', '--dry-run', '--yes', '--json'], { cwd: y }).out);
  assert.equal(all.target.kind, 'y');
  assert.deepEqual(all.target.changed.sort(), ['src/a.js', 'src/c.js']);
  assert.deepEqual(versions(), before);
  assert.equal(readFileSync(join(home, 'Z', 'head'), 'utf8'), head, 'Y head untouched');
  assert.doesNotMatch(live('src/a.js'), /from L1/, 'nothing went live');

  // --json WITH a choice still promotes and prints the receipt JSON (not a plan)
  const done = xyz(root, ['promote', '--saved', '--json', '--no-check'], { cwd: y });
  assert.equal(done.code, 0, done.out);
  const rec = JSON.parse(done.out);
  assert.equal(rec.dryRun, undefined);
  assert.equal(rec.label, 'v2');
  assert.match(live('src/a.js'), /from L1/);
});

test('inside a lane, xyz promote --dry-run plans only that lane\'s work and changes nothing', () => {
  const { root, y, home, live } = project();
  const a = lane(root, y, 'one', 'claude-a');
  edit(a.path, 'src/a.js', 'line 2\n', 'line 2 A\n');
  const r = xyz(root, ['promote', '--dry-run', '--json'], { cwd: a.path });
  assert.equal(r.code, 0, r.out);
  const plan = JSON.parse(r.out);
  assert.equal(plan.target.kind, 'lanes');
  assert.deepEqual(plan.target.lanes.map(l => l.id), ['L1']);
  assert.deepEqual(plan.target.changed, ['src/a.js']);
  assert.equal(plan.wouldAsk, false);
  assert.match(live('src/a.js'), /line 2\nline 3/, 'live unchanged');
  assert.equal(existsSync(join(home, 'X', 'versions')), true);
  assert.equal(readdirSync(join(home, 'X', 'versions')).length, 1);
});

test('on a terminal, xyz promote lists the lanes and goes live with the ones picked by number', () => {
  const { root, y, live } = project();
  const a = lane(root, y, 'one', 'claude-a'), b = lane(root, y, 'two', 'codex');
  edit(a.path, 'src/a.js', 'line 2\n', 'line 2 A\n');
  edit(b.path, 'src/b.js', 'line 4\n', 'line 4 B\n');
  assert.equal(xyz(root, ['land'], { cwd: a.path }).code, 0);
  assert.equal(xyz(root, ['land'], { cwd: b.path }).code, 0);
  const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;
  const env = { ...process.env, XYZ_ROOT: root, XYZ_RAM: join(root, '.ram'), XYZ_WHO: '', XYZ_CHECK_COPY: '', XYZ_VERSION: '', XYZ_HOME: '', XYZ_Y: '', XYZ_IN_TURN: '', XYZ_TEST_REMOTE: '', XYZ_TEST_REMOTE_FALLBACK: '', XYZ_REMOTE_SHELL: '' };
  const cmd = `"${process.execPath}" "${BIN}" promote --no-check`;
  const r = spawnSync('script', ['-qec', cmd, '/dev/null'], { cwd: y, encoding: 'utf8', input: '2\n', env, timeout: 60000 });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  const out = r.stdout + r.stderr;
  assert.match(out, /Which lanes should go live\? \(v1 is live now\)/);
  assert.match(out, /Lanes to make live/);
  assert.match(out, /Live now: v2/);
  assert.match(live('src/b.js'), /line 4 B/);
  assert.doesNotMatch(live('src/a.js'), /line 2 A/, 'only the picked lane went live');
});

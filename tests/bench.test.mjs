// The bench: concurrent lanes drop, the project chat reads and ticks, nothing is lost and nothing is locked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';

const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;

function project(extra = {}) {
  const root = tmp('root-'), work = tmp('work-');
  const folder = tree(join(work, 'BenchApp'), { 'README.md': '# Bench App\n\nPasses notes between agents.\n', 'src/a.mjs': 'a\n' });
  xyz(root, ['adopt', folder, '--who', 'claude']);
  if (Object.keys(extra).length) writeFileSync(join(root, 'BenchApp', 'xyz.json'), JSON.stringify({ name: 'BenchApp', bench: extra }, null, 2));
  return { root, folder, home: join(root, 'BenchApp'), bench: join(root, 'BenchApp', '.xyz', 'bench') };
}
const active = dir => readdirSync(join(dir, 'active')).filter(n => n.endsWith('.md'));
const swept = dir => existsSync(join(dir, 'swept')) ? readdirSync(join(dir, 'swept')).filter(n => n.endsWith('.md')) : [];
const json = (root, cwd, args) => JSON.parse(xyz(root, [...args, '--json'], { cwd }).out);

/** Many lanes dropping at the same moment, through the real command. */
function dropMany(root, cwd, n) {
  return new Promise((done, fail) => {
    let left = n, err = null;
    for (let i = 0; i < n; i++) {
      const p = spawn(process.execPath, [BIN, 'bench', 'drop', '--body', `lane ${i} says hi`, '--title', `report ${i}`, '--from', `lane-${i}`],
        { cwd, env: { ...process.env, XYZ_ROOT: root , XYZ_WHO: '' } });
      p.on('error', e => { err = err ?? e; });
      p.on('close', code => { if (code !== 0) err = err ?? new Error(`drop ${i} exited ${code}`); if (--left === 0) err ? fail(err) : done(); });
    }
  });
}

test('a drop leaves a readable envelope and the hud shows it', () => {
  const { root, folder, bench } = project();
  const d = json(root, folder, ['bench', 'drop', '--body', 'the wire check passed\nsecond line', '--title', 'Phase A2 wire check report', '--from', 'Builder', '--lane', 'phase-a2-eye', '--for', 'Reviewer']);
  assert.match(d.slot, /^[a-z0-9]{3,4}$/, `slot ${d.slot}`);
  assert.equal(d.ttl_beats, 6, 'a note for one agent gets the targeted countdown');
  assert.equal(active(bench).length, 1);
  assert.match(active(bench)[0], new RegExp(`^\\d{13}-${d.slot}\\.md$`), 'named <unix ms>-<slot>.md');
  const raw = readFileSync(join(bench, 'active', active(bench)[0]), 'utf8');
  assert.match(raw, /^---\nslot: /);
  assert.match(raw, /title: Phase A2 wire check report\nfrom: Builder\nlane: phase-a2-eye\nfor: Reviewer\n/);
  assert.match(raw, /\nread_by: \[\]\npinned: false\nannounced: false\n---\nthe wire check passed\nsecond line\n?$/);

  const team = json(root, folder, ['bench', 'drop', '--body', 'for everyone', '--title', 'shared', '--from', 'Reviewer']);
  assert.equal(team.ttl_beats, 5, 'a broadcast gets the team countdown');

  const h = xyz(root, ['bench', 'hud'], { cwd: folder }).out.trim().split('\n');
  assert.equal(h[0], '[BENCH - 2 items on counter]');
  assert.match(h[1], /^\[NEW ON BENCH\] 2 items fresh from the lanes: /);
  assert.match(h.join('\n'), new RegExp(`\\* NEW slot:${d.slot} \\| Phase A2 wire check report \\| from: Builder \\(lane:phase-a2-eye\\) -> for: Reviewer \\| ttl: 6 beats \\(unread\\)`));
  assert.deepEqual(json(root, folder, ['bench', 'hud']).items.map(i => i.slot).sort(), [d.slot, team.slot].sort());
  assert.equal(readdirSync(join(bench, 'staging')).length, 0, 'staging is left clean');
});

test('a clear bench costs nothing', () => {
  const { root, folder } = project();
  assert.equal(xyz(root, ['bench', 'hud'], { cwd: folder }).out, '');
  assert.deepEqual(json(root, folder, ['bench', 'hud']), { items: [], lines: [], fresh: 0 });
  const brief = xyz(root, ['arrive'], { cwd: folder }).out;
  assert.doesNotMatch(brief, /BENCH/);
});

test('lanes dropping at once never lose a write or share a slot', async () => {
  const { root, folder, bench } = project();
  await dropMany(root, folder, 24);
  const items = json(root, folder, ['bench', 'hud']).items;
  assert.equal(items.length, 24, 'nothing was overwritten');
  assert.equal(new Set(items.map(i => i.slot)).size, 24, 'every slot id is its own');
  assert.equal(active(bench).length, 24);
  assert.equal(readdirSync(join(bench, 'staging')).length, 0, 'no temp file was left behind');
  // and a second round still cannot collide with what is already there
  await dropMany(root, folder, 8);
  const after = json(root, folder, ['bench', 'hud']).items;
  assert.equal(after.length, 32);
  assert.equal(new Set(after.map(i => i.slot)).size, 32);
});

test('a note aimed at one agent runs out once that agent has read it; a team note keeps its countdown', () => {
  const { root, folder } = project();
  const mine = json(root, folder, ['bench', 'drop', '--body', 'hand-off', '--title', 'for you', '--from', 'Builder', '--for', 'Reviewer']);
  const ours = json(root, folder, ['bench', 'drop', '--body', 'broadcast', '--title', 'for the team']);

  const peek = json(root, folder, ['bench', 'grab', ours.slot, '--reader', 'Reviewer']);
  assert.equal(peek.meta.ttl_beats, 5, 'a team note is on its normal clock so others still get a turn');
  assert.deepEqual(peek.meta.read_by, ['Reviewer']);
  assert.equal(peek.decayed, false);
  assert.match(peek.body, /broadcast/);

  const wrong = json(root, folder, ['bench', 'grab', mine.slot, '--reader', 'Passerby']);
  assert.equal(wrong.meta.ttl_beats, 6, 'someone else reading it does not spend the hand-off');
  assert.deepEqual(wrong.meta.read_by, ['Passerby']);

  const got = json(root, folder, ['bench', 'grab', mine.slot, '--reader', 'Reviewer']);
  assert.equal(got.meta.ttl_beats, 2, 'trimmed to post_grab_ttl_beats');
  assert.equal(got.decayed, true);
  assert.deepEqual(got.meta.read_by, ['Passerby', 'Reviewer']);

  // a bare --reader match still counts when the hook-style name carries a session suffix
  const other = json(root, folder, ['bench', 'drop', '--body', 'x', '--title', 'suffixed', '--for', 'Qoder']);
  assert.equal(json(root, folder, ['bench', 'grab', other.slot, '--reader', 'qoder-42b1']).meta.ttl_beats, 2);

  // no --reader at all: the first grab is the addressee taking it
  const blind = json(root, folder, ['bench', 'drop', '--body', 'x', '--title', 'no reader', '--for', 'Reviewer']);
  assert.equal(json(root, folder, ['bench', 'grab', blind.slot]).meta.ttl_beats, 2, 'first grab without --reader decays it');

  // and grabbing twice with one name keeps read_by free of duplicates
  const twice = json(root, folder, ['bench', 'grab', ours.slot, '--reader', 'Reviewer']);
  assert.deepEqual(twice.meta.read_by, ['Reviewer']);
});

test('pinned items sit still through a tick; unpinning puts them back on the clock', () => {
  const { root, folder, bench } = project();
  const held = json(root, folder, ['bench', 'drop', '--body', 'keep', '--title', 'pinned note', '--pin']);
  const loose = json(root, folder, ['bench', 'drop', '--body', 'go', '--title', 'loose note', '--ttl', '2']);
  assert.equal(held.pinned, true);
  xyz(root, ['bench', 'tick'], { cwd: folder });
  xyz(root, ['bench', 'tick'], { cwd: folder });
  const items = json(root, folder, ['bench', 'hud']).items;
  assert.deepEqual(items.map(i => i.slot), [held.slot], 'only the pinned one is left');
  assert.equal(items[0].ttl_beats, 5, 'one broadcast beat off, the pinned one never moved');
  assert.equal(swept(bench).length, 1);

  const r = xyz(root, ['bench', 'unpin', held.slot, '--json'], { cwd: folder });
  assert.equal(JSON.parse(r.out).pinned, false);
  xyz(root, ['bench', 'tick'], { cwd: folder });
  assert.equal(json(root, folder, ['bench', 'hud']).items[0].ttl_beats, 4);
  xyz(root, ['bench', 'pin', held.slot, '--json'], { cwd: folder });
  for (let i = 0; i < 8; i++) xyz(root, ['bench', 'tick'], { cwd: folder });
  assert.deepEqual(json(root, folder, ['bench', 'hud']).items.map(i => i.slot), [held.slot], 'immune again');
});

test('the clock sweeps what runs out and forgets the oldest swept files', () => {
  const { root, folder, bench } = project({ swept_limit: 3 });
  const slots = [];
  for (let i = 0; i < 5; i++) slots.push(json(root, folder, ['bench', 'drop', '--body', `n${i}`, '--title', `note ${i}`, '--ttl', '1']).slot);
  assert.equal(active(bench).length, 5);
  const t = xyz(root, ['bench', 'tick', '--json'], { cwd: folder });
  const r = JSON.parse(t.out);
  assert.equal(r.beat, 5);
  assert.deepEqual(r.swept.sort(), slots.slice().sort(), 'all of them were at their last beat');
  assert.equal(active(bench).length, 0);
  assert.deepEqual(swept(bench).length, 3, `swept_limit 3 keeps three: ${swept(bench)}`);
  assert.equal(json(root, folder, ['bench', 'hud']).items.length, 0);
  // what is still in swept/ explains itself; what the ring buffer forgot reads as never dropped
  const kept = swept(bench).map(n => n.replace(/^.*?-/, '').replace(/\.md$/, ''));
  assert.equal(kept.length, 3);
  assert.match(xyz(root, ['bench', 'grab', kept[0]], { cwd: folder }).out, /off the bench already/);
  assert.match(xyz(root, ['bench', 'grab', slots.find(s => !kept.includes(s))], { cwd: folder }).out, /nothing on the bench in slot/);
});

test('promote keeps the item in Z as a receipt and clears the slot', () => {
  const { root, folder, bench } = project();
  const d = json(root, folder, ['bench', 'drop', '--body', 'the measured lag was 40 ms\nend', '--title', 'provider-lag-trace', '--from', 'Reviewer', '--lane', 'lag-check']);
  const p = json(root, folder, ['bench', 'promote', d.slot, '--note', 'worth keeping', '--who', 'Qoder']);
  assert.match(p.receipt, /^r-\d{4}$/);
  assert.equal(p.slot, d.slot);
  assert.ok(existsSync(p.file), `receipt file at ${p.file}`);
  const md = readFileSync(p.file, 'utf8');
  assert.match(md, /^# Bench \w{3} kept: provider-lag-trace\n/);
  assert.match(md, /who: Qoder · kind: bench · id: /);
  assert.match(md, /why: worth keeping/);
  assert.match(md, /lane: lag-check\nfor: team\n/);
  assert.match(md, /the measured lag was 40 ms\nend/);
  assert.equal(active(bench).length, 0, 'the slot came off the counter');
  assert.equal(swept(bench).length, 1, 'and its last state is in swept/');
  const rec = json(root, folder, ['receipts', '--json'], { cwd: folder })[0];
  assert.equal(rec.kind, 'bench');
  const { created_at: at, file: fname, ...keptFields } = rec.bench;
  assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.match(fname, /^\d{13}-\w{3}\.md$/);
  assert.deepEqual(keptFields, { slot: d.slot, title: 'provider-lag-trace', from: 'Reviewer', lane: 'lag-check', for: 'team', read_by: [] });
  const again = xyz(root, ['bench', 'promote', d.slot], { cwd: folder });
  assert.equal(again.code, 1, again.out);
  assert.match(again.out, /off the bench already/);
});

test('the hud flags what is new, and --mark-announced spends that attention once', () => {
  const { root, folder } = project();
  const a = json(root, folder, ['bench', 'drop', '--body', 'x', '--title', 'first', '--for', 'Reviewer']);
  assert.match(xyz(root, ['bench', 'hud'], { cwd: folder }).out, /\* NEW slot:/);
  xyz(root, ['bench', 'hud', '--mark-announced'], { cwd: folder });
  const second = xyz(root, ['bench', 'hud'], { cwd: folder }).out;
  assert.match(second, /^\[BENCH - 1 item on counter\]\n\* slot:/, 'no NEW line the turn after');
  assert.equal(json(root, folder, ['bench', 'hud']).items[0].announced, true);
  // a viewer who has not read it yet is still shown it as new
  assert.match(xyz(root, ['bench', 'hud', '--viewer', 'Reviewer'], { cwd: folder }).out, /\* NEW slot:/);
  xyz(root, ['bench', 'grab', a.slot, '--reader', 'Reviewer'], { cwd: folder });
  assert.doesNotMatch(xyz(root, ['bench', 'hud', '--viewer', 'Reviewer'], { cwd: folder }).out, /\* NEW slot:/);
  assert.match(xyz(root, ['bench', 'hud', '--viewer', 'Reviewer'], { cwd: folder }).out, /\(read by: Reviewer\)/);
});

test('xyz arrive carries the bench, and a lane shares its project bench', () => {
  const { root, folder, home } = project();
  const lane = xyz(root, ['lane', 'dropping a note', '--who', 'Builder'], { cwd: folder });
  assert.equal(lane.code, 0, lane.out);
  const path = lane.out.match(/Work here: (.+)/)[1];
  const d = json(root, path, ['bench', 'drop', '--body', 'from the lane', '--title', 'lane report', '--from', 'Builder', '--lane', 'L1']);
  assert.equal(d.ttl_beats, 5);
  assert.ok(existsSync(join(home, '.xyz', 'bench', 'active')), 'the bench is the project\'s, not the lane\'s');
  const brief = xyz(root, ['arrive'], { cwd: folder });
  assert.equal(brief.code, 0, brief.out);
  assert.match(brief.out, /▸ \[BENCH - 1 item on counter\]/);
  assert.match(brief.out, /\* NEW slot:/);
  assert.ok(brief.out.length < 6000, `brief is ${brief.out.length} chars`);
  // a long queue stays short inside a brief
  for (let i = 0; i < 8; i++) xyz(root, ['bench', 'drop', '--body', 'x', '--title', `more ${i}`], { cwd: path });
  assert.match(xyz(root, ['arrive'], { cwd: folder }).out, /^\* … 3 more \(xyz bench hud\)$/m);
  assert.ok(xyz(root, ['arrive'], { cwd: folder }).out.length < 6000);
});

test('xyz.json decides the countdowns', () => {
  const { root, folder } = project({ targeted_ttl_beats: 9, team_ttl_beats: 7, post_grab_ttl_beats: 1, swept_limit: 2 });
  const a = json(root, folder, ['bench', 'drop', '--body', 'x', '--title', 'for one', '--for', 'Reviewer']);
  const b = json(root, folder, ['bench', 'drop', '--body', 'x', '--title', 'for all']);
  assert.equal(a.ttl_beats, 9);
  assert.equal(b.ttl_beats, 7);
  assert.equal(json(root, folder, ['bench', 'grab', a.slot, '--reader', 'Reviewer']).meta.ttl_beats, 1);
  assert.deepEqual(json(root, folder, []).settings.bench, { targeted_ttl_beats: 9, team_ttl_beats: 7, post_grab_ttl_beats: 1, swept_limit: 2 });
  assert.equal(json(root, folder, ['bench', 'drop', '--body', 'x', '--title', 'explicit', '--ttl', '42']).ttl_beats, 42, '--ttl wins over both');
});

test('a folder called .xyz never passes for the mark, in either layout', () => {
  const { root, folder, home } = project();
  xyz(root, ['bench', 'drop', '--body', 'x', '--title', 'makes the folder'], { cwd: folder });
  assert.ok(existsSync(join(home, '.xyz')), 'the bench lives there');
  // standing in the home itself is how a single project is worked on
  for (const args of [['status'], ['arrive'], ['receipts'], ['lanes']]) {
    const r = xyz(root, args, { cwd: home });
    assert.equal(r.code, 0, `xyz ${args.join(' ')} from the home: ${r.out}`);
  }
  const single = tmp('work-');
  const made = xyz(root, ['new', 'Solo', '--single', '--at', single]);
  assert.equal(made.code, 0, made.out);
  const sh = join(single, 'Solo');
  xyz(root, ['bench', 'drop', '--body', 'single project note', '--title', 'solo note'], { cwd: join(sh, 'Y') });
  assert.ok(existsSync(join(sh, '.xyz', 'bench', 'active')));
  const seen = xyz(root, ['status'], { cwd: sh });
  assert.equal(seen.code, 0, seen.out);
  assert.match(seen.out, /Solo/);
  assert.match(xyz(root, ['arrive'], { cwd: join(sh, 'Y') }).out, /BENCH - 1 item/);
  assert.match(xyz(root, ['changed'], { cwd: sh }).out, /Nothing unsaved|nothing/i);
});

test('what it refuses, and why', () => {
  const { root, folder, bench } = project();
  const bin = join(tmp('bin-'), 'blob.bin');
  writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 0, 0, 0, 2, 0]));
  const r = xyz(root, ['bench', 'drop', bin, '--title', 'a png'], { cwd: folder });
  assert.equal(r.code, 1); assert.match(r.out, /not text/);
  assert.match(xyz(root, ['bench', 'grab', 'zzz'], { cwd: folder }).out, /nothing on the bench in slot zzz/);
  assert.match(xyz(root, ['bench', 'drop'], { cwd: folder, env: {} }).out, /what to drop/);
  assert.match(xyz(root, ['bench', 'frobnicate'], { cwd: folder }).out, /no bench frobnicate/);
  const ok = json(root, folder, ['bench', 'drop', '--body', 'a real note', '--title', 'refusal check']);
  assert.match(xyz(root, ['bench'], { cwd: folder }).out, /^\[BENCH - 1 item on counter\]/, 'bare xyz bench is the hud');
  assert.equal(active(bench).length, 1);
  assert.equal(xyz(root, ['bench', 'drop', '--body', '   ', '--title', 'empty'], { cwd: folder }).code, 1, 'an empty note is a mistake, not a drop');
  // a hand-written file with no envelope still reads, so the counter is never a black box
  writeFileSync(join(bench, 'active', `${Date.now()}-hand.md`), 'just some text a person left here\n');
  const h = json(root, folder, ['bench', 'hud']);
  assert.equal(h.items.length, 2);
  assert.match(xyz(root, ['bench', 'grab', 'hand'], { cwd: folder }).out, /just some text a person left here/);
});

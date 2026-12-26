import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';

function project() {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'Notes'), { 'a.txt': 'one\n', 'b.txt': 'b\n' });
  xyz(root, ['adopt', y]);
  const home = readFileSync(join(y, '.xyz'), 'utf8').trim();
  return { root, y, home, notes: join(home, 'Z', 'NOTES.md') };
}
const append = (f, text) => writeFileSync(f, readFileSync(f, 'utf8') + text);
const save = (root, y, why) => JSON.parse(xyz(root, ['save', why, '--json'], { cwd: y }).out);

test('a promote marks "(not promoted)" notes live when their receipts are in what went live', () => {
  const { root, y, notes } = project();
  writeFileSync(join(y, 'a.txt'), 'two\n');
  const r1 = save(root, y, 'changed a');
  append(notes, `\n## Changed a — L1/${r1.id} (not promoted), 26 Dec 2026\n\nBody text.\n\n## Never saved — L2/r-9999 (not promoted), 26 Dec 2026\n`);
  const p = xyz(root, ['promote', '--no-check'], { cwd: y });
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /Live now: v1/);
  const text = readFileSync(notes, 'utf8');
  assert.match(text, new RegExp(`## Changed a — L1/${r1.id} \\(live as v1\\), 26 Dec 2026`));
  assert.match(text, /## Never saved — L2\/r-9999 \(not promoted\)/, 'an unknown receipt is left alone');
  assert.equal(existsSync(join(y, 'a.txt')), true);
});

test('arrive tags in-progress notes whose receipts are already live, and says when every one is', () => {
  const { root, y, notes } = project();
  writeFileSync(join(y, 'a.txt'), 'two\n');
  const r1 = save(root, y, 'changed a');
  const starter = readFileSync(notes, 'utf8').replace(/## In progress\n[\s\S]*?\n## For the next person/, `## In progress\n\n- 26 Dec 2026 (Qoder, L1/${r1.id}): changed a\n\n## For the next person`);
  writeFileSync(notes, starter);
  // not live yet: no live tag, no summary
  let out = xyz(root, ['arrive'], { cwd: y }).out;
  assert.match(out, /changed a/);
  assert.doesNotMatch(out, /\[live as v1\]/);
  assert.doesNotMatch(out, /every receipt noted here is live/);
  // promote makes it live
  assert.equal(xyz(root, ['promote', '--no-check'], { cwd: y }).code, 0);
  out = xyz(root, ['arrive'], { cwd: y }).out;
  assert.match(out, /\[live as v1\]/);
  assert.match(out, /every receipt noted here is live in v1/);
  // a newer saved change makes the section mixed again: only the older line is tagged
  writeFileSync(join(y, 'b.txt'), 'b2\n');
  const r2 = save(root, y, 'changed b');
  writeFileSync(notes, readFileSync(notes, 'utf8').replace('## For the next person', `- 26 Dec 2026 (Qoder, L1/${r2.id}): changed b\n\n## For the next person`));
  out = xyz(root, ['arrive'], { cwd: y }).out;
  assert.match(out, new RegExp(`${r1.id}\\): changed a \\[live as v1\\]`));
  assert.doesNotMatch(out, new RegExp(`${r2.id}[^\\n]*\\[live`));
  assert.doesNotMatch(out, /every receipt noted here is live/);
  // once r2 is live too (after its own save/promote), the second promote marks both at v2
  writeFileSync(notes, readFileSync(notes, 'utf8').replace(`L1/${r2.id}): changed b`, `L1/${r2.id}): changed b (not promoted)`));
  assert.equal(xyz(root, ['promote', '--no-check'], { cwd: y }).code, 0);
  assert.match(readFileSync(notes, 'utf8'), new RegExp(`${r2.id}\\): changed b \\(live as v2\\)`));
  assert.match(xyz(root, ['arrive'], { cwd: y }).out, /every receipt noted here is live in v2/);
});

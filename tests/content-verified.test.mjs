// Harness 2.0 B2: a receipt is a promise about content, not just about paths.
// (a) a new 0-byte file is never silently sealed as a clean auto-save, (b) kept blobs are read back and
// verified, (c) `xyz changed` names the snapshot it compared with, (d) real receipts replay with no empty blobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, utimesSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { tmp, tree, xyz } from './helpers.mjs';
import { save, verifyContent, EMPTY_SETTLE_MS, EMPTY_HASH } from '../src/save.mjs';
import { settleWindow } from '../src/watch.mjs';
import { getBlob, fingerprint } from '../src/store.mjs';
import { getReceipt, listReceipts } from '../src/receipts.mjs';

function adopted(files, config = {}) {
  const root = tmp('root-'), folder = tree(join(tmp('work-'), 'App'), files);
  assert.equal(xyz(root, ['adopt', folder]).code, 0);
  const home = join(root, 'App');
  if (Object.keys(config).length) {
    const cfg = JSON.parse(readFileSync(join(home, 'xyz.json'), 'utf8'));
    writeFileSync(join(home, 'xyz.json'), JSON.stringify({ ...cfg, ...config }, null, 2));
  }
  // adopt keeps the folder where it was: the adopted folder IS Y, and adopt already writes a baseline snapshot.
  return { root, folder, home, y: folder, z: join(home, 'Z') };
}
const proj = (files = { 'a.txt': 'one\n' }) => {
  const home = tmp('p-'), y = join(home, 'Y'), z = join(home, 'Z');
  mkdirSync(y); mkdirSync(z); mkdirSync(join(home, 'X')); tree(y, files);
  return { name: 'Fixture', home, y, z, x: join(home, 'X'), config: { skip: ['.git'] } };
};
const snapOf = (z, r) => JSON.parse(readFileSync(join(z, 'snapshots', `${r.snapshot}.json`), 'utf8'));
const old = () => { const d = new Date(Date.now() - 120_000); return d; };

// ---- the settle window itself
test('the settle window defaults to a small positive value, and a deliberate 0 is honoured', () => {
  assert.deepEqual(settleWindow(null, {}), { ms: EMPTY_SETTLE_MS, defaulted: true }, 'unset means a positive default, not 0');
  assert.ok(EMPTY_SETTLE_MS > 0);
  assert.deepEqual(settleWindow(null, { watch: { settleSeconds: 0 } }), { ms: 0, defaulted: false }, 'an operator\'s deliberate 0 is never overridden');
  assert.deepEqual(settleWindow(null, { watch: { settleSeconds: 60 } }), { ms: 60_000, defaulted: false });
  assert.deepEqual(settleWindow(0, { watch: { settleSeconds: 60 } }), { ms: 0, defaulted: false }, 'an explicit argument wins');
  assert.deepEqual(settleWindow(250, {}), { ms: 250, defaulted: false });
});

// ---- (b) content verified through getBlob, on decompressed bytes
test('every added and changed file is read back through getBlob, and contentBytes counts decompressed bytes', () => {
  const p = proj({ 'a.txt': 'one\n', 'b.txt': 'bee\n' });
  const r = save(p, { why: 'first', who: 'understory' });
  assert.equal(r.content_verified, true);
  assert.deepEqual(r.contentBytes, { 'a.txt': 4, 'b.txt': 4 });
  assert.equal(r.empty, undefined, 'no empty file, so no empty flag');
  const snap = snapOf(p.z, r);
  for (const rel of r.added) {
    const buf = getBlob(p.z, snap.files[rel].hash);
    assert.equal(buf.length, r.contentBytes[rel], 'the receipt counts gunzipped bytes');
    assert.equal(fingerprint(buf), snap.files[rel].hash);
  }
  // A highly compressible file proves the count is decompressed, not the gzip size on disk.
  const big = 'x'.repeat(50_000);
  writeFileSync(join(p.y, 'big.txt'), big);
  const r2 = save(p, { why: 'big', who: 'understory' });
  assert.equal(r2.content_verified, true);
  assert.equal(r2.contentBytes['big.txt'], 50_000);
  const blobFile = join(p.z, 'store', snapOf(p.z, r2).files['big.txt'].hash.slice(0, 2), snapOf(p.z, r2).files['big.txt'].hash.slice(2));
  assert.ok(readFileSync(blobFile).length < 50_000, 'the stored blob really is compressed');
});

test('a blob that cannot be read back is reported unverified, never quietly counted as kept', () => {
  const p = proj({ 'a.txt': 'one\n', 'b.txt': 'bee\n' });
  const r = save(p, { why: 'first', who: 'understory' });
  const files = snapOf(p.z, r).files, h = files['a.txt'].hash;
  const blob = join(p.z, 'store', h.slice(0, 2), h.slice(2));
  writeFileSync(blob, 'not gzip at all');
  assert.throws(() => getBlob(p.z, h), /store damaged/);
  const v = verifyContent(p.z, files, ['a.txt', 'b.txt']);
  assert.equal(v.verified, false, 'a damaged blob is not a verified keep');
  assert.deepEqual(v.unverified.map(u => u.file), ['a.txt']);
  assert.match(v.unverified[0].error, /store damaged/);
  assert.deepEqual(v.contentBytes, { 'b.txt': 4 }, 'only the bytes actually read back are counted');
  // A path the snapshot does not hold is unverified too, not silently skipped.
  const missing = verifyContent(p.z, files, ['nowhere.txt']);
  assert.equal(missing.verified, false);
  assert.match(missing.unverified[0].error, /not in the snapshot/);
  // scan re-stores damaged content on the next visit (putBlob repairs), so a later save verifies again.
  writeFileSync(join(p.y, 'a.txt'), 'two\n');
  const r2 = save(p, { why: 'second', who: 'understory' });
  assert.equal(r2.content_verified, true);
  assert.deepEqual(r2.contentBytes, { 'a.txt': 4 });
  assert.equal(listReceipts(p.z).length, 2);
});

test('verifyContent reports an empty file apart from a verified one, and symlinks have no blob', () => {
  const p = proj({ 'full.txt': 'body\n', 'zero.txt': '' });
  const r = save(p, { why: 'both', who: 'understory' });
  assert.equal(r.content_verified, true);
  assert.equal(r.empty, true, 'a genuinely empty file is flagged, not hidden');
  assert.deepEqual(r.emptyFiles, ['zero.txt']);
  assert.deepEqual(r.contentBytes, { 'full.txt': 5, 'zero.txt': 0 });
  const v = verifyContent(p.z, snapOf(p.z, r).files, ['full.txt', 'zero.txt']);
  assert.equal(v.verified, true);
  assert.deepEqual(v.empty, ['zero.txt']);
  assert.equal(EMPTY_HASH, fingerprint(Buffer.alloc(0)));
});

// ---- (a) a new 0-byte file under watch is never silently sealed
test('xyz watch holds a brand-new 0-byte file back and says so, then keeps it once it has bytes', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' });
  assert.equal(xyz(root, ['save', 'baseline'], { cwd: y }).code, 0);
  writeFileSync(join(y, 'fresh.txt'), ''); // created now, still empty: bytes may be on their way
  const w = xyz(root, ['watch'], { cwd: y });
  assert.equal(w.code, 0, w.out);
  assert.match(w.out, /⚠ 0-byte file[\s\S]*fresh\.txt/, `a fresh empty file must be spoken about: ${w.out}`);
  assert.match(w.out, /held back|not sealed as empty/);
  const rs = JSON.parse(xyz(root, ['receipts', '--json'], { cwd: y }).out);
  assert.ok(!rs.some(r => (r.added ?? []).includes('fresh.txt')), 'it was not sealed into a clean auto-save');
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /\+ fresh\.txt/, 'still unsaved, so still visible');
  // the same file, once settled, is kept and flagged rather than silently blessed
  const d = old(); utimesSync(join(y, 'fresh.txt'), d, d);
  const w2 = xyz(root, ['watch'], { cwd: y });
  assert.equal(w2.code, 0, w2.out);
  assert.match(w2.out, /⚠ 0-byte files kept: fresh\.txt/);
  const kept = JSON.parse(xyz(root, ['receipts', '--json'], { cwd: y }).out).find(r => (r.added ?? []).includes('fresh.txt'));
  assert.ok(kept, 'once settled it is kept');
  assert.equal(kept.content_verified, true);
  assert.equal(kept.empty, true);
  assert.deepEqual(kept.emptyFiles, ['fresh.txt']);
  assert.equal(kept.contentBytes['fresh.txt'], 0);
});

test('the deferral is only for new empty files: ordinary fresh edits still save at once', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' });
  assert.equal(xyz(root, ['save', 'baseline'], { cwd: y }).code, 0);
  writeFileSync(join(y, 'b.txt'), 'real bytes\n');
  writeFileSync(join(y, 'a.txt'), 'edited\n');
  const w = JSON.parse(xyz(root, ['watch', '--json'], { cwd: y }).out);
  const me = w.find(x => x.project === 'App');
  assert.ok(me.receipt, 'a fresh non-empty edit is not held back by the default window');
  assert.deepEqual([...me.receipt.added, ...me.receipt.changed].sort(), ['a.txt', 'b.txt']);
  assert.equal(me.settleMs, EMPTY_SETTLE_MS);
  assert.equal(me.settleDefaulted, true);
});

test('a deliberate settleSeconds: 0 keeps the old behaviour: a new empty file is kept, but flagged out loud', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' }, { watch: { settleSeconds: 0 } });
  assert.equal(xyz(root, ['save', 'baseline'], { cwd: y }).code, 0);
  writeFileSync(join(y, 'zero.txt'), '');
  const w = xyz(root, ['watch'], { cwd: y });
  assert.equal(w.code, 0, w.out);
  assert.match(w.out, /⚠ 0-byte files kept: zero\.txt/, 'even with waiting off, an empty keep is never silent');
  const r = JSON.parse(xyz(root, ['receipts', '--json'], { cwd: y }).out)[0];
  assert.deepEqual(r.added, ['zero.txt']);
  assert.equal(r.empty, true);
});

test('an explicit settle keeps its wider meaning: every hot edit waits, not just empty ones', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' });
  assert.equal(xyz(root, ['save', 'baseline'], { cwd: y }).code, 0);
  writeFileSync(join(y, 'hot.txt'), 'still being typed\n');
  const w = JSON.parse(xyz(root, ['watch', '--settle=60s', '--json'], { cwd: y }).out).find(x => x.project === 'App');
  assert.equal(w.settleDefaulted, false);
  assert.equal(w.receipt, null, 'an explicit window still defers ordinary hot edits');
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /\+ hot\.txt/);
});

// ---- (b) again, through the real CLI
test('xyz save --json reports content_verified and warns about kept 0-byte files', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' });
  writeFileSync(join(y, 'a.txt'), 'edited\n');
  const first = JSON.parse(xyz(root, ['save', 'first', '--json'], { cwd: y }).out);
  assert.equal(first.content_verified, true);
  assert.deepEqual(first.contentBytes, { 'a.txt': 7 });
  const d = old();
  writeFileSync(join(y, 'zero.txt'), ''); utimesSync(join(y, 'zero.txt'), d, d);
  const s = xyz(root, ['save', 'an empty file on purpose'], { cwd: y });
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /⚠ 0-byte files kept: zero\.txt/);
  const shown = xyz(root, ['show', first.id], { cwd: y }).out;
  assert.match(shown, /content: verified \(blobs read back\)/);
});

// ---- (c) xyz changed stays content-hash based and names the snapshot it compared with
test('xyz changed after a save says Nothing unsaved and names the compared snapshot in --json', () => {
  const { root, y, z } = adopted({ 'a.txt': 'one\n' });
  writeFileSync(join(y, 'a.txt'), 'two\n');
  const r = JSON.parse(xyz(root, ['save', 'kept', '--json'], { cwd: y, env: { XYZ_WHO: 'understory' } }).out);
  const plain = xyz(root, ['changed'], { cwd: y });
  assert.equal(plain.code, 0, plain.out);
  assert.match(plain.out, /Nothing unsaved in Y\./);
  assert.match(plain.out, new RegExp(r.snapshot), 'the compared snapshot is named in the plain output too');
  const j = JSON.parse(xyz(root, ['changed', '--json'], { cwd: y }).out);
  assert.equal(j.compared_snapshot, r.snapshot);
  assert.deepEqual(j.files, []);
  assert.equal(readFileSync(join(z, 'head'), 'utf8').trim(), r.snapshot);
});

test('xyz changed --json stays an array of rows when there are unsaved files, each naming the snapshot', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' });
  writeFileSync(join(y, 'a.txt'), 'two\n');
  const r = JSON.parse(xyz(root, ['save', 'kept', '--json'], { cwd: y }).out);
  writeFileSync(join(y, 'a.txt'), 'three\n');
  const rows = JSON.parse(xyz(root, ['changed', '--json'], { cwd: y }).out);
  assert.ok(Array.isArray(rows), 'readers that .map() the rows keep working');
  assert.deepEqual(rows.map(x => x.file), ['a.txt']);
  assert.equal(rows[0].kind, '~');
  assert.equal(rows[0].compared_snapshot, r.snapshot);
});

test('xyz changed is content-based: touching a file without changing its bytes leaves nothing unsaved', () => {
  const { root, y } = adopted({ 'a.txt': 'one\n' });
  const later = new Date(Date.now() + 5_000);
  utimesSync(join(y, 'a.txt'), later, later); // mtime moves, content does not
  const out = xyz(root, ['changed'], { cwd: y });
  assert.match(out.out, /Nothing unsaved in Y\./, 'existence or mtime alone is never a change');
  writeFileSync(join(y, 'a.txt'), 'one\n'); // same bytes again
  assert.match(xyz(root, ['changed'], { cwd: y }).out, /Nothing unsaved in Y\./);
});

// ---- (d) read-only replay of real receipts: every kept blob reads back, none empty
const PLAYFEEL_Z = join(homedir(), 'XYZ', 'PlayFeel', 'Z');
test('replay of PlayFeel/Z r-0039 and r-0040: every added/changed blob verifies and none is empty', { skip: existsSync(PLAYFEEL_Z) ? false : 'PlayFeel/Z not present here' }, () => {
  for (const id of ['r-0039', 'r-0040']) {
    const r = getReceipt(PLAYFEEL_Z, id);
    const snap = snapOf(PLAYFEEL_Z, r);
    const rels = [...r.added, ...r.changed];
    assert.ok(rels.length, `${id} kept something`);
    const v = verifyContent(PLAYFEEL_Z, snap.files, rels);
    assert.equal(v.verified, true, `${id}: every kept blob reads back`);
    assert.deepEqual(v.empty, [], `${id}: no empty blobs`);
    for (const rel of rels) {
      assert.ok(v.contentBytes[rel] > 0, `${id}: ${rel} has real bytes`);
      assert.equal(fingerprint(getBlob(PLAYFEEL_Z, snap.files[rel].hash)), snap.files[rel].hash);
    }
  }
});

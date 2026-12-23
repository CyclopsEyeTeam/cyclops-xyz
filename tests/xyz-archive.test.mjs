import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, tree, xyz } from './helpers.mjs';
import { FLAGS, HEADER_SIZE, readArchive, verifyArchive } from '../src/xyz-archive.mjs';
import { LOADER_URL, LOADER_IMPORT } from '../src/xyz-loader.mjs';

function adopted(files, config = {}) {
  const root = tmp('arc-root-'), folder = tree(join(tmp('arc-work-'), 'BundleApp'), files);
  assert.equal(xyz(root, ['adopt', folder]).code, 0);
  const home = join(root, 'BundleApp');
  if (Object.keys(config).length) {
    const cfgPath = join(home, 'xyz.json');
    writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(cfgPath, 'utf8')), ...config }, null, 2));
  }
  return { root, folder, home };
}

test('xyz pack creates a 64-byte-aligned XYZ1 binary container, seals on --verify, and rejects tampered files', () => {
  const { root, folder } = adopted({
    'src/math.mjs': 'export const add = (a, b) => a + b;\n',
    'data/greeting.txt': 'hello from xyz1\n',
    'tests/math.test.mjs': "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../src/math.mjs'; test('add', () => assert.equal(add(2, 3), 5));\n",
  }, { check: 'node --test tests/math.test.mjs' });

  const outUnsealed = join(tmp('arc-out-'), 'unsealed.xyz');
  const p1 = xyz(root, ['pack', '--out', outUnsealed, '--json'], { cwd: folder });
  assert.equal(p1.code, 0, p1.out);
  const parsed1 = readArchive(outUnsealed);
  assert.equal(parsed1.header.xOffset, HEADER_SIZE);
  assert.equal(parsed1.header.yOffset % 64, 0, 'Y offset is 64-byte aligned');
  assert.equal(parsed1.header.zOffset % 64, 0, 'Z offset is 64-byte aligned');
  assert.equal(parsed1.header.indexOffset % 64, 0, 'index offset is 64-byte aligned');
  assert.equal(parsed1.header.sealOffset % 64, 0, 'seal offset is 64-byte aligned');
  assert.equal(parsed1.header.flags & FLAGS.UNSEALED, FLAGS.UNSEALED);
  assert.equal(parsed1.verify().ok, true);

  // Pack with --verify runs check and seals the archive
  const outSealed = join(tmp('arc-out-'), 'sealed.xyz');
  const p2 = xyz(root, ['pack', '--verify', '--out', outSealed, '--json'], { cwd: folder });
  assert.equal(p2.code, 0, p2.out);
  const parsed2 = readArchive(outSealed);
  assert.equal(parsed2.header.flags & FLAGS.UNSEALED, 0);
  assert.equal(parsed2.header.flags & FLAGS.TESTED, FLAGS.TESTED);
  assert.equal(verifyArchive(outSealed).ok, true);

  // Tampering a single byte in Y payload breaks both seal and content hash
  const tampered = join(tmp('arc-out-'), 'tampered.xyz');
  const raw = Buffer.from(readFileSync(outSealed));
  raw[parsed2.header.yOffset] ^= 0xff;
  writeFileSync(tampered, raw);
  const vBad = verifyArchive(tampered);
  assert.equal(vBad.ok, false);
  assert.ok(vBad.errors.some(e => /seal checksum mismatch/i.test(e)));
  assert.ok(vBad.errors.some(e => /content hash mismatch/i.test(e)));

  // xyz unpack refuses tampered archive
  const badUnpack = xyz(root, ['unpack', tampered, '--to', join(tmp('arc-unp-'), 'bad')]);
  assert.equal(badUnpack.code, 1);
  assert.match(badUnpack.out, /tampered|damaged/i);

  // xyz unpack restores valid archive with X, Y, Z and receipts intact
  const restored = join(tmp('arc-unp-'), 'restored');
  const goodUnpack = xyz(root, ['unpack', outSealed, '--to', restored, '--json']);
  assert.equal(goodUnpack.code, 0, goodUnpack.out);
  assert.equal(readFileSync(join(restored, 'Y/src/math.mjs'), 'utf8'), 'export const add = (a, b) => a + b;\n');
  assert.equal(existsSync(join(restored, 'Z/NOTES.md')), true);
  assert.ok(readdirSync(join(restored, 'Z/receipts')).length >= 1, 'receipts restored');
});

test('xyz-loader loads ES modules and data files directly from the in-memory .xyz buffer without loose files on disk', () => {
  const { root, folder } = adopted({
    'src/lib.mjs': 'export const value = 42;\n',
    'src/entry.mjs': "import { readFileSync } from 'node:fs'; import { value } from './lib.mjs'; const msg = readFileSync(new URL('../data/msg.txt', import.meta.url), 'utf8').trim(); console.log(JSON.stringify({ value, msg }));\n",
    'data/msg.txt': 'loaded-from-ram-buffer\n',
  });
  const archive = join(tmp('arc-load-'), 'app.xyz');
  assert.equal(xyz(root, ['pack', '--out', archive], { cwd: folder }).code, 0);

  // Point XYZ_ARCHIVE_ROOT at a path that does NOT exist on disk at all!
  const virtualRoot = join(tmp('arc-virt-'), 'nonexistent-tree');
  assert.equal(existsSync(virtualRoot), false);
  const run = spawnSync(process.execPath, [
    '--input-type=module',
    '-e', `await import(${JSON.stringify(new URL('file://' + join(virtualRoot, 'src/entry.mjs')).href)});`,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      XYZ_ARCHIVE: archive,
      XYZ_ARCHIVE_ROOT: virtualRoot,
      XYZ_LOADER: LOADER_URL,
      NODE_OPTIONS: LOADER_IMPORT,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), { value: 42, msg: 'loaded-from-ram-buffer' });
});

test('opt-in bundle:true runs xyz test, xyz try, and test-on-the-way xyz promote with a sealed .xyz artifact in X', () => {
  const { root, folder, home } = adopted({
    'src/calc.mjs': 'export const mul = (a, b) => a * b;\n',
    'tests/calc.test.mjs': "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { mul } from '../src/calc.mjs'; test('mul', () => assert.equal(mul(6, 7), 42));\n",
  }, {
    bundle: true,
    check: 'xyz test --bail',
    tests: { files: 'tests/*.test.mjs' },
  });

  // 1. xyz test with bundle:true
  const tRes = xyz(root, ['test', '--jobs', '2'], { cwd: folder, env: { XYZ_TEST_LOAD: '0' } });
  assert.equal(tRes.code, 0, tRes.out);
  assert.match(tRes.out, /passed/);

  // 2. xyz try with bundle:true
  const tryRes = xyz(root, ['try', 'node -e "import(\'./src/calc.mjs\').then(m => { if (m.mul(3,4)!==12) process.exit(1); })"'], { cwd: folder });
  assert.equal(tryRes.code, 0, tryRes.out);

  // 3. Test-on-the-way xyz promote with bundle:true produces ONLY the single sealed TESTED|PROMOTED .xyz in X/versions/
  // (--recheck: the green xyz test above would otherwise stand in for the check on exactly this content)
  const pRes = xyz(root, ['promote', '--recheck'], { cwd: folder, env: { XYZ_TEST_LOAD: '0' } });
  assert.equal(pRes.code, 0, pRes.out);
  const vdir = join(home, 'X/versions');
  const allEntries = readdirSync(vdir);
  assert.equal(allEntries.length, 1, 'X/versions contains ONLY the single .xyz file (no loose folder)');
  assert.ok(allEntries[0].endsWith('.xyz'));
  const sealedPath = join(vdir, allEntries[0]);
  const parsed = readArchive(sealedPath);
  assert.equal(parsed.header.flags & FLAGS.UNSEALED, 0);
  assert.equal(parsed.header.flags & FLAGS.TESTED, FLAGS.TESTED);
  assert.equal(parsed.header.flags & FLAGS.PROMOTED, FLAGS.PROMOTED);
  assert.equal(parsed.verify().ok, true);
});

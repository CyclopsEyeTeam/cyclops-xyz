import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, symlinkSync, chmodSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree } from './helpers.mjs';
import { putBlob, getBlob } from '../src/store.mjs';
import { loadSkip, scan, diff, nameable, keepRules, skipOf } from '../src/scan.mjs';
import { DEFAULT_SKIP } from '../src/project.mjs';

const countStore = z => readdirSync(join(z, 'store')).flatMap(d => readdirSync(join(z, 'store', d))).length;

test('a blob goes in and comes back, and the same content is stored once', () => {
  const z = tmp('z-');
  const h1 = putBlob(z, Buffer.from('hello')), h2 = putBlob(z, Buffer.from('hello'));
  assert.equal(h1, h2);
  assert.equal(getBlob(z, h1).toString(), 'hello');
  assert.equal(countStore(z), 1);
});

test('a damaged blob is refused', () => {
  const z = tmp('z-');
  const h = putBlob(z, Buffer.from('hello'));
  const p = join(z, 'store', h.slice(0, 2), h.slice(2));
  const { gzipSync } = require_zlib();
  writeFileSync(p, gzipSync(Buffer.from('not hello')));
  assert.throws(() => getBlob(z, h), /store damaged/);
});

test('scan skips junk, runtime state, git and .gitignore entries', () => {
  const y = tree(tmp('y-'), {
    'src/a.js': 'a', 'node_modules/x.js': 'x', 'a.sqlite-wal': 'w', '.git/HEAD': 'h',
    'out/build.js': 'b', '.gitignore': 'out/\n# comment\n', 'logs/run.log': 'l',
  });
  const z = tmp('z-');
  const { files } = scan(y, z, { skip: ['node_modules', '.git', '*.sqlite*', '*.log'] });
  assert.deepEqual(Object.keys(files).sort(), ['.gitignore', 'src/a.js']);
});

test('a symlink is kept as a link, not followed', () => {
  const y = tree(tmp('y-'), { 'real.txt': 'r' }); const z = tmp('z-');
  symlinkSync('real.txt', join(y, 'link.txt'));
  const { files } = scan(y, z, { skip: [] });
  assert.equal(files['link.txt'].link, 'real.txt');
  assert.equal(files['link.txt'].hash, undefined);
});

test('an unreadable file is reported and the scan carries on', () => {
  const y = tree(tmp('y-'), { 'ok.txt': 'ok', 'secret.txt': 's' }); const z = tmp('z-');
  chmodSync(join(y, 'secret.txt'), 0o000);
  const { files, unreadable } = scan(y, z, { skip: [] });
  chmodSync(join(y, 'secret.txt'), 0o600);
  assert.ok(files['ok.txt']);
  assert.deepEqual(unreadable, ['secret.txt']);
});

test('names with spaces, unicode and leading dots survive', () => {
  const y = tree(tmp('y-'), { 'my file ü.txt': 'u', '.hidden': 'h' }); const z = tmp('z-');
  const { files } = scan(y, z, { skip: [] });
  assert.equal(getBlob(z, files['my file ü.txt'].hash).toString(), 'u');
  assert.ok(files['.hidden']);
});

test('an unchanged file is not re-read when size and time match', () => {
  const y = tree(tmp('y-'), { 'a.txt': 'a' }); const z = tmp('z-');
  const first = scan(y, z, { skip: [] }).files;
  const fake = { ...first, 'a.txt': { ...first['a.txt'], hash: 'remembered' } };
  assert.equal(scan(y, z, { skip: [], prev: fake }).files['a.txt'].hash, 'remembered');
});

test('diff names what was added, removed and changed', () => {
  const a = { 'x': { hash: '1' }, 'y': { hash: '2' }, 'l': { link: 't' } };
  const b = { 'y': { hash: '3' }, 'z': { hash: '4' }, 'l': { link: 'u' } };
  assert.deepEqual(diff(a, b), { added: ['z'], removed: ['x'], changed: ['l', 'y'] });
});

test('loadSkip matches plain names at any depth and simple globs', () => {
  const y = tmp('y-');
  const s = loadSkip(y, ['node_modules', '*.pyc']);
  assert.equal(s('a/node_modules', true), true);
  assert.equal(s('a/b.pyc', false), true);
  assert.equal(s('a/b.py', false), false);
});

function require_zlib() { return process.getBuiltinModule('node:zlib'); }

test('a folder inside Y that is its own git checkout or XYZ project is left out', () => {
  const y = tree(tmp('y-'), { 'a.txt': 'a', '.claude/worktrees/agent-1/.git': 'gitdir: /x', '.claude/worktrees/agent-1/a.txt': 'copy', 'sub/.xyz': '/home', 'sub/b.txt': 'b', 'lib/c.txt': 'c' });
  const { files } = scan(y, tmp('z-'), { skip: [] });
  assert.deepEqual(Object.keys(files).sort(), ['a.txt', 'lib/c.txt']);
});

test('naming a path in writes rules that open only what they must', () => {
  assert.deepEqual(keepRules([], []), [], 'nothing named, nothing added to the list');
  assert.deepEqual(keepRules(['logs/today.log'], []), ['!logs/today.log']);
  assert.deepEqual(keepRules(['build/'], []), ['!build/', '!build/**']);
  assert.deepEqual(keepRules(['node_modules/dep/i.js'], DEFAULT_SKIP), [
    '!node_modules/', 'node_modules/*', '!node_modules/dep/', 'node_modules/dep/*', '!node_modules/dep/i.js',
  ], 'a hidden folder is opened for one file, and stays closed for everything else');
});

test('a named path is read past the skip list, as a file or as a whole folder, and keeps being read', () => {
  const y = tree(tmp('y-'), {
    'a.js': 'a', 'build/run.log': 'l', 'build/out/app.db': 'b', 'logs/today.log': 't',
    'node_modules/dep/i.js': 'i', 'node_modules/dep/other.js': 'o',
  });
  const skip = named => skipOf({ named }).skip;
  assert.deepEqual(Object.keys(scan(y, tmp('z-'), { skip: skip([]) }).files).sort(), ['a.js']);
  assert.deepEqual(Object.keys(scan(y, tmp('z-'), { skip: skip(['logs/today.log']) }).files).sort(), ['a.js', 'logs/today.log']);
  assert.deepEqual(Object.keys(scan(y, tmp('z-'), { skip: skip(['build/']) }).files).sort(), ['a.js', 'build/out/app.db', 'build/run.log']);
  assert.deepEqual(Object.keys(scan(y, tmp('z-'), { skip: skip(['node_modules/dep/i.js']) }).files).sort(), ['a.js', 'node_modules/dep/i.js'],
    'the rest of node_modules stays out');
});

test('XYZ state and paths outside Y cannot be named in, not even by hand', () => {
  const y = tree(tmp('y-'), { 'a.js': 'a', '.git/HEAD': 'h', '.xyz/bench/n.md': 'n', '.xyz-pending.jsonl': 'p' });
  for (const rel of ['.git/HEAD', '.xyz/bench/n.md', '.xyz-pending.jsonl', '../outside/a.js', '.', 'a/../../x']) assert.equal(nameable(rel), false, `${rel} is not nameable`);
  for (const rel of ['logs/today.log', 'build', './a.js', 'build/../logs/today.log']) assert.equal(nameable(rel), true, `${rel} is nameable`);
  const { skip } = skipOf({ named: ['.git/HEAD', '.xyz/bench/n.md', '.xyz-pending.jsonl', 'a.js'] });
  assert.deepEqual(Object.keys(scan(y, tmp('z-'), { skip }).files), ['a.js']);
});

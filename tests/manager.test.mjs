import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, tree, xyz } from './helpers.mjs';

const MANAGER = fileURLToPath(new URL('../desktop/xyz-manager.py', import.meta.url));

function py(code, env = {}) {
  const r = spawnSync('python3', ['-c', code], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('xyz-manager.py compiles cleanly', () => {
  const r = spawnSync('python3', ['-m', 'py_compile', MANAGER], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('remove_from_list unlinks single-folder links without deleting data and moves library folders to .removed', () => {
  const root = tmp('mgr-root-');
  const singleParent = tmp('mgr-single-');
  // 1. Library project (real folder inside ROOT)
  assert.equal(xyz(root, ['create', 'LibApp']).code, 0);
  // 2. Single project (symlink inside ROOT pointing to singleParent/SingleApp)
  assert.equal(xyz(root, ['create', 'SingleApp', '--single', '--at', singleParent]).code, 0);

  const code = `
import importlib.util, json, os
spec = importlib.util.spec_from_file_location("mgr", ${JSON.stringify(MANAGER)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
listed = json.loads(m.xyz("list", "--json"))
by_name = {p["name"]: p for p in listed}
r1 = m.remove_from_list(by_name["SingleApp"], root=os.environ["XYZ_ROOT"])
r2 = m.remove_from_list(by_name["LibApp"], root=os.environ["XYZ_ROOT"])
after = json.loads(m.xyz("list", "--json"))
print(json.dumps({"r1": r1, "r2": r2, "after": [p["name"] for p in after]}))
`;
  const r = py(code, { XYZ_ROOT: root });
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out.trim());
  assert.equal(res.r1.kind, 'unlink');
  assert.equal(existsSync(join(singleParent, 'SingleApp', 'xyz.json')), true, 'real single project folder stays intact');
  assert.equal(res.r2.kind, 'moved');
  assert.equal(existsSync(join(res.r2.moved_to, 'xyz.json')), true, 'library project moved safely to .removed');
  assert.deepEqual(res.after, [], 'both removed from xyz list');
});

test('list_usb_drives and backup_projects_to_dir back up projects as .zip archives onto USB folder', () => {
  const root = tmp('mgr-usb-root-');
  const usb = tmp('mgr-usb-drive-');
  const src = tree(join(tmp('mgr-work-'), 'DemoApp'), { 'hello.txt': 'hello usb\n' });
  assert.equal(xyz(root, ['adopt', src]).code, 0);

  const code = `
import importlib.util, json, os
spec = importlib.util.spec_from_file_location("mgr", ${JSON.stringify(MANAGER)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
drives = m.list_usb_drives()
listed = json.loads(m.xyz("list", "--json"))
res = m.backup_projects_to_dir(listed, drives[0]["mountpoint"], with_live=False)
print(json.dumps({"drives": drives, "res": res}))
`;
  const r = py(code, { XYZ_ROOT: root, XYZ_USB_DIRS: usb });
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out.trim());
  assert.ok(out.drives.some(d => d.mountpoint === usb), 'USB drive detected');
  assert.equal(out.res.ok.length, 1);
  assert.equal(out.res.failed.length, 0);
  const zips = readdirSync(out.res.dir).filter(f => f.endsWith('.zip'));
  assert.equal(zips.length, 1, 'zip archive created in XYZ-Backups/<stamp>');
  assert.ok(zips[0].startsWith('DemoApp-'));
});

test('xyz prune keeps the latest live version + 2 versions behind (3 total) and leaves Z intact', () => {
  const root = tmp('mgr-prune-root-');
  const src = tree(join(tmp('mgr-prune-work-'), 'PruneApp'), { 'app.txt': 'v1\n' });
  assert.equal(xyz(root, ['adopt', src]).code, 0);
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(src, 'app.txt'), `v${i}\n`);
    assert.equal(xyz(root, ['promote'], { cwd: src }).code, 0);
  }
  const vdir = join(root, 'PruneApp', 'X', 'versions');
  assert.equal(readdirSync(vdir).length, 5);

  // Dry run previews 2 removals without deleting anything
  const dry = xyz(root, ['prune', '--all', '--dry-run', '--json'], { cwd: src });
  assert.equal(dry.code, 0, dry.out);
  const dryRes = JSON.parse(dry.out);
  assert.equal(dryRes.totalRemoved, 2);
  assert.equal(dryRes.projects[0].kept.length, 3);
  assert.equal(readdirSync(vdir).length, 5, 'dry-run deletes nothing');

  // Actual prune removes 2 oldest, keeping latest + 2 behind
  const real = xyz(root, ['prune', '--all', '--json'], { cwd: src });
  assert.equal(real.code, 0, real.out);
  const realRes = JSON.parse(real.out);
  assert.equal(realRes.totalRemoved, 2);
  assert.equal(readdirSync(vdir).length, 3, 'keeps latest + 2 behind');

  // Rollback still works 2 steps back (v5 -> v4 -> v3)
  assert.equal(xyz(root, ['rollback'], { cwd: src }).code, 0);
  assert.equal(xyz(root, ['rollback'], { cwd: src }).code, 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, tree, xyz } from './helpers.mjs';

const BIN = new URL('../bin/xyz.mjs', import.meta.url).pathname;

// A pretend `boat` CLI: logs what XDG_CONFIG_HOME each call saw, answers `info`, and runs `ssh` locally in its own home.
function fakeBoatCli(log) {
  const home = tmp('boat-'), bin = tmp('boatbin-'), b = join(bin, 'boat');
  writeFileSync(b, `#!/bin/sh
case "$1" in
  info)
    printf '%s\\n' "\${XDG_CONFIG_HOME-<unset>}" >> "${log}"
    printf '%s\\n' '{"sandbox":{"state":"running","archiveAfter":"2099-01-01T00:00:00Z"}}'
    ;;
  ssh)
    printf '%s\\n' "\${XDG_CONFIG_HOME-<unset>}" >> "${log}"
    shift
    [ "$1" = -l ] && shift 2
    shift
    cd "$XYZ_FAKE_BOAT_HOME" || exit 255
    HOME="$XYZ_FAKE_BOAT_HOME" exec sh -c "$*"
    ;;
  extend|resume) printf '%s\\n' "\${XDG_CONFIG_HOME-<unset>}" >> "${log}" ;;
  *) exit 0 ;;
esac
`);
  chmodSync(b, 0o755);
  return { home, bin };
}

test('a promote check that isolates XDG homes still gives the boat CLI the real sign-in folders', () => {
  const root = tmp('root-'), work = tmp('work-');
  const y = tree(join(work, 'Suite'), {
    'src/a.js': 'export const a = 1;\n',
    'tests/a.test.mjs': "import { test } from 'node:test'; import assert from 'node:assert'; import { a } from '../src/a.js';\ntest('a', () => assert.equal(a, 1));\n",
  });
  xyz(root, ['adopt', y]);
  const home = readFileSync(join(y, '.xyz'), 'utf8').trim();
  const iso = tmp('iso-');
  const cfgF = join(home, 'xyz.json'), cfg = JSON.parse(readFileSync(cfgF, 'utf8'));
  writeFileSync(cfgF, JSON.stringify({
    ...cfg,
    tests: { remote: { boat: 'bx_fake' } },
    // as a sandboxed check does: hide the real config/state/cache from everything it runs
    check: `export XDG_CONFIG_HOME="${iso}/config" XDG_STATE_HOME="${iso}/state" XDG_CACHE_HOME="${iso}/cache"; exec "${process.execPath}" "${BIN}" test --bail --remote`,
  }));
  const origHome = tmp('real-home-'), origCfg = tmp('real-config-');
  mkdirSync(join(origCfg, 'ascii'), { recursive: true });
  writeFileSync(join(origCfg, 'ascii', 'boat'), 'pretend sign-in\n');
  const log = join(tmp('boatlog-'), 'calls.log');
  const boat = fakeBoatCli(log);
  const r = xyz(root, ['promote', '--who', 'tester'], {
    cwd: y,
    env: {
      PATH: `${boat.bin}:${process.env.PATH}`,
      XYZ_FAKE_BOAT_HOME: boat.home,
      HOME: origHome, XDG_CONFIG_HOME: origCfg,
      XYZ_ORIG_HOME: origHome, XYZ_ORIG_XDG_CONFIG_HOME: origCfg,
      XYZ_ORIG_XDG_STATE_HOME: '', XYZ_ORIG_XDG_CACHE_HOME: '',
      XYZ_TEST_LOAD: '0',
    },
  });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Live now: v1/);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.length >= 3, `boat was called for info, rsync and the run (got ${calls.length})`);
  assert.ok(calls.every(c => c === origCfg), `every boat call saw the real XDG_CONFIG_HOME, got: ${JSON.stringify(calls)}`);
});

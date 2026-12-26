// `xyz diff`: unified line-by-line diff for unsaved Y, a lane, a receipt, or vs live X.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { scan, diff } from './scan.mjs';
import { latestSnapshot, loadSnapshot } from './save.mjs';
import { getReceipt } from './receipts.mjs';
import { getBlob } from './store.mjs';
import { getLane, laneHere } from './lane.mjs';

const isText = buf => !buf.subarray(0, 8000).includes(0);
const currentLive = p => { try { return basename(readlinkSync(join(p.x, 'current'))).replace(/\.xyz$/, ''); } catch { return null; } };
const skipFor = p => [...(p.config.skip ?? []), '.xyz-lane', ...(p.config.deps ?? []), 'node_modules', '.venv', 'venv'];

function fileDiff(z, rel, a, b, labelA, labelB) {
  if (a?.link !== undefined || b?.link !== undefined) {
    return `--- a/${rel} (${labelA})\n+++ b/${rel} (${labelB})\n@@ symlink @@\n-${a?.link ?? '(none)'}\n+${b?.link ?? '(none)'}\n`;
  }
  const bufA = a?.hash ? getBlob(z, a.hash) : Buffer.alloc(0);
  const bufB = b?.hash ? getBlob(z, b.hash) : Buffer.alloc(0);
  if ((a && !isText(bufA)) || (b && !isText(bufB))) {
    const kind = !a ? 'added' : !b ? 'removed' : 'changed';
    return `Binary file ${rel} ${kind} (${bufA.length} -> ${bufB.length} bytes)\n`;
  }
  const ram = process.env.XYZ_RAM || (existsSync('/dev/shm') ? '/dev/shm' : tmpdir());
  mkdirSync(ram, { recursive: true });
  const dir = mkdtempSync(join(ram, 'xyz-diff-'));
  try {
    const fa = join(dir, 'a'), fb = join(dir, 'b');
    writeFileSync(fa, bufA); writeFileSync(fb, bufB);
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '-U3', '--', fa, fb], { encoding: 'utf8', maxBuffer: 64 << 20 });
    const out = String(r.stdout || '');
    if (!out) return '';
    return out
      .replace(/^diff --git .*$/m, `diff --xyz a/${rel} b/${rel}`)
      .replace(/^--- .*$/m, a ? `--- a/${rel}` : '--- /dev/null')
      .replace(/^\+\+\+ .*$/m, b ? `+++ b/${rel}` : '+++ /dev/null');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// A plain-text header that names both endpoints in the exact direction used by --json from/to.
// Without it, "--- /dev/null" and "index e69de29.." on an added file look like a missing stored blob
// instead of the empty *before* side of the receipt being introduced.
function directionHeader(fromLabel, toLabel) {
  let title;
  if (toLabel === 'Y') title = `disk vs ${fromLabel}`;
  else if (/^before (r-\d+)$/i.test(fromLabel) && fromLabel.slice(7) === toLabel) title = `${toLabel} introduced`;
  else if (fromLabel === 'empty' && /^r-\d+$/i.test(toLabel)) title = `${toLabel} introduced`;
  else if (fromLabel.endsWith(' base') && fromLabel.slice(0, -5) === toLabel) title = `${toLabel} vs ${fromLabel}`;
  else title = `${toLabel} vs ${fromLabel}`;
  return `# ${title} (${fromLabel} -> ${toLabel}):\n# '-' = ${fromLabel}, '+' = ${toLabel}`;
}

export function diffCli({ p, rest, flags, out, fail, inLane = null }) {
  let arg = rest[0] ?? null, filterArg = rest[1] ?? null;
  let fromLabel = '', toLabel = '', beforeFiles = {}, afterFiles = {};
  const liveId = currentLive(p);
  const readLaneFiles = (l, name) => JSON.parse(readFileSync(join(p.z, 'lanes', l.id, `${name}.json`), 'utf8'));

  if (arg && /^r-\d+$/i.test(arg)) {
    const r = getReceipt(p.z, arg);
    if (!r.snapshot) fail(`${r.id} has no saved snapshot to diff`);
    beforeFiles = r.before ? loadSnapshot(p.z, r.before).files : {};
    afterFiles = loadSnapshot(p.z, r.snapshot).files;
    fromLabel = r.before ? `before ${r.id}` : 'empty'; toLabel = r.id;
  } else if (arg && /^L\d+$/i.test(arg)) {
    const l = getLane(p, arg.toUpperCase());
    beforeFiles = flags.live ? (liveId ? loadSnapshot(p.z, liveId).files : {}) : readLaneFiles(l, 'base');
    afterFiles = existsSync(join(l.path, '.xyz-lane'))
      ? scan(l.path, p.z, { skip: skipFor(p), prev: readLaneFiles(l, 'base') }).files
      : (() => { try { return readLaneFiles(l, 'checkpoint'); } catch { return readLaneFiles(l, 'base'); } })();
    fromLabel = flags.live ? 'live X' : `${l.id} base`; toLabel = l.id;
  } else {
    // No receipt/lane target: first positional arg (if any) is a file filter
    filterArg = arg;
    const lane = inLane?.lane ?? laneHere()?.lane ?? null;
    if (lane) {
      beforeFiles = flags.live ? (liveId ? loadSnapshot(p.z, liveId).files : {}) : readLaneFiles(lane, 'base');
      afterFiles = scan(lane.path, p.z, { skip: skipFor(p), prev: readLaneFiles(lane, 'base') }).files;
      fromLabel = flags.live ? 'live X' : `${lane.id} base`; toLabel = lane.id;
    } else {
      const head = latestSnapshot(p.z);
      beforeFiles = flags.live ? (liveId ? loadSnapshot(p.z, liveId).files : fail('nothing is live in X yet')) : (head?.files ?? {});
      afterFiles = scan(p.y, p.z, { skip: skipFor(p), prev: head?.files ?? {} }).files;
      fromLabel = flags.live ? 'live X' : 'last save'; toLabel = 'Y';
    }
  }

  const d = diff(beforeFiles, afterFiles);
  let rels = [
    ...d.added.map(rel => ({ rel, kind: 'added' })),
    ...d.changed.map(rel => ({ rel, kind: 'changed' })),
    ...d.removed.map(rel => ({ rel, kind: 'removed' })),
  ].sort((a, b) => a.rel.localeCompare(b.rel));

  if (filterArg) {
    const baseDir = inLane?.lane?.path ?? p.y;
    const norm = filterArg.startsWith('/') ? relative(baseDir, resolve(filterArg)) : filterArg.replace(/^\.\//, '');
    rels = rels.filter(x => x.rel === norm || x.rel.startsWith(norm.replace(/\/?$/, '/')));
  }

  const files = rels.map(({ rel, kind }) => ({
    rel, kind,
    diff: fileDiff(p.z, rel, beforeFiles[rel] ?? null, afterFiles[rel] ?? null, fromLabel, toLabel),
  }));
  const body = files.length
    ? files.map(f => f.diff.trimEnd()).filter(Boolean).join('\n\n')
    : `No differences between ${fromLabel} and ${toLabel}${filterArg ? ` (matching ${filterArg})` : ''}.`;
  const text = `${directionHeader(fromLabel, toLabel)}\n${body}`;
  return out({ from: fromLabel, to: toLabel, files }, text);
}

// Lanes: one agent, one copy of Y. `xyz lane "why"` makes L1, L2, … under the project home; the agent works
// there; `xyz land` merges its changes into Y in the order lanes land (each later lane is merged on top of
// what landed before it) and keeps one receipt signed by that agent with only its files. Clashing lines are
// never forced: they go back into the lane, marked, for the agent to fix and land again.
import { suiteLines } from './suite.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, lstatSync, symlinkSync, unlinkSync, rmSync, rmdirSync, writeFileSync, mkdtempSync, readlinkSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { writeAtomic } from './atomic.mjs';
import { scan, diff } from './scan.mjs';
import { putBlob, getBlob } from './store.mjs';
import { withLock } from './lock.mjs';
import * as SAVE from './save.mjs';
const { latestSnapshot, writeSnapshot } = { latestSnapshot: (...a) => SAVE.latestSnapshot(...a), writeSnapshot: (...a) => SAVE.writeSnapshot(...a) };
import { nextId, writeReceipt, getReceipt, listReceipts } from './receipts.mjs';
import { openProject, markOf } from './project.mjs';

const LINKED = ['node_modules', '.venv', 'venv'];
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'lane';
const lanesZ = p => join(p.z, 'lanes');
const metaFile = (p, id) => join(lanesZ(p), id, 'lane.json');
const readJson = f => JSON.parse(readFileSync(f, 'utf8'));
const eq = (a, b) => !a || !b ? !a && !b : (a.link !== undefined || b.link !== undefined) ? a.link === b.link : a.hash === b.hash && (a.mode ?? 0) === (b.mode ?? 0);
const skipFor = p => [...(p.config.skip ?? []), '.xyz-lane', ...(p.config.deps ?? []), ...LINKED];

/** Which lane (if any) a folder is inside: { p, lane } or null. */
export function laneHere(cwd = process.cwd()) {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const f = join(d, '.xyz-lane');
    if (existsSync(f)) { try { const { home, id } = readJson(f); const p = openProject(home); return { p, lane: getLane(p, id) }; } catch { return null; } }
    if (markOf(d) || d === dirname(d)) return null;
  }
}

export function getLane(p, id) {
  id = /^\d+$/.test(id) ? `L${id}` : String(id).toUpperCase();
  if (!existsSync(metaFile(p, id))) throw new Error(`no lane ${id} here; see them with: xyz lanes`);
  return readJson(metaFile(p, id));
}

export function listLanes(p, { all = false } = {}) {
  if (!existsSync(lanesZ(p))) return [];
  return readdirSync(lanesZ(p)).filter(n => /^L\d+$/.test(n) && existsSync(metaFile(p, n))).map(n => readJson(metaFile(p, n)))
    .filter(l => all || l.status === 'open').sort((a, b) => a.n - b.n);
}

const putMeta = (p, l) => writeAtomic(metaFile(p, l.id), JSON.stringify(l, null, 2) + '\n');
const filesOf = (p, l, name) => readJson(join(lanesZ(p), l.id, `${name}.json`));
const putFiles = (p, l, name, files) => writeAtomic(join(lanesZ(p), l.id, `${name}.json`), JSON.stringify(files));

function writeEntry(root, rel, f, z) {
  const to = join(root, rel); mkdirSync(dirname(to), { recursive: true });
  try { if (lstatSync(to).isSymbolicLink()) unlinkSync(to); } catch {}
  if (f.link !== undefined) { rmSync(to, { force: true }); symlinkSync(f.link, to); }
  else writeAtomic(to, getBlob(z, f.hash), f.mode ?? 0o644);
}

function removeEntry(root, rel) {
  rmSync(join(root, rel), { force: true });
  // tidy folders the removal left empty, up to (never including) the root; rmdir only ever removes an empty folder
  for (let d = dirname(join(root, rel)); d.startsWith(root + '/'); d = dirname(d)) { try { if (readdirSync(d).length) break; rmdirSync(d); } catch { break; } }
}

/** Start a lane: a copy of Y as it is right now (or current live X with fromLive, or last saved snapshot with fromSaved),
 *  numbered in order. Holds Z/lock only to pick the snapshot and reserve the lane slot; disk copying runs outside the lock
 *  so concurrent lanes and saves never block each other. If Y has unsaved files signed by other agents, starts from the last
 *  saved snapshot automatically so others' WIP never leaks into this lane's base. */
export function startLane(p, { why, who, fromLive = false, fromSaved = false }) {
  const { lane, files, usedSaved, skippedForeign, dirtyInY } = withLock(p.z, () => {
    let files, usedSaved = false, skippedForeign = [], dirtyInY = 0;
    if (fromLive) {
      let cur = null; try { cur = basename(readlinkSync(join(p.x, 'current'))).replace(/\.xyz$/, ''); } catch {}
      if (!cur) throw new Error('nothing is live in X yet; start a lane from Y without --live');
      files = SAVE.loadSnapshot(p.z, cur).files;
    } else if (fromSaved) {
      const head = latestSnapshot(p.z);
      files = head ? head.files : scan(p.y, p.z, { skip: skipFor(p) }).files;
      usedSaved = !!head;
    } else {
      const head = latestSnapshot(p.z);
      const yFiles = scan(p.y, p.z, { skip: skipFor(p), prev: head?.files ?? {} }).files;
      const d = head ? diff(head.files, yFiles) : { added: [], changed: [], removed: [] };
      const dirty = [...d.added, ...d.changed, ...d.removed];
      if (dirty.length && head) {
        const writers = SAVE.lastWriters(p.z, head.at ?? 0, dirty, yFiles);
        const foreign = dirty.filter(rel => writers.has(rel) && !SAVE.sameAuthor(writers.get(rel), who));
        if (foreign.length) {
          files = head.files;
          usedSaved = true;
          skippedForeign = foreign.map(rel => `${writers.get(rel)}: ${rel}`);
        } else {
          files = yFiles;
          dirtyInY = dirty.length;
        }
      } else {
        files = yFiles;
      }
    }
    mkdirSync(lanesZ(p), { recursive: true });
    const cf = join(lanesZ(p), 'counter');
    let n = 0; try { n = Number(readFileSync(cf, 'utf8')) || 0; } catch {}
    n = Math.max(n, ...listLanes(p, { all: true }).map(l => l.n), 0) + 1;
    writeAtomic(cf, String(n));
    const id = `L${n}`, path = join(p.home, 'lanes', `${id}-${slug(why)}`);
    const lane = { id, n, who, why, at: Date.now(), path, status: 'open', home: p.home, ...(fromLive ? { fromLive: true } : {}), ...(usedSaved ? { fromSaved: true } : {}) };
    putFiles(p, lane, 'base', files); putMeta(p, lane);
    return { lane, files, usedSaved, skippedForeign, dirtyInY };
  });
  // Materialize the lane folder outside Z/lock so other agents can save, land, or open lanes concurrently.
  mkdirSync(lane.path, { recursive: true });
  for (const [rel, f] of Object.entries(files)) writeEntry(lane.path, rel, f, p.z);
  for (const d of new Set([...(p.config.deps ?? []), ...LINKED])) if (existsSync(join(p.y, d)) && !existsSync(join(lane.path, d))) symlinkSync(join(p.y, d), join(lane.path, d));
  writeAtomic(join(lane.path, '.xyz'), p.home + '\n');
  writeAtomic(join(lane.path, '.xyz-lane'), JSON.stringify({ home: p.home, id: lane.id }) + '\n');
  return { ...lane, files: Object.keys(files).length, fromSaved: usedSaved, skippedForeign, dirtyInY };
}

const laneNow = (p, l) => scan(l.path, p.z, { skip: skipFor(p), prev: (() => { try { return filesOf(p, l, 'checkpoint'); } catch { return filesOf(p, l, 'base'); } })() }).files;
const yNow = (p, head) => scan(p.y, p.z, { skip: skipFor(p), prev: head?.files ?? {} }).files; // same rules as the lane sees
const laneAlive = l => existsSync(join(l.path, '.xyz-lane'));
const SIDE = l => `.Y-${l.id}`; // Y's version of a file that clashed and can't be merged line by line

/** Keep the lane's work in Z (the auto-saver does this for every open lane). Returns the changed count.
 *  Scans the lane folder outside Z/lock (blobs are content-addressed and atomic) so checkpointing never blocks Y. */
export function checkpoint(p, l, note = null) {
  const pre = getLane(p, l.id);
  if (pre.status !== 'open' || !laneAlive(pre)) return null;
  const files = laneNow(p, pre);
  return withLock(p.z, () => {
    const cur = getLane(p, l.id);
    if (cur.status !== 'open' || !laneAlive(cur)) return null;
    const d = diff(filesOf(p, cur, 'base'), files);
    putFiles(p, cur, 'checkpoint', files);
    putMeta(p, { ...cur, checkpointAt: Date.now(), ...(note ? { notes: [...(cur.notes ?? []), { at: Date.now(), why: note }] } : {}) });
    return d.added.length + d.removed.length + d.changed.length;
  });
}

const isText = buf => !buf.subarray(0, 8000).includes(0);
const MARKERS = /^(<{7} |>{7} )/m;

/** Three-way merge of one text file with git merge-file. Returns { buf, clean } or null if it can't merge. */
function merge3(z, base, mine, theirs, labels) {
  const ram = process.env.XYZ_RAM || (existsSync('/dev/shm') ? '/dev/shm' : tmpdir()); mkdirSync(ram, { recursive: true });
  const t = mkdtempSync(join(ram, 'xyz-merge-'));
  try {
    const f = (n, e) => { const p = join(t, n); writeFileSync(p, getBlob(z, e.hash)); return p; };
    const a = f('theirs', theirs), o = f('base', base), b = f('mine', mine);
    const r = spawnSync('git', ['merge-file', '-p', '-L', labels[0], '-L', 'where both started', '-L', labels[1], a, o, b], { maxBuffer: 256 << 20 });
    if (r.error || r.status === null || r.status < 0 || r.status > 127) return null; // an error, not a clash
    if (r.status > 0 && !MARKERS.test(r.stdout.toString('utf8'))) return null;
    return { buf: r.stdout, clean: r.status === 0 };
  } finally { rmSync(t, { recursive: true, force: true }); }
}

/** A folder on the way to rel (inside root) that is a link: writing there could land outside the project. */
function linkOnTheWay(root, rel) {
  const parts = rel.split('/');
  if (parts.includes('..')) return rel;
  for (let i = 1; i < parts.length; i++) { try { if (lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink()) return parts.slice(0, i).join('/'); } catch { break; } }
  return null;
}

/** What still needs fixing from the last clash: files with markers left, and Y-version side files not yet decided. */
function unresolved(l) {
  const left = [];
  for (const c of l.clashes ?? []) {
    const rel = typeof c === 'string' ? c : c.rel, kind = typeof c === 'string' ? 'text' : c.kind;
    if (kind === 'text') { try { if (MARKERS.test(readFileSync(join(l.path, rel), 'utf8'))) left.push(`${rel} still has <<<<<<< / >>>>>>> markers`); } catch {} }
    else if (existsSync(join(l.path, rel + SIDE(l))) || lstatOk(join(l.path, rel + SIDE(l)))) left.push(`${rel}: decide between your version and Y's (${rel}${SIDE(l)}), then delete ${rel}${SIDE(l)}`);
  }
  return left;
}
const lstatOk = f => { try { lstatSync(f); return true; } catch { return false; } };

/** Make the lane folder match `target` where the lane didn't change things itself (`keepMine`: paths to leave alone). */
function syncLane(p, l, target, mine, keepMine) {
  for (const rel of Object.keys(mine)) if (!(rel in target) && !keepMine.has(rel)) removeEntry(l.path, rel);
  for (const [rel, f] of Object.entries(target)) if (!keepMine.has(rel) && !eq(mine[rel], f)) writeEntry(l.path, rel, f, p.z);
}

/** What a lane started from and what it has now: its base and its own files (open: read from the lane folder;
 *  landed: its last checkpoint, or, for a lane with no checkpoint files, rebuilt from its land receipt). */
function laneParts(p, l) {
  const base = filesOf(p, l, 'base');
  if (l.status === 'open') return { base, mine: laneNow(p, l) };
  try { return { base, mine: filesOf(p, l, 'checkpoint') }; } catch {}
  const r = l.receipt ? getReceipt(p.z, l.receipt) : null;
  if (!r?.snapshot) return null;
  let before = {}, after;
  try { before = r.before ? SAVE.loadSnapshot(p.z, r.before).files : {}; } catch {}
  try { after = SAVE.loadSnapshot(p.z, r.snapshot).files; } catch { return null; }
  const rels = [...(r.added ?? []), ...(r.changed ?? []), ...(r.removed ?? [])];
  const pick = src => Object.fromEntries(rels.filter(rel => rel in src).map(rel => [rel, src[rel]]));
  return { base: pick(before), mine: pick(after) };
}

const rnum = id => Number(String(id).replace(/^r-/, '')) || 0;
const ridOf = x => /^\d+$/.test(String(x)) ? `r-${String(x).padStart(4, '0')}` : String(x);

/** Ids of saved receipts not in the live snapshot: walk Y's saved chain back from its head to the live snapshot —
 *  or, for a live version made from live + lanes, to the saved snapshot it was built on. null when nothing is
 *  live, or live isn't on the chain (callers then fall back to comparing files). */
function pendingReceipts(p, liveSnap, rs) {
  let headId = null; try { headId = readFileSync(join(p.z, 'head'), 'utf8').trim() || null; } catch {}
  if (!liveSnap || !headId) return null;
  const chain = new Map(); // snapshot id -> the receipt that saved it as Y's state (promote/rollback receipts repeat a snapshot)
  for (const r of rs) if (r.snapshot && r.kind !== 'promote' && r.kind !== 'rollback' && !chain.has(r.snapshot)) chain.set(r.snapshot, r);
  const anchor = id => {
    const seen = new Set();
    while (id && !seen.has(id)) {
      if (chain.has(id)) return id;
      seen.add(id);
      id = rs.find(r => r.kind === 'promote' && r.snapshot === id)?.before ?? null;
    }
    return null;
  };
  const stop = anchor(liveSnap);
  if (!stop) return null;
  const pending = new Set();
  let s = headId;
  for (let guard = 0; s && s !== stop; guard++) {
    if (guard > 100000) return null;
    const r = chain.get(s);
    if (!r) return null;
    pending.add(r.id);
    s = r.before;
  }
  return s === stop ? pending : null;
}

/** Is every change of this lane (base -> mine) already in the live files? Each touched file must either match
 *  live exactly or merge onto live cleanly into exactly what live has (a lane promoted together with others). */
function laneAlreadyLive(p, base, mine, touched, liveFiles) {
  for (const rel of touched) {
    const b = base[rel], m = mine[rel], t = liveFiles[rel];
    if (eq(t, m)) continue;
    if (!t) return false;
    if (!b?.hash || !m?.hash || !t?.hash || ![b, m, t].every(e => isText(getBlob(p.z, e.hash)))) return false;
    const r = merge3(p.z, b, m, t, ['live', 'lane']);
    if (!r?.clean || !r.buf.equals(getBlob(p.z, t.hash))) return false;
  }
  return true;
}

/** Lanes whose work is not in live X yet: landed lanes still waiting in Y (in the order they landed), then open
 *  lanes with changes. Each entry is { lane, touched, unresolved }. */
export function promoteCandidates(p) {
  let liveSnap = null; try { liveSnap = basename(readlinkSync(join(p.x, 'current'))).replace(/\.xyz$/, ''); } catch {}
  let liveFiles = null; try { if (liveSnap) liveFiles = SAVE.loadSnapshot(p.z, liveSnap).files; } catch {}
  const rs = listReceipts(p.z); // newest first
  const pending = pendingReceipts(p, liveSnap, rs);
  const out = [];
  for (const l of listLanes(p, { all: true })) {
    if (l.status !== 'open' && l.status !== 'landed') continue;
    if (l.status === 'open' && !laneAlive(l)) continue;
    const rid = l.status === 'landed' && l.receipt ? ridOf(l.receipt) : null;
    if (l.status === 'landed') {
      if (!rid) continue;
      if (pending && !pending.has(rid)) continue; // landed before what's live (or superseded by it): already live
    }
    let parts; try { parts = laneParts(p, l); } catch { continue; }
    if (!parts) continue;
    const d = diff(parts.base, parts.mine), touched = [...d.added, ...d.changed, ...d.removed];
    if (!touched.length) continue;
    if (liveFiles && laneAlreadyLive(p, parts.base, parts.mine, touched, liveFiles)) continue; // already live
    if (l.status === 'landed') out.push({ lane: l, touched, unresolved: [], order: rnum(rid) });
    else out.push({ lane: l, touched, unresolved: unresolved(l), order: Infinity });
  }
  return out.sort((a, b) => (a.order === b.order ? a.lane.n - b.lane.n : a.order - b.order)).map(({ lane, touched, unresolved }) => ({ lane, touched, unresolved }));
}

/** What X would be with only these lanes' work added: what is live now (or where the first lane started, if nothing
 *  is live yet) plus each lane's own changes — open lanes from their folder, landed lanes from their last kept state —
 *  merged line by line where live has moved on since. Nothing is written to Y or to any lane. Throws, naming the
 *  files, when it can't be made cleanly. */
export function lanesOnLive(p, lanes, live) {
  if (!lanes?.length) throw new Error('no lanes given');
  const infos = lanes.map(given => {
    const l = getLane(p, given.id ?? given);
    if (l.status === 'open') {
      if (!laneAlive(l)) throw new Error(`lane ${l.id}'s folder is missing (${l.path}); nothing went live`);
      const left = unresolved(l);
      if (left.length) throw new Error(`lane ${l.id} still has clashes to settle first:\n  ${left.join('\n  ')}`);
    } else if (l.status !== 'landed') throw new Error(`lane ${l.id} is ${l.status}${l.receipt ? ` (${l.receipt})` : ''}; promote Y instead`);
    const parts = laneParts(p, l);
    if (!parts) throw new Error(`lane ${l.id} has no kept state to make live; promote Y instead`);
    const { base, mine } = parts;
    if (!Object.keys(mine).length && Object.keys(base).length) throw new Error(`lane ${l.id} looks empty; refusing to make live a lane that would remove everything`);
    const d = diff(base, mine), touched = [...d.added, ...d.changed, ...d.removed];
    if (!touched.length) throw new Error(`lane ${l.id} has no changes yet; nothing to make live`);
    return { lane: l, base, mine, touched };
  });
  const from = live ?? infos[0].base, files = { ...from }, clashes = [];
  for (const { lane: l, base, mine, touched } of infos) {
    for (const rel of touched) {
      const b = base[rel], m = mine[rel], t = files[rel];
      if (eq(t, m)) continue;
      if (eq(t, b)) { if (m) files[rel] = m; else delete files[rel]; continue; }
      if (b?.hash && m?.hash && t?.hash && [b, m, t].every(e => isText(getBlob(p.z, e.hash)))) {
        const r = merge3(p.z, b, m, t, ['live', `${l.id} (${l.who})`]);
        if (r?.clean) { files[rel] = { hash: putBlob(p.z, r.buf), mode: m.mode }; continue; }
      }
      clashes.push([l.id, rel]);
    }
  }
  if (clashes.length) {
    const ids = [...new Set(clashes.map(c => c[0]))], rels = [...new Set(clashes.map(c => c[1]))];
    const list = `${rels.slice(0, 5).join(', ')}${rels.length > 5 ? ', …' : ''}`;
    throw new Error(ids.length === 1
      ? `nothing went live: ${ids[0]} changes ${rels.length === 1 ? 'a file' : `${rels.length} files`} that also changed in what's live since the lane started (${list}). Land it into Y (xyz land), then promote Y.`
      : `nothing went live: ${ids.join(', ')} change ${rels.length === 1 ? 'a file' : `${rels.length} files`} that also changed in what's live since the lanes started (${list}). Land them into Y (xyz land), then promote Y (or pick other lanes).`);
  }
  return { files, touched: [...new Set(infos.flatMap(i => i.touched))], lanes: infos };
}

/** Note on the lane that its work is live (so a promote of Y, which doesn't have it yet, can warn). */
export function markLaneLive(p, id, live) {
  const l = getLane(p, id);
  putMeta(p, { ...l, live: [...(l.live ?? []), live] });
}

/** Open lanes whose work is live in X but not yet landed in Y. */
export const liveNotLanded = p => listLanes(p).filter(l => l.live?.length);

/** Pull latest saved Y into an open lane (3-way merge) without touching Y, creating a receipt, or closing the lane.
 *  Clashes are marked in the lane just like `land`, and `base` advances to the saved Y head. */
export function syncLaneWithY(p, l) {
  const pre = getLane(p, l.id);
  if (pre.status !== 'open') throw new Error(`lane ${pre.id} is ${pre.status}`);
  if (!laneAlive(pre)) throw new Error(`lane ${pre.id}'s folder is missing (${pre.path}); nothing synced.`);
  const left = unresolved(pre);
  if (left.length) return { synced: false, unresolved: left, updated: [], merged: [], clashes: [] };
  const mine = laneNow(p, pre);
  return withLock(p.z, () => {
    l = getLane(p, pre.id);
    if (l.status !== 'open') throw new Error(`lane ${l.id} is ${l.status}`);
    const base = filesOf(p, l, 'base');
    const head = latestSnapshot(p.z);
    const target = head?.files ?? {};
    const dY = diff(base, target);
    const yChanged = [...dY.added, ...dY.changed, ...dY.removed];
    if (!yChanged.length) return { synced: true, upToDate: true, updated: [], merged: [], clashes: [] };
    const dMine = diff(base, mine);
    const touched = new Set([...dMine.added, ...dMine.changed, ...dMine.removed]);
    const updated = [], merged = [], clashes = [];
    for (const rel of yChanged) {
      const b = base[rel], m = mine[rel], t = target[rel];
      if (!touched.has(rel)) { updated.push([rel, t ?? null]); continue; }
      if (eq(t, m)) continue;
      if (b?.hash && m?.hash && t?.hash) {
        const bufs = [b, m, t].map(e => getBlob(p.z, e.hash));
        if (bufs.every(isText)) {
          const r = merge3(p.z, b, m, t, ['Y (saved)', `${l.id} (${l.who})`]);
          if (r?.clean) { merged.push([rel, { hash: putBlob(p.z, r.buf), mode: m.mode }]); continue; }
          if (r) { clashes.push({ rel, kind: 'text', marked: r.buf }); continue; }
        }
      }
      clashes.push({ rel, kind: 'side', theirs: t ?? null, why: !m ? 'removed in your lane, changed in Y' : !t ? 'changed in your lane, removed in Y' : !b ? 'added in both your lane and Y, differently' : 'changed on both sides and can\'t be merged line by line' });
    }
    for (const [rel, f] of updated) { if (f) writeEntry(l.path, rel, f, p.z); else removeEntry(l.path, rel); }
    for (const [rel, f] of merged) writeEntry(l.path, rel, f, p.z);
    for (const c of clashes) {
      if (c.kind === 'text') writeAtomic(join(l.path, c.rel), c.marked, mine[c.rel]?.mode ?? 0o644);
      else if (c.theirs) writeEntry(l.path, c.rel + SIDE(l), c.theirs, p.z);
      else writeAtomic(join(l.path, c.rel + SIDE(l)), `Y removed ${c.rel} after ${l.id} started.\nKeep your ${c.rel} to bring it back, or delete it to agree; then delete this file.\n`);
    }
    putFiles(p, l, 'base', target);
    putFiles(p, l, 'checkpoint', laneNow(p, l));
    putMeta(p, { ...l, syncedAt: Date.now(), clashes: clashes.map(c => ({ rel: c.rel, kind: c.kind })) });
    return {
      synced: true,
      upToDate: false,
      updated: updated.map(([rel]) => rel),
      merged: merged.map(([rel]) => rel),
      clashes: clashes.map(c => ({ rel: c.rel, kind: c.kind, why: c.why ?? null, side: c.kind === 'side' ? c.rel + SIDE(l) : null })),
    };
  });
}

/** Land a lane into Y. Lanes land one at a time (Z lock), in the order they ask.
 *  dryRun: check whether landing would merge cleanly or clash, without writing Y, the lane, or Z. */
export function land(p, l, { why = '', who = l.who, keep = false, dryRun = false } = {}) {
  return withLock(p.z, () => {
    l = getLane(p, l.id);
    if (l.status !== 'open') throw new Error(`lane ${l.id} is ${l.status}`);
    if (!laneAlive(l)) throw new Error(`lane ${l.id}'s folder is missing (${l.path}); nothing landed. Its last state is in Z/lanes/${l.id}`);
    const left = unresolved(l);
    if (left.length) return { landed: [], clashes: [], unresolved: left };
    const base = filesOf(p, l, 'base'), mine = laneNow(p, l);
    if (!Object.keys(mine).length && Object.keys(base).length) throw new Error(`lane ${l.id} looks empty; refusing to land a lane that would remove everything`);
    let head = latestSnapshot(p.z), theirs = yNow(p, head);
    const d = diff(base, mine), touched = [...d.added, ...d.changed, ...d.removed];
    if (!touched.length) return { landed: [], clashes: [], nothing: true };
    // files this lane touches that someone has unsaved edits to in Y: keep those edits under their own receipt first,
    // so this lane's receipt (and its undo) holds only this lane's change
    const dirty = touched.filter(rel => !eq(theirs[rel], head?.files?.[rel]));
    if (dirty.length && !dryRun) {
      const { save, lastWriters } = SAVE;
      const w = lastWriters(p.z, head?.at ?? 0, dirty, theirs);
      const whos = [...new Set(dirty.map(r => w.get(r) ?? 'someone in Y'))].join(' + ');
      save(p, { kind: 'auto', who: whos, only: dirty, title: `Kept before ${l.id} landed: ${dirty.length} unsaved file${dirty.length === 1 ? '' : 's'} in Y`, why: `unsaved work in files ${l.id} also changed` });
      head = latestSnapshot(p.z);
    }
    const plan = [], clashes = [];
    let mergedCount = 0;
    for (const rel of touched) {
      const b = base[rel], m = mine[rel], t = theirs[rel];
      if (eq(t, m)) continue;                                  // Y already has it
      if (eq(t, b)) { plan.push([rel, m]); continue; }         // only this lane changed it
      if (b?.hash && m?.hash && t?.hash) {
        const bufs = [b, m, t].map(e => getBlob(p.z, e.hash));
        if (bufs.every(isText)) {
          const r = merge3(p.z, b, m, t, [`Y (landed before ${l.id})`, `${l.id} (${l.who})`]);
          if (r?.clean) { plan.push([rel, { hash: putBlob(p.z, r.buf), mode: m.mode }]); mergedCount++; continue; }
          if (r) { clashes.push({ rel, kind: 'text', marked: r.buf }); continue; }
        }
      }
      clashes.push({ rel, kind: 'side', theirs: t ?? null, why: !m ? 'removed in your lane, changed in Y' : !t ? 'changed in your lane, removed in Y' : !b ? 'added in both your lane and Y, differently' : 'changed on both sides and can\'t be merged line by line' });
    }
    if (dryRun) {
      return {
        dryRun: true,
        landed: plan.map(([rel]) => rel),
        merged: mergedCount,
        dirtyInY: dirty,
        clashes: clashes.map(c => ({ rel: c.rel, kind: c.kind, why: c.why ?? null, side: c.kind === 'side' ? c.rel + SIDE(l) : null })),
      };
    }
    const unsafeRel = plan.map(([rel]) => [rel, linkOnTheWay(p.y, rel)]).find(([, w]) => w);
    if (unsafeRel) throw new Error(`nothing landed: in Y, ${unsafeRel[1]} is a link, so writing ${unsafeRel[0]} could land outside the project`);
    if (clashes.length) {
      // nothing lands; the lane moves onto saved Y (which already includes any overlapping unsaved Y files),
      // keeping its own changes, without pulling in unrelated unsaved WIP from Y
      const savedBase = head?.files ?? theirs;
      const keepMine = new Set(touched);
      syncLane(p, l, savedBase, mine, keepMine);
      for (const [rel, f] of plan) if (f?.hash && f.hash !== mine[rel]?.hash) writeEntry(l.path, rel, f, p.z); // clean merges
      for (const c of clashes) {
        if (c.kind === 'text') writeAtomic(join(l.path, c.rel), c.marked, mine[c.rel]?.mode ?? 0o644);
        else if (c.theirs) writeEntry(l.path, c.rel + SIDE(l), c.theirs, p.z);
        else writeAtomic(join(l.path, c.rel + SIDE(l)), `Y removed ${c.rel} after ${l.id} started.\nKeep your ${c.rel} to bring it back, or delete it to agree; then delete this file.\n`);
      }
      putFiles(p, l, 'base', savedBase);
      putMeta(p, { ...l, rebasedAt: Date.now(), clashes: clashes.map(c => ({ rel: c.rel, kind: c.kind })) });
      return { landed: [], clashes: clashes.map(c => ({ rel: c.rel, kind: c.kind, why: c.why ?? null, side: c.kind === 'side' ? c.rel + SIDE(l) : null })) };
    }
    // every blob must load before Y is touched
    for (const [, f] of plan) if (f?.hash) getBlob(p.z, f.hash);
    const removals = plan.filter(([, f]) => !f).sort((a, b) => b[0].split('/').length - a[0].split('/').length);
    const writes = plan.filter(([, f]) => f).sort((a, b) => a[0].split('/').length - b[0].split('/').length);
    const files = { ...(head?.files ?? {}) }, added = [], changed = [], removed = [];
    const record = () => {
      const at = Date.now(), snapshot = writeSnapshot(p.z, files, at), reason = why || l.why;
      return { at, snapshot, reason };
    };
    try {
      for (const [rel] of removals) { removeEntry(p.y, rel); delete files[rel]; removed.push(rel); }
      for (const [rel, f] of writes) {
        writeEntry(p.y, rel, f, p.z);
        const st = lstatSync(join(p.y, rel));
        (head?.files?.[rel] ? changed : added).push(rel);
        files[rel] = f.link !== undefined ? { link: f.link, mode: 0o777, size: 0, mtimeMs: st.mtimeMs } : { hash: f.hash, size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
      }
    } catch (e) {
      if (added.length + changed.length + removed.length) {
        const { at, snapshot } = record();
        const r = writeReceipt(p.z, { id: nextId(p.z), kind: 'land', who, at, title: `${l.id} half-landed (stopped: ${e.code ?? 'error'})`, why: why || l.why, snapshot, before: head?.id ?? null, added, removed, changed, lane: l.id,
          note: `Landing stopped part-way: ${e.message}. These files did land; the rest did not. Undo this receipt to go back, or fix the cause and land again.` });
        throw new Error(`landing stopped part-way (${e.message}). ${added.length + changed.length + removed.length} files landed and are in receipt ${r.id} (undo with: xyz undo ${r.id}); the lane is still open`);
      }
      throw new Error(`nothing landed: ${e.message}`);
    }
    const { at, snapshot, reason } = record();
    const r = writeReceipt(p.z, { id: nextId(p.z), kind: 'land', who, at, title: `${l.id} landed: ${String(reason).split(/\.(?:\s|$)|\n/)[0].slice(0, 60)}`, why: reason,
      snapshot, before: head?.id ?? null, added, removed, changed, lane: l.id, note: `Lane ${l.id} (${l.who}) started ${new Date(l.at).toISOString().slice(0, 16).replace('T', ' ')} — "${l.why}". Only this lane's files are in this receipt.` });
    if (keep) {
      // the lane carries on from saved Y (never pulling in unrelated unsaved WIP from Y)
      const now = latestSnapshot(p.z)?.files ?? {};
      syncLane(p, l, now, laneNow(p, l), new Set());
      putFiles(p, l, 'base', now); putFiles(p, l, 'checkpoint', laneNow(p, l));
      putMeta(p, { ...l, landedAt: Date.now(), clashes: [], receipts: [...(l.receipts ?? []), r.id] });
    }
    const closed = keep ? null : closeLane(p, l, 'landed', r.id);
    return { landed: plan.map(([rel]) => rel), clashes: [], receipt: r, kept: keep, folderLeft: !!closed?.folderLeft };
  });
}

/** Is any process (a shell, an agent, this command) standing inside this folder? */
export function inUse(dir) {
  let ids = []; try { ids = readdirSync('/proc').filter(n => /^\d+$/.test(n)); } catch { return false; }
  for (const id of ids) { try { const c = readlinkSync(`/proc/${id}/cwd`); if (c === dir || c.startsWith(dir + '/')) return true; } catch {} }
  return false;
}

/** Close a lane: its last state stays in Z (checkpoint) and its folder goes — unless someone is standing in it,
 *  then the folder is left (marked closed) for the auto-saver to tidy once nobody is. Never removes the folder
 *  if its state can't be kept. */
export function closeLane(p, l, status = 'dropped', receipt = null) {
  return withLock(p.z, () => {
    const cur = getLane(p, l.id);
    if (cur.status !== 'open') throw new Error(`lane ${cur.id} is already ${cur.status}`);
    if (laneAlive(cur)) putFiles(p, cur, 'checkpoint', laneNow(p, cur)); // throws (and keeps the folder) if it can't be read
    const leave = laneAlive(cur) && inUse(cur.path);
    putMeta(p, { ...cur, status, closedAt: Date.now(), receipt, folderLeft: leave });
    if (laneAlive(cur) && !leave) rmSync(cur.path, { recursive: true, force: true });
    return { folderLeft: leave };
  });
}

/** Remove folders of closed lanes that were left because someone stood in them — once nobody does, and only
 *  if nothing in them changed after the lane closed (otherwise they stay, flagged). */
export function tidyLanes(p) {
  return withLock(p.z, () => listLanes(p, { all: true }).filter(l => l.status !== 'open' && l.folderLeft).map(l => {
    if (!laneAlive(l)) { putMeta(p, { ...l, folderLeft: false }); return { id: l.id, removed: false }; }
    if (inUse(l.path)) return { id: l.id, removed: false, inUse: true };
    const d = diff(filesOf(p, l, 'checkpoint'), laneNow(p, l));
    if (d.added.length + d.changed.length + d.removed.length) {
      if (!l.changedAfterClose) putMeta(p, { ...l, changedAfterClose: true });
      return { id: l.id, removed: false, changedAfterClose: true };
    }
    rmSync(l.path, { recursive: true, force: true }); putMeta(p, { ...l, folderLeft: false });
    return { id: l.id, removed: true };
  }));
}

/** Files currently touched by 2+ open lanes, or by an open lane and unsaved edits in Y. */
export function laneOverlaps(p) {
  const open = listLanes(p).filter(laneAlive);
  if (!open.length) return [];
  const holders = new Map();
  const add = (rel, label) => { const s = holders.get(rel) ?? []; if (!s.includes(label)) { s.push(label); holders.set(rel, s); } };
  for (const l of open) {
    try {
      const d = diff(filesOf(p, l, 'base'), laneNow(p, l));
      for (const rel of [...d.added, ...d.changed, ...d.removed]) add(rel, l.id);
    } catch {}
  }
  try {
    const head = latestSnapshot(p.z);
    if (head) {
      const d = diff(head.files, yNow(p, head));
      for (const rel of [...d.added, ...d.changed, ...d.removed]) if (holders.has(rel)) add(rel, 'Y (unsaved)');
    }
  } catch {}
  return [...holders.entries()].filter(([, hs]) => hs.length > 1).sort((a, b) => a[0].localeCompare(b[0])).map(([file, hs]) => ({ file, holders: hs }));
}

export function laneOverlapLines(p, max = 6) {
  const ov = laneOverlaps(p);
  if (!ov.length) return [];
  const head = ov.slice(0, max).map(x => `${x.file} (${x.holders.join(', ')})`).join(' · ');
  return [`⚠ Overlapping files: ${head}${ov.length > max ? ` (+${ov.length - max} more)` : ''}`];
}

/** One line per open lane, for the project view and the arrival brief. */
export function laneLines(p) {
  const headFiles = latestSnapshot(p.z)?.files ?? null;
  return listLanes(p).map(l => {
    let n = '?', behind = false;
    try {
      const base = filesOf(p, l, 'base');
      const d = diff(base, laneNow(p, l));
      n = d.added.length + d.changed.length + d.removed.length;
      if (headFiles) {
        const dy = diff(base, headFiles);
        behind = (dy.added.length + dy.changed.length + dy.removed.length) > 0;
      }
    } catch {}
    const age = Math.round((Date.now() - l.at) / 60000);
    return `${l.id}  ${l.who}  "${l.why}"  · ${n} file${n === 1 ? '' : 's'} changed · started ${age < 90 ? `${age} min` : `${Math.round(age / 60)} h`} ago${behind ? ' · Y moved on (xyz sync)' : ''}${l.clashes?.length ? ` · ⚠ ${l.clashes.length} clash${l.clashes.length === 1 ? '' : 'es'} to fix` : ''}${l.live?.length ? ` · live (${l.live.at(-1).receipt}), not landed in Y yet` : ''}\n      ${l.path}`;
  });
}

export function laneCli({ cmd, rest, flags, who, out, fail, here }) {
  const inLane = laneHere();
  const closedNote = L => `lane ${L.lane.id} is already ${L.lane.status}${L.lane.receipt ? ` (${L.lane.receipt})` : ''}; this folder was only left because a shell was in it. Work in Y: cd ${L.p.y}  — or start a new lane`;
  switch (cmd) {
    case 'lane': {
      if (inLane && inLane.lane.status === 'open') fail(`you're already in lane ${inLane.lane.id}; land it first (xyz land) or work in it`);
      const why = rest.join(' ').trim(); if (!why) fail('say what the lane is for: xyz lane "team sharing"');
      const p = here(null), fromLive = !!flags.live, fromSaved = !!flags.saved, l = startLane(p, { why, who, fromLive, fromSaved });
      const fromText = fromLive ? 'live X as it is right now' : l.fromSaved ? 'last saved Y' : 'Y as it is right now';
      const foreignNote = l.skippedForeign?.length ? `\n  Left others' unsaved Y edits out of your base (${l.skippedForeign.slice(0, 4).join(' · ')}${l.skippedForeign.length > 4 ? ` (+${l.skippedForeign.length - 4} more)` : ''}).` : '';
      return out(l, `Lane ${l.id} is yours: ${l.files} files, copied from ${fromText}.${foreignNote}\n  Work here: ${l.path}\n  Keep it safe as you go: xyz save "why"  (the auto-saver also keeps it)\n  Pull newer Y anytime:   xyz sync\n  When done:  xyz land   (merges into Y in order; --dry-run to check first; clashes come back to you marked)`);
    }
    case 'lanes': {
      const p = inLane?.p ?? here(rest[0] ?? null), ls = listLanes(p, { all: !!flags.all });
      let suite = []; try { suite = suiteLines(p); } catch {}
      let overlaps = []; try { if (!flags.all) overlaps = laneOverlapLines(p); } catch {}
      const text = ls.length ? (flags.all ? ls.map(l => `${l.id}  ${l.status.padEnd(7)} ${l.who}  "${l.why}"${l.receipt ? `  → ${l.receipt}` : ''}`).join('\n') : [...laneLines(p), ...overlaps].join('\n')) : 'No open lanes. Start one with: xyz lane "what for"';
      return out(ls, suite.length ? `${text}\n\n${suite.join('\n')}` : text);
    }
    case 'sync': {
      if (!inLane) fail('sync works inside a lane (cd into it); see lanes with: xyz lanes');
      const { p, lane } = inLane;
      if (lane.status !== 'open') fail(closedNote(inLane));
      const r = syncLaneWithY(p, lane);
      if (r.unresolved) { out(r, `Nothing synced: the last clash isn't settled yet.\n${r.unresolved.map(x => `  ${x}`).join('\n')}\nFix it, then run xyz sync or xyz land again.`); process.exitCode = 1; return; }
      if (r.upToDate) return out(r, `Lane ${lane.id} is already up to date with saved Y.`);
      if (r.clashes.length) {
        process.exitCode = 1;
        return out(r, `Synced ${lane.id} with saved Y (${r.updated.length} updated, ${r.merged.length} merged), with ${r.clashes.length} clash${r.clashes.length === 1 ? '' : 'es'} to settle:\n${r.clashes.map(c => c.kind === 'text' ? `  ${c.rel} — same lines changed on both sides: fix the <<<<<<< / >>>>>>> parts` : `  ${c.rel} — ${c.why}: Y's side is in ${c.side}; keep what you want in ${c.rel}, then delete ${c.side}`).join('\n')}\nSettle them, then run xyz land.`);
      }
      return out(r, `Lane ${lane.id} synced with saved Y: ${r.updated.length} updated · ${r.merged.length} auto-merged · 0 clashes.`);
    }
    case 'land': {
      if (!inLane) fail('land works inside a lane (cd into it); see lanes with: xyz lanes');
      const { p, lane } = inLane;
      if (lane.status !== 'open') fail(closedNote(inLane));
      const r = land(p, lane, { why: rest.join(' ').trim(), who: flags.who || process.env.XYZ_WHO || lane.who, keep: !!flags.keep, dryRun: !!flags['dry-run'] });
      if (r.nothing) return out(r, `Nothing to land: lane ${lane.id} has no changes.`);
      if (r.unresolved) { out(r, `Nothing landed: the last clash isn't settled yet.\n${r.unresolved.map(x => `  ${x}`).join('\n')}\nThen run xyz land again.`); process.exitCode = 1; return; }
      if (r.dryRun) {
        if (r.clashes.length) {
          process.exitCode = 1;
          return out(r, `Dry run for ${lane.id}: ${r.clashes.length} file${r.clashes.length === 1 ? ' would clash' : 's would clash'} with Y (nothing changed):\n${r.clashes.map(c => `  ${c.rel} — ${c.why ?? 'same lines changed on both sides'}`).join('\n')}\nRun xyz sync to pull Y and settle in the lane.`);
        }
        const dirtyNote = r.dirtyInY?.length ? `\n  Note: ${r.dirtyInY.length} file${r.dirtyInY.length === 1 ? '' : 's'} also have unsaved edits in Y (would be saved in their own receipt first): ${r.dirtyInY.slice(0, 6).join(', ')}` : '';
        return out(r, `Dry run for ${lane.id}: clean — ${r.landed.length} file${r.landed.length === 1 ? '' : 's'} would land${r.merged ? ` (${r.merged} auto-merged)` : ''}.${dirtyNote}`);
      }
      if (r.clashes.length) return out({ ...r, clashes: r.clashes.map(c => ({ file: c.rel, why: c.why ?? 'same lines changed on both sides' })) },
        `Nothing landed yet: ${r.clashes.length} file${r.clashes.length === 1 ? ' clashes' : 's clash'} with work that landed in Y first.\nYour lane now sits on top of Y as it is. To settle:\n${r.clashes.map(c => c.kind === 'text' ? `  ${c.rel} — same lines changed on both sides: fix the <<<<<<< / >>>>>>> parts` : `  ${c.rel} — ${c.why}: Y's side is in ${c.side}; keep what you want in ${c.rel}, then delete ${c.side}`).join('\n')}\nThen run xyz land again.`);
      return out(r, `${lane.id} landed in Y: ${r.landed.length} file${r.landed.length === 1 ? '' : 's'}${r.receipt ? ` · receipt ${r.receipt.id}` : ' (Y already had them)'}.\n${r.kept ? '  The lane stays open on top of Y.' : r.folderLeft ? `  The lane is closed (its last state is kept in Z). Your shell is standing in it, so the folder stays until you leave;\n  the auto-saver tidies it away after. Carry on in Y: cd ${p.y}` : `  The lane is closed (its last state is kept in Z). Carry on in Y (${p.y}), or start a new lane.`}${r.receipt ? `\n  Undo with: xyz undo ${r.receipt.id}` : ''}`);
    }
    case 'drop': {
      if (!inLane && !rest[0]) fail('drop works inside a lane, or name it: xyz drop L2 --yes');
      const p = inLane?.p ?? here(null);
      const l = rest[0] ? getLane(p, rest[0]) : inLane.lane;
      if (l.status !== 'open') fail(inLane && !rest[0] ? closedNote(inLane) : `lane ${l.id} is already ${l.status}`);
      if (!flags.yes) fail(`this closes lane ${l.id} without landing it (its last state stays in Z). Add --yes to do it.`);
      const c = closeLane(p, l, 'dropped');
      return out({ dropped: l.id, folderLeft: c.folderLeft }, `Lane ${l.id} closed without landing. Its last state is kept in Z/lanes/${l.id}.${c.folderLeft ? `\n  Someone is standing in its folder, so it stays until they leave (the auto-saver tidies it). Y: ${p.y}` : ''}`);
    }
  }
}

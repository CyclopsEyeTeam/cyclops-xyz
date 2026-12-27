// Snapshots of Y and the receipt that comes with each one.
import { readFileSync, existsSync, renameSync, unlinkSync, appendFileSync, lstatSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from './atomic.mjs';
import { scan, diff, nameable, skipOf } from './scan.mjs';
import { withLock } from './lock.mjs';
import { nextId, writeReceipt } from './receipts.mjs';
import { learn } from './map.mjs';
import { getBlob, fingerprint } from './store.mjs';

const TOUCHES = 'touches.jsonl';

/** The window a *default* auto-save holds a new 0-byte file back for: a file created a moment ago may still
 *  be being written, so sealing it as empty would be a success signal outrunning its content. An explicit
 *  settle (config watch.settleSeconds or --settle) keeps its wider meaning: every hot edit waits. */
export const EMPTY_SETTLE_MS = 2000;
export const EMPTY_HASH = fingerprint(Buffer.alloc(0));

/** Read back every added/changed file's blob before a snapshot claims it. Z/store keeps contents gzipped, so
 *  getBlob gunzips and re-checks the sha256 fingerprint: this verifies the bytes, not just that a path exists.
 *  Symlinks have no blob (their target string is their content) and are reported apart. */
export function verifyContent(z, files, rels) {
  const contentBytes = {}, empty = [], unverified = [], links = [];
  for (const rel of [...new Set(rels)].sort()) {
    const f = files[rel];
    if (!f) { unverified.push({ file: rel, error: 'not in the snapshot' }); continue; }
    if (f.link !== undefined) { links.push(rel); continue; }
    try {
      const buf = getBlob(z, f.hash);
      contentBytes[rel] = buf.length;
      if (buf.length === 0) empty.push(rel);
    } catch (e) { unverified.push({ file: rel, error: e.message }); }
  }
  return { verified: unverified.length === 0, contentBytes, empty, unverified, links };
}
/** Most recent receipt timestamp that included each file in `rels` (0 if never saved). */
function lastSavedAt(z, rels) {
  const need = new Set(rels), saved = new Map();
  if (!need.size) return saved;
  try {
    const lines = readFileSync(join(z, 'receipts.jsonl'), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && need.size; i--) {
      if (!lines[i]) continue;
      try {
        const r = JSON.parse(lines[i]);
        if (!r?.at) continue;
        for (const list of [r.added, r.changed, r.removed]) {
          if (!Array.isArray(list)) continue;
          for (const rel of list) if (need.has(rel)) { saved.set(rel, r.at); need.delete(rel); }
        }
      } catch {}
    }
  } catch {}
  return saved;
}
/** Who last edited each file since it was last saved (or since `since` when `rels` is omitted).
 *  When `currentFiles` is given, a touch whose recorded file mtime/size (or timestamp) has since been
 *  overwritten by an unsigned edit is dropped so the earlier signer doesn't claim someone else's edit. */
export function lastWriters(z, since = 0, rels = null, currentFiles = null) {
  const latest = new Map();
  const wanted = rels ? new Set(rels) : null;
  const saved = wanted ? lastSavedAt(z, wanted) : null;
  try {
    for (const l of readFileSync(join(z, TOUCHES), 'utf8').split('\n')) {
      if (!l) continue;
      try {
        const t = JSON.parse(l);
        if (wanted) { if (wanted.has(t.rel) && t.at > (saved.get(t.rel) ?? 0)) latest.set(t.rel, t); }
        else if (t.at > since) latest.set(t.rel, t);
      } catch {}
    }
  } catch {}
  const who = new Map();
  for (const [rel, t] of latest) {
    if (currentFiles && rel in currentFiles) {
      const cur = currentFiles[rel];
      if (cur && !cur.link) {
        if (typeof t.mtimeMs === 'number') {
          if ((cur.mtimeMs ?? 0) > t.mtimeMs + 10 || (typeof t.size === 'number' && cur.size !== t.size)) continue;
        } else if (typeof cur.mtimeMs === 'number' && cur.mtimeMs > t.at + 2000) {
          continue;
        }
      }
    }
    who.set(rel, t.who);
  }
  return who;
}
/** Does an edit-hook signature `writer` belong to `me`?
 *  Exact case-insensitive match always counts; a bare agent name (no `-`, e.g. "Qoder") also covers
 *  that agent's per-session hook names ("qoder-42b1"), while distinct sessions ("claude-aaaa" vs "claude-bbbb") stay separate. */
export function sameAuthor(writer, me) {
  if (!writer || !me) return false;
  const w = String(writer).toLowerCase(), m = String(me).toLowerCase();
  if (w === m) return true;
  return !m.includes('-') && w.startsWith(`${m}-`);
}
export function recordTouch(z, rel, who, meta = null) {
  const row = { at: Date.now(), rel, who };
  if (meta && typeof meta.mtimeMs === 'number') row.mtimeMs = meta.mtimeMs;
  if (meta && typeof meta.size === 'number') row.size = meta.size;
  appendFileSync(join(z, TOUCHES), JSON.stringify(row) + '\n');
}

export function loadSnapshot(z, id) {
  if (!id) return { id: null, files: {} };
  return JSON.parse(readFileSync(join(z, 'snapshots', `${id}.json`), 'utf8'));
}

export function latestSnapshot(z) {
  const h = join(z, 'head');
  return existsSync(h) ? loadSnapshot(z, readFileSync(h, 'utf8').trim()) : null;
}

export function writeSnapshot(z, files, at = Date.now(), { head = true, note = null } = {}) {
  const id = `s-${at}-${createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 8)}`;
  writeAtomic(join(z, 'snapshots', `${id}.json`), JSON.stringify({ id, at, files, ...(note ? { note } : {}) }));
  if (head) writeAtomic(join(z, 'head'), id); // a lane's live version is not Y's state: it leaves Y's head alone
  return id;
}

/** What Y looks like now compared with the last snapshot (stores new content as a side effect). */
export function changesNow(p) {
  const last = latestSnapshot(p.z);
  const { files, unreadable } = scan(p.y, p.z, { skip: p.config?.skip ?? [], prev: last?.files ?? {} });
  return { last, files, unreadable, ...diff(last?.files ?? {}, files) };
}

/** Paths a save names that the skip list keeps out of Y's view, recorded in the project's own settings so this
 *  receipt holds them and every later save keeps holding them. Folders are recorded with a trailing `/`. */
export function nameIn(p, files, rels) {
  const want = [];
  for (const entry of rels) {
    if (!nameable(entry)) continue;
    const rel = normalize(String(entry)).replace(/\/+$/, '');
    if (!rel || rel === '.') continue;
    if (rel in files || Object.keys(files).some(k => k.startsWith(rel + '/'))) continue;
    let st; try { st = lstatSync(join(p.y, rel)); } catch { continue; }
    want.push(st.isDirectory() ? `${rel}/` : rel);
  }
  if (!want.length) return [];
  let c = {}; try { c = JSON.parse(readFileSync(join(p.home, 'xyz.json'), 'utf8')); } catch { return []; }
  const named = [...new Set([...(c.named ?? []), ...want])];
  writeAtomic(join(p.home, 'xyz.json'), JSON.stringify({ ...c, named }, null, 2) + '\n');
  p.config.named = named;
  Object.assign(p.config, skipOf({ skip: p.config.skipBase ?? p.config.skip, named }));
  return want;
}

const titleFor = (kind, why, n) => kind === 'auto' ? `Saved by itself: ${n} file${n === 1 ? '' : 's'}` :
  (String(why || '').split(/\.(?:\s|$)|\n/)[0].trim().slice(0, 70) || 'Saved');

const PENDING = '.xyz-pending.jsonl';

/** For agents whose sandbox can write Y but not Z: leave the save as a note in Y for the auto-saver. */
export function leavePending(p, { why, who, learned = null, only = null, authorOnly = false, mineOnly = false }) {
  appendFileSync(join(p.y, PENDING), JSON.stringify({
    at: Date.now(), who, why,
    ...(learned ? { learned } : {}),
    ...(only ? { only } : {}),
    ...(authorOnly ? { authorOnly: true } : {}),
    ...(mineOnly ? { mineOnly: true } : {}),
  }) + '\n');
}

/** Take the notes left in Y (claimed by rename so a note written meanwhile is never lost). */
function claimPending(p) {
  const f = join(p.y, PENDING); if (!existsSync(f)) return null;
  const claimed = join(p.y, `.xyz-pending.${process.pid}.${Date.now()}`);
  try { renameSync(f, claimed); } catch { return null; }
  const notes = readFileSync(claimed, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return { notes, done: () => { try { unlinkSync(claimed); } catch {} }, giveBack: () => { try { appendFileSync(f, notes.map(n => JSON.stringify(n)).join('\n') + '\n'); unlinkSync(claimed); } catch {} } };
}

/** Snapshot Y with a receipt. Returns null when nothing changed (unless force, e.g. adopt/convert).
 *  only: keep just these paths (everything else stays as the last snapshot had it, still unsaved).
 *  authorOnly: in a busy Y, keep only files signed by `who` (or unsigned), leaving others' signed files unsaved.
 *  mineOnly: strict signed-only mode — keep only files explicitly signed by `who`, leaving both foreign and unsigned files unsaved.
 *  settleMs: for auto saves, skip files (and their signer's whole group) modified within the last `settleMs` ms so active edits aren't sliced in half.
 *  report: optional object populated with `{ foreign: [{ file, by }], unsigned, unsignedFiles }` under the Z lock. */
export function save(p, { why = '', who = 'agent', kind = 'save', title = null, force = false, note = null, extra = {}, only = null, authorOnly = false, mineOnly = false, settleMs = 0, settleDefaulted = false, report = null } = {}) {
  return withLock(p.z, () => {
    let pendingLast = null;
    const pending = kind === 'auto' ? claimPending(p) : null;
    if (pending) {
      for (const x of pending.notes) if (x.learned) { try { learn(p, x.learned, x.who || 'agent'); } catch {} }
      const saves = pending.notes.filter(x => x.why);
      if (saves.length) {
        const pendingNote = 'Kept by the auto-saver from a note the agent left in Y (its sandbox could not write Z).';
        try {
          if (saves.every(x => !x.only && !x.authorOnly && !x.mineOnly)) {
            const whos = [...new Set(saves.map(x => x.who || 'agent'))];
            const r = save(p, { why: saves.map(x => x.why).join('; '), who: whos.join(' + '), kind: 'save', force: true, note: pendingNote });
            pending.done(); return r;
          }
          for (const x of saves) {
            const r = save(p, {
              why: x.why, who: x.who || 'agent', kind: 'save',
              only: x.only ?? null, authorOnly: Boolean(x.authorOnly && !x.only && !x.mineOnly),
              mineOnly: Boolean(x.mineOnly && !x.only),
              force: !x.only && !x.authorOnly && !x.mineOnly, note: pendingNote,
            });
            if (r) pendingLast = r;
          }
          pending.done();
        } catch (e) { pending.giveBack(); throw e; }
      } else {
        pending.done();
      }
    }
    let heldEmptyFiles = []; // new 0-byte files this auto-save held back for their bytes
    let c = changesNow(p);
    const namedIn = only?.length ? nameIn(p, c.files, only) : [];
    if (namedIn.length) c = changesNow(p);
    const dirty = [...c.added, ...c.changed, ...c.removed];
    if (kind === 'auto' && !only && !force) {
      const now = Date.now();
      const isHot = rel => {
        // A defaulted window guards only new empty files; an explicit settle keeps its wider meaning
        // (every hot edit waits), so a deliberate --settle=60s still holds a whole author's group back.
        if (!(settleMs > 0) || settleDefaulted) return false;
        const f = c.files[rel];
        return Boolean(f && !f.link && typeof f.mtimeMs === 'number' && (now - f.mtimeMs) < settleMs);
      };
      // A file created a moment ago and still 0 bytes may be mid-write: sealing it as a clean auto-save
      // would let the receipt claim content that is not there yet. Hold it back and say so.
      const addedNow = new Set(c.added);
      const isEmptyNew = rel => {
        if (!(settleMs > 0)) return false;
        const f = c.files[rel];
        return Boolean(f && !f.link && addedNow.has(rel) && f.hash === EMPTY_HASH
          && typeof f.mtimeMs === 'number' && (now - f.mtimeMs) < settleMs);
      };
      const heldEmpty = new Set();
      const hold = rels => {
        for (const rel of rels) if (isEmptyNew(rel)) heldEmpty.add(rel);
        heldEmptyFiles = [...heldEmpty].sort();
        if (report && heldEmpty.size) report.deferredEmpty = heldEmptyFiles;
      };
      // one receipt per agent, by who last edited each file, so one agent's work can be undone alone
      const writers = lastWriters(p.z, c.last?.at ?? 0, dirty, c.files), groups = new Map();
      for (const rel of dirty) { const w = writers.get(rel); if (w) groups.set(w, [...(groups.get(w) ?? []), rel]); }
      if (groups.size) {
        let last = pendingLast;
        const keptAuthors = [];
        for (const [w, rels] of groups) {
          if (rels.some(isHot)) continue; // keep an active author's group atomic until edits settle
          hold(rels);
          const keep = rels.filter(rel => !heldEmpty.has(rel));
          if (!keep.length) continue; // a brand-new empty file waits for its bytes
          const r = save(p, { kind: 'auto', who: w, only: keep, title: `Saved by itself: ${w}'s ${keep.length} file${keep.length === 1 ? '' : 's'}` });
          if (r) { last = r; keptAuthors.push(w); }
        }
        const rest = dirty.filter(r => !writers.has(r));
        if (!rest.length || rest.some(isHot)) return last;
        hold(rest);
        const restKeep = rest.filter(rel => !heldEmpty.has(rel));
        if (!restKeep.length) return last;
        // Saying which work was signed keeps this receipt honest: its unsigned files are here for safety, not because
        // the watcher wrote them, and the next agent can see whose receipts to look for instead.
        const apart = [...groups.keys()];
        const restNote = `Signed work kept apart: ${apart.join(', ')}. ${restKeep.length} file${restKeep.length === 1 ? '' : 's'} carried no edit-hook signature, so they are kept with ${who} — sign edits per agent (xyz touch --hook --who <name>) to keep each agent's work undoable alone.`;
        return save(p, { kind: 'auto', who, only: restKeep, note: restNote }) ?? last;
      }
      if (settleMs > 0 && dirty.some(isHot)) return pendingLast;
      hold(dirty);
      if (heldEmpty.size) {
        const keep = dirty.filter(rel => !heldEmpty.has(rel));
        if (!keep.length) return pendingLast;
        only = keep;
      }
    }
    if (!only && !force && (authorOnly || mineOnly || report)) {
      const writers = lastWriters(p.z, c.last?.at ?? 0, dirty, c.files);
      const foreign = dirty.filter(rel => writers.has(rel) && !sameAuthor(writers.get(rel), who)).map(rel => ({ file: rel, by: writers.get(rel) }));
      const foreignSet = new Set(foreign.map(x => x.file));
      const unsignedFiles = dirty.filter(rel => !writers.has(rel));
      const mine = mineOnly
        ? dirty.filter(rel => writers.has(rel) && sameAuthor(writers.get(rel), who))
        : dirty.filter(rel => !foreignSet.has(rel));
      if (report) {
        report.foreign = foreign;
        report.unsigned = authorOnly ? unsignedFiles.length : 0;
        report.unsignedFiles = (authorOnly || mineOnly) ? unsignedFiles : [];
      }
      if (authorOnly || mineOnly) only = mine;
    }
    let files = c.files, d = c;
    if (only) {
      const want = [...new Set(only.filter(nameable).map(r => normalize(String(r))))]; files = { ...(c.last?.files ?? {}) };
      // A name is a file or a whole folder: a folder keeps everything the scan can see inside it, and a name
      // that is gone takes whatever the last snapshot held under it out too.
      for (const rel of want) {
        if (rel in c.files) { files[rel] = c.files[rel]; continue; }
        const kids = Object.keys(c.files).filter(r => r.startsWith(rel + '/'));
        if (kids.length) { for (const k of kids) files[k] = c.files[k]; continue; }
        delete files[rel];
        for (const k of Object.keys(files)) if (k.startsWith(rel + '/')) delete files[k];
      }
      d = diff(c.last?.files ?? {}, files);
    }
    const n = d.added.length + d.removed.length + d.changed.length;
    if (!n && !force) return pendingLast;
    // Read the kept bytes back before the snapshot claims them: a receipt is a promise about content,
    // not just about paths. A blob that cannot be read back stops the save loudly instead of sealing.
    const v = verifyContent(p.z, files, [...d.added, ...d.changed]);
    if (!v.verified) throw new Error(`cannot verify what would be kept — ${v.unverified.map(u => `${u.file}: ${u.error}`).join('; ')}. Nothing was saved; Y is untouched.`);
    if (report && v.empty.length) report.empty = v.empty;
    const at = Date.now();
    const snapshot = writeSnapshot(p.z, files, at);
    return writeReceipt(p.z, {
      id: nextId(p.z), kind, who, at, title: title ?? titleFor(kind, why, n), why: why || null,
      snapshot, before: c.last?.id ?? null, added: d.added, removed: d.removed, changed: d.changed,
      content_verified: v.verified, contentBytes: v.contentBytes,
      ...(v.empty.length ? { empty: true, emptyFiles: v.empty } : {}),
      ...(v.links.length ? { links: v.links } : {}),
      ...(heldEmptyFiles.length ? { deferredEmpty: heldEmptyFiles } : {}),
      unreadable: c.unreadable.length ? c.unreadable : undefined, note: note ?? undefined, ...extra,
      ...(namedIn.length ? { named: namedIn } : {}),
    });
  });
}

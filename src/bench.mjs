// The bench: a hot counter between the lanes working at the same time and the one project chat that runs in
// turns. A lane drops a report, the chat reads it, and a few finished turns later it is swept away. Nothing here
// is meant to last — anything worth keeping gets `xyz bench promote` into Z, like a receipt.
//
// Deliberately lock-free, because many lanes drop and grab at once while the chat only ever reads and ticks:
// there is no shared manifest to overwrite. Each item is one file in .xyz/bench/active/, published from
// .xyz/bench/staging/ with link() (which refuses instead of clobbering a file another lane just made) and
// updated by writing a fresh temp file and renaming over it, so a reader sees the old item or the new one,
// never a half-written one. staging/, active/ and swept/ sit on the same mount, so every rename stays atomic.
import { existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { withLock } from './lock.mjs';
import { nextId, writeReceipt } from './receipts.mjs';
import { sameAuthor } from './save.mjs';

export const BENCH_DEFAULTS = { targeted_ttl_beats: 6, team_ttl_beats: 5, post_grab_ttl_beats: 2, swept_limit: 15 };
const MAX_BODY = 8 << 20; // a bench note is a report, not an archive: bigger than this belongs in Z
// no i/l/o/1/0, so a slot read out of a terminal or a chat transcript still types back in right
const ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
const randSlot = () => Array.from(randomBytes(3), b => ALPHA[b % ALPHA.length]).join('');

/** How long things stay on the counter (xyz.json "bench" overrides, per project). */
export function benchConfig(p) {
  const b = p.config?.bench ?? {}, out = {};
  for (const [k, v] of Object.entries(BENCH_DEFAULTS)) {
    const n = Number(b[k]);
    out[k] = Number.isFinite(n) && n >= 0 ? n : v;
  }
  return out;
}

export const benchRoot = p => join(p.home, '.xyz', 'bench');
const parts = p => ({ staging: join(benchRoot(p), 'staging'), active: join(benchRoot(p), 'active'), swept: join(benchRoot(p), 'swept') });
const ensure = p => { const d = parts(p); for (const dir of Object.values(d)) mkdirSync(dir, { recursive: true }); return d; };

const names = dir => { try { return readdirSync(dir).filter(n => n.endsWith('.md')).sort(); } catch { return []; } };
const slotOf = f => f.replace(/^.*?-/, '').replace(/\.md$/, '');
const fileName = (at, slot) => `${at}-${slot}.md`;
const ago = at => { const s = (Date.now() - at) / 1000; return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`; };
const oneLine = (s, n = 120) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const clean = (s, n = 60) => oneLine(s, n).replace(/[[\]",]/g, '').trim(); // names and lanes go in a `[a, b]` list
const isText = buf => !buf.subarray(0, 8000).includes(0);

// ---- the frontmatter envelope -------------------------------------------------------------------------------------------
const KEYS = ['slot', 'title', 'from', 'lane', 'for', 'created_at', 'ttl_beats', 'read_by', 'pinned', 'announced'];

function render(meta, body) {
  const m = { ...meta };
  const head = [...KEYS.filter(k => m[k] !== undefined), ...Object.keys(m).filter(k => !KEYS.includes(k))]
    .map(k => {
      const v = m[k];
      if (k === 'read_by') return `read_by: [${(v ?? []).map(x => clean(x, 40)).filter(Boolean).join(', ')}]`;
      if (typeof v === 'boolean') return `${k}: ${v}`;
      return `${k}: ${oneLine(v, k === 'created_at' ? 40 : 240)}`;
    });
  return `---\n${head.join('\n')}\n---\n${body}`;
}

/** Read an item. A file with no envelope (dropped by hand) still shows up: its body is everything. */
function parse(raw, slot = null) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: { slot: slot ?? '?', title: 'bench note', read_by: [], pinned: false, announced: false }, body: raw };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([a-z_]+):\s?(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv;
    if (k === 'read_by') meta[k] = v.replace(/^\[|\]$/g, '').split(',').map(x => x.trim()).filter(Boolean);
    else if (k === 'pinned' || k === 'announced') meta[k] = v === 'true';
    else if (k === 'ttl_beats') meta[k] = Number(v) || 0;
    else meta[k] = v;
  }
  meta.read_by ??= [];
  return { meta, body: raw.slice(m[0].length) };
}

const isoZ = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ---- where things are ---------------------------------------------------------------------------------------------------
/** One item as it is on disk right now, or null if it just went. */
function readAt(path, slot) {
  let raw; try { raw = readFileSync(path, 'utf8'); } catch { return null; }
  return { name: basename(path), path, ...parse(raw, slot ?? slotOf(path)) };
}

/** Find a slot in active/: { name, path, meta, body } or null. */
export function findItem(p, slot) {
  const d = parts(p), want = clean(slot, 20).toLowerCase();
  if (!want) return null;
  for (const n of names(d.active)) {
    if (n.toLowerCase() === want || slotOf(n).toLowerCase() === want || n.toLowerCase().startsWith(want)) {
      const it = readAt(join(d.active, n), slotOf(n));
      if (it) return it; // gone between the listing and the read: keep looking
    }
  }
  return null;
}

/** The slots that are gone, so a late grab can say so instead of claiming the item never existed. */
const sweptHas = (p, slot) => names(parts(p).swept).some(n => slotOf(n).toLowerCase() === clean(slot, 20).toLowerCase());

function needItem(p, slot) {
  const it = findItem(p, slot);
  if (it) return it;
  throw new Error(sweptHas(p, slot)
    ? `slot ${slot} is off the bench already — it was swept or promoted (its file is in .xyz/bench/swept/)`
    : `nothing on the bench in slot ${slot}; see what is there: xyz bench hud`);
}

/** Write an item back: staging first, then one rename over its own name. */
function putItem(p, it, meta, body) {
  const d = parts(p), next = { ...it.meta, ...meta };
  const t = join(d.staging, `tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  writeStaged(t, render(next, body ?? it.body));
  try { renameSync(t, it.path); } catch (e) { try { unlinkSync(t); } catch {} throw e; }
  return { ...it, meta: next };
}

function writeStaged(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  const fd = openSync(path, 'w', 0o666);
  try { const buf = Buffer.from(text); let off = 0; while (off < buf.length) off += writeSync(fd, buf, off); fsyncSync(fd); }
  finally { closeSync(fd); }
  return path;
}

// ---- verbs --------------------------------------------------------------------------------------------------------------
/** Put something on the counter. Never overwrites: a taken slot id simply tries again. */
export function dropItem(p, { body, title, from = null, lane = null, target = 'team', ttl = null, pin = false, at = Date.now() }) {
  const cfg = benchConfig(p), d = ensure(p);
  const text = typeof body === 'string' ? body : Buffer.isBuffer(body) ? (isText(body) ? body.toString('utf8') : null) : String(body ?? '');
  if (text === null) throw new Error('the bench holds text for now — put the binary in Z (or leave it in Y) and drop a note saying where it is');
  if (Buffer.byteLength(text) > MAX_BODY) throw new Error(`that is ${(Buffer.byteLength(text) / 1048576).toFixed(1)} MB; the bench is for reports, not archives (keep the file and drop a note pointing at it)`);
  const forWhom = clean(target || 'team', 40) || 'team';
  const given = ttl !== null && ttl !== undefined && Number.isFinite(Number(ttl)) && Number(ttl) >= 0 ? Number(ttl) : null;
  const beats = given ?? (forWhom === 'team' ? cfg.team_ttl_beats : cfg.targeted_ttl_beats);
  const meta = {
    slot: null, title: oneLine(title, 200), created_at: isoZ(at), ttl_beats: beats,
    read_by: [], pinned: !!pin, announced: false,
    ...(from ? { from: clean(from, 40) } : {}), ...(lane ? { lane: clean(lane, 60) } : {}), for: forWhom,
  };
  const have = new Set(names(d.active).map(slotOf).map(s => s.toLowerCase()));
  for (let tries = 0; tries < 400; tries++) {
    const slot = randSlot();
    if (have.has(slot)) continue;
    const to = join(d.active, fileName(at, slot));
    if (existsSync(to)) continue;
    const tmp = writeStaged(join(d.staging, `tmp-${process.pid}-${randomBytes(4).toString('hex')}`), render({ ...meta, slot }, text));
    try {
      try { linkSync(tmp, to); } catch (e) { if (e.code === 'EEXIST') continue; throw e; } // another lane won this name
      return { slot, file: to, meta: { ...meta, slot }, ttl_beats: beats, pinned: !!pin };
    } finally {
      try { unlinkSync(tmp); } catch {} // the item keeps its own copy of the bytes
    }
  }
  throw new Error(`every slot id I tried was already on the bench (${names(d.active).length} items); sweep some with xyz bench tick, or drop with a --ttl of your own`);
}

/** Read an item off the counter, and start it running out faster if it was meant for the one who read it. */
export function grabItem(p, slot, { reader = null } = {}) {
  const cfg = benchConfig(p), it = needItem(p, slot), before = it.meta;
  const who = reader ? clean(reader, 40) : null;
  const first = (before.read_by ?? []).length === 0;
  const read_by = [...new Set([...(before.read_by ?? []), ...(who ? [who] : [])])];
  const change = { read_by };
  // A hand-off aimed at one agent starts running out as soon as that agent has it; a note for the whole team
  // keeps its full countdown so everyone else still gets a turn. --reader omitted means the reader is the one
  // it was written for. Pinned items keep the number they carry: ticks leave them alone anyway.
  const targeted = (before.for ?? 'team') !== 'team';
  const claimed = targeted && !before.pinned && (who ? sameAuthor(who, before.for) : first);
  if (claimed) {
    const beats = Math.max(0, Math.min(Number(before.ttl_beats) || 0, cfg.post_grab_ttl_beats));
    if (beats !== Number(before.ttl_beats)) change.ttl_beats = beats;
  }
  const done = putItem(p, it, change, it.body);
  return { ...done, decayed: change.ttl_beats !== undefined, first_read: first };
}

export function setPinned(p, slot, pinned) {
  const it = needItem(p, slot);
  return { ...putItem(p, it, { pinned }, it.body), meta: { ...it.meta, pinned } };
}

/** One beat of the clock: called when a project chat turn finishes, never by a lane's own tool loop. */
export function tickBench(p) {
  const d = parts(p), out = { beat: 0, left: [], swept: [], pruned: [] };
  for (const n of names(d.active)) {
    const path = join(d.active, n), slot = slotOf(n);
    const first = readAt(path, slot);
    if (!first) continue; // someone promoted or swept it this instant
    if (first.meta.pinned) { out.left.push(slot); continue; }
    out.beat++;
    // look once more before overwriting, so a lane that grabbed in between isn't undone
    const it = readAt(path, slot) ?? first;
    if (it.meta.pinned) { out.left.push(slot); continue; }
    const beats = (Number(it.meta.ttl_beats) || 0) - 1;
    if (beats > 0) { putItem(p, it, { ttl_beats: beats }, it.body); continue; }
    try { renameSync(path, join(d.swept, n)); out.swept.push(slot); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const kept = names(d.swept), limit = benchConfig(p).swept_limit;
  for (const n of kept.slice(0, Math.max(0, kept.length - limit))) {
    try { unlinkSync(join(d.swept, n)); out.pruned.push(slotOf(n)); } catch {}
  }
  return out;
}

/** Keep it for good: a receipt in Z holding the whole item, and the slot comes off the counter. */
export function promoteItem(p, slot, { note = null, who = 'agent' } = {}) {
  const d = parts(p), it = needItem(p, slot);
  const gone = join(d.swept, it.name);
  renameSync(it.path, gone); // claim the slot first, so two chats can't promote the same item twice
  try {
    const r = withLock(p.z, () => writeReceipt(p.z, {
      id: nextId(p.z), kind: 'bench', who, at: Date.now(),
      title: `Bench ${slotOf(it.name)} kept: ${oneLine(it.meta.title, 60) || it.name}`,
      why: note ? oneLine(note, 400) : `Promoted from the bench (dropped by ${it.meta.from ?? 'someone'} for ${it.meta.for ?? 'team'})`,
      note: `From \`${it.name}\` on the bench.\n\n${render(it.meta, it.body).trimEnd()}`,
      bench: { slot: slotOf(it.name), title: it.meta.title, from: it.meta.from ?? null, lane: it.meta.lane ?? null, for: it.meta.for ?? 'team', created_at: it.meta.created_at ?? null, read_by: it.meta.read_by ?? [], file: it.name },
    }));
    return { slot: slotOf(it.name), receipt: r.id, file: r.file, swept: gone };
  } catch (e) {
    try { renameSync(gone, it.path); } catch {} // the item is still on the bench; say so rather than lose it
    throw e;
  }
}

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

/** Is this item new for the one looking? Never announced, or not yet read by them. */
const isNew = (m, viewer) => !m.announced || Boolean(viewer && !(m.read_by ?? []).some(x => sameAuthor(x, viewer)));

function hudRow(it, viewer) {
  const m = it.meta, beats = Number(m.ttl_beats) || 0;
  const ttl = m.pinned ? 'pinned' : `${beats} beat${beats === 1 ? '' : 's'}`;
  const tail = (m.read_by ?? []).length ? `(read by: ${m.read_by.join(', ')})` : '(unread)';
  return `* ${isNew(m, viewer) ? 'NEW ' : ''}slot:${m.slot} | ${clip(m.title, 60)} | from: ${m.from ?? '-'}${m.lane ? ` (lane:${m.lane})` : ''} -> for: ${m.for ?? 'team'} | ttl: ${ttl} ${tail}`;
}

/** The manifest to inject into a turn: nothing at all when the counter is clear, so a clear bench costs no tokens. */
export function benchHud(p, { viewer = null, markAnnounced = false, max = 0 } = {}) {
  const d = parts(p);
  // newest first: what a lane put down last is what the chat needs to see; the name is <created ms>-<slot>
  const items = names(d.active).map(n => readAt(join(d.active, n), slotOf(n))).filter(Boolean)
    .sort((a, b) => b.name.localeCompare(a.name));
  if (!items.length) return { lines: [], items: [], fresh: 0 };
  const fresh = items.filter(it => isNew(it.meta, viewer));
  const L = [`[BENCH - ${items.length} item${items.length === 1 ? '' : 's'} on counter]`];
  if (fresh.length) L.push(`[NEW ON BENCH] ${fresh.length} item${fresh.length === 1 ? '' : 's'} fresh from the lanes: ${clip(fresh.map(it => it.meta.slot).join(', '), 120)} — xyz bench grab <slot> to read, xyz bench promote <slot> to keep in Z`);
  const shown = max > 0 ? items.slice(0, max) : items;
  for (const it of shown) L.push(hudRow(it, viewer));
  if (shown.length < items.length) L.push(`* … ${items.length - shown.length} more (xyz bench hud)`);
  if (markAnnounced) {
    // only after the text is built: the next turn should not be shown again what this one already was
    for (const it of items) { if (it.meta.announced) continue; try { putItem(p, it, { announced: true }, it.body); } catch {} }
  }
  return { lines: L, items, fresh: fresh.length };
}

// ---- the command --------------------------------------------------------------------------------------------------------
export function benchCli({ cmd, rest, flags, who, out, fail, here }) {
  const [verb = 'hud', ...args] = rest;
  const p = flags.project ? here(flags.project) : here(null);
  const cfg = benchConfig(p);
  const slotLine = it => `slot ${it.meta.slot}  "${clip(it.meta.title, 70)}"  ${it.meta.from ?? '-'}${it.meta.lane ? ` (lane ${it.meta.lane})` : ''} -> ${it.meta.for ?? 'team'}  · ${it.meta.pinned ? 'pinned' : `${it.meta.ttl_beats} beat${it.meta.ttl_beats === 1 ? '' : 's'}`}  · ${ago(Date.parse(it.meta.created_at) || Date.now())}`;

  switch (verb) {
    case 'drop': {
      let body = null, title = flags.title ?? null;
      const src = args[0];
      if (src) {
        const f = resolve(src);
        let buf; try { buf = readFileSync(f); } catch (e) { fail(`can't read ${src}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); }
        if (!isText(buf)) fail(`${src} is not text; the bench holds reports for now — keep the file and drop a note saying where it is`);
        body = buf.toString('utf8');
        title ||= basename(f);
      } else if (typeof flags.body === 'string') body = flags.body;
      else if (!process.stdin.isTTY) { try { body = readFileSync(0, 'utf8'); } catch { body = ''; } }
      if (body === null || !body.trim()) fail('what to drop? xyz bench drop <file> · echo "…" | xyz bench drop · xyz bench drop --body "…"');
      if (!title) title = oneLine(body.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#')) ?? '', 60) || `note ${new Date().toISOString().slice(11, 16)}`;
      const r = dropItem(p, {
        body, title, from: flags.from ?? who, lane: flags.lane ?? null,
        target: flags.for ?? 'team', ttl: flags.ttl ?? null, pin: !!flags.pin,
      });
      return out({ slot: r.slot, title: r.meta.title, from: r.meta.from, lane: r.meta.lane ?? null, for: r.meta.for, ttl_beats: r.ttl_beats, pinned: r.pinned, file: r.file },
        `On the bench: ${r.slot}  "${clip(r.meta.title, 70)}"  ${r.meta.from ?? '-'}${r.meta.lane ? ` (lane ${r.meta.lane})` : ''} -> ${r.meta.for}  · ${r.pinned ? 'pinned, so it waits' : `${r.ttl_beats} beats (off the counter after that many finished chat turns)`}\n  Read it: xyz bench grab ${r.slot}`);
    }
    case 'grab': {
      if (!args[0]) fail('which slot? xyz bench grab b7f [--reader <you>]');
      const r = grabItem(p, args[0], { reader: flags.reader ?? (flags.from ?? null) });
      if (flags.json) return out({ slot: r.meta.slot, meta: r.meta, body: r.body, decayed: r.decayed, first_read: r.first_read });
      const L = [`--- bench ${r.meta.slot}: ${clip(r.meta.title, 200)}`];
      for (const [k, v] of Object.entries(r.meta)) if (k !== 'read_by' && k !== 'slot') L.push(`${k}: ${Array.isArray(v) ? `[${v.join(', ')}]` : v}`);
      if ((r.meta.read_by ?? []).length) L.push(`read_by: [${r.meta.read_by.join(', ')}]`);
      L.push('---', '');
      return out({ slot: r.meta.slot, meta: r.meta, body: r.body, decayed: r.decayed, first_read: r.first_read }, L.join('\n') + r.body + (r.decayed ? `\n\n[its clock is now ${r.meta.ttl_beats} beats — a hand-off that has been read does not sit about]` : ''));
    }
    case 'hud': case 'list': case 'ls': {
      const h = benchHud(p, { viewer: flags.viewer ?? null, markAnnounced: !!flags['mark-announced'], max: Number(flags.max) || 0 });
      if (flags.json) return out({ items: h.items.map(it => it.meta), lines: h.lines, fresh: h.fresh });
      if (!h.lines.length) return; // a clear bench is worth exactly zero tokens
      console.log(h.lines.join('\n'));
      return;
    }
    case 'pin': case 'unpin': {
      if (!args[0]) fail(`which slot? xyz bench ${verb} b7f`);
      const r = setPinned(p, args[0], verb === 'pin');
      return out({ slot: r.meta.slot, pinned: verb === 'pin', meta: r.meta }, `${slotLine(r)}  · ${verb === 'pin' ? 'pinned: ticks leave it alone' : 'unpinned: it runs out with the rest'}`);
    }
    case 'promote': {
      if (!args[0]) fail('which slot? xyz bench promote b7f [--note "why it matters"]');
      const r = promoteItem(p, args[0], { note: flags.note ?? null, who });
      return out(r, `Kept in Z: ${r.receipt}\n  ${r.file}\n  (slot ${r.slot} came off the counter; its last state is .xyz/bench/swept/${basename(r.swept)})`);
    }
    case 'tick': {
      const r = tickBench(p);
      return out({ ...r, swept_limit: cfg.swept_limit }, `${r.beat} item${r.beat === 1 ? '' : 's'} one beat older` +
        (r.swept.length ? ` · swept: ${r.swept.join(', ')}` : '') + (r.left.length ? ` · pinned, untouched: ${r.left.join(', ')}` : '') +
        (r.pruned.length ? ` · forgot: ${r.pruned.join(', ')}` : ''));
    }
    case 'clear': { // not advertised: a quick way to empty the counter when a bench was used for a throwaway run
      if (!flags.yes) fail('this sweeps everything on the counter without a receipt. Add --yes.');
      const d = parts(p), r = { swept: [] };
      for (const n of names(d.active)) { try { renameSync(join(d.active, n), join(d.swept, n)); r.swept.push(slotOf(n)); } catch {} }
      const kept = names(d.swept);
      for (const n of kept.slice(0, Math.max(0, kept.length - cfg.swept_limit))) { try { unlinkSync(join(d.swept, n)); } catch {} }
      return out(r, `Swept ${r.swept.length} item${r.swept.length === 1 ? '' : 's'} off the counter (no receipt written)`);
    }
    default: fail(`no bench ${verb}. Try: drop · grab <slot> · hud · pin/unpin <slot> · promote <slot> · tick  (xyz help bench)`);
  }
}

export const BENCH_HELP = `xyz bench — a transient counter between lanes working at once and the project chat that runs in turns

  xyz bench drop <file>            put a report on the counter (or: --body "…", or pipe it on stdin)
                                   --title "…" (default: the filename) --from <agent> --lane <lane>
                                   --for <agent|team> (default team) --ttl <beats> --pin
  xyz bench grab <slot>            read one: its envelope and body  (--reader <you> records who has seen it)
  xyz bench hud                    the compact manifest to show an agent (empty output when the counter is clear)
                                   --viewer <agent> marks what they haven't read · --mark-announced for the chat runner
  xyz bench pin|unpin <slot>       a pinned item does not run out
  xyz bench promote <slot>         keep it for good: a receipt in Z, and the slot comes off (--note "why")
  xyz bench tick                   one beat: called when a project chat turn finishes, never from a lane

State lives in <project home>/.xyz/bench/: staging/ (writes), active/ (the counter), swept/ (recently gone, up to
swept_limit files). Every item is its own file, so lanes never queue behind each other; nothing is a manifest.

xyz.json decides how long things stay (all optional):
  "bench": { "targeted_ttl_beats": 6, "team_ttl_beats": 5, "post_grab_ttl_beats": 2, "swept_limit": 15 }

A note aimed at one agent drops to post_grab_ttl_beats once that agent has read it; a note for the team keeps its
countdown so everyone gets a turn. Every verb has --json; --project <name> reaches another project.`;

// Look at Y: which files are there now (skipping junk and runtime state), and what changed.
import { readdirSync, lstatSync, readFileSync, readlinkSync, existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { createHash } from 'node:crypto';
import { putBlob } from './store.mjs';

/** Content identity of a file map: same paths, content, modes and links give the same hash in Y, a lane,
 *  a check copy or a snapshot — mtimes and sizes are not part of it. A green whole-suite test records this
 *  for the tree it ran on, and promote compares it against the exact state it is about to ship. */
export function treeHash(files) {
  const lines = Object.keys(files).sort().map(rel => {
    const f = files[rel];
    return `${rel}\0${f.link !== undefined ? `l:${f.link}` : `b:${f.hash}`}\0${f.mode ?? 0}`;
  });
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** What no project has in its memory: dependencies, caches, runtime state and XYZ's own working files.
 *  A project can name any of these back in, by path (`xyz save --only <path>`) or by pattern (`skip: ["!*.log"]`). */
export const DEFAULT_SKIP = ['node_modules', '.git', '.venv', 'venv', '__pycache__', '*.pyc', '.tmp', '*.sqlite', '*.sqlite-*', '*.sqlite3', '*.sqlite3-*', '*.db', '*.db-*', '*-journal', '*.duckdb', '*.duckdb.wal', '*.mdb', '*.ldb', '*.pid', '*.log', '.remember', '.cyclops', '.xyz', '.xyz-pending.jsonl', '.xyz-pending.*', '.DS_Store'];

/** Glob to regex: * within a segment, ? one char, ** across folders. */
function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

/** Rules from patterns (skip list or .gitignore lines), relative to folder `base` ('' = top of Y). */
export function makeRules(lines, base = '') {
  const rules = [];
  for (let l of lines) {
    l = String(l).replace(/\s+$/, ''); if (!l || l.startsWith('#')) continue;
    const neg = l.startsWith('!'); if (neg) l = l.slice(1);
    const dirOnly = l.endsWith('/'); l = l.replace(/\/+$/, '');
    if (!l) continue;
    const anchored = l.replace(/^\*\*\//, '').includes('/') || l.startsWith('/');
    l = l.replace(/^\//, '');
    rules.push({ base, neg, dirOnly, anchored, re: globToRe(anchored ? l : l.replace(/^\*\*\//, '')) });
  }
  return rules;
}

const gitignoreRules = (y, rel) => {
  const f = join(y, rel, '.gitignore');
  try { return existsSync(f) ? makeRules(readFileSync(f, 'utf8').split('\n'), rel) : []; } catch { return []; }
};

/** A project's own mark is a small file; a folder called .xyz (its bench) is another checkout's nothing. */
const isMark = f => { try { return lstatSync(f).isFile(); } catch { return false; } };

/** Is this path skipped? Rules are checked in order and the last one that matches wins (like git). */
export function skipped(rules, rel, isDir) {
  let out = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.base && !rel.startsWith(r.base + '/')) continue;
    const sub = r.base ? rel.slice(r.base.length + 1) : rel;
    if (r.anchored ? r.re.test(sub) : r.re.test(sub.split('/').at(-1))) out = !r.neg;
  }
  return out;
}

/** Returns skip(relPath, isDir) for the skip list plus Y's top .gitignore (sub-folder ones are added by scan). */
export function loadSkip(y, skip = []) {
  const rules = [...makeRules(skip), ...gitignoreRules(y, '')];
  return (rel, isDir) => skipped(rules, rel, isDir);
}

/** Paths naming in would break XYZ, another tool's own state, or reach outside Y — `--only` cannot get them. */
const NEVER_NAMED = ['.git', '.xyz', '..'];
export const nameable = rel => {
  const segs = normalize(String(rel)).split('/').filter(s => s && s !== '.');
  return segs.length > 0 && !segs.some(s => NEVER_NAMED.includes(s) || s.startsWith('.xyz-pending'));
};

/** Skip rules that name a recorded path back in: open each folder above it that the base list hides, keep the
 *  rest of that folder closed, then take the path (a folder, written with a trailing `/`, names what is inside).
 *  Ordered so a broader rule never outranks a narrower one: depth first, then re-opens after re-hides. */
export function keepRules(named, base) {
  const rules = makeRules(base);
  const hidden = (rel, isDir) => skipped(rules, rel, isDir);
  const out = [];
  for (const entry of named) {
    const isDir = entry.endsWith('/'), rel = normalize(String(entry)).replace(/\/+$/, '');
    if (!rel || rel === '.' || !nameable(rel)) continue;
    const parts = rel.split('/');
    let closed = false;
    for (let i = 1; i < parts.length; i++) {
      const a = parts.slice(0, i).join('/');
      if (closed || hidden(a, true)) { out.push(`!${a}/`, `${a}/*`); closed = true; }
    }
    out.push(isDir ? `!${rel}/` : `!${rel}`);
    if (isDir) out.push(`!${rel}/**`);
  }
  const rank = r => { const body = r.replace(/^!/, '').replace(/\/+$/, ''); return [body.split('/').length, r.startsWith('!') ? 1 : 0, r]; };
  return [...new Set(out)].sort((x, y) => { const a = rank(x), b = rank(y); return a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0); });
}

/** A project's skip list: the defaults, its own `skip`, then whatever it named in. `skipBase` is the first two,
 *  so naming something in later can be recomputed from settings alone. */
export function skipOf(c) {
  const skipBase = [...new Set([...DEFAULT_SKIP, ...(c.skip ?? [])])];
  return { skipBase, skip: [...skipBase, ...keepRules(c.named ?? [], skipBase)] };
}

/** Scan Y. Stores new content in Z. prev: last snapshot's files, reused when size+mtime match,
 *  and carried forward for anything that can't be read right now (so unreadable never looks removed). */
export function scan(y, z, { skip = [], prev = {}, skipFn = null } = {}) {
  const files = {}, unreadable = [];
  const keepPrev = rel => { for (const k of Object.keys(prev)) if (k === rel || k.startsWith(rel + '/')) files[k] = prev[k]; };
  const walk = (rel, rules) => {
    let names;
    try { names = readdirSync(rel ? join(y, rel) : y); } catch { if (rel) { unreadable.push(rel); keepPrev(rel); } return; }
    rules = [...rules, ...gitignoreRules(y, rel)];
    const isSkipped = skipFn ?? ((r, d) => skipped(rules, r, d));
    for (const name of names.sort()) {
      const r = rel ? `${rel}/${name}` : name, abs = join(y, r);
      let st; try { st = lstatSync(abs); } catch { unreadable.push(r); keepPrev(r); continue; }
      if (st.isDirectory()) {
        // another checkout or project living inside Y (e.g. an agent's git worktree) is its own thing
        if (!isSkipped(r, true) && !existsSync(join(abs, '.git')) && !isMark(join(abs, '.xyz'))) walk(r, rules);
        continue;
      }
      if (isSkipped(r, false)) continue;
      if (st.isSymbolicLink()) { try { files[r] = { link: readlinkSync(abs), mode: 0o777, size: 0, mtimeMs: st.mtimeMs }; } catch { unreadable.push(r); keepPrev(r); } continue; }
      if (!st.isFile()) continue;
      const mode = st.mode & 0o7777, p = prev[r];
      if (p && !p.link && p.size === st.size && p.mtimeMs === st.mtimeMs && p.mode === mode) { files[r] = p; continue; }
      try { files[r] = { hash: putBlob(z, readFileSync(abs)), size: st.size, mode, mtimeMs: st.mtimeMs }; }
      catch { unreadable.push(r); keepPrev(r); }
    }
  };
  walk('', makeRules(skip));
  return { files, unreadable };
}

const same = (a, b) => (a.link !== undefined || b.link !== undefined) ? a.link === b.link : (a.hash === b.hash && (a.mode ?? 0) === (b.mode ?? 0));

export function diff(a = {}, b = {}) {
  const added = [], removed = [], changed = [];
  for (const k of Object.keys(b)) { if (!(k in a)) added.push(k); else if (!same(a[k], b[k])) changed.push(k); }
  for (const k of Object.keys(a)) if (!(k in b)) removed.push(k);
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

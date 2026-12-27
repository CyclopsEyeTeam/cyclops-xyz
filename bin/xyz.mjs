#!/usr/bin/env node
// xyz — keep local work as X (live), Y (source) and Z (memory). Run `xyz help`.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, relative, normalize } from 'node:path';
import { resolveProject, adopt, newProject, allHomes, readConfig, openProject } from '../src/project.mjs';
import { save } from '../src/save.mjs';
import { nameable } from '../src/scan.mjs';
import { listReceipts, getReceipt, markdown } from '../src/receipts.mjs';
import { projectView, projectInfo, listView, listInfo } from '../src/view.mjs';

const COMMANDS = ['create', 'extract', 'pack', 'unpack', 'changed', 'diff', 'touch', 'arrive', 'map', 'lane', 'lanes', 'sync', 'land', 'drop', 'bench', 'new', 'adopt', 'convert', 'save', 'status', 'receipts', 'show', 'undo', 'try', 'test', 'promote', 'rollback', 'prune', 'list', 'watch', 'help'];
const HELP = `xyz — keep your work as X (live), Y (source) and Z (memory)

  xyz                      everything about the project you're in (or the list, if you're not in one)
  xyz <project>            everything about one project: xyz my-app · xyz --my-app · xyz app · xyz cyclops cli (words are fine)
  xyz arrive               the short arrival brief for an agent (map, notes, what is moving)   (--hook: silent outside projects)
  xyz map [project]        refresh and show the project's map, Z/MAP.md (the auto-saver keeps it fresh)
  xyz lane "why"           your own numbered copy of Y (L1, L2…) so agents never mix their work  (--saved: clean head · --live: live X)
  xyz sync                 inside a lane: pull latest saved Y into the lane (3-way merge) without landing
  xyz land ["why"]         inside a lane: merge it into Y in order, one receipt with only your files  (--keep · --dry-run)
  xyz lanes                the open lanes: who, what for, how much changed, file overlaps   (--all for closed ones too)
  xyz drop [L2] --yes      close a lane without landing (its last state stays in Z)
  xyz bench <verb>         the transient counter between lanes and the project chat: drop · grab · hud · pin · promote · tick   (xyz help bench)
  xyz extract [project]    X, Y and Z in one .zip (to ~/XYZ/exports/; --to <file|folder>, --with-live)
  xyz pack [--verify]      pack X, Y and Z into a single .xyz binary container (--out <file.xyz>, --verify seals after check)
  xyz unpack <file.xyz>    verify and restore a .xyz binary container into X, Y and Z folders (--to <dir>)
  xyz list                 every project, with its latest receipt
  xyz create <Name>        start a new project with X, Y and Z, kept in the library (~/XYZ)   (xyz new is the same;
                           --at <folder> to make it there)
                           --single: one folder made here that is X (live), with Y/ and Z/ inside it
  xyz adopt <folder>       bring a folder in where it is; it becomes Y
  xyz convert <folder>     bring a git folder in, keeping its story    (--dry-run to only look · --all [folder] · --include-online)
  xyz save "why"           keep how Y is now, with a receipt saying why   (--only a,b: just those files, and a file you name is kept even if skip covers it · --who <you> in a busy Y keeps only your own signed + unsigned files · --mine: only files explicitly signed by --who · --all: everything unsaved · --learned "<tip>" adds to the map)
  xyz touch <files> --who  sign edited files in Y for your agent (or --hook for PostToolUse stdin JSON)
  xyz receipts [n]         the latest receipts
  xyz show <receipt>       one receipt in full                         e.g. xyz show r-0042
  xyz diff [target] [file] unified line diff (unsaved Y, a lane, r-0042, or --live vs live X)
  xyz undo <receipt>       reverse just that change, keep everything after it   (--yes, --skip-changed)
  xyz try "<command>"      run a command on a copy of Y in RAM, then clean up  e.g. xyz try "node --test"
  xyz test [files]         run the project's tests side by side; files unchanged since they passed count from the buffer
                           (--changed: only tests affected by changed files · --full, --bail, --jobs N, --log FILE; see xyz help test)
                           (--remote: on another machine over SSH or a Boat, set in xyz.json tests.remote · --local: never remote)
  xyz promote              check Y, then make it the live version in X. When lanes hold work that isn't live yet it
                           lists them and asks which lanes to take — so nobody else's work rides along
                           (xyz promote L7 L9: only those lanes' work on top of live, open or landed
                            · xyz promote r-0042: that receipt's state · --saved: only what's kept, checked on that copy
                            · --yes: all of Y as it is, no asking · xyz promote inside a lane: that lane's work
                            · --dry-run: print the plan (lanes, files, check scope) and change nothing — --json gives JSON
                            · --check="<cmd>": run a targeted check · --no-check: skip the full check
                            · --full-check: run the whole suite, not only the tests affected by what changed
                            · --recheck: run the check even when a green xyz test already passed on exactly this tree)
                           In a script (or --json): --saved without a lane means only what is kept, same as --yes --saved;
                           --json with lanes waiting and nothing chosen prints the plan instead of failing.
                           A green whole-suite xyz test on exactly the content being promoted stands in for the check
                           when the check is that suite (a plain "xyz test ..." command, or tests.confirmsCheck: true in xyz.json).
                           When the check runs xyz test, it is scoped to the test files the change can affect (by recorded
                           footprint), unless a tests.core or tests.salt file changed or --full-check is given.
                           One check runs at a time per project; the others wait their turn and say who they wait for.
                           If live already moved on to include this work while waiting or checking, it says Already live instead of failing.
  xyz rollback             go back to the previous live version
  xyz prune [project]      remove old live versions in X/versions/, keeping latest + 2 behind (--all, --keep=3, --dry-run)
  xyz changed              every unsaved file in Y and who last edited it
  xyz watch                save every project that changed (the auto-saver runs this every 15 min; --settle=60s skips hot edits)
  xyz help                 this

Everywhere: --json for tools, --yes to never be asked, --who <name> to sign receipts, --wait to wait for a busy project (--wait=45m for at most that long).`;

// ---- arguments ----
const argv = process.argv.slice(2), flags = {}, pos = [];
const VALUE_FLAGS = new Set(['who', 'at', 'learned', 'to', 'jobs', 'log', 'max-age-hours', 'only', 'check', 'out', 'title', 'from', 'lane', 'for', 'ttl', 'body', 'reader', 'note', 'viewer', 'project', 'max', 'settle']);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--') && a.length > 2) { const [k, v] = a.slice(2).split(/=(.*)/s); if (v !== undefined) flags[k] = v; else if (VALUE_FLAGS.has(k)) flags[k] = argv[++i]; else flags[k] = true; }
  else pos.push(a);
}
const KNOWN = new Set(['to', 'with-live', 'saved', 'wait', 'keep', 'learned', 'hook', 'json', 'yes', 'who', 'at', 'all', 'dry-run', 'include-online', 'skip-changed', 'help', 'full', 'bail', 'jobs', 'log', 'max-age-hours', 'no-wait', 'remote', 'local', 'single', 'no-check', 'skip-check', 'recheck', 'full-check', 'live', 'only', 'mine', 'settle', 'check', 'changed', 'verify', 'no-verify', 'out', 'title', 'from', 'lane', 'for', 'ttl', 'body', 'reader', 'note', 'viewer', 'project', 'max', 'pin', 'mark-announced']);
const who = () => flags.who || process.env.XYZ_WHO || (process.stdin.isTTY ? 'owner' : 'agent');
const out = (obj, text) => console.log(flags.json ? JSON.stringify(obj, null, 2) : text);
const fail = msg => { console.error(`xyz: ${msg}`); process.exit(1); };

/** A project name given as one or more words ("cyclops cli"), or null. */
const named = (words) => words.join(' ').trim() || null;

function here(query) {
  const p = resolveProject(query);
  if (!p) fail(query ? `no project called "${query}". See them all with: xyz list` : `you're not inside an XYZ project. Go into one, or name it: xyz <project>`);
  return p;
}

function didYouMean(word) {
  const d = (a, b) => { const m = Array.from({ length: a.length + 1 }, (_, i) => [i]); for (let j = 1; j <= b.length; j++) m[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return m[a.length][b.length]; };
  const names = [...COMMANDS, ...allHomes().map(h => readConfig(h).name)];
  return names.map(n => [n, d(word.toLowerCase(), n.toLowerCase())]).sort((a, b) => a[1] - b[1]).filter(x => x[1] <= 3).slice(0, 2).map(x => x[0]);
}

async function main() {
  // The real home and XDG folders, remembered before any isolated check/test env redirects them: a promote check or a
  // test file runs with its own XDG homes, and the boat CLI (signed in at ~/.config/ascii/boat) must still find them.
  for (const k of ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    if (process.env[`XYZ_ORIG_${k}`] === undefined) process.env[`XYZ_ORIG_${k}`] = process.env[k] ?? '';
  }
  process.env.XYZ_LOCK_WHO ||= flags.who || process.env.XYZ_WHO || '';
  process.env.XYZ_LOCK_CMD = argv.join(' ').slice(0, 120);
  if (flags.wait) {
    // --wait: wait as long as the holder is alive (a dead holder's lock is cleared anyway); --wait=45m: at most that long
    const m = String(flags.wait).match(/^(\d+(?:\.\d+)?)\s*(s|m|h)?$/);
    if (flags.wait !== true && !m) fail(`--wait takes a time like --wait=45m, --wait=2h or --wait=90s`);
    process.env.XYZ_LOCK_WAIT_MS = String(m ? Number(m[1]) * { s: 1e3, m: 6e4, h: 3.6e6 }[m[2] ?? 'm'] : 24 * 3.6e6);
  }
  // `xyz --my-app`: an unknown --flag with no command is a project name
  const loose = Object.keys(flags).filter(k => !KNOWN.has(k));
  let [cmd, ...rest] = pos;
  if (!cmd && loose.length === 1) { cmd = loose[0]; delete flags[loose[0]]; }
  if (flags.help) cmd = 'help';

  if (['save', 'promote', 'rollback', 'undo', 'try', 'receipts', 'show', 'diff'].includes(cmd)) {
    const { laneHere, checkpoint } = await import('../src/lane.mjs');
    const L = laneHere();
    if (L && L.lane.status !== 'open' && ['save', 'promote', 'rollback', 'undo', 'try'].includes(cmd)) fail(`lane ${L.lane.id} is already ${L.lane.status}${L.lane.receipt ? ` (${L.lane.receipt})` : ''}; this folder was only left because a shell was in it. Work in Y: cd ${L.p.y}`);
    if (L && cmd === 'diff') {
      const { diffCli } = await import('../src/diff.mjs'); return diffCli({ p: L.p, rest, flags, out, fail, inLane: L });
    }
    if (L && cmd === 'save') {
      const why = rest.join(' ').trim(), n = checkpoint(L.p, L.lane, why || null);
      return out({ lane: L.lane.id, changed: n }, `Kept lane ${L.lane.id} in Z: ${n} file${n === 1 ? '' : 's'} changed from where it started.\n  When it's done: xyz land`);
    }
    if (L && cmd === 'promote') {
      // inside a lane: X = what's live + only this lane's work, checked on that copy
      if (rest[0] || flags.saved) fail(`inside lane ${L.lane.id}, xyz promote makes this lane's work live; run other promotes from Y`);
      const { promoteCli } = await import('../src/live.mjs'); return promoteCli({ p: L.p, rest, flags, who: who(), out, fail, lane: L.lane });
    }
    if (L && ['rollback', 'undo', 'try'].includes(cmd)) fail(`you're in lane ${L.lane.id}: land it first (xyz land), then ${cmd} from Y`);
  }
  switch (cmd) {
    case undefined: case 'status': {
      const p = resolveProject(named(rest));
      if (!p) return out(listInfo(), listView());
      return out(projectInfo(p), projectView(p));
    }
    case 'help': {
      if (rest[0] === 'test') { const { fileURLToPath } = await import('node:url'); return console.log(readFileSync(fileURLToPath(new URL('../src/test.mjs', import.meta.url)), 'utf8').split('\nimport ')[0].replace(/^\/\/ ?/gm, '')); }
      if (rest[0] === 'bench') { const { BENCH_HELP } = await import('../src/bench.mjs'); return console.log(BENCH_HELP); }
      return console.log(HELP);
    }
    case 'bench': { const { benchCli } = await import('../src/bench.mjs'); return benchCli({ rest, flags, who: who(), out, fail, here }); }
    case 'extract': { const { extractCli } = await import('../src/extract.mjs'); return extractCli({ p: here(named(rest)), flags, out }); }
    case 'pack': { const { packCli } = await import('../src/xyz-archive.mjs'); return packCli({ p: here(named(rest)), flags, out, fail }); }
    case 'unpack': { const { unpackCli } = await import('../src/xyz-archive.mjs'); return unpackCli({ rest, flags, out, fail }); }
    case 'changed': {
      const p = here(named(rest)), { changesNow, lastWriters } = await import('../src/save.mjs');
      const c = changesNow(p), dirty = [...c.changed, ...c.added, ...c.removed], w = lastWriters(p.z, c.last?.at ?? 0, dirty, c.files);
      const compared = c.last?.id ?? null;
      const rows = [...c.changed.map(f => ['~', f]), ...c.added.map(f => ['+', f]), ...c.removed.map(f => ['-', f])].map(([k, f]) => ({ kind: k, file: f, by: w.get(f) ?? null, compared_snapshot: compared }));
      // The compared snapshot travels on every row so `--json` stays the array readers already parse.
      // With no rows there is nothing to hang it on, so it goes beside them without changing that shape.
      const json = rows.length ? rows : Object.assign([], { toJSON: () => ({ files: [], compared_snapshot: compared }) });
      const against = compared ? ` (compared with ${compared})` : ' (no snapshot yet)';
      return out(json, rows.length ? rows.map(r => `${r.kind} ${r.file}${r.by ? `   — ${r.by}` : '   — (not known)'}`).join('\n') + `\n${rows.length} unsaved file${rows.length === 1 ? '' : 's'}${against}` : `Nothing unsaved in Y.${against}`);
    }
    case 'touch': {
      // Sign edited files in Y so xyz save --who and xyz watch keep each agent's work apart.
      // Works both as a PostToolUse hook (--hook, reading JSON on stdin) and directly: xyz touch <files...> --who <name>.
      const { recordTouch } = await import('../src/save.mjs'), { realpathSync, existsSync, lstatSync } = await import('node:fs'), { dirname, relative } = await import('node:path');
      const statMeta = abs => { try { const st = lstatSync(abs); return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null; } catch { return null; } };
      if (flags.hook) {
        try {
          const ev = JSON.parse(readFileSync(0, 'utf8') || '{}'), file = ev.tool_input?.file_path ?? ev.tool_input?.notebook_path;
          if (!file) return;
          let dir = dirname(resolve(ev.cwd ?? '.', file)); while (!existsSync(dir)) dir = dirname(dir);
          const p = resolveProject(null, dir); if (!p) return;
          const abs = resolve(realpathSync(dir), relative(dir, resolve(ev.cwd ?? '.', file)));
          if (!abs.startsWith(p.y + '/')) return; // lanes and other folders keep their own record
          const agent = flags.who || 'claude'; // --who names the agent whose hook this is (e.g. qoder); each session gets its own suffix
          recordTouch(p.z, abs.slice(p.y.length + 1), process.env.XYZ_WHO || (ev.session_id ? `${agent}-${String(ev.session_id).slice(0, 4)}` : agent), statMeta(abs));
        } catch {}
        return;
      }
      if (!rest.length) fail('name the files you edited: xyz touch src/a.mjs --who <your name>  (or use --hook for PostToolUse)');
      const signer = flags.who || process.env.XYZ_WHO;
      if (!signer) fail('say who edited them: xyz touch <files> --who <your name>');
      const p = here(null), signed = [];
      for (const f of rest) {
        const abs = resolve(f);
        if (!abs.startsWith(p.y + '/')) fail(`${f} is not inside Y (${p.y})`);
        const rel = abs.slice(p.y.length + 1);
        recordTouch(p.z, rel, signer, statMeta(abs));
        signed.push(rel);
      }
      return out({ who: signer, signed }, `Signed ${signed.length} file${signed.length === 1 ? '' : 's'} as ${signer}: ${signed.join(', ')}`);
    }
    case 'lane': case 'lanes': case 'sync': case 'land': case 'drop': {
      const { laneCli } = await import('../src/lane.mjs');
      return laneCli({ cmd, rest, flags, who: who(), out, fail, here });
    }
    case 'arrive': {
      const { arriveCli } = await import('../src/arrive.mjs');
      return arriveCli({ query: named(rest) ?? undefined, flags, out, fail });
    }
    case 'map': {
      const { refreshMap, mapFile } = await import('../src/map.mjs');
      const p = here(named(rest)); refreshMap(p);
      const text = readFileSync(mapFile(p), 'utf8');
      return out({ name: p.name, map: mapFile(p), text }, text.trimEnd());
    }
    case 'list': return out(listInfo(), listView());
    case 'new': case 'create': {
      if (!rest[0]) fail(`give it a name: xyz ${cmd} <Name>`);
      const p = newProject(rest.join(' '), { at: flags.at ?? null, who: who(), single: !!flags.single });
      const how = p.layout === 'single' ? `\n  One folder: ${p.home} is X (live), with Y and Z inside it.` : '';
      return out({ name: p.name, home: p.home, layout: p.layout }, `${p.name} is ready.${how}\n  Y (work here): ${p.y}\n  X (live):      ${p.x}\n  Z (memory):    ${p.z}`);
    }
    case 'adopt': {
      if (!rest[0]) fail('which folder? xyz adopt <folder>');
      const p = adopt(resolve(rest[0]), { who: who() });
      return out({ name: p.name, home: p.home }, `${p.name} is in XYZ now, right where it was.\n  Y: ${p.y}\n  See it all: xyz ${p.name}`);
    }
    case 'convert': { const { convertCli } = await import('../src/convert.mjs'); return convertCli({ rest, flags, who: who(), out, fail }); }
    case 'diff': { const { diffCli } = await import('../src/diff.mjs'); return diffCli({ p: here(null), rest, flags, out, fail }); }
    case 'save': {
      const p = here(null), why = rest.join(' ').trim();
      if (!why) fail('say why in a few words: xyz save "fixed the drawing crash"');
      const only = typeof flags.only === 'string'
        ? flags.only.split(',').map(s => s.trim()).filter(Boolean).map(f => normalize(f.startsWith('/') ? relative(p.y, resolve(f)) : f.replace(/^\.\//, '')))
        : null;
      // Naming a file asks for it past the skip list, so say what the name could not reach — in the text and in the JSON.
      const refused = only ? only.filter(f => !nameable(f)) : [];
      const missing = only ? only.filter(f => nameable(f) && !existsSync(resolve(p.y, f))) : [];
      const namedNote = () => (refused.length ? `\n  Can't be named in (XYZ's own state, or outside Y): ${refused.join(' · ')}` : '')
        + (missing.length ? `\n  No such file in Y: ${missing.join(' · ')}` : '');
      const namedJson = () => (refused.length || missing.length) ? { naming: { refused, missing } } : {};
      // Several agents can be mid-edit in one Y. A save that names its author keeps only what that author is
      // known to have written, plus whatever nobody signed (--mine keeps strictly signed files only); --only or --all still decides for yourself.
      const author = flags.who || process.env.XYZ_WHO || null;
      const mineOnly = Boolean(flags.mine && !only && !flags.all);
      if (flags.mine && !author) fail('--mine needs an author name: xyz save "why" --who <you> --mine');
      const authorOnly = Boolean(author && !only && !flags.all && !mineOnly);
      const report = (!only && !flags.all) ? { foreign: [], unsigned: 0, unsignedFiles: [] } : null;
      const splitNote = () => {
        const lines = [];
        if (report?.foreign?.length) {
          const names = report.foreign.map(x => `${x.by}: ${x.file}`).filter((v, i, a) => a.indexOf(v) === i);
          const list = `${names.slice(0, 6).join(' · ')}${names.length > 6 ? ` (+${names.length - 6} more)` : ''}`;
          lines.push(author
            ? `\n  Left unsaved, signed by others: ${list}\n  Keep them too: xyz save "why" --all`
            : `\n  Also kept files signed by others: ${list}\n  Name who is saving (--who <you>) and a save keeps only your own files`);
        }
        if (mineOnly && report?.unsignedFiles?.length) {
          const u = report.unsignedFiles;
          lines.push(`\n  Left unsaved (unsigned): ${u.slice(0, 6).join(' · ')}${u.length > 6 ? ` (+${u.length - 6} more)` : ''}`);
        } else if (author && report?.unsigned && report?.foreign?.length) {
          const u = report.unsignedFiles ?? [];
          const ulist = u.length ? ` (${u.slice(0, 4).join(' · ')}${u.length > 4 ? ` (+${u.length - 4} more)` : ''})` : '';
          lines.push(`\n  ${report.unsigned} file${report.unsigned === 1 ? '' : 's'} kept with yours ${report.unsigned === 1 ? 'carries' : 'carry'} no signature${ulist} — sign your edits once per agent: xyz touch --hook --who ${author}`);
        }
        return lines.join('');
      };
      let r;
      let learned = '';
      if (flags.learned) {
        try { const { learn } = await import('../src/map.mjs'); learn(p, flags.learned, who()); learned = '\n  Learned note added to the map (Z/MAP.md).'; }
        catch (e) { if (!['EACCES', 'EROFS', 'EPERM'].includes(e.code)) throw e; const { leavePending } = await import('../src/save.mjs'); leavePending(p, { why: '', who: who(), learned: flags.learned }); learned = '\n  Z is not writable from here: the learned note waits in Y for the auto-saver.'; }
      }
      try { r = save(p, { why, who: who(), only, authorOnly, mineOnly, report }); }
      catch (e) {
        if (!['EACCES', 'EROFS', 'EPERM'].includes(e.code)) throw e;
        const { leavePending } = await import('../src/save.mjs');
        leavePending(p, { why, who: who(), only, authorOnly, mineOnly });
        return out({ pending: true, why, ...namedJson() }, `Z can't be written from here (a sandbox?), so your note is waiting in Y.\n  The auto-saver turns it into a receipt within 15 minutes: "${why}"` + namedNote());
      }
      if (!r && (authorOnly || mineOnly) && (report?.foreign?.length || (mineOnly && report?.unsignedFiles?.length))) {
        const left = [...(report.foreign ?? []).map(x => x.file), ...(mineOnly ? (report.unsignedFiles ?? []) : [])];
        return out({ kept: false, left }, `Nothing signed by ${author} to keep; ${left.length} unsaved file${left.length === 1 ? '' : 's'} left unsaved.` + splitNote() + learned);
      }
      const emptyNote = r?.emptyFiles?.length ? `\n⚠ 0-byte files kept: ${r.emptyFiles.join(' · ')}` : '';
      return out(r ? { ...r, content_verified: r.content_verified === true, ...namedJson() } : r, (r ? `Kept: ${r.id} — ${r.title}\n  ${r.changed.length} changed · ${r.added.length} added · ${r.removed.length} removed${emptyNote}\n  Undo with: xyz undo ${r.id}${r.named?.length ? `\n  Named in, kept from now on ("named" in ${p.home}/xyz.json): ${r.named.join(' · ')}` : ''}` : 'Nothing changed since the last receipt; nothing to keep.') + splitNote() + namedNote() + learned);
    }
    case 'receipts': {
      const p = here(null), rs = listReceipts(p.z, Number(rest[0]) || 15);
      return out(rs, rs.map(r => `${r.id}  ${new Date(r.at).toLocaleString('en-GB').slice(0, 17)}  ${r.who.padEnd(10)} ${r.kind.padEnd(8)} ${r.title}`).join('\n') || 'No receipts yet.');
    }
    case 'show': {
      const p = here(null); if (!rest[0]) fail('which receipt? xyz show r-0001');
      const r = getReceipt(p.z, rest[0]);
      return out(r, markdown(r));
    }
    case 'undo': { const { undoCli } = await import('../src/undo.mjs'); return undoCli({ p: here(null), rest, flags, who: who(), out, fail }); }
    case 'test': {
      const { testCli } = await import('../src/test.mjs');
      return testCli({ p: here(null), rest, flags, who: flags.who || process.env.XYZ_WHO || null, fail });
    }
    case 'try': { const { tryCli } = await import('../src/try.mjs'); return tryCli({ p: here(null), rest, flags, who: who(), out, fail }); }
    case 'promote': case 'rollback': {
      const L = await import('../src/live.mjs'); return L[`${cmd}Cli`]({ p: here(null), rest, flags, who: who(), out, fail }); }
    case 'prune': {
      const { pruneCli } = await import('../src/live.mjs');
      const projects = flags.all
        ? allHomes().map(h => { try { return openProject(h); } catch { return null; } }).filter(Boolean)
        : [here(named(rest))];
      return pruneCli({ projects, flags, out });
    }
    case 'watch': {
      let settleMs = null;
      if (flags.settle !== undefined) {
        const m = String(flags.settle).match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
        if (!m) fail('--settle takes a time like --settle=60s, --settle=2m or --settle=0');
        settleMs = Number(m[1]) * ({ ms: 1, s: 1e3, m: 6e4, h: 3.6e6 }[m[2] ?? 's']);
      }
      const { watchOnce } = await import('../src/watch.mjs');
      const rs = watchOnce({ who: flags.who || 'xyz-watch', settleMs });
      const lines = rs.map(r => `${r.project}: ${r.error ? `⚠ ${r.error}` : r.receipt ? `kept ${r.receipt.id} (${r.receipt.title})` : 'no change'}`);
      for (const r of rs) {
        if (r.deferredEmpty?.length) lines.push(`⚠ 0-byte file${r.deferredEmpty.length === 1 ? '' : 's'} still being written, held back in ${r.project}: ${r.deferredEmpty.join(' · ')} — not sealed as empty; the next visit keeps them once they have bytes.`);
        if (r.empty?.length) lines.push(`⚠ 0-byte files kept: ${r.empty.join(' · ')}`);
      }
      return out(rs, lines.join('\n') || 'No projects yet.');
    }
    default: {
      // a project by name, in as many words as you like: xyz cyclops cli → CyclopsCLI
      const name = [cmd, ...rest].join(' ');
      const p = resolveProject(name);
      if (p) return out(projectInfo(p), projectView(p));
      const m = didYouMean(name.replace(/\s+/g, ''));
      console.error(`xyz: "${name}" isn't a command or a project.${m.length ? ` Did you mean: ${m.join(' or ')}?` : ''}\n`);
      console.error(HELP); process.exit(1);
    }
  }
}

main().catch(e => fail(e.message));

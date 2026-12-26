// X, the live app: promote a checked snapshot of Y into X/versions/<id>, switch X/current in one step, roll back.
import { mkdirSync, existsSync, readlinkSync, symlinkSync, renameSync, readFileSync, appendFileSync, cpSync, rmSync, readdirSync, lstatSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { withLock } from './lock.mjs';
import { save, latestSnapshot, loadSnapshot, writeSnapshot, changesNow, lastWriters, sameAuthor } from './save.mjs';
import { diff, treeHash } from './scan.mjs';
import { testSalt } from './test.mjs';
import * as LANE from './lane.mjs';
import { getReceipt } from './receipts.mjs';
import { getBlob } from './store.mjs';
import { writeAtomic } from './atomic.mjs';
import { nextId, writeReceipt } from './receipts.mjs';
import { takeTurn, queueNow } from './queue.mjs';
import { remoteWhenBusy } from './remote.mjs';
import { packArchive, sealArchive, readArchive, FLAGS } from './xyz-archive.mjs';
import { LOADER_URL, LOADER_IMPORT } from './xyz-loader.mjs';
import { RAM } from './try.mjs';

const current = p => { try { return basename(readlinkSync(join(p.x, 'current'))).replace(/\.xyz$/, ''); } catch { return null; } };
/** Plain number of a version: v1 is the first one ever promoted. */
export const versionNumber = (p, version) => { const seen = [...new Set(history(p).filter(h => h.kind === 'promote').map(h => h.version))]; const i = seen.indexOf(version); return i < 0 ? seen.length + 1 : i + 1; };
const history = p => { try { return readFileSync(join(p.x, 'history.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

function switchTo(p, version) {
  const tmp = join(p.x, `current.${process.pid}.tmp`);
  try { rmSync(tmp, { force: true }); } catch {}
  const target = !existsSync(join(p.x, 'versions', version)) && existsSync(join(p.x, 'versions', `${version}.xyz`))
    ? join('versions', `${version}.xyz`)
    : join('versions', version);
  symlinkSync(target, tmp);
  renameSync(tmp, join(p.x, 'current'));
}

/** Restart the services that run from X. Never throws: the result goes into the receipt. */
function restart(p) {
  if (!p.config.servicesFromX || !p.config.services?.length) return { ok: true, text: 'no services restarted (they still run from Y)' };
  try { execFileSync('systemctl', ['--user', 'restart', ...p.config.services], { stdio: 'ignore', timeout: 120000 }); return { ok: true, text: `restarted ${p.config.services.join(', ')}` }; }
  catch (e) { return { ok: false, text: `RESTART FAILED for ${p.config.services.join(', ')} (${e.status != null ? `exit ${e.status}` : e.message}); X did switch` }; }
}

function receipt(p, who, kind, title, why, snapshot, before) {
  return writeReceipt(p.z, { id: nextId(p.z), kind, who, at: Date.now(), title, why, snapshot, before, added: [], removed: [], changed: [] });
}

function matchGlob(rel, pat) {
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*' && pat[i + 1] === '*') { i++; if (pat[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(rel);
}

// A green whole-suite xyz test on exactly this content, fresh under the buffer's own max age and with the same
// setup (salt). It stands in for the check only when the check IS that suite: a plain `xyz test …` command, or the
// project says tests.confirmsCheck (its wrapper does the same run). Anything else still runs, with a hint.
function suitePass(p, files, activeCheck) {
  const c = p.config.tests ?? {};
  const want = treeHash(files);
  const salt = testSalt(p, p.y);
  const maxAgeMs = (Number(c.maxAgeHours) > 0 ? Number(c.maxAgeHours) : 24) * 3600_000;
  let best = null;
  for (const name of ['last.json', 'last-check.json']) {
    let st; try { st = JSON.parse(readFileSync(join(p.z, 'tests', name), 'utf8')); } catch { continue; }
    if (!st.passed || st.interrupted || st.treeHash !== want) continue;
    const at = Date.parse(st.at);
    if (!(at > 0) || Date.now() - at > maxAgeMs) continue;
    // A split pass ran partly on the project's configured test server; that machine's env is the project's own choice.
    if (st.salt !== salt && !(st.where && c.remote)) continue;
    if (!best || at > best.at) best = { at, st };
  }
  if (!best) return null;
  const mins = Math.max(0, Math.round((Date.now() - best.at) / 60000));
  const ago = mins < 60 ? `${mins} min ago` : `${(mins / 60).toFixed(1)} h ago`;
  const standsIn = c.confirmsCheck === true || (/^[ \t]*xyz test\b[^;&|>$`()]*$/.test(activeCheck) && !/[\n\r]/.test(activeCheck));
  return { standsIn, note: `${best.st.who || 'someone'}, ${ago}, ${best.st.tests ?? '?'} tests${best.st.where ? `, ${best.st.where}` : ''}` };
}

/** saved: promote what is already kept (no sweep of Y, so other agents' unsaved work never ships),
 *  and run the check on that exact copy instead of on Y. from: a receipt id whose snapshot to promote.
 *  skipCheck: skip p.config.check (recorded honestly in the receipt). Also skipped automatically when
 *  p.config.skipCheckOnly globs match every file changed vs current live X, or when a green whole-suite
 *  xyz test already passed on exactly this content (recheck forces the check anyway).
 *  The project lock is held only to pick what to promote and to switch X — never during the check, which
 *  can take a long time — so other agents can keep saving and landing meanwhile. */
export function promote(p, { who = 'agent', saved = false, from = null, lane = null, force = false, skipCheck = false, checkCmd = null, recheck = false } = {}) {
  const exact = saved || from || lane;
  let laneInfo = null, baseLabel = null, liveFiles = null;
  const snap = withLock(p.z, () => {
    const cur = current(p);
    liveFiles = cur ? loadSnapshot(p.z, cur).files : null;
    if (lane) {
      // X = what is live now + only this lane's changes, as its own snapshot (Y's head is left alone)
      const { laneOnLive } = LANE;
      laneInfo = laneOnLive(p, lane, liveFiles);
      baseLabel = cur ? `v${versionNumber(p, cur)}` : 'Y where the lane started';
      const id = writeSnapshot(p.z, laneInfo.files, Date.now(), { head: false, note: `${laneInfo.lane.id} on top of ${baseLabel}` });
      return loadSnapshot(p.z, id);
    }
    // a lane whose work is live but not landed: promoting Y (which doesn't have it yet) would take it back out
    const waiting = LANE.liveNotLanded(p);
    if (waiting.length && !force) throw new Error(`${waiting.map(l => `${l.id} (${l.who})`).join(', ')} ${waiting.length === 1 ? 'is' : 'are'} live but not landed in Y yet, so promoting Y would take that work back out of X. Land ${waiting.length === 1 ? 'it' : 'them'} first (xyz land in the lane), promote the lane again, or add --yes to promote Y anyway.`);
    if (!exact) {
      if (!force) {
        const c = changesNow(p), dirty = [...c.added, ...c.changed, ...c.removed];
        if (dirty.length) {
          const writers = lastWriters(p.z, c.last?.at ?? 0, dirty, c.files);
          const foreign = dirty.filter(rel => writers.has(rel) && !sameAuthor(writers.get(rel), who)).map(rel => `${writers.get(rel)}: ${rel}`);
          if (foreign.length) {
            const list = `${foreign.slice(0, 6).join(' · ')}${foreign.length > 6 ? ` (+${foreign.length - 6} more)` : ''}`;
            throw new Error(`other agents have unsaved work in Y (${list}). Use \`xyz promote --saved\` to ship only what is kept, or add --yes to include it.`);
          }
        }
      }
      save(p, { kind: 'auto', who, why: 'before promote' });
    }
    let s = latestSnapshot(p.z);
    if (from) { const r = getReceipt(p.z, from); if (!r.snapshot) throw new Error(`${r.id} has no saved state to promote`); s = loadSnapshot(p.z, r.snapshot); }
    if (!s) throw new Error('nothing saved yet to promote');
    return s;
  });
  const dLive = liveFiles ? diff(liveFiles, snap.files) : null;
  const changedVsLive = dLive ? [...dLive.added, ...dLive.changed, ...dLive.removed] : [];
  const skipPats = [p.config.skipCheckOnly ?? []].flat().filter(Boolean);
  const autoSkip = !skipCheck && !checkCmd && skipPats.length > 0 && changedVsLive.length > 0 && changedVsLive.every(rel => skipPats.some(pat => matchGlob(rel, pat)));
  const activeCheck = checkCmd || p.config.check || null;
  const suite = !skipCheck && !checkCmd && !recheck && activeCheck ? suitePass(p, snap.files, activeCheck) : null;
  const confirmed = suite?.standsIn ? suite : null;
  if (suite && !suite.standsIn) console.error(`xyz: the full suite passed on exactly this tree (${suite.note}); the check still runs because it may do more than xyz test — set "tests": {"confirmsCheck": true} if it is that suite`);
  if (confirmed) console.error(`xyz: the full suite already passed on exactly this tree (${confirmed.note}); skipping the check — --recheck to run it anyway`);
  const runCheck = !!activeCheck && !skipCheck && !autoSkip && !confirmed;
  const checkNote = skipCheck ? '; check skipped (--no-check)' : checkCmd ? `; check: ${checkCmd}` : autoSkip ? `; check skipped (only ${changedVsLive.length} skipCheckOnly file${changedVsLive.length === 1 ? '' : 's'} changed)` : confirmed ? `; check skipped: the full suite already passed on exactly this tree (${confirmed.note})` : '';
  const changedEnv = changedVsLive.length ? { XYZ_PROMOTE_CHANGED: changedVsLive.join('\n') } : {};
  const version = snap.id, dir = join(p.x, 'versions', version);
  const fail = (c, where) => new Error(`check failed${where} ("${activeCheck}", exit ${c.status}); nothing went live.\n${String(c.stdout + c.stderr).trim().split('\n').slice(-15).join('\n')}`);
  const what = lane ? `promote ${lane.id}` : from ? `promote ${from}` : 'promote';
  let bundleSealed = null;
  let tmp = null;

  if (p.config.bundle && !existsSync(join(p.x, 'versions', `${version}.xyz`))) {
    // Test-on-the-way promotion: pack candidate into an unsealed .xyz in RAM, test directly against it,
    // update Z/test-buffer & seal on pass, then place ONLY that single verified .xyz artifact into X/versions/.
    const ram = RAM(); mkdirSync(ram, { recursive: true });
    const candPath = join(ram, `${p.name}-${version}-${process.pid}.xyz`);
    let stageY = null;
    try {
      let yRoot = p.y;
      if (exact) {
        stageY = join(ram, `${p.name}-${version}-${process.pid}-y`);
        rmSync(stageY, { recursive: true, force: true });
        for (const [rel, f] of Object.entries(snap.files)) {
          const to = join(stageY, rel); mkdirSync(dirname(to), { recursive: true });
          if (f.link !== undefined) symlinkSync(f.link, to); else writeAtomic(to, getBlob(p.z, f.hash), f.mode ?? 0o644);
        }
        mkdirSync(stageY, { recursive: true });
        writeAtomic(join(stageY, '.xyz'), p.home + '\n');
        yRoot = stageY;
      }
      packArchive(p, { outPath: candPath, includeX: false, includeZ: true, zOnlyBuffer: true, yRoot, flags: FLAGS.UNSEALED });
      if (runCheck) {
        const turn = checkTurn(p, what, who), done = turn.done;
        const env = {
          ...process.env,
          XYZ_HOME: p.home,
          XYZ_VERSION: version,
          XYZ_Y: p.y,
          ...(exact ? { XYZ_CHECK_COPY: '1' } : {}),
          XYZ_ARCHIVE: candPath,
          XYZ_ARCHIVE_ROOT: yRoot,
          XYZ_LOADER: LOADER_URL,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} ${LOADER_IMPORT}`.trim(),
          ...changedEnv,
          ...turn.env,
        };
        let c; try { c = spawnSync('sh', ['-c', activeCheck], { cwd: yRoot, env, encoding: 'utf8', maxBuffer: 64 << 20 }); } finally { done(); }
        if (c.status !== 0) { rmSync(candPath, { force: true }); throw fail(c, ' on candidate .xyz bundle'); }
      }
      const zUpdates = {};
      const bf = join(p.z, 'test-buffer', 'buffer.json');
      if (existsSync(bf)) zUpdates['test-buffer/buffer.json'] = readFileSync(bf);
      sealArchive(candPath, { tested: runCheck || !!confirmed, promoted: true, zUpdates });
      mkdirSync(join(p.x, 'versions'), { recursive: true });
      writeAtomic(join(p.x, 'versions', `${version}.xyz`), readFileSync(candPath), 0o644);
      bundleSealed = `${version}.xyz`;
    } finally {
      try { rmSync(candPath, { force: true }); } catch {}
      if (stageY) { try { rmSync(stageY, { recursive: true, force: true }); } catch {} }
    }
  } else if (!p.config.bundle) {
    if (runCheck && !exact) {
      const { done, env } = checkTurn(p, what, who);
      let c; try { c = spawnSync('sh', ['-c', activeCheck], { cwd: p.y, env: { ...process.env, XYZ_HOME: p.home, XYZ_VERSION: version, XYZ_Y: p.y, ...changedEnv, ...env }, encoding: 'utf8', maxBuffer: 64 << 20 }); } finally { done(); }
      if (c.status !== 0) throw fail(c, '');
    }
    // build the version outside the lock (snapshots and blobs never change); its own tmp folder per process
    if (!existsSync(dir)) {
      tmp = `${dir}.${process.pid}.tmp`; rmSync(tmp, { recursive: true, force: true });
      for (const [rel, f] of Object.entries(snap.files)) {
        const to = join(tmp, rel); mkdirSync(dirname(to), { recursive: true });
        if (f.link !== undefined) symlinkSync(f.link, to); else writeAtomic(to, getBlob(p.z, f.hash), f.mode ?? 0o644);
      }
      mkdirSync(tmp, { recursive: true });
      for (const d of p.config.deps ?? []) if (existsSync(join(p.y, d))) cpSync(join(p.y, d), join(tmp, d), { recursive: true, verbatimSymlinks: true });
      writeAtomic(join(tmp, '.xyz-version'), JSON.stringify({ version, at: Date.now(), from: p.y }) + '\n');
      writeAtomic(join(tmp, '.xyz'), p.home + '\n'); // scripts find the project (and Z) as they would in Y
      if (runCheck && exact) {
        // inside the copy, `xyz status` answers for the copy: is it still exactly the saved state?
        const turn = checkTurn(p, what, who), done = turn.done;
        const env = { ...process.env, XYZ_HOME: p.home, XYZ_CHECK_COPY: '1', XYZ_VERSION: version, XYZ_Y: p.y, ...changedEnv, ...turn.env }; // the check runs in this promote's turn
        let c; try { c = spawnSync('sh', ['-c', activeCheck], { cwd: tmp, env, encoding: 'utf8', maxBuffer: 64 << 20 }); } finally { done(); }
        if (c.status !== 0) { rmSync(tmp, { recursive: true, force: true }); throw fail(c, lane ? ` on ${lane.id}'s copy` : ' on the saved copy'); }
      }
    }
  }
  return withLock(p.z, () => {
    if (tmp) { if (existsSync(dir)) rmSync(tmp, { recursive: true, force: true }); else renameSync(tmp, dir); }
    const before = current(p);
    const n = versionNumber(p, version), was = before ? ` (was v${versionNumber(p, before)})` : '';
    switchTo(p, version);
    const rs = restart(p);
    const what = laneInfo ? `lane ${laneInfo.lane.id} (${laneInfo.lane.who}, "${laneInfo.lane.why}": ${laneInfo.touched.length} file${laneInfo.touched.length === 1 ? '' : 's'}) on top of ${baseLabel}` : from ? `${from}'s state` : exact ? 'what was kept' : 'Y';
    const r = receipt(p, who, 'promote', laneInfo ? `Made v${n} live from ${laneInfo.lane.id}` : `Made v${n} live`, `Promoted ${what} to X as v${n}${was}; ${rs.text}${checkNote}${laneInfo ? `. Y doesn't have it until ${laneInfo.lane.id} lands` : ''}`, version, before);
    if (laneInfo) LANE.markLaneLive(p, laneInfo.lane.id, { version, receipt: r.id, at: r.at });
    appendFileSync(join(p.x, 'history.jsonl'), JSON.stringify({ at: r.at, kind: 'promote', version, before, receipt: r.id }) + '\n');
    return { ...r, label: `v${n}`, restartFailed: !rs.ok };
  });
}

// The check's turn: here, in this project's queue — or, when the queue is busy and xyz.json says
// "tests": { "remote": { "host" or "boat": …, "whenBusy": true } }, on that server instead of waiting (the check's own
// `xyz test` goes there; if the server can't be reached it takes its turn here after all).
function checkTurn(p, what, who) {
  const t = remoteWhenBusy(p);
  if (t && !process.env.XYZ_IN_TURN && queueNow(p).length) {
    console.error(`xyz: the check queue is busy; ${what}'s check goes to ${t.label} instead of waiting`);
    return { done: () => {}, env: { XYZ_TEST_REMOTE: t.id, XYZ_TEST_REMOTE_FALLBACK: '1' } };
  }
  return { done: takeTurn(p, { label: what, who }), env: { XYZ_IN_TURN: p.home } };
}

/** Go back to what was live before the current version was promoted. */
export function rollback(p, { who = 'agent' } = {}) {
  return withLock(p.z, () => {
    const cur = current(p);
    const made = [...history(p)].reverse().find(h => h.kind === 'promote' && h.version === cur);
    const target = made?.before ?? null;
    if (!target) throw new Error(`nothing to roll back to; ${cur ? `v${versionNumber(p, cur)} was the first thing live here` : 'nothing has been promoted yet'}`);
    const tn = versionNumber(p, target), cn = versionNumber(p, cur);
    switchTo(p, target);
    const rs = restart(p);
    const r = receipt(p, who, 'rollback', `Went back to v${tn}`, `Rolled X back from v${cn} to v${tn}; ${rs.text}`, target, cur);
    appendFileSync(join(p.x, 'history.jsonl'), JSON.stringify({ at: r.at, kind: 'rollback', version: target, before: cur, receipt: r.id }) + '\n');
    return { ...r, label: `v${tn}`, restartFailed: !rs.ok };
  });
}

function dirBytes(root) {
  let total = 0;
  try {
    const st = lstatSync(root);
    if (!st.isDirectory()) return st.size;
    for (const name of readdirSync(root)) total += dirBytes(join(root, name));
  } catch {}
  return total;
}

/** Remove old materialized folders in X/versions/, keeping the live version plus (keep - 1) behind it.
 *  Memory in Z (receipts, snapshots, store) is untouched so any older version can still be rebuilt. */
export function pruneVersions(p, { keep = 3, dryRun = false } = {}) {
  const nKeep = Math.max(1, Number(keep) || 3);
  const vdir = join(p.x, 'versions');
  if (!existsSync(vdir)) return { name: p.name, kept: [], removed: [], freedBytes: 0, dryRun };
  return withLock(p.z, () => {
    const entries = [...new Set(readdirSync(vdir).filter(n => !n.endsWith('.tmp')).map(n => n.replace(/\.xyz$/, '')))];
    const present = new Set(entries);
    const cur = current(p);
    const keepList = [];
    const addKeep = v => { if (v && present.has(v) && !keepList.includes(v) && keepList.length < nKeep) keepList.push(v); };
    addKeep(cur);
    for (const h of [...history(p)].reverse()) {
      addKeep(h.version);
      addKeep(h.before);
      if (keepList.length >= nKeep) break;
    }
    if (keepList.length < nKeep) {
      const byMtime = entries
        .filter(v => !keepList.includes(v))
        .map(v => { try { return [v, lstatSync(join(vdir, v)).mtimeMs]; } catch { return [v, 0]; } })
        .sort((a, b) => b[1] - a[1]);
      for (const [v] of byMtime) addKeep(v);
    }
    const keepSet = new Set(keepList);
    const toRemove = entries.filter(v => !keepSet.has(v));
    let freedBytes = 0;
    for (const v of toRemove) {
      const target = join(vdir, v);
      const bundle = join(vdir, `${v}.xyz`);
      freedBytes += dirBytes(target) + (existsSync(bundle) ? dirBytes(bundle) : 0);
      if (!dryRun) {
        rmSync(target, { recursive: true, force: true });
        if (existsSync(bundle)) rmSync(bundle, { force: true });
      }
    }
    return { name: p.name, kept: keepList, removed: toRemove, freedBytes, dryRun };
  });
}

export function promoteCli({ p, who, out, rest = [], flags = {}, lane = null }) {
  const arg = rest[0] ?? null;
  if (!lane && arg && /^L\d+$/i.test(arg)) lane = LANE.getLane(p, arg.toUpperCase());
  const r = promote(p, { who, saved: !!flags.saved, from: lane ? null : arg, lane, force: !!flags.yes, skipCheck: !!(flags['no-check'] || flags['skip-check']), checkCmd: typeof flags.check === 'string' ? flags.check : null, recheck: !!flags.recheck }); out(r, `Live now: ${r.label}\n  ${r.why}\n  Go back with: xyz rollback`); if (r.restartFailed) { console.error('xyz: the restart failed; see the receipt above'); process.exitCode = 1; } }
export function rollbackCli({ p, who, out }) { const r = rollback(p, { who }); out(r, `Live now: ${r.label}\n  ${r.why}`); if (r.restartFailed) { console.error('xyz: the restart failed; see the receipt above'); process.exitCode = 1; } }
export function pruneCli({ projects, flags, out }) {
  const keep = flags.keep === true || flags.keep == null ? 3 : Math.max(1, Number(flags.keep) || 3);
  const dryRun = !!flags['dry-run'];
  const results = projects.map(p => pruneVersions(p, { keep, dryRun }));
  const totalRemoved = results.reduce((a, r) => a + r.removed.length, 0);
  const totalFreed = results.reduce((a, r) => a + r.freedBytes, 0);
  const mb = totalFreed >= 1e9 ? `${(totalFreed / 1e9).toFixed(1)} GB` : `${(totalFreed / 1e6).toFixed(1)} MB`;
  const lines = results.filter(r => r.removed.length).map(r => `  ${r.name}: ${dryRun ? 'would remove' : 'removed'} ${r.removed.length} old version${r.removed.length === 1 ? '' : 's'} (kept ${r.kept.length}, ${(r.freedBytes / 1e6).toFixed(1)} MB)`);
  const summary = totalRemoved
    ? `${dryRun ? 'Would remove' : 'Removed'} ${totalRemoved} old live version${totalRemoved === 1 ? '' : 's'} (${mb} ${dryRun ? 'to free' : 'freed'}; keeping latest + ${Math.max(0, keep - 1)} behind).\n${lines.join('\n')}`
    : `Nothing to clean up (already keeping at most ${keep} live versions per project).`;
  return out({ keep, dryRun, totalRemoved, totalFreed, projects: results }, summary);
}

// X, the live app: promote a checked snapshot of Y into X/versions/<id>, switch X/current in one step, roll back.
import { mkdirSync, existsSync, readlinkSync, symlinkSync, renameSync, readFileSync, appendFileSync, cpSync, rmSync, readdirSync, lstatSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { withLock } from './lock.mjs';
import { save, latestSnapshot, loadSnapshot, writeSnapshot, changesNow, lastWriters, sameAuthor } from './save.mjs';
import { diff, treeHash, scan } from './scan.mjs';
import { testSalt, affectedTestFiles } from './test.mjs';
import * as LANE from './lane.mjs';
import { getReceipt } from './receipts.mjs';
import { getBlob } from './store.mjs';
import { writeAtomic } from './atomic.mjs';
import { nextId, writeReceipt } from './receipts.mjs';
import { takeTurn, queueNow } from './queue.mjs';
import { remoteWhenBusy } from './remote.mjs';
import { markNotesLive } from './map.mjs';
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

// What went wrong in a failed check, for the person reading the error: the failing suite files, the failing test
// names, and the first assertion's own message. Falls back to the last lines of output when nothing stands out.
function checkFailure(text) {
  const clean = String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  const out = [];
  const fails = clean.filter(l => /^FAIL \S+ \(/.test(l));
  for (const l of fails.slice(0, 5)) out.push(l);
  if (fails.length > 5) out.push(`  … ${fails.length - 5} more failing files`);
  const names = [];
  for (const l of clean) {
    let m = l.match(/^not ok \d+ - (.+?)(?: #.*)?$/);
    if (m) { names.push(m[1]); continue; }
    m = l.match(/^\s+✖ (.+?)(?: \([\d.]+m?s\))?$/);
    if (m) names.push(m[1]);
  }
  const uniq = [...new Set(names)];
  if (uniq.length) out.push(`failing: ${uniq.slice(0, 6).join(' · ')}${uniq.length > 6 ? ` · … ${uniq.length - 6} more` : ''}`);
  const at = clean.findIndex(l => /^\s*error: \|-/.test(l));
  if (at >= 0) {
    const indent = clean[at].match(/^\s*/)[0].length;
    const block = [];
    for (let i = at + 1; i < clean.length && block.length < 8; i++) {
      const l = clean[i];
      if (/^\s*(code|stack|name|expected|actual|operator|failureType|location|duration_ms|type):/.test(l)) break;
      if (l.trim() && l.match(/^\s*/)[0].length <= indent) break;
      block.push(l.replace(new RegExp(`^\\s{${indent + 2}}`), '').trimEnd());
    }
    const shown = block.filter((l, i, a) => l.trim() || (i > 0 && i < a.length - 1)).slice(0, 6);
    if (shown.length) out.push(...shown.map(l => `  ${l}`));
  } else {
    const inline = clean.map(l => l.match(/^\s*error: (?!\|-)(.+)$/)).find(Boolean);
    if (inline) out.push(`  ${inline[1].trim()}`);
  }
  if (!out.length) out.push(...clean.slice(-15));
  return out.join('\n');
}

// Run the project's check. On a terminal its output streams as it happens (so the suite's own progress lines show
// while it runs); otherwise it is captured. Either way returns { status, stdout, stderr }. XYZ_CHECK_STREAM=1 streams
// even without a terminal (tests). A check that streams is copied through tee so a failure still has its text.
function spawnCheck(cmd, { cwd, env }) {
  const capture = () => { const c = spawnSync('sh', ['-c', cmd], { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 }); return { status: c.status ?? 1, stdout: c.stdout ?? '', stderr: c.stderr ?? '' }; };
  if (!process.stdout.isTTY && process.env.XYZ_CHECK_STREAM !== '1') return capture();
  let tee;
  try { const ram = RAM(); mkdirSync(ram, { recursive: true }); tee = join(ram, `xyz-check-${process.pid}-${Date.now()}.log`); } catch { return capture(); }
  // bash's pipefail + PIPESTATUS keep the check's own exit code while tee keeps a copy for the failure message
  const c = spawnSync('bash', ['-c', 'set -o pipefail; eval "$XYZ_CHECK_CMD" 2>&1 | tee "$XYZ_CHECK_TEE"; exit ${PIPESTATUS[0]}'], {
    cwd, env: { ...env, XYZ_CHECK_CMD: cmd, XYZ_CHECK_TEE: tee }, stdio: ['ignore', 'inherit', 'inherit'],
  });
  let text = ''; try { text = readFileSync(tee, 'utf8'); } catch {}
  try { rmSync(tee, { force: true }); } catch {}
  if (c.error) return text ? { status: 1, stdout: text, stderr: '' } : capture();
  return { status: c.status ?? 1, stdout: text, stderr: '' };
}

/** saved: promote what is already kept (no sweep of Y, so other agents' unsaved work never ships),
 *  and run the check on that exact copy instead of on Y. from: a receipt id whose snapshot to promote.
 *  lane / lanes: make what's live now + only these lanes' work the next version (open lanes from their folder,
 *  landed lanes from their last kept state), leaving Y and its head alone.
 *  skipCheck: skip p.config.check (recorded honestly in the receipt). Also skipped automatically when
 *  p.config.skipCheckOnly globs match every file changed vs current live X, or when a green whole-suite
 *  xyz test already passed on exactly this content (recheck forces the check anyway).
 *  The project lock is held only to pick what to promote and to switch X — never during the check, which
 *  can take a long time — so other agents can keep saving and landing meanwhile. */
export function promote(p, { who = 'agent', saved = false, from = null, lane = null, lanes = null, force = false, skipCheck = false, checkCmd = null, recheck = false, fullCheck = false } = {}) {
  const laneList = lanes?.length ? lanes : lane ? [lane] : null;
  const exact = saved || from || laneList;
  let laneInfos = null, baseLabel = null, liveFiles = null, liveAtStart = null;
  const snap = withLock(p.z, () => {
    const cur = current(p);
    liveAtStart = cur;
    liveFiles = cur ? loadSnapshot(p.z, cur).files : null;
    if (laneList) {
      // X = what is live now + only these lanes' changes, as its own snapshot (Y's head is left alone)
      const { files: lf, lanes: infos } = LANE.lanesOnLive(p, laneList, liveFiles);
      laneInfos = infos;
      baseLabel = cur ? `v${versionNumber(p, cur)}` : 'Y where the lane started';
      const label = infos.map(i => i.lane.id).join(', ');
      const id = writeSnapshot(p.z, lf, Date.now(), { head: false, note: `${label} on top of ${baseLabel}` });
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
  const checkNote = (skipCheck ? '; check skipped (--no-check)' : checkCmd ? `; check: ${checkCmd}` : autoSkip ? `; check skipped (only ${changedVsLive.length} skipCheckOnly file${changedVsLive.length === 1 ? '' : 's'} changed)` : confirmed ? `; check skipped: the full suite already passed on exactly this tree (${confirmed.note})` : '') + (runCheck && fullCheck ? '; full check (--full-check)' : '');
  // Always set (empty when unchanged) so a nested promote/check never inherits an outer promote's scope.
  const changedEnv = { XYZ_PROMOTE_CHANGED: changedVsLive.join('\n'), XYZ_PROMOTE_FULL: fullCheck ? '1' : '' };
  const version = snap.id, dir = join(p.x, 'versions', version);
  const laneIds = laneInfos ? laneInfos.map(i => i.lane.id) : null;
  const what = laneIds ? `promote ${laneIds.join(', ')}` : from ? `promote ${from}` : 'promote';
  // Live can move while a check waits or runs (another agent's promote, same work or different). If the new live
  // snapshot already has everything this promote would ship, say so instead of calling the check a failure.
  const coversSnap = (now) => {
    if (!now) return null;
    try { const d = diff(snap.files, loadSnapshot(p.z, now).files); return d.removed.length || d.changed.length ? null : { extra: d.added.length }; } catch { return null; }
  };
  const movedAhead = () => { const now = current(p); return !now || now === liveAtStart ? null : { now, cov: coversSnap(now), n: versionNumber(p, now) }; };
  const alreadyResult = (m) => ({ id: null, kind: 'promote', who, at: Date.now(), title: `Already live in v${m.n}`, why: `X moved to v${m.n} while this promote was waiting or checking, and v${m.n} already has everything this promote would ship${m.cov.extra ? ` (plus ${m.cov.extra} newer file${m.cov.extra === 1 ? '' : 's'})` : ''}; nothing was changed.`, snapshot: null, before: liveAtStart, added: [], removed: [], changed: [], version: m.now, label: `v${m.n}`, alreadyLive: true, restartFailed: false });
  const watchLive = () => { const m = movedAhead(); if (!m) return null; return m.cov ? `xyz: note — live already moved to v${m.n} while this check waits; it has everything this promote would ship, so the check will be skipped` : `xyz: note — live moved to v${m.n} while this check waits; it does not include this change`; };
  const beginCheck = () => {
    const m = movedAhead();
    if (m?.cov) return { already: alreadyResult(m) };
    if (m) console.error(`xyz: note — live moved to v${m.n} while this check waited; it does not include this change.`);
    return null;
  };
  const fail = (c, where) => {
    const m = movedAhead();
    const note = m ? `\nNote: while the check ran, live moved on to v${m.n}; it does not include this change.` : '';
    return new Error(`check failed${where} ("${activeCheck}", exit ${c.status}); nothing went live.${note}\n${checkFailure(String((c.stdout ?? '') + (c.stderr ?? '')))}`);
  };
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
        const turn = checkTurn(p, what, who, watchLive), done = turn.done;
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
        let c, pre;
        try {
          pre = beginCheck();
          if (!pre?.already) c = spawnCheck(activeCheck, { cwd: yRoot, env });
        } finally { done(); }
        if (pre?.already) return pre.already;
        if (c.status !== 0) {
          const m = movedAhead();
          if (m?.cov) return alreadyResult(m);
          throw fail(c, ' on candidate .xyz bundle');
        }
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
      const { done, env } = checkTurn(p, what, who, watchLive);
      let c, pre;
      try {
        pre = beginCheck();
        if (!pre?.already) c = spawnCheck(activeCheck, { cwd: p.y, env: { ...process.env, XYZ_HOME: p.home, XYZ_VERSION: version, XYZ_Y: p.y, ...changedEnv, ...env } });
      } finally { done(); }
      if (pre?.already) return pre.already;
      if (c.status !== 0) {
        const m = movedAhead();
        if (m?.cov) return alreadyResult(m);
        throw fail(c, '');
      }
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
        const turn = checkTurn(p, what, who, watchLive), done = turn.done;
        const env = { ...process.env, XYZ_HOME: p.home, XYZ_CHECK_COPY: '1', XYZ_VERSION: version, XYZ_Y: p.y, ...changedEnv, ...turn.env }; // the check runs in this promote's turn
        let c, pre;
        try {
          pre = beginCheck();
          if (!pre?.already) c = spawnCheck(activeCheck, { cwd: tmp, env });
        } finally { done(); }
        if (pre?.already) { rmSync(tmp, { recursive: true, force: true }); return pre.already; }
        if (c.status !== 0) {
          const m = movedAhead();
          rmSync(tmp, { recursive: true, force: true });
          if (m?.cov) return alreadyResult(m);
          throw fail(c, laneIds ? (laneIds.length === 1 ? ` on ${laneIds[0]}'s copy` : ` on the ${laneIds.join(', ')} copy`) : ' on the saved copy');
        }
      }
    }
  }
  return withLock(p.z, () => {
    const before = current(p);
    // live moved while the check ran and the new live already has the work: nothing to do
    if (before && before !== liveAtStart) {
      const mv = { now: before, cov: coversSnap(before), n: versionNumber(p, before) };
      if (mv.cov) { if (tmp) rmSync(tmp, { recursive: true, force: true }); return alreadyResult(mv); }
    }
    if (tmp) { if (existsSync(dir)) rmSync(tmp, { recursive: true, force: true }); else renameSync(tmp, dir); }
    const n = versionNumber(p, version), was = before ? ` (was v${versionNumber(p, before)})` : '';
    switchTo(p, version);
    const rs = restart(p);
    const moved = before && before !== liveAtStart ? `; live moved to v${versionNumber(p, before)} during the check (this promote replaces it)` : '';
    const laneText = i => `${i.lane.id} (${i.lane.who}, "${i.lane.why}": ${i.touched.length} file${i.touched.length === 1 ? '' : 's'})`;
    const what = laneInfos
      ? `${laneInfos.length === 1 ? `lane ${laneText(laneInfos[0])}` : `lanes ${laneInfos.map(laneText).join(' + ')}`} on top of ${baseLabel}`
      : from ? `${from}'s state` : exact ? 'what was kept' : 'Y';
    const openLanes = (laneInfos ?? []).filter(i => i.lane.status === 'open').map(i => i.lane.id);
    const untilLanded = !openLanes.length ? '' : openLanes.length === 1 && laneIds.length === 1
      ? `. Y doesn't have it until ${openLanes[0]} lands`
      : `. Y doesn't have it until ${openLanes.join(', ')} land${openLanes.length === 1 ? 's' : ''}`;
    const r = receipt(p, who, 'promote', laneInfos ? `Made v${n} live from ${laneIds.join(', ')}` : `Made v${n} live`, `Promoted ${what} to X as v${n}${was}; ${rs.text}${checkNote}${moved}${untilLanded}`, version, before);
    for (const i of laneInfos ?? []) if (i.lane.status === 'open') LANE.markLaneLive(p, i.lane.id, { version, receipt: r.id, at: r.at });
    try { markNotesLive(p, { version, label: `v${n}`, files: snap.files }); } catch { /* the notes stay as they were written */ }
    appendFileSync(join(p.x, 'history.jsonl'), JSON.stringify({ at: r.at, kind: 'promote', version, before, receipt: r.id }) + '\n');
    return { ...r, label: `v${n}`, restartFailed: !rs.ok };
  });
}

// The check's turn: here, in this project's queue — or, when the queue is busy and xyz.json says
// "tests": { "remote": { "host" or "boat": …, "whenBusy": true } }, on that server instead of waiting (the check's own
// `xyz test` goes there; if the server can't be reached it takes its turn here after all).
function checkTurn(p, what, who, watch = null) {
  const t = remoteWhenBusy(p);
  if (t && !process.env.XYZ_IN_TURN && queueNow(p).length) {
    console.error(`xyz: the check queue is busy; ${what}'s check goes to ${t.label} instead of waiting`);
    return { done: () => {}, env: { XYZ_TEST_REMOTE: t.id, XYZ_TEST_REMOTE_FALLBACK: '1' } };
  }
  return { done: takeTurn(p, { label: what, who, watch }), env: { XYZ_IN_TURN: p.home } };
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

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** The lines that list the lanes waiting to go live: for the prompt on a terminal and the refusal in scripts. */
export function laneMenu(cands, liveLabel, { saved = false } = {}) {
  const rows = cands.map((c, i) => {
    const l = c.lane;
    const state = l.status === 'open'
      ? (c.unresolved?.length ? `open · ⚠ ${c.unresolved.length} clash${c.unresolved.length === 1 ? '' : 'es'} to settle` : 'open · not in Y yet — only this lane goes live')
      : 'landed · in Y, not live yet';
    return `  ${String(i + 1).padStart(2)}) ${l.id.padEnd(5)} ${String(l.who ?? '').slice(0, 12).padEnd(12)}  "${clip(l.why, 46)}"  · ${c.touched.length} file${c.touched.length === 1 ? '' : 's'} · ${state}`;
  });
  return [
    `Which lanes should go live?${liveLabel ? ` (${liveLabel} is live now)` : ''}`,
    ...rows,
    `  a) all of Y as it is now${saved ? ' that is kept (--saved: unsaved edits stay out)' : ''} — the old xyz promote, same as --yes`,
    '  n) nothing (cancel)',
  ];
}

/** Read a lane choice: numbers from the list or lane ids (1 2 · L5 L7), a=all of Y, n=nothing. */
export function pickLanes(input, cands) {
  const toks = String(input ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (!toks.length) return { none: true };
  if (toks.length === 1 && ['n', 'no', 'none', 'q', 'quit', 'cancel'].includes(toks[0])) return { none: true };
  if (toks.some(t => ['a', 'all', 'y', 'yes'].includes(t))) return { all: true };
  const picked = [];
  for (const t of toks) {
    const m = t.match(/^(l)?(\d+)$/);
    let c = null;
    if (m) {
      const n = Number(m[2]);
      c = m[1] ? cands.find(x => x.lane.id.toLowerCase() === `l${n}`)
        : (n >= 1 && n <= cands.length ? cands[n - 1] : cands.find(x => x.lane.id.toLowerCase() === `l${n}`));
    }
    if (!c) return { bad: t };
    if (!picked.includes(c)) picked.push(c);
  }
  picked.sort((a, b) => cands.indexOf(a) - cands.indexOf(b));
  return picked.length ? { lanes: picked } : { none: true };
}

async function askLanes(cands, liveLabel, { saved, json, fail }) {
  const lines = laneMenu(cands, liveLabel, { saved });
  if (json || !process.stdin.isTTY || !process.stdout.isTTY)
    fail(`${lines.join('\n')}\nName the lanes to go live: xyz promote ${cands.slice(0, 3).map(c => c.lane.id).join(' ')}${cands.length > 3 ? ' …' : ''}   ·   all of Y as it is: xyz promote --yes   ·   only what is kept: xyz promote --saved (or --yes --saved)   ·   nothing: skip this command`);
  const { createInterface } = await import('node:readline/promises');
  console.log(lines.join('\n'));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let pick = null;
  try {
    for (let tries = 0; tries < 5 && !pick; tries++) {
      const raw = (await rl.question('Lanes to make live — numbers or ids (e.g. 1 2), a = all of Y, n = nothing: ')).trim();
      const p = pickLanes(raw, cands);
      if (p.bad) { console.log(`  didn't understand "${p.bad}" — use a number from the list, a lane id like ${cands[0].lane.id}, a for all of Y, or n for nothing.`); continue; }
      pick = p;
    }
  } finally { rl.close(); }
  if (!pick) return fail('no lane picked; nothing was promoted.');
  return pick;
}

/** What a promote would do, without doing any of it: the lanes waiting, the files that would ship, the check that
 *  would run (and which tests it would reach), and any refusal promote would hit. Used by `xyz promote --dry-run`
 *  and by `--json` when there are lanes to choose from, so scripts get a plan and exit 0. */
export function promotePlan(p, { who = 'agent', from = null, lane = null, lanes = null, saved = false, yes = false, force = false, skipCheck = false, checkCmd = null, recheck = false, fullCheck = false } = {}) {
  const laneList = lanes?.length ? lanes : lane ? [lane] : null;
  const curId = current(p);
  const liveLabel = curId ? `v${versionNumber(p, curId)}` : null;
  const liveFiles = curId ? loadSnapshot(p.z, curId).files : null;
  const candidates = LANE.promoteCandidates(p).map(c => ({ id: c.lane.id, who: c.lane.who, why: c.lane.why, status: c.lane.status, files: c.touched, unresolved: c.unresolved }));
  const waiting = LANE.liveNotLanded(p).map(l => l.id);
  const changes = changesNow(p);
  const dirty = [...changes.added, ...changes.changed, ...changes.removed];
  const writers = dirty.length ? lastWriters(p.z, changes.last?.at ?? 0, dirty, changes.files) : new Map();
  const foreign = dirty.filter(rel => writers.has(rel) && !sameAuthor(writers.get(rel), who)).map(rel => `${writers.get(rel)}: ${rel}`);
  const blockers = [];
  const base = curId ? liveLabel : 'Y where the lane started';
  let target = null;
  if (laneList) {
    try {
      const { files: lf, lanes: infos } = LANE.lanesOnLive(p, laneList, liveFiles);
      target = { kind: 'lanes', base, lanes: infos.map(i => ({ id: i.lane.id, who: i.lane.who, why: i.lane.why, status: i.lane.status, files: i.touched })), files: lf };
    } catch (e) { blockers.push(e.message); }
  } else if (from) {
    const r = getReceipt(p.z, from);
    if (!r.snapshot) throw new Error(`${r.id} has no saved state to promote`);
    target = { kind: 'receipt', from, files: loadSnapshot(p.z, r.snapshot).files };
  } else if (saved) {
    const s = latestSnapshot(p.z);
    if (s) target = { kind: 'saved', files: s.files };
    else blockers.push('nothing saved yet to promote');
  } else if (yes || !candidates.length) {
    target = { kind: 'y', files: scan(p.y, p.z, { skip: p.config.skip ?? [], prev: liveFiles ?? {} }).files };
  }
  if (waiting.length && target?.kind !== 'lanes' && !force)
    blockers.push(`${waiting.join(', ')} ${waiting.length === 1 ? 'is' : 'are'} live but not landed in Y yet; promoting Y would take that work back out (land ${waiting.length === 1 ? 'it' : 'them'} or add --yes)`);
  if (target?.kind === 'y' && !force && foreign.length)
    blockers.push(`other agents have unsaved work in Y (${foreign.slice(0, 6).join(' · ')}${foreign.length > 6 ? ` (+${foreign.length - 6} more)` : ''}); use --saved or --yes`);
  const dLive = target && liveFiles ? diff(liveFiles, target.files) : null;
  const changedVsLive = dLive ? [...dLive.added, ...dLive.changed, ...dLive.removed] : [];
  const skipPats = [p.config.skipCheckOnly ?? []].flat().filter(Boolean);
  const autoSkip = !skipCheck && !checkCmd && skipPats.length > 0 && changedVsLive.length > 0 && changedVsLive.every(rel => skipPats.some(pat => matchGlob(rel, pat)));
  const activeCheck = checkCmd || p.config.check || null;
  const suite = target && !skipCheck && !checkCmd && !recheck && activeCheck ? suitePass(p, target.files, activeCheck) : null;
  const confirmed = suite?.standsIn ? suite : null;
  const runCheck = !!activeCheck && !skipCheck && !autoSkip && !confirmed;
  const c = p.config.tests ?? {};
  let scope = null;
  const runsXyzTest = (cmd) => !!cmd && (/^[ \t]*xyz test\b/.test(cmd) || /(?:^|[\s"'/])xyz(?:\.mjs)?["']?\s+test\b/.test(cmd));
  if (runCheck && target && (c.confirmsCheck === true || runsXyzTest(activeCheck))) {
    const testPats = [c.files ?? 'tests/*.test.mjs'].flat();
    const testFiles = Object.keys(target.files).filter(rel => testPats.some(pat => matchGlob(rel, pat))).sort();
    if (!changedVsLive.length) scope = { mode: 'full', core: [], tests: testFiles.length, total: testFiles.length, reason: 'nothing live yet' };
    else {
      const aff = affectedTestFiles(p, changedVsLive, { full: fullCheck, all: testFiles, root: p.y });
      scope = { mode: aff.reason === 'core' || fullCheck ? 'full' : 'affected', core: aff.core, tests: aff.files.length, total: testFiles.length, reason: fullCheck ? 'full-check' : aff.reason };
    }
  }
  return {
    dryRun: true,
    project: p.name,
    live: { version: curId, label: liveLabel },
    candidates,
    wouldAsk: !laneList && !from && !saved && !yes && candidates.length > 0,
    target: target ? {
      kind: target.kind,
      lanes: target.lanes ?? null,
      from: target.from ?? null,
      base: target.kind === 'lanes' ? base : null,
      changed: changedVsLive,
      changed_count: changedVsLive.length,
    } : null,
    unsaved: { files: dirty, foreign },
    liveNotLanded: waiting,
    blockers,
    check: {
      command: activeCheck,
      run: target ? runCheck : null,
      skipped: skipCheck ? '--no-check' : autoSkip ? `skipCheckOnly (${changedVsLive.length} file${changedVsLive.length === 1 ? '' : 's'})` : confirmed ? `the full suite already passed on exactly this tree (${confirmed.note})` : null,
      fullCheck: !!fullCheck,
      scope,
    },
  };
}

/** The lines `xyz promote --dry-run` prints for a promotePlan. */
export function planText(pl) {
  const lines = [`Promote plan — ${pl.project} (dry run: nothing was changed)`];
  lines.push(pl.live.label ? `  Live now: ${pl.live.label}` : '  Live now: nothing promoted yet');
  if (pl.candidates.length) {
    lines.push('  Lanes waiting to go live:');
    const menu = laneMenu(pl.candidates.map(c => ({ lane: { id: c.id, who: c.who, why: c.why, status: c.status }, touched: c.files, unresolved: c.unresolved ?? [] })), pl.live.label);
    lines.push(...menu.slice(1, 1 + pl.candidates.length));
  }
  if (pl.target) {
    const t = pl.target;
    let what;
    if (t.kind === 'lanes') what = `${t.lanes.length === 1 ? `lane ${t.lanes[0].id} (${t.lanes[0].who}, "${clip(t.lanes[0].why, 46)}": ${t.lanes[0].files.length} file${t.lanes[0].files.length === 1 ? '' : 's'})` : `lanes ${t.lanes.map(l => l.id).join(', ')}`} on top of ${t.base ?? 'live'}`;
    else if (t.kind === 'receipt') what = `${t.from}'s state`;
    else if (t.kind === 'saved') what = 'only what is kept (--saved)';
    else what = 'all of Y as it is';
    const list = t.changed.slice(0, 6).join(', ') + (t.changed.length > 6 ? ', …' : '');
    const files = t.changed.length ? `${t.changed_count} file${t.changed_count === 1 ? '' : 's'} changed vs live (${list})` : 'no changes vs live';
    lines.push(`  Would ship: ${what} — ${files}`);
    if (t.kind === 'saved' && pl.unsaved.files.length) lines.push(`  Left out (unsaved in Y): ${pl.unsaved.files.slice(0, 6).join(', ')}${pl.unsaved.files.length > 6 ? ', …' : ''}`);
    if (t.kind === 'y' && pl.unsaved.files.length) lines.push(`  Includes unsaved work in Y: ${pl.unsaved.files.slice(0, 6).join(', ')}${pl.unsaved.files.length > 6 ? ', …' : ''}`);
  } else if (pl.wouldAsk) {
    lines.push('  Nothing was chosen: a promote from Y would ask which lanes to take.');
  }
  const ck = pl.check;
  if (!ck.command) lines.push('  Check: none');
  else if (ck.run === null) lines.push(`  Check: ${ck.command} (depends on what is chosen)`);
  else if (ck.run === false) lines.push(`  Check: ${ck.command} — would be skipped${ck.skipped ? ` (${ck.skipped})` : ''}`);
  else {
    let line = `  Check: ${ck.command}`;
    if (ck.scope) {
      const n = ck.scope.total === 1 ? '1 test file' : `${ck.scope.total} test files`;
      line += ck.scope.mode === 'full'
        ? ` — whole suite, ${n}${ck.fullCheck ? ' (--full-check)' : ck.scope.core?.length ? ` (core changed: ${ck.scope.core.join(', ')})` : ck.scope.reason === 'nothing live yet' ? ' (nothing live yet)' : ''}`
        : ` — affected tests only: ${ck.scope.tests} of ${n}`;
    }
    lines.push(line);
  }
  for (const b of pl.blockers) lines.push(`  Would refuse: ${b}`);
  if (pl.wouldAsk) lines.push(`  Choose: xyz promote ${pl.candidates.slice(0, 3).map(c => c.id).join(' ')}${pl.candidates.length > 3 ? ' …' : ''}   ·   all of Y: xyz promote --yes   ·   only what is kept: xyz promote --saved`);
  return lines.join('\n');
}

export async function promoteCli({ p, who, out, rest = [], flags = {}, lane = null, fail }) {
  const args = rest.flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean);
  let lanes = lane ? [lane] : null, from = null;
  if (!lane) {
    const laneIds = args.filter(a => /^L\d+$/i.test(a)).map(a => a.toUpperCase());
    const other = args.filter(a => !/^L\d+$/i.test(a));
    if (laneIds.length && other.length) throw new Error(`name lanes (xyz promote L5 L7) or a receipt (xyz promote r-0042), not both`);
    if (laneIds.length) lanes = [...new Set(laneIds)].map(id => LANE.getLane(p, id));
    else if (other.length > 1) throw new Error('one receipt at most: xyz promote r-0042 — or name lanes like xyz promote L5 L7');
    else if (other.length === 1) from = other[0];
  }
  const scripted = !!flags.json || !process.stdin.isTTY || !process.stdout.isTTY;
  const saved = !!flags.saved, yes = !!flags.yes;
  const common = { who, saved, skipCheck: !!(flags['no-check'] || flags['skip-check']), checkCmd: typeof flags.check === 'string' ? flags.check : null, recheck: !!flags.recheck, fullCheck: !!flags['full-check'] };
  const planOpts = { ...common, from, lanes, lane, yes, force: yes };
  if (flags['dry-run']) {
    // a scripted --saved with no lane is --yes --saved, so the plan shows it going through, not blocked by waiting lanes
    const force = yes || (saved && !lanes && !from && scripted);
    const plan = promotePlan(p, { ...planOpts, force });
    return out(plan, planText(plan));
  }
  let force = yes;
  if (!lanes && !from && !yes && !saved) {
    // lanes hold work that isn't live yet: ask which ones to take instead of sweeping every other agent's work in
    const cands = LANE.promoteCandidates(p);
    if (cands.length) {
      if (flags.json) { const plan = promotePlan(p, planOpts); return out(plan, planText(plan)); }
      const cur = current(p);
      const pick = await askLanes(cands, cur ? `v${versionNumber(p, cur)}` : null, { saved, json: !!flags.json, fail });
      if (pick.none) return out(null, 'Nothing promoted.');
      if (pick.all) force = true;
      if (pick.lanes) lanes = pick.lanes.map(c => c.lane);
    }
  }
  // in a script (no terminal) or with --json, --saved without a lane already says "only what is kept": same as --yes --saved
  if (!lanes && !from && saved && scripted) force = true;
  const r = promote(p, { ...common, force, from, lanes });
  if (r.alreadyLive) { out(r, `Already live: ${r.label}\n  ${r.why}`); return; }
  out(r, `Live now: ${r.label}\n  ${r.why}\n  Go back with: xyz rollback`); if (r.restartFailed) { console.error('xyz: the restart failed; see the receipt above'); process.exitCode = 1; } }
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

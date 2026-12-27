// The auto-saver: visit every project, keep what changed and refresh its map (Z/MAP.md). One broken project never stops the others.
import { basename } from 'node:path';
import { allHomes, openProject, readConfig } from './project.mjs';
import { save, EMPTY_SETTLE_MS } from './save.mjs';
import { refreshMap, mapStale } from './map.mjs';
import { listLanes, checkpoint, tidyLanes } from './lane.mjs';

/** The window an auto-save waits by: an explicit argument wins, then the project's own watch.settleSeconds
 *  (including a deliberate 0, which turns waiting off), then a small positive default so a file created a
 *  moment ago is not sealed as empty while its bytes are still on their way. */
export function settleWindow(settleMs, config) {
  if (settleMs != null) return { ms: settleMs, defaulted: false };
  const set = config?.watch?.settleSeconds;
  if (set !== undefined && set !== null && set !== '' && Number.isFinite(Number(set)) && Number(set) >= 0) {
    return { ms: Number(set) * 1000, defaulted: false };
  }
  return { ms: EMPTY_SETTLE_MS, defaulted: true };
}

export function watchOnce({ who = 'xyz-watch', settleMs = null } = {}) {
  return allHomes().map(h => {
    let name = basename(h); try { name = readConfig(h).name; } catch {}
    try {
      const p = openProject(h);
      const { ms, defaulted } = settleWindow(settleMs, p.config);
      const report = {};
      const receipt = save(p, { kind: 'auto', who, settleMs: ms, settleDefaulted: defaulted, report });
      const deferredEmpty = report.deferredEmpty ?? [], empty = report.empty ?? [];
      // keep the map fresh; a map that can't be written never stops the saver
      for (const l of listLanes(p)) { try { checkpoint(p, l); } catch {} } // lanes are kept safe too
      try { tidyLanes(p); } catch {}
      let map = false; try { if (receipt || mapStale(p)) map = refreshMap(p); } catch {}
      return { project: name, receipt, map, settleMs: ms, settleDefaulted: defaulted,
        ...(deferredEmpty.length ? { deferredEmpty } : {}), ...(empty.length ? { empty } : {}) };
    }
    catch (e) { return { project: name, receipt: null, error: e.message }; }
  });
}

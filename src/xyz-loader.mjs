// In-memory `.xyz` archive loader for Node.js 22+ (`module.registerHooks`).
// When XYZ_ARCHIVE (path to a `.xyz` container) and XYZ_ARCHIVE_ROOT (virtual root dir) are set,
// modules and synchronous file reads under XYZ_ARCHIVE_ROOT are served directly from the single
// in-memory `.xyz` Buffer without walking or reading loose files in Y/.
// Zero external dependencies — Node.js 22+ built-ins only.
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readArchive } from './xyz-archive.mjs';

export const LOADER_URL = pathToFileURL(fileURLToPath(import.meta.url)).href;
export const LOADER_IMPORT = '--import=data:text/javascript;base64,'
  + Buffer.from('try{await import(process.env.XYZ_LOADER)}catch{}').toString('base64');

const archivePath = process.env.XYZ_ARCHIVE;
const archiveRoot = process.env.XYZ_ARCHIVE_ROOT;
if (archivePath && archiveRoot) install(archivePath, archiveRoot);

function install(filePath, rootDir) {
  const sym = Symbol.for('xyz.archive.loader');
  if (globalThis[sym]) return;
  globalThis[sym] = true;

  const parsed = readArchive(filePath);
  const rootAbs = path.resolve(rootDir);
  const rootPrefix = rootAbs.endsWith(path.sep) ? rootAbs : rootAbs + path.sep;
  const yEntries = new Map(Object.entries(parsed.index.entries?.Y ?? {}));

  // Track virtual directories present in Y so statSync / existsSync / readdirSync work seamlessly
  const yDirs = new Set(['']);
  for (const rel of yEntries.keys()) {
    let d = path.dirname(rel);
    while (d && d !== '.' && !yDirs.has(d)) {
      yDirs.add(d);
      d = path.dirname(d);
    }
  }

  let pkgIsEsm = false;
  const pkgEntry = yEntries.get('package.json');
  if (pkgEntry) {
    try {
      const [off, len] = pkgEntry;
      pkgIsEsm = JSON.parse(parsed.buf.subarray(off, off + len).toString('utf8')).type === 'module';
    } catch { /* ignore */ }
  }

  const toRel = abs => {
    const resolved = path.resolve(abs);
    if (resolved === rootAbs) return '';
    if (!resolved.startsWith(rootPrefix)) return null;
    return resolved.slice(rootPrefix.length).split(path.sep).join('/');
  };

  const resolveRel = rel => {
    for (const cand of [rel, `${rel}.mjs`, `${rel}.js`, `${rel}.cjs`, `${rel}.json`, `${rel}/index.mjs`, `${rel}/index.js`]) {
      if (yEntries.has(cand)) return cand;
    }
    return null;
  };

  const formatOf = rel => {
    if (rel.endsWith('.mjs')) return 'module';
    if (rel.endsWith('.cjs')) return 'commonjs';
    if (rel.endsWith('.json')) return 'json';
    if (rel.endsWith('.js')) return pkgIsEsm ? 'module' : 'commonjs';
    return 'module';
  };

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        let abs = null;
        if (specifier.startsWith('file://')) {
          abs = fileURLToPath(specifier);
        } else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file://')) {
          const parentAbs = fileURLToPath(context.parentURL);
          if (parentAbs.startsWith(rootPrefix) || parentAbs === rootAbs) {
            abs = path.resolve(path.dirname(parentAbs), specifier);
          }
        } else if (path.isAbsolute(specifier) && specifier.startsWith(rootPrefix)) {
          abs = specifier;
        }
        if (abs) {
          const rel = toRel(abs);
          if (rel !== null) {
            const hit = resolveRel(rel);
            if (hit) {
              return {
                url: pathToFileURL(path.join(rootAbs, hit)).href,
                format: formatOf(hit),
                shortCircuit: true,
              };
            }
          }
        }
      } catch { /* fall back to default resolution */ }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file://')) {
        const rel = toRel(fileURLToPath(url));
        if (rel !== null && yEntries.has(rel)) {
          const [off, len] = yEntries.get(rel);
          const source = Buffer.from(parsed.buf.subarray(off, off + len));
          return { format: context.format || formatOf(rel), source, shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });

  // Lightweight fs read bridge for data/fixture files under XYZ_ARCHIVE_ROOT (e.g. SKILL.md, JSON)
  const targetToRel = target => {
    if (typeof target === 'string') return toRel(target.startsWith('file://') ? fileURLToPath(target) : target);
    if (target instanceof URL && target.protocol === 'file:') return toRel(fileURLToPath(target));
    return null;
  };

  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function (target, options) {
    const rel = targetToRel(target);
    if (rel !== null && yEntries.has(rel)) {
      const [off, len] = yEntries.get(rel);
      const slice = Buffer.from(parsed.buf.subarray(off, off + len));
      const enc = typeof options === 'string' ? options : options?.encoding;
      return enc ? slice.toString(enc) : slice;
    }
    return origReadFileSync.apply(this, arguments);
  };

  const origExistsSync = fs.existsSync;
  fs.existsSync = function (target) {
    const rel = targetToRel(target);
    if (rel !== null && (yEntries.has(rel) || yDirs.has(rel))) return true;
    return origExistsSync.apply(this, arguments);
  };

  const origReaddirSync = fs.readdirSync;
  fs.readdirSync = function (target, options) {
    const rel = targetToRel(target);
    if (rel !== null && yDirs.has(rel) && !origExistsSync(target)) {
      const prefix = rel ? `${rel}/` : '';
      const names = new Set();
      for (const k of yEntries.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const slash = rest.indexOf('/');
        names.add(slash < 0 ? rest : rest.slice(0, slash));
      }
      return [...names].sort();
    }
    return origReaddirSync.apply(this, arguments);
  };

  if (typeof module.syncBuiltinESMExports === 'function') module.syncBuiltinESMExports();
}

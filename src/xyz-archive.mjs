// Single-file `.xyz` binary state container (`XYZ1`).
// Packs a project's X (live), Y (source), and Z (memory/receipts/test-buffer) planes into one contiguous,
// 64-byte-aligned binary file with a per-file SHA-256 index and a trailing 32-byte SHA-256 seal checksum.
// Zero external dependencies — Node.js 22+ built-ins only.
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  readlinkSync, symlinkSync, writeFileSync, writeSync, closeSync, statSync, rmSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeAtomic } from './atomic.mjs';
import { ROOT, readConfig } from './project.mjs';
import { scan } from './scan.mjs';
import { latestSnapshot } from './save.mjs';

export const MAGIC = Buffer.from('XYZ1', 'ascii');
export const FORMAT_VERSION = 1;
export const HEADER_SIZE = 64;
export const SEAL_SIZE = 32;
export const FLAGS = Object.freeze({
  UNSEALED: 0x01,
  TESTED: 0x02,
  PROMOTED: 0x04,
});

const align64 = n => (n + 63) & ~63;
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function walkRaw(root, rel = '', out = [], skip = new Set()) {
  if (!existsSync(root)) return out;
  const dir = rel ? join(root, rel) : root;
  for (const name of readdirSync(dir).sort()) {
    if (skip.has(name)) continue;
    const r = rel ? `${rel}/${name}` : name;
    const full = join(root, r);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isDirectory()) walkRaw(root, r, out, skip);
    else if (st.isSymbolicLink()) out.push({ rel: r, link: readlinkSync(full), mode: 0o120777 });
    else if (st.isFile()) out.push({ rel: r, buf: readFileSync(full), mode: st.mode & 0o777 });
  }
  return out;
}

function collectPlane(entries) {
  const chunks = [];
  const meta = {};
  let cursor = 0;
  for (const item of entries) {
    if (item.link !== undefined) {
      const buf = Buffer.from(item.link, 'utf8');
      meta[item.rel] = [cursor, buf.length, sha256(buf), item.mode ?? 0o120777, 1];
      chunks.push(buf);
      cursor += buf.length;
    } else {
      const buf = item.buf;
      meta[item.rel] = [cursor, buf.length, sha256(buf), item.mode ?? 0o644, 0];
      chunks.push(buf);
      cursor += buf.length;
    }
  }
  return { data: Buffer.concat(chunks, cursor), meta };
}

function buildBuffer({ projectName, config, xEntries, yEntries, zEntries, flags }) {
  const xPlane = collectPlane(xEntries);
  const yPlane = collectPlane(yEntries);
  const zPlane = collectPlane(zEntries);

  const xOffset = HEADER_SIZE;
  const xLength = xPlane.data.length;
  const yOffset = align64(xOffset + xLength);
  const yLength = yPlane.data.length;
  const zOffset = align64(yOffset + yLength);
  const zLength = zPlane.data.length;

  // Convert plane-relative offsets to absolute file offsets in the index table.
  const absMeta = (meta, base) => {
    const out = {};
    for (const [rel, [off, len, hash, mode, isLink]] of Object.entries(meta)) {
      out[rel] = [base + off, len, hash, mode, isLink];
    }
    return out;
  };

  const indexObj = {
    version: FORMAT_VERSION,
    project: projectName,
    createdAt: Date.now(),
    config,
    entries: {
      X: absMeta(xPlane.meta, xOffset),
      Y: absMeta(yPlane.meta, yOffset),
      Z: absMeta(zPlane.meta, zOffset),
    },
  };
  const indexBuf = Buffer.from(JSON.stringify(indexObj), 'utf8');
  const indexOffset = align64(zOffset + zLength);
  const indexLength = indexBuf.length;
  const sealOffset = align64(indexOffset + indexLength);
  const totalSize = sealOffset + SEAL_SIZE;

  const buf = Buffer.alloc(totalSize);
  MAGIC.copy(buf, 0);
  buf.writeUInt16LE(FORMAT_VERSION, 4);
  buf.writeUInt16LE(flags, 6);
  buf.writeBigUInt64LE(BigInt(xOffset), 8);
  buf.writeBigUInt64LE(BigInt(xLength), 16);
  buf.writeBigUInt64LE(BigInt(yOffset), 24);
  buf.writeBigUInt64LE(BigInt(yLength), 32);
  buf.writeBigUInt64LE(BigInt(zOffset), 40);
  buf.writeBigUInt64LE(BigInt(zLength), 48);
  buf.writeUInt32LE(indexLength, 56);
  buf.writeUInt32LE(1, 60); // hashAlg = 1 (SHA-256)

  xPlane.data.copy(buf, xOffset);
  yPlane.data.copy(buf, yOffset);
  zPlane.data.copy(buf, zOffset);
  indexBuf.copy(buf, indexOffset);

  if (!(flags & FLAGS.UNSEALED)) {
    const seal = createHash('sha256').update(buf.subarray(0, sealOffset)).digest();
    seal.copy(buf, sealOffset);
  }
  return { buf, index: indexObj, sealOffset };
}

/** Pack an XYZ project's X, Y, and Z planes into a single contiguous `.xyz` binary file. */
export function packArchive(p, {
  outPath = null,
  includeX = true,
  includeZ = true,
  yRoot = null,
  flags = FLAGS.UNSEALED,
  zOnlyBuffer = false,
} = {}) {
  const srcY = yRoot || p.y;
  const dest = resolve(outPath || join(ROOT(), 'exports', `${p.name}.xyz`));
  const cfg = existsSync(join(p.home, 'xyz.json')) ? JSON.parse(readFileSync(join(p.home, 'xyz.json'), 'utf8')) : { name: p.name };

  // Collect Y using XYZ's standard skip rules
  const { files: scannedY } = scan(srcY, p.z, { skip: p.config.skip, prev: latestSnapshot(p.z)?.files ?? {} });
  const yEntries = [];
  for (const rel of Object.keys(scannedY).sort()) {
    const f = scannedY[rel];
    if (f.link !== undefined) yEntries.push({ rel, link: f.link, mode: 0o120777 });
    else yEntries.push({ rel, buf: readFileSync(join(srcY, rel)), mode: f.mode ?? 0o644 });
  }

  // Collect X (history + live version if present and requested)
  const xEntries = [];
  if (includeX && existsSync(p.x)) {
    const hist = join(p.x, 'history.jsonl');
    if (existsSync(hist)) xEntries.push({ rel: 'history.jsonl', buf: readFileSync(hist), mode: 0o644 });
    const curLink = join(p.x, 'current');
    if (existsSync(curLink)) {
      try {
        const target = readlinkSync(curLink);
        xEntries.push({ rel: 'current', link: target, mode: 0o120777 });
        const curDir = resolve(p.x, target);
        if (existsSync(curDir) && statSync(curDir).isDirectory()) {
          const prefix = target.replace(/^\.\//, '');
          for (const item of walkRaw(curDir, '', [], new Set(['.tmp']))) {
            xEntries.push({ ...item, rel: `${prefix}/${item.rel}` });
          }
        }
      } catch { /* ignore broken current link */ }
    }
  }

  // Collect Z (full memory, or just test-buffer for lightweight candidate bundles)
  const zEntries = [];
  if (includeZ && existsSync(p.z)) {
    if (zOnlyBuffer) {
      const bf = join(p.z, 'test-buffer', 'buffer.json');
      if (existsSync(bf)) zEntries.push({ rel: 'test-buffer/buffer.json', buf: readFileSync(bf), mode: 0o644 });
    } else {
      for (const item of walkRaw(p.z, '', [], new Set(['lock', 'tmp', 'buffer.lock']))) {
        zEntries.push(item);
      }
    }
  }

  const { buf, index } = buildBuffer({ projectName: p.name, config: cfg, xEntries, yEntries, zEntries, flags });
  mkdirSync(dirname(dest), { recursive: true });
  writeAtomic(dest, buf, 0o644);
  return {
    file: dest,
    size: buf.length,
    flags,
    sealed: !(flags & FLAGS.UNSEALED),
    counts: {
      X: Object.keys(index.entries.X).length,
      Y: Object.keys(index.entries.Y).length,
      Z: Object.keys(index.entries.Z).length,
    },
  };
}

/** Parse a `.xyz` archive from a file path or Buffer. */
export function readArchive(bufOrPath) {
  const buf = Buffer.isBuffer(bufOrPath) ? bufOrPath : readFileSync(bufOrPath);
  if (buf.length < HEADER_SIZE + SEAL_SIZE) throw new Error('Invalid .xyz archive: too small');
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('Invalid .xyz archive: bad magic (expected XYZ1)');
  const version = buf.readUInt16LE(4);
  if (version !== FORMAT_VERSION) throw new Error(`Unsupported .xyz archive version: ${version}`);
  const flags = buf.readUInt16LE(6);
  const xOffset = Number(buf.readBigUInt64LE(8));
  const xLength = Number(buf.readBigUInt64LE(16));
  const yOffset = Number(buf.readBigUInt64LE(24));
  const yLength = Number(buf.readBigUInt64LE(32));
  const zOffset = Number(buf.readBigUInt64LE(40));
  const zLength = Number(buf.readBigUInt64LE(48));
  const indexLength = buf.readUInt32LE(56);
  const hashAlg = buf.readUInt32LE(60);
  const indexOffset = align64(zOffset + zLength);
  const sealOffset = align64(indexOffset + indexLength);
  if (sealOffset + SEAL_SIZE > buf.length) throw new Error('Invalid .xyz archive: truncated');
  const index = JSON.parse(buf.subarray(indexOffset, indexOffset + indexLength).toString('utf8'));
  const seal = buf.subarray(sealOffset, sealOffset + SEAL_SIZE);
  const header = { version, flags, xOffset, xLength, yOffset, yLength, zOffset, zLength, indexOffset, indexLength, sealOffset, hashAlg };

  const readFile = (plane, rel) => {
    const entry = index.entries?.[plane]?.[rel];
    if (!entry) return null;
    const [off, len] = entry;
    return buf.subarray(off, off + len);
  };
  const list = plane => Object.keys(index.entries?.[plane] ?? {});
  const verify = () => verifyParsed(buf, header, index, seal);

  return { buf, header, index, seal, readFile, list, verify };
}

function verifyParsed(buf, header, index, seal) {
  const errors = [];
  const sealed = !(header.flags & FLAGS.UNSEALED);
  if (sealed) {
    const expected = createHash('sha256').update(buf.subarray(0, header.sealOffset)).digest();
    if (!seal.equals(expected)) errors.push('Archive seal checksum mismatch (file was tampered with or corrupted)');
  }
  for (const plane of ['X', 'Y', 'Z']) {
    for (const [rel, [off, len, hash]] of Object.entries(index.entries?.[plane] ?? {})) {
      if (off < HEADER_SIZE || off + len > header.indexOffset) {
        errors.push(`${plane}/${rel}: out-of-bounds offset`);
        continue;
      }
      const actual = sha256(buf.subarray(off, off + len));
      if (actual !== hash) errors.push(`${plane}/${rel}: content hash mismatch`);
    }
  }
  return { ok: errors.length === 0, sealed, flags: header.flags, errors };
}

/** Verify integrity of a `.xyz` archive (seal + all per-file SHA-256 hashes). */
export function verifyArchive(bufOrPath) {
  try {
    return readArchive(bufOrPath).verify();
  } catch (e) {
    return { ok: false, sealed: false, flags: 0, errors: [e.message] };
  }
}

/**
 * Seal an archive in place (optionally updating Z entries like test-buffer/buffer.json first),
 * clearing UNSEALED, setting TESTED / PROMOTED flags, and writing the 32-byte SHA-256 seal.
 */
export function sealArchive(filePath, { tested = true, promoted = false, zUpdates = null } = {}) {
  const parsed = readArchive(filePath);
  const newFlags = (tested ? FLAGS.TESTED : 0) | (promoted ? FLAGS.PROMOTED : 0);
  if (!zUpdates || !Object.keys(zUpdates).length) {
    const buf = Buffer.from(parsed.buf);
    buf.writeUInt16LE(newFlags, 6);
    const seal = createHash('sha256').update(buf.subarray(0, parsed.header.sealOffset)).digest();
    seal.copy(buf, parsed.header.sealOffset);
    writeAtomic(filePath, buf, 0o644);
    return { file: resolve(filePath), flags: newFlags, seal: seal.toString('hex') };
  }
  // Rebuild with updated Z entries and sealed flags
  const extractEntries = plane => Object.entries(parsed.index.entries[plane] ?? {}).map(([rel, [off, len, , mode, isLink]]) => {
    const slice = parsed.buf.subarray(off, off + len);
    return isLink ? { rel, link: slice.toString('utf8'), mode } : { rel, buf: Buffer.from(slice), mode };
  });
  const zMap = new Map(extractEntries('Z').map(e => [e.rel, e]));
  for (const [rel, val] of Object.entries(zUpdates)) {
    zMap.set(rel, { rel, buf: Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf8'), mode: 0o644 });
  }
  const { buf, sealOffset } = buildBuffer({
    projectName: parsed.index.project,
    config: parsed.index.config,
    xEntries: extractEntries('X'),
    yEntries: extractEntries('Y'),
    zEntries: [...zMap.values()],
    flags: newFlags,
  });
  writeAtomic(filePath, buf, 0o644);
  return { file: resolve(filePath), flags: newFlags, seal: buf.subarray(sealOffset, sealOffset + SEAL_SIZE).toString('hex') };
}

/** Restore a `.xyz` container into standard X/Y/Z folders with full receipts and permissions intact. */
export function unpackArchive(filePath, targetDir = null, { verify = true } = {}) {
  const parsed = readArchive(filePath);
  if (verify) {
    const check = parsed.verify();
    if (!check.ok) throw new Error(`Refusing to unpack damaged/tampered archive:\n  ${check.errors.join('\n  ')}`);
  }
  const name = parsed.index.project || basename(filePath, '.xyz');
  const dest = resolve(targetDir || join(process.cwd(), name));
  mkdirSync(join(dest, 'X'), { recursive: true });
  mkdirSync(join(dest, 'Y'), { recursive: true });
  mkdirSync(join(dest, 'Z'), { recursive: true });
  const cfg = { ...(parsed.index.config ?? { name }) };
  delete cfg.layout;
  writeAtomic(join(dest, 'xyz.json'), JSON.stringify(cfg, null, 2) + '\n', 0o644);

  const counts = { X: 0, Y: 0, Z: 0 };
  for (const plane of ['X', 'Y', 'Z']) {
    for (const [rel, [off, len, , mode, isLink]] of Object.entries(parsed.index.entries[plane] ?? {})) {
      const to = join(dest, plane, rel);
      mkdirSync(dirname(to), { recursive: true });
      const data = parsed.buf.subarray(off, off + len);
      if (isLink) {
        try { rmSync(to, { force: true }); } catch {}
        symlinkSync(data.toString('utf8'), to);
      } else {
        writeAtomic(to, data, mode ?? 0o644);
      }
      counts[plane]++;
    }
  }
  writeAtomic(join(dest, 'Y', '.xyz'), dest + '\n', 0o644);
  return { dir: dest, project: name, flags: parsed.header.flags, sealed: !(parsed.header.flags & FLAGS.UNSEALED), counts };
}

export function packCli({ p, flags, out, fail }) {
  const outPath = typeof flags.out === 'string' ? flags.out : null;
  const res = packArchive(p, { outPath, flags: FLAGS.UNSEALED });
  if (flags.verify) {
    if (!p.config.check) {
      const s = sealArchive(res.file, { tested: true });
      res.flags = s.flags; res.sealed = true; res.seal = s.seal;
    } else {
      const loaderUrl = new URL('./xyz-loader.mjs', import.meta.url).href;
      const loaderImport = '--import=data:text/javascript;base64,' + Buffer.from('try{await import(process.env.XYZ_LOADER)}catch{}').toString('base64');
      const env = {
        ...process.env,
        XYZ_HOME: p.home,
        XYZ_Y: p.y,
        XYZ_ARCHIVE: res.file,
        XYZ_ARCHIVE_ROOT: p.y,
        XYZ_LOADER: loaderUrl,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} ${loaderImport}`.trim(),
      };
      const c = spawnSync('sh', ['-c', p.config.check], { cwd: p.y, env, encoding: 'utf8', maxBuffer: 64 << 20 });
      if (c.status !== 0) {
        rmSync(res.file, { force: true });
        fail(`pack --verify check failed ("${p.config.check}", exit ${c.status}); archive discarded.\n${String(c.stdout + c.stderr).trim().split('\n').slice(-15).join('\n')}`);
      }
      const zUpdates = {};
      const bf = join(p.z, 'test-buffer', 'buffer.json');
      if (existsSync(bf)) zUpdates['test-buffer/buffer.json'] = readFileSync(bf);
      const s = sealArchive(res.file, { tested: true, zUpdates });
      res.flags = s.flags; res.sealed = true; res.seal = s.seal;
    }
  }
  const kb = res.size >= 1e6 ? `${(res.size / 1e6).toFixed(1)} MB` : `${Math.ceil(res.size / 1e3)} KB`;
  return out(res, `Packed ${p.name} → ${res.file}\n  ${kb} · X:${res.counts.X} Y:${res.counts.Y} Z:${res.counts.Z} · ${res.sealed ? `sealed (${res.seal?.slice(0, 12)}…)` : 'unsealed'}`);
}

export function unpackCli({ rest, flags, out, fail }) {
  const file = rest[0];
  if (!file) fail('which archive? xyz unpack <file.xyz> [--to <dir>]');
  if (!existsSync(file)) fail(`archive not found: ${file}`);
  const to = typeof flags.to === 'string' ? flags.to : null;
  const r = unpackArchive(file, to, { verify: !flags['no-verify'] });
  return out(r, `Unpacked ${r.project} → ${r.dir}\n  X:${r.counts.X} Y:${r.counts.Y} Z:${r.counts.Z} · ${r.sealed ? 'sealed & verified' : 'unsealed (hashes verified)'}`);
}

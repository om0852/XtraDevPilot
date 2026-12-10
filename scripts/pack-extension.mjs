#!/usr/bin/env node
// Build the downloadable extension zip from the current extension/ folder, so the
// "Download extension" links never serve a stale build again.
//   node scripts/pack-extension.mjs           -> xtradevpilot-extension.zip + website/public copy
//   node scripts/pack-extension.mjs --store   -> xtradevpilot-store.zip (manifest without "key"; the store assigns the ID)
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'extension');
const OUTS = [path.join(ROOT, 'xtradevpilot-extension.zip'), path.join(ROOT, 'website', 'public', 'xtradevpilot-extension.zip')];

// --- minimal ZIP writer (deflate), no dependencies ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else out.push({ abs: p, name: path.relative(base, p).split(path.sep).join('/') });
  }
  return out;
}

function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // Fixed DOS timestamp (1980-01-01) so the same sources give the same zip.
  const DOS_TIME = 0, DOS_DATE = (0 << 9) | (1 << 5) | 1;
  for (const f of files) {
    const data = f.data || fs.readFileSync(f.abs);
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const name = Buffer.from(f.name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(DOS_TIME, 10); lh.writeUInt16LE(DOS_DATE, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(DOS_TIME, 12); ch.writeUInt16LE(DOS_DATE, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

const STORE = process.argv.includes('--store');
const files = listFiles(SRC).filter((f) => !/\.map$/.test(f.name));
if (STORE) {
  const m = files.find((f) => f.name === 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(m.abs, 'utf8'));
  delete manifest.key;
  m.data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}
const zip = buildZip(files);
for (const out of STORE ? [path.join(ROOT, 'xtradevpilot-store.zip')] : OUTS) {
  if (!fs.existsSync(path.dirname(out))) continue;
  fs.writeFileSync(out, zip);
  console.log(`Wrote ${path.relative(ROOT, out)} (${files.length} files, ${(zip.length / 1024).toFixed(1)} KB)`);
}

'use strict';
/**
 * Build a clean, zero-secret source ZIP archive of Community Hub outside the git working tree.
 * Usage: node scripts/build-source-zip.js [destZipPath]
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'data',
  'logs',
  'uploads',
  'backups',
  '.aistudio',
  '.cache',
  '.npm',
]);

const EXCLUDED_FILE_NAMES = new Set([
  '.env',
  '.DS_Store',
  'Thumbs.db',
]);

const SECRET_PATTERNS = [
  /-----BEGIN (RSA |EC |OPENSSH |ED25519 )?PRIVATE KEY-----/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
];

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

function u16(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; }

function shouldExcludeFile(name) {
  if (EXCLUDED_FILE_NAMES.has(name)) return true;
  if (name.startsWith('.env.') && name !== '.env.example') return true;
  if (/\.(zip|db|db-shm|db-wal|sqlite|sqlite3|log)$/i.test(name)) return true;
  return false;
}

function collectSourceFiles(dir = ROOT, base = ROOT, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      collectSourceFiles(abs, base, out);
    } else if (entry.isFile()) {
      if (shouldExcludeFile(entry.name)) continue;
      out.push(path.relative(base, abs).split(path.sep).join('/'));
    }
  }
  return out;
}

function buildCleanSourceZip(destZip) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const target = destZip || path.join(os.tmpdir(), `community-hub-${pkg.version}-source.zip`);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const files = collectSourceFiles(ROOT, ROOT, []);
  const centrals = [];
  const chunks = [];
  let offset = 0;

  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    const data = fs.readFileSync(abs);
    if (/\.(js|json|md|yml|yaml|sh|html|css|env|example)$/.test(rel) || path.basename(rel).startsWith('Dockerfile')) {
      const text = data.toString('utf8');
      for (const re of SECRET_PATTERNS) {
        if (re.test(text)) throw new Error(`Refusing to archive file containing secret pattern: ${rel}`);
      }
    }

    const nameBuf = Buffer.from(`community-hub-${pkg.version}/${rel}`, 'utf8');
    const crc = crc32(data);
    let comp = data;
    let method = 0;
    try {
      const def = zlib.deflateRawSync(data, { level: 6 });
      if (def.length < data.length) { comp = def; method = 8; }
    } catch { /* fallback store */ }

    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(method), u16(0), u16(0),
      u32(crc), u32(comp.length), u32(data.length), u16(nameBuf.length), u16(0),
      nameBuf, comp,
    ]);
    centrals.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(method), u16(0), u16(0),
      u32(crc), u32(comp.length), u32(data.length), u16(nameBuf.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), nameBuf,
    ]));
    chunks.push(local);
    offset += local.length;
  }

  const central = Buffer.concat(centrals);
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(central.length), u32(offset), u16(0),
  ]);

  const tmpDest = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpDest, Buffer.concat([...chunks, central, end]), { mode: 0o644 });
  fs.renameSync(tmpDest, target);
  return { path: target, version: pkg.version, files: files.length, bytes: fs.statSync(target).size };
}

if (require.main === module) {
  const res = buildCleanSourceZip(process.argv[2]);
  console.log(JSON.stringify(res));
}

module.exports = { buildCleanSourceZip, collectSourceFiles };

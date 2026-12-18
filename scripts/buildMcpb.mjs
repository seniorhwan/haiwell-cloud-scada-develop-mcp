#!/usr/bin/env node
/**
 * Zero-dependency MCP Bundle (.mcpb) packager.
 *
 * Compiles a 100% self-contained standalone Node 20 ESM CLI bundle (bundling all npm
 * runtime dependencies so Claude Desktop / Cursor can execute the extracted `.mcpb`
 * without `node_modules`), then packs ONLY the audited 6-file release allowlist into
 * `dist/haiwell-cloud-scada-mcp.mcpb`:
 *   manifest.json, dist/cli.js, LICENSE, README.md, README.zh-CN.md, SKILL.md
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const OUT_FILE = path.join(ROOT, 'dist', 'haiwell-cloud-scada-mcp.mcpb');

// Standard IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipPath, 'utf-8');
    const rawBuf = entry.data;
    const compBuf = zlib.deflateRawSync(rawBuf, { level: 9 });
    const crc = crc32(rawBuf);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 flag
    localHeader.writeUInt16LE(8, 8);          // compression: deflate
    localHeader.writeUInt16LE(0, 10);         // mod time
    localHeader.writeUInt16LE(0, 12);         // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra len

    localParts.push(localHeader, nameBuf, compBuf);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (UNIX, ZIP 2.0)
    centralHeader.writeUInt16LE(20, 6);            // version needed
    centralHeader.writeUInt16LE(0x0800, 8);        // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10);            // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(((entry.executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcpb', 'manifest.json'), 'utf-8'));
if (manifest.version !== pkg.version) {
  console.error(`Version mismatch: mcpb/manifest.json (${manifest.version}) !== package.json (${pkg.version})`);
  process.exit(1);
}

// Build a 100% self-contained standalone Node 20 ESM CLI bundle in memory (zero node_modules required!)
const nodeBuiltins = [
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
  'node:sqlite',
];
const bundled = await build({
  entryPoints: [path.join(ROOT, 'src', 'mcp', 'cli.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
  sourcemap: false,
  external: nodeBuiltins,
  alias: {
    pdfkit: path.join(ROOT, 'node_modules', 'pdfkit', 'js', 'pdfkit.standalone.js'),
  },
  banner: {
    js: [
      '#!/usr/bin/env node',
      'import { createRequire as __mcpbCreateRequire } from "node:module";',
      'import { fileURLToPath as __mcpbFileURLToPath } from "node:url";',
      'import { dirname as __mcpbDirname } from "node:path";',
      'const require = __mcpbCreateRequire(import.meta.url);',
      'const __filename = __mcpbFileURLToPath(import.meta.url);',
      'const __dirname = __mcpbDirname(__filename);',
    ].join('\n'),
  },
});

if (!bundled.outputFiles || bundled.outputFiles.length === 0) {
  throw new Error('esbuild produced no standalone CLI output for .mcpb bundle.');
}
const standaloneCliBuf = Buffer.from(bundled.outputFiles[0].contents);

const staticAllowlist = [
  { src: 'mcpb/manifest.json', zipPath: 'manifest.json', executable: false },
  { src: 'LICENSE', zipPath: 'LICENSE', executable: false },
  { src: 'README.md', zipPath: 'README.md', executable: false },
  { src: 'README.zh-CN.md', zipPath: 'README.zh-CN.md', executable: false },
  { src: 'SKILL.md', zipPath: 'SKILL.md', executable: false },
];

const entries = [
  ...staticAllowlist.map((item) => {
    const fullPath = path.join(ROOT, item.src);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing required MCPB bundle file: ${item.src}`);
    }
    return {
      zipPath: item.zipPath,
      data: fs.readFileSync(fullPath),
      executable: item.executable,
    };
  }),
  {
    zipPath: 'dist/cli.js',
    data: standaloneCliBuf,
    executable: true,
  },
];

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
const zipBuf = createZipBuffer(entries);
fs.writeFileSync(OUT_FILE, zipBuf);
console.log(
  `Built ${path.relative(ROOT, OUT_FILE)} (${(zipBuf.length / 1024).toFixed(1)} KB, ${entries.length} files, standalone CLI ${(standaloneCliBuf.length / 1024).toFixed(1)} KB, v${manifest.version})`
);

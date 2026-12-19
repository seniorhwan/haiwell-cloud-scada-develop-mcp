/**
 * Permanent zero-dependency architectural verification guards for haiwell-cloud-scada-mcp.
 *
 * Turns real defects caught during runtime & clean-room verification into deterministic CI failures:
 *   1. Version sync across package.json, server.json, mcpb/manifest.json, version.ts, SKILL.md, READMEs.
 *   2. Zero hardcoded execution-mode counts in mcp2026Protocol.ts.
 *   3. Zero top-level `node:sqlite` imports (Node 20 LTS CI compatibility).
 *   4. PDFKit portability & layout invariants (zero auto-margins + Buffer-based registerFont for .mcpb).
 *   5. Express <-> OpenAPI 3.1.0 route parity in server.ts.
 *   6. Tool count comment/manifest parity against live HAIWELL_TOOLS definitions.
 *   7. GitHub Actions CI hygiene (no cache: npm without package-lock.json; runs guards & build:mcpb).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const failures = [];

function check(label, condition, detail) {
  if (!condition) {
    failures.push(`[FAIL] ${label}: ${detail}`);
  } else {
    console.log(`[PASS] ${label}`);
  }
}

function readUtf8(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function walkFiles(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === '.verify-tmp') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

// 1. Version parity
const pkg = JSON.parse(readUtf8('package.json'));
const expectedVersion = pkg.version;
const serverJson = JSON.parse(readUtf8('server.json'));
const mcpbManifest = JSON.parse(readUtf8('mcpb/manifest.json'));
const versionTs = readUtf8('src/mcp/version.ts');
const rootSkill = readUtf8('SKILL.md');
const modularSkill = readUtf8('skills/haiwell-scada/SKILL.md');
const readmeEn = readUtf8('README.md');
const readmeZh = readUtf8('README.zh-CN.md');

check(
  'version: server.json',
  serverJson.version === expectedVersion && serverJson.packages?.[0]?.version === expectedVersion,
  `expected ${expectedVersion}, got ${serverJson.version} / ${serverJson.packages?.[0]?.version}`
);
check(
  'version: mcpb/manifest.json',
  mcpbManifest.version === expectedVersion,
  `expected ${expectedVersion}, got ${mcpbManifest.version}`
);
check(
  'version: src/mcp/version.ts',
  versionTs.includes(`'${expectedVersion}'`) || versionTs.includes(`"${expectedVersion}"`),
  `src/mcp/version.ts does not contain ${expectedVersion}`
);
check(
  'version: SKILL.md',
  rootSkill.includes(`version: ${expectedVersion}`),
  `SKILL.md missing "version: ${expectedVersion}"`
);
check(
  'version: skills/haiwell-scada/SKILL.md',
  modularSkill.includes(`version: ${expectedVersion}`),
  `skills/haiwell-scada/SKILL.md missing "version: ${expectedVersion}"`
);
check(
  'version: README.md badge',
  readmeEn.includes(`version-${expectedVersion}-`),
  `README.md missing badge for ${expectedVersion}`
);
check(
  'version: README.zh-CN.md badge',
  readmeZh.includes(`version-${expectedVersion}-`),
  `README.zh-CN.md missing badge for ${expectedVersion}`
);

// 2. Dynamic execution mode counts in mcp2026Protocol.ts
const protoTs = readUtf8('src/mcp/mcp2026Protocol.ts');
check(
  'mcp2026Protocol: dynamic executionMode counts',
  protoTs.includes('getExecutionModeCounts(HAIWELL_TOOLS)') && !/LIVE_HARDWARE:\s*\d+/.test(protoTs),
  'buildServerDiscoverResult must derive executionModes dynamically via getExecutionModeCounts(HAIWELL_TOOLS)'
);

// 3. No top-level node:sqlite imports anywhere in src/ or server.ts (Node 20 safety)
const codeFiles = walkFiles(path.join(ROOT, 'src'), ['.ts', '.js', '.mjs']).concat([path.join(ROOT, 'server.ts')]);
const sqliteViolations = [];
for (const file of codeFiles) {
  const src = fs.readFileSync(file, 'utf8');
  if (/^\s*import\s+[\s\S]*?from\s+['"]node:sqlite['"]/m.test(src)) {
    sqliteViolations.push(path.relative(ROOT, file));
  }
}
check(
  'node20-safety: no top-level node:sqlite imports',
  sqliteViolations.length === 0,
  `Found top-level node:sqlite imports in: ${sqliteViolations.join(', ')}`
);

// 4. PDFKit layout & standalone .mcpb font-embedding invariants
const pdfCompiler = readUtf8('src/mcp/pdfDossierCompiler.ts');
check(
  'pdf: explicit zero PDFDocument margins (prevents silent blank pages)',
  /margins:\s*\{\s*top:\s*0,\s*bottom:\s*0,\s*left:\s*0,\s*right:\s*0\s*\}/.test(pdfCompiler),
  'pdfDossierCompiler.ts must set margins: { top: 0, bottom: 0, left: 0, right: 0 }'
);
check(
  'pdf: embeds fonts from Buffer bytes for pdfkit.standalone.js compatibility',
  pdfCompiler.includes('readCachedFontBuffer(filePath)') && !/registerFont\([^,]+,\s*filePath\)/.test(pdfCompiler),
  'pdfDossierCompiler.ts must pass Buffer bytes (not file paths) to doc.registerFont'
);
check(
  'pdf: measures code block height dynamically via heightOfString',
  pdfCompiler.includes('const measuredH = this.doc.heightOfString(slice'),
  'drawCodeBlock must measure exact height using heightOfString to prevent overflow'
);

// 5. OpenAPI <-> Express route & HTTP method parity
const serverTs = readUtf8('server.ts');
const routeMatches = [...serverTs.matchAll(/app\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)];
const expressRoutes = [
  ...new Set(
    routeMatches.map((m) => ({
      method: m[1].toLowerCase(),
      path: m[2].replace(/:([a-zA-Z0-9_]+)/g, '{$1}'),
    }))
  ),
];
const openApiStart = serverTs.indexOf("app.get('/openapi.json'");
const openApiBlock =
  openApiStart >= 0 ? serverTs.slice(openApiStart, serverTs.indexOf('// Strict JSON-only 404 fallback')) : '';

const missingOpenApiRoutes = [];
for (const route of expressRoutes) {
  const pathIdx = openApiBlock.indexOf(`'${route.path}':`);
  if (pathIdx < 0) {
    missingOpenApiRoutes.push(`${route.method.toUpperCase()} ${route.path} (path missing)`);
    continue;
  }
  const nextPathIdx = openApiBlock.indexOf("\n        '/", pathIdx + 1);
  const pathSlice = nextPathIdx > pathIdx ? openApiBlock.slice(pathIdx, nextPathIdx) : openApiBlock.slice(pathIdx);
  if (!new RegExp(`\\b${route.method}:\\s*\\{`).test(pathSlice)) {
    missingOpenApiRoutes.push(`${route.method.toUpperCase()} ${route.path} (method missing)`);
  }
}
check(
  'openapi: 100% route + HTTP method parity with server.ts',
  missingOpenApiRoutes.length === 0,
  `Routes/methods missing from /openapi.json paths: ${missingOpenApiRoutes.join(', ')}`
);
check(
  'openapi: includes server/discover MCP 2026 method',
  openApiBlock.includes("'server/discover'"),
  "/openapi.json /mcp method enum must include 'server/discover'"
);

// 5b. Security invariants: O_NOFOLLOW PDF write, /reject CSRF header, PDF rate limiting, MCP 2026 initialize parity
const projectToolsTs = readUtf8('src/mcp/tools/projectPlcLogicTools.ts');
check(
  'security: PDF disk save uses writeBufferSafelyNoFollow (O_NOFOLLOW)',
  pdfCompiler.includes('O_NOFOLLOW') &&
    pdfCompiler.includes('targetStat.isSymbolicLink()') &&
    projectToolsTs.includes('writeBufferSafelyNoFollow(safeTarget'),
  'PDF disk exports must reject symlinks and write via O_NOFOLLOW'
);
check(
  'security: /api/approvals/:challengeId/reject enforces X-Human-Operator-Confirm',
  /app\.post\('\/api\/approvals\/:challengeId\/reject'[\s\S]{0,600}HUMAN_CONFIRM_HEADER_REQUIRED/.test(serverTs),
  '/reject route must enforce X-Human-Operator-Confirm when tokens are unset'
);
check(
  'security: heavy /documentation.pdf route is rate-limited',
  serverTs.includes("const isPdfRoute = normPath.endsWith('/documentation.pdf')"),
  'server.ts must rate-limit /documentation.pdf requests'
);
check(
  'protocol: MCP 2026 initialize echoes protocolVersion 2026-07-28',
  protoTs.includes('protocolVersion: MCP_LATEST_VERSION'),
  'decorate2026JsonRpcResponse must stamp protocolVersion 2026-07-28 on initialize responses'
);

// 6. Dynamic tool-count parity check (no hardcoded magic numbers)
const toolFiles = walkFiles(path.join(ROOT, 'src/mcp/tools'), ['.ts']);
let liveToolCount = 0;
for (const tf of toolFiles) {
  const src = fs.readFileSync(tf, 'utf8');
  liveToolCount += (src.match(/\bname:\s*'haiwell_[a-z0-9_]+'/g) ?? []).length;
}
const cliTs = readUtf8('src/mcp/cli.ts');
check(
  `docs: cli.ts comment matches live tool count (${liveToolCount})`,
  cliTs.includes(`all ${liveToolCount} tools`),
  `src/mcp/cli.ts comment does not match live tool count (${liveToolCount})`
);
check(
  `docs: mcpb/manifest.json profile description matches live tool count (${liveToolCount})`,
  JSON.stringify(mcpbManifest).includes(`${liveToolCount} tools`),
  `mcpb/manifest.json does not reference ${liveToolCount} tools`
);

// 7. GitHub Actions CI hygiene
const ciYml = readUtf8('.github/workflows/ci.yml');
const hasLockfile = fs.existsSync(path.join(ROOT, 'package-lock.json'));
check(
  'ci: no cache: npm without committed package-lock.json',
  hasLockfile || !/cache:\s*['"]?npm['"]?/.test(ciYml),
  'ci.yml enables cache: npm but package-lock.json is not present in repository'
);
check(
  'ci: runs verify:guards and build:mcpb',
  ciYml.includes('verify:guards') && ciYml.includes('build:mcpb'),
  'ci.yml must run both npm run verify:guards and npm run build:mcpb'
);

if (failures.length > 0) {
  console.error('\nArchitectural verification guards failed:\n' + failures.join('\n'));
  process.exit(1);
}
console.log('\nAll architectural verification guards passed.');

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { formatCliHelp, parseCliArgs } from './cli';
import { discoverHaiwellTools } from './gatewayEngine';
import {
  EXECUTION_MODE_DESCRIPTIONS,
  getExecutionModeCounts,
  HAIWELL_TOOLS,
} from './toolRegistry';
import { SERVER_VERSION } from './version';

const ROOT = process.cwd();

test('executionMode taxonomy cleanly partitions all 75 tools into 11 LIVE_HARDWARE, 22 FILE_COMPILER, 42 OFFLINE_WORKSPACE', () => {
  const counts = getExecutionModeCounts(HAIWELL_TOOLS);
  assert.equal(HAIWELL_TOOLS.length, 75);
  assert.equal(counts.LIVE_HARDWARE, 11);
  assert.equal(counts.FILE_COMPILER, 22);
  assert.equal(counts.OFFLINE_WORKSPACE, 42);
  assert.equal(
    counts.LIVE_HARDWARE + counts.FILE_COMPILER + counts.OFFLINE_WORKSPACE,
    HAIWELL_TOOLS.length
  );

  for (const tool of HAIWELL_TOOLS) {
    assert.ok(
      tool.executionMode === 'LIVE_HARDWARE' ||
        tool.executionMode === 'FILE_COMPILER' ||
        tool.executionMode === 'OFFLINE_WORKSPACE',
      `Tool ${tool.name} has invalid executionMode: ${String(tool.executionMode)}`
    );
    assert.ok(EXECUTION_MODE_DESCRIPTIONS[tool.executionMode].length > 10);
  }
});

test('haiwell_discover filters accurately by executionMode and surfaces counts in listDomains', () => {
  const live = discoverHaiwellTools({ executionMode: 'LIVE_HARDWARE', limit: 25 });
  assert.equal(live.totalMatches, 11);
  assert.ok(Array.isArray(live.tools));
  assert.equal(live.tools.length, 11);
  assert.ok(live.tools.every((t) => t.executionMode === 'LIVE_HARDWARE'));

  const compiler = discoverHaiwellTools({ executionMode: 'FILE_COMPILER', limit: 25 });
  assert.equal(compiler.totalMatches, 22);
  assert.ok(Array.isArray(compiler.tools));
  assert.ok(compiler.tools.every((t) => t.executionMode === 'FILE_COMPILER'));

  const domains = discoverHaiwellTools({ listDomains: true });
  assert.equal(domains.totalTools, 75);
  assert.equal(domains.executionModeCounts?.LIVE_HARDWARE, 11);
  assert.equal(domains.executionModeCounts?.FILE_COMPILER, 22);
  assert.equal(domains.executionModeCounts?.OFFLINE_WORKSPACE, 42);
});

test('parseCliArgs defaults to stdio gateway and parses --http, --port, --host, --profile, --version, --help', () => {
  const def = parseCliArgs([]);
  assert.equal(def.transport, 'stdio');
  assert.equal(def.profile, 'gateway');
  assert.equal(def.showHelp, false);
  assert.equal(def.showVersion, false);

  const http = parseCliArgs(['--http', '--port', '4123', '--host', '0.0.0.0', '--profile=all']);
  assert.equal(http.transport, 'http');
  assert.equal(http.port, 4123);
  assert.equal(http.host, '0.0.0.0');
  assert.equal(http.profile, 'all');

  assert.equal(parseCliArgs(['-v']).showVersion, true);
  assert.equal(parseCliArgs(['-h']).showHelp, true);
  assert.throws(() => parseCliArgs(['--port', '99999']), /Invalid --port/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown option/);

  const helpText = formatCliHelp();
  assert.ok(helpText.includes('haiwell-cloud-scada-mcp'));
  assert.ok(helpText.includes('--http'));
  assert.ok(helpText.includes('--profile'));
});

test('package.json, server.json, SERVER_VERSION, and SKILL.md stay synchronized and safe for npm publish', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as {
    name: string;
    version: string;
    private?: boolean;
    mcpName?: string;
    bin?: Record<string, string>;
    files?: string[];
    dependencies?: Record<string, string>;
  };
  const serverJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf-8')) as {
    $schema: string;
    name: string;
    version: string;
    packages: Array<{ registryType: string; identifier: string; version: string; transport: { type: string } }>;
  };

  assert.equal(pkg.private, undefined, 'package.json must not set private: true');
  assert.equal(pkg.version, SERVER_VERSION);
  assert.equal(serverJson.version, SERVER_VERSION);
  assert.equal(pkg.mcpName, serverJson.name, 'package.json mcpName must exactly match server.json name');
  assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(serverJson.packages[0]?.registryType, 'npm');
  assert.equal(serverJson.packages[0]?.identifier, pkg.name);
  assert.equal(serverJson.packages[0]?.version, SERVER_VERSION);
  assert.equal(serverJson.packages[0]?.transport?.type, 'stdio');
  assert.equal(pkg.bin?.['haiwell-cloud-scada-mcp'], './dist/cli.js');

  // Strict publish allowlist — no accidental .env or .hwdev leakage
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('dist'));
  assert.ok(!pkg.files.some((f) => f.includes('.env') || f.includes('.hwdev')));

  // Frontend UI bloat removed
  assert.equal(pkg.dependencies?.react, undefined);
  assert.equal(pkg.dependencies?.['react-dom'], undefined);
  assert.equal(fs.existsSync(path.join(ROOT, 'index.html')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'vite.config.ts')), false);
});

test('bilingual docs and rendered showcase SVGs exist and contain valid SVG markup', () => {
  const en = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8');
  const zh = fs.readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf-8');
  assert.ok(en.includes('chiller-plant-isa101.svg'));
  assert.ok(en.includes('packing-line-discrete.svg'));
  assert.ok(en.includes('LIVE_HARDWARE'));
  assert.ok(zh.includes('chiller-plant-isa101.svg'));
  assert.ok(zh.includes('海为云组态'));

  for (const svgFile of ['chiller-plant-isa101.svg', 'packing-line-discrete.svg']) {
    const svg = fs.readFileSync(path.join(ROOT, 'docs/showcase', svgFile), 'utf-8');
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), `${svgFile} should start with <svg>`);
    assert.ok(svg.includes('</svg>'), `${svgFile} should end with </svg>`);
    assert.ok(svg.length > 5_000, `${svgFile} should contain rich rendered HMI widgets`);
  }
});

test('built standalone dist/cli.js executes --version and --help cleanly when built', () => {
  const cliPath = path.join(ROOT, 'dist/cli.js');
  if (!fs.existsSync(cliPath)) {
    return;
  }
  const versionOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf-8' }).trim();
  assert.equal(versionOut, `haiwell-cloud-scada-mcp v${SERVER_VERSION}`);
  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf-8' });
  assert.ok(helpOut.includes('haiwell-cloud-scada-mcp'));
});

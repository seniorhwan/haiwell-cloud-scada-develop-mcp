/**
 * Standalone executable CLI entrypoint for `haiwell-cloud-scada-mcp`.
 *
 * Usage:
 *   npx -y haiwell-cloud-scada-mcp                    # stdio MCP transport (default, gateway profile ~1K tokens)
 *   npx -y haiwell-cloud-scada-mcp --profile=all      # stdio MCP transport with all 75 tools exposed directly
 *   npx -y haiwell-cloud-scada-mcp --http --port 3000 # Streamable HTTP MCP + REST API server
 *   npx -y haiwell-cloud-scada-mcp --version
 *   npx -y haiwell-cloud-scada-mcp --help
 */

import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from '../../server';
import { createHaiwellMcpServer } from './createMcpServer';
import { GATEWAY_TOOL_NAMES } from './gatewayEngine';
import { defaultProjectStore } from './projectStore';
import { HAIWELL_PROMPTS, HAIWELL_RESOURCES } from './resourcesAndPrompts';
import {
  getToolsForProfile,
  HAIWELL_TOOLS,
  normalizeAgentArgs,
  resolveToolProfile,
  type ToolProfile,
} from './toolRegistry';
import { SERVER_VERSION } from './version';

export interface ParsedCliOptions {
  transport: 'stdio' | 'http';
  profile: ToolProfile;
  port: number;
  host: string;
  showHelp: boolean;
  showVersion: boolean;
}

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): ParsedCliOptions {
  let transport: 'stdio' | 'http' = 'stdio';
  let rawProfile = env.HAIWELL_MCP_PROFILE;
  let port = Number(env.PORT ?? 3000);
  let host = env.HOST?.trim() || '0.0.0.0';
  let showHelp = false;
  let showVersion = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--version' || arg === '-v') {
      showVersion = true;
    } else if (arg === '--http') {
      transport = 'http';
    } else if (arg === '--stdio') {
      transport = 'stdio';
    } else if (arg.startsWith('--profile=')) {
      rawProfile = arg.slice('--profile='.length);
    } else if (arg === '--profile' && argv[i + 1]) {
      rawProfile = argv[++i];
    } else if (arg.startsWith('--port=')) {
      const rawPort = arg.slice('--port='.length);
      const parsed = Number(rawPort);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${rawPort}" (expected integer 1..65535).`);
      }
      port = parsed;
      transport = 'http';
    } else if (arg === '--port') {
      const rawPort = argv[++i];
      const parsed = Number(rawPort);
      if (!rawPort || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${rawPort ?? ''}" (expected integer 1..65535).`);
      }
      port = parsed;
      transport = 'http';
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length).trim() || host;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i].trim() || host;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}. Run with --help to see supported options.`);
    }
  }

  return {
    transport,
    profile: resolveToolProfile(rawProfile, 'gateway'),
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3000,
    host,
    showHelp,
    showVersion,
  };
}

export function formatCliHelp(): string {
  return [
    `haiwell-cloud-scada-mcp v${SERVER_VERSION} — Headless MCP Server for Haiwell Cloud SCADA Develop 3.50.x`,
    '',
    'USAGE:',
    '  haiwell-cloud-scada-mcp [options]',
    '  npx -y haiwell-cloud-scada-mcp [options]',
    '',
    'OPTIONS:',
    '  --stdio                       Run over MCP stdio transport (default for IDE/agent clients)',
    '  --http                        Run Streamable HTTP MCP + REST API server',
    '  --port <port>                 HTTP listening port (implies --http; default: 3000)',
    '  --host <host>                 HTTP bind address (default: 0.0.0.0)',
    '  --profile <name>              Tool profile: gateway (default, ~1K tokens) | core | hmi | plc | iiot | all',
    '  -v, --version                 Print server version and exit',
    '  -h, --help                    Show this help message and exit',
    '',
    'KEY ENVIRONMENT VARIABLES:',
    '  HAIWELL_MCP_PROFILE           Default profile (gateway|core|hmi|plc|iiot|all)',
    '  HAIWELL_MCP_AUTH_TOKEN        Optional Bearer token for HTTP /mcp, /api/rpc, /api/artifacts',
    '  HAIWELL_APPROVAL_ADMIN_TOKEN  Out-of-band operator Bearer token for /api/approvals/*',
    '  HAIWELL_LIVE_PLC_ALLOWLIST    Comma-separated IP/CIDR allowlist for live Modbus TCP tools',
    '  HAIWELL_INSTALL_DIR           Windows HaiwellScada3 install path for 32-bit .hwdev bridge',
    '',
    'EXAMPLES:',
    '  npx -y haiwell-cloud-scada-mcp',
    '  npx -y haiwell-cloud-scada-mcp --profile=core',
    '  npx -y haiwell-cloud-scada-mcp --http --port 3000',
  ].join('\n');
}

async function runCli(argv: string[]): Promise<void> {
  const opts = parseCliArgs(argv);

  if (opts.showVersion) {
    process.stdout.write(`haiwell-cloud-scada-mcp v${SERVER_VERSION}\n`);
    return;
  }

  if (opts.showHelp) {
    process.stdout.write(`${formatCliHelp()}\n`);
    return;
  }

  if (opts.transport === 'http') {
    process.env.HAIWELL_MCP_PROFILE = opts.profile;
    const app = createApp(defaultProjectStore);
    const httpServer = app.listen(opts.port, opts.host, () => {
      console.log(
        `[haiwell-cloud-scada-mcp] v${SERVER_VERSION} headless HTTP server listening on http://${opts.host}:${opts.port} (profile=${opts.profile}, ${HAIWELL_TOOLS.length} total tools)`
      );
    });
    const shutdown = (signal: string) => {
      console.log(`[haiwell-cloud-scada-mcp] received ${signal}, shutting down gracefully...`);
      httpServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    return;
  }

  const server = createHaiwellMcpServer(defaultProjectStore, opts.profile);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const origOnMessage = transport.onmessage;
  if (origOnMessage) {
    transport.onmessage = (message) => {
      if (message && typeof message === 'object' && 'method' in message && message.method === 'tools/call') {
        const req = message as { params?: { arguments?: unknown } };
        if (req.params && req.params.arguments !== undefined) {
          req.params = { ...req.params, arguments: normalizeAgentArgs(req.params.arguments) };
        }
      }
      origOnMessage(message);
    };
  }

  const toolSummary =
    opts.profile === 'gateway'
      ? `${GATEWAY_TOOL_NAMES.length} gateway meta-tools over ${HAIWELL_TOOLS.length} Haiwell tools`
      : `${getToolsForProfile(opts.profile).length} tools`;
  console.error(
    `[haiwell-cloud-scada-mcp] v${SERVER_VERSION} stdio transport ready (profile=${opts.profile}, ${toolSummary}, ${HAIWELL_RESOURCES.length} resources, ${HAIWELL_PROMPTS.length} prompts)`
  );
}

const isDirectEntry =
  process.argv[1] &&
  (path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) ||
    path.basename(process.argv[1]).startsWith('haiwell-cloud-scada'));

if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error('[haiwell-cloud-scada-mcp] fatal CLI error:', err);
    process.exit(1);
  });
}

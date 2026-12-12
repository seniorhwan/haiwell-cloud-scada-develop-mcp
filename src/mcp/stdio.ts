#!/usr/bin/env tsx
/**
 * Standalone local stdio MCP server entrypoint for VS Code, Google Antigravity,
 * Claude Code, and OpenAI Codex CLI.
 * Usage: npx tsx src/mcp/stdio.ts
 */

import 'dotenv/config';
import { createHaiwellMcpServer } from './createMcpServer';
import { HAIWELL_PROMPTS, HAIWELL_RESOURCES } from './resourcesAndPrompts';
import { GATEWAY_TOOL_NAMES } from './gatewayEngine';
import { connectStdioDualSpec } from './stdioDualSpec';
import { getToolsForProfile, HAIWELL_TOOLS, resolveToolProfile } from './toolRegistry';
import { defaultProjectStore } from './projectStore';

async function main() {
  const profile = resolveToolProfile(process.env.HAIWELL_MCP_PROFILE);
  const server = createHaiwellMcpServer(defaultProjectStore, profile);
  await connectStdioDualSpec(server, profile);

  const toolSummary =
    profile === 'gateway'
      ? `${GATEWAY_TOOL_NAMES.length} gateway meta-tools over ${HAIWELL_TOOLS.length} Haiwell tools`
      : `${getToolsForProfile(profile).length} tools`;
  console.error(
    `[haiwell-cloud-scada-mcp] stdio transport ready (MCP 2026-07-28 & 2025-03-26, profile=${profile}, ${toolSummary}, ${HAIWELL_RESOURCES.length} resources, ${HAIWELL_PROMPTS.length} prompts)`
  );
}

main().catch((err) => {
  console.error('[haiwell-cloud-scada-mcp] fatal error:', err);
  process.exit(1);
});

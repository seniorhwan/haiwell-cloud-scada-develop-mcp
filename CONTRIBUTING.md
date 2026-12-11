# Contributing to Haiwell Cloud SCADA Develop MCP

Thank you for helping improve industrial automation tooling for Haiwell Cloud SCADA Develop (`3.50.x`).

## Repository Layout

- `src/mcp/tools/` — Modular 75-tool registry split by engineering domain:
  - `shared.ts` — `defineTool()`, `ToolExecutionMode` registry (`LIVE_HARDWARE` / `FILE_COMPILER` / `OFFLINE_WORKSPACE`), shared Zod helpers, and argument normalization.
  - `projectPlcLogicTools.ts` — Project lifecycle, tags, devices, IEC 61131-3 ST, Haiwell ES5 scripts, PLC scan simulation, and FAT suites.
  - `hmiTools.ts` — ISA-101 HMI templates, P&ID compiler, design auditor, spatial verifier, SVG renderer, and `.hwExport` export.
  - `iiotOpsTools.ts` — Alarms, recipes, MQTT/IIoT cloud bindings, security, audit, and release packaging.
  - `liveHardwareTools.ts` — Live Modbus TCP probe/loop-check/gated writes, LAN discovery, camera probe, `.hwdev` sync, and Windows desktop automation.
- `src/mcp/toolRegistry.ts` — Lightweight facade combining all domain modules, profile filtering, schema token-pruning, and tool dispatch.
- `src/mcp/gatewayEngine.ts` — 3-tool ultra-low-token gateway (`haiwell_discover`, `haiwell_call`, `haiwell_execute`).
- `src/mcp/cli.ts` — Standalone `npx` CLI supporting `stdio` (default) and `--http`.
- `scripts/generateShowcaseSvgs.ts` — Deterministic generator for `docs/showcase/*.svg`.

## Adding or Modifying a Tool

1. Add the tool definition in the matching `src/mcp/tools/*.ts` domain module using `defineTool(...)`.
2. Classify its honest `executionMode` in `src/mcp/tools/shared.ts`:
   - `LIVE_HARDWARE` if it opens real network sockets or drives local Windows `ScadaDevelop.exe`.
   - `FILE_COMPILER` if it reads, audits, compiles, or writes real Haiwell artifacts (`.hwdev`, `.hwExport`, IEC ST, ES5 JS, ISA-101 SVG, release bundles).
   - `OFFLINE_WORKSPACE` if it operates inside the in-memory digital twin workspace.
3. Preserve fail-closed OT security boundaries: live PLC writes and hardware deployments must never bypass allowlists or human approval gates.
4. Keep `SKILL.md`, `server.json`, `package.json`, and `src/mcp/version.ts` synchronized on version bumps.

## Local Verification

```bash
npm run lint
npm run build
npm test
node dist/cli.js --version
```

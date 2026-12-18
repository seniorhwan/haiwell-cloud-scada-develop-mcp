<div align="center">

# Haiwell Cloud SCADA Develop — MCP Server

**Build, audit, simulate, compile, and safely commission Haiwell HMI / Cloud SCADA projects with AI agents — using 97.4% fewer tokens.**

[![Version](https://img.shields.io/badge/version-2.14.0-0f172a?style=flat-square)](./package.json)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28%20%7C%202025--03--26-2563eb?style=flat-square)](https://modelcontextprotocol.io)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](./package.json)
[![License](https://img.shields.io/badge/license-MIT-475569?style=flat-square)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md) | [Modular Agent Skill](./skills/haiwell-scada/SKILL.md) | [Publishing Guide](./docs/PUBLISHING.md)

</div>

---

## Visual Proof — Generated Directly by This Server

Both industrial HMI screens below were compiled and rendered deterministically (`npm run showcase:generate`) with **0 widget collisions**, **0 out-of-bounds elements**, **0 unresolved PLC tags**, and full ISA-101 / discrete human-factors validation — ready to export straight to `.hwExport` XML or deploy into Haiwell Cloud SCADA Develop (`3.50.x`).

<table>
  <tr>
    <td width="50%">
      <img src="./docs/showcase/chiller-plant-isa101.svg" alt="Chiller Plant ISA-101 Light HMI rendered by Haiwell MCP" />
      <p align="center"><sub><b>Continuous Process (ISA-101 Light):</b> Chiller Plant hydraulics, VFD gauge, load bar, pump/valve status, and alarm table.</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/showcase/packing-line-discrete.svg" alt="Discrete Assembly Cell Dark HMI rendered by Haiwell MCP" />
      <p align="center"><sub><b>Discrete Manufacturing (Control Room Dark):</b> 3-station assembly flow, conveyor transfers, cycle KPIs, and operator commands.</sub></p>
    </td>
  </tr>
</table>

---

## Why Automation Engineers Use This MCP

Most MCP servers wrap REST docs or dump 40K+ tokens of unvalidated JSON schemas into your agent context. This server encodes **hard-won Haiwell Cloud SCADA Develop (`3.50.x`) field engineering invariants** that only show up when deploying to real factory panels and PLCs:

- **Native `.hwdev` SQLite Round-Trip & 32-bit Windows Bridge**: Parses brownfield `.hwdev` projects, computes semantic diffs (`haiwell_hwdev_diff_plan`), patches screens/tags cleanly, resets `IsCompiled = 0` so Haiwell rebuilds clean, refuses to clobber files open in `ScadaDevelop.exe`, and launches headless compilation via 32-bit Windows PowerShell/COM automation.
- **RS-485 `CDevice::ClearData()` Zero-Wipe Protection**: Real Haiwell field deployments wipe live counters/registers when `FailCount` / `ScanTime` / timeout ratios trigger `CDevice::ClearData()` under bus contention. Built-in safety audit rules (`AUD-RS485-CLEAR-DATA-RISK`, `AUD-RS485-BUS-CONTENTION`, `AUD-SCREEN-CACHE`) detect and prevent this before commissioning.
- **`ProjectSymbolText` (`DicSymTxt`) Runtime Overwrite Guard**: Excludes live dynamic widgets (`NumShowIput`, `TxtShowIput`, `Clock4`, `HWClock4`) from static language tables and strips `cst="0"` so Haiwell's `returnProjectLang` never resets live PLC readouts back to `"0"` or `"---"` on screen switch.
- **Embedded Linux `TxtBlock` Surface-Aware Rendering**: Haiwell Linux panels ignore `fill-opacity="0"` on `<textBlock>` and paint opaque backgrounds. Our `.hwExport` compiler computes each widget's true enclosing surface color (`GROUP_PANEL` header/body, `STATION` header `#334155`, dark banners, canvas) so labels never render as white patches over dark panels.
- **97.4% Upfront Token Reduction**: Defaults to an ultra-cheap **3-tool Gateway (`~1,063 tokens`)** with on-demand schema discovery, single-turn declarative DAG / sandboxed JS batching (`haiwell_execute`), and artifact spilling (`haiwell://artifact/<id>`) instead of dumping megabytes of XML/SVG into context.
- **Dual-Spec MCP `2026-07-28` + `2025-03-26` Native**: Stateless `server/discover` & per-request `_meta` negotiation on both HTTP and stdio, concise human/LLM-readable summaries paired with typed `structuredContent`, inline MCP App (`ui://haiwell/hmi-preview`) for interactive HMI SVG zoom & PLC tag inspection, stateless MRTR elicitation (form mode for PLC/project setup; URL mode for out-of-band OT approvals), one-click `.mcpb` desktop bundle (`npm run build:mcpb`), and modular Agent Skills (`skills/haiwell-scada/`).
- **Cryptographic Human-Approval Gate for Live OT Actions**: Live Modbus TCP writes and hardware deployment rollouts never execute blindly from an LLM turn — they emit a SHA-256 payload-bound challenge requiring an out-of-band single-use human approval token.

---

## 60-Second Quickstart

**Option 1 — One-Click Desktop Bundle (`.mcpb` for Claude Desktop):**

```bash
npm run build:mcpb   # Generates dist/haiwell-cloud-scada-mcp.mcpb with guided user_config UI
```

**Option 2 — `npx` CLI** (defaults to local `stdio` transport on the ultra-cheap 3-tool `gateway` profile):

```bash
npx -y haiwell-cloud-scada-mcp
```

Or run as a Streamable HTTP MCP server (`POST http://127.0.0.1:3000/mcp`):

```bash
npx -y haiwell-cloud-scada-mcp --http --port 3000
```

### Client Configurations

<details open>
<summary><b>Claude Code / Claude Desktop / Cursor / VS Code / Antigravity</b></summary>

```json
{
  "mcpServers": {
    "haiwell-cloud-scada": {
      "command": "npx",
      "args": ["-y", "haiwell-cloud-scada-mcp"]
    }
  }
}
```

For **VS Code** (`.vscode/mcp.json`), wrap under `"servers"` with `"type": "stdio"`.  
For **Codex CLI** (`~/.codex/config.toml`):

```toml
[mcp_servers.haiwell_cloud_scada]
command = "npx"
args = ["-y", "haiwell-cloud-scada-mcp"]
```

To expose all 76 tools directly instead of the 3-tool gateway (higher context cost):

```json
{
  "mcpServers": {
    "haiwell-cloud-scada": {
      "command": "npx",
      "args": ["-y", "haiwell-cloud-scada-mcp", "--profile", "all"]
    }
  }
}
```

</details>

---

## Honest Tool Matrix — What Runs on Real Hardware vs. Offline

Every one of the **76 tools** carries a machine-readable `executionMode` badge in `haiwell_discover`, `GET /api/manifest`, and `/llms.txt` so engineers know upfront what touches physical hardware, what compiles real Haiwell files, and what runs in the offline digital-twin workspace:

| Execution Mode | Count | What It Actually Does | Examples |
| :--- | :---: | :--- | :--- |
| **`LIVE_HARDWARE`** | **11** | Directly communicates with physical PLCs over Modbus TCP or a real Windows Haiwell Cloud SCADA Develop (`3.50.x`) / encrypted `.hwdev` SQLite database. Guarded by explicit allowlists & human approval gates. | `haiwell_plc_live_probe` (Modbus TCP + 4-mode 32-bit endianness), `haiwell_plc_live_write_gated`, `haiwell_plc_loop_check`, `haiwell_project_import_hwdev`, `haiwell_hwdev_diff_plan`, `haiwell_desktop_inspect`, `haiwell_desktop_launch`, `haiwell_desktop_deploy_hwexport`, `haiwell_desktop_compile_hwrun`, `haiwell_approval_gate_manage` |
| **`FILE_COMPILER`** | **23** | Deterministic offline compiler, importer, static analyzer, or visual/spatial auditor producing or validating real Haiwell artifacts (`.hwExport` XML, `.hwrun`, vector PDF engineering dossiers, Strict-ES5 JS, IEC 61131-3 ST, ISA-101 SVG, NodeSet2 XML, signed release bundles). | `haiwell_project_export_hwexport`, `haiwell_project_export_pdf`, `haiwell_project_import_hwrun`, `haiwell_project_audit_safety`, `haiwell_hmi_template_instantiate`, `haiwell_hmi_pid_compile`, `haiwell_hmi_design_audit`, `haiwell_hmi_spatial_verify`, `haiwell_iec61131_validate`, `haiwell_script_validate`, `haiwell_fat_suite_run`, `haiwell_release_package_build` |
| **`OFFLINE_WORKSPACE`** | **42** | In-memory project digital twin for safe tag modeling, device/register mapping, PLC scan simulation, alarm/recipe/MQTT/cloud modeling, and snapshot rollback without risking live plant equipment. | `haiwell_project_manage`, `haiwell_tag_manage`, `haiwell_plc_scan_simulate`, `haiwell_alarm_manage`, `haiwell_recipe_manage`, `haiwell_mqtt_iiot_configure`, `haiwell_project_snapshot_rollback` |

Filter tools by execution mode inside your agent at any time:

```json
{ "executionMode": "LIVE_HARDWARE" }
```

---

## Measured Token Economics

Benchmarked on actual wire payloads from this server (`src/mcp/tokenOptimization.test.ts`):

| Metric | Legacy Direct Full Catalog | This Server (Default `gateway`) | Savings |
| :--- | :---: | :---: | :---: |
| **`tools/list` upfront schema load** | ~40,732 tokens | **~1,063 tokens** (`4,252 B`, 3 meta-tools) | **-97.4%** |
| **Direct `--profile all` (schema-pruned)** | ~40,732 tokens | ~30,294 tokens (`121,174 B`) | **-25.6%** |
| **`.hwExport` XML project export** | ~29,141 tokens inline | **~344 tokens** compact receipt + `haiwell://artifact/<id>` | **-98.8%** |
| **Multi-step workflow (e.g., tags → HMI → audit → export)** | 5–8 LLM turns | **1 LLM turn** via `haiwell_execute` (`pipeline` or sandboxed `code`) | **~75–85% fewer round-trips** |

---

## Architecture & Safety Boundaries

```text
  AI Agent (Claude Code / Cursor / VS Code / Antigravity / Codex)
        │  stdio (npx)  OR  Streamable HTTP (POST /mcp)
        ▼
  ┌───────────────────────────────────────────────────────────┐
  │  Ultra-Low-Token Gateway (3 meta-tools, ~1K tokens)       │
  │  haiwell_discover · haiwell_call · haiwell_execute        │
  └───────────────┬──────────────────────────┬────────────────┘
                  │                          │
                  ▼                          ▼
     ┌─────────────────────────┐  ┌──────────────────────────────┐
     │ Artifact Spiller        │  │ Modular Tool Registry (76)   │
     │ haiwell://artifact/<id> │  │ • projectPlcLogicTools.ts    │
     │ PDF / XML / SVG / slices│  │ • hmiTools.ts                │
     └─────────────────────────┘  │ • iiotOpsTools.ts            │
                                  │ • liveHardwareTools.ts       │
                                  └──────┬───────────────────────┘
                                         │
              ┌──────────────────────────┼──────────────────────────┐
              ▼                          ▼                          ▼
   OFFLINE_WORKSPACE (42)      FILE_COMPILER (23)        LIVE_HARDWARE (11)
   In-memory digital twin      .hwdev / .hwExport /      Allowlist-gated Modbus TCP
   + FAT scan simulator        Vector PDF / SVG / ST     + Out-of-band Human Approval
```

### OT Security Controls (Fail-Closed by Default)

- **Zero live PLC access until configured**: `HAIWELL_LIVE_PLC_ALLOWLIST` must explicitly list allowed target IPs/CIDRs (e.g., `192.168.1.50,10.10.2.0/24`).
- **Out-of-band human approval**: `haiwell_plc_live_write_gated` and hardware rollout proposals issue a pending challenge tied to target + SHA-256 payload hash; execution only unlocks after a human signs via `POST /api/approvals/:challengeId/approve` with `HAIWELL_APPROVAL_ADMIN_TOKEN`.
- **Sandboxed Code Mode**: `haiwell_execute` (`mode: "code"`) executes inside Node's `vm.createContext` with frozen `haiwell` helpers, `codeGeneration: { strings: false, wasm: false }`, and strict CPU/step timeouts.
- **No accidental file writes**: `.hwdev` desktop automation checks whether `ScadaDevelop.exe` currently holds the file open before touching disk.

---

## Local Development

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/haiwell-cloud-scada-mcp.git
cd haiwell-cloud-scada-mcp
npm install
npm run lint        # TypeScript type-check
npm run build       # Bundles dist/cli.js and dist/server.js
npm test            # Full unit, parity, adversarial & launch test suite
npm run dev         # Starts Streamable HTTP MCP server on port 3000
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for how to add new tools with `executionMode` badges, and [docs/PUBLISHING.md](./docs/PUBLISHING.md) for the npm + Official MCP Registry publishing checklist.

## License

[MIT](./LICENSE)

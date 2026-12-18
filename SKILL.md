---
name: haiwell-cloud-scada-develop
version: 2.14.0
description: Dual-spec Model Context Protocol (MCP 2026-07-28 & 2025-03-26) server (v2.14.0) for Haiwell Cloud SCADA Develop. Exposes 76 strictly validated tools across 15 domains with inline HMI MCP App preview, vector PDF engineering documentation export, stateless MRTR elicitation, and .mcpb desktop packaging.
transports:
  - streamable-http: POST http://localhost:3000/mcp
  - stdio: npx -y haiwell-cloud-scada-mcp
---

# Haiwell Cloud SCADA Develop — Headless MCP Agent Skill (v2.14.0)

> For lightweight on-demand loading in Agent Skills-compatible clients, use `skills/haiwell-scada/SKILL.md` with focused `references/` playbooks.

## Endpoints (Headless — Zero UI)
- `GET /` — Machine-readable JSON server discovery (includes `executionModes` breakdown: 11 `LIVE_HARDWARE`, 23 `FILE_COMPILER`, 42 `OFFLINE_WORKSPACE` and `supportedMcpVersions: ["2026-07-28", "2025-03-26"]`)
- `POST /mcp` — Dual-spec MCP `2026-07-28` (`server/discover`, per-request `_meta`, `resultType`, MRTR elicitation) & `2025-03-26` Streamable HTTP (defaults to ultra-cheap `profile=gateway` with 3 meta-tools ~1K tokens; supports `?profile=gateway|core|hmi|plc|iiot|all`)
- `npx -y haiwell-cloud-scada-mcp` (or `.mcpb` one-click bundle via `npm run build:mcpb`) — Local stdio MCP subprocess transport (`--http` starts Streamable HTTP; strict `stderr`-only logging)
- `ui://haiwell/hmi-preview` — Sandboxed inline MCP App HTML viewer for interactive HMI SVG zoom and PLC tag inspection
- `POST /api/rpc` — Direct single or sequential batch tool invocation (supports `?profile=gateway|core|hmi|plc|iiot|all`)
- `GET /api/projects/:projectId/documentation.pdf` — Direct binary `application/pdf` engineering dossier download (vector HMI diagrams, network topology, full variable book, PLC logic, alarms, safety audit; EN/ZH/bilingual)
- `GET /api/artifacts` | `GET /api/artifacts/:artifactId` — Content-addressed spilled artifact downloads (XML, SVG, PDF) & line-sliced pagination
- `GET /llms.txt` | `GET /openapi.json` | `GET /api/manifest` | `GET /api/skills/{vscode|antigravity|claude-code|codex}`

## Ultra-Low-Token Gateway Workflow (Default)
- Use `haiwell_discover` to search all 76 tools by keyword/domain or lazily hydrate schemas for exact tool names.
- Use `haiwell_call` for single calls with optional dot-path `fields` projection (large `.hwExport` XML, SVGs, scripts, and catalogs spill to compact `haiwell://artifact/<id>` receipts by default; pass `inline: true` when raw text is required).
- Use `haiwell_execute` (`mode: "pipeline"` JSON DAG with `$steps.<id>.data.<path>`, or `mode: "code"` sandboxed async JS using `haiwell.search/schema/call()`) to complete multi-step factory workflows in a single turn.

## Mandatory Safety & Reliability Protocol
1. **Checkpoint before bulk edits**: call `haiwell_project_snapshot_rollback` (`CREATE`) before multi-step mutations; use `ROLLBACK` if audit fails.
2. **Validate multi-vendor PLC addresses**: call `haiwell_device_validate_address` with the target device's protocol and `addressOffset` (Haiwell, Modbus, Siemens S7, Mitsubishi MC, Omron FINS, Allen-Bradley EIP, BACnet) before creating tags. Never overlap 32-bit/64-bit register word spans.
3. **Dry-run physical control writes & recipes**: call `haiwell_tag_read_write` or `haiwell_tag_batch_io` with `dryRun: true` first, and use `action: "DOWNLOAD_RECIPE"` in `haiwell_recipe_transfer` (`dryRun: true` first). Physical PLC outputs and interlocked `SIL2`/`SIL3` outputs require `confirmSafetyOverride: true` and an audit `reason`.
4. **Gate PLC logic & Haiwell JS on validation**: resolve all `ERROR` diagnostics from `haiwell_iec61131_validate` before `haiwell_iec61131_pou_save`. Author Strict-ES5 Haiwell scripts using native `Variable.GetByFullName` / `Variable.SetByFullName` and validate via `haiwell_script_validate`.
5. **Design & verify HMI readability & human factors spatially**: read MCP resource `haiwell://knowledge/hmi-engineering-playbook` to match `industryDomain` (`PROCESS_CONTINUOUS`, `DISCRETE_MANUFACTURING`, or `HYBRID_BATCH_CPG`) and ambient lighting theme (`ISA_101_LIGHT`, `CONTROL_ROOM_DARK`, `HIGH_CONTRAST_TOUCH`). Inspect `haiwell_hmi_toolbox_catalog`, build zero-collision screens via `haiwell_hmi_template_instantiate`, `haiwell_hmi_pid_compile`, or `haiwell_hmi_screen_generate`, run `haiwell_hmi_design_audit` (`autoFix: true`, passing `industryDomain`) to repair invisible text/contrast/overflow/header overlaps and verify evidence-backed human factors (redundant text coding for ~8% male red-green CVD, alarm color restraint, Endsley SA L2/L3 analog context without forcing trends onto discrete counters, >= 12px destructive-control separation), verify 0 collisions/port gaps via `haiwell_hmi_spatial_verify`, inspect faithful previews via `haiwell_hmi_screen_render_svg`, and deploy via `haiwell_desktop_deploy_hwexport` or `haiwell_project_export_hwexport`.
6. **Run FAT suite, bench loop-check & release packaging**: run `haiwell_fat_suite_run` (multi-step timed E-Stop & ISA-18.2 commissioning certificate), `haiwell_plc_loop_check` / `haiwell_plc_live_probe` (read-only live Modbus TCP + 4-mode 32-bit endianness check against allowlisted `HAIWELL_LIVE_PLC_ALLOWLIST` hosts), `haiwell_hwdev_diff_plan` (semantic diff before modifying brownfield `.hwdev` files imported via `haiwell_project_import_hwdev`), and `haiwell_project_audit_safety` (`deploymentReady: true`) before `haiwell_desktop_compile_hwrun` and `haiwell_release_package_build`.
7. **Cryptographic human-approval boundary for physical OT actions**: live PLC writes (`haiwell_plc_live_write_gated`) and target HMI runtime rollouts (`haiwell_release_package_build` with `proposeHardwareDeploy: true`) never execute directly; they emit a pending challenge bound to target + payload SHA-256 requiring an out-of-band single-use human-signed token from `POST /api/approvals/:challengeId/approve`.

## Factory HMI Human Factors (Facts vs. Standards vs. Context)
- **Empirical Facts (always enforce)**: Never rely on color alone (~8% male red-green CVD); reserve saturated red/amber for alarms/faults to preserve visual pop-out; pair continuous analog tags with units, operating limits, and trend/gauge context (NOVA Chemicals / ASM simulator studies: 48% vs. 10% pre-alarm upset detection); keep WCAG contrast >= 4.5:1 and touch targets >= 44x44px; cap visual clutter.
- **Consensus Standards (adapt to span of control)**: 3-4 rationalized ISA-18.2 alarm priority tiers; >= 12px separation around destructive `DANGER_ACTION` controls; <= 3 clicks in multi-unit process plants (ISA-101) vs. 1-2 clicks to fault recovery in discrete cells (PackML / Andon).
- **Avoid Dogma**: Do not force refinery-style 100% monochrome grayscale or artificial analog trends onto high-speed discrete assembly/packaging screens showing part counters, recipe codes, and multi-state machine status (`Auto` / `Manual` / `Starved` / `Blocked` / `Fault`). Match light vs. dark canvas to ambient lighting.

## Physical HMI Runtime & `.hwExport` Compiler Invariants
1. **Surface-Aware `TxtBlock` Rendering**: Embedded Linux Haiwell HMI runtimes ignore `fill-opacity="0"` on `<textBlock>` and paint an opaque background using `fill` / `HWBackColor`. `hwExportCompiler.ts` resolves each widget's true enclosing surface color (`GROUP_PANEL` header/body, `STATION` header `#334155`, dark banners, or screen canvas) so text always inherits readable foreground contrast and never paints opaque white patches over dark surfaces.
2. **Distortion-Free Numeric/Text Cards & English Fonts**: `NumShowIput` and `TxtShowIput` emit identity `matrix(1,0,0,1,x,y)` transforms with explicit pixel width/height (preventing non-uniform font stretching/squashing) and bind `WrtVar-id` on editable inputs. English DLL symbols normalize `SimSun`/`宋体` to `Arial` and enforce high-contrast `HWCursor3` readouts.
3. **Inverted Bit Display (`invertDisplay: true` → `RvrsSt="true"`)**: `BIT_LAMP` widgets and template indicator arrays support `invertDisplay: true`, compiling to Haiwell's native `RvrsSt="true"` attribute for active-low digital inputs.
4. **Zero-Error / Zero-Warning `.hwExport` Compilation**:
   - `BOOL` internal variable `<InitValue>` is normalized strictly to `"0"` or `"1"` (never `"true"`/`"false"`).
   - `NumShowIput` emits `MaxValConvert > MinValConvert` plus native threshold attributes (`ThldEnbl="false"`, `ThldMaxNum="80"`, `ThldMinNum="20"`) to satisfy Haiwell's upper/lower limit validator.
   - Editable `STRING` inputs (`TxtShowIput`) emit `IsIput="true"` with `WrtVar`/`WrtVar-id`.
5. **Headless `.hwdev` Deployer (`haiwell_desktop_deploy_hwexport`)**:
   - `enableAlwaysCollectFullNames`: sets `CollectionAlwaysEnabled = 1` on matching variables (exact `FullName`, `Device.*` prefix wildcards, or `*`) so background JS tasks always poll live values regardless of the active screen.
   - `upsertTasks`: updates existing JS tasks in-place (`taskDocument.Script` + `CompileScript`) while preserving `task.ID` and attached `eventItem` triggers, or inserts new tasks without duplicate-name dialogs.
   - `replaceExistingVariableGroups` (default `true`) & `startupWindowId`: replaces existing variable groups idempotently and automatically heals `project.StartWindowId` whenever the startup window is replaced.
   - `abortIfScadaDevelopRunning` (default `true`): pre-flight check aborts BEFORE mutating `.hwdev` when `Scada.Develop.exe` is open so stale IDE memory cannot overwrite edits. Also supports `winCache` and `deviceCommTuning` to apply RS-485 timing & screen cache fixes directly.

## Brownfield `.hwdev` Field Rules & Runtime Invariants (v3.50.x)
1. **Encrypted `.hwdev` Access & Process Safety**:
   - Haiwell `.hwdev` files are encrypted SQLite databases; never open them with standard `sqlite3`. Query or mutate only via 32-bit `C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe` loading `Scada.Project.dll` (`[Scada.Project.Data.ProjectSQLite]`) or via `haiwell_desktop_inspect_hwdev` / `haiwell_desktop_deploy_hwexport`.
   - Before any `.hwdev` write, verify `Get-Process -Name 'Scada*'` is empty (never overwrite `.hwdev` while `Scada.Develop.exe` has it open), create a timestamped `.hwdev.bak_*` backup, run `PRAGMA integrity_check`, and reset `UPDATE project SET IsCompiled = 0` after structural edits so Haiwell regenerates `RuntimeDocument` on the next Compile.
2. **Preventing Counter Zero-Wipes on Multi-Slave RS-485 (`COM`)**:
   - In Haiwell `backmanage.exe`, hitting `InitErrorCount` consecutive read failures calls `CDevice::ClearData()`, overwriting every non-STRING PLC variable to `"0"` until `TryIntervalSecond` + reconnect completes.
   - For multi-drop serial RTU (`<= 19200` bps sharing one `COM` port), never leave `InitErrorCount <= 1`, `IntervalOfComm = 0`, `Timeout < 300`, or aggressive `Interval_H <= 50` across many `Always=1` blocks. Verified stable baseline for `9600` bps multi-PLC buses: `Timeout = 500`, `InitErrorCount = 5`, `IntervalOfComm = 20`, `Interval_H = 100`, `TryIntervalSecond = 1000`, plus `project.WinCache = 1`, `window.AlwaysCache = 1` (within the 30-window cap), and `CollectionAlwaysEnabled = 1` on Home summary tags.
3. **Clean Screen Deletion Hygiene**:
   - Removing a screen requires pruning dangling navigation widgets (`WordSw -> $ShowWindowId` / `WinOpBtn`) from both `Document` and `RuntimeDocument` of remaining windows, updating `UsingVariables`, deleting orphaned `task` / `taskDocument` / `eventItem` handlers, and verifying `project.StartWindowId`.
4. **Compile Speed Triage**:
   - Distinguish actual Compile duration (`Start -> Complete` timestamps in the Compile log, e.g., `IsCompiled = 0` rebuilding `RuntimeDocument` & `Check picture`) from IDE open/decrypt time (~15 MB `.hwdev`) or Ethernet HMI download transfer time.


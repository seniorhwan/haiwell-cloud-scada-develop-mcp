# ISA-101 HMI Engineering, Inline MCP App Preview & `.hwExport` Invariants

Load this reference when designing HMI screens, rendering previews, or exporting `.hwExport` XML for Haiwell Cloud SCADA Develop `3.50.x`.

## 1. Evidence-Based Human Factors (Adapt to Industry Domain)

- Match `industryDomain` (`PROCESS_CONTINUOUS`, `DISCRETE_MANUFACTURING`, `HYBRID_BATCH_CPG`) and lighting theme (`ISA_101_LIGHT`, `CONTROL_ROOM_DARK`, `HIGH_CONTRAST_TOUCH`).
- **Always enforce**: Redundant text coding alongside color (~8% male red-green CVD), saturated red/amber reserved for alarms/faults, WCAG contrast >= 4.5:1, touch targets >= 44×44 px, >= 12 px separation around `DANGER_ACTION` controls.
- **Avoid dogma**: Do not force refinery monochrome or artificial analog trends onto high-speed discrete packaging/assembly screens showing part counters and multi-state machine status.

## 2. Closed-Loop Spatial & Design Workflow

1. Build screens with `haiwell_hmi_template_instantiate`, `haiwell_hmi_pid_compile`, or `haiwell_hmi_screen_generate`.
2. Run `haiwell_hmi_design_audit` (`autoFix: true`) and `haiwell_hmi_spatial_verify` until `collisions === 0` and `outOfBounds === 0`.
3. Render visual proof via `haiwell_hmi_screen_render_svg` (pass `inline: true` when an MCP Apps host supports `ui://haiwell/hmi-preview` for live interactive zoom and tag inspection).

## 3. Physical Haiwell HMI Runtime `.hwExport` Compiler Invariants

- **Surface-Aware `TxtBlock`**: Embedded Linux Haiwell panels ignore `fill-opacity="0"` on `<textBlock>` and paint opaque backgrounds. Our compiler resolves the true enclosing surface color (`GROUP_PANEL` header/body, `STATION` `#334155` header, dark banners, canvas) automatically.
- **`ProjectSymbolText` (`DicSymTxt`) Guard**: Dynamic runtime widgets (`NumShowIput`, `TxtShowIput`, `Clock4`, `HWClock4`) are excluded from static language tables and `cst="0"` is stripped so `returnProjectLang` never resets live PLC values back to `"0"`/`"---"` on screen switch.
- **Zero-Error XML**: `BOOL` `<InitValue>` emits `"0"`/`"1"`, `NumShowIput` enforces `MaxValConvert > MinValConvert` + threshold defaults, and active-low lamps compile `invertDisplay: true` → `RvrsSt="true"`.

---
name: haiwell-scada
version: 2.14.0
description: >-
  Portable Agent Skill router for Haiwell Cloud SCADA Develop 3.50.x MCP
  (dual-spec MCP 2026-07-28 & 2025-03-26). Loads deep industrial engineering
  references on demand to keep context lean while preventing PLC register
  overlaps, RS-485 ClearData zero-wipes, HMI text clipping, and unsafe OT writes.
---

# Haiwell Cloud SCADA Develop — Modular Agent Skill (v2.14.0)

Use the default 3-tool ultra-low-token gateway (`haiwell_discover`, `haiwell_call`, `haiwell_execute`) to work with all 76 tools (~1K upfront tokens). Batch multi-step mutations in `haiwell_execute` (`mode: "pipeline"` or `"code"`).

## On-Demand Engineering References

Read ONLY the reference matching your current task:

| Task Domain | Read Reference |
| :--- | :--- |
| Multi-vendor PLC addressing, word-span overlaps, IEC 61131-3 ST/LD/FBD, RS-485 `CDevice::ClearData()` | `references/plc-addressing-and-rs485.md` |
| ISA-101 / Discrete HMI layout, inline `ui://haiwell/hmi-preview`, `.hwExport` XML, `TxtBlock` & `ProjectSymbolText` invariants | `references/hmi-isa101-and-hwexport.md` |
| Live Modbus TCP loop-checks, encrypted `.hwdev` 32-bit sync, MRTR elicitation, out-of-band human approvals & FAT | `references/live-commissioning-and-safety.md` |

## Non-Negotiable Core Rules

1. **Snapshot before bulk mutations**: Call `haiwell_project_snapshot_rollback` (`CREATE`) before editing tags, logic, or screens.
2. **Respect honest execution modes**: Filter by `executionMode` (`LIVE_HARDWARE` 11, `FILE_COMPILER` 23, `OFFLINE_WORKSPACE` 42) in `haiwell_discover`.
3. **Never bypass OT approval gates**: Live PLC writes and hardware deploys require out-of-band operator approval (via URL-mode elicitation or `POST /api/approvals/:challengeId/approve`), never form-mode secrets.
4. **Spill large artifacts**: Keep default `haiwell://artifact/<id>` receipts unless raw inline SVG/XML is specifically required for `ui://haiwell/hmi-preview` or file export.
5. **Download full engineering PDFs**: Call `haiwell_project_export_pdf` (or read `haiwell://project/{projectId}/documentation.pdf` / `GET /api/projects/:projectId/documentation.pdf`) to export vector HMI diagrams, system topology, all variables, PLC logic, alarms, and safety audit findings in EN, ZH, or bilingual layout.

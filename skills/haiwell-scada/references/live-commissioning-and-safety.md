# Live Hardware Commissioning, `.hwdev` Sync & OT Approval Safety

Load this reference when interacting with `LIVE_HARDWARE` tools (`haiwell_plc_live_*`, `haiwell_project_import_hwdev`, `haiwell_hwdev_diff_plan`, `haiwell_desktop_*`, `haiwell_approval_gate_manage`).

## 1. Fail-Closed Network & Hardware Boundaries

- **Modbus TCP allowlist**: Live probes (`haiwell_plc_live_probe`), point-to-point loop-checks (`haiwell_plc_loop_check`), and gated writes (`haiwell_plc_live_write_gated`) fail closed unless the target IPv4/CIDR is explicitly listed in `HAIWELL_LIVE_PLC_ALLOWLIST`.
- **4-Mode 32-bit Endianness Verification**: Always verify `ABCD` / `CDAB` / `BADC` / `DCBA` register byte order with read-only `haiwell_plc_live_probe` before writing floating-point or 32-bit setpoints.

## 2. Out-of-Band Human Approval (MRTR URL Elicitation)

- Live PLC writes (`haiwell_plc_live_write_gated`) and target HMI hardware rollouts (`haiwell_release_package_build` with `proposeHardwareDeploy: true`) NEVER execute directly from an LLM turn.
- They emit a SHA-256 payload-bound challenge (`challengeId`). On `2026-07-28` clients supporting URL elicitation, the server returns an `inputRequired` URL prompt pointing to `/api/approvals/:challengeId`.
- Operators approve out-of-band using `HAIWELL_APPROVAL_ADMIN_TOKEN`; never request or accept secrets through form-mode elicitation.

## 3. Encrypted `.hwdev` Round-Trip & Desktop Guard

- Inspect brownfield `.hwdev` projects with `haiwell_project_import_hwdev` and preview semantic changes via `haiwell_hwdev_diff_plan` before patching.
- Keep `abortIfScadaDevelopRunning: true` (default) so headless `.hwdev` deployment refuses to corrupt a project open in `ScadaDevelop.exe`, and ensure `IsCompiled = 0` triggers a clean rebuild before `haiwell_desktop_compile_hwrun`.
- Complete `haiwell_fat_suite_run` and `haiwell_project_audit_safety` (`deploymentReady: true`) prior to release packaging.

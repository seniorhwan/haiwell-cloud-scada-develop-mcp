# PLC Addressing, IEC 61131-3 & RS-485 `CDevice::ClearData()` Reference

Load this reference when configuring PLC drivers, register maps, tags, IEC 61131-3 POUs, or RS-485 serial devices.

## 1. Multi-Vendor Address Validation & Word-Span Guards

- Always call `haiwell_device_validate_address` with the device's `protocol` and `addressOffset` (`BASE_0` vs `BASE_1`) before batch-upserting tags.
- 32-bit types (`INT32`, `UINT32`, `FLOAT32`, `BCD32`) occupy **2 contiguous 16-bit registers**; `FLOAT64` occupies **4 registers**. Never overlap register word spans.
- When importing tags across multiple PLCs into one project, pass `autoPrefixOnDeviceConflict: true` to `haiwell_tag_upsert_batch` to prevent silent overwrites.

## 2. RS-485 `CDevice::ClearData()` Zero-Wipe Prevention (Field-Hardened)

On real Haiwell HMI/SCADA deployments communicating over RS-485 (`MODBUS_RTU` / `HAIWELL_PLC_RTU`), aggressive retry/timeout settings cause the driver to trigger `CDevice::ClearData()` under transient bus noise — silently zeroing live production counters and cumulative totals.

Always run `haiwell_project_audit_safety` before deployment to check:
- `AUD-RS485-CLEAR-DATA-RISK`: Ensures `retryCount`, `initErrorCount`, `timeoutMs`, and `intervalOfCommMs` have safe margins against spurious zero-wipes.
- `AUD-RS485-BUS-CONTENTION`: Flags shared serial COM ports with conflicting poll cycles or excessive scan load.
- `AUD-SCREEN-CACHE`: Verifies `winCache` / `alwaysCacheWindowIds` are configured so rapid screen switches don't stall live polling.

## 3. IEC 61131-3 & Strict-ES5 Haiwell Scripts

- Resolve every `ERROR` diagnostic from `haiwell_iec61131_validate` (unbounded `WHILE`/`REPEAT`, literal div-by-zero, writes to `%IX`/`%IW`, LD double-coil, FBD algebraic loops) before calling `haiwell_iec61131_pou_save`.
- Author Haiwell runtime scripts in Strict-ES5 using `Variable.GetByFullName` / `Variable.SetByFullName` and validate via `haiwell_script_validate`.

/**
 * Live Hardware Commissioning, 32-bit Encrypted .hwdev Sync/Deploy/Compile,
 * Live Modbus TCP Loop-Checks, Human-Approval Gate, FAT Suite & Release Packaging Tools.
 */

import { z } from "zod";
import {
  compileHwdevToHwrunHeadless,
  createNewHaiwellProjectOnDesktop,
  deployHwExportToDesktop,
  inspectHaiwellDesktopInstallation,
  inspectHwdevHeadless,
  launchHaiwellDesktop,
} from "../desktopAutomation";
import { runFatSuite } from "../fatSuiteRunner";
import { defaultHumanApprovalGate } from "../humanApprovalGate";
import {
  buildProjectFromHwdevSnapshot,
  buildVersionedReleasePackage,
  computeSemanticHwdevDiff,
} from "../hwdevSyncEngine";
import {
  checkPlcHostAllowlist,
  decode32BitAllOrders,
  decodeRegistersForTagType,
  readModbusBits,
  readModbusRegisters,
  runProjectModbusLoopCheck,
  writeModbusMultipleCoils,
  writeModbusMultipleRegisters,
  writeModbusSingleCoil,
  writeModbusSingleRegister,
} from "../liveModbusClient";
import { compileProjectToHwExport } from "../hwExportCompiler";
import { buildProjectExportBundle, runProjectSafetyAudit } from "../projectAuditAndExport";
import { DEFAULT_PROJECT_ID, defineTool, getOwnTag, type HaiwellToolDefinition } from "./shared";
import type { FatScenarioSpec, HwdevInspectSnapshot } from "../types";

export const LIVE_HARDWARE_TOOLS: HaiwellToolDefinition[] = [
  // =========================================================================
  // 17. LIVE WINDOWS DESKTOP AUTOMATION BRIDGE (Scada.Develop.exe)
  // =========================================================================
  defineTool({
    name: 'haiwell_desktop_inspect',
    domain: 'hmi',
    haiwellFeature: 'Haiwell Cloud Scada Desktop Installation & Localized UI Label Inspector',
    safetyTier: 'read',
    description:
      'Inspect the local Windows HaiwellScada3 installation directory, locate Scada.Develop.exe, read config.ini language settings, and parse Language/*.lng to resolve localized UI menu/dialog labels.',
    inputSchema: z
      .object({
        installDir: z.string().max(260).optional(),
      })
      .strict(),
    sampleInput: {},
    handler: (input) => inspectHaiwellDesktopInstallation(input.installDir),
  }),

  defineTool({
    name: 'haiwell_desktop_launch',
    domain: 'hmi',
    haiwellFeature: 'Splash-Safe Haiwell Cloud Scada Desktop Launcher & Window Attacher',
    safetyTier: 'design',
    description:
      'Launch Scada.Develop.exe (or attach to an already-running instance), wait strictly for the main "Haiwell Cloud Scada" window (skipping the startup splash screen), and optionally open an existing .hwdev file. On non-Windows hosts or when dryRun=true, returns the verified PowerShell script without executing.',
    inputSchema: z
      .object({
        installDir: z.string().max(260).optional(),
        projectFilePath: z.string().max(300).optional(),
        timeoutSec: z.number().int().min(5).max(120).default(25),
        dryRun: z.boolean().default(false),
      })
      .strict(),
    sampleInput: { timeoutSec: 25, dryRun: true },
    handler: async (input) => launchHaiwellDesktop(input),
  }),

  defineTool({
    name: 'haiwell_desktop_new_project',
    domain: 'hmi',
    haiwellFeature: 'Windows UIA New .hwdev Project Wizard Automator',
    safetyTier: 'design',
    description:
      'Automate creating a new .hwdev project inside a running Haiwell Cloud Scada desktop window using UIA MenuItem traversal, adjacent-Label ComboBox selection (runtime platform, device model, resolution), network port configuration, and try/finally clipboard restoration. Supports dryRun=true and non-Windows script generation.',
    inputSchema: z.object({
      projectName: z
        .string()
        .min(1)
        .max(50, 'Haiwell project name length limit is 50 characters.')
        .refine((v) => !/[,|=]/.test(v), 'Haiwell project name cannot contain illegal characters (, | =).'),
      saveDirectory: z.string().max(300).optional(),
      runtimePlatform: z.string().min(1).max(64).default('Cloud HMI'),
      deviceModel: z.string().min(1).max(64).default('Haiwell HMI B7H'),
      resolution: z.string().min(3).max(32).default('1024x600'),
      networkProjectPort: z.number().int().min(1024).max(65535).default(8888),
      installDir: z.string().max(260).optional(),
      dryRun: z.boolean().default(false),
    }),
    sampleInput: {
      projectName: 'Chiller_Plant_01',
      runtimePlatform: 'Cloud HMI',
      deviceModel: 'Haiwell HMI B7H',
      resolution: '1024x600',
      networkProjectPort: 8888,
      dryRun: true,
    },
    handler: async (input) => createNewHaiwellProjectOnDesktop(input),
  }),

  defineTool({
    name: 'haiwell_desktop_deploy_hwexport',
    domain: 'hmi',
    haiwellFeature: 'Zero-Touch Headless .hwExport Direct Deployer into Haiwell .hwdev',
    safetyTier: 'design',
    description:
      'Compiles the project to official Haiwell .hwExport XML (with WordSw->$ShowWindowId navigation, embedded PNG icons, optional variable groups & tasks) and imports it DIRECTLY and HEADLESSLY into the target encrypted .hwdev via Haiwell 3.50.x official 32-bit .NET assemblies — zero GUI, zero mouse/keyboard, zero UAC, zero Python, with automatic .hwdev.bak backup and rollback on error. Supports dryRun=true and legacy watcher_or_bat fallback.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      hwdevPath: z.string().min(1).max(300),
      outputDir: z.string().min(1).max(300),
      inboxDir: z.string().max(300).optional(),
      installDir: z.string().max(260).optional(),
      fileName: z.string().max(120).optional(),
      screenIds: z.array(z.string()).optional(),
      startWindowId: z.number().int().min(1).max(9999).default(2),
      language: z.enum(['en_0', 'zh_0']).default('en_0'),
      variableFullNameOverrides: z.record(z.string(), z.string()).optional(),
      exportVariableGroups: z
        .array(
          z.object({
            groupName: z.string().min(1).max(80),
            tagNames: z.array(z.string().min(1)).min(1),
          })
        )
        .optional(),
      exportTasks: z
        .array(
          z.object({
            name: z.string().min(1).max(80),
            script: z.string(),
            memo: z.string().max(200).optional(),
          })
        )
        .optional(),
      deleteWindowPrefixes: z.array(z.string()).optional(),
      enableAlwaysCollectFullNames: z.array(z.string().min(1)).optional(),
      upsertTasks: z
        .array(
          z.object({
            name: z.string().min(1).max(80),
            script: z.string(),
            memo: z.string().max(200).optional(),
          })
        )
        .optional(),
      replaceExistingVariableGroups: z.boolean().default(true),
      startupWindowId: z.number().int().min(1).max(9999).optional(),
      winCache: z.boolean().optional(),
      alwaysCacheWindowIds: z.array(z.number().int().min(1).max(99999)).optional(),
      deviceCommTuning: z
        .object({
          deviceNames: z.array(z.string().min(1)).optional(),
          timeoutMs: z.number().int().min(50).max(30000).optional(),
          initErrorCount: z.number().int().min(1).max(50).optional(),
          intervalOfCommMs: z.number().int().min(0).max(5000).optional(),
          highSpeedMs: z.number().int().min(10).max(60000).optional(),
          tryIntervalMs: z.number().int().min(100).max(60000).optional(),
        })
        .optional(),
      markUncompiledOnChange: z.boolean().default(true),
      abortIfScadaDevelopRunning: z.boolean().default(true),
      deployMode: z.enum(['auto', 'headless', 'watcher_or_bat']).default('auto'),
      createBackup: z.boolean().default(true),
      dryRun: z.boolean().default(false),
      waitTimeoutMs: z.number().int().min(1000).max(120000).default(45000),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      hwdevPath: 'C:\\Users\\<user>\\Documents\\Haiwell Scada\\Temporary\\Project1.hwdev',
      outputDir: 'C:\\Users\\<user>\\Documents\\haiwell_exports',
      startWindowId: 2,
      dryRun: true,
    },
    handler: async (input, store) => {
      const project = store.getProject(input.projectId);
      const resolvedVarGroups = input.exportVariableGroups?.map((vg) => ({
        groupName: vg.groupName,
        tags: vg.tagNames.map((tn) => {
          const found = getOwnTag(project, tn);
          if (!found) {
            throw new Error(`TAG_NOT_FOUND: Tag "${tn}" referenced in exportVariableGroups "${vg.groupName}" does not exist.`);
          }
          return found;
        }),
      }));
      const compiled = compileProjectToHwExport(project, {
        screenIds: input.screenIds,
        startWindowId: input.startWindowId,
        language: input.language,
        variableFullNameOverrides: input.variableFullNameOverrides,
        exportVariableGroups: resolvedVarGroups,
        exportTasks: input.exportTasks,
      });
      const deployment = await deployHwExportToDesktop({
        xml: compiled.xml,
        fileName: input.fileName ?? compiled.fileName,
        hwdevPath: input.hwdevPath,
        outputDir: input.outputDir,
        inboxDir: input.inboxDir,
        installDir: input.installDir,
        deleteWindowPrefixes: input.deleteWindowPrefixes,
        enableAlwaysCollectFullNames: input.enableAlwaysCollectFullNames,
        upsertTasks: input.upsertTasks,
        replaceExistingVariableGroups: input.replaceExistingVariableGroups,
        startupWindowId: input.startupWindowId,
        winCache: input.winCache,
        alwaysCacheWindowIds: input.alwaysCacheWindowIds,
        deviceCommTuning: input.deviceCommTuning,
        markUncompiledOnChange: input.markUncompiledOnChange,
        abortIfScadaDevelopRunning: input.abortIfScadaDevelopRunning,
        deployMode: input.deployMode,
        createBackup: input.createBackup,
        dryRun: input.dryRun,
        waitTimeoutMs: input.waitTimeoutMs,
      });
      return {
        screensExported: compiled.screensExported,
        widgetsExported: compiled.widgetsExported,
        variablesBound: compiled.variablesBound,
        ...deployment,
      };
    },
  }),

  // =========================================================================
  // END-TO-END AUTOMATION TOOLS (Milestones 1–4)
  // =========================================================================

  // 67. Bidirectional Encrypted .hwdev Importer (32-bit Haiwell .NET APIs)
  defineTool({
    name: 'haiwell_project_import_hwdev',
    domain: 'project',
    haiwellFeature: 'Brownfield .hwdev Project Importer (32-bit .NET API)',
    safetyTier: 'design',
    description:
      'Imports an existing encrypted Haiwell .hwdev project into the MCP workspace using Haiwell 3.50.x 32-bit .NET APIs (Scada.Project.Project.Load + sqlite_master schema introspection), or hydrates from a pre-extracted inspection snapshot on non-Windows hosts.',
    inputSchema: z.object({
      hwdevPath: z.string().min(1),
      projectId: z.string().regex(/^[a-zA-Z0-9_-]{2,64}$/).optional(),
      projectName: z.string().min(1).max(120).optional(),
      installDir: z.string().optional(),
      overwrite: z.boolean().default(false),
      dryRun: z.boolean().default(false),
      snapshot: z.record(z.string(), z.unknown()).optional(),
    }),
    sampleInput: {
      hwdevPath: 'C:\\HaiwellProjects\\PlantLine.hwdev',
      projectId: 'prj_brownfield_line',
      dryRun: true,
    },
    handler: async (input, store) => {
      let snapshot: HwdevInspectSnapshot | null = null;
      let inspectScript: string | undefined;

      if (input.snapshot) {
        snapshot = input.snapshot as unknown as HwdevInspectSnapshot;
      } else {
        const res = await inspectHwdevHeadless({
          hwdevPath: input.hwdevPath,
          installDir: input.installDir,
        });
        inspectScript = res.script;
        if (!res.ok || !res.snapshot) {
          return {
            imported: false,
            mode: res.mode,
            hwdevPath: input.hwdevPath,
            error: res.error ?? 'HEADLESS_HWDEV_INSPECT_UNAVAILABLE',
            inspectScript,
          };
        }
        snapshot = res.snapshot as unknown as HwdevInspectSnapshot;
      }

      const hydrated = buildProjectFromHwdevSnapshot(snapshot, {
        projectId: input.projectId,
        projectName: input.projectName,
      });

      if (input.dryRun) {
        return {
          imported: false,
          mode: 'DRY_RUN',
          projectId: hydrated.id,
          projectName: hydrated.name,
          counts: {
            schemaTables: snapshot.schema?.length ?? 0,
            devices: hydrated.devices.length,
            tags: Object.keys(hydrated.tags).length,
            screens: hydrated.screens.length,
            scripts: hydrated.scripts.length,
            eventTriggers: hydrated.eventTriggers.length,
            alarms: hydrated.alarms.length,
          },
          schema: snapshot.schema ?? [],
          inspectScript,
        };
      }

      const exists = store.listProjects().some((p) => p.id === hydrated.id);
      if (exists && !input.overwrite) {
        throw new Error(
          `PROJECT_ALREADY_EXISTS: Project "${hydrated.id}" already exists. Pass overwrite: true or choose a new projectId.`
        );
      }

      const saved = store.saveProject(hydrated);
      return {
        imported: true,
        projectId: saved.id,
        projectName: saved.name,
        revision: saved.revision,
        hwdevPath: input.hwdevPath,
        counts: {
          schemaTables: snapshot.schema?.length ?? 0,
          devices: saved.devices.length,
          tags: Object.keys(saved.tags).length,
          screens: saved.screens.length,
          scripts: saved.scripts.length,
          eventTriggers: saved.eventTriggers.length,
          alarms: saved.alarms.length,
        },
        schema: snapshot.schema ?? [],
      };
    },
  }),

  // 68. Semantic Pre-Deploy .hwdev Diff Planner
  defineTool({
    name: 'haiwell_hwdev_diff_plan',
    domain: 'project',
    haiwellFeature: 'Semantic Pre-Deploy .hwdev Diff Planner',
    safetyTier: 'read',
    description:
      'Computes a semantic pre-deployment diff between a workspace HaiwellProject and an existing .hwdev file (or pre-extracted inspection snapshot), categorizing added/modified/removed devices, variables, screens, tasks, events, and alarms with OT risk levels.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      hwdevPath: z.string().min(1),
      installDir: z.string().optional(),
      snapshot: z.record(z.string(), z.unknown()).optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      hwdevPath: 'C:\\HaiwellProjects\\ChillerPlant.hwdev',
    },
    handler: async (input, store) => {
      const project = store.getProject(input.projectId);
      let snapshot: HwdevInspectSnapshot;
      if (input.snapshot) {
        snapshot = input.snapshot as unknown as HwdevInspectSnapshot;
      } else {
        const res = await inspectHwdevHeadless({
          hwdevPath: input.hwdevPath,
          installDir: input.installDir,
        });
        if (!res.ok || !res.snapshot) {
          return {
            ok: false,
            mode: res.mode,
            hwdevPath: input.hwdevPath,
            error: res.error ?? 'HEADLESS_HWDEV_INSPECT_UNAVAILABLE',
            inspectScript: res.script,
          };
        }
        snapshot = res.snapshot as unknown as HwdevInspectSnapshot;
      }
      return computeSemanticHwdevDiff(project, snapshot);
    },
  }),

  // 69. Live Read-Only Modbus TCP Bench Probe + 4-Mode 32-Bit Endianness Matrix
  defineTool({
    name: 'haiwell_plc_live_probe',
    domain: 'devices',
    haiwellFeature: 'Live Read-Only Modbus TCP Probe & 32-Bit Endianness Diagnostic',
    safetyTier: 'read',
    description:
      'Executes a strictly read-only live Modbus TCP read (FC 1/2/3/4) against an allowlisted bench/factory PLC (HAIWELL_LIVE_PLC_ALLOWLIST). Automatically decodes 32-bit FLOAT32/INT32/UINT32 values across all 4 byte orders (ABCD, CDAB, BADC, DCBA) to eliminate word-swap commissioning bugs.',
    inputSchema: z.object({
      host: z.string().min(7).max(64),
      port: z.number().int().min(1).max(65535).default(502),
      unitId: z.number().int().min(0).max(255).default(1),
      functionCode: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).default(3),
      startAddress: z.number().int().min(0).max(65535),
      quantity: z.number().int().min(1).max(125).default(2),
      dataType: z
        .enum(['BOOL', 'INT16', 'UINT16', 'INT32', 'UINT32', 'FLOAT32', 'FLOAT64', 'STRING', 'BCD16', 'BCD32'])
        .optional(),
      byteOrder: z.enum(['ABCD', 'CDAB', 'BADC', 'DCBA']).default('CDAB'),
      timeoutMs: z.number().int().min(200).max(10000).default(2000),
    }),
    sampleInput: {
      host: '192.168.1.50',
      port: 502,
      unitId: 1,
      functionCode: 3,
      startAddress: 0,
      quantity: 2,
      dataType: 'FLOAT32',
      byteOrder: 'CDAB',
    },
    handler: async (input) => {
      const reqOpts = {
        host: input.host,
        port: input.port,
        unitId: input.unitId,
        timeoutMs: input.timeoutMs,
      };
      if (input.functionCode === 1 || input.functionCode === 2) {
        const res = await readModbusBits(reqOpts, input.functionCode, input.startAddress, input.quantity);
        return {
          readOnly: true,
          host: input.host,
          port: input.port,
          unitId: input.unitId,
          functionCode: input.functionCode,
          startAddress: input.startAddress,
          quantity: input.quantity,
          latencyMs: res.latencyMs,
          bits: res.bits,
        };
      }
      const res = await readModbusRegisters(reqOpts, input.functionCode, input.startAddress, input.quantity);
      const decodedValue = input.dataType
        ? decodeRegistersForTagType(res.registers, input.dataType, input.byteOrder)
        : undefined;
      const endiannessMatrix =
        res.registers.length >= 2 ? decode32BitAllOrders(res.registers[0], res.registers[1]) : undefined;
      return {
        readOnly: true,
        host: input.host,
        port: input.port,
        unitId: input.unitId,
        functionCode: input.functionCode,
        startAddress: input.startAddress,
        quantity: input.quantity,
        latencyMs: res.latencyMs,
        registers: res.registers,
        registersHex: res.registers.map((r) => `0x${r.toString(16).padStart(4, '0').toUpperCase()}`),
        decodedValue,
        byteOrder: input.byteOrder,
        endiannessMatrix,
      };
    },
  }),

  // 70. Automated Point-to-Point Live PLC I/O Loop-Check Sweep
  defineTool({
    name: 'haiwell_plc_loop_check',
    domain: 'devices',
    haiwellFeature: 'Automated Point-to-Point Live PLC I/O Loop-Check',
    safetyTier: 'read',
    description:
      'Sweeps all Modbus-mapped PLC tags in a project against a live allowlisted bench PLC (read-only), verifying register reachability, scaled engineering bounds, latency, and detecting 32-bit word-order mismatches.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      deviceId: z.string().optional(),
      host: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      unitId: z.number().int().min(0).max(255).optional(),
      tagNames: z.array(z.string()).optional(),
      timeoutMs: z.number().int().min(200).max(10000).default(2000),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      timeoutMs: 2000,
    },
    handler: async (input, store) => {
      const project = store.getProject(input.projectId);
      return runProjectModbusLoopCheck(project, {
        deviceId: input.deviceId,
        host: input.host,
        port: input.port,
        unitId: input.unitId,
        tagNames: input.tagNames,
        timeoutMs: input.timeoutMs,
      });
    },
  }),

  // 71. Human-Approval-Gated Live Modbus TCP Write (FC 5/6/15/16)
  defineTool({
    name: 'haiwell_plc_live_write_gated',
    domain: 'devices',
    haiwellFeature: 'Cryptographically Human-Approved Live PLC Write',
    safetyTier: 'control_guarded',
    description:
      'Executes a physical Modbus TCP write (FC 5/6/15/16) ONLY with a valid, single-use, server-verified human approval token bound to the exact host + write payload SHA-256. Calling without approvalToken safely creates a pending Human Approval Challenge instead of writing.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      host: z.string().min(7).max(64),
      port: z.number().int().min(1).max(65535).default(502),
      unitId: z.number().int().min(0).max(255).default(1),
      functionCode: z.union([z.literal(5), z.literal(6), z.literal(15), z.literal(16)]),
      startAddress: z.number().int().min(0).max(65535),
      values: z.union([
        z.boolean(),
        z.number().int().min(0).max(65535),
        z.array(z.boolean()).min(1).max(128),
        z.array(z.number().int().min(0).max(65535)).min(1).max(123),
      ]),
      reason: z.string().min(4).max(300),
      approvalToken: z.string().optional(),
      ttlSeconds: z.number().int().min(30).max(1800).default(300),
      timeoutMs: z.number().int().min(200).max(10000).default(2500),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      host: '192.168.1.50',
      port: 502,
      unitId: 1,
      functionCode: 6,
      startAddress: 100,
      values: 700,
      reason: 'Commissioning setpoint verification step 2',
    },
    handler: async (input, store) => {
      const project = store.getProject(input.projectId);
      const allow = checkPlcHostAllowlist(input.host);
      if (!allow.allowed) {
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'LIVE_PLC_WRITE_BLOCKED',
          target: `${input.host}:${input.port}`,
          outcome: 'BLOCKED',
          detail: allow.reason ?? 'Host not allowlisted',
        });
        throw new Error(allow.reason ?? 'PLC_HOST_NOT_ALLOWLISTED');
      }

      const writePayload = {
        host: input.host,
        port: input.port,
        unitId: input.unitId,
        functionCode: input.functionCode,
        startAddress: input.startAddress,
        values: input.values,
      };

      if (!input.approvalToken) {
        const challenge = defaultHumanApprovalGate.proposeAction({
          actionType: 'LIVE_PLC_WRITE',
          projectId: project.id,
          targetHost: input.host,
          summary: `Modbus FC${input.functionCode} write @ ${input.host}:${input.port} unit ${input.unitId} addr ${input.startAddress}: ${input.reason}`,
          payload: writePayload,
          ttlSeconds: input.ttlSeconds,
        });
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'LIVE_PLC_WRITE_PROPOSED',
          target: `${input.host}:${input.port}@${input.startAddress}`,
          outcome: 'BLOCKED',
          detail: `Awaiting human approval (challengeId=${challenge.challengeId}, sha256=${challenge.payloadSha256.slice(0, 16)}…).`,
        });
        return {
          executed: false,
          requiresHumanApproval: true,
          challenge,
          humanApprovalEndpoint: `POST /api/approvals/${challenge.challengeId}/approve`,
          message:
            'Physical PLC write blocked pending out-of-band human sign-off. Have the commissioning engineer approve this challenge and re-invoke with the issued approvalToken.',
        };
      }

      const check = defaultHumanApprovalGate.verifyAndConsumeToken({
        approvalToken: input.approvalToken,
        actionType: 'LIVE_PLC_WRITE',
        projectId: project.id,
        targetHost: input.host,
        payload: writePayload,
      });
      if (!check.valid) {
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'LIVE_PLC_WRITE_REJECTED',
          target: `${input.host}:${input.port}@${input.startAddress}`,
          outcome: 'BLOCKED',
          detail: check.reason ?? 'Invalid human approval token',
        });
        throw new Error(`HUMAN_APPROVAL_FAILED: ${check.reason}`);
      }

      const reqOpts = {
        host: input.host,
        port: input.port,
        unitId: input.unitId,
        timeoutMs: input.timeoutMs,
      };

      let writeResult: unknown;
      if (input.functionCode === 5) {
        writeResult = await writeModbusSingleCoil(reqOpts, input.startAddress, Boolean(input.values));
      } else if (input.functionCode === 6) {
        writeResult = await writeModbusSingleRegister(reqOpts, input.startAddress, Number(input.values));
      } else if (input.functionCode === 15) {
        const arr = Array.isArray(input.values) ? input.values.map(Boolean) : [Boolean(input.values)];
        writeResult = await writeModbusMultipleCoils(reqOpts, input.startAddress, arr);
      } else {
        const arr = Array.isArray(input.values) ? input.values.map(Number) : [Number(input.values)];
        writeResult = await writeModbusMultipleRegisters(reqOpts, input.startAddress, arr);
      }

      store.appendAudit(project, {
        actor: `human:${check.challenge?.approvedBy ?? 'operator'}`,
        action: 'LIVE_PLC_WRITE_EXECUTED',
        target: `${input.host}:${input.port}@${input.startAddress}`,
        outcome: 'ALLOWED',
        detail: `FC${input.functionCode} approved by ${check.challenge?.approvedBy} (challenge ${check.challenge?.challengeId}): ${input.reason}`,
      });

      return {
        executed: true,
        approvedBy: check.challenge?.approvedBy,
        challengeId: check.challenge?.challengeId,
        payloadSha256: check.challenge?.payloadSha256,
        result: writeResult,
      };
    },
  }),

  // 72. Declarative Multi-Step FAT Scenario Suite Runner
  defineTool({
    name: 'haiwell_fat_suite_run',
    domain: 'simulation',
    haiwellFeature: 'Declarative Multi-Step FAT Commissioning Suite Runner',
    safetyTier: 'read',
    description:
      'Executes a declarative multi-step Factory Acceptance Test (FAT) scenario suite across simulated time on isolated project clones (testing ST POUs, Haiwell JS scripts, ISA-18.2 alarm timers, and SIL E-Stop drops), returning a SHA-256 signed JSON + Markdown commissioning certificate.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      scenarios: z
        .array(
          z.object({
            id: z.string().min(1),
            name: z.string().min(1),
            description: z.string().optional(),
            initialTagValues: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).optional(),
            steps: z
              .array(
                z.object({
                  name: z.string().min(1),
                  injectTagValues: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).optional(),
                  injectRawAdcValues: z.record(z.string(), z.number()).optional(),
                  steps: z.number().int().min(1).max(50).optional(),
                  scanIntervalMs: z.number().int().min(50).max(60000).optional(),
                  eStopTagName: z.string().optional(),
                  enforceEStopSafeState: z.boolean().optional(),
                  assertions: z
                    .array(
                      z.object({
                        kind: z.enum([
                          'TAG_EQUALS',
                          'TAG_RANGE',
                          'ALARM_ACTIVE',
                          'ALARM_INACTIVE',
                          'ESTOP_TRIPPED',
                          'OUTPUT_SAFE',
                        ]),
                        tagName: z.string().optional(),
                        alarmId: z.string().optional(),
                        expectedValue: z.union([z.number(), z.boolean(), z.string()]).optional(),
                        min: z.number().optional(),
                        max: z.number().optional(),
                        tolerance: z.number().min(0).optional(),
                        description: z.string().optional(),
                      })
                    )
                    .min(1),
                })
              )
              .min(1),
          })
        )
        .optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      return runFatSuite(project, input.scenarios as FatScenarioSpec[] | undefined);
    },
  }),

  // 73. Headless .hwdev -> .hwrun Compiler & Compiler Diagnostic Parser
  defineTool({
    name: 'haiwell_desktop_compile_hwrun',
    domain: 'hmi',
    haiwellFeature: 'Headless .hwdev -> .hwrun Build Pipeline & Diagnostic Parser',
    safetyTier: 'design',
    description:
      'Invokes Haiwell Cloud SCADA 3.50.x 32-bit .NET assemblies on Windows to compile a .hwdev project into a deployable .hwrun runtime binary, parsing compiler diagnostics and computing the .hwrun SHA-256 digest (clean dry-run / fallback diagnostic on non-Windows hosts).',
    inputSchema: z.object({
      hwdevPath: z.string().min(1),
      outputHwrunPath: z.string().optional(),
      installDir: z.string().optional(),
      captureRealRenderDir: z.string().optional(),
      dryRun: z.boolean().default(false),
      timeoutMs: z.number().int().min(5000).max(180000).default(60000),
    }),
    sampleInput: {
      hwdevPath: 'C:\\HaiwellProjects\\ChillerPlant.hwdev',
      dryRun: true,
    },
    handler: async (input) => {
      return compileHwdevToHwrunHeadless({
        hwdevPath: input.hwdevPath,
        outputHwrunPath: input.outputHwrunPath,
        installDir: input.installDir,
        captureRealRenderDir: input.captureRealRenderDir,
        dryRun: input.dryRun,
        timeoutMs: input.timeoutMs,
      });
    },
  }),

  // 74. Out-of-Band Human Approval Challenge Proposal & Status Inspector (NEVER Self-Approves)
  defineTool({
    name: 'haiwell_approval_gate_manage',
    domain: 'security',
    haiwellFeature: 'Two-Phase Cryptographic Human-Approval Gate (Propose & Inspect Only)',
    safetyTier: 'read',
    description:
      'Proposes an irreversible physical action (LIVE_PLC_WRITE or HMI_RUNTIME_DEPLOY) for human engineer review, or inspects the status of pending/approved challenges. Strictly non-approving: tokens can only be minted out-of-band by a human via POST /api/approvals/:challengeId/approve.',
    inputSchema: z.object({
      action: z.enum(['PROPOSE', 'STATUS', 'LIST']),
      challengeId: z.string().optional(),
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      statusFilter: z.enum(['PENDING', 'APPROVED', 'CONSUMED', 'REJECTED', 'EXPIRED']).optional(),
      actionType: z.enum(['LIVE_PLC_WRITE', 'HMI_RUNTIME_DEPLOY']).optional(),
      targetHost: z.string().optional(),
      summary: z.string().optional(),
      payload: z.record(z.string(), z.unknown()).optional(),
      ttlSeconds: z.number().int().min(30).max(1800).default(300),
    }),
    sampleInput: {
      action: 'LIST',
      statusFilter: 'PENDING',
    },
    handler: (input) => {
      if (input.action === 'LIST') {
        return {
          challenges: defaultHumanApprovalGate.listChallenges({
            status: input.statusFilter,
          }),
          humanApprovalEndpointTemplate: 'POST /api/approvals/{challengeId}/approve',
        };
      }
      if (input.action === 'STATUS') {
        if (!input.challengeId) {
          throw new Error('CHALLENGE_ID_REQUIRED: Provide challengeId for action="STATUS".');
        }
        const ch = defaultHumanApprovalGate.getChallenge(input.challengeId);
        if (!ch) throw new Error(`CHALLENGE_NOT_FOUND: No challenge "${input.challengeId}".`);
        return { challenge: ch };
      }
      if (!input.actionType || !input.targetHost || !input.summary) {
        throw new Error('MISSING_PROPOSAL_FIELDS: action="PROPOSE" requires actionType, targetHost, and summary.');
      }
      const challenge = defaultHumanApprovalGate.proposeAction({
        actionType: input.actionType,
        projectId: input.projectId,
        targetHost: input.targetHost,
        summary: input.summary,
        payload: input.payload ?? {},
        ttlSeconds: input.ttlSeconds,
      });
      return {
        challenge,
        humanApprovalEndpoint: `POST /api/approvals/${challenge.challengeId}/approve`,
      };
    },
  }),

  // 75. Versioned Release & Rollback Packager (with Gated HMI Deploy Handoff)
  defineTool({
    name: 'haiwell_release_package_build',
    domain: 'project',
    haiwellFeature: 'Versioned Release Bundle, SHA-256 Manifest & Rollback Packager',
    safetyTier: 'design',
    description:
      'Assembles a versioned release + rollback package containing compiled .hwExport XML (with events), pre-deploy safety audit, automated FAT commissioning certificate, optional semantic .hwdev diff, rollback PowerShell script, and SHA-256 manifest. Supports human-approved HMI hardware deployment handoff.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      includeFatSuite: z.boolean().default(true),
      includeProjectEvents: z.boolean().default(true),
      hwdevSnapshot: z.record(z.string(), z.unknown()).optional(),
      outputDir: z.string().optional(),
      writeToDisk: z.boolean().default(false),
      proposeHardwareDeploy: z.boolean().default(false),
      targetDownloadIp: z.string().optional(),
      approvalToken: z.string().optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      includeFatSuite: true,
      writeToDisk: false,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const compiled = compileProjectToHwExport(project, {
        includeProjectEvents: input.includeProjectEvents,
      });
      const safetyAudit = runProjectSafetyAudit(project);
      const fatResult = input.includeFatSuite ? runFatSuite(project) : undefined;
      const diffResult = input.hwdevSnapshot
        ? computeSemanticHwdevDiff(project, input.hwdevSnapshot as unknown as HwdevInspectSnapshot)
        : undefined;

      const built = buildVersionedReleasePackage({
        project,
        hwExportXml: compiled.xml,
        hwExportFileName: compiled.fileName,
        safetyAudit,
        fatResult,
        diffResult,
        outputDir: input.outputDir,
        writeToDisk: input.writeToDisk,
      });

      const targetIp = (input.targetDownloadIp ?? project.targetDownloadIp ?? '192.168.1.100').trim();
      const deployPayload = {
        releaseId: built.manifest.releaseId,
        contentSha256: built.contentSha256,
        projectRevision: project.revision,
        targetHardware: project.targetHardware,
        targetIp,
      };

      let hardwareDeployHandoff: Record<string, unknown> | undefined;
      if (input.proposeHardwareDeploy || input.approvalToken) {
        if (!safetyAudit.deploymentReady || (fatResult && !fatResult.overallPassed)) {
          throw new Error(
            `RELEASE_GATE_FAILED: Cannot propose or authorize hardware HMI deployment while safetyAudit.deploymentReady=${safetyAudit.deploymentReady} or fatPassed=${fatResult?.overallPassed ?? 'skipped'}.`
          );
        }
        if (!input.approvalToken) {
          const challenge = defaultHumanApprovalGate.proposeAction({
            actionType: 'HMI_RUNTIME_DEPLOY',
            projectId: project.id,
            targetHost: targetIp,
            summary: `Deploy release ${built.manifest.releaseId} (${project.targetHardware}) to HMI ${targetIp}`,
            payload: deployPayload,
          });
          hardwareDeployHandoff = {
            authorized: false,
            requiresHumanApproval: true,
            challenge,
            humanApprovalEndpoint: `POST /api/approvals/${challenge.challengeId}/approve`,
          };
        } else {
          const check = defaultHumanApprovalGate.verifyAndConsumeToken({
            approvalToken: input.approvalToken,
            actionType: 'HMI_RUNTIME_DEPLOY',
            projectId: project.id,
            targetHost: targetIp,
            payload: deployPayload,
          });
          if (!check.valid) {
            throw new Error(`HUMAN_APPROVAL_FAILED: ${check.reason}`);
          }
          store.appendAudit(project, {
            actor: `human:${check.challenge?.approvedBy ?? 'operator'}`,
            action: 'HMI_RUNTIME_DEPLOY_AUTHORIZED',
            target: `${targetIp} (${built.manifest.releaseId})`,
            outcome: 'ALLOWED',
            detail: `Authorized HMI runtime rollout for release ${built.manifest.releaseId} (contentSha256=${built.contentSha256.slice(0, 16)}…).`,
          });
          hardwareDeployHandoff = {
            authorized: true,
            approvedBy: check.challenge?.approvedBy,
            challengeId: check.challenge?.challengeId,
            targetIp,
            releaseId: built.manifest.releaseId,
            contentSha256: built.contentSha256,
            bundleSha256: built.manifest.bundleSha256,
          };
        }
      }

      return {
        manifest: built.manifest,
        writtenDir: built.writtenDir ?? null,
        artifactNames: Object.keys(built.files),
        fatSummary: fatResult?.summary ?? null,
        diffSummary: diffResult?.summary ?? null,
        hardwareDeployHandoff: hardwareDeployHandoff ?? null,
      };
    },
  }),
];

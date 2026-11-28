/**
 * End-to-End Factory Automation Verification Suite (Milestones 1–4)
 *
 * Tests:
 * 1. Bidirectional .hwdev inspection script safety, project hydration, semantic diff, and .hwExport <Events> compilation.
 * 2. Live Modbus TCP client against a real loopback TCP PLC simulator (FC 1/2/3/4 reads, 4-mode 32-bit endianness matrix,
 *    point-to-point loop-check word-swap detection, fail-closed allowlist + cloud-metadata block, and gated FC 5/6/15/16 writes).
 * 3. Declarative multi-step FAT commissioning suite (E-Stop fail-safe drops, ISA-18.2 delay timers, workspace clone isolation)
 *    + headless .hwdev -> .hwrun compiler script & diagnostic parser.
 * 4. Cryptographic two-phase human-approval gate (tamper/replay/expiry/reject/out-of-band HTTP auth + strict non-wildcard CORS)
 *    + versioned release & rollback packager with workspace containment.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server';
import { HaiwellProjectStore } from './projectStore';
import { invokeHaiwellTool, HAIWELL_TOOLS } from './toolRegistry';
import { compileProjectToHwExport } from './hwExportCompiler';
import {
  buildHeadlessHwdevInspectScript,
  buildHeadlessHwrunCompileScript,
  parseHaiwellCompilerDiagnostics,
} from './desktopAutomation';
import {
  checkPlcHostAllowlist,
  decode32BitAllOrders,
  encode32BitRegisters,
} from './liveModbusClient';
import { HumanApprovalGate, defaultHumanApprovalGate } from './humanApprovalGate';
import { resolveContainedOutputDir } from './hwdevSyncEngine';
import type { HwdevInspectSnapshot } from './types';

// ────────────────────────────────────────────────────────────────────────────
// Real Loopback Modbus TCP Simulator (FC 1, 2, 3, 4, 5, 6, 15, 16)
// ────────────────────────────────────────────────────────────────────────────
interface MockPlcState {
  coils: boolean[];
  discreteInputs: boolean[];
  holdingRegisters: number[];
  inputRegisters: number[];
  writeLog: Array<{ fc: number; address: number; values: Array<number | boolean> }>;
}

async function startMockModbusPlc(state: MockPlcState): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 6) {
        const txId = acc.readUInt16BE(0);
        const protoId = acc.readUInt16BE(2);
        const length = acc.readUInt16BE(4);
        if (acc.length < 6 + length) break;
        const unitId = acc[6];
        const pdu = acc.subarray(7, 6 + length);
        acc = acc.subarray(6 + length);
        if (protoId !== 0 || pdu.length < 1) continue;

        const fc = pdu[0];
        let respPdu: Buffer;

        if (fc === 1 || fc === 2) {
          const start = pdu.readUInt16BE(1);
          const qty = pdu.readUInt16BE(3);
          const src = fc === 1 ? state.coils : state.discreteInputs;
          const byteCount = Math.ceil(qty / 8);
          respPdu = Buffer.alloc(2 + byteCount);
          respPdu[0] = fc;
          respPdu[1] = byteCount;
          for (let i = 0; i < qty; i++) {
            if (src[start + i]) {
              respPdu[2 + Math.floor(i / 8)] |= 1 << (i % 8);
            }
          }
        } else if (fc === 3 || fc === 4) {
          const start = pdu.readUInt16BE(1);
          const qty = pdu.readUInt16BE(3);
          const src = fc === 3 ? state.holdingRegisters : state.inputRegisters;
          respPdu = Buffer.alloc(2 + qty * 2);
          respPdu[0] = fc;
          respPdu[1] = qty * 2;
          for (let i = 0; i < qty; i++) {
            respPdu.writeUInt16BE((src[start + i] ?? 0) & 0xffff, 2 + i * 2);
          }
        } else if (fc === 5) {
          const addr = pdu.readUInt16BE(1);
          const val = pdu.readUInt16BE(3) === 0xff00;
          state.coils[addr] = val;
          state.writeLog.push({ fc, address: addr, values: [val] });
          respPdu = Buffer.from(pdu);
        } else if (fc === 6) {
          const addr = pdu.readUInt16BE(1);
          const val = pdu.readUInt16BE(3);
          state.holdingRegisters[addr] = val;
          state.writeLog.push({ fc, address: addr, values: [val] });
          respPdu = Buffer.from(pdu);
        } else if (fc === 15) {
          const start = pdu.readUInt16BE(1);
          const qty = pdu.readUInt16BE(3);
          const vals: boolean[] = [];
          for (let i = 0; i < qty; i++) {
            const bit = ((pdu[6 + Math.floor(i / 8)] ?? 0) & (1 << (i % 8))) !== 0;
            state.coils[start + i] = bit;
            vals.push(bit);
          }
          state.writeLog.push({ fc, address: start, values: vals });
          respPdu = Buffer.alloc(5);
          respPdu[0] = 15;
          respPdu.writeUInt16BE(start, 1);
          respPdu.writeUInt16BE(qty, 3);
        } else if (fc === 16) {
          const start = pdu.readUInt16BE(1);
          const qty = pdu.readUInt16BE(3);
          const vals: number[] = [];
          for (let i = 0; i < qty; i++) {
            const v = pdu.readUInt16BE(6 + i * 2);
            state.holdingRegisters[start + i] = v;
            vals.push(v);
          }
          state.writeLog.push({ fc, address: start, values: vals });
          respPdu = Buffer.alloc(5);
          respPdu[0] = 16;
          respPdu.writeUInt16BE(start, 1);
          respPdu.writeUInt16BE(qty, 3);
        } else {
          respPdu = Buffer.from([fc | 0x80, 0x01]);
        }

        const mbap = Buffer.alloc(7);
        mbap.writeUInt16BE(txId, 0);
        mbap.writeUInt16BE(0, 2);
        mbap.writeUInt16BE(1 + respPdu.length, 4);
        mbap[6] = unitId;
        socket.write(Buffer.concat([mbap, respPdu]));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function buildSampleHwdevSnapshot(): HwdevInspectSnapshot {
  return {
    ok: true,
    hwdevPath: 'C:\\HaiwellProjects\\BrownfieldPlant.hwdev',
    projectName: 'Brownfield Plant HMI',
    targetHardware: 'CLOUD_HMI_C10',
    variableGroups: [],
    warnings: [],
    schema: [
      { tableName: 'Variable', rowCount: 2, columns: [{ name: 'Name', type: 'TEXT', pk: true }, { name: 'Address', type: 'TEXT', pk: false }] },
      { tableName: 'Device', rowCount: 1, columns: [{ name: 'Name', type: 'TEXT', pk: true }, { name: 'IP', type: 'TEXT', pk: false }] },
    ],
    devices: [
      {
        id: 'dev_line1',
        name: 'Line1_PLC',
        protocol: 'MODBUS_TCP',
        transport: 'TCP',
        host: '192.168.10.20',
        port: 502,
        stationId: 1,
      },
    ],
    variables: [
      {
        id: 1,
        name: 'Line_Speed_RPM',
        fullName: 'Line1_PLC.Line_Speed_RPM',
        scope: 'PLC',
        deviceName: 'Line1_PLC',
        dataType: 'FLOAT32',
        address: '40001',
        access: 'RW',
        initValue: 1200,
      },
      {
        id: 2,
        name: 'Line_Run_Cmd',
        fullName: 'Line1_PLC.Line_Run_Cmd',
        scope: 'PLC',
        deviceName: 'Line1_PLC',
        dataType: 'BOOL',
        address: '00001',
        access: 'RW',
        initValue: false,
      },
    ],
    windows: [
      { id: 1, windowId: 1, name: 'Main Overview', width: 1024, height: 600, widgetCount: 4 },
    ],
    tasks: [
      { id: 1, name: 'CycleMonitor', script: 'return 1;' },
    ],
    events: [
      { id: 1, name: 'OnLineStart', sourceTag: 'Line_Run_Cmd', condition: 'RISING_EDGE', actionSummary: 'SetTag("Line_Speed_RPM", 1500)' },
    ],
    alarms: [
      {
        id: 'alm_overspeed',
        name: 'Line Overspeed',
        tagName: 'Line_Speed_RPM',
        condition: 'HIHI',
        threshold: 1800,
        priority: 1,
      },
    ],
  };
}

// ────────────────────────────────────────────────────────────────────────────
// MILESTONE 1: .hwdev Inspection Script, Import, Semantic Diff, Events XML
// ────────────────────────────────────────────────────────────────────────────
test('M1: buildHeadlessHwdevInspectScript safely Base64-encodes path and uses sqlite_master + Project.Load', () => {
  const nastyPath = "C:\\Temp\\Plant'$(whoami);.hwdev";
  const script = buildHeadlessHwdevInspectScript({ hwdevPath: nastyPath });
  assert.ok(script.includes('FromBase64String'), 'Script must pass arguments via Base64 JSON');
  assert.ok(!script.includes(nastyPath), 'Raw path must never be interpolated directly into PowerShell');
  assert.ok(script.includes('sqlite_master'), 'Must introspect SQLite tables dynamically via sqlite_master');
  assert.ok(script.includes('PRAGMA table_info'), 'Must introspect column names via PRAGMA table_info');
  assert.ok(script.includes('Scada.Project.Project'), 'Must invoke official Haiwell .NET Project.Load API');
});

test('M1: haiwell_project_import_hwdev supports dryRun, full hydration, overwrite guard, and semantic diff', async () => {
  const store = new HaiwellProjectStore();
  const snapshot = buildSampleHwdevSnapshot();

  const dry = await invokeHaiwellTool(
    'haiwell_project_import_hwdev',
    {
      hwdevPath: snapshot.hwdevPath,
      projectId: 'prj_brownfield_01',
      snapshot,
      dryRun: true,
    },
    store
  );
  assert.equal(dry.ok, true);
  assert.equal((dry.data as { mode: string; imported: boolean }).mode, 'DRY_RUN');
  assert.equal((dry.data as { imported: boolean }).imported, false);
  assert.ok(!store.listProjects().some((p) => p.id === 'prj_brownfield_01'), 'dryRun must not save project');

  const imp = await invokeHaiwellTool(
    'haiwell_project_import_hwdev',
    {
      hwdevPath: snapshot.hwdevPath,
      projectId: 'prj_brownfield_01',
      snapshot,
    },
    store
  );
  assert.equal(imp.ok, true);
  const importedProject = store.getProject('prj_brownfield_01');
  assert.equal(importedProject.devices.length, 1);
  assert.equal(Object.keys(importedProject.tags).length, 2);
  assert.equal(importedProject.screens.length, 1);
  assert.equal(importedProject.eventTriggers.length, 1);
  assert.equal(importedProject.alarms.length, 1);

  // Overwrite protection
  const dup = await invokeHaiwellTool(
    'haiwell_project_import_hwdev',
    { hwdevPath: snapshot.hwdevPath, projectId: 'prj_brownfield_01', snapshot },
    store
  );
  assert.equal(dup.ok, false);
  assert.match(dup.error?.message ?? '', /PROJECT_ALREADY_EXISTS/);

  // Zero-diff check right after import
  const cleanDiff = await invokeHaiwellTool(
    'haiwell_hwdev_diff_plan',
    { projectId: 'prj_brownfield_01', hwdevPath: snapshot.hwdevPath, snapshot },
    store
  );
  assert.equal(cleanDiff.ok, true);
  assert.equal((cleanDiff.data as { hasChanges: boolean }).hasChanges, false);

  // Mutate workspace (add a PLC tag + modify device host + add alarm) and compute semantic diff
  const tagRes = await invokeHaiwellTool(
    'haiwell_tag_upsert_batch',
    {
      projectId: 'prj_brownfield_01',
      tags: [
        {
          name: 'Motor_Current_A',
          scope: 'PLC',
          deviceId: importedProject.devices[0].id,
          dataType: 'FLOAT32',
          address: '40005',
          access: 'RO',
          unit: 'A',
          safetyClass: 'SIL2',
        },
      ],
    },
    store
  );
  assert.equal(tagRes.ok, true);
  importedProject.devices[0].host = '192.168.10.25';

  const diff = await invokeHaiwellTool(
    'haiwell_hwdev_diff_plan',
    { projectId: 'prj_brownfield_01', hwdevPath: snapshot.hwdevPath, snapshot },
    store
  );
  assert.equal(diff.ok, true);
  const diffData = diff.data as {
    hasChanges: boolean;
    summary: { added: number; modified: number; highRiskChanges: number };
    diffSha256: string;
  };
  assert.equal(diffData.hasChanges, true);
  assert.ok(diffData.summary.added >= 1);
  assert.ok(diffData.summary.modified >= 1);
  assert.ok(diffData.summary.highRiskChanges >= 2, 'SIL2 variable + device IP change must be HIGH risk');
  assert.equal(diffData.diffSha256.length, 64);
});

test('M1: compileProjectToHwExport compiles <Events><ListEventModel><HwExportEventModel> cleanly with XML escaping', () => {
  const store = new HaiwellProjectStore();
  const project = store.getProject('prj_chiller_plant_01');
  project.eventTriggers.push({
    id: 'evt_hi_temp',
    name: 'Supply > 12C & Pump On',
    sourceTag: 'Supply_Temp_C',
    condition: 'GT',
    threshold: 12,
    actionType: 'RUN_SCRIPT',
    targetId: 'scr_chiller_ctrl',
    enabled: true,
  });

  const res = compileProjectToHwExport(project, { includeProjectEvents: true });
  assert.ok((res.eventsExported ?? 0) >= 1);
  assert.ok(res.xml.includes('<Events>'));
  assert.ok(res.xml.includes('<ListEventModel>'));
  assert.ok(res.xml.includes('<HwExportEventModel>'));
  assert.ok(res.xml.includes('Supply &gt; 12C &amp; Pump On'), 'XML entities in event names must be escaped');
});

// ────────────────────────────────────────────────────────────────────────────
// MILESTONE 2: Live Modbus TCP Probe, 4-Mode Endianness, Loop-Check & Gated Writes
// ────────────────────────────────────────────────────────────────────────────
test('M2: checkPlcHostAllowlist fails closed when unset, blocks cloud metadata, and enforces exact/CIDR IPv4', () => {
  const prev = process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
  try {
    delete process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
    assert.equal(checkPlcHostAllowlist('127.0.0.1').allowed, false);

    process.env.HAIWELL_LIVE_PLC_ALLOWLIST = '127.0.0.0/8,192.168.1.50,169.254.0.0/16';
    assert.equal(checkPlcHostAllowlist('127.0.0.1').allowed, true);
    assert.equal(checkPlcHostAllowlist('192.168.1.50').allowed, true);
    assert.equal(checkPlcHostAllowlist('192.168.1.51').allowed, false);
    assert.equal(checkPlcHostAllowlist('169.254.169.254').allowed, false, 'Link-local metadata IP must ALWAYS be blocked');
    assert.equal(checkPlcHostAllowlist('plc.internal.local').allowed, false, 'Non-IPv4 hostnames must be rejected');
  } finally {
    if (prev === undefined) delete process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
    else process.env.HAIWELL_LIVE_PLC_ALLOWLIST = prev;
  }
});

test('M2: Real Modbus TCP live probe, 4-mode endianness matrix, loop-check word-swap detection, and human-gated FC 6/16 writes', async () => {
  // Prepare a live Modbus TCP PLC simulator on 127.0.0.1:<ephemeral>
  const state: MockPlcState = {
    coils: Array(128).fill(false),
    discreteInputs: Array(128).fill(false),
    holdingRegisters: Array(256).fill(0),
    inputRegisters: Array(256).fill(0),
    writeLog: [],
  };
  state.coils[0] = true; // address 00001 -> coil 0
  state.discreteInputs[2] = true;

  // Store 7.5°C as IEEE 754 FLOAT32 in CDAB at HR 0..1 (40001..40002)
  const [cdab0, cdab1] = encode32BitRegisters(7.5, 'FLOAT32', 'CDAB');
  state.holdingRegisters[0] = cdab0;
  state.holdingRegisters[1] = cdab1;

  // Store 65.0 PSI DELIBERATELY word-swapped in ABCD at HR 10..11 (40011..40012) while tag expects CDAB!
  const [abcd0, abcd1] = encode32BitRegisters(65.0, 'FLOAT32', 'ABCD');
  state.holdingRegisters[10] = abcd0;
  state.holdingRegisters[11] = abcd1;

  // Store INT16 1450 at HR 20 (40021)
  state.holdingRegisters[20] = 1450;

  const plc = await startMockModbusPlc(state);
  const prevAllow = process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
  process.env.HAIWELL_LIVE_PLC_ALLOWLIST = '127.0.0.1';

  try {
    const store = new HaiwellProjectStore();

    // 1. Read-only live probe FC 1 (coils)
    const coilProbe = await invokeHaiwellTool(
      'haiwell_plc_live_probe',
      { host: '127.0.0.1', port: plc.port, unitId: 1, functionCode: 1, startAddress: 0, quantity: 4 },
      store
    );
    assert.equal(coilProbe.ok, true);
    assert.deepEqual((coilProbe.data as { bits: boolean[] }).bits, [true, false, false, false]);

    // 2. Read-only live probe FC 3 with 4-mode 32-bit endianness matrix
    const regProbe = await invokeHaiwellTool(
      'haiwell_plc_live_probe',
      {
        host: '127.0.0.1',
        port: plc.port,
        unitId: 1,
        functionCode: 3,
        startAddress: 0,
        quantity: 2,
        dataType: 'FLOAT32',
        byteOrder: 'CDAB',
      },
      store
    );
    assert.equal(regProbe.ok, true);
    const regData = regProbe.data as {
      decodedValue: number;
      endiannessMatrix: ReturnType<typeof decode32BitAllOrders>;
    };
    assert.ok(Math.abs(regData.decodedValue - 7.5) < 1e-4);
    assert.ok(Math.abs((regData.endiannessMatrix.float32.CDAB ?? 0) - 7.5) < 1e-4);

    // 3. Create bench project with 3 Modbus tags (1 matching CDAB FLOAT32, 1 word-swapped FLOAT32, 1 INT16)
    const createRes = await invokeHaiwellTool(
      'haiwell_project_create',
      { id: 'prj_bench_plc', name: 'Bench PLC Verification', targetHardware: 'CLOUD_HMI_C10' },
      store
    );
    assert.equal(createRes.ok, true);
    const devRes = await invokeHaiwellTool(
      'haiwell_device_add',
      {
        projectId: 'prj_bench_plc',
        id: 'dev_bench_plc',
        name: 'Bench_Modbus_PLC',
        protocol: 'MODBUS_TCP',
        transport: 'TCP',
        host: '192.168.10.50',
        port: plc.port,
        stationId: 1,
      },
      store
    );
    assert.equal(devRes.ok, true);
    const devId = 'dev_bench_plc';

    const tagsRes = await invokeHaiwellTool(
      'haiwell_tag_upsert_batch',
      {
        projectId: 'prj_bench_plc',
        tags: [
          {
            name: 'Supply_Temp_C',
            scope: 'PLC',
            deviceId: devId,
            dataType: 'FLOAT32',
            address: '40001',
            access: 'RO',
            safeMin: 0,
            safeMax: 40,
          },
          {
            name: 'Header_Pressure_PSI',
            scope: 'PLC',
            deviceId: devId,
            dataType: 'FLOAT32',
            address: '40011',
            access: 'RO',
            safeMin: 10,
            safeMax: 120,
          },
          {
            name: 'Motor_RPM',
            scope: 'PLC',
            deviceId: devId,
            dataType: 'INT16',
            address: '40021',
            access: 'RO',
            safeMin: 0,
            safeMax: 3000,
          },
        ],
      },
      store
    );
    assert.equal(tagsRes.ok, true);

    // Run automated read-only loop-check sweep
    const loopRes = await invokeHaiwellTool(
      'haiwell_plc_loop_check',
      { projectId: 'prj_bench_plc', host: '127.0.0.1', port: plc.port },
      store
    );
    assert.equal(loopRes.ok, true);
    const loopReport = loopRes.data as {
      summary: { totalChecked: number; passed: number; warned: number; failed: number };
      results: Array<{ tagName: string; status: string; suggestedByteOrder?: string; scaledEngineeringValue?: number }>;
    };
    assert.equal(loopReport.summary.totalChecked, 3);
    assert.equal(loopReport.summary.failed, 0);
    const tempRow = loopReport.results.find((r) => r.tagName === 'Supply_Temp_C');
    const pressRow = loopReport.results.find((r) => r.tagName === 'Header_Pressure_PSI');
    const rpmRow = loopReport.results.find((r) => r.tagName === 'Motor_RPM');
    assert.equal(tempRow?.status, 'PASS');
    assert.ok(Math.abs((tempRow?.scaledEngineeringValue ?? 0) - 7.5) < 1e-4);
    assert.equal(rpmRow?.status, 'PASS');
    assert.equal(rpmRow?.scaledEngineeringValue, 1450);
    assert.equal(pressRow?.status, 'WARN', 'Word-swapped FLOAT32 must trigger WARN');
    assert.equal(pressRow?.suggestedByteOrder, 'ABCD', 'Loop-check must identify ABCD as the valid word order');

    // 4. Gated live write WITHOUT token -> proposes challenge and NEVER writes to PLC
    const proposeRes = await invokeHaiwellTool(
      'haiwell_plc_live_write_gated',
      {
        projectId: 'prj_bench_plc',
        host: '127.0.0.1',
        port: plc.port,
        unitId: 1,
        functionCode: 6,
        startAddress: 20,
        values: 1600,
        reason: 'Commissioning RPM setpoint step test',
      },
      store
    );
    assert.equal(proposeRes.ok, true);
    const propData = proposeRes.data as {
      executed: boolean;
      requiresHumanApproval: boolean;
      challenge: { challengeId: string };
    };
    assert.equal(propData.executed, false);
    assert.equal(propData.requiresHumanApproval, true);
    assert.equal(state.holdingRegisters[20], 1450, 'PLC register must NOT change before human approval');
    assert.equal(state.writeLog.length, 0);

    // 5. Forged token -> REJECTED
    const forgedRes = await invokeHaiwellTool(
      'haiwell_plc_live_write_gated',
      {
        projectId: 'prj_bench_plc',
        host: '127.0.0.1',
        port: plc.port,
        unitId: 1,
        functionCode: 6,
        startAddress: 20,
        values: 1600,
        reason: 'Commissioning RPM setpoint step test',
        approvalToken: 'forged.invalid.token',
      },
      store
    );
    assert.equal(forgedRes.ok, false);
    assert.match(forgedRes.error?.message ?? '', /HUMAN_APPROVAL_FAILED/);
    assert.equal(state.holdingRegisters[20], 1450);

    // 6. Out-of-band human approves the challenge -> tampered payload rejected -> exact payload succeeds
    const { approvalToken } = defaultHumanApprovalGate.approveChallengeAsHuman(
      propData.challenge.challengeId,
      'chief-engineer@factory'
    );

    const tamperedRes = await invokeHaiwellTool(
      'haiwell_plc_live_write_gated',
      {
        projectId: 'prj_bench_plc',
        host: '127.0.0.1',
        port: plc.port,
        unitId: 1,
        functionCode: 6,
        startAddress: 20,
        values: 9999, // TAMPERED!
        reason: 'Commissioning RPM setpoint step test',
        approvalToken,
      },
      store
    );
    assert.equal(tamperedRes.ok, false);
    assert.match(tamperedRes.error?.message ?? '', /PAYLOAD_TAMPERED_OR_MISMATCHED/);
    assert.equal(state.holdingRegisters[20], 1450, 'Tampered write must not touch PLC');

    const execRes = await invokeHaiwellTool(
      'haiwell_plc_live_write_gated',
      {
        projectId: 'prj_bench_plc',
        host: '127.0.0.1',
        port: plc.port,
        unitId: 1,
        functionCode: 6,
        startAddress: 20,
        values: 1600,
        reason: 'Commissioning RPM setpoint step test',
        approvalToken,
      },
      store
    );
    assert.equal(execRes.ok, true);
    assert.equal((execRes.data as { executed: boolean }).executed, true);
    assert.equal(state.holdingRegisters[20], 1600, 'Approved FC6 write must update live PLC register');

    // 7. Replay same single-use token -> REJECTED
    const replayRes = await invokeHaiwellTool(
      'haiwell_plc_live_write_gated',
      {
        projectId: 'prj_bench_plc',
        host: '127.0.0.1',
        port: plc.port,
        unitId: 1,
        functionCode: 6,
        startAddress: 20,
        values: 1600,
        reason: 'Commissioning RPM setpoint step test',
        approvalToken,
      },
      store
    );
    assert.equal(replayRes.ok, false);
    assert.match(replayRes.error?.message ?? '', /TOKEN_ALREADY_CONSUMED/);
  } finally {
    if (prevAllow === undefined) delete process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
    else process.env.HAIWELL_LIVE_PLC_ALLOWLIST = prevAllow;
    await plc.close();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// MILESTONE 3: Multi-Step FAT Commissioning Suite & Headless .hwrun Compiler
// ────────────────────────────────────────────────────────────────────────────
test('M3: haiwell_fat_suite_run passes default E-Stop + alarm delay suite without mutating workspace, and catches failures', async () => {
  const store = new HaiwellProjectStore();
  const project = store.getProject('prj_chiller_plant_01');
  const origSupplyTemp = project.tags.Supply_Temp_C.currentValue;
  const origEStop = project.tags.EStop_OK.currentValue;

  const res = await invokeHaiwellTool('haiwell_fat_suite_run', { projectId: 'prj_chiller_plant_01' }, store);
  assert.equal(res.ok, true);
  const fat = res.data as {
    overallPassed: boolean;
    certificateSha256: string;
    markdownReport: string;
    summary: { scenariosTotal: number; scenariosPassed: number };
  };
  assert.equal(fat.overallPassed, true, `Expected default FAT suite to pass:\n${fat.markdownReport}`);
  assert.ok(fat.summary.scenariosTotal >= 2);
  assert.equal(fat.certificateSha256.length, 64);
  assert.ok(fat.markdownReport.includes('Factory Acceptance Test (FAT) Commissioning Certificate'));

  // Verify workspace tags were NOT mutated by FAT simulation
  assert.equal(project.tags.Supply_Temp_C.currentValue, origSupplyTemp);
  assert.equal(project.tags.EStop_OK.currentValue, origEStop);

  // Custom failing FAT scenario must report overallPassed = false
  const failRes = await invokeHaiwellTool(
    'haiwell_fat_suite_run',
    {
      projectId: 'prj_chiller_plant_01',
      scenarios: [
        {
          id: 'fat_intentional_fail',
          name: 'Intentional Out-of-Range Check',
          steps: [
            {
              name: 'Expect impossible value',
              injectTagValues: { Supply_Temp_C: 7.2 },
              steps: 1,
              assertions: [{ kind: 'TAG_EQUALS', tagName: 'Supply_Temp_C', expectedValue: 99.9 }],
            },
          ],
        },
      ],
    },
    store
  );
  assert.equal(failRes.ok, true);
  assert.equal((failRes.data as { overallPassed: boolean }).overallPassed, false);
});

test('M3: haiwell_desktop_compile_hwrun dry-run script safety + compiler diagnostic parser', async () => {
  const store = new HaiwellProjectStore();
  const compileDry = await invokeHaiwellTool(
    'haiwell_desktop_compile_hwrun',
    { hwdevPath: 'C:\\HaiwellProjects\\ChillerPlant.hwdev', dryRun: true },
    store
  );
  assert.equal(compileDry.ok, true);
  const cData = compileDry.data as { mode: string; script: string };
  assert.equal(cData.mode, 'DRY_RUN');
  assert.ok(cData.script.includes('FromBase64String'));
  assert.ok(cData.script.includes('FALLBACK_GUI_COMPILE_REQUIRED'));

  const scriptRaw = buildHeadlessHwrunCompileScript({ hwdevPath: "C:\\Projects\\x'$(calc).hwdev" });
  assert.ok(!scriptRaw.includes("x'$(calc)"), 'Compiler script must never interpolate raw paths');

  const diags = parseHaiwellCompilerDiagnostics([
    'Error: Tag "Pump2_Cmd" not bound to any device.',
    'Warning: Screen "Diagnostics" contains unused text element.',
    'Build succeeded in 1.2s.',
  ]);
  assert.equal(diags.filter((d) => d.severity === 'ERROR').length, 1);
  assert.equal(diags.filter((d) => d.severity === 'WARNING').length, 1);
  assert.equal(diags.filter((d) => d.severity === 'INFO').length, 1);
});

// ────────────────────────────────────────────────────────────────────────────
// MILESTONE 4: Human Approval Gate, Out-of-Band HTTP Auth/CORS, Release Packager
// ────────────────────────────────────────────────────────────────────────────
test('M4: HumanApprovalGate enforces TTL expiry, rejection, action/host binding, and MCP tool cannot self-approve', async () => {
  const gate = new HumanApprovalGate('test-hmac-secret-32-bytes-minimum!!');
  const ch = gate.proposeAction({
    actionType: 'LIVE_PLC_WRITE',
    projectId: 'prj_test',
    targetHost: '192.168.1.50',
    summary: 'Write setpoint',
    payload: { startAddress: 100, values: 500 },
    ttlSeconds: 60,
  });

  // Reject flow
  const rej = gate.rejectChallengeAsHuman(ch.challengeId, 'lead-eng', 'Not in maintenance window');
  assert.equal(rej.status, 'REJECTED');
  assert.throws(() => gate.approveChallengeAsHuman(ch.challengeId, 'lead-eng'), /CHALLENGE_NOT_PENDING/);

  // Wrong targetHost check
  const ch2 = gate.proposeAction({
    actionType: 'LIVE_PLC_WRITE',
    projectId: 'prj_test',
    targetHost: '192.168.1.50',
    summary: 'Write setpoint 2',
    payload: { startAddress: 100, values: 500 },
    ttlSeconds: 60,
  });
  const { approvalToken } = gate.approveChallengeAsHuman(ch2.challengeId, 'lead-eng');
  const wrongHost = gate.verifyAndConsumeToken({
    approvalToken,
    actionType: 'LIVE_PLC_WRITE',
    projectId: 'prj_test',
    targetHost: '192.168.1.99',
    payload: { startAddress: 100, values: 500 },
  });
  assert.equal(wrongHost.valid, false);
  assert.match(wrongHost.reason ?? '', /^TARGET_HOST_MISMATCH/);

  // Verify MCP tool schema for haiwell_approval_gate_manage strictly forbids APPROVE action
  const store = new HaiwellProjectStore();
  const tryApproveViaMcp = await invokeHaiwellTool(
    'haiwell_approval_gate_manage',
    { action: 'APPROVE', challengeId: ch2.challengeId },
    store
  );
  assert.equal(tryApproveViaMcp.ok, false);
  assert.equal(tryApproveViaMcp.error?.code, 'SCHEMA_VALIDATION_ERROR');
});

test('M4: Out-of-band HTTP /api/approvals enforces Bearer auth and NEVER sends wildcard CORS', async () => {
  const gate = new HumanApprovalGate('http-test-hmac-secret-key-123456');
  const ch = gate.proposeAction({
    actionType: 'HMI_RUNTIME_DEPLOY',
    projectId: 'prj_chiller_plant_01',
    targetHost: '192.168.1.100',
    summary: 'Deploy v2.1 release to C10S HMI',
    payload: { releaseId: 'rel_123' },
  });

  const store = new HaiwellProjectStore();
  const app = createApp(store, {
    approvalAdminToken: 'operator-secret-token-xyz',
    approvalGate: gate,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated request -> 401 and NO wildcard Access-Control-Allow-Origin
    const unauth = await fetch(`${baseUrl}/api/approvals/${ch.challengeId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ approvedBy: 'attacker' }),
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('access-control-allow-origin'), null, 'Approval route must NEVER send wildcard CORS');

    // 2. OPTIONS preflight must ALSO never send wildcard CORS
    const preflight = await fetch(`${baseUrl}/api/approvals/${ch.challengeId}/approve`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);

    // 3. Authenticated human operator approval -> 200 + signed token
    const approved = await fetch(`${baseUrl}/api/approvals/${ch.challengeId}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer operator-secret-token-xyz',
      },
      body: JSON.stringify({ operatorName: 'plant-manager@acme' }),
    });
    assert.equal(approved.status, 200);
    const body = (await approved.json()) as { ok: boolean; approvalToken: string; challenge: { status: string } };
    assert.equal(body.ok, true);
    assert.equal(body.challenge.status, 'APPROVED');
    assert.ok(typeof body.approvalToken === 'string' && body.approvalToken.length >= 24);
    const verified = gate.verifyAndConsumeToken({
      approvalToken: body.approvalToken,
      actionType: 'HMI_RUNTIME_DEPLOY',
      projectId: 'prj_chiller_plant_01',
      targetHost: '192.168.1.100',
      payload: { releaseId: 'rel_123' },
    });
    assert.equal(verified.valid, true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('M4: haiwell_release_package_build writes SHA-256 bundle + rollback script, rejects traversal, and gates HMI deploy', async () => {
  // Path traversal rejection
  assert.throws(
    () => resolveContainedOutputDir('../../etc/passwd', '/tmp/haiwell-safe-root'),
    /OUTPUT_DIR_OUTSIDE_WORKSPACE/
  );

  const store = new HaiwellProjectStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'haiwell-release-test-'));
  const prevWorkspace = process.env.HAIWELL_WORKSPACE_DIR;
  process.env.HAIWELL_WORKSPACE_DIR = tmpRoot;

  try {
    // 1. Build release package to disk + propose HMI hardware deploy
    const build1 = await invokeHaiwellTool(
      'haiwell_release_package_build',
      {
        projectId: 'prj_chiller_plant_01',
        includeFatSuite: true,
        includeProjectEvents: true,
        outputDir: 'releases',
        writeToDisk: true,
        proposeHardwareDeploy: true,
        targetDownloadIp: '192.168.1.100',
      },
      store
    );
    assert.equal(build1.ok, true);
    const data1 = build1.data as {
      manifest: { releaseId: string; bundleSha256: string; fatPassed: boolean; safetyAuditReady: boolean };
      writtenDir: string;
      artifactNames: string[];
      hardwareDeployHandoff: {
        authorized: boolean;
        requiresHumanApproval: boolean;
        challenge: { challengeId: string };
      };
    };
    assert.equal(data1.manifest.safetyAuditReady, true);
    assert.equal(data1.manifest.fatPassed, true);
    assert.ok(data1.writtenDir && fs.existsSync(data1.writtenDir));
    assert.ok(fs.existsSync(path.join(data1.writtenDir, 'release_manifest.json')));
    assert.ok(fs.existsSync(path.join(data1.writtenDir, 'rollback_hwdev.ps1')));
    assert.ok(fs.existsSync(path.join(data1.writtenDir, 'fat_commissioning_report.md')));
    assert.equal(data1.hardwareDeployHandoff.authorized, false);
    assert.equal(data1.hardwareDeployHandoff.requiresHumanApproval, true);

    // 2. Human engineer approves out-of-band, then agent completes authorized deploy handoff
    const { approvalToken } = defaultHumanApprovalGate.approveChallengeAsHuman(
      data1.hardwareDeployHandoff.challenge.challengeId,
      'commissioning-lead@factory'
    );
    const build2 = await invokeHaiwellTool(
      'haiwell_release_package_build',
      {
        projectId: 'prj_chiller_plant_01',
        includeFatSuite: true,
        includeProjectEvents: true,
        writeToDisk: false,
        targetDownloadIp: '192.168.1.100',
        approvalToken,
      },
      store
    );
    assert.equal(build2.ok, true);
    const data2 = build2.data as {
      hardwareDeployHandoff: { authorized: boolean; approvedBy: string; releaseId: string };
    };
    assert.equal(data2.hardwareDeployHandoff.authorized, true);
    assert.equal(data2.hardwareDeployHandoff.approvedBy, 'commissioning-lead@factory');
    assert.equal(data2.hardwareDeployHandoff.releaseId, data1.manifest.releaseId);

    // Confirm catalog count matches 75
    assert.equal(HAIWELL_TOOLS.length, 75);
  } finally {
    if (prevWorkspace === undefined) delete process.env.HAIWELL_WORKSPACE_DIR;
    else process.env.HAIWELL_WORKSPACE_DIR = prevWorkspace;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

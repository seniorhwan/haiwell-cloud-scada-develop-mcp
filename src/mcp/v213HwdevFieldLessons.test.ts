import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHeadlessHwExportDeployScript,
  buildHeadlessHwdevInspectScript,
} from './desktopAutomation';
import { buildProjectFromHwdevSnapshot, computeSemanticHwdevDiff } from './hwdevSyncEngine';
import { HaiwellProjectStore } from './projectStore';
import { runProjectSafetyAudit } from './toolRegistry';
import type { HwdevInspectSnapshot } from './types';

test('safety audit flags RS-485 ClearData zero-wipe risk, bus contention, and disabled WinCache', () => {
  const store = new HaiwellProjectStore();
  const prj = store.getProject('prj_chiller_plant_01');
  prj.winCache = false;
  prj.screens.push({
    ...prj.screens[0],
    id: 'scr_station_1',
    name: 'DISTRIBUTION',
    alwaysCache: true,
    widgets: [],
    pipes: [],
  });
  prj.devices = [
    {
      id: 'dev_9',
      name: 'Modbus_1',
      protocol: 'MODBUS_RTU',
      transport: 'RTU',
      serialPort: 'COM2',
      baudRate: 9600,
      dataBits: 8,
      stopBits: 1,
      parity: 'NONE',
      stationId: 1,
      pollIntervalMs: 300,
      timeoutMs: 150,
      retryCount: 3,
      initErrorCount: 1,
      intervalOfCommMs: 0,
      tryIntervalMs: 2000,
      highSpeedMs: 50,
      normalSpeedMs: 300,
      lowSpeedMs: 1000,
      blockLength: 48,
      byteOrder: 'CDAB',
      enabled: true,
    },
    {
      id: 'dev_10',
      name: 'Modbus_2',
      protocol: 'MODBUS_RTU',
      transport: 'RTU',
      serialPort: 'COM2',
      baudRate: 9600,
      dataBits: 8,
      stopBits: 1,
      parity: 'NONE',
      stationId: 2,
      pollIntervalMs: 300,
      timeoutMs: 150,
      retryCount: 3,
      initErrorCount: 1,
      intervalOfCommMs: 0,
      tryIntervalMs: 2000,
      highSpeedMs: 50,
      normalSpeedMs: 300,
      lowSpeedMs: 1000,
      blockLength: 48,
      byteOrder: 'CDAB',
      enabled: true,
    },
  ];
  // Rebind tags away from removed plc_chiller_01 so only the new RS-485 & cache rules trigger
  for (const tag of Object.values(prj.tags)) {
    if (tag.scope === 'PLC') tag.deviceId = 'dev_9';
  }

  const badAudit = runProjectSafetyAudit(prj);
  assert.ok(badAudit.findings.some((f) => f.code === 'AUD-RS485-CLEAR-DATA-RISK'));
  assert.ok(badAudit.findings.some((f) => f.code === 'AUD-RS485-BUS-CONTENTION'));
  assert.ok(badAudit.findings.some((f) => f.code === 'AUD-SCREEN-CACHE'));

  prj.winCache = true;
  for (const dev of prj.devices) {
    dev.timeoutMs = 500;
    dev.initErrorCount = 5;
    dev.intervalOfCommMs = 20;
    dev.highSpeedMs = 100;
    dev.tryIntervalMs = 1000;
  }

  const tunedAudit = runProjectSafetyAudit(prj);
  assert.equal(tunedAudit.findings.some((f) => f.code === 'AUD-RS485-CLEAR-DATA-RISK'), false);
  assert.equal(tunedAudit.findings.some((f) => f.code === 'AUD-RS485-BUS-CONTENTION'), false);
  assert.equal(tunedAudit.findings.some((f) => f.code === 'AUD-SCREEN-CACHE'), false);
});

test('hwdev snapshot hydrates serial COM parameters, ClearData timing, WinCache, and AlwaysCache', () => {
  const snapshot: HwdevInspectSnapshot = {
    ok: true,
    hwdevPath: 'C:\\Projects\\Line1.hwdev',
    projectName: 'TEST 1 HMI',
    startupWindowId: 1,
    winCache: true,
    devOfflineEnable: true,
    isCompiled: true,
    schema: [],
    devices: [
      {
        id: 'dev_9',
        name: 'Modbus_1',
        protocol: 'MODBUS_RTU',
        transport: 'RTU',
        serialPort: 'COM2',
        baudRate: 9600,
        dataBits: 8,
        stopBits: 1,
        parity: 'NONE',
        stationId: 1,
        pollIntervalMs: 300,
        timeoutMs: 150,
        retryCount: 3,
        initErrorCount: 1,
        intervalOfCommMs: 0,
        tryIntervalMs: 2000,
        highSpeedMs: 50,
        normalSpeedMs: 300,
        lowSpeedMs: 1000,
        blockLength: 48,
        byteOrder: 'CDAB',
      },
    ],
    variableGroups: [],
    variables: [],
    windows: [
      { id: 61, windowId: 1, name: 'Main_display', alwaysCache: true, docBytes: 1024, widgetCount: 12 },
    ],
    tasks: [],
    events: [],
    alarms: [],
    warnings: [],
  };

  const hydrated = buildProjectFromHwdevSnapshot(snapshot);
  assert.equal(hydrated.winCache, true);
  assert.equal(hydrated.screens[0]?.alwaysCache, true);
  assert.equal(hydrated.devices[0]?.transport, 'RTU');
  assert.equal(hydrated.devices[0]?.serialPort, 'COM2');
  assert.equal(hydrated.devices[0]?.initErrorCount, 1);
  assert.equal(hydrated.devices[0]?.intervalOfCommMs, 0);

  hydrated.devices[0]!.initErrorCount = 5;
  hydrated.devices[0]!.timeoutMs = 500;
  const diff = computeSemanticHwdevDiff(hydrated, snapshot);
  const devDiff = diff.items.find((i) => i.entityType === 'device' && i.change === 'MODIFIED');
  assert.ok(devDiff);
  assert.match(devDiff.details, /initErrorCount 1 -> 5/);
  assert.match(devDiff.details, /timeoutMs 150 -> 500/);
});

test('headless inspect & deploy scripts include COM schema fields, Scada.Develop guard, and tuning', () => {
  const inspectScript = buildHeadlessHwdevInspectScript({ hwdevPath: 'C:\\Projects\\Line1.hwdev' });
  assert.match(inspectScript, /ReferencedAssemblies.*System\.Xml/);
  assert.match(inspectScript, /startupPath/);
  assert.match(inspectScript, /ChannelType/);
  assert.match(inspectScript, /InitErrorCount/);
  assert.match(inspectScript, /IntervalOfComm/);
  assert.match(inspectScript, /AlwaysCache/);
  assert.match(inspectScript, /WinCache/);

  const deployScript = buildHeadlessHwExportDeployScript({
    hwdevPath: 'C:\\Projects\\Line1.hwdev',
    hwExportPath: 'C:\\Projects\\out.hwExport',
    winCache: true,
    alwaysCacheWindowIds: [1, 2],
    deviceCommTuning: {
      deviceNames: ['Modbus_1'],
      timeoutMs: 500,
      initErrorCount: 5,
      intervalOfCommMs: 20,
      highSpeedMs: 100,
      tryIntervalMs: 1000,
    },
  });
  assert.match(deployScript, /SCADA_DEVELOP_RUNNING/);
  assert.match(deployScript, /UPDATE project SET IsCompiled = 0/);
  assert.match(deployScript, /UPDATE project SET WinCache = /);
});

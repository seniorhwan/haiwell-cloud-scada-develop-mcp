#!/usr/bin/env tsx
/**
 * Deterministically generates showcase HMI SVGs in docs/showcase/ using the
 * repository's own template compiler and ISA-101 SVG renderer.
 */

import fs from 'node:fs';
import path from 'node:path';
import { renderScreenToSvg, validateHmiScreen } from '../src/mcp/hmiGenerator';
import { instantiateHmiTemplate } from '../src/mcp/hmiTemplates';
import type { TagDefinition } from '../src/mcp/types';

function makeTag(
  name: string,
  dataType: TagDefinition['dataType'],
  currentValue: TagDefinition['currentValue'],
  opts: Partial<TagDefinition> = {}
): TagDefinition {
  return {
    name,
    address: opts.address ?? 'V0',
    dataType,
    access: opts.access ?? 'RW',
    scope: opts.scope ?? 'PLC',
    safetyClass: opts.safetyClass ?? 'SIL0',
    requiresInterlock: opts.requiresInterlock ?? false,
    currentValue,
    quality: 'GOOD',
    updatedAt: '2026-01-01T00:00:00.000Z',
    unit: opts.unit,
    safeMin: opts.safeMin,
    safeMax: opts.safeMax,
    description: opts.description ?? name,
  };
}

function buildChillerPlantShowcase(): { filename: string; svg: string } {
  const tags: Record<string, TagDefinition> = {
    Chiller_Start_Cmd: makeTag('Chiller_Start_Cmd', 'BOOL', true, { address: 'M0' }),
    Chiller_Stop_Cmd: makeTag('Chiller_Stop_Cmd', 'BOOL', false, { address: 'M1' }),
    Auto_Mode_Sel: makeTag('Auto_Mode_Sel', 'BOOL', true, { address: 'M2' }),
    EStop_Active: makeTag('EStop_Active', 'BOOL', false, {
      address: 'X0',
      access: 'RO',
      safetyClass: 'SIL3',
      requiresInterlock: true,
    }),
    PLC1_Comm_OK: makeTag('PLC1_Comm_OK', 'BOOL', true, { address: 'M10' }),
    VFD1_Modbus_OK: makeTag('VFD1_Modbus_OK', 'BOOL', true, { address: 'M11' }),
    Pump_A_Run: makeTag('Pump_A_Run', 'BOOL', true, { address: 'Y0' }),
    Pump_B_Standby: makeTag('Pump_B_Standby', 'BOOL', false, { address: 'Y1' }),
    Bypass_Valve_Open: makeTag('Bypass_Valve_Open', 'BOOL', false, { address: 'Y2' }),
    Chiller_Fault: makeTag('Chiller_Fault', 'BOOL', false, { address: 'X2' }),
    Supply_Temp_C: makeTag('Supply_Temp_C', 'FLOAT32', 6.8, { address: 'V100', unit: '°C', safeMin: 2, safeMax: 20 }),
    Return_Temp_C: makeTag('Return_Temp_C', 'FLOAT32', 12.1, { address: 'V102', unit: '°C', safeMin: 4, safeMax: 28 }),
    Delta_T_C: makeTag('Delta_T_C', 'FLOAT32', 5.3, { address: 'V104', unit: '°C', safeMin: 0, safeMax: 12 }),
    Chilled_Flow_m3h: makeTag('Chilled_Flow_m3h', 'FLOAT32', 142.5, { address: 'V106', unit: 'm³/h', safeMin: 0, safeMax: 200 }),
    VFD_Freq_Hz: makeTag('VFD_Freq_Hz', 'FLOAT32', 46.4, { address: 'V108', unit: 'Hz', safeMin: 0, safeMax: 50 }),
    Header_Press_Bar: makeTag('Header_Press_Bar', 'FLOAT32', 4.2, { address: 'V110', unit: 'bar', safeMin: 0, safeMax: 8 }),
    COP_Efficiency: makeTag('COP_Efficiency', 'FLOAT32', 5.4, { address: 'V112', unit: 'COP', safeMin: 0, safeMax: 8 }),
    Plant_Load_Pct: makeTag('Plant_Load_Pct', 'FLOAT32', 74.0, { address: 'V114', unit: '%', safeMin: 0, safeMax: 100 }),
    Power_kW: makeTag('Power_kW', 'FLOAT32', 184.2, { address: 'V116', unit: 'kW', safeMin: 0, safeMax: 350 }),
  };

  const screen = instantiateHmiTemplate({
    template: 'INDUSTRIAL_LINE_OVERVIEW',
    screenId: 'scr_chiller_overview',
    name: 'Chiller_Plant_Overview',
    title: 'CHILLER PLANT #1 — ISA-101 PROCESS OVERVIEW',
    themeId: 'ISA_101_LIGHT',
    industryDomain: 'PROCESS_CONTINUOUS',
    screenLevel: 'L2_AREA',
    width: 1024,
    height: 600,
    eStopTag: 'EStop_Active',
    panelTitles: {
      left: 'PLANT CONTROL & COMMS',
      middle: 'CHILLED WATER HYDRAULICS',
      right: 'PUMP & VALVE STATUS',
    },
    commands: [
      { label: 'START PLANT', tagName: 'Chiller_Start_Cmd', role: 'PRIMARY_ACTION' },
      { label: 'STOP PLANT', tagName: 'Chiller_Stop_Cmd', role: 'DANGER_ACTION' },
      { label: 'AUTO MODE', tagName: 'Auto_Mode_Sel', role: 'DEFAULT' },
    ],
    commIndicators: [
      { label: 'PLC-1 TCP', tagName: 'PLC1_Comm_OK', role: 'STATUS_READONLY' },
      { label: 'VFD RS485', tagName: 'VFD1_Modbus_OK', role: 'STATUS_READONLY' },
    ],
    leftReadouts: [
      { label: 'HEADER PRESS', tagName: 'Header_Press_Bar', unit: 'bar', precision: 1 },
      { label: 'PLANT POWER', tagName: 'Power_kW', unit: 'kW', precision: 1 },
    ],
    gauge: {
      label: 'VFD PUMP SPEED',
      tagName: 'VFD_Freq_Hz',
      min: 0,
      max: 50,
      unit: 'Hz',
      precision: 1,
    },
    bar: {
      label: 'CHILLER LOAD',
      tagName: 'Plant_Load_Pct',
      min: 0,
      max: 100,
      unit: '%',
    },
    heroKpis: [
      { label: 'SUPPLY TEMP', tagName: 'Supply_Temp_C', unit: '°C', precision: 1, role: 'KPI_HERO' },
      { label: 'FLOW RATE', tagName: 'Chilled_Flow_m3h', unit: 'm³/h', precision: 1, role: 'KPI_HERO' },
    ],
    stationCycles: [
      { label: 'RETURN TEMP', tagName: 'Return_Temp_C', unit: '°C', precision: 1 },
      { label: 'DELTA-T', tagName: 'Delta_T_C', unit: '°C', precision: 1 },
      { label: 'EFFICIENCY', tagName: 'COP_Efficiency', unit: 'COP', precision: 1 },
    ],
    ioIndicators: [
      { label: 'PUMP A RUN', tagName: 'Pump_A_Run', role: 'STATUS_READONLY' },
      { label: 'PUMP B STBY', tagName: 'Pump_B_Standby', role: 'STATUS_READONLY' },
      { label: 'BYPASS OPEN', tagName: 'Bypass_Valve_Open', role: 'WARNING_ACTION' },
      { label: 'CHILLER FLT', tagName: 'Chiller_Fault', role: 'DANGER_ACTION' },
    ],
    includeAlarmTable: true,
    navTabs: [
      { label: 'OVERVIEW', targetScreenName: 'Chiller_Plant_Overview', active: true },
      { label: 'P&ID LOOP', targetScreenName: 'Hydraulics_PID' },
      { label: 'TRENDS', targetScreenName: 'Thermal_Trends' },
      { label: 'ALARMS', targetScreenName: 'Alarm_Summary' },
    ],
  });

  const validation = validateHmiScreen(screen, tags, {
    knownScreenIds: new Set([
      'Chiller_Plant_Overview',
      'Hydraulics_PID',
      'Thermal_Trends',
      'Alarm_Summary',
    ]),
  });
  if (!validation.valid) {
    throw new Error(
      `Chiller showcase failed spatial validation: collisions=${validation.collisions.length}, outOfBounds=${validation.outOfBounds.join(',')}, unresolved=${validation.unresolvedTags.join(',')}`
    );
  }

  return {
    filename: 'chiller-plant-isa101.svg',
    svg: renderScreenToSvg(screen, tags),
  };
}

function buildPackingLineShowcase(): { filename: string; svg: string } {
  const tags: Record<string, TagDefinition> = {
    Line_Auto_Run: makeTag('Line_Auto_Run', 'BOOL', true, { address: 'M20' }),
    Line_Cycle_Hold: makeTag('Line_Cycle_Hold', 'BOOL', false, { address: 'M21' }),
    Fault_Reset: makeTag('Fault_Reset', 'BOOL', false, { address: 'M22' }),
    EStop_Line: makeTag('EStop_Line', 'BOOL', false, {
      address: 'X0',
      access: 'RO',
      safetyClass: 'SIL3',
      requiresInterlock: true,
    }),
    ST1_Infeed_OK: makeTag('ST1_Infeed_OK', 'BOOL', true, { address: 'X10' }),
    ST1_Part_Sensor: makeTag('ST1_Part_Sensor', 'BOOL', true, { address: 'X11' }),
    ST1_Cycle_ms: makeTag('ST1_Cycle_ms', 'FLOAT32', 1.42, { address: 'V200', unit: 's' }),
    ST2_Press_Ready: makeTag('ST2_Press_Ready', 'BOOL', true, { address: 'X20' }),
    ST2_Torque_OK: makeTag('ST2_Torque_OK', 'BOOL', true, { address: 'X21' }),
    ST2_Cycle_ms: makeTag('ST2_Cycle_ms', 'FLOAT32', 1.58, { address: 'V202', unit: 's' }),
    ST3_Vision_Pass: makeTag('ST3_Vision_Pass', 'BOOL', true, { address: 'X30' }),
    ST3_Reject_Full: makeTag('ST3_Reject_Full', 'BOOL', false, { address: 'X31' }),
    ST3_Cycle_ms: makeTag('ST3_Cycle_ms', 'FLOAT32', 1.36, { address: 'V204', unit: 's' }),
    Conv_12_Run: makeTag('Conv_12_Run', 'BOOL', true, { address: 'Y10' }),
    Conv_23_Run: makeTag('Conv_23_Run', 'BOOL', true, { address: 'Y11' }),
    Good_Count: makeTag('Good_Count', 'INT32', 14820, { address: 'V210', unit: 'pcs' }),
    Reject_Count: makeTag('Reject_Count', 'INT32', 37, { address: 'V212', unit: 'pcs' }),
    Line_OEE_Pct: makeTag('Line_OEE_Pct', 'FLOAT32', 92.4, { address: 'V214', unit: '%' }),
    Throughput_PPM: makeTag('Throughput_PPM', 'FLOAT32', 38.0, { address: 'V216', unit: 'ppm' }),
  };

  const screen = instantiateHmiTemplate({
    template: 'MULTI_STATION_PROCESS_FLOW',
    screenId: 'scr_packing_line',
    name: 'Assembly_Line_Flow',
    title: 'DISCRETE ASSEMBLY CELL #4 — MULTI-STATION FLOW',
    themeId: 'CONTROL_ROOM_DARK',
    industryDomain: 'DISCRETE_MANUFACTURING',
    screenLevel: 'L2_AREA',
    width: 1024,
    height: 600,
    eStopTag: 'EStop_Line',
    stations: [
      {
        title: 'ST-01 INFEED',
        icon: 'Motor1',
        tagName: 'ST1_Infeed_OK',
        ioIndicators: [
          { label: 'READY', tagName: 'ST1_Infeed_OK', role: 'STATUS_READONLY' },
          { label: 'PART IN', tagName: 'ST1_Part_Sensor', role: 'STATUS_READONLY' },
        ],
        kpi: { label: 'CYCLE', tagName: 'ST1_Cycle_ms', unit: 's', precision: 2 },
      },
      {
        title: 'ST-02 SERVO PRESS',
        icon: 'HWReactor25',
        secondaryIcon: 'HWGear1',
        tagName: 'ST2_Press_Ready',
        ioIndicators: [
          { label: 'PRESS OK', tagName: 'ST2_Press_Ready', role: 'STATUS_READONLY' },
          { label: 'TORQUE OK', tagName: 'ST2_Torque_OK', role: 'STATUS_READONLY' },
        ],
        kpi: { label: 'CYCLE', tagName: 'ST2_Cycle_ms', unit: 's', precision: 2 },
      },
      {
        title: 'ST-03 VISION QC',
        icon: 'HWCursor3',
        tagName: 'ST3_Vision_Pass',
        ioIndicators: [
          { label: 'PASS', tagName: 'ST3_Vision_Pass', role: 'STATUS_READONLY' },
          { label: 'BIN FULL', tagName: 'ST3_Reject_Full', role: 'WARNING_ACTION' },
        ],
        kpi: { label: 'CYCLE', tagName: 'ST3_Cycle_ms', unit: 's', precision: 2 },
      },
    ],
    transfers: [
      { label: 'CONV-12', fluid: 'TRANSFER', conveyorTagName: 'Conv_12_Run' },
      { label: 'CONV-23', fluid: 'TRANSFER', conveyorTagName: 'Conv_23_Run' },
    ],
    quickCommands: [
      { label: 'AUTO RUN', tagName: 'Line_Auto_Run', role: 'PRIMARY_ACTION' },
      { label: 'CYCLE HOLD', tagName: 'Line_Cycle_Hold', role: 'WARNING_ACTION' },
      { label: 'FAULT RESET', tagName: 'Fault_Reset', role: 'DEFAULT' },
    ],
    bottomReadouts: [
      { label: 'GOOD PARTS', tagName: 'Good_Count', unit: 'pcs', role: 'KPI_HERO' },
      { label: 'REJECTS', tagName: 'Reject_Count', unit: 'pcs' },
      { label: 'LINE OEE', tagName: 'Line_OEE_Pct', unit: '%', precision: 1, role: 'KPI_HERO' },
      { label: 'RATE', tagName: 'Throughput_PPM', unit: 'ppm', precision: 1 },
    ],
    navTabs: [
      { label: 'LINE FLOW', targetScreenName: 'Assembly_Line_Flow', active: true },
      { label: 'ST-01 I/O', targetScreenName: 'Station_01_IO' },
      { label: 'ST-02 I/O', targetScreenName: 'Station_02_IO' },
      { label: 'ALARMS', targetScreenName: 'Line_Alarms' },
    ],
  });

  const validation = validateHmiScreen(screen, tags, {
    knownScreenIds: new Set([
      'Assembly_Line_Flow',
      'Station_01_IO',
      'Station_02_IO',
      'Line_Alarms',
    ]),
  });
  if (!validation.valid) {
    throw new Error(
      `Packing line showcase failed spatial validation: collisions=${validation.collisions.length}, outOfBounds=${validation.outOfBounds.join(',')}, unresolved=${validation.unresolvedTags.join(',')}`
    );
  }

  return {
    filename: 'packing-line-discrete.svg',
    svg: renderScreenToSvg(screen, tags),
  };
}

const outDir = path.resolve(process.cwd(), 'docs/showcase');
fs.mkdirSync(outDir, { recursive: true });

for (const artifact of [buildChillerPlantShowcase(), buildPackingLineShowcase()]) {
  const dest = path.join(outDir, artifact.filename);
  fs.writeFileSync(dest, artifact.svg, 'utf-8');
  console.log(`Generated ${path.relative(process.cwd(), dest)} (${artifact.svg.length} bytes)`);
}

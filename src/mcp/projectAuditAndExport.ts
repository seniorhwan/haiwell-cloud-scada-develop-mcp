/**
 * Project Bundle Exporter, Pre-Deployment Safety & RS-485/WinCache Auditor,
 * and Tag Write Safety Guard.
 */

import {
  detectWordOverlapConflicts,
  getWordSpanForType,
  validateAddressSpanBounds,
  validatePlcAddress,
  validateTagValueForType,
} from "./plcAddressing";
import {
  validateFbdNetwork,
  validateLadderGraph,
  validateStructuredText,
} from "./iec61131";
import { renderScreenToSvg, validateHmiScreen } from "./hmiGenerator";
import { auditScreenSpatially, REAL_HAIWELL_350_TREE_NODES } from "./hmiSpatialEngine";
import { auditHmiScreenDesign } from "./hmiDesignSystem";
import { compileProjectToHwExport } from "./hwExportCompiler";
import { generateOpcUaNodeSet2Xml } from "./protocolAdapters";
import { validateHaiwellScript } from "./scriptAnalyzer";
import { escapeCsvCell, getOwnTag, hasOwnTag } from "./tools/shared";
import { SERVER_VERSION } from "./version";
import type { HaiwellDomain, HaiwellProject, PlcDriverProtocol, TagDefinition } from "./types";

export function buildProjectExportBundle(project: HaiwellProject) {
  const tagCsvHeader =
    'name,scope,deviceId,address,modbus0Based,modbus1Based,wordSpan,dataType,access,unit,safeMin,safeMax,safetyClass,requiresInterlock';
  const tagCsvRows = Object.values(project.tags).map((t) =>
    [
      escapeCsvCell(t.name, true),
      escapeCsvCell(t.scope),
      escapeCsvCell(t.deviceId ?? '', true),
      escapeCsvCell(t.address ?? '', true),
      escapeCsvCell(t.modbusOffset0Based ?? ''),
      escapeCsvCell(t.modbusAddress1Based ?? ''),
      escapeCsvCell(t.wordSpan ?? ''),
      escapeCsvCell(t.dataType),
      escapeCsvCell(t.access),
      escapeCsvCell(t.unit ?? '', true),
      escapeCsvCell(t.safeMin ?? ''),
      escapeCsvCell(t.safeMax ?? ''),
      escapeCsvCell(t.safetyClass),
      escapeCsvCell(t.requiresInterlock),
    ].join(',')
  );

  const deviceMap = new Map(project.devices.map((d) => [d.id, d]));

  const formatHaiwellRegisterType = (t: TagDefinition): string => {
    if (t.scope !== 'PLC') return t.scope === 'INTERNAL' ? 'Internal' : t.scope;
    const dev = t.deviceId ? deviceMap.get(t.deviceId) : undefined;
    if (dev && t.address) {
      const parsed = validatePlcAddress(dev.protocol, t.address, {
        addressOffset: dev.addressOffset ?? 'BASE_0',
      });
      if (parsed.valid && parsed.modbusArea) {
        if (parsed.modbusArea === 'DI') return '1X(Digital input,Function code 02)';
        if (parsed.modbusArea === 'COIL') return '0X(Digital output,Function code 01 05)';
        if (parsed.modbusArea === 'IR') return '3X(Analog input,Function code 04)';
        if (parsed.modbusArea === 'HR') return '4X(Analog output,Function code 03 06)';
      }
    }
    const addr = (t.address ?? '').trim().toUpperCase();
    const m1 = t.modbusAddress1Based;
    // Check 3X/IR and 4X/HR BEFORE 1X/I and 0X/COIL so "IR:0" is never captured by /^I/
    if (/^(IR:|3X|AI|IW|PIW)/.test(addr) || (m1 !== undefined && ((m1 >= 30001 && m1 < 40000) || (m1 >= 300001 && m1 <= 365536)))) {
      return '3X(Analog input,Function code 04)';
    }
    if (/^(HR:|4X|AQ|MW|QW|VW|DB|V\d|TV\d|CV\d|SV\d|DM\d|D\d)/.test(addr) || (m1 !== undefined && ((m1 >= 40001 && m1 < 50000) || (m1 >= 400001 && m1 <= 465536)))) {
      return '4X(Analog output,Function code 03 06)';
    }
    if (/^(DI:|1X|X\d|I\d|%I)/.test(addr) || (m1 !== undefined && ((m1 >= 10001 && m1 < 20000) || (m1 >= 100001 && m1 <= 165536)))) {
      return '1X(Digital input,Function code 02)';
    }
    if (/^(COIL:|0X|Y\d|Q\d|M\d|T\d|C\d|S\d|%Q)/.test(addr) || (m1 !== undefined && m1 >= 1 && m1 < 10000)) {
      return '0X(Digital output,Function code 01 05)';
    }
    return '4X(Analog output,Function code 03 06)';
  };
  const formatHaiwellRegisterAddress = (t: TagDefinition): string => {
    const rawAddr = (t.address ?? '').trim();
    const bitSuffixMatch = /\.(\d+)$/.exec(rawAddr);
    if (t.modbusOffset0Based !== undefined) {
      // Preserve bit-slice suffix on word registers (e.g., V200.3 -> "200.3")
      if (bitSuffixMatch && t.dataType === 'BOOL' && /^(?:V|TV|CV|SV|4X|3X|HR:|IR:|D|DM|MW|QW)/i.test(rawAddr)) {
        return `${t.modbusOffset0Based}.${bitSuffixMatch[1]}`;
      }
      return String(t.modbusOffset0Based);
    }
    const prefixedMatch = /^(?:HR:|IR:|COIL:|DI:|4X|3X|1X|0X)(\d+(?:\.\d+)?)$/i.exec(rawAddr);
    if (prefixedMatch) {
      return prefixedMatch[1];
    }
    return rawAddr;
  };
  const formatHaiwellDataType = (dt: TagDefinition['dataType']): string => {
    switch (dt) {
      case 'BOOL':
        return 'Bool';
      case 'INT16':
        return 'Integer';
      case 'UINT16':
        return 'UInteger';
      case 'INT32':
        return 'Long';
      case 'UINT32':
        return 'ULong';
      case 'FLOAT32':
        return 'Float';
      case 'FLOAT64':
        return 'Double';
      case 'STRING':
        return 'String';
      case 'BCD16':
        return '16-bit BCD';
      case 'BCD32':
        return '32-bit BCD';
    }
  };
  const formatHaiwellAccess = (access: TagDefinition['access']): string =>
    access === 'RO' ? 'Read only' : access === 'WO' ? 'Write only' : 'Read and write';
  const formatHaiwellFreq = (freq?: TagDefinition['collectFrequency']): string =>
    freq === 'HIGH' ? 'High speed' : freq === 'LOW' ? 'Low speed' : 'Normal';

  const haiwellVarHeader =
    'Variable name,Register type,Address format,Register address,Address length,Data type,Read-write mode,Acquisition frequency,Always Collect,Description';
  const allTags = Object.values(project.tags);
  const plcTags = allTags.filter((t) => t.scope === 'PLC');
  const internalTags = allTags.filter((t) => t.scope !== 'PLC');
  const formatHaiwellRow = (t: TagDefinition) =>
    [
      escapeCsvCell(t.name, true),
      escapeCsvCell(formatHaiwellRegisterType(t)),
      escapeCsvCell('Decimal'),
      escapeCsvCell(formatHaiwellRegisterAddress(t), true),
      escapeCsvCell(Math.max(1, t.wordSpan ?? getWordSpanForType(t.dataType))),
      escapeCsvCell(formatHaiwellDataType(t.dataType)),
      escapeCsvCell(formatHaiwellAccess(t.access)),
      escapeCsvCell(formatHaiwellFreq(t.collectFrequency)),
      escapeCsvCell(t.alwaysCollect ? 'TRUE' : 'FALSE'),
      escapeCsvCell(t.description ?? '', true),
    ].join(',');
  const haiwellVarRows = plcTags.map(formatHaiwellRow);
  const haiwellInternalHeader = 'Variable name,Scope,Register address,Data type,Initial value,Description';
  let nextInternalWord = 0;
  const haiwellInternalRows = internalTags.map((t) => {
    let regAddr = (t.address ?? '').trim();
    if (!regAddr) {
      const span = t.dataType === 'STRING' ? 16 : Math.max(1, t.wordSpan ?? getWordSpanForType(t.dataType));
      regAddr = `W${nextInternalWord}`;
      nextInternalWord += span;
    }
    return [
      escapeCsvCell(t.name, true),
      escapeCsvCell(t.scope),
      escapeCsvCell(regAddr),
      escapeCsvCell(formatHaiwellDataType(t.dataType)),
      escapeCsvCell(t.currentValue ?? '', true),
      escapeCsvCell(t.description ?? '', true),
    ].join(',');
  });

  return {
    format: `haiwell-cloud-scada-bundle/v${SERVER_VERSION}`,
    exportedAt: new Date().toISOString(),
    projectMeta: {
      id: project.id,
      name: project.name,
      hwdevFileName: project.hwdevFileName,
      version: project.version,
      revision: project.revision,
      targetHardware: project.targetHardware,
      resolution: project.resolution,
      defaultLanguage: project.defaultLanguage,
      cloudEnabled: project.cloudEnabled,
      networkProjectEnabled: project.networkProjectEnabled,
      networkProjectPort: project.networkProjectPort,
      targetDownloadIp: project.targetDownloadIp,
      startupScreenId: project.startupScreenId,
    },
    artifacts: {
      'project.hwdev.manifest.json': {
        schema: 'haiwell.cloud.scada.3.50.hwdev-manifest/v1',
        artifactRole: 'MCP_INTERMEDIATE_PROJECT_MANIFEST',
        hwdevDirectBinaryWriteSupported: false,
        hwdevBinaryFormatNote:
          'Real .hwdev files are encrypted proprietary binary containers (1024-byte page-aligned ciphertext) and cannot be written directly offline; use haiwell_open_project_bridge_export against an open Haiwell Cloud Scada window.',
        variablesCsvNote:
          'haiwell_variables_import.csv exports PLC device variables with headers matching the Haiwell Cloud Scada 3.50.1.19 Device Variable Grid (Variable name, Register type, Address format, Register address, Address length, Data type, Read-write mode, Acquisition frequency, Always Collect, Description). Non-PLC internal/system variables are exported separately in haiwell_internal_variables.csv.',
        hwdevFileName: project.hwdevFileName,
        projectBrowserNodesCovered: [...REAL_HAIWELL_350_TREE_NODES],
        project,
      },
      'project.hwsp.json': project,
      'haiwell_variables_import.csv': [haiwellVarHeader, ...haiwellVarRows].join('\n'),
      'haiwell_internal_variables.csv': [haiwellInternalHeader, ...haiwellInternalRows].join('\n'),
      'tags.csv': [tagCsvHeader, ...tagCsvRows].join('\n'),
      'opcua/nodeset2.xml': generateOpcUaNodeSet2Xml(project),
      'mqtt/bindings.json': project.mqtt,
      'screens/svg': Object.fromEntries(
        project.screens.map((s) => [`${s.id}.svg`, renderScreenToSvg(s, project.tags)])
      ),
      'plc/pous': Object.fromEntries(project.pous.map((p) => [`${p.name}.${p.language.toLowerCase()}`, p.source])),
      'scripts/js': Object.fromEntries(project.scripts.map((s) => [`${s.name}.js`, s.code])),
      ...(project.screens.length > 0 ? { 'project.hwExport': compileProjectToHwExport(project).xml } : {}),
    },
  };
}

export function runProjectSafetyAudit(project: HaiwellProject) {
  const findings: {
    code: string;
    severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    domain: HaiwellDomain;
    target: string;
    message: string;
    remediation: string;
  }[] = [];

  const deviceProtocols = new Map<string, PlcDriverProtocol>(project.devices.map((d) => [d.id, d.protocol]));
  const deviceOffsets = new Map<string, 'BASE_0' | 'BASE_1'>(
    project.devices.map((d) => [d.id, d.addressOffset ?? 'BASE_0'])
  );

  // 1. Multi-word & exact register overlap check (honoring per-device BASE_0 / BASE_1 addressOffset)
  for (const conflict of detectWordOverlapConflicts(project.tags, deviceProtocols, deviceOffsets)) {
    findings.push({
      code: 'AUD-TAG-OVERLAP',
      severity: 'CRITICAL',
      domain: 'tags',
      target: `${conflict.tagA} <-> ${conflict.tagB}`,
      message: conflict.reason,
      remediation: 'Reassign non-overlapping PLC registers accounting for 32-bit (2-word) and 64-bit (4-word) spans.',
    });
  }

  for (const tag of Object.values(project.tags)) {
    if (tag.scope === 'PLC') {
      if (!tag.deviceId || !deviceProtocols.has(tag.deviceId)) {
        findings.push({
          code: 'AUD-TAG-ORPHAN-DEVICE',
          severity: 'HIGH',
          domain: 'tags',
          target: tag.name,
          message: `PLC tag "${tag.name}" references unknown deviceId "${tag.deviceId ?? ''}".`,
          remediation: 'Add the missing device via haiwell_device_add or rebind deviceId.',
        });
      } else if (tag.address) {
        const parsed = validatePlcAddress(deviceProtocols.get(tag.deviceId)!, tag.address, {
          addressOffset: deviceOffsets.get(tag.deviceId) ?? 'BASE_0',
        });
        if (!parsed.valid) {
          findings.push({
            code: 'AUD-TAG-BAD-ADDR',
            severity: 'CRITICAL',
            domain: 'tags',
            target: tag.name,
            message: parsed.error,
            remediation: parsed.hint,
          });
        } else {
          const spanCheck = validateAddressSpanBounds(parsed, tag.dataType, tag.wordSpan);
          if (!spanCheck.valid) {
            findings.push({
              code: 'AUD-TAG-BAD-ADDR',
              severity: 'CRITICAL',
              domain: 'tags',
              target: tag.name,
              message: spanCheck.error,
              remediation: 'Assign a lower starting register index so the full multi-word span fits within hardware bounds.',
            });
          } else if (parsed.readOnly && tag.access !== 'RO') {
            findings.push({
              code: 'AUD-TAG-RO-VIOLATION',
              severity: 'CRITICAL',
              domain: 'tags',
              target: tag.name,
              message: `Tag "${tag.name}" allows ${tag.access} access on physical read-only register ${tag.address}.`,
              remediation: 'Set tag access mode to RO.',
            });
          }
        }
      }
    }
    if ((tag.safetyClass === 'SIL2' || tag.safetyClass === 'SIL3') && tag.access !== 'RO' && !tag.requiresInterlock) {
      findings.push({
        code: 'AUD-SIL-INTERLOCK',
        severity: 'CRITICAL',
        domain: 'security',
        target: tag.name,
        message: `Writable ${tag.safetyClass} tag "${tag.name}" does not enforce requiresInterlock=true.`,
        remediation: 'Enable requiresInterlock on all SIL2/SIL3 writable outputs.',
      });
    }
  }

  // 2. Validate IEC 61131-3 POUs (ST, LD, FBD)
  for (const pou of project.pous) {
    const res =
      pou.language === 'ST'
        ? validateStructuredText(pou.source)
        : pou.language === 'LD'
          ? validateLadderGraph(pou.name, pou.source)
          : validateFbdNetwork(pou.name, pou.source);
    if (!res.valid) {
      findings.push({
        code: 'AUD-IEC-INVALID',
        severity: 'CRITICAL',
        domain: 'iec61131',
        target: pou.name,
        message: `POU "${pou.name}" (${pou.language}) has ${res.summary.errors} IEC 61131-3 error(s).`,
        remediation: 'Fix diagnostics reported by haiwell_iec61131_validate before deployment.',
      });
    }
  }

  // 3. Validate HMI screens (collisions, bounds, tags, nav links, touch targets, RO writes, duplicates, ranges, pipes)
  const screenIds = new Set(project.screens.map((s) => s.id));
  if (project.startupScreenId && !screenIds.has(project.startupScreenId)) {
    findings.push({
      code: 'AUD-STARTUP-SCREEN',
      severity: 'HIGH',
      domain: 'hmi',
      target: project.startupScreenId,
      message: `Project startupScreenId "${project.startupScreenId}" does not match any HMI screen in project "${project.id}".`,
      remediation: 'Create the missing startup screen or update startupScreenId to an existing screen ID.',
    });
  } else if (!project.startupScreenId && project.screens.length > 0) {
    findings.push({
      code: 'AUD-STARTUP-SCREEN',
      severity: 'MEDIUM',
      domain: 'hmi',
      target: project.id,
      message: `Project "${project.id}" defines ${project.screens.length} HMI screen(s) but has no startupScreenId configured.`,
      remediation: 'Assign startupScreenId to the primary operator overview screen.',
    });
  }
  for (const screen of project.screens) {
    const res = validateHmiScreen(screen, project.tags, {
      knownScreenIds: screenIds,
      targetHardware: project.targetHardware,
    });
    if (!res.valid) {
      findings.push({
        code: 'AUD-HMI-LAYOUT',
        severity: 'HIGH',
        domain: 'hmi',
        target: screen.id,
        message: `Screen "${screen.name}" issues: collisions=${res.collisions.length}, outOfBounds=${res.outOfBounds.length}, unresolvedTags=${res.unresolvedTags.length}, brokenNav=${res.brokenNavTargets.length}, touchTargets=${res.touchTargetViolations.length}, duplicateIds=${res.duplicateWidgetIds.length}, roWriteWidgets=${res.readOnlyWriteWidgets.length}, invalidRanges=${res.invalidRanges.length}, disconnectedPipes=${res.disconnectedPipes.length}.`,
        remediation: 'Regenerate or fix widget geometry, bindings, read-only write flags, ranges, pipes, and navigation links.',
      });
    }
    const visAudit = auditHmiScreenDesign(screen, project.tags, {
      targetHardware: project.targetHardware,
    });
    if (!visAudit.valid) {
      const blocking = visAudit.issues.filter((i) => i.severity === 'ERROR');
      const sample = blocking
        .slice(0, 4)
        .map((i) => `${i.code}@${i.widgetId}`)
        .join(', ');
      findings.push({
        code: 'AUD-HMI-READABILITY',
        severity: 'HIGH',
        domain: 'hmi',
        target: screen.id,
        message: `Screen "${screen.name}" has ${blocking.length} visual readability defect(s) (${sample}${blocking.length > 4 ? ', ...' : ''}).`,
        remediation: 'Run haiwell_hmi_design_audit with autoFix=true to repair contrast, text sizing, or header overlaps.',
      });
    }
  }

  // 1a. HMI Screen Cache & Association Caching Checks (AlwaysCache <= 30, WinCache)
  if (project.winCache === false && project.screens.length > 1) {
    findings.push({
      code: 'AUD-SCREEN-CACHE',
      severity: 'HIGH',
      domain: 'hmi',
      target: project.id,
      message: `Project "${project.name}" has ${project.screens.length} screens with winCache=false, disabling Haiwell frame-association caching across screen switches.`,
      remediation: 'Enable project.WinCache=1 (winCache: true) and mark primary screens with AlwaysCache=1.',
    });
  }
  const alwaysCachedCount = project.screens.filter((s) => s.alwaysCache === true).length;
  if (alwaysCachedCount > 30) {
    findings.push({
      code: 'AUD-SCREEN-CACHE',
      severity: 'HIGH',
      domain: 'hmi',
      target: project.id,
      message: `${alwaysCachedCount} HMI screens request AlwaysCache=1, exceeding Haiwell's 30-window AlwaysCache limit.`,
      remediation: 'Restrict AlwaysCache=1 to at most 30 frequently accessed displays.',
    });
  }

  // 1b. RS-485 RTU Daisy-Chain Bus Framing & Slave ID Uniqueness Check
  const rtuByPort = new Map<string, typeof project.devices>();
  for (const dev of project.devices) {
    if (dev.enabled && dev.transport === 'RTU' && dev.serialPort) {
      const key = dev.serialPort.trim().toUpperCase();
      const list = rtuByPort.get(key) ?? [];
      list.push(dev);
      rtuByPort.set(key, list);
    }
  }
  for (const [port, devs] of rtuByPort.entries()) {
    const seenIds = new Set<number>();
    const ref = devs[0];
    for (const d of devs) {
      if (seenIds.has(d.stationId)) {
        findings.push({
          code: 'AUD-RS485-BUS',
          severity: 'CRITICAL',
          domain: 'devices',
          target: `${port}:${d.id}`,
          message: `Duplicate Modbus RTU Slave ID ${d.stationId} on shared serial bus ${port}.`,
          remediation: 'Assign unique stationId (1..247) to every PLC on the RS-485 daisy-chain.',
        });
      }
      seenIds.add(d.stationId);
      if (
        d.baudRate !== ref.baudRate ||
        d.dataBits !== ref.dataBits ||
        d.parity !== ref.parity ||
        d.stopBits !== ref.stopBits
      ) {
        findings.push({
          code: 'AUD-RS485-BUS',
          severity: 'CRITICAL',
          domain: 'devices',
          target: `${port}:${d.id}`,
          message: `Serial framing mismatch on ${port}: "${d.name}" (${d.baudRate}-${d.dataBits}-${d.parity}-${d.stopBits}) differs from "${ref.name}" (${ref.baudRate}-${ref.dataBits}-${ref.parity}-${ref.stopBits}).`,
          remediation: 'Unify baudRate, dataBits, parity, and stopBits across all slaves sharing an RS-485 bus.',
        });
      }
      if (d.initErrorCount !== undefined && d.initErrorCount <= 1) {
        findings.push({
          code: 'AUD-RS485-CLEAR-DATA-RISK',
          severity: 'HIGH',
          domain: 'devices',
          target: `${port}:${d.id}`,
          message: `Device "${d.name}" on ${port} has initErrorCount=${d.initErrorCount}. Haiwell CDevice::ClearData() wipes all non-STRING PLC tags to 0 on a single transient timeout/screen-switch abort.`,
          remediation: 'Set initErrorCount >= 5 so transient RS-485 retries do not zero live HMI counters.',
        });
      }
      if (devs.length > 1) {
        if (d.intervalOfCommMs === 0) {
          findings.push({
            code: 'AUD-RS485-BUS-CONTENTION',
            severity: 'HIGH',
            domain: 'devices',
            target: `${port}:${d.id}`,
            message: `Multi-slave bus ${port} (${devs.length} devices) has intervalOfCommMs=0 on "${d.name}", risking RS-485 turnaround collisions.`,
            remediation: 'Set intervalOfCommMs >= 20 ms (> 3.5 char times) between Modbus RTU frames.',
          });
        }
        if ((d.baudRate ?? 9600) <= 19200 && d.timeoutMs < 300) {
          findings.push({
            code: 'AUD-RS485-BUS-CONTENTION',
            severity: 'HIGH',
            domain: 'devices',
            target: `${port}:${d.id}`,
            message: `Multi-slave bus ${port} at ${d.baudRate ?? 9600} bps has tight timeoutMs=${d.timeoutMs} ms on "${d.name}".`,
            remediation: 'Raise timeoutMs to >= 500 ms for multi-register RTU reads on shared slow serial buses.',
          });
        }
        if ((d.baudRate ?? 9600) <= 9600 && d.highSpeedMs !== undefined && d.highSpeedMs < 100) {
          findings.push({
            code: 'AUD-RS485-BUS-CONTENTION',
            severity: 'HIGH',
            domain: 'devices',
            target: `${port}:${d.id}`,
            message: `Multi-slave 9600 bps bus ${port} has highSpeedMs=${d.highSpeedMs} ms on "${d.name}", saturating fast-queue polling during screen switches.`,
            remediation: 'Increase highSpeedMs to >= 100 ms (and tryIntervalMs <= 1000 ms for faster recovery).',
          });
        }
      }
    }
  }

  // 4. Validate JavaScript scripts (Strict ES5 on ARM HMIs + Haiwell 3.50.x runtime traps)
  const displayedTags = new Set<string>();
  for (const screen of project.screens) {
    for (const w of screen.widgets) {
      if (w.tagName) displayedTags.add(w.tagName);
    }
  }
  const cyclicScripts = project.scripts.filter((s) => s.trigger === 'CYCLIC');
  if (cyclicScripts.length > 1) {
    findings.push({
      code: 'AUD-MULTI-TIMER',
      severity: 'MEDIUM',
      domain: 'scripts',
      target: cyclicScripts.map((s) => s.id).join(', '),
      message: `${cyclicScripts.length} separate CYCLIC scripts defined. Haiwell Cloud SCADA 3.50.x www.js timerEventActions() has a multi-timer return bug that can skip subsequent cyclic tasks.`,
      remediation: 'Consolidate periodic tasks into a single STARTUP script driving one Common.SetInterval(workerTick, ms) loop.',
    });
  }

  const bgPolledTagsWarned = new Set<string>();
  for (const script of project.scripts) {
    const res = validateHaiwellScript(script.code, project.tags, {
      trigger: script.trigger,
      intervalMs: script.intervalMs,
      triggerTag: script.triggerTag,
      targetHardware: project.targetHardware,
    });
    if (!res.valid) {
      findings.push({
        code: 'AUD-SCRIPT-INVALID',
        severity: 'HIGH',
        domain: 'scripts',
        target: script.name,
        message: `Script "${script.name}" failed static validation (${res.diagnostics.filter((d) => d.severity === 'ERROR').length} error(s)).`,
        remediation: 'Run haiwell_script_validate and resolve ES5 syntax, referenced tags, or forbidden APIs.',
      });
    }
    if (script.trigger === 'STARTUP' || script.trigger === 'CYCLIC' || script.trigger === 'TAG_CHANGE') {
      const refs = new Set<string>([...res.referencedTags, ...(script.triggerTag ? [script.triggerTag] : [])]);
      for (const tagName of refs) {
        const tag = getOwnTag(project, tagName);
        if (tag && tag.scope === 'PLC' && !displayedTags.has(tagName) && !tag.alwaysCollect && !bgPolledTagsWarned.has(tagName)) {
          bgPolledTagsWarned.add(tagName);
          findings.push({
            code: 'AUD-ALWAYS-COLLECT',
            severity: 'MEDIUM',
            domain: 'tags',
            target: tagName,
            message: `PLC tag "${tagName}" is used by background script "${script.name}" but is not bound to any HMI screen and has alwaysCollect=false (Haiwell HMI skips polling unrendered PLC tags unless Always Collect is enabled).`,
            remediation: `Set alwaysCollect=true on tag "${tagName}" via haiwell_tag_upsert_batch.`,
          });
        }
      }
    }
  }

  // 5. Security & IIoT protocol checks
  if (project.cloudEnabled && !project.security.abKeyEnabled) {
    findings.push({
      code: 'AUD-SEC-ABKEY',
      severity: 'HIGH',
      domain: 'security',
      target: project.id,
      message: 'Cloud access enabled without Haiwell A/B Key verification.',
      remediation: 'Enable abKeyEnabled via haiwell_security_policy.',
    });
  }
  if (project.opcua.securityPolicy === 'None' || project.opcua.securityMode === 'None') {
    findings.push({
      code: 'AUD-OPCUA-INSECURE',
      severity: 'HIGH',
      domain: 'opcua',
      target: project.opcua.endpointUrl,
      message: 'OPC UA endpoint is configured without message signing/encryption.',
      remediation: 'Use Basic256Sha256 + SignAndEncrypt in production.',
    });
  }
  if (project.mqtt.bindings.some((b) => b.allowRemoteWrite && !project.mqtt.tlsEnabled)) {
    findings.push({
      code: 'AUD-MQTT-TLS',
      severity: 'CRITICAL',
      domain: 'mqtt',
      target: project.mqtt.brokerUri,
      message: 'MQTT remote tag write is enabled over plaintext (non-TLS) broker.',
      remediation: 'Enable TLS (mqtts://) or disable allowRemoteWrite.',
    });
  }

  // 6. Dangling tag reference audit across alarms, OPC UA, MQTT, triggers, recipes, trends, Data-Link, reports
  const pushDangling = (domain: HaiwellDomain, target: string, tagName: string) => {
    findings.push({
      code: 'AUD-DANGLING-TAG',
      severity: 'HIGH',
      domain,
      target,
      message: `${target} references missing SCADA tag "${tagName}".`,
      remediation: `Create tag "${tagName}" or remove the stale reference before deployment.`,
    });
  };
  for (const alm of project.alarms) {
    if (!hasOwnTag(project, alm.tagName)) pushDangling('alarms', `alarm:${alm.id}`, alm.tagName);
  }
  for (const node of project.opcua.nodes) {
    if (!hasOwnTag(project, node.tagName)) pushDangling('opcua', `opcua_node:${node.nodeId}`, node.tagName);
  }
  for (const bind of project.mqtt.bindings) {
    for (const tn of bind.tags) {
      if (!hasOwnTag(project, tn)) pushDangling('mqtt', `mqtt_binding:${bind.id}`, tn);
    }
  }
  const scriptIds = new Set(project.scripts.map((s) => s.id));
  const webhookIds = new Set(project.webhooks.map((w) => w.id));
  const reportIds = new Set(project.reports.map((r) => r.id));
  const hasRecipeTarget = (targetId: string): boolean => {
    const [grpId, recId] = targetId.split(':');
    const grp = project.recipes.find((r) => r.id === grpId);
    return Boolean(grp && recId && grp.records.some((rec) => rec.recordId === recId));
  };
  const pushDanglingRef = (domain: HaiwellDomain, target: string, refKind: string, targetId: string) => {
    findings.push({
      code: 'AUD-DANGLING-REF',
      severity: 'HIGH',
      domain,
      target,
      message: `${target} references missing ${refKind} "${targetId}".`,
      remediation: `Create the missing ${refKind} "${targetId}" or remove the stale reference before deployment.`,
    });
  };
  for (const ev of project.eventTriggers) {
    if (!hasOwnTag(project, ev.sourceTag)) pushDangling('scripts', `event_trigger:${ev.id}`, ev.sourceTag);
    if (ev.actionType === 'WRITE_TAG' && !hasOwnTag(project, ev.targetId)) {
      pushDangling('scripts', `event_trigger:${ev.id}`, ev.targetId);
    } else if (ev.actionType === 'OPEN_SCREEN' && !screenIds.has(ev.targetId)) {
      pushDanglingRef('scripts', `event_trigger:${ev.id}`, 'screen', ev.targetId);
    } else if (ev.actionType === 'RUN_SCRIPT' && !scriptIds.has(ev.targetId)) {
      pushDanglingRef('scripts', `event_trigger:${ev.id}`, 'script', ev.targetId);
    } else if (ev.actionType === 'SEND_WEBHOOK' && !webhookIds.has(ev.targetId)) {
      pushDanglingRef('scripts', `event_trigger:${ev.id}`, 'webhook', ev.targetId);
    } else if (ev.actionType === 'DOWNLOAD_RECIPE' && !hasRecipeTarget(ev.targetId)) {
      pushDanglingRef('scripts', `event_trigger:${ev.id}`, 'recipe', ev.targetId);
    }
  }
  for (const sch of project.schedules) {
    if (sch.actionType === 'WRITE_TAG' && !hasOwnTag(project, sch.targetId)) {
      pushDangling('operations', `schedule:${sch.id}`, sch.targetId);
    } else if (sch.actionType === 'RUN_SCRIPT' && !scriptIds.has(sch.targetId)) {
      pushDanglingRef('operations', `schedule:${sch.id}`, 'script', sch.targetId);
    } else if (sch.actionType === 'DOWNLOAD_RECIPE' && !hasRecipeTarget(sch.targetId)) {
      pushDanglingRef('operations', `schedule:${sch.id}`, 'recipe', sch.targetId);
    } else if (sch.actionType === 'EXPORT_REPORT' && !reportIds.has(sch.targetId)) {
      pushDanglingRef('operations', `schedule:${sch.id}`, 'report', sch.targetId);
    }
  }
  for (const rcp of project.recipes) {
    for (const tn of rcp.tagNames) {
      if (!hasOwnTag(project, tn)) pushDangling('recipes', `recipe:${rcp.id}`, tn);
    }
  }
  for (const trd of project.trends) {
    for (const tn of trd.tagNames) {
      if (!hasOwnTag(project, tn)) pushDangling('trends', `trend:${trd.id}`, tn);
    }
  }
  for (const dl of project.dataLinks) {
    for (const col of dl.columnMappings) {
      if (!hasOwnTag(project, col.tagName)) pushDangling('datalink', `datalink:${dl.id}`, col.tagName);
    }
  }
  for (const rp of project.reports) {
    for (const col of rp.columns) {
      if (!hasOwnTag(project, col.tagName)) pushDangling('operations', `report:${rp.id}`, col.tagName);
    }
  }
  for (const dg of project.dataGroups ?? []) {
    for (const tn of dg.tagNames) {
      if (!hasOwnTag(project, tn)) pushDangling('datalink', `data_group:${dg.id}`, tn);
    }
    if (dg.triggerTag && !hasOwnTag(project, dg.triggerTag)) {
      pushDangling('datalink', `data_group:${dg.id}`, dg.triggerTag);
    }
  }
  if (project.rfid?.uidTargetTag && !hasOwnTag(project, project.rfid.uidTargetTag)) {
    pushDangling('security', 'rfid:uidTargetTag', project.rfid.uidTargetTag);
  }
  if (project.rfid?.cardPresentTag && !hasOwnTag(project, project.rfid.cardPresentTag)) {
    pushDangling('security', 'rfid:cardPresentTag', project.rfid.cardPresentTag);
  }
  for (const per of project.peripherals ?? []) {
    if (per.targetTagName && !hasOwnTag(project, per.targetTagName)) {
      pushDangling('operations', `peripheral:${per.id}`, per.targetTagName);
    }
  }
  for (const mt of project.cloudMonitor?.monitoredTags ?? []) {
    const tag = getOwnTag(project, mt.tagName);
    if (!tag) {
      pushDangling('datalink', 'cloud_monitor', mt.tagName);
    } else if (mt.allowRemoteWrite && (tag.access === 'RO' || tag.safetyClass === 'SIL3')) {
      findings.push({
        code: 'AUD-CLOUD-INTERLOCK',
        severity: 'CRITICAL',
        domain: 'security',
        target: `cloud_monitor:${mt.tagName}`,
        message: `Cloud platform data monitor allows remote write to ${tag.access === 'RO' ? 'read-only' : 'SIL3'} tag "${mt.tagName}".`,
        remediation: 'Disable allowRemoteWrite on RO/SIL3 tags in haiwell_cloud_monitor_configure.',
      });
    }
  }
  for (const aud of project.audioClips ?? []) {
    if (aud.triggerTag && !hasOwnTag(project, aud.triggerTag)) {
      pushDangling('operations', `audio:${aud.id}`, aud.triggerTag);
    }
  }
  const dataGroupIds = new Set((project.dataGroups ?? []).map((dg) => dg.id));
  for (const srv of project.dataReportingServers ?? []) {
    if (srv.enabled && !srv.tlsRequired && (srv.protocol === 'HTTP_REST' || srv.protocol === 'MQTT')) {
      findings.push({
        code: 'AUD-REPORTING-TLS',
        severity: 'HIGH',
        domain: 'datalink',
        target: `data_reporting_server:${srv.id}`,
        message: `Data reporting server "${srv.id}" pushes plant data over unencrypted ${srv.protocol}.`,
        remediation: 'Enable tlsRequired=true and use https:// or mqtts://.',
      });
    }
    for (const dgId of srv.dataGroupIds ?? []) {
      if (!dataGroupIds.has(dgId)) {
        pushDanglingRef('datalink', `data_reporting_server:${srv.id}`, 'data_group', dgId);
      }
    }
  }
  for (const cam of project.cameras ?? []) {
    if (cam.screenId && !screenIds.has(cam.screenId)) {
      pushDanglingRef('operations', `camera:${cam.id}`, 'screen', cam.screenId);
    }
  }
  if (project.transparentTunnel?.targetDeviceId && !deviceProtocols.has(project.transparentTunnel.targetDeviceId)) {
    pushDanglingRef('devices', 'transparent_tunnel', 'device', project.transparentTunnel.targetDeviceId);
  }
  const userGroupNames = new Set((project.security?.userGroups ?? []).map((g) => g.groupName));
  for (const card of project.rfid?.cards ?? []) {
    if (card.userGroup && !userGroupNames.has(card.userGroup)) {
      pushDanglingRef('security', `rfid_card:${card.cardUid}`, 'user_group', card.userGroup);
    }
  }
  for (const pou of project.pous ?? []) {
    for (const tn of pou.boundTags ?? []) {
      if (!hasOwnTag(project, tn)) pushDangling('iec61131', `pou:${pou.name}`, tn);
    }
  }

  // 7. Hardware compatibility check (official Haiwell /docs/RTSP): RTSP camera display requires PRO-series HMI or PC/IPC SCADA
  const nonProHardware = new Set<string>([
    'CLOUD_HMI_B7H',
    'CLOUD_HMI_B7',
    'CLOUD_HMI_B10',
    'CLOUD_HMI_C7',
    'CLOUD_HMI_C10',
    'CLOUD_HMI_A8',
    'CLOUD_BOX_CBOX',
  ]);
  if (nonProHardware.has(project.targetHardware)) {
    const rtspCameras = (project.cameras ?? []).filter((c) => c.protocol === 'RTSP');
    for (const cam of rtspCameras) {
      findings.push({
        code: 'AUD-HW-COMPAT-RTSP',
        severity: 'HIGH',
        domain: 'operations',
        target: `camera:${cam.id}`,
        message: `RTSP camera "${cam.name}" (${cam.id}) is not supported on ${project.targetHardware}. Official Haiwell documentation (/docs/RTSP) restricts RTSP camera playback to PRO-series HMIs (D7/D10/D15 PRO, A7/A10/A15 PRO) or PC/IPC SCADA.`,
        remediation: 'Remove RTSP cameras for non-PRO hardware or target PC_SCADA / IPC_SCADA / a PRO-series HMI.',
      });
    }
    for (const scr of project.screens) {
      if (scr.widgets.some((w) => w.type === 'CAMERA_VIEW') && rtspCameras.length === 0) {
        findings.push({
          code: 'AUD-HW-COMPAT-RTSP',
          severity: 'HIGH',
          domain: 'hmi',
          target: `screen:${scr.id}`,
          message: `Screen "${scr.name}" places a Camera display widget on ${project.targetHardware}. Official Haiwell documentation (/docs/RTSP) restricts RTSP Camera display to PRO-series HMIs or PC/IPC SCADA.`,
          remediation: 'Remove CAMERA_VIEW widget on non-PRO HMIs or upgrade targetHardware.',
        });
      }
    }
  }

  // Official Haiwell en.lng (A8SWITCHPLATFORMTIPS2): A8 does not support COM serial devices or printers
  if (project.targetHardware === 'CLOUD_HMI_A8') {
    for (const dev of project.devices) {
      if (dev.enabled && dev.transport === 'RTU') {
        findings.push({
          code: 'AUD-HW-COMPAT-A8',
          severity: 'HIGH',
          domain: 'devices',
          target: `device:${dev.id}`,
          message: `Serial RTU device "${dev.name}" (${dev.id}) is not supported on CLOUD_HMI_A8 (Haiwell A8 does not support COM serial devices or printers).`,
          remediation: 'Switch device transport to TCP/Ethernet or select a non-A8 targetHardware.',
        });
      }
    }
    for (const per of project.peripherals ?? []) {
      if (
        per.enabled &&
        (per.kind === 'PRINTER' ||
          per.kind === 'SERIAL_PORT' ||
          per.connection === 'SERIAL_RS232' ||
          per.connection === 'SERIAL_RS485')
      ) {
        findings.push({
          code: 'AUD-HW-COMPAT-A8',
          severity: 'HIGH',
          domain: 'operations',
          target: `peripheral:${per.id}`,
          message: `Peripheral "${per.name}" (${per.kind}/${per.connection}) is not supported on CLOUD_HMI_A8 (Haiwell A8 does not support COM devices or printers).`,
          remediation: 'Remove the printer/serial peripheral or target a supported HMI/SCADA platform.',
        });
      }
    }
    if (project.rfid?.enabled && project.rfid.transport === 'SERIAL_COM') {
      findings.push({
        code: 'AUD-HW-COMPAT-A8',
        severity: 'HIGH',
        domain: 'security',
        target: `rfid:${project.rfid.portOrHost}`,
        message: `Serial COM RFID reader (${project.rfid.portOrHost}) is not supported on CLOUD_HMI_A8 (Haiwell A8 does not support COM serial devices).`,
        remediation: 'Use USB_HID / NETWORK_TCP RFID transport or select a non-A8 targetHardware.',
      });
    }
  }

  // Official Haiwell en.lng (ERROR_AUDIO_PLAY_IPC): IPC does not support audio playing
  if (project.targetHardware === 'IPC_SCADA') {
    for (const aud of project.audioClips ?? []) {
      if (aud.enabled) {
        findings.push({
          code: 'AUD-HW-COMPAT-IPC-AUDIO',
          severity: 'HIGH',
          domain: 'operations',
          target: `audio:${aud.id}`,
          message: `Audio clip "${aud.name}" (${aud.id}) is enabled on IPC_SCADA, which does not support Haiwell audio playback.`,
          remediation: 'Disable/remove audio clips on IPC_SCADA or target a supported Cloud HMI / PC_SCADA platform.',
        });
      }
    }
  }

  const critical = findings.filter((f) => f.severity === 'CRITICAL').length;
  const high = findings.filter((f) => f.severity === 'HIGH').length;
  return {
    projectId: project.id,
    revision: project.revision,
    deploymentReady: critical === 0 && high === 0,
    counts: {
      total: findings.length,
      critical,
      high,
      medium: findings.filter((f) => f.severity === 'MEDIUM').length,
      low: findings.filter((f) => f.severity === 'LOW').length,
    },
    findings,
  };
}

export function checkTagWriteSafety(
  project: HaiwellProject,
  tagName: string,
  value: unknown,
  confirmSafetyOverride: boolean
) {
  const tag = getOwnTag(project, tagName);
  if (!tag) return { ok: false as const, blockedBy: 'TAG_NOT_FOUND', message: `Tag "${tagName}" not found.` };
  if (tag.access === 'RO') {
    return {
      ok: false as const,
      blockedBy: 'READ_ONLY_GUARD',
      message: `Tag "${tag.name}" (${tag.address ?? tag.scope}) is read-only (RO).`,
    };
  }
  const typeCheck = validateTagValueForType(tag.dataType, value);
  if (!typeCheck.valid) {
    return { ok: false as const, blockedBy: typeCheck.code, message: typeCheck.error };
  }
  if (typeof typeCheck.normalizedValue === 'number') {
    if (tag.safeMin !== undefined && typeCheck.normalizedValue < tag.safeMin) {
      return {
        ok: false as const,
        blockedBy: 'SAFE_RANGE_MIN',
        message: `Rejected value ${typeCheck.normalizedValue} for "${tag.name}": below safeMin (${tag.safeMin}).`,
      };
    }
    if (tag.safeMax !== undefined && typeCheck.normalizedValue > tag.safeMax) {
      return {
        ok: false as const,
        blockedBy: 'SAFE_RANGE_MAX',
        message: `Rejected value ${typeCheck.normalizedValue} for "${tag.name}": above safeMax (${tag.safeMax}).`,
      };
    }
  }
  const isPhysicalPlcOutput =
    tag.scope === 'PLC' && /^(?:Y\d|AQ\d|%Q|Q\d|QW\d)/i.test((tag.address ?? '').trim());
  const effectiveRequiresInterlock =
    tag.requiresInterlock || (Boolean(project.security?.requireInterlockForOutputs) && isPhysicalPlcOutput);
  const interlockName = (tag as TagDefinition & { interlockTag?: string }).interlockTag || 'EStop_OK';
  const estop = getOwnTag(project, interlockName);
  if (effectiveRequiresInterlock && !estop) {
    return {
      ok: false as const,
      blockedBy: 'ESTOP_TAG_MISSING',
      message: `Write to "${tag.name}" blocked (fail-closed): required safety interlock tag "${interlockName}" is not defined in project.`,
    };
  }
  if (effectiveRequiresInterlock && estop && (estop.currentValue === false || estop.currentValue === 0)) {
    return {
      ok: false as const,
      blockedBy: 'ESTOP_INTERLOCK_ACTIVE',
      message: `Write to "${tag.name}" blocked: ${interlockName} is FALSE.`,
    };
  }
  if (effectiveRequiresInterlock && !confirmSafetyOverride) {
    return {
      ok: false as const,
      blockedBy: 'INTERLOCK_CONFIRMATION_REQUIRED',
      safetyClass: tag.safetyClass,
      message: `Tag "${tag.name}" (${tag.safetyClass}) requires confirmSafetyOverride=true before writing.`,
    };
  }
  return { ok: true as const, tag, normalizedValue: typeCheck.normalizedValue };
}

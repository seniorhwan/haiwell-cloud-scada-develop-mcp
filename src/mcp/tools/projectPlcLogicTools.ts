/**
 * Project Lifecycle, Multi-Vendor PLC Drivers, Tag Database & IEC 61131-3 Tools.
 */

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defaultArtifactStore } from "../artifactStore";
import { HAIWELL_REGISTER_MAP } from "../haiwellRegisters";
import {
  applyLinearScaling,
  detectWordOverlapConflicts,
  getWordSpanForType,
  validateAddressSpanBounds,
  validatePlcAddress,
  validateTagValueForType,
  VENDOR_MODBUS_REGISTER_MAPS,
} from "../plcAddressing";
import {
  transpileStToHaiwellJs,
  validateFbdNetwork,
  validateLadderGraph,
  validateStructuredText,
} from "../iec61131";
import { compileProjectToHwExport } from "../hwExportCompiler";
import { importHwrunProject } from "../hwrunImporter";
import {
  compileProjectPdfDossier,
  PDF_DOSSIER_SECTIONS,
  resolveSafePdfOutputPath,
} from "../pdfDossierCompiler";
import { isBlockedSsrfHost } from "../protocolAdapters";
import { validateHaiwellScript } from "../scriptAnalyzer";
import {
  buildProjectExportBundle,
  checkTagWriteSafety,
  runProjectSafetyAudit,
} from "../projectAuditAndExport";
import type { HaiwellProject } from "../types";
import {
  DEFAULT_PROJECT_ID,
  defineTool,
  FORBIDDEN_PROTO_KEYS,
  getOwnTag,
  hasOwnTag,
  PLC_PROTOCOLS,
  type HaiwellToolDefinition,
} from "./shared";
import type { PlcDriverProtocol, TagDefinition } from "../types";

export const PROJECT_PLC_LOGIC_TOOLS: HaiwellToolDefinition[] = [
  // =========================================================================
  // 1. PROJECT LIFECYCLE, SNAPSHOTS, SAFE DELETE & AUDIT
  // =========================================================================
  defineTool({
    name: 'haiwell_project_create',
    domain: 'project',
    haiwellFeature: 'Project Workspace & Target Hardware Setup',
    safetyTier: 'design',
    description:
      'Create a new Haiwell Cloud Scada 3.50.x (.hwdev) project targeting PC SCADA, Cloud HMI (C7/C10/B7/B7H/B10/A8, A7/A10/A15 PRO, D7/D10/D15 PRO), Cloud Box (CBOX), or IPC with resolution, network project port (8888), language, and security defaults.',
    inputSchema: z.object({
      id: z.string().regex(/^[a-z0-9_-]{3,48}$/, 'Use lowercase alphanumeric, dash, or underscore (3-48 chars)'),
      name: z.string().min(2).max(120),
      targetHardware: z
        .enum([
          'PC_SCADA',
          'CLOUD_HMI_C7',
          'CLOUD_HMI_C10',
          'CLOUD_HMI_B7',
          'CLOUD_HMI_B7H',
          'CLOUD_HMI_B10',
          'CLOUD_HMI_A8',
          'CLOUD_HMI_A7_PRO',
          'CLOUD_HMI_A10_PRO',
          'CLOUD_HMI_A15_PRO',
          'CLOUD_HMI_D7_PRO',
          'CLOUD_HMI_D10_PRO',
          'CLOUD_HMI_D15_PRO',
          'CLOUD_BOX_CBOX',
          'IPC_SCADA',
        ])
        .default('PC_SCADA'),
      width: z.number().int().min(320).max(3840).default(1280),
      height: z.number().int().min(240).max(2160).default(800),
      defaultLanguage: z.string().min(2).max(12).default('en-US'),
      cloudEnabled: z.boolean().default(true),
      networkProjectEnabled: z.boolean().default(true),
      networkProjectPort: z.number().int().min(1024).max(65535).default(8888),
      targetDownloadIp: z.string().max(64).optional(),
      startupScreenId: z.string().max(64).optional(),
      hwdevFileName: z.string().max(120).optional(),
      overwrite: z.boolean().default(false),
    }),
    sampleInput: {
      id: 'prj_pump_station_02',
      name: 'Municipal Booster Pump Station',
      targetHardware: 'CLOUD_HMI_B7H',
      width: 1024,
      height: 600,
      networkProjectEnabled: true,
      networkProjectPort: 8888,
    },
    handler: (input, store) => {
      if (!input.overwrite && store.listProjects().some((p) => p.id === input.id)) {
        throw new Error(
          `PROJECT_ALREADY_EXISTS: Project "${input.id}" already exists. Choose a new id or pass overwrite=true explicitly.`
        );
      }
      const now = new Date().toISOString();
      const hwdevFile = input.hwdevFileName
        ? input.hwdevFileName.endsWith('.hwdev')
          ? input.hwdevFileName
          : `${input.hwdevFileName}.hwdev`
        : `${input.id}.hwdev`;
      const project: HaiwellProject = {
        id: input.id,
        name: input.name,
        version: '1.0.0',
        revision: 0,
        targetHardware: input.targetHardware,
        resolution: { width: input.width, height: input.height },
        defaultLanguage: input.defaultLanguage,
        cloudEnabled: input.cloudEnabled,
        networkProjectEnabled: input.networkProjectEnabled,
        networkProjectPort: input.networkProjectPort,
        targetDownloadIp: input.targetDownloadIp,
        startupScreenId: input.startupScreenId,
        hwdevFileName: hwdevFile,
        createdAt: now,
        updatedAt: now,
        devices: [],
        transparentTunnel: null,
        tags: {},
        pous: [],
        screens: [],
        faceplates: [],
        scripts: [],
        eventTriggers: [],
        webhooks: [],
        alarms: [],
        alarmHistory: [],
        mqtt: {
          mode: 'BUILTIN_BROKER',
          brokerUri: 'mqtts://localhost:8883',
          clientId: `haiwell_${input.id}`,
          keepAliveSec: 60,
          cleanSession: true,
          tlsEnabled: true,
          sslBits: 128,
          proxyEnabled: false,
          bindings: [],
        },
        opcua: {
          role: 'SERVER',
          endpointUrl: `opc.tcp://localhost:4840/haiwell/${input.id}`,
          namespaceUri: `urn:haiwell:scada:${input.id}`,
          namespaceIndex: 2,
          securityPolicy: 'Basic256Sha256',
          securityMode: 'SignAndEncrypt',
          authMode: 'Username',
          publishingIntervalMs: 500,
          nodes: [],
        },
        recipes: [],
        trends: [],
        dataGroups: [],
        dataLinks: [],
        dataReportingServers: [],
        cloudMonitor: {
          enabled: input.cloudEnabled,
          platform: 'HAIWELL_CLOUD',
          machineCode: '',
          networkProjectPort: input.networkProjectPort,
          webScadaEnabled: input.cloudEnabled,
          mobileAppEnabled: input.cloudEnabled,
          remoteAlarmPushEnabled: input.cloudEnabled,
          monitoredTags: [],
        },
        schedules: [],
        reports: [],
        operationRecordPolicy: {
          enabled: true,
          recordLogins: true,
          recordVariableWrites: true,
          recordScreenChanges: true,
          recordRecipeTransfers: true,
          recordAlarmAcks: true,
          retentionDays: 180,
          maxRecords: 100000,
          storageTarget: 'LOCAL_SQLITE',
        },
        fonts: [
          {
            id: 'font_ms_sans',
            familyName: 'Microsoft Sans Serif',
            defaultSizePt: 12,
            weight: 'NORMAL',
            charset: 'LATIN_EXT',
            embedInHmiPackage: true,
          },
        ],
        rfid: {
          enabled: false,
          transport: 'USB_HID',
          portOrHost: 'USB0',
          autoLoginEnabled: false,
          autoLogoutOnRemoveSec: 30,
          cards: [],
        },
        shapeLibrary: [],
        peripherals: [],
        cameras: [],
        audioClips: [],
        translations: { [input.defaultLanguage]: {} },
        security: {
          sslBits: 128,
          abKeyEnabled: true,
          requireInterlockForOutputs: true,
          auditTrailEnabled: true,
          userGroups: [
            {
              groupName: 'Engineers',
              privilegeLevel: 15,
              canWriteTags: true,
              canAckAlarms: true,
              canTransferRecipes: true,
              canRemoteTunnel: true,
            },
          ],
        },
        auditLog: [],
      };
      store.saveProject(project);
      store.appendAudit(project, {
        actor: 'mcp-agent',
        action: 'PROJECT_CREATE',
        target: project.id,
        outcome: 'ALLOWED',
        detail: `Created Haiwell project ${project.hwdevFileName} (${project.targetHardware} ${project.resolution.width}x${project.resolution.height}, netPort=${project.networkProjectPort}).`,
      });
      return {
        projectId: project.id,
        hwdevFileName: project.hwdevFileName,
        revision: project.revision,
        name: project.name,
        targetHardware: project.targetHardware,
        resolution: project.resolution,
        networkProjectEnabled: project.networkProjectEnabled,
        networkProjectPort: project.networkProjectPort,
      };
    },
  }),

  defineTool({
    name: 'haiwell_project_inspect',
    domain: 'project',
    haiwellFeature: 'Project Tree Inspection',
    safetyTier: 'read',
    description:
      'Return a compact, token-efficient snapshot of the Haiwell Cloud SCADA project tree including revision, devices, tags, POUs, screens, faceplates, scripts, triggers, webhooks, alarms, MQTT, OPC UA, recipes, trends, Data-Link, schedules, reports, and cameras.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      includeAllProjects: z.boolean().default(false),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, includeAllProjects: true },
    handler: (input, store) => {
      const p = store.getProject(input.projectId);
      return {
        project: {
          id: p.id,
          name: p.name,
          hwdevFileName: p.hwdevFileName,
          version: p.version,
          revision: p.revision,
          targetHardware: p.targetHardware,
          resolution: p.resolution,
          cloudEnabled: p.cloudEnabled,
          networkProjectEnabled: p.networkProjectEnabled,
          networkProjectPort: p.networkProjectPort,
          targetDownloadIp: p.targetDownloadIp,
          startupScreenId: p.startupScreenId,
          updatedAt: p.updatedAt,
        },
        tree: {
          devices: p.devices.map((d) => ({ id: d.id, name: d.name, protocol: d.protocol, transport: d.transport, stationId: d.stationId })),
          transparentTunnel: p.transparentTunnel,
          tagCount: Object.keys(p.tags).length,
          tagNames: Object.keys(p.tags),
          pous: p.pous.map((pou) => ({ id: pou.id, name: pou.name, language: pou.language, pouType: pou.pouType })),
          screens: p.screens.map((s) => ({ id: s.id, name: s.name, layoutStandard: s.layoutStandard, widgetCount: s.widgets.length })),
          faceplates: p.faceplates.map((f) => ({ id: f.id, name: f.name, placeholders: f.tagPlaceholders })),
          scripts: p.scripts.map((s) => ({ id: s.id, name: s.name, trigger: s.trigger, validated: s.validated })),
          eventTriggers: p.eventTriggers.map((e) => ({ id: e.id, sourceTag: e.sourceTag, condition: e.condition, actionType: e.actionType })),
          webhooks: p.webhooks.map((w) => ({ id: w.id, name: w.name, url: w.url, enabled: w.enabled })),
          alarms: p.alarms.map((a) => ({ id: a.id, name: a.name, tagName: a.tagName, condition: a.condition, priority: a.priority })),
          mqtt: { mode: p.mqtt.mode, brokerUri: p.mqtt.brokerUri, tlsEnabled: p.mqtt.tlsEnabled, bindingCount: p.mqtt.bindings.length },
          opcua: { role: p.opcua.role, endpointUrl: p.opcua.endpointUrl, securityPolicy: p.opcua.securityPolicy, nodeCount: p.opcua.nodes.length },
          recipes: p.recipes.map((r) => ({ id: r.id, name: r.name, recordCount: r.records.length })),
          trends: p.trends.map((t) => ({ id: t.id, name: t.name, sampleIntervalMs: t.sampleIntervalMs, tagCount: t.tagNames.length })),
          dataGroups: (p.dataGroups ?? []).map((dg) => ({ id: dg.id, name: dg.name, tagCount: dg.tagNames.length, collectMode: dg.collectMode })),
          dataLinks: p.dataLinks.map((d) => ({ id: d.id, engine: d.engine, tableName: d.tableName })),
          dataReportingServers: (p.dataReportingServers ?? []).map((s) => ({ id: s.id, name: s.name, protocol: s.protocol, dataGroupCount: s.dataGroupIds.length, enabled: s.enabled })),
          cloudMonitor: {
            enabled: p.cloudMonitor?.enabled ?? false,
            platform: p.cloudMonitor?.platform ?? 'HAIWELL_CLOUD',
            machineCode: p.cloudMonitor?.machineCode ?? '',
            monitoredTagCount: p.cloudMonitor?.monitoredTags.length ?? 0,
          },
          schedules: p.schedules.map((s) => ({ id: s.id, cron: s.cron, actionType: s.actionType, enabled: s.enabled })),
          reports: p.reports.map((r) => ({ id: r.id, name: r.name, format: r.format })),
          operationRecordPolicy: p.operationRecordPolicy,
          fonts: (p.fonts ?? []).map((f) => ({ id: f.id, familyName: f.familyName, defaultSizePt: f.defaultSizePt, charset: f.charset })),
          rfid: { enabled: p.rfid?.enabled ?? false, transport: p.rfid?.transport ?? 'USB_HID', cardCount: p.rfid?.cards.length ?? 0 },
          shapeLibrary: (p.shapeLibrary ?? []).map((sh) => ({ id: sh.id, name: sh.name, category: sh.category, format: sh.format })),
          peripherals: (p.peripherals ?? []).map((per) => ({ id: per.id, name: per.name, kind: per.kind, connection: per.connection })),
          cameras: p.cameras.map((c) => ({ id: c.id, protocol: c.protocol, screenId: c.screenId })),
          audioClips: (p.audioClips ?? []).map((a) => ({ id: a.id, name: a.name, sourceType: a.sourceType, enabled: a.enabled })),
          languages: Object.keys(p.translations),
          security: { sslBits: p.security.sslBits, abKeyEnabled: p.security.abKeyEnabled, groupCount: p.security.userGroups.length },
        },
        ...(input.includeAllProjects ? { workspaceProjects: store.listProjects() } : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_project_import_hwrun',
    domain: 'project',
    haiwellFeature: 'Brownfield .hwrun / recipe.db Unencrypted SQLite Importer',
    safetyTier: 'design',
    description:
      'Import an existing unencrypted Haiwell Cloud Scada .hwrun (e.g., Temporary/temp.hwrun) or recipe.db SQLite file into the MCP workspace—extracting devices, tags (auto-resolving cross-device duplicates), user screens (with optional excludeWindowIds), JS tasks (with Strict-ES5 diagnostics), and events in a single call.',
    inputSchema: z.object({
      filePath: z.string().min(3).max(500),
      projectId: z.string().regex(/^[a-z0-9_-]{3,48}$/),
      projectName: z.string().min(2).max(120).optional(),
      excludeWindowIds: z.array(z.number().int().min(0)).default([]),
      includeCommStatusTags: z.boolean().default(true),
      overwrite: z.boolean().default(false),
    }),
    sampleInput: {
      filePath: 'C:\\Haiwell\\Temporary\\temp.hwrun',
      projectId: 'prj_imported_01',
      excludeWindowIds: [5, 6, 7],
      includeCommStatusTags: true,
      overwrite: true,
    },
    handler: (input, store) => {
      if (!input.overwrite && store.listProjects().some((p) => p.id === input.projectId)) {
        throw new Error(
          `PROJECT_EXISTS: Project "${input.projectId}" already exists. Pass overwrite: true to replace it.`
        );
      }
      const res = importHwrunProject({
        filePath: input.filePath,
        projectId: input.projectId,
        projectName: input.projectName,
        excludeWindowIds: input.excludeWindowIds,
        includeCommStatusTags: input.includeCommStatusTags,
      });
      store.saveProject(res.project);
      return {
        imported: true,
        projectId: res.project.id,
        name: res.project.name,
        targetHardware: res.project.targetHardware,
        resolution: res.project.resolution,
        summary: res.summary,
      };
    },
  }),

  defineTool({
    name: 'haiwell_project_snapshot_rollback',
    domain: 'project',
    haiwellFeature: 'Atomic Project Checkpoints & Rollback',
    safetyTier: 'design',
    description:
      'Create named project checkpoints before risky multi-step agent edits, list snapshots, or atomically roll back to a known-good snapshot.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['CREATE', 'LIST', 'ROLLBACK']),
      label: z.string().max(80).default('agent-checkpoint'),
      snapshotId: z.string().optional(),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'CREATE', label: 'pre-plc-refactor' },
    handler: (input, store) => {
      if (input.action === 'CREATE') {
        return { created: true, snapshot: store.createSnapshot(input.projectId, input.label) };
      }
      if (input.action === 'LIST') {
        return { projectId: input.projectId, snapshots: store.listSnapshots(input.projectId) };
      }
      if (!input.snapshotId) throw new Error('ROLLBACK requires snapshotId.');
      const restored = store.rollbackSnapshot(input.projectId, input.snapshotId);
      return { rolledBack: true, projectId: restored.id, revision: restored.revision, snapshotId: input.snapshotId };
    },
  }),

  defineTool({
    name: 'haiwell_entity_delete',
    domain: 'project',
    haiwellFeature: 'Referential-Integrity Protected Entity Deletion',
    safetyTier: 'design',
    description:
      'Safely remove any project entity (project, device, tag, pou, screen, widget, faceplate, script, event_trigger, webhook, alarm, mqtt_binding, opcua_node, recipe_group, trend, datalink, schedule, report, camera). Blocks deletion if dependent references exist unless cascade=true.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      entityType: z.enum([
        'project',
        'device',
        'tag',
        'pou',
        'screen',
        'widget',
        'faceplate',
        'script',
        'event_trigger',
        'webhook',
        'alarm',
        'mqtt_binding',
        'opcua_node',
        'recipe_group',
        'trend',
        'data_group',
        'datalink',
        'data_reporting_server',
        'schedule',
        'report',
        'font',
        'shape',
        'peripheral',
        'camera',
        'audio',
      ]),
      entityId: z.string().min(1),
      parentScreenId: z.string().optional(),
      cascade: z.boolean().default(false),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      entityType: 'tag',
      entityId: 'Supply_Temp_C',
      cascade: false,
    },
    handler: (input, store) => {
      if (input.entityType === 'project') {
        const deleted = store.deleteProject(input.entityId);
        return { deleted, entityType: 'project', entityId: input.entityId };
      }
      const project = store.getProject(input.projectId);

      if (input.entityType === 'tag') {
        if (!hasOwnTag(project, input.entityId)) throw new Error(`Tag "${input.entityId}" not found.`);
        const deps = store.findTagDependents(project, input.entityId);
        if (deps.length > 0 && !input.cascade) {
          return {
            deleted: false,
            blockedBy: 'REFERENTIAL_INTEGRITY',
            dependents: deps,
            message: `Cannot delete tag "${input.entityId}" because ${deps.length} object(s) reference it. Pass cascade=true to prune references.`,
          };
        }
        delete project.tags[input.entityId];
        if (input.cascade) {
          project.alarms = project.alarms.filter((a) => a.tagName !== input.entityId);
          project.opcua.nodes = project.opcua.nodes.filter((n) => n.tagName !== input.entityId);
          project.mqtt.bindings = project.mqtt.bindings
            .map((b) => ({ ...b, tags: b.tags.filter((t) => t !== input.entityId) }))
            .filter((b) => b.tags.length > 0);
          project.screens.forEach((s) => {
            s.widgets = s.widgets.filter((w) => w.tagName !== input.entityId);
            if (s.pipes) {
              s.pipes.forEach((p) => {
                if (p.flowTagName === input.entityId) {
                  delete p.flowTagName;
                }
              });
            }
          });
          project.recipes = project.recipes
            .map((r) => ({
              ...r,
              tagNames: r.tagNames.filter((t) => t !== input.entityId),
              records: r.records.map((rec) => {
                const nextValues = { ...rec.values };
                delete nextValues[input.entityId];
                return { ...rec, values: nextValues };
              }),
            }))
            .filter((r) => r.tagNames.length > 0);
          project.trends = project.trends
            .map((tr) => ({ ...tr, tagNames: tr.tagNames.filter((t) => t !== input.entityId) }))
            .filter((tr) => tr.tagNames.length > 0);
          project.dataLinks = project.dataLinks
            .map((dl) => ({
              ...dl,
              columnMappings: dl.columnMappings.filter((c) => c.tagName !== input.entityId),
            }))
            .filter((dl) => dl.columnMappings.length > 0);
          project.reports = project.reports
            .map((rp) => ({ ...rp, columns: rp.columns.filter((c) => c.tagName !== input.entityId) }))
            .filter((rp) => rp.columns.length > 0);
          project.eventTriggers = project.eventTriggers.filter(
            (ev) => ev.sourceTag !== input.entityId && !(ev.actionType === 'WRITE_TAG' && ev.targetId === input.entityId)
          );
          project.schedules = project.schedules.filter(
            (sch) => !(sch.actionType === 'WRITE_TAG' && sch.targetId === input.entityId)
          );
          project.pous = project.pous.map((pou) => ({
            ...pou,
            boundTags: pou.boundTags.filter((t) => t !== input.entityId),
          }));
          project.scripts = project.scripts.filter(
            (sc) => sc.triggerTag !== input.entityId && !sc.referencedTags.includes(input.entityId)
          );
          project.dataGroups = (project.dataGroups ?? [])
            .map((dg) => ({
              ...dg,
              tagNames: dg.tagNames.filter((t) => t !== input.entityId),
              triggerTag: dg.triggerTag === input.entityId ? undefined : dg.triggerTag,
            }))
            .filter((dg) => dg.tagNames.length > 0);
          if (project.rfid?.uidTargetTag === input.entityId) project.rfid.uidTargetTag = undefined;
          if (project.rfid?.cardPresentTag === input.entityId) project.rfid.cardPresentTag = undefined;
          project.peripherals = (project.peripherals ?? []).map((per) =>
            per.targetTagName === input.entityId ? { ...per, targetTagName: undefined } : per
          );
          if (project.cloudMonitor) {
            project.cloudMonitor.monitoredTags = project.cloudMonitor.monitoredTags.filter(
              (m) => m.tagName !== input.entityId
            );
          }
          project.audioClips = (project.audioClips ?? []).map((aud) =>
            aud.triggerTag === input.entityId ? { ...aud, triggerTag: undefined } : aud
          );
          project.faceplates = (project.faceplates ?? []).map((fp) => ({
            ...fp,
            widgets: fp.widgets.filter((w) => w.tagName !== input.entityId),
          }));
          const tagTokenRe = new RegExp(`\\{\\{\\s*${input.entityId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`, 'g');
          project.webhooks = (project.webhooks ?? []).map((wh) => ({
            ...wh,
            payloadTemplate: wh.payloadTemplate.replace(tagTokenRe, ''),
          }));
        }
        store.saveProject(project);
        return { deleted: true, entityType: 'tag', entityId: input.entityId, cascadedDependents: deps };
      }

      if (input.entityType === 'device') {
        const boundTags = Object.values(project.tags)
          .filter((t) => t.deviceId === input.entityId)
          .map((t) => t.name);
        if (boundTags.length > 0 && !input.cascade) {
          return {
            deleted: false,
            blockedBy: 'REFERENTIAL_INTEGRITY',
            dependents: boundTags,
            message: `Device "${input.entityId}" has ${boundTags.length} bound tag(s). Pass cascade=true to detach.`,
          };
        }
        const before = project.devices.length;
        project.devices = project.devices.filter((d) => d.id !== input.entityId);
        if (project.devices.length === before) throw new Error(`Device "${input.entityId}" not found.`);
        if (input.cascade) {
          for (const t of boundTags) {
            project.tags[t].deviceId = undefined;
            project.tags[t].scope = 'INTERNAL';
          }
          if (project.transparentTunnel?.targetDeviceId === input.entityId) {
            project.transparentTunnel = null;
          }
        }
        store.saveProject(project);
        return { deleted: true, entityType: 'device', entityId: input.entityId };
      }

      if (input.entityType === 'screen') {
        if (!project.screens.some((s) => s.id === input.entityId)) {
          throw new Error(`screen "${input.entityId}" not found.`);
        }
        const screenDeps: string[] = [];
        if (project.startupScreenId === input.entityId) {
          screenDeps.push('project:startupScreenId');
        }
        for (const s of project.screens) {
          if (s.id === input.entityId) continue;
          for (const w of s.widgets) {
            if (w.targetScreenId === input.entityId) screenDeps.push(`screen:${s.id}/widget:${w.id}`);
          }
        }
        for (const cam of project.cameras) {
          if (cam.screenId === input.entityId) screenDeps.push(`camera:${cam.id}`);
        }
        for (const ev of project.eventTriggers) {
          if (ev.actionType === 'OPEN_SCREEN' && ev.targetId === input.entityId) {
            screenDeps.push(`event_trigger:${ev.id}`);
          }
        }
        if (screenDeps.length > 0 && !input.cascade) {
          return {
            deleted: false,
            blockedBy: 'REFERENTIAL_INTEGRITY',
            dependents: screenDeps,
            message: `Cannot delete screen "${input.entityId}" because ${screenDeps.length} reference(s) point to it. Pass cascade=true to prune.`,
          };
        }
        project.screens = project.screens.filter((s) => s.id !== input.entityId);
        if (input.cascade) {
          if (project.startupScreenId === input.entityId) {
            project.startupScreenId = project.screens[0]?.id;
          }
          for (const s of project.screens) {
            s.widgets = s.widgets.map((w) =>
              w.targetScreenId === input.entityId ? { ...w, targetScreenId: undefined } : w
            );
          }
          project.cameras = project.cameras.map((c) =>
            c.screenId === input.entityId ? { ...c, screenId: undefined } : c
          );
          project.eventTriggers = project.eventTriggers.filter(
            (ev) => !(ev.actionType === 'OPEN_SCREEN' && ev.targetId === input.entityId)
          );
        }
        store.saveProject(project);
        return { deleted: true, entityType: 'screen', entityId: input.entityId, cascadedDependents: screenDeps, revision: project.revision };
      }

      if (input.entityType === 'widget') {
        const scr = project.screens.find((s) => s.id === input.parentScreenId);
        if (!scr) throw new Error(`Widget deletion requires valid parentScreenId.`);
        const pipeDeps = (scr.pipes ?? [])
          .filter((p) => p.fromWidgetId === input.entityId || p.toWidgetId === input.entityId)
          .map((p) => `pipe:${p.id}`);
        if (pipeDeps.length > 0 && !input.cascade) {
          return {
            deleted: false,
            blockedBy: 'REFERENTIAL_INTEGRITY',
            dependents: pipeDeps,
            message: `Cannot delete widget "${input.entityId}" because ${pipeDeps.length} pipe(s) connect to it. Pass cascade=true to prune.`,
          };
        }
        const before = scr.widgets.length;
        scr.widgets = scr.widgets.filter((w) => w.id !== input.entityId);
        if (scr.widgets.length === before) throw new Error(`Widget "${input.entityId}" not found.`);
        if (input.cascade && scr.pipes) {
          scr.pipes = scr.pipes.filter((p) => p.fromWidgetId !== input.entityId && p.toWidgetId !== input.entityId);
        }
        store.saveProject(project);
        return { deleted: true, entityType: 'widget', entityId: input.entityId, cascadedDependents: pipeDeps };
      }

      const removeById = <T extends { id: string }>(arr: T[]): T[] => {
        const next = arr.filter((x) => x.id !== input.entityId);
        if (next.length === arr.length) throw new Error(`${input.entityType} "${input.entityId}" not found.`);
        return next;
      };

      const checkEntityDeps = (deps: string[]) => {
        if (deps.length > 0 && !input.cascade) {
          return {
            deleted: false,
            blockedBy: 'REFERENTIAL_INTEGRITY',
            dependents: deps,
            message: `Cannot delete ${input.entityType} "${input.entityId}" because ${deps.length} object(s) reference it. Pass cascade=true to prune.`,
          };
        }
        return null;
      };

      switch (input.entityType) {
        case 'pou': project.pous = removeById(project.pous); break;
        case 'faceplate': project.faceplates = removeById(project.faceplates); break;
        case 'script': {
          const targetScript = project.scripts.find((s) => s.id === input.entityId);
          if (!targetScript) throw new Error(`script "${input.entityId}" not found.`);
          const deps = [
            ...project.eventTriggers
              .filter((ev) => ev.actionType === 'RUN_SCRIPT' && (ev.targetId === input.entityId || ev.targetId === targetScript.name))
              .map((ev) => `event_trigger:${ev.id}`),
            ...project.schedules
              .filter((sch) => sch.actionType === 'RUN_SCRIPT' && (sch.targetId === input.entityId || sch.targetId === targetScript.name))
              .map((sch) => `schedule:${sch.id}`),
          ];
          const blocked = checkEntityDeps(deps);
          if (blocked) return blocked;
          project.scripts = removeById(project.scripts);
          if (input.cascade) {
            project.eventTriggers = project.eventTriggers.filter(
              (ev) => !(ev.actionType === 'RUN_SCRIPT' && (ev.targetId === input.entityId || ev.targetId === targetScript.name))
            );
            project.schedules = project.schedules.filter(
              (sch) => !(sch.actionType === 'RUN_SCRIPT' && (sch.targetId === input.entityId || sch.targetId === targetScript.name))
            );
          }
          break;
        }
        case 'event_trigger': project.eventTriggers = removeById(project.eventTriggers); break;
        case 'webhook': {
          const deps = project.eventTriggers
            .filter((ev) => ev.actionType === 'SEND_WEBHOOK' && ev.targetId === input.entityId)
            .map((ev) => `event_trigger:${ev.id}`);
          const blocked = checkEntityDeps(deps);
          if (blocked) return blocked;
          project.webhooks = removeById(project.webhooks);
          if (input.cascade) {
            project.eventTriggers = project.eventTriggers.filter(
              (ev) => !(ev.actionType === 'SEND_WEBHOOK' && ev.targetId === input.entityId)
            );
          }
          break;
        }
        case 'alarm': {
          project.alarms = removeById(project.alarms);
          if (input.cascade) {
            project.alarmHistory = project.alarmHistory.filter((h) => h.alarmId !== input.entityId);
          }
          break;
        }
        case 'mqtt_binding': project.mqtt.bindings = removeById(project.mqtt.bindings); break;
        case 'opcua_node': {
          const before = project.opcua.nodes.length;
          project.opcua.nodes = project.opcua.nodes.filter((n) => n.nodeId !== input.entityId);
          if (project.opcua.nodes.length === before) throw new Error(`OPC UA node "${input.entityId}" not found.`);
          break;
        }
        case 'recipe_group': {
          const prefix = `${input.entityId}:`;
          const deps = [
            ...project.eventTriggers
              .filter((ev) => ev.actionType === 'DOWNLOAD_RECIPE' && ev.targetId.startsWith(prefix))
              .map((ev) => `event_trigger:${ev.id}`),
            ...project.schedules
              .filter((sch) => sch.actionType === 'DOWNLOAD_RECIPE' && sch.targetId.startsWith(prefix))
              .map((sch) => `schedule:${sch.id}`),
          ];
          const blocked = checkEntityDeps(deps);
          if (blocked) return blocked;
          project.recipes = removeById(project.recipes);
          if (input.cascade) {
            project.eventTriggers = project.eventTriggers.filter(
              (ev) => !(ev.actionType === 'DOWNLOAD_RECIPE' && ev.targetId.startsWith(prefix))
            );
            project.schedules = project.schedules.filter(
              (sch) => !(sch.actionType === 'DOWNLOAD_RECIPE' && sch.targetId.startsWith(prefix))
            );
          }
          break;
        }
        case 'trend': project.trends = removeById(project.trends); break;
        case 'data_group': {
          const deps = (project.dataReportingServers ?? [])
            .filter((srv) => srv.dataGroupIds.includes(input.entityId))
            .map((srv) => `data_reporting_server:${srv.id}`);
          const blocked = checkEntityDeps(deps);
          if (blocked) return blocked;
          project.dataGroups = removeById(project.dataGroups);
          if (input.cascade) {
            project.dataReportingServers = (project.dataReportingServers ?? [])
              .map((srv) => ({
                ...srv,
                dataGroupIds: srv.dataGroupIds.filter((id) => id !== input.entityId),
              }))
              .filter((srv) => srv.dataGroupIds.length > 0);
          }
          break;
        }
        case 'datalink': project.dataLinks = removeById(project.dataLinks); break;
        case 'data_reporting_server': project.dataReportingServers = removeById(project.dataReportingServers); break;
        case 'schedule': project.schedules = removeById(project.schedules); break;
        case 'report': {
          const deps = project.schedules
            .filter((sch) => sch.actionType === 'EXPORT_REPORT' && sch.targetId === input.entityId)
            .map((sch) => `schedule:${sch.id}`);
          const blocked = checkEntityDeps(deps);
          if (blocked) return blocked;
          project.reports = removeById(project.reports);
          if (input.cascade) {
            project.schedules = project.schedules.filter(
              (sch) => !(sch.actionType === 'EXPORT_REPORT' && sch.targetId === input.entityId)
            );
          }
          break;
        }
        case 'font': project.fonts = removeById(project.fonts); break;
        case 'shape': project.shapeLibrary = removeById(project.shapeLibrary); break;
        case 'peripheral': project.peripherals = removeById(project.peripherals); break;
        case 'camera': project.cameras = removeById(project.cameras); break;
        case 'audio': project.audioClips = removeById(project.audioClips); break;
      }
      store.saveProject(project);
      return { deleted: true, entityType: 'entityType' in input ? input.entityType : 'unknown', entityId: input.entityId, revision: project.revision };
    },
  }),

  defineTool({
    name: 'haiwell_project_audit_safety',
    domain: 'project',
    haiwellFeature: 'Pre-Deployment Industrial Safety & Integrity Audit',
    safetyTier: 'read',
    description:
      'Run full safety audit across multi-word PLC register overlaps, orphan devices, SIL2/SIL3 interlocks, IEC 61131-3 ST/LD/FBD POUs, HMI collisions/touch-targets/nav links, JS scripts, MQTT TLS, OPC UA encryption, and A/B Key policy.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID },
    handler: (input, store) => runProjectSafetyAudit(store.getProject(input.projectId)),
  }),

  defineTool({
    name: 'haiwell_project_export',
    domain: 'project',
    haiwellFeature: 'Full Project Bundle Export (.hwsp.json, CSV, SVG, ST, JS, OPC UA NodeSet2)',
    safetyTier: 'read',
    description:
      'Export all project artifacts in a deterministic machine-readable bundle including project JSON, tag CSV, HMI SVG blueprints, IEC 61131-3 ST POUs, Haiwell JS scripts, MQTT bindings, and OPC UA NodeSet2 XML.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      includeArtifacts: z
        .array(
          z.enum([
            'hwdev_manifest',
            'project_json',
            'haiwell_variables_csv',
            'tags_csv',
            'opcua_xml',
            'mqtt_json',
            'hmi_svg',
            'pous',
            'scripts',
            'hwexport_xml',
          ])
        )
        .optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      includeArtifacts: ['haiwell_variables_csv', 'opcua_xml', 'mqtt_json'],
    },
    handler: (input, store) => {
      const bundle = buildProjectExportBundle(store.getProject(input.projectId));
      if (!input.includeArtifacts || input.includeArtifacts.length === 0) return bundle;
      const selected: Record<string, unknown> = {};
      if (input.includeArtifacts.includes('hwdev_manifest'))
        selected['project.hwdev.manifest.json'] = bundle.artifacts['project.hwdev.manifest.json'];
      if (input.includeArtifacts.includes('project_json')) selected['project.hwsp.json'] = bundle.artifacts['project.hwsp.json'];
      if (input.includeArtifacts.includes('haiwell_variables_csv')) {
        selected['haiwell_variables_import.csv'] = bundle.artifacts['haiwell_variables_import.csv'];
        selected['haiwell_internal_variables.csv'] = bundle.artifacts['haiwell_internal_variables.csv'];
      }
      if (input.includeArtifacts.includes('tags_csv')) selected['tags.csv'] = bundle.artifacts['tags.csv'];
      if (input.includeArtifacts.includes('opcua_xml')) selected['opcua/nodeset2.xml'] = bundle.artifacts['opcua/nodeset2.xml'];
      if (input.includeArtifacts.includes('mqtt_json')) selected['mqtt/bindings.json'] = bundle.artifacts['mqtt/bindings.json'];
      if (input.includeArtifacts.includes('hmi_svg')) selected['screens/svg'] = bundle.artifacts['screens/svg'];
      if (input.includeArtifacts.includes('pous')) selected['plc/pous'] = bundle.artifacts['plc/pous'];
      if (input.includeArtifacts.includes('scripts')) selected['scripts/js'] = bundle.artifacts['scripts/js'];
      if (input.includeArtifacts.includes('hwexport_xml')) selected['project.hwExport'] = bundle.artifacts['project.hwExport'];
      return { ...bundle, artifacts: selected };
    },
  }),

  defineTool({
    name: 'haiwell_project_export_hwexport',
    domain: 'project',
    haiwellFeature: 'Native Haiwell Cloud Scada .hwExport XML Export (Zero-UIA Import)',
    safetyTier: 'read',
    description:
      'Compile validated HMI screens and their bound PLC/Internal variables directly into an official Haiwell Cloud Scada 3.50.x <HwExportModel> .hwExport XML file for native Project(P) -> Import(I) without Windows UI automation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenIds: z.array(z.string().min(1)).optional(),
      startWindowId: z.number().int().min(1).max(9999).default(5),
      language: z.enum(['en_0', 'zh_0']).default('en_0'),
      variableFullNameOverrides: z.record(z.string(), z.string()).optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      startWindowId: 5,
      language: 'en_0',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const compiled = compileProjectToHwExport(project, {
        screenIds: input.screenIds,
        startWindowId: input.startWindowId,
        language: input.language,
        variableFullNameOverrides: input.variableFullNameOverrides,
      });
      return {
        fileName: compiled.fileName,
        format: 'HAIWELL_NATIVE_HWEXPORT_XML',
        importInstructions:
          'In Haiwell Cloud Scada 3.50.x, open your .hwdev project, expand Display in the left Project Browser, right-click "Project display" -> Import, and select the .hwExport file.',
        screensExported: compiled.screensExported,
        widgetsExported: compiled.widgetsExported,
        variablesBound: compiled.variablesBound,
        warnings: compiled.warnings,
        xml: compiled.xml,
      };
    },
  }),

  defineTool({
    name: 'haiwell_project_export_pdf',
    domain: 'project',
    haiwellFeature: 'Full-Project Vector PDF Engineering Dossier & Multi-Channel Download',
    safetyTier: 'read',
    description:
      'Compile a complete, print-ready vector PDF engineering documentation binder (cover/TOC, system network topology diagram, vector HMI interface diagrams + widget cross-reference tables, full variable & PLC I/O register book, IEC 61131-3 POUs, JS scripts, ISA-18.2 alarms, MQTT/OPC UA/recipes/trends, and live pre-deploy safety audit). Returns an HTTP download URL, MCP binary resource URI (haiwell://artifact/<id>), optional sandboxed local .pdf disk save, and optional inlineBase64.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      sections: z.array(z.enum(PDF_DOSSIER_SECTIONS)).optional(),
      screenIds: z.array(z.string().min(1)).optional(),
      language: z.enum(['en', 'zh', 'bilingual']).default('en'),
      paperSize: z.enum(['A4', 'LETTER']).default('A4'),
      includeAuditSummary: z.boolean().default(true),
      includeWidgetTables: z.boolean().default(true),
      maxItemsPerTable: z.number().int().min(20).max(2000).default(500),
      outputPath: z
        .string()
        .max(260)
        .optional()
        .describe(
          'Optional .pdf path saved strictly inside HAIWELL_PDF_EXPORT_DIR (default ./exports) for local stdio/desktop agents.'
        ),
      inlineBase64: z
        .boolean()
        .default(false)
        .describe('Opt-in raw Base64 PDF string inside response (default false to save tokens; use downloadUrl or resourceUri instead).'),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      language: 'bilingual',
      paperSize: 'A4',
      includeWidgetTables: true,
    },
    handler: async (input, store, artifactStore) => {
      const project = store.getProject(input.projectId);
      const compiled = await compileProjectPdfDossier(project, {
        sections: input.sections,
        screenIds: input.screenIds,
        language: input.language,
        paperSize: input.paperSize,
        includeAuditSummary: input.includeAuditSummary,
        includeWidgetTables: input.includeWidgetTables,
        maxItemsPerTable: input.maxItemsPerTable,
      });

      let savedPath: string | undefined;
      if (input.outputPath) {
        const safeTarget = resolveSafePdfOutputPath(input.outputPath);
        fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
        fs.writeFileSync(safeTarget, compiled.buffer);
        savedPath = safeTarget;
      }

      const activeArtifacts = artifactStore ?? defaultArtifactStore;
      const receipt = activeArtifacts.putBinary({
        buffer: compiled.buffer,
        mimeType: 'application/pdf',
        fileName: compiled.fileName,
        sourceTool: 'haiwell_project_export_pdf',
        fieldName: 'pdf',
        preview: `PDF Engineering Dossier: ${compiled.fileName} (${compiled.pageCount} pages, ${(compiled.bytes / 1024).toFixed(1)} KB, ${compiled.screensRendered} screens, ${compiled.tagsDocumented} tags)`,
      });

      const queryParts: string[] = [];
      if (input.language !== 'en') queryParts.push(`language=${encodeURIComponent(input.language)}`);
      if (input.paperSize !== 'A4') queryParts.push(`paperSize=${encodeURIComponent(input.paperSize)}`);
      if (input.sections && input.sections.length > 0) {
        queryParts.push(`sections=${encodeURIComponent(input.sections.join(','))}`);
      }
      if (input.screenIds && input.screenIds.length > 0) {
        queryParts.push(`screenIds=${encodeURIComponent(input.screenIds.join(','))}`);
      }
      const projectPdfUrl = `/api/projects/${encodeURIComponent(project.id)}/documentation.pdf${
        queryParts.length > 0 ? `?${queryParts.join('&')}` : ''
      }`;

      return {
        artifactId: receipt.artifactId,
        fileName: compiled.fileName,
        format: 'APPLICATION_PDF_VECTOR_DOSSIER',
        mimeType: 'application/pdf',
        bytes: compiled.bytes,
        pageCount: compiled.pageCount,
        sha256: compiled.sha256,
        language: compiled.language,
        cjkFontEmbedded: compiled.cjkFontEmbedded,
        sectionsIncluded: compiled.sectionsIncluded,
        coverage: {
          screensRendered: compiled.screensRendered,
          tagsDocumented: compiled.tagsDocumented,
          devicesDocumented: compiled.devicesDocumented,
          alarmsDocumented: compiled.alarmsDocumented,
          pousDocumented: compiled.pousDocumented,
          scriptsDocumented: compiled.scriptsDocumented,
          deploymentReady: compiled.deploymentReady,
        },
        artifact: receipt,
        downloadUrl: receipt.downloadUrl,
        projectPdfUrl,
        resourceUri: receipt.resourceUri,
        projectResourceUri: `haiwell://project/${project.id}/documentation.pdf`,
        ...(savedPath ? { savedPath } : {}),
        ...(input.inlineBase64 ? { pdfBase64: compiled.buffer.toString('base64') } : {}),
      };
    },
  }),

  // =========================================================================
  // 2. MULTI-VENDOR PLC DRIVERS, ADDRESS MAP & CLOUD TUNNEL
  // =========================================================================
  defineTool({
    name: 'haiwell_device_add',
    domain: 'devices',
    haiwellFeature: 'Multi-Vendor PLC & Fieldbus Driver Configuration',
    safetyTier: 'design',
    description:
      'Add or update a PLC/field device communication driver (Haiwell PLC TCP/RTU, Modbus TCP/RTU, Siemens S7-1200/1500, Mitsubishi MC 3E, Omron FINS, Allen-Bradley EIP, Delta, Schneider, BACnet/IP).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,40}$/),
      name: z.string().min(2).max(100),
      protocol: z.enum(PLC_PROTOCOLS),
      transport: z.enum(['TCP', 'RTU', 'CLOUD_TUNNEL']).default('TCP'),
      host: z.string().optional(),
      port: z.number().int().min(1).max(65535).default(502),
      serialPort: z.string().optional(),
      baudRate: z.number().int().default(9600),
      dataBits: z.union([z.literal(7), z.literal(8)]).default(8),
      stopBits: z.union([z.literal(1), z.literal(2)]).default(1),
      parity: z.enum(['NONE', 'EVEN', 'ODD']).default('NONE'),
      stationId: z.number().int().min(1).max(247).default(1),
      pollIntervalMs: z.number().int().min(20).max(60000).default(250),
      timeoutMs: z.number().int().min(100).max(30000).default(1500),
      byteOrder: z.enum(['ABCD', 'CDAB', 'BADC', 'DCBA']).default('CDAB'),
      addressOffset: z.enum(['BASE_0', 'BASE_1']).optional(),
      blockLength: z.number().int().min(1).max(125).optional(),
      normalSpeedMs: z.number().int().min(20).max(60000).optional(),
      highSpeedMs: z.number().int().min(10).max(60000).optional(),
      lowSpeedMs: z.number().int().min(50).max(300000).optional(),
      initErrorCount: z.number().int().min(1).max(50).optional(),
      intervalOfCommMs: z.number().int().min(0).max(5000).optional(),
      tryIntervalMs: z.number().int().min(100).max(60000).optional(),
      batchWriteSupported: z.boolean().optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'plc_siemens_02',
      name: 'Siemens S7-1200 Cooling Tower PLC',
      protocol: 'SIEMENS_S7_1200',
      transport: 'TCP',
      host: '192.168.1.60',
      port: 102,
      stationId: 1,
    },
    handler: (input, store) => {
      if (input.transport === 'TCP' && !input.host) {
        throw new Error('TCP transport requires a host IP or hostname.');
      }
      if (input.transport === 'RTU' && !input.serialPort) {
        throw new Error('RTU transport requires serialPort (e.g., COM1, COM2, or /dev/ttyUSB0).');
      }
      const project = store.getProject(input.projectId);
      if (input.transport === 'RTU' && input.serialPort) {
        const normPort = input.serialPort.trim().toUpperCase();
        const peers = project.devices.filter(
          (d) => d.id !== input.id && d.enabled && d.transport === 'RTU' && d.serialPort?.trim().toUpperCase() === normPort
        );
        for (const peer of peers) {
          if (peer.stationId === input.stationId) {
            throw new Error(
              `RS485_DUPLICATE_SLAVE_ID: Station ID ${input.stationId} on ${normPort} is already used by device "${peer.name}" (${peer.id}).`
            );
          }
          if (
            peer.baudRate !== input.baudRate ||
            peer.dataBits !== input.dataBits ||
            peer.parity !== input.parity ||
            peer.stopBits !== input.stopBits
          ) {
            throw new Error(
              `RS485_FRAMING_MISMATCH: Serial bus ${normPort} uses ${peer.baudRate}-${peer.dataBits}-${peer.parity}-${peer.stopBits} (device "${peer.name}"), but "${input.name}" requested ${input.baudRate}-${input.dataBits}-${input.parity}-${input.stopBits}. Unify framing across all RS-485 daisy-chain slaves.`
            );
          }
        }
      }
      const cfg = {
        id: input.id,
        name: input.name,
        protocol: input.protocol,
        transport: input.transport,
        host: input.host,
        port: input.port,
        serialPort: input.serialPort,
        baudRate: input.baudRate,
        dataBits: input.dataBits,
        stopBits: input.stopBits,
        parity: input.parity,
        stationId: input.stationId,
        pollIntervalMs: input.pollIntervalMs,
        timeoutMs: input.timeoutMs,
        retryCount: 3,
        byteOrder: input.byteOrder,
        addressOffset: input.addressOffset,
        blockLength: input.blockLength,
        normalSpeedMs: input.normalSpeedMs,
        highSpeedMs: input.highSpeedMs,
        lowSpeedMs: input.lowSpeedMs,
        initErrorCount: input.initErrorCount,
        intervalOfCommMs: input.intervalOfCommMs,
        tryIntervalMs: input.tryIntervalMs,
        batchWriteSupported: input.batchWriteSupported,
        enabled: true,
      };
      const idx = project.devices.findIndex((d) => d.id === cfg.id);
      if (idx >= 0) project.devices[idx] = cfg;
      else project.devices.push(cfg);
      store.saveProject(project);
      return { upserted: true, device: cfg, totalDevices: project.devices.length };
    },
  }),

  defineTool({
    name: 'haiwell_device_validate_address',
    domain: 'devices',
    haiwellFeature: 'Multi-Vendor PLC Register & Modbus Offset Translator',
    safetyTier: 'read',
    description:
      'Validate registers for Haiwell PLC (X/Y/M/T/C/S/AI/AQ/V/TV/CV/SV), Haiwell native Modbus (0X/1X/3X/4X/W), standard Modbus (40001/HR:0), Siemens S7 (I0.0/DB1.DBD0), Mitsubishi MC (D100/X0F), Omron FINS (DM100/CIO0.00), BACnet (AI:0), or Allen-Bradley EIP symbolic tags.',
    inputSchema: z.object({
      protocol: z.enum(PLC_PROTOCOLS).default('HAIWELL_PLC_TCP'),
      addresses: z.array(z.string().min(1)).min(1).max(200),
      addressOffset: z.enum(['BASE_0', 'BASE_1']).default('BASE_0'),
      includeAreaTable: z.boolean().default(false),
    }),
    sampleInput: {
      protocol: 'HAIWELL_PLC_TCP',
      addresses: ['X0', 'Y0', 'M100', 'AI0', 'AQ2', 'V100', 'V100.3', 'SV10'],
    },
    handler: (input) => {
      const results = input.addresses.map((addr) =>
        validatePlcAddress(input.protocol, addr, { addressOffset: input.addressOffset })
      );
      return {
        protocol: input.protocol,
        addressOffset: input.addressOffset,
        allValid: results.every((r) => r.valid),
        results,
        ...(input.includeAreaTable
          ? { haiwellRegisterMap: HAIWELL_REGISTER_MAP, vendorModbusMaps: VENDOR_MODBUS_REGISTER_MAPS }
          : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_cloud_transparent_tunnel',
    domain: 'devices',
    haiwellFeature: 'Cloud Transparent Transmission (Remote PLC Program/Debug)',
    safetyTier: 'control_guarded',
    description:
      'Configure Haiwell Cloud Transparent Transmission via CBOX/Cloud HMI for remote PLC upload, download, online debug, or firmware update with mandatory A/B Key and SSL interlock checks.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      enabled: z.boolean(),
      cboxSerialNumber: z.string().min(4).max(64),
      targetDeviceId: z.string().min(2),
      abKeyRequired: z.boolean().default(true),
      allowedOperations: z.array(z.enum(['UPLOAD', 'DOWNLOAD', 'ONLINE_DEBUG', 'FIRMWARE_UPDATE'])).min(1),
      sessionTimeoutSec: z.number().int().min(60).max(7200).default(900),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      enabled: true,
      cboxSerialNumber: 'CBOX-S7-904218',
      targetDeviceId: 'plc_chiller_01',
      abKeyRequired: true,
      allowedOperations: ['UPLOAD', 'ONLINE_DEBUG'],
      sessionTimeoutSec: 600,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (!project.devices.some((d) => d.id === input.targetDeviceId)) {
        throw new Error(`Target device "${input.targetDeviceId}" does not exist in project "${project.id}".`);
      }
      if (input.enabled && !input.abKeyRequired) {
        throw new Error('SAFETY_BLOCK: Enabling remote Cloud Transparent Transmission requires abKeyRequired=true.');
      }
      project.transparentTunnel = {
        enabled: input.enabled,
        cboxSerialNumber: input.cboxSerialNumber,
        targetDeviceId: input.targetDeviceId,
        abKeyRequired: input.abKeyRequired,
        allowedOperations: input.allowedOperations,
        sessionTimeoutSec: input.sessionTimeoutSec,
        sslBits: project.security.sslBits,
      };
      store.saveProject(project);
      store.appendAudit(project, {
        actor: 'mcp-agent',
        action: 'CLOUD_TUNNEL_CONFIG',
        target: input.targetDeviceId,
        outcome: 'ALLOWED',
        detail: `Transparent tunnel ${input.enabled ? 'ENABLED' : 'DISABLED'} ops=${input.allowedOperations.join(',')}`,
      });
      return { configured: true, transparentTunnel: project.transparentTunnel };
    },
  }),

  // =========================================================================
  // 3. TAG DATABASE, MULTI-WORD OVERLAP GUARD & ATOMIC BATCH I/O
  // =========================================================================
  defineTool({
    name: 'haiwell_tag_upsert_batch',
    domain: 'tags',
    haiwellFeature: 'Variable / Tag Database Management (Multi-Vendor & Overlap Checked)',
    safetyTier: 'design',
    description:
      'Batch upsert PLC, internal, system, or cloud-shared variables. Validates deviceId existence, multi-vendor PLC addressing, dataType-to-register-kind compatibility, linear scaling, binary initial values, and 32-bit/64-bit multi-word register overlap collisions.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      autoPrefixOnDeviceConflict: z.boolean().default(false),
      allowDeviceReassign: z.boolean().default(false),
      tags: z
        .array(
          z.object({
            name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{1,63}$/),
            scope: z.enum(['PLC', 'INTERNAL', 'SYSTEM', 'CLOUD_SHARED']).default('PLC'),
            deviceId: z.string().optional(),
            address: z.string().optional(),
            dataType: z.enum(['BOOL', 'INT16', 'UINT16', 'INT32', 'UINT32', 'FLOAT32', 'FLOAT64', 'STRING', 'BCD16', 'BCD32']),
            access: z.enum(['RO', 'RW', 'WO']).default('RW'),
            unit: z.string().max(16).optional(),
            description: z.string().max(200).optional(),
            scaling: z
              .object({
                rawMin: z.number(),
                rawMax: z.number(),
                engMin: z.number(),
                engMax: z.number(),
                clamp: z.boolean().default(true),
              })
              .optional(),
            deadband: z.number().min(0).optional(),
            safeMin: z.number().optional(),
            safeMax: z.number().optional(),
            safetyClass: z.enum(['SIL0', 'SIL1', 'SIL2', 'SIL3']).default('SIL0'),
            requiresInterlock: z.boolean().default(false),
            alwaysCollect: z.boolean().optional(),
            collectFrequency: z.enum(['HIGH', 'NORMAL', 'LOW']).optional(),
            initialValue: z.union([z.number(), z.boolean(), z.string()]).optional(),
          })
        )
        .min(1)
        .max(200),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      tags: [
        {
          name: 'Flow_Rate_LPM',
          scope: 'PLC',
          deviceId: 'plc_chiller_01',
          address: 'AI4',
          dataType: 'FLOAT32',
          access: 'RO',
          unit: 'L/min',
          scaling: { rawMin: 0, rawMax: 32000, engMin: 0, engMax: 500, clamp: true },
          safeMin: 0,
          safeMax: 500,
          initialValue: 185.4,
        },
      ],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const deviceProtocols = new Map<string, PlcDriverProtocol>(project.devices.map((d) => [d.id, d.protocol]));
      const deviceNames = new Map<string, string>(project.devices.map((d) => [d.id, d.name]));
      const deviceOffsets = new Map<string, 'BASE_0' | 'BASE_1'>(
        project.devices.map((d) => [d.id, d.addressOffset ?? 'BASE_0'])
      );
      const now = new Date().toISOString();
      const errors: { tag: string; code: string; error: string }[] = [];
      const upsertedSet = new Set<string>();
      const autoPrefixedTags: { requestedName: string; assignedName: string; deviceId: string }[] = [];

      // Candidate map so multi-word overlaps are caught BEFORE committing
      const candidateTags = { ...project.tags };

      for (const t of input.tags) {
        let effectiveName = t.name;
        if (FORBIDDEN_PROTO_KEYS.has(effectiveName) || Object.prototype.hasOwnProperty.call(Object.prototype, effectiveName)) {
          errors.push({
            tag: effectiveName,
            code: 'RESERVED_IDENTIFIER',
            error: `Tag name "${effectiveName}" is a reserved JavaScript Object.prototype identifier.`,
          });
          continue;
        }
        const existingCandidate = Object.prototype.hasOwnProperty.call(candidateTags, effectiveName)
          ? candidateTags[effectiveName]
          : undefined;
        const incomingScopeOwner = t.scope === 'PLC' ? `PLC:${t.deviceId ?? ''}` : `SCOPE:${t.scope}`;
        const existingScopeOwner = existingCandidate
          ? existingCandidate.scope === 'PLC'
            ? `PLC:${existingCandidate.deviceId ?? ''}`
            : `SCOPE:${existingCandidate.scope}`
          : undefined;

        if (existingCandidate && existingScopeOwner !== incomingScopeOwner && !input.allowDeviceReassign) {
          if (input.autoPrefixOnDeviceConflict && t.scope === 'PLC' && t.deviceId) {
            const devPrefix = (deviceNames.get(t.deviceId) ?? t.deviceId).replace(/[^A-Za-z0-9_]/g, '_');
            let prefixed = `${devPrefix}_${t.name}`.slice(0, 64);
            let n = 2;
            while (Object.prototype.hasOwnProperty.call(candidateTags, prefixed)) {
              prefixed = `${devPrefix}_${t.name}_${n++}`.slice(0, 64);
            }
            autoPrefixedTags.push({ requestedName: t.name, assignedName: prefixed, deviceId: t.deviceId });
            effectiveName = prefixed;
          } else {
            errors.push({
              tag: t.name,
              code: 'DUPLICATE_TAG_NAME_CROSS_DEVICE',
              error: `Tag name "${t.name}" is already bound to ${existingScopeOwner}; cannot silently overwrite from ${incomingScopeOwner}. Use a device-prefixed name, pass autoPrefixOnDeviceConflict: true, or pass allowDeviceReassign: true.`,
            });
            continue;
          }
        }
        let modbus0: number | undefined;
        let modbus1: number | undefined;
        let normalizedAddr = t.address;
        let effectiveAccess = t.access;

        if (t.scope === 'PLC') {
          if (!t.deviceId || !deviceProtocols.has(t.deviceId)) {
            errors.push({
              tag: t.name,
              code: 'UNKNOWN_DEVICE_ID',
              error: `PLC tag "${t.name}" references unknown deviceId "${t.deviceId ?? ''}". Add device first.`,
            });
            continue;
          }
          if (!t.address) {
            errors.push({ tag: t.name, code: 'MISSING_ADDRESS', error: `PLC tag "${t.name}" requires an address.` });
            continue;
          }
          const protocol = deviceProtocols.get(t.deviceId)!;
          const addressOffset = deviceOffsets.get(t.deviceId) ?? 'BASE_0';
          const parsed = validatePlcAddress(protocol, t.address, { addressOffset });
          if (!parsed.valid) {
            errors.push({ tag: t.name, code: 'INVALID_PLC_ADDRESS', error: `${parsed.error} ${parsed.hint}` });
            continue;
          }
          if (parsed.readOnly && t.access !== 'RO') {
            errors.push({
              tag: t.name,
              code: 'READ_ONLY_REGISTER',
              error: `Hardware register ${parsed.normalized} is read-only; access must be RO.`,
            });
            continue;
          }
          if (parsed.kind === 'BIT' && t.dataType !== 'BOOL') {
            errors.push({
              tag: t.name,
              code: 'REGISTER_TYPE_MISMATCH',
              error: `Bit register ${parsed.normalized} can only be bound to BOOL, not ${t.dataType}.`,
            });
            continue;
          }
          if (parsed.kind === 'WORD' && t.dataType === 'BOOL') {
            errors.push({
              tag: t.name,
              code: 'REGISTER_TYPE_MISMATCH',
              error: `WORD register ${parsed.normalized} cannot bind BOOL without bit suffix (e.g., ${parsed.normalized}.0).`,
            });
            continue;
          }
          const spanCheck = validateAddressSpanBounds(parsed, t.dataType);
          if (!spanCheck.valid) {
            errors.push({
              tag: t.name,
              code: 'ADDRESS_SPAN_OVERFLOW',
              error: spanCheck.error,
            });
            continue;
          }
          modbus0 = parsed.modbusOffset0Based;
          modbus1 = parsed.modbusAddress1Based;
          normalizedAddr = parsed.normalized;
          if (parsed.readOnly) effectiveAccess = 'RO';
        }

        if (t.scaling && t.scaling.rawMin === t.scaling.rawMax) {
          errors.push({ tag: t.name, code: 'INVALID_SCALING', error: 'scaling.rawMin and scaling.rawMax cannot be equal (division by zero).' });
          continue;
        }
        if (t.safeMin !== undefined && t.safeMax !== undefined && t.safeMin > t.safeMax) {
          errors.push({ tag: t.name, code: 'INVALID_RANGE', error: `safeMin (${t.safeMin}) cannot exceed safeMax (${t.safeMax}).` });
          continue;
        }

        const defaultVal = t.dataType === 'BOOL' ? false : t.dataType === 'STRING' ? '' : 0;
        const existingTag = getOwnTag(project, effectiveName);
        const proposedInit = t.initialValue ?? existingTag?.currentValue ?? defaultVal;
        const valCheck = validateTagValueForType(t.dataType, proposedInit);
        if (!valCheck.valid) {
          errors.push({ tag: effectiveName, code: valCheck.code, error: valCheck.error });
          continue;
        }
        if (t.initialValue !== undefined && typeof valCheck.normalizedValue === 'number') {
          if (t.safeMin !== undefined && valCheck.normalizedValue < t.safeMin) {
            errors.push({
              tag: effectiveName,
              code: 'INITIAL_VALUE_OUT_OF_SAFE_RANGE',
              error: `initialValue (${valCheck.normalizedValue}) is below safeMin (${t.safeMin}).`,
            });
            continue;
          }
          if (t.safeMax !== undefined && valCheck.normalizedValue > t.safeMax) {
            errors.push({
              tag: effectiveName,
              code: 'INITIAL_VALUE_OUT_OF_SAFE_RANGE',
              error: `initialValue (${valCheck.normalizedValue}) exceeds safeMax (${t.safeMax}).`,
            });
            continue;
          }
        }

        const candidate = {
          name: effectiveName,
          scope: t.scope,
          deviceId: t.deviceId,
          address: normalizedAddr,
          modbusOffset0Based: modbus0,
          modbusAddress1Based: modbus1,
          wordSpan: getWordSpanForType(t.dataType),
          dataType: t.dataType,
          access: effectiveAccess,
          unit: t.unit,
          description: t.description,
          scaling: t.scaling,
          deadband: t.deadband,
          safeMin: t.safeMin,
          safeMax: t.safeMax,
          safetyClass: t.safetyClass,
          requiresInterlock: t.requiresInterlock || t.safetyClass === 'SIL2' || t.safetyClass === 'SIL3',
          alwaysCollect: t.alwaysCollect ?? existingTag?.alwaysCollect,
          collectFrequency: t.collectFrequency ?? existingTag?.collectFrequency,
          currentValue: valCheck.normalizedValue,
          quality: 'GOOD' as const,
          updatedAt: now,
        };

        const testMap = { ...candidateTags, [effectiveName]: candidate };
        const overlaps = detectWordOverlapConflicts(testMap, deviceProtocols, deviceOffsets).filter(
          (c) => c.tagA === effectiveName || c.tagB === effectiveName
        );
        if (overlaps.length > 0) {
          errors.push({
            tag: effectiveName,
            code: 'REGISTER_OVERLAP_COLLISION',
            error: overlaps[0].reason,
          });
          continue;
        }

        candidateTags[effectiveName] = candidate;
        upsertedSet.add(effectiveName);
      }

      const upserted = Array.from(upsertedSet);
      if (upserted.length > 0) {
        project.tags = candidateTags;
        store.saveProject(project);
      }

      return {
        upsertedCount: upserted.length,
        upserted,
        ...(autoPrefixedTags.length > 0 ? { autoPrefixedTags } : {}),
        rejectedCount: errors.length,
        errors,
        totalTags: Object.keys(project.tags).length,
      };
    },
  }),

  defineTool({
    name: 'haiwell_tag_query',
    domain: 'tags',
    haiwellFeature: 'Tag Database Query & Telemetry Snapshot',
    safetyTier: 'read',
    description:
      'Query SCADA tags with lightweight machine-readable projections filtered by deviceId, scope, prefix, safetyClass, or dataType.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      prefix: z.string().optional(),
      deviceId: z.string().optional(),
      scope: z.enum(['PLC', 'INTERNAL', 'SYSTEM', 'CLOUD_SHARED']).optional(),
      safetyClass: z.enum(['SIL0', 'SIL1', 'SIL2', 'SIL3']).optional(),
      dataType: z.enum(['BOOL', 'INT16', 'UINT16', 'INT32', 'UINT32', 'FLOAT32', 'FLOAT64', 'STRING', 'BCD16', 'BCD32']).optional(),
      compact: z.boolean().default(true),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, compact: true, limit: 50 },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const filtered = Object.values(project.tags).filter((t) => {
        if (input.prefix && !t.name.toLowerCase().startsWith(input.prefix.toLowerCase())) return false;
        if (input.deviceId && t.deviceId !== input.deviceId) return false;
        if (input.scope && t.scope !== input.scope) return false;
        if (input.safetyClass && t.safetyClass !== input.safetyClass) return false;
        if (input.dataType && t.dataType !== input.dataType) return false;
        return true;
      });
      const offset = input.offset ?? 0;
      const sliced = input.limit !== undefined ? filtered.slice(offset, offset + input.limit) : filtered.slice(offset);
      const hasMore = offset + sliced.length < filtered.length;
      return {
        count: sliced.length,
        totalCount: filtered.length,
        ...(input.limit !== undefined || offset > 0
          ? {
              pagination: {
                offset,
                limit: input.limit ?? filtered.length,
                hasMore,
                nextOffset: hasMore ? offset + sliced.length : null,
              },
            }
          : {}),
        tags: input.compact
          ? sliced.map((t) => ({
              name: t.name,
              address: t.address ?? t.scope,
              type: t.dataType,
              access: t.access,
              value: t.currentValue,
              unit: t.unit,
              safety: t.safetyClass,
              interlock: t.requiresInterlock,
            }))
          : sliced,
      };
    },
  }),

  defineTool({
    name: 'haiwell_tag_read_write',
    domain: 'tags',
    haiwellFeature: 'Low-Latency Telemetry Read & Safety-Interlocked Write Primitive',
    safetyTier: 'control_guarded',
    description:
      'Execute granular telemetry reads (with optional raw ADC linear scaling preview) or strictly type/range/interlock-guarded control writes. Rejects RO writes, NaN/overflow, out-of-range values, and unconfirmed SIL interlocks.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      operation: z.enum(['READ', 'WRITE']),
      tagName: z.string().min(1),
      value: z.union([z.number(), z.boolean(), z.string()]).optional(),
      rawAdcInput: z.number().optional(),
      dryRun: z.boolean().default(false),
      confirmSafetyOverride: z.boolean().default(false),
      reason: z.string().max(200).optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      operation: 'WRITE',
      tagName: 'Chiller_Setpoint_C',
      value: 8.5,
      dryRun: true,
      reason: 'Agent setpoint verification',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const tag = getOwnTag(project, input.tagName);
      if (!tag) throw new Error(`Tag "${input.tagName}" not found in project "${project.id}".`);

      if (input.operation === 'READ') {
        const scaledPreview =
          input.rawAdcInput !== undefined && tag.scaling
            ? applyLinearScaling(input.rawAdcInput, tag.scaling)
            : undefined;
        return {
          tagName: tag.name,
          value: tag.currentValue,
          ...(scaledPreview !== undefined ? { scaledFromRawAdc: scaledPreview } : {}),
          unit: tag.unit,
          dataType: tag.dataType,
          quality: tag.quality,
          address: tag.address,
          modbusOffset0Based: tag.modbusOffset0Based,
          updatedAt: tag.updatedAt,
        };
      }

      if (input.value === undefined) throw new Error('WRITE operation requires an explicit "value".');

      const guard = checkTagWriteSafety(project, input.tagName, input.value, input.confirmSafetyOverride);
      if (!guard.ok) {
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'TAG_WRITE',
          target: tag.name,
          outcome: 'BLOCKED',
          detail: `${guard.blockedBy}: ${guard.message}`,
        });
        return { written: false, ...guard };
      }

      const previousValue = tag.currentValue;
      if (input.dryRun) {
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'TAG_WRITE_DRY_RUN',
          target: tag.name,
          outcome: 'SIMULATED',
          detail: `Dry-run ${previousValue} -> ${guard.normalizedValue} (${input.reason ?? 'no reason'})`,
        });
        return {
          written: false,
          dryRun: true,
          wouldPassGuards: true,
          tagName: tag.name,
          previousValue,
          proposedValue: guard.normalizedValue,
        };
      }

      tag.previousValue = previousValue;
      tag.currentValue = guard.normalizedValue;
      tag.updatedAt = new Date().toISOString();
      store.saveProject(project);
      store.appendAudit(project, {
        actor: 'mcp-agent',
        action: 'TAG_WRITE',
        target: tag.name,
        outcome: 'ALLOWED',
        detail: `${previousValue} -> ${guard.normalizedValue} (${input.reason ?? 'agent control'})`,
      });
      return {
        written: true,
        tagName: tag.name,
        previousValue,
        currentValue: tag.currentValue,
        updatedAt: tag.updatedAt,
      };
    },
  }),

  defineTool({
    name: 'haiwell_tag_batch_io',
    domain: 'tags',
    haiwellFeature: 'Atomic All-or-Nothing Multi-Tag Telemetry Read & Control Write',
    safetyTier: 'control_guarded',
    description:
      'High-throughput batch telemetry READ across multiple tags or atomic all-or-nothing guarded WRITE (if ANY tag fails RO/type/range/E-Stop/interlock checks, ZERO tags are mutated).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      operation: z.enum(['READ', 'WRITE']),
      tagNames: z.array(z.string()).optional(),
      writes: z
        .array(
          z.object({
            tagName: z.string().min(1),
            value: z.union([z.number(), z.boolean(), z.string()]),
          })
        )
        .optional(),
      dryRun: z.boolean().default(true),
      confirmSafetyOverride: z.boolean().default(false),
      reason: z.string().max(200).optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      operation: 'READ',
      tagNames: ['EStop_OK', 'Supply_Temp_C', 'Chiller_Setpoint_C', 'Pump1_Run_Cmd'],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.operation === 'READ') {
        const names = input.tagNames ?? Object.keys(project.tags);
        const values: Record<string, unknown> = {};
        const missing: string[] = [];
        for (const n of names) {
          const t = getOwnTag(project, n);
          if (!t) missing.push(n);
          else values[n] = { value: t.currentValue, unit: t.unit, quality: t.quality, type: t.dataType };
        }
        return { count: Object.keys(values).length, values, missing };
      }

      if (!input.writes || input.writes.length === 0) {
        throw new Error('Batch WRITE requires non-empty writes array.');
      }

      // Phase 1: pre-flight ALL writes atomically
      const rejections: { tagName: string; blockedBy: string; message: string }[] = [];
      const validated: { tagName: string; normalizedValue: number | boolean | string; previousValue: number | boolean | string }[] = [];

      for (const w of input.writes) {
        const check = checkTagWriteSafety(project, w.tagName, w.value, input.confirmSafetyOverride);
        if (!check.ok) {
          rejections.push({ tagName: w.tagName, blockedBy: check.blockedBy, message: check.message });
        } else {
          validated.push({
            tagName: w.tagName,
            normalizedValue: check.normalizedValue,
            previousValue: check.tag.currentValue,
          });
        }
      }

      if (rejections.length > 0) {
        return {
          atomicCommitted: false,
          writtenCount: 0,
          rejections,
          message: 'Atomic batch write aborted: zero tags were modified.',
        };
      }

      if (input.dryRun) {
        return { atomicCommitted: false, dryRun: true, wouldPassGuards: true, plannedCount: validated.length, planned: validated };
      }

      // Phase 2: commit all
      const now = new Date().toISOString();
      for (const item of validated) {
        const t = project.tags[item.tagName];
        t.previousValue = t.currentValue;
        t.currentValue = item.normalizedValue;
        t.updatedAt = now;
      }
      store.saveProject(project);
      store.appendAudit(project, {
        actor: 'mcp-agent',
        action: 'TAG_BATCH_WRITE',
        target: validated.map((v) => v.tagName).join(','),
        outcome: 'ALLOWED',
        detail: `Atomically wrote ${validated.length} tags (${input.reason ?? 'batch control'}).`,
      });
      return { atomicCommitted: true, writtenCount: validated.length, committed: validated };
    },
  }),

  // =========================================================================
  // 4. IEC 61131-3 PLC LOGIC VALIDATION, POU MANAGEMENT & TRANSPILATION
  // =========================================================================
  defineTool({
    name: 'haiwell_iec61131_validate',
    domain: 'iec61131',
    haiwellFeature: 'Hardened IEC 61131-3 Validator (ST / LD / FBD)',
    safetyTier: 'read',
    description:
      'Strictly validate IEC 61131-3 Structured Text (ST), Ladder Diagram (LD JSON graph), or Function Block Diagram (FBD JSON network) against runtime safety rules: multi-line/single-line blocks, ARRAYs, condition var resolution, unguarded division, unbounded WHILE/REPEAT watchdog hazards, REAL exact equality, CASE/ELSE completeness, VAR_INPUT/%I writes, implicit narrowing, LD double-coil hazards, and FBD cycle detection.',
    inputSchema: z.object({
      language: z.enum(['ST', 'LD', 'FBD']).default('ST'),
      pouName: z.string().default('Main'),
      source: z.string().min(1),
    }),
    sampleInput: {
      language: 'ST',
      pouName: 'PumpSafetyInterlock',
      source:
        'PROGRAM PumpSafetyInterlock\nVAR_INPUT\n  EStop_OK AT %IX0.0 : BOOL;\n  FlowRate : REAL;\nEND_VAR\nVAR_OUTPUT\n  PumpCmd AT %QX0.0 : BOOL;\nEND_VAR\nIF NOT EStop_OK THEN\n  PumpCmd := FALSE;\nELSIF FlowRate > 15.0 THEN\n  PumpCmd := TRUE;\nEND_IF;\nEND_PROGRAM',
    },
    handler: (input) => {
      if (input.language === 'ST') return validateStructuredText(input.source);
      if (input.language === 'LD') return validateLadderGraph(input.pouName, input.source);
      return validateFbdNetwork(input.pouName, input.source);
    },
  }),

  defineTool({
    name: 'haiwell_iec61131_pou_save',
    domain: 'iec61131',
    haiwellFeature: 'IEC 61131-3 POU Registration & Tag Binding',
    safetyTier: 'design',
    description:
      'Validate and persist an IEC 61131-3 POU (ST, LD, or FBD) into the Haiwell project. Automatically rejects saving if any ERROR-level IEC 61131-3 violation exists.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(64),
      language: z.enum(['ST', 'LD', 'FBD']).default('ST'),
      source: z.string().min(1),
      boundTags: z.array(z.string()).default([]),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'pou_lead_lag',
      name: 'LeadLagPump',
      language: 'ST',
      source:
        'PROGRAM LeadLagPump\nVAR_INPUT\n  Auto_Mode_Sel : BOOL;\nEND_VAR\nVAR_OUTPUT\n  Pump1_Run_Cmd : BOOL;\nEND_VAR\nIF Auto_Mode_Sel THEN\n  Pump1_Run_Cmd := TRUE;\nEND_IF;\nEND_PROGRAM',
      boundTags: ['Auto_Mode_Sel', 'Pump1_Run_Cmd'],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const validation =
        input.language === 'ST'
          ? validateStructuredText(input.source)
          : input.language === 'LD'
            ? validateLadderGraph(input.name, input.source)
            : validateFbdNetwork(input.name, input.source);

      if (!validation.valid) {
        return { saved: false, reason: 'IEC_61131_3_VALIDATION_FAILED', validation };
      }

      const missingTags = input.boundTags.filter((t) => !hasOwnTag(project, t));
      const pou = {
        id: input.id,
        name: validation.pouName ?? input.name,
        language: input.language,
        pouType: validation.pouType ?? 'PROGRAM',
        source: input.source,
        boundTags: input.boundTags,
        validatedAt: new Date().toISOString(),
        diagnostics: validation.diagnostics,
      };
      const idx = project.pous.findIndex((p) => p.id === pou.id);
      if (idx >= 0) project.pous[idx] = pou;
      else project.pous.push(pou);
      store.saveProject(project);
      return { saved: true, pou, missingBoundTags: missingTags, validationSummary: validation.summary };
    },
  }),

  defineTool({
    name: 'haiwell_iec61131_transpile_js',
    domain: 'iec61131',
    haiwellFeature: 'IEC 61131-3 ST to Haiwell SCADA JavaScript Transpiler',
    safetyTier: 'design',
    description:
      'Transpile validated IEC 61131-3 Structured Text (including IF/CASE/FOR/LIMIT/SEL) into watchdog-safe Haiwell Cloud SCADA JavaScript and optionally register as a cyclic SCADA script.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      source: z.string().min(1),
      tagBindings: z.record(z.string(), z.string()).default({}),
      apiStyle: z.enum(['TAG_API', 'HAIWELL_NATIVE_350']).default('HAIWELL_NATIVE_350'),
      registerScriptId: z.string().optional(),
      cyclicIntervalMs: z.number().int().min(100).max(60000).default(1000),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      source:
        'PROGRAM DeltaCalc\nVAR_INPUT\n  Supply_Temp_C : REAL;\n  Return_Temp_C : REAL;\nEND_VAR\nVAR_OUTPUT\n  Plant_DeltaT_C : REAL;\nEND_VAR\nPlant_DeltaT_C := Return_Temp_C - Supply_Temp_C;\nEND_PROGRAM',
    },
    handler: (input, store) => {
      const result = transpileStToHaiwellJs(input.source, input.tagBindings, { apiStyle: input.apiStyle });
      if (!result.success || !result.jsCode) {
        return { transpiled: false, validation: result.validation };
      }
      if (input.registerScriptId) {
        const project = store.getProject(input.projectId);
        const scriptCheck = validateHaiwellScript(result.jsCode, project.tags, {
          trigger: 'CYCLIC',
          intervalMs: input.cyclicIntervalMs,
          targetHardware: project.targetHardware,
        });
        if (!scriptCheck.valid) {
          return {
            transpiled: true,
            registered: false,
            jsCode: result.jsCode,
            scriptValidation: scriptCheck,
            message: 'Transpiled JS failed SCADA script validation (e.g., undeclared tag or RO write); script was NOT registered.',
          };
        }
        const entry = {
          id: input.registerScriptId,
          name: result.validation.pouName ?? input.registerScriptId,
          trigger: 'CYCLIC' as const,
          intervalMs: input.cyclicIntervalMs,
          code: result.jsCode,
          referencedTags: scriptCheck.referencedTags,
          validated: true,
          updatedAt: new Date().toISOString(),
        };
        const idx = project.scripts.findIndex((s) => s.id === entry.id);
        if (idx >= 0) project.scripts[idx] = entry;
        else project.scripts.push(entry);
        store.saveProject(project);
        return { transpiled: true, registered: true, registeredScript: entry, scriptValidation: scriptCheck };
      }
      return { transpiled: true, jsCode: result.jsCode, validationSummary: result.validation.summary };
    },
  }),
];

/**
 * Scripts, Alarms, MQTT, OPC UA, Recipes, Trends, Data-Link, Operations, Security & Scan-Cycle Simulation Tools.
 */

import { z } from "zod";
import {
  buildMqttPayload,
  generateOpcUaNodeSet2Xml,
  isBlockedSsrfHost,
  mapTagTypeToOpcUa,
  probeTcpEndpoint,
  validateMqttTopic,
} from "../protocolAdapters";
import { validateTagValueForType } from "../plcAddressing";
import { validateHaiwellScript } from "../scriptAnalyzer";
import { evaluateProjectAlarms, runSimulationSteps } from "../simulationEngine";
import { checkTagWriteSafety } from "../projectAuditAndExport";
import type { HaiwellProject } from "../types";
import {
  DEFAULT_PROJECT_ID,
  defineTool,
  escapeCsvCell,
  FORBIDDEN_PROTO_KEYS,
  getOwnTag,
  hasOwnTag,
  SQL_RESERVED,
  validateCronExpression,
  validateSafeSvgMarkup,
  type HaiwellToolDefinition,
} from "./shared";

export const IIOT_OPS_TOOLS: HaiwellToolDefinition[] = [
  // =========================================================================
  // 6. HAIWELL JAVASCRIPT ENGINE & DECLARATIVE EVENT TRIGGERS
  // =========================================================================
  defineTool({
    name: 'haiwell_script_validate',
    domain: 'scripts',
    haiwellFeature: 'Lexer-Hardened Haiwell JavaScript Static Analyzer',
    safetyTier: 'read',
    description:
      'Validate Haiwell Cloud SCADA JavaScript scripts with Strict ES5 (Node v0.10.41 ARM HMI) enforcement, native $Device.Var / Variable.GetByFullName / Tag.Read cross-referencing, Haiwell 3.50.x SQLite/Ajax/busy-wait runtime trap lints, sandbox escape blocking, RO tag protection, and SIL interlock warnings.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      code: z.string().min(1),
      trigger: z.enum(['STARTUP', 'SHUTDOWN', 'CYCLIC', 'TAG_CHANGE', 'SCREEN_EVENT', 'ALARM_EVENT']).optional(),
      intervalMs: z.number().int().optional(),
      triggerTag: z.string().optional(),
      strictEs5: z.boolean().optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      code: 'var t = Tag.Read("Supply_Temp_C");\nif (t > 12) { Common.logger.info("%s", "High supply temp: " + t); }',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      return validateHaiwellScript(input.code, project.tags, {
        trigger: input.trigger,
        intervalMs: input.intervalMs,
        triggerTag: input.triggerTag,
        strictEs5: input.strictEs5,
        targetHardware: project.targetHardware,
      });
    },
  }),

  defineTool({
    name: 'haiwell_script_upsert',
    domain: 'scripts',
    haiwellFeature: 'Haiwell JavaScript Script Registration',
    safetyTier: 'design',
    description:
      'Validate and save a Haiwell Cloud SCADA JavaScript task (STARTUP, SHUTDOWN, CYCLIC, TAG_CHANGE, SCREEN_EVENT, ALARM_EVENT). Enforces Strict ES5 on embedded ARM HMIs (B7H/B7/C7/C10) and blocks saving on static validation or trigger configuration errors.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(80),
      trigger: z.enum(['STARTUP', 'SHUTDOWN', 'CYCLIC', 'TAG_CHANGE', 'SCREEN_EVENT', 'ALARM_EVENT']),
      intervalMs: z.number().int().min(50).max(3600000).optional(),
      triggerTag: z.string().optional(),
      strictEs5: z.boolean().optional(),
      code: z.string().min(1),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'scr_js_setpoint_guard',
      name: 'SetpointClampGuard',
      trigger: 'TAG_CHANGE',
      triggerTag: 'Chiller_Setpoint_C',
      code: 'var sp = Tag.Read("Chiller_Setpoint_C");\nif (sp < 4.0) { Tag.Write("Chiller_Setpoint_C", 4.0); }',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const validation = validateHaiwellScript(input.code, project.tags, {
        trigger: input.trigger,
        intervalMs: input.intervalMs,
        triggerTag: input.triggerTag,
        strictEs5: input.strictEs5,
        targetHardware: project.targetHardware,
      });
      if (!validation.valid) return { saved: false, validation };
      const script = {
        id: input.id,
        name: input.name,
        trigger: input.trigger,
        intervalMs: input.intervalMs,
        triggerTag: input.triggerTag,
        code: input.code,
        referencedTags: validation.referencedTags,
        validated: true,
        updatedAt: new Date().toISOString(),
      };
      const idx = project.scripts.findIndex((s) => s.id === script.id);
      if (idx >= 0) project.scripts[idx] = script;
      else project.scripts.push(script);
      store.saveProject(project);
      return { saved: true, script, validation };
    },
  }),

  defineTool({
    name: 'haiwell_event_trigger_configure',
    domain: 'scripts',
    haiwellFeature: 'Declarative Tag-to-Action Event Triggers',
    safetyTier: 'design',
    description:
      'Configure non-script Haiwell Cloud SCADA Event Triggers (RISING_EDGE, FALLING_EDGE, ON_CHANGE, GT, LT, EQ) bound to OPEN_SCREEN, WRITE_TAG, RUN_SCRIPT, DOWNLOAD_RECIPE, or SEND_WEBHOOK with referential integrity validation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(80),
      sourceTag: z.string().min(1),
      condition: z.enum(['RISING_EDGE', 'FALLING_EDGE', 'ON_CHANGE', 'GT', 'LT', 'EQ']),
      threshold: z.number().optional(),
      actionType: z.enum(['OPEN_SCREEN', 'WRITE_TAG', 'RUN_SCRIPT', 'DOWNLOAD_RECIPE', 'SEND_WEBHOOK']),
      targetId: z.string().min(1),
      actionValue: z.union([z.number(), z.boolean(), z.string()]).optional(),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'trg_high_temp_valve',
      name: 'Open Bypass Valve On High Supply Temp',
      sourceTag: 'Supply_Temp_C',
      condition: 'GT',
      threshold: 12.0,
      actionType: 'WRITE_TAG',
      targetId: 'Chiller_Setpoint_C',
      actionValue: 6.5,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (!hasOwnTag(project, input.sourceTag)) throw new Error(`sourceTag "${input.sourceTag}" does not exist.`);
      if ((input.condition === 'GT' || input.condition === 'LT' || input.condition === 'EQ') && input.threshold === undefined) {
        throw new Error(`Condition "${input.condition}" requires an explicit numeric threshold.`);
      }
      if (input.actionType === 'WRITE_TAG') {
        const t = getOwnTag(project, input.targetId);
        if (!t) throw new Error(`Target tag "${input.targetId}" does not exist.`);
        if (t.access === 'RO') throw new Error(`Target tag "${input.targetId}" is read-only.`);
        if (input.actionValue === undefined) throw new Error('WRITE_TAG event trigger requires actionValue.');
        const valCheck = validateTagValueForType(t.dataType, input.actionValue);
        if (!valCheck.valid) throw new Error(`Invalid actionValue for "${t.name}": ${valCheck.error}`);
      } else if (input.actionType === 'OPEN_SCREEN' && !project.screens.some((s) => s.id === input.targetId)) {
        throw new Error(`Target screen "${input.targetId}" does not exist.`);
      } else if (input.actionType === 'RUN_SCRIPT' && !project.scripts.some((s) => s.id === input.targetId)) {
        throw new Error(`Target script "${input.targetId}" does not exist.`);
      } else if (input.actionType === 'DOWNLOAD_RECIPE') {
        const [grpId, recId] = input.targetId.split(':');
        const grp = project.recipes.find((r) => r.id === grpId);
        if (!grp || !grp.records.some((r) => r.recordId === recId)) {
          throw new Error(`Target recipe "${input.targetId}" not found (use format groupId:recordId).`);
        }
      } else if (input.actionType === 'SEND_WEBHOOK' && !project.webhooks.some((w) => w.id === input.targetId)) {
        throw new Error(`Target webhook "${input.targetId}" does not exist.`);
      }
      const idx = project.eventTriggers.findIndex((e) => e.id === input.id);
      if (idx >= 0) project.eventTriggers[idx] = input;
      else project.eventTriggers.push(input);
      store.saveProject(project);
      return { configured: true, eventTrigger: input };
    },
  }),

  // =========================================================================
  // 7. ISA-18.2 ALARMS & MULTI-CHANNEL CLOUD NOTIFICATIONS
  // =========================================================================
  defineTool({
    name: 'haiwell_alarm_configure',
    domain: 'alarms',
    haiwellFeature: 'ISA-18.2 Alarm Rules & Cloud Multi-Channel Notifications',
    safetyTier: 'design',
    description:
      'Create or update digital/analog alarms (HIHI, HI, LO, LOLO, ROC, DEV) with deadband hysteresis, debounce delays, priority (1-4), and multi-channel Cloud routing (Screen Pop-up, Voice TTS, Mobile App Push, WeChat, SMS, Email).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      tagName: z.string().min(1),
      condition: z.enum(['DIGITAL_HIGH', 'DIGITAL_LOW', 'HIHI', 'HI', 'LO', 'LOLO', 'ROC', 'DEV']),
      threshold: z.number(),
      referenceValue: z.number().optional(),
      deadband: z.number().min(0).default(0.2),
      delayOnMs: z.number().int().min(0).default(2000),
      delayOffMs: z.number().int().min(0).default(1000),
      priority: z.number().int().min(1).max(4).default(2),
      group: z.string().default('PROCESS'),
      messageTemplate: z.string().min(3).max(240),
      channels: z.array(z.enum(['SCREEN_POPUP', 'VOICE_TTS', 'MOBILE_PUSH', 'WECHAT', 'SMS', 'EMAIL'])).min(1),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'alm_return_hi',
      name: 'Return Header High Temp',
      tagName: 'Return_Temp_C',
      condition: 'HI',
      threshold: 16.0,
      deadband: 0.5,
      priority: 2,
      group: 'THERMAL',
      messageTemplate: 'Return water temperature exceeded 16.0 °C.',
      channels: ['SCREEN_POPUP', 'MOBILE_PUSH', 'WECHAT'],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (!hasOwnTag(project, input.tagName)) {
        throw new Error(`Alarm tag "${input.tagName}" does not exist in project "${project.id}".`);
      }
      const alarm = { ...input, priority: input.priority as 1 | 2 | 3 | 4, enabled: true };
      const idx = project.alarms.findIndex((a) => a.id === alarm.id);
      if (idx >= 0) project.alarms[idx] = alarm;
      else project.alarms.push(alarm);
      store.saveProject(project);
      return { configured: true, alarm, totalAlarms: project.alarms.length };
    },
  }),

  defineTool({
    name: 'haiwell_alarm_manage',
    domain: 'alarms',
    haiwellFeature: 'ISA-18.2 Deduplicating Alarm Evaluation, Shelving & Acknowledgment',
    safetyTier: 'control_guarded',
    description:
      'Run the deduplicating ISA-18.2 alarm state machine (deadband hysteresis, ROC/DEV, auto-clear to CLEARED_UNACK/NORMAL), list alarm history, acknowledge alarms, or temporarily shelve maintenance alarms.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['EVALUATE', 'LIST', 'ACKNOWLEDGE', 'SHELVE']),
      eventId: z.string().optional(),
      alarmId: z.string().optional(),
      shelveMinutes: z.number().int().min(1).max(1440).default(30),
      operator: z.string().default('mcp-agent'),
      scanIntervalMs: z.number().int().min(10).max(60000).optional(),
      enforceDelays: z.boolean().optional(),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'EVALUATE' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'EVALUATE') {
        const summary = evaluateProjectAlarms(project, {
          scanIntervalMs: input.scanIntervalMs,
          enforceDelays: input.enforceDelays,
        });
        store.saveProject(project);
        return summary;
      }
      if (input.action === 'ACKNOWLEDGE') {
        if (!input.eventId) throw new Error('ACKNOWLEDGE requires eventId.');
        const ev = project.alarmHistory.find((e) => e.eventId === input.eventId);
        if (!ev) throw new Error(`Alarm event "${input.eventId}" not found.`);
        ev.state = ev.state === 'CLEARED_UNACK' ? 'NORMAL' : 'ACTIVE_ACK';
        ev.acknowledgedAt = new Date().toISOString();
        ev.acknowledgedBy = input.operator;
        store.saveProject(project);
        return { acknowledged: true, event: ev };
      }
      if (input.action === 'SHELVE') {
        if (!input.alarmId) throw new Error('SHELVE requires alarmId.');
        const alm = project.alarms.find((a) => a.id === input.alarmId);
        if (!alm) throw new Error(`Alarm "${input.alarmId}" not found.`);
        if (alm.priority === 1) {
          return { shelved: false, blockedBy: 'SIL_PRIORITY1_NO_SHELVE', message: 'ISA-18.2 safety policy forbids shelving Priority-1 alarms.' };
        }
        alm.shelvedUntil = new Date(Date.now() + input.shelveMinutes * 60000).toISOString();
        store.saveProject(project);
        return { shelved: true, alarmId: alm.id, shelvedUntil: alm.shelvedUntil };
      }
      return {
        definedCount: project.alarms.length,
        activeCount: project.alarmHistory.filter((e) => e.state.startsWith('ACTIVE')).length,
        history: project.alarmHistory,
      };
    },
  }),

  // =========================================================================
  // 8. MQTT 3.1.1/5.0, SPARKPLUG B & HAIWELL CLOUD IOT
  // =========================================================================
  defineTool({
    name: 'haiwell_mqtt_configure',
    domain: 'mqtt',
    haiwellFeature: 'MQTT Broker / Haiwell Cloud Data Center / Proxy Config',
    safetyTier: 'protocol_io',
    description:
      'Configure Haiwell built-in MQTT server, external MQTT broker, or Haiwell Cloud Data Center with TLS 128/256-bit, proxy routing, and Last Will & Testament (LWT).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      mode: z.enum(['BUILTIN_BROKER', 'EXTERNAL_BROKER', 'HAIWELL_CLOUD_DATA_CENTER']),
      brokerUri: z.string().regex(/^(mqtt|mqtts|ws|wss):\/\/.+$/i, 'Must start with mqtt://, mqtts://, ws://, or wss://'),
      clientId: z.string().min(2).max(64),
      keepAliveSec: z.number().int().min(5).max(3600).default(60),
      tlsEnabled: z.boolean().default(true),
      proxyEnabled: z.boolean().default(false),
      lwtTopic: z.string().optional(),
      lwtPayload: z.string().optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      mode: 'EXTERNAL_BROKER',
      brokerUri: 'mqtts://broker.factory.local:8883',
      clientId: 'haiwell_edge_chiller_01',
      keepAliveSec: 30,
      tlsEnabled: true,
      proxyEnabled: true,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.lwtTopic) {
        const lwtCheck = validateMqttTopic(input.lwtTopic, 'PUBLISH');
        if (!lwtCheck.valid) throw new Error(`Invalid lwtTopic: ${lwtCheck.errors.join(' ')}`);
      }
      project.mqtt = {
        ...project.mqtt,
        mode: input.mode,
        brokerUri: input.brokerUri,
        clientId: input.clientId,
        keepAliveSec: input.keepAliveSec,
        tlsEnabled: input.tlsEnabled,
        proxyEnabled: input.proxyEnabled,
        lwtTopic: input.lwtTopic ?? project.mqtt.lwtTopic,
        lwtPayload: input.lwtPayload ?? project.mqtt.lwtPayload,
      };
      store.saveProject(project);
      return { configured: true, mqtt: project.mqtt };
    },
  }),

  defineTool({
    name: 'haiwell_mqtt_topic_bind',
    domain: 'mqtt',
    haiwellFeature: 'MQTT Sparkplug B / JSON Topic-to-Tag Binding',
    safetyTier: 'design',
    description:
      'Bind Haiwell SCADA tags to an MQTT publish/subscribe topic with strict MQTT 3.1.1/5.0 per-level wildcard validation (+/#), $SYS guard, Sparkplug B or JSON serialization, QoS, and TLS write guards.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      topic: z.string().min(1),
      direction: z.enum(['PUBLISH', 'SUBSCRIBE', 'BIDIRECTIONAL']),
      qos: z.number().int().min(0).max(2).default(1),
      retain: z.boolean().default(false),
      format: z.enum(['JSON', 'SPARKPLUG_B', 'RAW_VALUE']).default('SPARKPLUG_B'),
      tags: z.array(z.string()).min(1),
      publishIntervalMs: z.number().int().min(100).max(3600000).default(5000),
      reportByException: z.boolean().default(true),
      allowRemoteWrite: z.boolean().default(false),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'mqtt_erp_energy',
      topic: 'plant/chiller01/erp/thermal',
      direction: 'PUBLISH',
      qos: 1,
      format: 'JSON',
      tags: ['Supply_Temp_C', 'Return_Temp_C', 'Plant_DeltaT_C'],
      publishIntervalMs: 10000,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const topicCheck = validateMqttTopic(input.topic, input.direction);
      if (!topicCheck.valid) return { bound: false, topicValidation: topicCheck };
      const missingTags = input.tags.filter((t) => !hasOwnTag(project, t));
      if (missingTags.length > 0) return { bound: false, error: `Unknown tags: ${missingTags.join(', ')}` };
      if (input.allowRemoteWrite && !project.mqtt.tlsEnabled) {
        return { bound: false, error: 'SAFETY_BLOCK: Remote MQTT write requires TLS enabled on broker config.' };
      }
      const binding = { ...input, qos: input.qos as 0 | 1 | 2 };
      const idx = project.mqtt.bindings.findIndex((b) => b.id === binding.id);
      if (idx >= 0) project.mqtt.bindings[idx] = binding;
      else project.mqtt.bindings.push(binding);
      store.saveProject(project);
      return { bound: true, binding, topicValidation: topicCheck, samplePayload: buildMqttPayload(project, binding) };
    },
  }),

  defineTool({
    name: 'haiwell_mqtt_exchange',
    domain: 'mqtt',
    haiwellFeature: 'MQTT Publish / Loopback Inspect / SSRF-Safe Broker TCP Probe',
    safetyTier: 'protocol_io',
    description:
      'Execute a deterministic MQTT publish (Sparkplug B/JSON), inspect loopback broker messages by topic filter (+/#), or run an SSRF-safe TCP reachability probe against a broker host:port.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['PUBLISH_BINDING', 'READ_LOOPBACK', 'PROBE_BROKER']),
      bindingId: z.string().optional(),
      topicFilter: z.string().optional(),
      probeHost: z.string().optional(),
      probePort: z.number().int().min(1).max(65535).optional(),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'PUBLISH_BINDING', bindingId: 'mqtt_bind_telemetry' },
    handler: async (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'PUBLISH_BINDING') {
        const binding = project.mqtt.bindings.find((b) => b.id === input.bindingId) ?? project.mqtt.bindings[0];
        if (!binding) throw new Error('No MQTT binding found.');
        const payload = buildMqttPayload(project, binding);
        store.pushMqttLoopback(binding.topic, payload, binding.qos);
        return {
          published: true,
          simulatedLoopback: true,
          transport: 'IN_MEMORY_LOOPBACK',
          topic: binding.topic,
          qos: binding.qos,
          format: binding.format,
          payload,
        };
      }
      if (input.action === 'READ_LOOPBACK') {
        if (input.topicFilter) {
          const check = validateMqttTopic(input.topicFilter, 'SUBSCRIBE');
          if (!check.valid) throw new Error(`Invalid topicFilter: ${check.errors.join(' ')}`);
        }
        const messages = store.readMqttLoopback(input.topicFilter);
        return {
          simulatedLoopback: true,
          transport: 'IN_MEMORY_LOOPBACK',
          count: messages.length,
          messages,
        };
      }
      let host = input.probeHost;
      let port = input.probePort;
      if (!host || !port) {
        const parsedUrl = new URL(project.mqtt.brokerUri);
        host = host ?? parsedUrl.hostname;
        port = port ?? (Number(parsedUrl.port) || (project.mqtt.tlsEnabled ? 8883 : 1883));
      }
      const probe = await probeTcpEndpoint(host, port, 1200);
      return {
        simulatedLoopback: false,
        transport: 'TCP_SOCKET_PROBE',
        brokerUri: project.mqtt.brokerUri,
        host,
        port,
        ...probe,
      };
    },
  }),

  // =========================================================================
  // 9. OPC UA INTEROPERABILITY & UANODESET2 XML
  // =========================================================================
  defineTool({
    name: 'haiwell_opcua_configure',
    domain: 'opcua',
    haiwellFeature: 'OPC UA Server & Client Security Profile',
    safetyTier: 'protocol_io',
    description:
      'Configure Haiwell OPC UA Server/Client endpoint URL, namespace URI, security policy (Basic256Sha256 / Aes128 / Aes256), security mode (SignAndEncrypt), and authentication.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      role: z.enum(['SERVER', 'CLIENT', 'DUAL']),
      endpointUrl: z.string().regex(/^opc\.tcp:\/\/.+$/i, 'OPC UA endpoint must start with opc.tcp://'),
      namespaceUri: z.string().min(5),
      namespaceIndex: z.number().int().min(1).max(65535).default(2),
      securityPolicy: z.enum(['None', 'Basic256Sha256', 'Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss']).default('Basic256Sha256'),
      securityMode: z.enum(['None', 'Sign', 'SignAndEncrypt']).default('SignAndEncrypt'),
      authMode: z.enum(['Anonymous', 'Username', 'X509Certificate']).default('Username'),
      publishingIntervalMs: z.number().int().min(50).max(60000).default(500),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      role: 'SERVER',
      endpointUrl: 'opc.tcp://localhost:4840/haiwell/chiller01',
      namespaceUri: 'urn:haiwell:scada:chiller01',
      securityPolicy: 'Basic256Sha256',
      securityMode: 'SignAndEncrypt',
      authMode: 'Username',
    },
    handler: (input, store) => {
      if ((input.securityPolicy === 'None') !== (input.securityMode === 'None')) {
        throw new Error(
          `OPCUA_SECURITY_MISMATCH: securityPolicy="${input.securityPolicy}" cannot be combined with securityMode="${input.securityMode}". Per OPC UA Part 6, None policy requires None mode and vice versa.`
        );
      }
      const project = store.getProject(input.projectId);
      project.opcua = {
        ...project.opcua,
        role: input.role,
        endpointUrl: input.endpointUrl,
        namespaceUri: input.namespaceUri,
        namespaceIndex: input.namespaceIndex,
        securityPolicy: input.securityPolicy,
        securityMode: input.securityMode,
        authMode: input.authMode,
        publishingIntervalMs: input.publishingIntervalMs,
      };
      store.saveProject(project);
      return { configured: true, opcua: project.opcua };
    },
  }),

  defineTool({
    name: 'haiwell_opcua_nodeset_map',
    domain: 'opcua',
    haiwellFeature: 'OPC UA AddressSpace Mapping & UANodeSet2 XML Generation',
    safetyTier: 'design',
    description:
      'Map Haiwell SCADA tags into OPC UA Variable nodes (deduplicated NodeIds, read/write access alignment) and optionally export OPC Foundation Part 6 UANodeSet2 XML.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      tagNames: z.array(z.string()).default([]),
      folderPath: z.string().default('/Objects/Plant'),
      samplingIntervalMs: z.number().int().min(50).max(60000).default(500),
      exportNodeSetXml: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      tagNames: ['Supply_Temp_C', 'Return_Temp_C', 'Chiller_Setpoint_C', 'Pump1_Run_Cmd'],
      folderPath: '/Objects/Chiller01',
      exportNodeSetXml: true,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const ns = project.opcua.namespaceIndex;
      const mapped: typeof project.opcua.nodes = [];
      for (const tagName of input.tagNames) {
        const tag = getOwnTag(project, tagName);
        if (!tag) throw new Error(`Tag "${tagName}" not found in project "${project.id}".`);
        const uaType = mapTagTypeToOpcUa(tag.dataType);
        const node = {
          nodeId: `ns=${ns};s=${input.folderPath.replace(/^\/Objects\//, '').replace(/\//g, '.')}.${tag.name}`,
          browseName: tag.name,
          displayName: tag.description ?? tag.name,
          tagName: tag.name,
          dataType: uaType.name,
          accessLevel: (tag.access === 'RO' ? 'CurrentRead' : 'CurrentReadWrite') as 'CurrentRead' | 'CurrentReadWrite',
          samplingIntervalMs: input.samplingIntervalMs,
          folderPath: input.folderPath,
        };
        const idx = project.opcua.nodes.findIndex((n) => n.tagName === tag.name || n.nodeId === node.nodeId);
        if (idx >= 0) project.opcua.nodes[idx] = node;
        else project.opcua.nodes.push(node);
        mapped.push(node);
      }
      store.saveProject(project);
      return {
        mappedCount: mapped.length,
        totalNodes: project.opcua.nodes.length,
        nodes: project.opcua.nodes,
        ...(input.exportNodeSetXml ? { nodeSet2Xml: generateOpcUaNodeSet2Xml(project) } : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_opcua_browse_read_write',
    domain: 'opcua',
    haiwellFeature: 'OPC UA AddressSpace Browse, Read & Interlock-Guarded Write',
    safetyTier: 'protocol_io',
    description:
      'Browse mapped OPC UA AddressSpace nodes, read live node values with StatusCode/SourceTimestamp, or perform a binary-type, range, E-Stop, and interlock-guarded write.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['BROWSE', 'READ_NODE', 'WRITE_NODE']),
      nodeId: z.string().optional(),
      value: z.union([z.number(), z.boolean(), z.string()]).optional(),
      confirmSafetyOverride: z.boolean().default(false),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'BROWSE' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'BROWSE') {
        return {
          simulatedAddressSpace: true,
          endpointUrl: project.opcua.endpointUrl,
          namespaceUri: project.opcua.namespaceUri,
          nodes: project.opcua.nodes.map((n) => ({
            nodeId: n.nodeId,
            browseName: n.browseName,
            dataType: n.dataType,
            accessLevel: n.accessLevel,
            value: project.tags[n.tagName]?.currentValue,
          })),
        };
      }
      const node = project.opcua.nodes.find((n) => n.nodeId === input.nodeId);
      if (!node) throw new Error(`OPC UA nodeId "${input.nodeId}" not found.`);
      const tag = getOwnTag(project, node.tagName);
      if (!tag) throw new Error(`Bound SCADA tag "${node.tagName}" missing.`);
      if (input.action === 'READ_NODE') {
        return {
          simulatedAddressSpace: true,
          nodeId: node.nodeId,
          statusCode: 'Good (0x00000000)',
          dataType: node.dataType,
          value: tag.currentValue,
          sourceTimestamp: tag.updatedAt,
        };
      }
      if (node.accessLevel !== 'CurrentReadWrite') {
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'OPCUA_WRITE_NODE',
          target: node.nodeId,
          outcome: 'BLOCKED',
          detail: `Blocked write to OPC UA node ${node.nodeId} with non-writable accessLevel=${node.accessLevel}.`,
        });
        return {
          simulatedAddressSpace: true,
          written: false,
          statusCode: 'BadNotWritable (0x803B0000)',
          message: `OPC UA Node ${node.nodeId} has accessLevel "${node.accessLevel}" and is not writable (requires CurrentReadWrite).`,
        };
      }
      if (input.value === undefined) throw new Error('WRITE_NODE requires value.');
      const guard = checkTagWriteSafety(project, tag.name, input.value, input.confirmSafetyOverride);
      if (!guard.ok) {
        const uaStatus =
          guard.blockedBy === 'READ_ONLY_GUARD'
            ? 'BadNotWritable (0x803B0000)'
            : guard.blockedBy.startsWith('SAFE_RANGE') || guard.blockedBy.includes('OVERFLOW')
              ? 'BadOutOfRange (0x803C0000)'
              : guard.blockedBy.startsWith('TYPE_MISMATCH')
                ? 'BadTypeMismatch (0x80740000)'
                : 'BadUserAccessDenied (0x801F0000)';
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'OPCUA_WRITE_NODE',
          target: node.nodeId,
          outcome: 'BLOCKED',
          detail: `OPC UA write to ${tag.name} blocked by ${guard.blockedBy}: ${guard.message}`,
        });
        return {
          simulatedAddressSpace: true,
          written: false,
          statusCode: uaStatus,
          blockedBy: guard.blockedBy,
          message: guard.message,
        };
      }
      tag.previousValue = tag.currentValue;
      tag.currentValue = guard.normalizedValue;
      tag.updatedAt = new Date().toISOString();
      store.saveProject(project);
      store.appendAudit(project, {
        actor: 'mcp-agent',
        action: 'OPCUA_WRITE_NODE',
        target: node.nodeId,
        outcome: 'ALLOWED',
        detail: `OPC UA write ${tag.name}=${JSON.stringify(tag.currentValue)}`,
      });
      return {
        simulatedAddressSpace: true,
        written: true,
        statusCode: 'Good (0x00000000)',
        nodeId: node.nodeId,
        value: tag.currentValue,
      };
    },
  }),

  // =========================================================================
  // 10. RECIPES & ATOMIC INTERLOCK-GUARDED BATCH TRANSFER
  // =========================================================================
  defineTool({
    name: 'haiwell_recipe_define',
    domain: 'recipes',
    haiwellFeature: 'Recipe Group & Production Formula Management',
    safetyTier: 'design',
    description:
      'Define a Haiwell SCADA recipe group bound to writable PLC/SCADA tags and upsert named production formula records with strict binary-type and safeMin/safeMax validation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      groupId: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      groupName: z.string().min(2).max(80),
      tagNames: z.array(z.string()).min(1),
      record: z.object({
        recordId: z.string().min(1),
        name: z.string().min(1),
        values: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])),
      }),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      groupId: 'rcp_chiller_modes',
      groupName: 'Seasonal Cooling Profiles',
      tagNames: ['Chiller_Setpoint_C', 'Valve_Position_Pct'],
      record: {
        recordId: 'winter_free_cool',
        name: 'Winter Free Cooling',
        values: { Chiller_Setpoint_C: 11.5, Valve_Position_Pct: 20 },
      },
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const sanitizedValues: Record<string, number | boolean | string> = {};
      for (const tagName of input.tagNames) {
        const tag = getOwnTag(project, tagName);
        if (!tag) throw new Error(`Recipe tag "${tagName}" does not exist.`);
        if (tag.access === 'RO') throw new Error(`Recipe tag "${tagName}" is read-only (RO).`);
        const val = Object.prototype.hasOwnProperty.call(input.record.values, tagName)
          ? input.record.values[tagName]
          : undefined;
        if (val === undefined) throw new Error(`Recipe record missing value for tag "${tagName}".`);
        const tc = validateTagValueForType(tag.dataType, val);
        if (!tc.valid) throw new Error(`Recipe value for "${tagName}": ${tc.error}`);
        if (typeof tc.normalizedValue === 'number') {
          if (tag.safeMin !== undefined && tc.normalizedValue < tag.safeMin) {
            throw new Error(`Recipe value ${tc.normalizedValue} for "${tagName}" violates safeMin (${tag.safeMin}).`);
          }
          if (tag.safeMax !== undefined && tc.normalizedValue > tag.safeMax) {
            throw new Error(`Recipe value ${tc.normalizedValue} for "${tagName}" violates safeMax (${tag.safeMax}).`);
          }
        }
        sanitizedValues[tagName] = tc.normalizedValue;
      }
      let group = project.recipes.find((r) => r.id === input.groupId);
      if (!group) {
        group = { id: input.groupId, name: input.groupName, tagNames: [...input.tagNames], records: [] };
        project.recipes.push(group);
      } else {
        group.name = input.groupName;
        group.tagNames = Array.from(new Set([...group.tagNames, ...input.tagNames]));
      }
      const rec = { ...input.record, values: sanitizedValues, updatedAt: new Date().toISOString() };
      const rIdx = group.records.findIndex((r) => r.recordId === rec.recordId);
      if (rIdx >= 0) group.records[rIdx] = rec;
      else group.records.push(rec);
      store.saveProject(project);
      return { saved: true, group };
    },
  }),

  defineTool({
    name: 'haiwell_recipe_transfer',
    domain: 'recipes',
    haiwellFeature: 'Atomic Interlock-Guarded Recipe Download / Upload',
    safetyTier: 'control_guarded',
    description:
      'Atomically download a recipe formula to PLC/SCADA tags (full pre-flight check of E-Stop, SIL interlocks, binary types, and safeMin/safeMax before writing a single tag!) or upload live PLC tag values.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      direction: z.enum(['DOWNLOAD_TO_PLC', 'UPLOAD_FROM_PLC']),
      groupId: z.string().min(1),
      recordId: z.string().min(1),
      recordName: z.string().optional(),
      confirmSafetyOverride: z.boolean().default(false),
      dryRun: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      direction: 'DOWNLOAD_TO_PLC',
      groupId: 'rcp_chiller_modes',
      recordId: 'eco_night',
      confirmSafetyOverride: true,
      dryRun: true,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const group = project.recipes.find((r) => r.id === input.groupId);
      if (!group) throw new Error(`Recipe group "${input.groupId}" not found.`);

      if (input.direction === 'UPLOAD_FROM_PLC') {
        const snapshot: Record<string, number | boolean | string> = {};
        for (const t of group.tagNames) snapshot[t] = project.tags[t]?.currentValue ?? 0;
        const rec = {
          recordId: input.recordId,
          name: input.recordName ?? input.recordId,
          values: snapshot,
          updatedAt: new Date().toISOString(),
        };
        if (!input.dryRun) {
          const idx = group.records.findIndex((r) => r.recordId === rec.recordId);
          if (idx >= 0) group.records[idx] = rec;
          else group.records.push(rec);
          store.saveProject(project);
        }
        return { uploaded: !input.dryRun, dryRun: input.dryRun, record: rec };
      }

      const rec = group.records.find((r) => r.recordId === input.recordId);
      if (!rec) throw new Error(`Recipe record "${input.recordId}" not found in "${group.id}".`);

      // Atomic pre-flight validation of ALL recipe tags before mutating ANY tag!
      const rejections: { tagName: string; blockedBy: string; message: string }[] = [];
      const rollbackSnapshot: Record<string, number | boolean | string> = {};
      const normalizedWrites: Record<string, number | boolean | string> = {};
      for (const [k, v] of Object.entries(rec.values)) {
        const check = checkTagWriteSafety(project, k, v, input.confirmSafetyOverride);
        if (!check.ok) {
          rejections.push({ tagName: k, blockedBy: check.blockedBy, message: check.message });
        } else {
          rollbackSnapshot[k] = check.tag.currentValue;
          normalizedWrites[k] = check.normalizedValue;
        }
      }
      if (rejections.length > 0) {
        return {
          transferred: false,
          atomicAborted: true,
          rejections,
          message: 'Recipe download aborted in pre-flight safety check; zero PLC tags modified.',
        };
      }

      if (!input.dryRun) {
        const now = new Date().toISOString();
        for (const [k, v] of Object.entries(normalizedWrites)) {
          const tag = getOwnTag(project, k)!;
          tag.previousValue = tag.currentValue;
          tag.currentValue = v;
          tag.updatedAt = now;
        }
        store.saveProject(project);
        store.appendAudit(project, {
          actor: 'mcp-agent',
          action: 'RECIPE_DOWNLOAD',
          target: `${group.id}:${rec.recordId}`,
          outcome: 'ALLOWED',
          detail: `Atomically downloaded ${Object.keys(rec.values).length} parameters.`,
        });
      }
      return { transferred: !input.dryRun, dryRun: input.dryRun, appliedValues: rec.values, rollbackSnapshot };
    },
  }),

  // =========================================================================
  // 11. HISTORICAL TRENDS & DATA LOGGING
  // =========================================================================
  defineTool({
    name: 'haiwell_trend_configure',
    domain: 'trends',
    haiwellFeature: 'Real-Time & Historical Trend Historian',
    safetyTier: 'design',
    description:
      'Configure historical sampling groups (interval, retention days, compression deadband, storage target) or capture/query structured trend time-series samples.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['UPSERT_GROUP', 'CAPTURE_SAMPLE', 'QUERY_SAMPLES']),
      groupId: z.string().min(1),
      name: z.string().optional(),
      tagNames: z.array(z.string()).optional(),
      sampleIntervalMs: z.number().int().min(100).max(3600000).default(10000),
      retentionDays: z.number().int().min(1).max(3650).default(90),
      deadbandPercent: z.number().min(0).max(50).default(0.2),
      storageTarget: z.enum(['LOCAL_HIST', 'CLOUD_HIST', 'SQL_DATALINK']).default('LOCAL_HIST'),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'QUERY_SAMPLES', groupId: 'trd_thermal_01' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'UPSERT_GROUP') {
        if (!input.name || !input.tagNames?.length) throw new Error('UPSERT_GROUP requires name and tagNames.');
        for (const tn of input.tagNames) {
          if (!hasOwnTag(project, tn)) throw new Error(`Trend tag "${tn}" does not exist.`);
        }
        const group = {
          id: input.groupId,
          name: input.name,
          tagNames: input.tagNames,
          sampleIntervalMs: input.sampleIntervalMs,
          retentionDays: input.retentionDays,
          deadbandPercent: input.deadbandPercent,
          storageTarget: input.storageTarget,
          samples: [],
        };
        const idx = project.trends.findIndex((t) => t.id === group.id);
        if (idx >= 0) project.trends[idx] = { ...group, samples: project.trends[idx].samples };
        else project.trends.push(group);
        store.saveProject(project);
        return { configured: true, trendGroup: group };
      }
      const group = project.trends.find((t) => t.id === input.groupId);
      if (!group) throw new Error(`Trend group "${input.groupId}" not found.`);
      if (input.action === 'CAPTURE_SAMPLE') {
        const values: Record<string, number> = {};
        for (const t of group.tagNames) values[t] = Number(getOwnTag(project, t)?.currentValue ?? 0);
        const sample = { timestamp: new Date().toISOString(), values };
        group.samples.push(sample);
        if (group.samples.length > 2000) {
          group.samples.splice(0, group.samples.length - 2000);
        }
        store.saveProject(project);
        return { captured: true, sample, totalSamples: group.samples.length };
      }
      return { groupId: group.id, name: group.name, sampleIntervalMs: group.sampleIntervalMs, samples: group.samples };
    },
  }),

  // =========================================================================
  // 12. HAIWELL DATA-LINK DATABASES & OUTBOUND WEBHOOKS
  // =========================================================================
  defineTool({
    name: 'haiwell_datalink_configure',
    domain: 'datalink',
    haiwellFeature: 'Haiwell Data-Link (MySQL / SQL Server / PostgreSQL / SQLite)',
    safetyTier: 'design',
    description:
      'Configure Haiwell Data-Link connectors for ERP/MES database logging with identifier sanitization, duplicate-column & SQL-reserved-word rejection, and parameterized SQL generation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(80),
      engine: z.enum(['MYSQL', 'SQL_SERVER', 'POSTGRESQL', 'SQLITE']),
      host: z.string().min(1),
      port: z.number().int().min(1).max(65535),
      database: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
      tableName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
      syncMode: z.enum(['CYCLIC_INSERT', 'TAG_TRIGGER', 'UPSERT_LATEST']).default('CYCLIC_INSERT'),
      intervalMs: z.number().int().min(1000).max(86400000).default(60000),
      columnMappings: z
        .array(
          z.object({
            column: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            tagName: z.string().min(1),
            sqlType: z.string().min(2).max(32),
          })
        )
        .min(1),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'dl_erp_sqlserver',
      name: 'ERP Energy SQL Server Sync',
      engine: 'SQL_SERVER',
      host: '10.0.10.15',
      port: 1433,
      database: 'factory_erp',
      tableName: 'scada_chiller_log',
      columnMappings: [
        { column: 'supply_temp', tagName: 'Supply_Temp_C', sqlType: 'FLOAT' },
        { column: 'delta_t', tagName: 'Plant_DeltaT_C', sqlType: 'FLOAT' },
      ],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (SQL_RESERVED.has(input.tableName.toUpperCase())) {
        throw new Error(`tableName "${input.tableName}" is a reserved SQL keyword.`);
      }
      const seenCols = new Set<string>();
      for (const m of input.columnMappings) {
        if (SQL_RESERVED.has(m.column.toUpperCase())) throw new Error(`Column "${m.column}" is a reserved SQL keyword.`);
        if (seenCols.has(m.column.toLowerCase())) throw new Error(`Duplicate column mapping "${m.column}".`);
        seenCols.add(m.column.toLowerCase());
        if (!hasOwnTag(project, m.tagName)) throw new Error(`Data-Link mapped tag "${m.tagName}" does not exist.`);
      }
      const cfg = { ...input, parameterizedOnly: true };
      const idx = project.dataLinks.findIndex((d) => d.id === cfg.id);
      if (idx >= 0) project.dataLinks[idx] = cfg;
      else project.dataLinks.push(cfg);
      store.saveProject(project);

      const cols = cfg.columnMappings.map((c) => c.column).join(', ');
      const placeholders = cfg.columnMappings.map((_, i) => (cfg.engine === 'POSTGRESQL' ? `$${i + 2}` : '?')).join(', ');
      return {
        configured: true,
        dataLink: cfg,
        generatedParameterizedSql: `INSERT INTO ${cfg.tableName} (recorded_at, ${cols}) VALUES (${cfg.engine === 'POSTGRESQL' ? '$1' : '?'}, ${placeholders});`,
      };
    },
  }),

  defineTool({
    name: 'haiwell_webhook_configure',
    domain: 'datalink',
    haiwellFeature: 'Outbound HTTPS REST / Webhook Connector (ERP / MES / WeCom / DingTalk)',
    safetyTier: 'protocol_io',
    description:
      'Configure outbound HTTPS webhooks for ERP/MES/notification pipelines with TLS enforcement, SSRF metadata-host blocking, and JSON payload template validation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(80),
      url: z.string().url(),
      method: z.enum(['POST', 'PUT']).default('POST'),
      tlsRequired: z.boolean().default(true),
      timeoutMs: z.number().int().min(500).max(30000).default(5000),
      headers: z.record(z.string(), z.string()).default({ 'Content-Type': 'application/json' }),
      payloadTemplate: z.string().default('{"project":"{{projectId}}","tag":"{{tagName}}","value":"{{value}}"}'),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'wh_mes_alerts',
      name: 'MES Critical Alarm Webhook',
      url: 'https://mes.factory.example/api/v1/scada-events',
      method: 'POST',
      tlsRequired: true,
    },
    handler: (input, store) => {
      const parsed = new URL(input.url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`SAFETY_BLOCK: Unsupported webhook protocol "${parsed.protocol}". Only https:// (or http:// when tlsRequired=false) is allowed.`);
      }
      if (input.tlsRequired && parsed.protocol !== 'https:') {
        throw new Error('SAFETY_BLOCK: tlsRequired=true forbids non-HTTPS webhook URLs.');
      }
      if (isBlockedSsrfHost(parsed.hostname, { blockLoopback: true })) {
        throw new Error(`SSRF_BLOCK: Forbidden loopback/metadata/link-local/unspecified host "${parsed.hostname}".`);
      }
      const testRendered = input.payloadTemplate.replace(/\{\{[A-Za-z0-9_]+\}\}/g, 'sample');
      try {
        JSON.parse(testRendered);
      } catch {
        throw new Error('INVALID_PAYLOAD_TEMPLATE: payloadTemplate must produce valid JSON when {{placeholders}} are substituted.');
      }
      const project = store.getProject(input.projectId);
      const idx = project.webhooks.findIndex((w) => w.id === input.id);
      if (idx >= 0) project.webhooks[idx] = input;
      else project.webhooks.push(input);
      store.saveProject(project);
      return { configured: true, webhook: input };
    },
  }),

  // =========================================================================
  // 13. OPERATIONS: SCHEDULES, REPORTS, CAMERAS & MULTI-LANGUAGE
  // =========================================================================
  defineTool({
    name: 'haiwell_schedule_configure',
    domain: 'operations',
    haiwellFeature: 'Validated POSIX CRON Plan & Shift Scheduler',
    safetyTier: 'design',
    description:
      'Configure Haiwell SCADA scheduled tasks with strict 5-field POSIX CRON bounds checking and target existence verification (script, writable tag, recipe, or report).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(80),
      cron: z.string().min(9),
      timezone: z.string().default('UTC'),
      actionType: z.enum(['RUN_SCRIPT', 'WRITE_TAG', 'DOWNLOAD_RECIPE', 'EXPORT_REPORT']),
      targetId: z.string().min(1),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'sch_morning_peak',
      name: 'Morning Peak Pre-Cool',
      cron: '30 6 * * 1-5',
      timezone: 'UTC',
      actionType: 'DOWNLOAD_RECIPE',
      targetId: 'rcp_chiller_modes:summer_peak',
      enabled: true,
    },
    handler: (input, store) => {
      const cronCheck = validateCronExpression(input.cron);
      if (!cronCheck.valid) throw new Error(cronCheck.error);
      const project = store.getProject(input.projectId);
      if (input.actionType === 'RUN_SCRIPT' && !project.scripts.some((s) => s.id === input.targetId)) {
        throw new Error(`Scheduled target script "${input.targetId}" does not exist.`);
      }
      if (input.actionType === 'WRITE_TAG') {
        const t = getOwnTag(project, input.targetId);
        if (!t) throw new Error(`Scheduled target tag "${input.targetId}" does not exist.`);
        if (t.access === 'RO') throw new Error(`Scheduled target tag "${input.targetId}" is read-only.`);
      }
      if (input.actionType === 'DOWNLOAD_RECIPE') {
        const [grpId, recId] = input.targetId.split(':');
        const grp = project.recipes.find((r) => r.id === grpId);
        if (!grp || !grp.records.some((r) => r.recordId === recId)) {
          throw new Error(`Scheduled target recipe "${input.targetId}" not found (use format groupId:recordId).`);
        }
      }
      if (input.actionType === 'EXPORT_REPORT' && !project.reports.some((r) => r.id === input.targetId)) {
        throw new Error(`Scheduled target report "${input.targetId}" does not exist.`);
      }
      const idx = project.schedules.findIndex((s) => s.id === input.id);
      if (idx >= 0) project.schedules[idx] = input;
      else project.schedules.push(input);
      store.saveProject(project);
      return { configured: true, schedule: input, totalSchedules: project.schedules.length };
    },
  }),

  defineTool({
    name: 'haiwell_report_configure',
    domain: 'operations',
    haiwellFeature: 'Shift & Compliance Data Report Templates',
    safetyTier: 'design',
    description:
      'Create structured shift/daily/monthly SCADA report templates (CSV/XLSX/JSON/HTML) with tag aggregate columns (RAW, MIN, MAX, AVG, SUM).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      schedule: z.enum(['HOURLY', 'SHIFT', 'DAILY', 'MONTHLY', 'ON_DEMAND']).default('SHIFT'),
      format: z.enum(['CSV', 'XLSX', 'JSON', 'HTML']).default('CSV'),
      columns: z
        .array(
          z.object({
            header: z.string().min(1),
            tagName: z.string().min(1),
            aggregate: z.enum(['RAW', 'MIN', 'MAX', 'AVG', 'SUM']),
          })
        )
        .min(1),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'rep_shift_summary',
      name: 'Shift Thermal Summary',
      schedule: 'SHIFT',
      format: 'JSON',
      columns: [
        { header: 'Supply Min (°C)', tagName: 'Supply_Temp_C', aggregate: 'MIN' },
        { header: 'Supply Avg (°C)', tagName: 'Supply_Temp_C', aggregate: 'AVG' },
      ],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      for (const c of input.columns) {
        if (!hasOwnTag(project, c.tagName)) throw new Error(`Report column tag "${c.tagName}" does not exist.`);
      }
      const idx = project.reports.findIndex((r) => r.id === input.id);
      if (idx >= 0) project.reports[idx] = input;
      else project.reports.push(input);
      store.saveProject(project);
      return { configured: true, report: input };
    },
  }),

  defineTool({
    name: 'haiwell_camera_bind',
    domain: 'operations',
    haiwellFeature: 'IP Camera / RTSP / ONVIF / EZVIZ Screen Integration',
    safetyTier: 'design',
    description:
      'Bind live RTSP, ONVIF, EZVIZ, or HLS surveillance streams to a Haiwell HMI screen with optional PTZ and alarm-triggered snapshot linkage.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(80),
      protocol: z.enum(['RTSP', 'ONVIF', 'EZVIZ', 'HLS']),
      streamUri: z.string().regex(/^(rtsp|rtsps|http|https|ezviz):\/\/.+$/i),
      screenId: z.string().optional(),
      ptzEnabled: z.boolean().default(false),
      alarmSnapshotTriggerId: z.string().optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'cam_chiller_bay',
      name: 'Chiller Room North Bay',
      protocol: 'RTSP',
      streamUri: 'rtsp://192.168.1.90:554/stream1',
      screenId: 'scr_chiller_overview',
      ptzEnabled: true,
      alarmSnapshotTriggerId: 'alm_estop_trip',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.screenId && !project.screens.some((s) => s.id === input.screenId)) {
        throw new Error(`Screen "${input.screenId}" not found.`);
      }
      if (input.alarmSnapshotTriggerId && !project.alarms.some((a) => a.id === input.alarmSnapshotTriggerId)) {
        throw new Error(`Alarm "${input.alarmSnapshotTriggerId}" not found.`);
      }
      const idx = project.cameras.findIndex((c) => c.id === input.id);
      if (idx >= 0) project.cameras[idx] = input;
      else project.cameras.push(input);
      store.saveProject(project);
      return { bound: true, camera: input, totalCameras: project.cameras.length };
    },
  }),

  defineTool({
    name: 'haiwell_i18n_manage',
    domain: 'operations',
    haiwellFeature: 'Multi-Language HMI/Alarm Dictionary',
    safetyTier: 'design',
    description:
      'Upsert or query Haiwell Cloud SCADA multi-language translation keys across HMI screens, alarms, and labels (e.g., en-US, zh-CN, de-DE, es-ES, ja-JP).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
      entries: z.record(z.string(), z.string()).default({}),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      locale: 'de-DE',
      entries: {
        'screen.overview.title': 'Kaltwassersatz Übersicht',
        'alarm.supply_hihi': 'Vorlauftemperatur Grenzwert überschritten',
      },
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const safeEntries: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.entries)) {
        if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
        safeEntries[k] = v;
      }
      const existing = Object.prototype.hasOwnProperty.call(project.translations, input.locale)
        ? project.translations[input.locale]
        : {};
      project.translations[input.locale] = { ...existing, ...safeEntries };
      store.saveProject(project);
      return {
        locale: input.locale,
        keyCount: Object.keys(project.translations[input.locale]).length,
        entries: project.translations[input.locale],
      };
    },
  }),

  // =========================================================================
  // 14. SECURITY, RBAC & A/B KEY POLICY
  // =========================================================================
  defineTool({
    name: 'haiwell_security_policy',
    domain: 'security',
    haiwellFeature: 'RBAC User Groups, 128/256-bit SSL & Haiwell A/B Key Access Control',
    safetyTier: 'control_guarded',
    description:
      'Configure Haiwell Cloud SCADA security policy: SSL encryption strength (128/256), Haiwell A/B Key remote cloud authentication, output interlock enforcement, and official User Security RBAC privilege levels (1-20 per /docs/Usersecurity; 0 retained for backwards compatibility).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      sslBits: z.enum(['128', '256']).or(z.number().int()).default(128),
      abKeyEnabled: z.boolean().default(true),
      requireInterlockForOutputs: z.boolean().default(true),
      userGroups: z
        .array(
          z.object({
            groupName: z.string().min(2).max(40),
            privilegeLevel: z.number().int().min(0).max(20),
            canWriteTags: z.boolean(),
            canAckAlarms: z.boolean(),
            canTransferRecipes: z.boolean(),
            canRemoteTunnel: z.boolean(),
          })
        )
        .optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      sslBits: 256,
      abKeyEnabled: true,
      requireInterlockForOutputs: true,
    },
    handler: (input, store) => {
      const bits = Number(input.sslBits);
      if (bits !== 128 && bits !== 256) throw new Error('sslBits must be 128 or 256.');
      const project = store.getProject(input.projectId);
      project.security = {
        ...project.security,
        sslBits: bits as 128 | 256,
        abKeyEnabled: input.abKeyEnabled,
        requireInterlockForOutputs: input.requireInterlockForOutputs,
        userGroups: input.userGroups ?? project.security.userGroups,
      };
      store.saveProject(project);
      store.appendAudit(project, {
        actor: 'mcp-agent',
        action: 'SECURITY_POLICY_UPDATE',
        target: project.id,
        outcome: 'ALLOWED',
        detail: `SSL=${bits}-bit, abKey=${input.abKeyEnabled}, interlock=${input.requireInterlockForOutputs}`,
      });
      return { updated: true, security: project.security };
    },
  }),

  // =========================================================================
  // 15. HEADLESS PLC/SCADA FAT SCAN-CYCLE SIMULATOR
  // =========================================================================
  defineTool({
    name: 'haiwell_simulation_step',
    domain: 'simulation',
    haiwellFeature: 'Headless PLC/SCADA Scan-Cycle FAT Verification Simulator',
    safetyTier: 'design',
    description:
      'Deterministically simulate N scan cycles with injected tag overrides or raw ADC sensor counts (with linear scaling), executing saved IEC 61131-3 ST POUs and validated Haiwell JS scripts in a sandboxed VM with persistent timer/counter state, E-Stop fail-safe de-energization, declarative event triggers, and ISA-18.2 alarm state transitions.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      injectTagValues: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).optional(),
      injectRawAdcValues: z.record(z.string(), z.number()).optional(),
      steps: z.number().int().min(1).max(50).default(1),
      scanIntervalMs: z.number().int().min(50).max(60000).default(1000),
      eStopTagName: z.string().max(80).optional(),
      enforceEStopSafeState: z.boolean().default(true),
      persistState: z.boolean().default(false),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      injectTagValues: { EStop_OK: false },
      steps: 1,
      scanIntervalMs: 1000,
      enforceEStopSafeState: true,
      persistState: false,
    },
    handler: (input, store) => {
      const liveProject = store.getProject(input.projectId);
      // By default simulate on an isolated deep clone so FAT verification doesn't pollute live plant state!
      const targetProject = input.persistState
        ? liveProject
        : (JSON.parse(JSON.stringify(liveProject)) as HaiwellProject);
      const result = runSimulationSteps(targetProject, input);
      if (input.persistState) store.saveProject(liveProject);
      return { isolatedClone: !input.persistState, ...result };
    },
  }),

  // =========================================================================
  // 16. HAIWELL CLOUD SCADA 3.50.x FULL PROJECT BROWSER PARITY TOOLS
  //     (Data group, Operation record, Font manager, RFID, Shape library,
  //      Peripheral, Data reporting server, Cloud platform data monitor, Audio)
  // =========================================================================
  defineTool({
    name: 'haiwell_datagroup_configure',
    domain: 'datalink',
    haiwellFeature: 'Data Group (Batch Variable Collection for Logging & Data Reporting)',
    safetyTier: 'design',
    description:
      'Create or update a Haiwell Cloud Scada Data group that batches validated Variables for cyclic, change-driven, or trigger-driven collection, history tables, and Data reporting server push.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      description: z.string().max(240).optional(),
      tagNames: z.array(z.string().min(1)).min(1),
      collectMode: z.enum(['CYCLIC', 'TAG_TRIGGER', 'ON_CHANGE']).default('CYCLIC'),
      intervalMs: z.number().int().min(100).max(86400000).default(10000),
      triggerTag: z.string().optional(),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'dg_energy_kpi',
      name: 'Energy KPI Data Group',
      tagNames: ['Supply_Temp_C', 'Return_Temp_C'],
      collectMode: 'CYCLIC',
      intervalMs: 5000,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const uniqueTags = [...new Set(input.tagNames)];
      const missing = uniqueTags.filter((tn) => !hasOwnTag(project, tn));
      if (missing.length > 0) {
        throw new Error(`Unknown Variable(s) in Data group: ${missing.join(', ')}`);
      }
      if (input.collectMode === 'TAG_TRIGGER') {
        if (!input.triggerTag || !hasOwnTag(project, input.triggerTag)) {
          throw new Error(`TAG_TRIGGER Data group requires an existing triggerTag.`);
        }
      }
      const cfg = {
        id: input.id,
        name: input.name,
        description: input.description,
        tagNames: uniqueTags,
        collectMode: input.collectMode,
        intervalMs: input.intervalMs,
        triggerTag: input.triggerTag,
        enabled: input.enabled,
      };
      project.dataGroups = project.dataGroups ?? [];
      const idx = project.dataGroups.findIndex((d) => d.id === cfg.id);
      if (idx >= 0) project.dataGroups[idx] = cfg;
      else project.dataGroups.push(cfg);
      store.saveProject(project);
      return { saved: true, dataGroup: cfg, totalDataGroups: project.dataGroups.length };
    },
  }),

  defineTool({
    name: 'haiwell_operation_record_configure',
    domain: 'security',
    haiwellFeature: 'Operation Record (Operator Audit Trail Policy, Query & CSV Export)',
    safetyTier: 'design',
    description:
      'Configure Haiwell Cloud Scada Operation record policy (which operator actions are captured, retention days, storage target) OR query/export recorded operator audit entries with action/actor filtering.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['CONFIGURE', 'QUERY', 'EXPORT_CSV']).default('CONFIGURE'),
      policy: z
        .object({
          enabled: z.boolean().default(true),
          recordLogins: z.boolean().default(true),
          recordVariableWrites: z.boolean().default(true),
          recordScreenChanges: z.boolean().default(true),
          recordRecipeTransfers: z.boolean().default(true),
          recordAlarmAcks: z.boolean().default(true),
          retentionDays: z.number().int().min(1).max(3650).default(180),
          maxRecords: z.number().int().min(100).max(5000000).default(100000),
          storageTarget: z.enum(['LOCAL_SQLITE', 'SD_CARD', 'USB_STORAGE']).default('LOCAL_SQLITE'),
        })
        .optional(),
      filterActor: z.string().optional(),
      filterAction: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(50),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'QUERY', limit: 20 },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'CONFIGURE') {
        if (!input.policy) throw new Error('CONFIGURE requires policy object.');
        project.operationRecordPolicy = { ...input.policy };
        project.security.auditTrailEnabled = input.policy.enabled;
        store.saveProject(project);
        return { updated: true, operationRecordPolicy: project.operationRecordPolicy };
      }
      let rows = [...project.auditLog];
      if (input.filterActor) {
        const needle = input.filterActor.toLowerCase();
        rows = rows.filter((r) => r.actor.toLowerCase().includes(needle));
      }
      if (input.filterAction) {
        const needle = input.filterAction.toLowerCase();
        rows = rows.filter((r) => r.action.toLowerCase().includes(needle));
      }
      const sliced = rows.slice(-input.limit);
      if (input.action === 'EXPORT_CSV') {
        const header = 'id,timestamp,actor,action,target,outcome,detail';
        const csvRows = sliced.map((r) =>
          [
            escapeCsvCell(r.id, true),
            escapeCsvCell(r.timestamp),
            escapeCsvCell(r.actor, true),
            escapeCsvCell(r.action, true),
            escapeCsvCell(r.target, true),
            escapeCsvCell(r.outcome),
            escapeCsvCell(r.detail, true),
          ].join(',')
        );
        return { count: sliced.length, csv: [header, ...csvRows].join('\n') };
      }
      return { policy: project.operationRecordPolicy, totalMatches: rows.length, records: sliced };
    },
  }),

  defineTool({
    name: 'haiwell_font_manager',
    domain: 'hmi',
    haiwellFeature: 'Font Manager (Embedded HMI Panel Fonts & Charset Packaging)',
    safetyTier: 'design',
    description:
      'Register or list fonts in Haiwell Cloud Scada Font manager (e.g. Microsoft Sans Serif, Noto Sans CJK) with point size, charset, and HMI package embedding so B7H/C10 panels render text without clipping or glyph fallback.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['UPSERT', 'LIST']).default('UPSERT'),
      font: z
        .object({
          id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
          familyName: z.string().min(2).max(80),
          defaultSizePt: z.number().int().min(8).max(72).default(12),
          weight: z.enum(['NORMAL', 'BOLD']).default('NORMAL'),
          charset: z.enum(['ASCII', 'LATIN_EXT', 'CJK_SIMPLIFIED', 'UNICODE_FULL']).default('LATIN_EXT'),
          embedInHmiPackage: z.boolean().default(true),
          fallbackFamily: z.string().max(80).optional(),
        })
        .optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      action: 'UPSERT',
      font: {
        id: 'font_cjk_ui',
        familyName: 'Noto Sans SC',
        defaultSizePt: 14,
        charset: 'CJK_SIMPLIFIED',
        embedInHmiPackage: true,
      },
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      project.fonts = project.fonts ?? [];
      if (input.action === 'LIST') {
        return { projectId: project.id, fonts: project.fonts };
      }
      if (!input.font) throw new Error('UPSERT requires font definition.');
      const idx = project.fonts.findIndex((f) => f.id === input.font!.id);
      if (idx >= 0) project.fonts[idx] = input.font;
      else project.fonts.push(input.font);
      store.saveProject(project);
      return { saved: true, font: input.font, totalFonts: project.fonts.length };
    },
  }),

  defineTool({
    name: 'haiwell_rfid_configure',
    domain: 'security',
    haiwellFeature: 'RFID Card Reader & Operator Badge Auto-Login',
    safetyTier: 'design',
    description:
      'Configure Haiwell Cloud Scada RFID module: USB/Serial/TCP card reader binding, UID STRING Variable & card-present BOOL Variable checks, badge-to-User-Security-Group mapping, and auto-logout timeout.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      enabled: z.boolean().default(true),
      transport: z.enum(['USB_HID', 'SERIAL_COM', 'TCP_READER']).default('USB_HID'),
      portOrHost: z.string().min(2).max(120).default('USB0'),
      baudRate: z.number().int().min(1200).max(115200).optional(),
      uidTargetTag: z.string().optional(),
      cardPresentTag: z.string().optional(),
      autoLoginEnabled: z.boolean().default(true),
      autoLogoutOnRemoveSec: z.number().int().min(0).max(3600).default(30),
      cards: z
        .array(
          z.object({
            cardUid: z.string().regex(/^[A-Fa-f0-9:-]{4,32}$/, 'Card UID must be hex/colon/dash (4-32 chars)'),
            userName: z.string().min(1).max(64),
            userGroup: z.string().min(1).max(64),
            enabled: z.boolean().default(true),
          })
        )
        .default([]),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      enabled: true,
      transport: 'USB_HID',
      portOrHost: 'USB0',
      autoLoginEnabled: true,
      cards: [{ cardUid: '04A2B91C', userName: 'LineLead_01', userGroup: 'Operators', enabled: true }],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.uidTargetTag) {
        const t = getOwnTag(project, input.uidTargetTag);
        if (!t) throw new Error(`RFID uidTargetTag "${input.uidTargetTag}" does not exist.`);
        if (t.dataType !== 'STRING' && t.dataType !== 'UINT32' && t.dataType !== 'INT32') {
          throw new Error(`RFID uidTargetTag "${input.uidTargetTag}" must be STRING, UINT32, or INT32.`);
        }
      }
      if (input.cardPresentTag) {
        const t = getOwnTag(project, input.cardPresentTag);
        if (!t) throw new Error(`RFID cardPresentTag "${input.cardPresentTag}" does not exist.`);
        if (t.dataType !== 'BOOL') {
          throw new Error(`RFID cardPresentTag "${input.cardPresentTag}" must be BOOL.`);
        }
      }
      const knownGroups = new Set(project.security.userGroups.map((g) => g.groupName));
      for (const card of input.cards) {
        if (!knownGroups.has(card.userGroup)) {
          throw new Error(
            `RFID card "${card.cardUid}" references unknown User security group "${card.userGroup}". Known groups: ${[...knownGroups].join(', ')}`
          );
        }
      }
      project.rfid = {
        enabled: input.enabled,
        transport: input.transport,
        portOrHost: input.portOrHost,
        baudRate: input.baudRate,
        uidTargetTag: input.uidTargetTag,
        cardPresentTag: input.cardPresentTag,
        autoLoginEnabled: input.autoLoginEnabled,
        autoLogoutOnRemoveSec: input.autoLogoutOnRemoveSec,
        cards: input.cards,
      };
      store.saveProject(project);
      return { configured: true, rfid: project.rfid };
    },
  }),

  defineTool({
    name: 'haiwell_shape_library_manage',
    domain: 'hmi',
    haiwellFeature: 'Shape Library (Custom Vector/SVG & Multi-State Equipment Graphics)',
    safetyTier: 'design',
    description:
      'Register or list custom industrial equipment shapes in Haiwell Cloud Scada Shape library (pumps, valves, conveyors, switchgear, sensors) with strict SVG XSS sanitization (<script> and event handlers rejected).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['UPSERT', 'LIST']).default('UPSERT'),
      shape: z
        .object({
          id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
          name: z.string().min(2).max(100),
          category: z.enum(['PUMP', 'VALVE', 'TANK', 'MOTOR', 'CONVEYOR', 'SWITCHGEAR', 'SENSOR', 'CUSTOM']),
          format: z.enum(['SVG', 'PNG_REF', 'MULTI_STATE_VECTOR']).default('SVG'),
          width: z.number().int().min(16).max(1024).default(96),
          height: z.number().int().min(16).max(1024).default(96),
          stateCount: z.number().int().min(1).max(32).default(2),
          svgMarkup: z.string().max(50000).optional(),
          assetPath: z.string().max(260).optional(),
        })
        .optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      action: 'UPSERT',
      shape: {
        id: 'shp_breaker_iec',
        name: 'IEC Circuit Breaker',
        category: 'SWITCHGEAR',
        format: 'SVG',
        width: 64,
        height: 64,
        stateCount: 3,
        svgMarkup: '<svg viewBox="0 0 64 64"><rect x="12" y="12" width="40" height="40" fill="none" stroke="#334155" stroke-width="4"/></svg>',
      },
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      project.shapeLibrary = project.shapeLibrary ?? [];
      if (input.action === 'LIST') {
        return { projectId: project.id, shapes: project.shapeLibrary };
      }
      if (!input.shape) throw new Error('UPSERT requires shape object.');
      if (input.shape.svgMarkup) {
        const svgError = validateSafeSvgMarkup(input.shape.svgMarkup);
        if (svgError) {
          throw new Error(`SVG_SECURITY_REJECTED: ${svgError}`);
        }
      }
      const idx = project.shapeLibrary.findIndex((s) => s.id === input.shape!.id);
      if (idx >= 0) project.shapeLibrary[idx] = input.shape;
      else project.shapeLibrary.push(input.shape);
      store.saveProject(project);
      return { saved: true, shape: input.shape, totalShapes: project.shapeLibrary.length };
    },
  }),

  defineTool({
    name: 'haiwell_peripheral_configure',
    domain: 'operations',
    haiwellFeature: 'Peripheral Devices (Printers, Barcode/QR Scanners, USB/SD Storage, 4G Modem)',
    safetyTier: 'design',
    description:
      'Configure Haiwell Cloud Scada Peripheral hardware (ESC-POS/network thermal printers, USB/RS232 barcode/QR scanners bound to STRING Variables, USB/SD storage auto-backup, and 4G/serial modems).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      kind: z.enum(['PRINTER', 'BARCODE_SCANNER', 'USB_STORAGE', 'SD_CARD', 'MODEM_4G', 'SERIAL_PORT']),
      connection: z.enum(['USB', 'SERIAL_RS232', 'SERIAL_RS485', 'ETHERNET', 'INTERNAL_SLOT']),
      portOrAddress: z.string().min(1).max(120),
      baudRate: z.number().int().min(1200).max(115200).optional(),
      targetTagName: z.string().optional(),
      driverModel: z.string().max(80).optional(),
      autoBackupEnabled: z.boolean().optional(),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'per_label_printer',
      name: 'Packing Line Zebra Printer',
      kind: 'PRINTER',
      connection: 'ETHERNET',
      portOrAddress: '192.168.1.210:9100',
      driverModel: 'ZPL-II',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.targetTagName) {
        const tag = getOwnTag(project, input.targetTagName);
        if (!tag) throw new Error(`Peripheral targetTagName "${input.targetTagName}" does not exist.`);
        if (input.kind === 'BARCODE_SCANNER' && tag.dataType !== 'STRING') {
          throw new Error(`BARCODE_SCANNER targetTagName "${input.targetTagName}" must be STRING.`);
        }
      }
      const per = {
        id: input.id,
        name: input.name,
        kind: input.kind,
        connection: input.connection,
        portOrAddress: input.portOrAddress,
        baudRate: input.baudRate,
        targetTagName: input.targetTagName,
        driverModel: input.driverModel,
        autoBackupEnabled: input.autoBackupEnabled,
        enabled: input.enabled,
      };
      project.peripherals = project.peripherals ?? [];
      const idx = project.peripherals.findIndex((p) => p.id === per.id);
      if (idx >= 0) project.peripherals[idx] = per;
      else project.peripherals.push(per);
      store.saveProject(project);
      return { saved: true, peripheral: per, totalPeripherals: project.peripherals.length };
    },
  }),

  defineTool({
    name: 'haiwell_data_reporting_server_configure',
    domain: 'datalink',
    haiwellFeature: 'Data Reporting Server (Data Group Push to MES/ERP/Cloud with Offline Buffer)',
    safetyTier: 'design',
    description:
      'Configure Haiwell Cloud Scada Data reporting server to push one or more Data groups over HTTP REST, MQTT, SQL, or Custom TCP with SSRF host validation, TLS enforcement, and SQLite offline store-and-forward buffering.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      protocol: z.enum(['HTTP_REST', 'MQTT', 'SQL_DIRECT', 'CUSTOM_TCP']),
      endpointUrl: z.string().min(6).max(300),
      dataGroupIds: z.array(z.string().min(1)).min(1),
      reportMode: z.enum(['CYCLIC', 'ON_CHANGE', 'EVENT_TRIGGER']).default('CYCLIC'),
      intervalMs: z.number().int().min(500).max(86400000).default(30000),
      tlsRequired: z.boolean().default(true),
      offlineBufferEnabled: z.boolean().default(true),
      offlineBufferMaxRecords: z.number().int().min(100).max(1000000).default(50000),
      retryIntervalSec: z.number().int().min(5).max(3600).default(30),
      authMode: z.enum(['NONE', 'BEARER', 'BASIC', 'API_KEY']).default('BEARER'),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'drs_mes_cloud',
      name: 'MES Telemetry Reporting Server',
      protocol: 'HTTP_REST',
      endpointUrl: 'https://mes.example.com/api/v1/ingest',
      dataGroupIds: ['dg_chiller_telemetry'],
      tlsRequired: true,
      offlineBufferEnabled: true,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const knownGroups = new Set((project.dataGroups ?? []).map((dg) => dg.id));
      const missingGroups = input.dataGroupIds.filter((id) => !knownGroups.has(id));
      if (missingGroups.length > 0) {
        throw new Error(`Unknown Data group ID(s): ${missingGroups.join(', ')}. Create them via haiwell_datagroup_configure first.`);
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input.endpointUrl);
      } catch {
        throw new Error(`Invalid endpointUrl "${input.endpointUrl}".`);
      }
      if (isBlockedSsrfHost(parsedUrl.hostname, { blockLoopback: true })) {
        throw new Error(`SSRF_BLOCKED: Data reporting server host "${parsedUrl.hostname}" is blocked (loopback/metadata).`);
      }
      if (input.tlsRequired && input.protocol === 'HTTP_REST' && parsedUrl.protocol !== 'https:') {
        throw new Error('HTTP_REST Data reporting server with tlsRequired=true must use https://.');
      }
      if (input.tlsRequired && input.protocol === 'MQTT' && parsedUrl.protocol !== 'mqtts:') {
        throw new Error('MQTT Data reporting server with tlsRequired=true must use mqtts://.');
      }
      const cfg = {
        id: input.id,
        name: input.name,
        protocol: input.protocol,
        endpointUrl: input.endpointUrl,
        dataGroupIds: [...new Set(input.dataGroupIds)],
        reportMode: input.reportMode,
        intervalMs: input.intervalMs,
        tlsRequired: input.tlsRequired,
        offlineBufferEnabled: input.offlineBufferEnabled,
        offlineBufferMaxRecords: input.offlineBufferMaxRecords,
        retryIntervalSec: input.retryIntervalSec,
        authMode: input.authMode,
        enabled: input.enabled,
      };
      project.dataReportingServers = project.dataReportingServers ?? [];
      const idx = project.dataReportingServers.findIndex((s) => s.id === cfg.id);
      if (idx >= 0) project.dataReportingServers[idx] = cfg;
      else project.dataReportingServers.push(cfg);
      store.saveProject(project);
      return { saved: true, dataReportingServer: cfg };
    },
  }),

  defineTool({
    name: 'haiwell_cloud_monitor_configure',
    domain: 'datalink',
    haiwellFeature: 'Cloud Platform Data Monitor (Haiwell Cloud / HaiwellLink Remote Web & App)',
    safetyTier: 'design',
    description:
      'Configure Haiwell Cloud Scada Cloud platform data monitor: machine code, network project port (8888), Web/Mobile SCADA remote access, and exposed read/write Variables with RO and SIL3 remote-write safety guardrails.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      enabled: z.boolean().default(true),
      platform: z.enum(['HAIWELL_CLOUD', 'HAIWELL_PRIVATE_CLOUD', 'HAIWELL_LINK_LAN']).default('HAIWELL_CLOUD'),
      machineCode: z.string().min(4).max(64),
      networkProjectPort: z.number().int().min(1024).max(65535).default(8888),
      webScadaEnabled: z.boolean().default(true),
      mobileAppEnabled: z.boolean().default(true),
      remoteAlarmPushEnabled: z.boolean().default(true),
      monitoredTags: z
        .array(
          z.object({
            tagName: z.string().min(1),
            allowRemoteWrite: z.boolean().default(false),
            groupLabel: z.string().max(64).optional(),
          })
        )
        .default([]),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      enabled: true,
      platform: 'HAIWELL_CLOUD',
      machineCode: 'HW-B7H-8849201',
      networkProjectPort: 8888,
      monitoredTags: [{ tagName: 'Supply_Temp_C', allowRemoteWrite: false, groupLabel: 'Chiller' }],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      for (const m of input.monitoredTags) {
        const tag = getOwnTag(project, m.tagName);
        if (!tag) throw new Error(`Unknown monitored Variable "${m.tagName}".`);
        if (m.allowRemoteWrite && tag.access === 'RO') {
          throw new Error(`SAFETY_BLOCKED: Cannot enable cloud remote write on read-only Variable "${m.tagName}".`);
        }
        if (m.allowRemoteWrite && tag.safetyClass === 'SIL3') {
          throw new Error(`SAFETY_BLOCKED: Cannot expose SIL3 safety Variable "${m.tagName}" for remote cloud writes.`);
        }
      }
      project.cloudEnabled = input.enabled;
      project.networkProjectPort = input.networkProjectPort;
      project.cloudMonitor = {
        enabled: input.enabled,
        platform: input.platform,
        machineCode: input.machineCode,
        networkProjectPort: input.networkProjectPort,
        webScadaEnabled: input.webScadaEnabled,
        mobileAppEnabled: input.mobileAppEnabled,
        remoteAlarmPushEnabled: input.remoteAlarmPushEnabled,
        monitoredTags: input.monitoredTags,
      };
      store.saveProject(project);
      return { configured: true, cloudMonitor: project.cloudMonitor };
    },
  }),

  defineTool({
    name: 'haiwell_audio_configure',
    domain: 'operations',
    haiwellFeature: 'Audio Manager (WAV/MP3 Clips & Voice TTS Alarm Playback)',
    safetyTier: 'design',
    description:
      'Configure Haiwell Cloud Scada Audio module: register WAV/MP3 files or Voice TTS announcements bound to BOOL trigger Variables or ISA-18.2 alarm priorities with volume and repeat count.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      sourceType: z.enum(['WAV_FILE', 'MP3_FILE', 'VOICE_TTS']),
      filePathOrTtsText: z.string().min(1).max(300),
      volumePercent: z.number().int().min(0).max(100).default(85),
      repeatCount: z.number().int().min(1).max(20).default(2),
      triggerTag: z.string().optional(),
      alarmPriority: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
      enabled: z.boolean().default(true),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      id: 'aud_estop_voice',
      name: 'Emergency Stop Voice Alert',
      sourceType: 'VOICE_TTS',
      filePathOrTtsText: 'Attention: Emergency stop activated on chiller line.',
      volumePercent: 100,
      repeatCount: 3,
      alarmPriority: 1,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.triggerTag && !hasOwnTag(project, input.triggerTag)) {
        throw new Error(`Audio triggerTag "${input.triggerTag}" does not exist.`);
      }
      if (input.sourceType === 'WAV_FILE' && !/\.wav$/i.test(input.filePathOrTtsText)) {
        throw new Error(`WAV_FILE audio clip must end with .wav.`);
      }
      if (input.sourceType === 'MP3_FILE' && !/\.mp3$/i.test(input.filePathOrTtsText)) {
        throw new Error(`MP3_FILE audio clip must end with .mp3.`);
      }
      const clip = {
        id: input.id,
        name: input.name,
        sourceType: input.sourceType,
        filePathOrTtsText: input.filePathOrTtsText,
        volumePercent: input.volumePercent,
        repeatCount: input.repeatCount,
        triggerTag: input.triggerTag,
        alarmPriority: input.alarmPriority,
        enabled: input.enabled,
      };
      project.audioClips = project.audioClips ?? [];
      const idx = project.audioClips.findIndex((a) => a.id === clip.id);
      if (idx >= 0) project.audioClips[idx] = clip;
      else project.audioClips.push(clip);
      store.saveProject(project);
      return { saved: true, audioClip: clip, totalAudioClips: project.audioClips.length };
    },
  }),
];

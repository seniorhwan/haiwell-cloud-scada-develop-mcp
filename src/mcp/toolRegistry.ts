/**
 * Single-Source-of-Truth MCP Tool Registry Facade across 15 Haiwell Cloud SCADA Develop domains.
 *
 * Composes modular domain registries under `./tools/*` and exposes:
 * - Honest `executionMode` taxonomy (`LIVE_HARDWARE` | `FILE_COMPILER` | `OFFLINE_WORKSPACE`)
 * - Scoped profiles (`gateway` | `core` | `hmi` | `plc` | `iiot` | `all`)
 * - Deterministic token-pruned JSON Schema serialization & SHA-256 catalog fingerprinting
 * - Strict Zod v4 validation, idempotencyKey replay, and expectedRevision concurrency guards
 */

import crypto from 'node:crypto';
import { z } from 'zod';
import { buildProjectExportBundle, runProjectSafetyAudit } from './projectAuditAndExport';
import { HMI_TOOLS } from './tools/hmiTools';
import { IIOT_OPS_TOOLS } from './tools/iiotOpsTools';
import { LIVE_HARDWARE_TOOLS } from './tools/liveHardwareTools';
import { PROJECT_PLC_LOGIC_TOOLS } from './tools/projectPlcLogicTools';
import {
  DEFAULT_PROJECT_ID,
  EXECUTION_MODE_DESCRIPTIONS,
  getExecutionModeCounts,
  getToolExecutionMode,
  normalizeAgentArgs,
  type HaiwellToolDefinition,
} from './tools/shared';
import { defaultArtifactStore, type ArtifactStore } from './artifactStore';
import type { HaiwellProjectStore } from './projectStore';
import type { HaiwellDomain, ToolExecutionMode, ToolSafetyTier } from './types';

export {
  buildProjectExportBundle,
  EXECUTION_MODE_DESCRIPTIONS,
  getExecutionModeCounts,
  getToolExecutionMode,
  normalizeAgentArgs,
  runProjectSafetyAudit,
  type HaiwellToolDefinition,
};

export const HAIWELL_TOOLS: HaiwellToolDefinition[] = [
  ...PROJECT_PLC_LOGIC_TOOLS,
  ...HMI_TOOLS,
  ...IIOT_OPS_TOOLS,
  ...LIVE_HARDWARE_TOOLS,
];

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

const NON_IDEMPOTENT_TOOLS = new Set([
  'haiwell_project_create',
  'haiwell_project_import_hwdev',
  'haiwell_project_snapshot_rollback',
  'haiwell_entity_delete',
  'haiwell_tag_read_write',
  'haiwell_tag_batch_write',
  'haiwell_alarm_manage',
  'haiwell_recipe_manage',
  'haiwell_simulation_step',
  'haiwell_mqtt_exchange',
  'haiwell_opcua_browse_read_write',
  'haiwell_desktop_launch',
  'haiwell_desktop_new_project',
  'haiwell_desktop_deploy_hwexport',
  'haiwell_desktop_compile_hwrun',
  'haiwell_plc_live_write_gated',
  'haiwell_release_package_build',
]);

export function getToolAnnotations(tool: HaiwellToolDefinition): McpToolAnnotations {
  const isRead = tool.safetyTier === 'read';
  const isDestructive =
    tool.name === 'haiwell_entity_delete' ||
    tool.name === 'haiwell_project_snapshot_rollback' ||
    tool.safetyTier === 'control_guarded' ||
    tool.name === 'haiwell_mqtt_exchange' ||
    tool.name === 'haiwell_opcua_browse_read_write';
  const isIdempotent =
    isRead ||
    (!NON_IDEMPOTENT_TOOLS.has(tool.name) &&
      /(_upsert|_upsert_batch|_configure|_bind|_define|_save|_map|_policy|_solve|_library_manage|_design_audit)$/.test(
        tool.name
      ));
  const isOpenWorld =
    tool.name === 'haiwell_mqtt_exchange' ||
    tool.name === 'haiwell_webhook_configure' ||
    tool.name === 'haiwell_data_reporting_server_configure' ||
    tool.name === 'haiwell_cloud_transparent_tunnel' ||
    tool.name === 'haiwell_desktop_launch' ||
    tool.name === 'haiwell_desktop_new_project' ||
    tool.name === 'haiwell_desktop_deploy_hwexport' ||
    tool.name === 'haiwell_desktop_compile_hwrun' ||
    tool.name === 'haiwell_project_import_hwdev' ||
    tool.name === 'haiwell_hwdev_diff_plan' ||
    tool.name === 'haiwell_plc_live_probe' ||
    tool.name === 'haiwell_plc_loop_check' ||
    tool.name === 'haiwell_plc_live_write_gated';

  return {
    title: tool.haiwellFeature,
    readOnlyHint: isRead,
    destructiveHint: isDestructive,
    idempotentHint: isIdempotent,
    openWorldHint: isOpenWorld,
  };
}

export type ToolProfile = 'gateway' | 'all' | 'core' | 'hmi' | 'plc' | 'iiot';

const CORE_PROFILE_TOOLS = new Set([
  'haiwell_project_create',
  'haiwell_project_inspect',
  'haiwell_project_import_hwrun',
  'haiwell_project_import_hwdev',
  'haiwell_hwdev_diff_plan',
  'haiwell_project_snapshot_rollback',
  'haiwell_project_audit_safety',
  'haiwell_project_export',
  'haiwell_project_export_hwexport',
  'haiwell_project_export_pdf',
  'haiwell_release_package_build',
  'haiwell_device_add',
  'haiwell_plc_live_probe',
  'haiwell_plc_loop_check',
  'haiwell_tag_upsert_batch',
  'haiwell_tag_read_write',
  'haiwell_iec61131_validate',
  'haiwell_iec61131_pou_save',
  'haiwell_hmi_template_instantiate',
  'haiwell_hmi_screen_generate',
  'haiwell_hmi_pid_compile',
  'haiwell_hmi_spatial_verify',
  'haiwell_hmi_design_audit',
  'haiwell_hmi_screen_render_svg',
  'haiwell_alarm_configure',
  'haiwell_simulation_step',
  'haiwell_fat_suite_run',
]);

const PROFILE_DOMAINS: Record<Exclude<ToolProfile, 'gateway' | 'all' | 'core'>, Set<HaiwellDomain>> = {
  hmi: new Set(['project', 'tags', 'hmi', 'trends', 'recipes']),
  plc: new Set(['project', 'devices', 'tags', 'iec61131', 'scripts', 'simulation']),
  iiot: new Set(['project', 'tags', 'mqtt', 'opcua', 'datalink', 'alarms', 'security', 'operations']),
};

export function resolveToolProfile(raw?: string, fallback: ToolProfile = 'gateway'): ToolProfile {
  const norm = (raw ?? '').trim().toLowerCase();
  if (!norm) return fallback;
  if (norm === 'gateway' || norm === 'compact') return 'gateway';
  if (norm === 'all' || norm === 'core' || norm === 'hmi' || norm === 'plc' || norm === 'iiot') return norm;
  return fallback;
}

export function getToolsForProfile(profile: ToolProfile = 'all'): HaiwellToolDefinition[] {
  if (profile === 'all' || profile === 'gateway') return HAIWELL_TOOLS;
  if (profile === 'core') return HAIWELL_TOOLS.filter((t) => CORE_PROFILE_TOOLS.has(t.name));
  const domains = PROFILE_DOMAINS[profile];
  return HAIWELL_TOOLS.filter((t) => domains.has(t.domain));
}

/**
 * Strips redundant JSON Schema boilerplate ($schema, additionalProperties:false,
 * Number.MIN_SAFE_INTEGER/MAX_SAFE_INTEGER bounds from Zod v4 z.toJSONSchema)
 * and sorts keys deterministically to cut token overhead ~30% and maximize
 * prefix prompt-cache hit rates.
 */
export function pruneJsonSchemaForTokens(node: unknown): Record<string, unknown> {
  const prune = (val: unknown): unknown => {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(prune);
    const rec = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      const v = rec[key];
      if (v === undefined) continue;
      if (key === '$schema') continue;
      if (key === 'additionalProperties' && v === false) continue;
      if (key === 'minimum' && v === Number.MIN_SAFE_INTEGER) continue;
      if (key === 'maximum' && v === Number.MAX_SAFE_INTEGER) continue;
      if (key === 'description' && v === '') continue;
      out[key] = prune(v);
    }
    return out;
  };
  return prune(node) as Record<string, unknown>;
}

export function serializeToolCatalog(profile: ToolProfile = 'all') {
  const sorted = [...getToolsForProfile(profile)].sort((a, b) => a.name.localeCompare(b.name));
  return sorted.map((tool) => {
    const schema = pruneJsonSchemaForTokens(z.toJSONSchema(tool.inputSchema) as Record<string, unknown>);
    if (tool.safetyTier !== 'read' && schema && typeof schema.properties === 'object' && schema.properties !== null) {
      schema.properties = {
        ...(schema.properties as Record<string, unknown>),
        expectedRevision: { type: 'integer' },
        idempotencyKey: { type: 'string' },
      };
    }
    return {
      name: tool.name,
      domain: tool.domain,
      haiwellFeature: tool.haiwellFeature,
      safetyTier: tool.safetyTier,
      executionMode: tool.executionMode,
      description: tool.description,
      annotations: getToolAnnotations(tool),
      inputSchema: schema,
      sampleInput: tool.sampleInput,
    };
  });
}

/**
 * Deterministic SHA-256 fingerprint of tool definitions (names, descriptions,
 * annotations, JSON schemas) so enterprise MCP clients/gateways can pin definitions
 * and detect mid-session "rug-pull" tool-poisoning mutations.
 */
export function computeToolCatalogHash(profile: ToolProfile = 'all'): string {
  const canonical = serializeToolCatalog(profile).map((t) => ({
    name: t.name,
    description: t.description,
    annotations: t.annotations,
    inputSchema: t.inputSchema,
  }));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export interface InvokeToolResult {
  [key: string]: unknown;
  ok: boolean;
  tool: string;
  domain?: HaiwellDomain;
  safetyTier?: ToolSafetyTier;
  executionMode?: ToolExecutionMode;
  executionMs: number;
  idempotentReplay?: boolean;
  data?: unknown;
  error?: { code: string; message: string; issues?: unknown; remediationHint?: string };
}

const idempotencyCaches = new WeakMap<HaiwellProjectStore, Map<string, InvokeToolResult>>();

function getIdempotencyCache(store: HaiwellProjectStore): Map<string, InvokeToolResult> {
  let cache = idempotencyCaches.get(store);
  if (!cache) {
    cache = new Map<string, InvokeToolResult>();
    idempotencyCaches.set(store, cache);
  }
  return cache;
}

function stableJsonForHash(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJsonForHash(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonForHash(obj[k])}`).join(',')}}`;
}

function resolveTargetProjectId(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'haiwell_entity_delete' && args.entityType === 'project' && typeof args.entityId === 'string') {
    return args.entityId;
  }
  if (toolName === 'haiwell_project_create' && typeof args.id === 'string') {
    return args.id;
  }
  if (typeof args.projectId === 'string' && args.projectId.trim().length > 0) {
    return args.projectId.trim();
  }
  return DEFAULT_PROJECT_ID;
}

export async function invokeHaiwellTool(
  toolName: string,
  rawArgs: unknown,
  store: HaiwellProjectStore,
  artifactStore: ArtifactStore = defaultArtifactStore
): Promise<InvokeToolResult> {
  const start = performance.now();
  const tool = HAIWELL_TOOLS.find((t) => t.name === toolName);
  if (!tool) {
    const tokens = toolName
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((tk) => tk.length >= 2 && tk !== 'haiwell');
    const suggestions = HAIWELL_TOOLS.map((t) => {
      const lower = t.name.toLowerCase();
      let score = 0;
      for (const tk of tokens) {
        if (lower.includes(tk)) score += 1;
      }
      return { name: t.name, score };
    })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((s) => s.name);
    const remediationHint =
      suggestions.length > 0
        ? `Did you mean: ${suggestions.join(', ')}? Call tools/list to inspect all ${HAIWELL_TOOLS.length} tools.`
        : `Call tools/list to inspect all ${HAIWELL_TOOLS.length} available Haiwell MCP tools.`;
    return {
      ok: false,
      tool: toolName,
      executionMs: Number((performance.now() - start).toFixed(3)),
      error: {
        code: 'TOOL_NOT_FOUND',
        message: `Unknown MCP tool "${toolName}". Call tools/list to inspect all ${HAIWELL_TOOLS.length} Haiwell tools.`,
        remediationHint,
      },
    };
  }

  const normalizedArgs = normalizeAgentArgs(rawArgs);

  const idempotencyKey =
    typeof normalizedArgs.idempotencyKey === 'string' && normalizedArgs.idempotencyKey.trim().length > 0
      ? normalizedArgs.idempotencyKey.trim()
      : undefined;
  const expectedRevision =
    typeof normalizedArgs.expectedRevision === 'number' && Number.isInteger(normalizedArgs.expectedRevision)
      ? normalizedArgs.expectedRevision
      : undefined;

  const argsForSchema: Record<string, unknown> = { ...normalizedArgs };
  delete argsForSchema.idempotencyKey;
  delete argsForSchema.expectedRevision;

  const targetProjectIdPreview = resolveTargetProjectId(tool.name, argsForSchema);
  const argsSha256 = idempotencyKey
    ? crypto.createHash('sha256').update(stableJsonForHash(argsForSchema)).digest('hex').slice(0, 16)
    : '';
  const idempotencyCacheKey = idempotencyKey
    ? `${tool.name}:${targetProjectIdPreview}:${argsSha256}:${idempotencyKey}`
    : undefined;

  if (idempotencyCacheKey) {
    const cached = getIdempotencyCache(store).get(idempotencyCacheKey);
    if (cached) {
      return {
        ...cached,
        executionMs: Number((performance.now() - start).toFixed(3)),
        idempotentReplay: true,
      };
    }
  }

  const parsed = tool.inputSchema.safeParse(argsForSchema);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      path: i.path.join('.'),
      code: i.code,
      message: i.message,
    }));
    const failingPaths = Array.from(new Set(issues.map((i) => i.path || '(root)'))).slice(0, 5);
    const sampleKeys = Object.keys(tool.sampleInput ?? {});
    const remediationHint = `Fix invalid field(s): ${failingPaths.join(', ')}.${sampleKeys.length > 0 ? ` Valid top-level keys include: ${sampleKeys.join(', ')}.` : ''}`;
    return {
      ok: false,
      tool: tool.name,
      domain: tool.domain,
      safetyTier: tool.safetyTier,
      executionMode: tool.executionMode,
      executionMs: Number((performance.now() - start).toFixed(3)),
      error: {
        code: 'SCHEMA_VALIDATION_ERROR',
        message: 'Input payload failed strict Zod schema validation.',
        issues,
        remediationHint,
      },
    };
  }

  if (expectedRevision !== undefined && tool.safetyTier !== 'read') {
    const targetProjectId = resolveTargetProjectId(tool.name, parsed.data as Record<string, unknown>);
    try {
      const current = store.getProject(targetProjectId);
      if (current.revision !== expectedRevision) {
        return {
          ok: false,
          tool: tool.name,
          domain: tool.domain,
          safetyTier: tool.safetyTier,
          executionMode: tool.executionMode,
          executionMs: Number((performance.now() - start).toFixed(3)),
          error: {
            code: 'REVISION_CONFLICT',
            message: `Optimistic concurrency conflict on project "${targetProjectId}": expected revision ${expectedRevision}, actual revision is ${current.revision}. Re-read via haiwell_project_inspect before retrying.`,
          },
        };
      }
    } catch {
      // Let handler report project-not-found cleanly if project doesn't exist yet
    }
  }

  try {
    const data = await tool.handler(parsed.data, store, artifactStore);
    const result: InvokeToolResult = {
      ok: true,
      tool: tool.name,
      domain: tool.domain,
      safetyTier: tool.safetyTier,
      executionMode: tool.executionMode,
      executionMs: Number((performance.now() - start).toFixed(3)),
      data,
    };
    if (idempotencyCacheKey) {
      const cache = getIdempotencyCache(store);
      cache.set(idempotencyCacheKey, result);
      if (cache.size > 500) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey) cache.delete(oldestKey);
      }
    }
    return result;
  } catch (err) {
    return {
      ok: false,
      tool: tool.name,
      domain: tool.domain,
      safetyTier: tool.safetyTier,
      executionMode: tool.executionMode,
      executionMs: Number((performance.now() - start).toFixed(3)),
      error: {
        code: 'EXECUTION_ERROR',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

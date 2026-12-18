/**
 * Shared types, honest execution-mode taxonomy, Zod constants, and sanitization helpers
 * used across all domain tool modules.
 */

import { z } from 'zod';
import type { ArtifactStore } from '../artifactStore';
import type { HaiwellProjectStore } from '../projectStore';
import type {
  HaiwellDomain,
  HaiwellProject,
  TagDefinition,
  ToolExecutionMode,
  ToolSafetyTier,
} from '../types';

export const EXECUTION_MODE_DESCRIPTIONS: Record<ToolExecutionMode, string> = {
  LIVE_HARDWARE:
    'Directly communicates with physical PLCs over Modbus TCP or with a real Windows Haiwell Cloud SCADA Develop 3.50.x installation / encrypted .hwdev database.',
  FILE_COMPILER:
    'Deterministic offline compiler, importer, static analyzer, or visual/spatial auditor that produces or validates deployable industrial artifacts (.hwExport XML, .hwrun, SVGs, ES5 JS, NodeSet2 XML, UIA scripts, safety/FAT certificates).',
  OFFLINE_WORKSPACE:
    'Offline project AST authoring, in-memory SCADA configuration (tags, alarms, recipes, MQTT/OPC UA/Data-Link/operations metadata), and headless scan-cycle simulation.',
};

export const LIVE_HARDWARE_TOOL_NAMES = new Set<string>([
  'haiwell_plc_live_probe',
  'haiwell_plc_loop_check',
  'haiwell_plc_live_write_gated',
  'haiwell_project_import_hwdev',
  'haiwell_hwdev_diff_plan',
  'haiwell_desktop_inspect',
  'haiwell_desktop_launch',
  'haiwell_desktop_new_project',
  'haiwell_desktop_deploy_hwexport',
  'haiwell_desktop_compile_hwrun',
  'haiwell_approval_gate_manage',
]);

export const FILE_COMPILER_TOOL_NAMES = new Set<string>([
  'haiwell_project_export_hwexport',
  'haiwell_project_export_pdf',
  'haiwell_project_export',
  'haiwell_project_import_hwrun',
  'haiwell_project_audit_safety',
  'haiwell_release_package_build',
  'haiwell_device_validate_address',
  'haiwell_iec61131_validate',
  'haiwell_iec61131_transpile_js',
  'haiwell_script_validate',
  'haiwell_hmi_toolbox_catalog',
  'haiwell_hmi_template_instantiate',
  'haiwell_hmi_screen_generate',
  'haiwell_hmi_pid_compile',
  'haiwell_hmi_layout_solve',
  'haiwell_hmi_spatial_verify',
  'haiwell_hmi_design_audit',
  'haiwell_hmi_screen_render_svg',
  'haiwell_hmi_desktop_bridge_export',
  'haiwell_open_project_bridge_export',
  'haiwell_desktop_uia_calibrate',
  'haiwell_opcua_nodeset_map',
  'haiwell_fat_suite_run',
]);

export function getToolExecutionMode(toolName: string): ToolExecutionMode {
  if (LIVE_HARDWARE_TOOL_NAMES.has(toolName)) return 'LIVE_HARDWARE';
  if (FILE_COMPILER_TOOL_NAMES.has(toolName)) return 'FILE_COMPILER';
  return 'OFFLINE_WORKSPACE';
}

export function getExecutionModeCounts(
  tools: ReadonlyArray<{ executionMode: ToolExecutionMode }>
): Record<ToolExecutionMode, number> {
  const counts: Record<ToolExecutionMode, number> = {
    LIVE_HARDWARE: 0,
    FILE_COMPILER: 0,
    OFFLINE_WORKSPACE: 0,
  };
  for (const t of tools) {
    counts[t.executionMode] = (counts[t.executionMode] ?? 0) + 1;
  }
  return counts;
}

export interface HaiwellToolDefinition<TShape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  domain: HaiwellDomain;
  haiwellFeature: string;
  safetyTier: ToolSafetyTier;
  executionMode: ToolExecutionMode;
  description: string;
  inputSchema: z.ZodObject<TShape>;
  sampleInput: Record<string, unknown>;
  handler: (
    input: z.infer<z.ZodObject<TShape>>,
    store: HaiwellProjectStore,
    artifactStore?: ArtifactStore
  ) => Promise<unknown> | unknown;
}

export function defineTool<TShape extends z.ZodRawShape>(
  def: Omit<HaiwellToolDefinition<TShape>, 'executionMode'> & { executionMode?: ToolExecutionMode }
): HaiwellToolDefinition<z.ZodRawShape> {
  const withMode = {
    ...def,
    executionMode: def.executionMode ?? getToolExecutionMode(def.name),
  };
  return withMode as unknown as HaiwellToolDefinition<z.ZodRawShape>;
}

export const DEFAULT_PROJECT_ID = 'prj_chiller_plant_01';

export const PLC_PROTOCOLS = [
  'HAIWELL_PLC_TCP',
  'HAIWELL_PLC_RTU',
  'MODBUS_TCP',
  'MODBUS_RTU',
  'SIEMENS_S7_1200',
  'SIEMENS_S7_1500',
  'MITSUBISHI_MC_3E',
  'OMRON_FINS_TCP',
  'ALLEN_BRADLEY_EIP',
  'DELTA_DVP_MODBUS',
  'SCHNEIDER_MODBUS',
  'BACNET_IP',
  'OPC_UA_CLIENT',
  'MQTT_CLIENT',
] as const;

export const WIDGET_TYPES = [
  'NUMERIC_DISPLAY',
  'NUMERIC_INPUT',
  'BIT_BUTTON',
  'BIT_LAMP',
  'MULTI_STATE_INDICATOR',
  'BAR_GRAPH',
  'GAUGE',
  'TANK',
  'PUMP',
  'VALVE',
  'PIPELINE',
  'STATION',
  'CONVEYOR',
  'ACTUATOR',
  'GROUP_PANEL',
  'TREND_CHART',
  'ALARM_BANNER',
  'RECIPE_SELECTOR',
  'CAMERA_VIEW',
  'DATA_TABLE',
  'NAV_BAR',
  'LABEL',
  'FACEPLATE_INSTANCE',
] as const;

export const VISUAL_ROLES = [
  'DEFAULT',
  'PRIMARY_ACTION',
  'DANGER_ACTION',
  'WARNING_ACTION',
  'STATUS_READONLY',
  'KPI_HERO',
] as const;

export const THEME_IDS = ['ISA_101_LIGHT', 'CONTROL_ROOM_DARK', 'HIGH_CONTRAST_TOUCH'] as const;
export const INDUSTRY_DOMAINS = ['PROCESS_CONTINUOUS', 'DISCRETE_MANUFACTURING', 'HYBRID_BATCH_CPG'] as const;
export const SCREEN_LEVELS = ['L1_OVERVIEW', 'L2_AREA', 'L3_DETAIL', 'L4_DIAGNOSTICS'] as const;

export const WIDGET_PROPS_SCHEMA = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe(
    'Optional widget visual/runtime properties (e.g. theme: "dark"|"light_banner", color, labelColor, backgroundColor, fontSize, align: "left"|"center"|"right", bold, invertDisplay, active, customImageBase64, nativeSymbol, targetScreenName, targetWindowId).'
  );

export const SQL_RESERVED = new Set([
  'SELECT',
  'DROP',
  'DELETE',
  'INSERT',
  'UPDATE',
  'TABLE',
  'FROM',
  'WHERE',
  'UNION',
  'ORDER',
  'GROUP',
  'INDEX',
  'ALTER',
  'CREATE',
  'EXEC',
  'EXECUTE',
  'GRANT',
  'REVOKE',
  'TRUNCATE',
  'JOIN',
]);

export function validateCronExpression(cron: string): { valid: boolean; error?: string } {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return { valid: false, error: 'CRON must have exactly 5 fields: minute hour dom month dow.' };
  const bounds: [string, number, number][] = [
    ['minute', 0, 59],
    ['hour', 0, 23],
    ['day-of-month', 1, 31],
    ['month', 1, 12],
    ['day-of-week', 0, 7],
  ];
  for (let i = 0; i < 5; i++) {
    const field = parts[i];
    const [name, min, max] = bounds[i];
    for (const seg of field.split(',')) {
      const stepParts = seg.split('/');
      if (stepParts.length > 2) return { valid: false, error: `Invalid step in CRON ${name}: "${seg}".` };
      if (stepParts[1] !== undefined) {
        const step = Number(stepParts[1]);
        if (!Number.isInteger(step) || step < 1 || step > max) {
          return { valid: false, error: `Invalid step "${stepParts[1]}" in CRON ${name}.` };
        }
      }
      const rangeStr = stepParts[0];
      if (rangeStr === '*') continue;
      const rangeParts = rangeStr.split('-');
      if (rangeParts.length > 2) return { valid: false, error: `Invalid range "${rangeStr}" in CRON ${name}.` };
      for (const nStr of rangeParts) {
        if (!/^\d+$/.test(nStr)) return { valid: false, error: `Non-numeric token "${nStr}" in CRON ${name}.` };
        const n = Number(nStr);
        if (n < min || n > max) return { valid: false, error: `CRON ${name} value ${n} out of bounds [${min}..${max}].` };
      }
      if (rangeParts.length === 2 && Number(rangeParts[0]) > Number(rangeParts[1])) {
        return { valid: false, error: `CRON ${name} range start > end in "${rangeStr}".` };
      }
    }
  }
  return { valid: true };
}

export const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function escapeCsvCell(val: unknown, protectFormula = false): string {
  let s = val === undefined || val === null ? '' : String(val);
  if (protectFormula && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function getOwnTag(project: HaiwellProject, tagName: string): TagDefinition | undefined {
  return Object.prototype.hasOwnProperty.call(project.tags, tagName) ? project.tags[tagName] : undefined;
}

export function hasOwnTag(project: HaiwellProject, tagName: string): boolean {
  return Object.prototype.hasOwnProperty.call(project.tags, tagName);
}

function stripPrototypeKeysDeep(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(stripPrototypeKeysDeep);
  }
  if (val && typeof val === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      clean[k] = stripPrototypeKeysDeep(v);
    }
    return clean;
  }
  return val;
}

const LITERAL_STRING_ARG_KEYS = new Set([
  'code',
  'source',
  'description',
  'messageTemplate',
  'payloadTemplate',
  'projectName',
  'name',
  'label',
  'reason',
  'filePathOrTtsText',
  'lwtPayload',
  'value',
  'actionValue',
  'svgMarkup',
]);

/**
 * Safely normalizes common LLM client serialization quirks before strict Zod validation:
 * - Recursively strips prototype-pollution keys (__proto__, constructor, prototype)
 * - Converts explicit `null` on optional keys to `undefined`
 * - Parses stringified JSON arrays/objects when a client double-encodes complex arguments
 */
export function normalizeAgentArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return normalizeAgentArgs(parsed);
      }
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
    if (v === null) continue;
    if (typeof v === 'string' && !LITERAL_STRING_ARG_KEYS.has(k)) {
      const trimmed = v.trim();
      if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
        try {
          out[k] = stripPrototypeKeysDeep(JSON.parse(trimmed));
          continue;
        } catch {
          // Keep literal string (e.g., LD/FBD JSON source intentionally passed as string!)
        }
      }
    }
    out[k] = stripPrototypeKeysDeep(v);
  }
  if (out.source !== undefined && typeof out.source !== 'string') {
    out.source = JSON.stringify(out.source);
  }
  return out;
}

const SAFE_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'title', 'desc', 'symbol', 'use',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'lineargradient', 'radialgradient', 'stop',
  'clippath', 'mask', 'marker', 'pattern', 'filter',
  'fegaussianblur', 'feoffset', 'feblend', 'fedropshadow', 'fecolormatrix',
]);

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);?/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&colon;?/gi, ':')
    .replace(/&tab;?/gi, '\t')
    .replace(/&newline;?/gi, '\n')
    .replace(/&lt;?/gi, '<')
    .replace(/&gt;?/gi, '>')
    .replace(/&quot;?/gi, '"')
    .replace(/&apos;?/gi, "'")
    .replace(/&amp;?/gi, '&');
}

export function validateSafeSvgMarkup(svg: string): string | null {
  if (/<!(?:DOCTYPE|ENTITY|\[CDATA\[)/i.test(svg) || /<\?xml-stylesheet\b/i.test(svg)) {
    return 'SVG markup cannot contain DOCTYPE, ENTITY, CDATA, or xml-stylesheet directives.';
  }
  const stripped = svg.replace(/<!--[\s\S]*?-->/g, '');
  const tagRegex = /<\s*\/?\s*([a-zA-Z_][a-zA-Z0-9_:-]*)([^>]*)>/g;
  let match: RegExpExecArray | null;
  let sawSvgRoot = false;
  while ((match = tagRegex.exec(stripped)) !== null) {
    const rawTag = match[1];
    const attrsRaw = match[2] ?? '';
    const localTag = (rawTag.includes(':') ? rawTag.split(':').pop()! : rawTag).toLowerCase();
    if (localTag === 'svg') sawSvgRoot = true;
    if (!SAFE_SVG_TAGS.has(localTag)) {
      return `Disallowed SVG/XML element <${rawTag}> (only static vector graphics elements are permitted).`;
    }
    const attrRegex = /([a-zA-Z_][a-zA-Z0-9_:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRegex.exec(attrsRaw)) !== null) {
      const attrNameRaw = attrMatch[1];
      const attrName = (attrNameRaw.includes(':') ? attrNameRaw.split(':').pop()! : attrNameRaw).toLowerCase();
      const attrValRaw = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      const decodedVal = decodeXmlEntities(attrValRaw);
      const compactVal = decodedVal.replace(/[\u0000-\u0020]+/g, '').toLowerCase();

      if (attrName.startsWith('on')) {
        return `Inline event handler attribute "${attrNameRaw}" is forbidden in SVG markup.`;
      }
      if (attrName === 'style') {
        return 'Inline style attributes are forbidden in SVG shapes; use explicit SVG presentation attributes (fill, stroke, opacity).';
      }
      if (attrName === 'href' || attrName === 'src' || attrName === 'from' || attrName === 'to' || attrName === 'values') {
        if (
          compactVal.includes('javascript:') ||
          compactVal.includes('vbscript:') ||
          compactVal.includes('data:') ||
          (attrName === 'href' && !/^#[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(decodedVal.trim()))
        ) {
          return `Forbidden URI/reference in attribute "${attrNameRaw}" (only local #id fragment references are allowed).`;
        }
      }
      if (compactVal.includes('javascript:') || compactVal.includes('vbscript:') || compactVal.includes('data:text/html')) {
        return `Attribute "${attrNameRaw}" contains a forbidden script URI scheme.`;
      }
    }
  }
  if (!sawSvgRoot) {
    return 'SVG markup must contain a valid <svg> root element.';
  }
  return null;
}

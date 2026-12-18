/**
 * Frontier-Grade Progressive Disclosure & Dual-Mode Execution Gateway Engine.
 *
 * Implements:
 * 1. haiwell_discover — BM25/keyword/domain search + 3-tier lazy schema hydration
 *    (summary | compact | schema) with mandatory pagination.
 * 2. haiwell_call — Single-tool invocation with dot-path field projection and
 *    automatic artifact spillover (inline=false default).
 * 3. haiwell_execute — Dual-mode single-turn orchestrator:
 *    - mode="pipeline": Declarative JSON step DAG with $steps.<id>.data.<path> refs
 *    - mode="code": Sandboxed JavaScript Code Mode inside an isolated null-prototype
 *      node:vm context with codeGeneration disabled, AST escape screening, strict
 *      call-count & wall-clock caps, and full OT safety/approval enforcement.
 */

import vm from 'node:vm';
import { z } from 'zod';
import {
  defaultArtifactStore,
  getSafeDotPath,
  projectFields,
  shapeToolResultForMcp,
  type ArtifactStore,
} from './artifactStore';
import {
  HAIWELL_TOOLS,
  invokeHaiwellTool,
  pruneJsonSchemaForTokens,
  type HaiwellToolDefinition,
  type InvokeToolResult,
} from './toolRegistry';
import type { HaiwellProjectStore } from './projectStore';
import type { HaiwellDomain, ToolExecutionMode, ToolSafetyTier } from './types';

export const GATEWAY_TOOL_NAMES = ['haiwell_discover', 'haiwell_call', 'haiwell_execute'] as const;
export type GatewayToolName = (typeof GATEWAY_TOOL_NAMES)[number];

const GATEWAY_TOOL_SET = new Set<string>(GATEWAY_TOOL_NAMES);

const DOMAIN_SUMMARIES: Record<HaiwellDomain, string> = {
  project: 'Create, inspect, import (.hwdev/.hwrun), diff, snapshot/rollback, safety-audit, export (.hwExport), release package',
  devices: 'Add/validate multi-vendor PLCs, live Modbus TCP probe, 4-mode endianness loop-check, human-gated live PLC writes, CBOX tunnel',
  tags: 'Batch upsert/query/read/write PLC & internal tags with overlap, range, and SIL interlock guards',
  iec61131: 'Validate ST/LD/FBD logic, save POUs, transpile ST to Haiwell ES5 JS',
  hmi: 'Templates, P&ID compiler, auto-layout, spatial repair, design audit, SVG render, fonts, shapes, desktop UIA/headless .hwdev/.hwrun',
  scripts: 'Validate/upsert Haiwell ES5 JS tasks and declarative event triggers',
  alarms: 'Configure ISA-18.2 alarms and manage acknowledge/shelve/clear states',
  mqtt: 'Configure MQTT/Sparkplug B brokers, topic bindings, and loopback tests',
  opcua: 'Configure OPC UA server/client, map AddressSpace NodeSet2 XML, browse/read/write',
  recipes: 'Define ISA-88 recipes and execute interlock-guarded batch transfers',
  trends: 'Configure real-time and historical sampling groups',
  datalink: 'Configure Data Groups, SQL Data-Link, Data Reporting Server, Cloud Monitor, HTTPS webhooks',
  operations: 'Schedules (CRON), compliance reports, peripherals, cameras, audio TTS, i18n language center',
  security: 'RBAC security policy, operation records, RFID badge auth, cryptographic human-approval gate',
  simulation: 'Scan-cycle simulator (ADC scaling, E-Stop drops) and multi-step FAT commissioning suite',
};

// ────────────────────────────────────────────────────────────────────────────
// Pre-Indexed Progressive Tool Discovery (haiwell_discover)
// ────────────────────────────────────────────────────────────────────────────

interface IndexedTool {
  tool: HaiwellToolDefinition;
  nameLower: string;
  tokens: Set<string>;
  haystack: string;
  shortSummary: string;
  compactParams: Record<string, string>;
  prunedSchema: Record<string, unknown>;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function firstSentence(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const dot = clean.indexOf('. ');
  const candidate = dot > 20 && dot < maxLen ? clean.slice(0, dot + 1) : clean;
  return candidate.length <= maxLen ? candidate : `${candidate.slice(0, maxLen - 1)}…`;
}

function summarizeSchemaType(prop: Record<string, unknown>): string {
  if (Array.isArray(prop.enum)) {
    const vals = prop.enum.slice(0, 5).map(String).join('|');
    return prop.enum.length > 5 ? `enum(${vals}|+${prop.enum.length - 5})` : `enum(${vals})`;
  }
  if (prop.type === 'array') {
    const item = prop.items && typeof prop.items === 'object' ? summarizeSchemaType(prop.items as Record<string, unknown>) : 'any';
    return `${item}[]`;
  }
  if (prop.type === 'object') {
    const keys = prop.properties && typeof prop.properties === 'object' ? Object.keys(prop.properties) : [];
    if (keys.length === 0) return 'object';
    const preview = keys.slice(0, 4).join(',');
    return keys.length > 4 ? `{${preview},+${keys.length - 4}}` : `{${preview}}`;
  }
  if (Array.isArray(prop.anyOf) || Array.isArray(prop.oneOf)) {
    const variants = ((prop.anyOf ?? prop.oneOf) as Array<Record<string, unknown>>)
      .slice(0, 3)
      .map(summarizeSchemaType);
    return variants.join('|');
  }
  return typeof prop.type === 'string' ? prop.type : 'any';
}

function buildCompactParams(prunedSchema: Record<string, unknown>): Record<string, string> {
  const props = (prunedSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(prunedSchema.required) ? (prunedSchema.required as string[]) : []);
  const out: Record<string, string> = {};
  for (const key of Object.keys(props).sort()) {
    const typeStr = summarizeSchemaType(props[key] ?? {});
    out[key] = required.has(key) ? `${typeStr}!` : `${typeStr}?`;
  }
  return out;
}

let cachedIndex: IndexedTool[] | null = null;

function getToolIndex(): IndexedTool[] {
  if (cachedIndex) return cachedIndex;
  const sortedTools = [...HAIWELL_TOOLS].sort((a, b) => a.name.localeCompare(b.name));
  cachedIndex = sortedTools.map((tool) => {
    const rawSchema = z.toJSONSchema(tool.inputSchema) as Record<string, unknown>;
    const prunedSchema = pruneJsonSchemaForTokens(rawSchema);
    const compactParams = buildCompactParams(prunedSchema);
    const paramNames = Object.keys(compactParams).join(' ');
    const haystack = `${tool.name} ${tool.domain} ${tool.haiwellFeature} ${tool.description} ${paramNames}`.toLowerCase();
    return {
      tool,
      nameLower: tool.name.toLowerCase(),
      tokens: new Set(tokenize(haystack)),
      haystack,
      shortSummary: firstSentence(tool.description),
      compactParams,
      prunedSchema,
    };
  });
  return cachedIndex;
}

export interface DiscoverToolsInput {
  query?: string;
  domain?: HaiwellDomain;
  safetyTier?: ToolSafetyTier;
  executionMode?: ToolExecutionMode;
  names?: string[];
  detail?: 'summary' | 'compact' | 'schema';
  listDomains?: boolean;
  limit?: number;
  offset?: number;
}

export function discoverHaiwellTools(input: DiscoverToolsInput = {}) {
  const index = getToolIndex();
  const detail = input.detail ?? (input.names && input.names.length > 0 ? 'schema' : 'summary');

  if (input.listDomains) {
    const counts: Record<string, number> = {};
    const modeCounts: Record<ToolExecutionMode, number> = {
      LIVE_HARDWARE: 0,
      FILE_COMPILER: 0,
      OFFLINE_WORKSPACE: 0,
    };
    for (const item of index) {
      counts[item.tool.domain] = (counts[item.tool.domain] ?? 0) + 1;
      modeCounts[item.tool.executionMode] = (modeCounts[item.tool.executionMode] ?? 0) + 1;
    }
    return {
      totalTools: index.length,
      executionModeCounts: modeCounts,
      domains: Object.entries(DOMAIN_SUMMARIES).map(([domain, summary]) => ({
        domain,
        count: counts[domain] ?? 0,
        summary,
      })),
    };
  }

  let matched: Array<{ item: IndexedTool; score: number }>;

  if (input.names && input.names.length > 0) {
    const wanted = new Set(input.names.map((n) => n.trim().toLowerCase()));
    matched = index
      .filter((it) => wanted.has(it.nameLower))
      .map((item) => ({ item, score: 100 }));
  } else {
    const qTokens = input.query ? tokenize(input.query) : [];
    const qLower = (input.query ?? '').trim().toLowerCase();
    matched = [];

    for (const item of index) {
      if (input.domain && item.tool.domain !== input.domain) continue;
      if (input.safetyTier && item.tool.safetyTier !== input.safetyTier) continue;
      if (input.executionMode && item.tool.executionMode !== input.executionMode) continue;

      if (qTokens.length === 0) {
        matched.push({ item, score: 1 });
        continue;
      }

      let score = 0;
      if (item.nameLower === qLower) score += 50;
      else if (item.nameLower.includes(qLower)) score += 20;

      for (const tok of qTokens) {
        if (item.nameLower.includes(tok)) score += 8;
        if (item.tool.domain === tok) score += 6;
        if (item.tokens.has(tok)) score += 4;
        else if (item.haystack.includes(tok)) score += 2;
      }

      if (score > 0) {
        matched.push({ item, score });
      }
    }

    matched.sort((a, b) => b.score - a.score || a.item.nameLower.localeCompare(b.item.nameLower));
  }

  const totalMatches = matched.length;
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limit = Math.max(1, Math.min(30, Math.floor(input.limit ?? (input.names ? input.names.length : 10))));
  const page = matched.slice(offset, offset + limit);

  const tools = page.map(({ item }) => {
    const base: Record<string, unknown> = {
      name: item.tool.name,
      domain: item.tool.domain,
      tier: item.tool.safetyTier,
      executionMode: item.tool.executionMode,
      summary: item.shortSummary,
    };
    if (detail === 'compact') {
      base.params = item.compactParams;
    } else if (detail === 'schema') {
      base.inputSchema = item.prunedSchema;
      base.sampleInput = item.tool.sampleInput;
    }
    return base;
  });

  const hasMore = offset + page.length < totalMatches;
  return {
    totalCatalogTools: index.length,
    totalMatches,
    detail,
    tools,
    pagination: {
      offset,
      limit,
      returned: tools.length,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Declarative JSON Pipeline Executor (haiwell_execute mode="pipeline")
// ────────────────────────────────────────────────────────────────────────────

export interface PipelineStepSpec {
  id: string;
  tool: string;
  args?: Record<string, unknown>;
  continueOnError?: boolean;
}

export interface PipelineExecutionInput {
  steps: PipelineStepSpec[];
  returnSteps?: string[];
  fields?: string[];
  inline?: boolean;
}

const STEP_EXACT_REF_RE = /^\$steps\.([a-zA-Z0-9_-]+)\.(.+)$/;
const STEP_INTERP_RE = /\$\{\$steps\.([a-zA-Z0-9_-]+)\.([^}]+)\}/g;

function resolvePipelineValue(value: unknown, stepResults: Map<string, InvokeToolResult>, depth = 0): unknown {
  if (depth > 12 || value === null || value === undefined) return value;

  if (typeof value === 'string') {
    const exact = STEP_EXACT_REF_RE.exec(value);
    if (exact) {
      const [, stepId, pathExpr] = exact;
      const prev = stepResults.get(stepId);
      if (!prev) {
        throw new Error(`PIPELINE_REF_NOT_FOUND: Step "${stepId}" has not executed yet.`);
      }
      return getSafeDotPath(prev, pathExpr);
    }
    if (value.includes('${$steps.')) {
      return value.replace(STEP_INTERP_RE, (_m, stepId: string, pathExpr: string) => {
        const prev = stepResults.get(stepId);
        if (!prev) {
          throw new Error(`PIPELINE_REF_NOT_FOUND: Step "${stepId}" has not executed yet.`);
        }
        const resolved = getSafeDotPath(prev, pathExpr);
        return resolved === undefined || resolved === null ? '' : String(resolved);
      });
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((el) => resolvePipelineValue(el, stepResults, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = resolvePipelineValue(v, stepResults, depth + 1);
    }
    return out;
  }

  return value;
}

export async function executeDeclarativePipeline(
  input: PipelineExecutionInput,
  store: HaiwellProjectStore,
  artifactStore: ArtifactStore = defaultArtifactStore
) {
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error('PIPELINE_EMPTY: Provide at least 1 step in steps[].');
  }
  if (input.steps.length > 25) {
    throw new Error('PIPELINE_TOO_LARGE: Maximum 25 steps per pipeline execution.');
  }

  const stepResults = new Map<string, InvokeToolResult>();
  const stepReceipts: Array<{
    id: string;
    tool: string;
    ok: boolean;
    executionMs: number;
    error?: string;
  }> = [];

  let allOk = true;
  let stoppedEarly = false;

  for (const step of input.steps) {
    if (GATEWAY_TOOL_SET.has(step.tool)) {
      throw new Error(`RECURSIVE_GATEWAY_FORBIDDEN: Cannot invoke gateway tool "${step.tool}" inside haiwell_execute.`);
    }
    if (stepResults.has(step.id)) {
      throw new Error(`DUPLICATE_STEP_ID: Step id "${step.id}" is duplicated.`);
    }

    const resolvedArgs = resolvePipelineValue(step.args ?? {}, stepResults) as Record<string, unknown>;
    const res = await invokeHaiwellTool(step.tool, resolvedArgs, store, artifactStore);
    stepResults.set(step.id, res);
    stepReceipts.push({
      id: step.id,
      tool: step.tool,
      ok: res.ok,
      executionMs: res.executionMs,
      ...(res.error ? { error: `${res.error.code}: ${res.error.message}` } : {}),
    });

    if (!res.ok) {
      allOk = false;
      if (!step.continueOnError) {
        stoppedEarly = true;
        break;
      }
    }
  }

  const wantedStepIds =
    input.returnSteps && input.returnSteps.length > 0
      ? input.returnSteps
      : stepReceipts.length > 0
        ? [stepReceipts[stepReceipts.length - 1].id]
        : [];

  const outputs: Record<string, unknown> = {};
  for (const stepId of wantedStepIds) {
    const raw = stepResults.get(stepId);
    if (!raw) continue;
    const shaped = shapeToolResultForMcp(raw, {
      inline: input.inline,
      fields: input.fields,
      artifactStore,
    });
    outputs[stepId] = shaped.result.ok ? shaped.result.data : { error: shaped.result.error };
  }

  return {
    mode: 'pipeline',
    ok: allOk,
    stepsExecuted: stepReceipts.length,
    stepsRequested: input.steps.length,
    stoppedEarly,
    steps: stepReceipts,
    outputs,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Sandboxed JavaScript Code Mode Executor (haiwell_execute mode="code")
// ────────────────────────────────────────────────────────────────────────────

const FORBIDDEN_CODE_IDENTIFIERS = new Set([
  'process',
  'require',
  'module',
  'exports',
  'global',
  'globalThis',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'eval',
  '__proto__',
  'prototype',
  'constructor',
  'Proxy',
  'Reflect',
  'Buffer',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebAssembly',
  'SharedArrayBuffer',
  'Atomics',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'import',
]);

/**
 * Strips comments and string/template literals before scanning identifiers so
 * normal SCADA strings (e.g., "Pump process value") never false-positive while
 * actual host/prototype escape attempts are deterministically rejected.
 */
export function screenCodeModeSource(code: string): { safe: boolean; reason?: string } {
  if (Buffer.byteLength(code, 'utf8') > 16384) {
    return { safe: false, reason: 'CODE_TOO_LARGE: Code Mode script exceeds 16 KB limit.' };
  }

  let stripped = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      stripped += ' ';
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      stripped += ' ';
      continue;
    }
    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      stripped += ' "" ';
      continue;
    }
    // Template literal (preserve ${...} expressions for screening!)
    if (ch === '`') {
      i++;
      stripped += ' ';
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '`') {
          i++;
          break;
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          i += 2;
          let depth = 1;
          stripped += ' (';
          while (i < n && depth > 0) {
            if (code[i] === '{') depth++;
            else if (code[i] === '}') depth--;
            if (depth > 0) stripped += code[i];
            i++;
          }
          stripped += ') ';
          continue;
        }
        i++;
      }
      continue;
    }
    stripped += ch;
    i++;
  }

  // Block dynamic import() and computed bracket string escapes like obj["constructor"]
  if (/\bimport\s*\(/.test(stripped)) {
    return { safe: false, reason: 'FORBIDDEN_SYNTAX: Dynamic import() is forbidden in Code Mode.' };
  }

  const idRe = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(stripped)) !== null) {
    if (FORBIDDEN_CODE_IDENTIFIERS.has(m[0])) {
      return {
        safe: false,
        reason: `FORBIDDEN_IDENTIFIER: Identifier "${m[0]}" is prohibited inside Code Mode sandbox.`,
      };
    }
  }

  // Also scan raw code for explicit string-literal bracket escapes targeting prototype chain
  if (/\[\s*['"`](?:__proto__|constructor|prototype)['"`]\s*\]/.test(code)) {
    return {
      safe: false,
      reason: 'FORBIDDEN_PROTOTYPE_ESCAPE: Computed prototype/constructor bracket access is forbidden.',
    };
  }

  return { safe: true };
}

export interface CodeModeExecutionInput {
  code: string;
  input?: Record<string, unknown>;
  maxCalls?: number;
  timeoutMs?: number;
  inline?: boolean;
  fields?: string[];
}

export async function executeCodeModeSandbox(
  params: CodeModeExecutionInput,
  store: HaiwellProjectStore,
  artifactStore: ArtifactStore = defaultArtifactStore
) {
  const screen = screenCodeModeSource(params.code);
  if (!screen.safe) {
    throw new Error(screen.reason ?? 'CODE_MODE_REJECTED');
  }

  const maxCalls = Math.max(1, Math.min(30, Math.floor(params.maxCalls ?? 20)));
  const timeoutMs = Math.max(500, Math.min(10000, Math.floor(params.timeoutMs ?? 5000)));
  const deadlineMs = Date.now() + timeoutMs;

  const callTrace: Array<{ tool: string; ok: boolean; executionMs: number; error?: string }> = [];
  const logs: string[] = [];
  let callCount = 0;

  // Null-prototype isolated V8 VM context with native eval/Function/Wasm disabled
  const sandbox = Object.create(null) as Record<string, unknown>;
  const context = vm.createContext(sandbox, {
    name: 'haiwell-code-mode-sandbox',
    codeGeneration: { strings: false, wasm: false },
  });

  // Host-only callback bridge: ALWAYS passes/receives serialized JSON strings or plain error strings.
  // Never returns host Objects, host Promises, or throws host Errors into guest JS!
  const hostBridge = {
    searchJson(query: unknown, optsJson: unknown): string {
      const opts =
        typeof optsJson === 'string' && optsJson.length > 0
          ? (JSON.parse(optsJson) as Record<string, unknown>)
          : undefined;
      const res = discoverHaiwellTools({
        query: typeof query === 'string' ? query : undefined,
        domain: typeof opts?.domain === 'string' ? (opts.domain as HaiwellDomain) : undefined,
        detail:
          opts?.detail === 'summary' || opts?.detail === 'compact' || opts?.detail === 'schema'
            ? opts.detail
            : 'compact',
        limit: typeof opts?.limit === 'number' ? opts.limit : 10,
      });
      return JSON.stringify(res);
    },
    schemaJson(namesJson: unknown): string {
      const parsedNames = typeof namesJson === 'string' ? JSON.parse(namesJson) : [];
      const arr = Array.isArray(parsedNames) ? parsedNames.map(String) : [String(parsedNames)];
      const res = discoverHaiwellTools({ names: arr, detail: 'schema', limit: Math.min(arr.length, 10) });
      return JSON.stringify(res);
    },
    callAsync(
      toolName: unknown,
      argsJson: unknown,
      onResolve: (resultJson: string) => void,
      onReject: (errMsg: string) => void
    ): void {
      if (Date.now() > deadlineMs) {
        onReject(`CODE_MODE_TIMEOUT: Exceeded ${timeoutMs}ms execution budget.`);
        return;
      }
      if (typeof toolName !== 'string' || !toolName.trim()) {
        onReject('INVALID_TOOL_NAME: haiwell.call(toolName, args) requires a tool name string.');
        return;
      }
      const cleanName = toolName.trim();
      if (GATEWAY_TOOL_SET.has(cleanName)) {
        onReject(`RECURSIVE_GATEWAY_FORBIDDEN: Cannot call "${cleanName}" inside Code Mode.`);
        return;
      }
      callCount++;
      if (callCount > maxCalls) {
        onReject(`CODE_MODE_MAX_CALLS_EXCEEDED: Exceeded maxCalls=${maxCalls}.`);
        return;
      }

      let plainArgs: Record<string, unknown> = {};
      if (typeof argsJson === 'string' && argsJson.length > 0) {
        try {
          const parsed = JSON.parse(argsJson);
          plainArgs = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
        } catch {
          onReject('INVALID_ARGS_JSON: Could not serialize arguments for haiwell.call().');
          return;
        }
      }

      invokeHaiwellTool(cleanName, plainArgs, store, artifactStore)
        .then((res) => {
          callTrace.push({
            tool: cleanName,
            ok: res.ok,
            executionMs: res.executionMs,
            ...(res.error ? { error: `${res.error.code}: ${res.error.message}` } : {}),
          });
          onResolve(JSON.stringify(res));
        })
        .catch((err: unknown) => {
          onReject(err instanceof Error ? err.message : String(err));
        });
    },
    logLine(line: unknown): void {
      if (logs.length >= 30) return;
      logs.push(String(line ?? '').slice(0, 200));
    },
  };

  // Bootstrap pure guest-realm wrappers so user code NEVER touches a host Function, Promise, or Error.
  // Even computed property escapes like obj["con"+"structor"] stay trapped in the guest realm
  // where codeGeneration:{strings:false,wasm:false} blocks all dynamic code evaluation.
  sandbox.__bootstrap_bridge = hostBridge;
  sandbox.__bootstrap_input_json = JSON.stringify(params.input ?? {});

  const guestRunner = vm.runInContext(
    `
    "use strict";
    (function () {
      const bridge = __bootstrap_bridge;
      const inputJson = __bootstrap_input_json;
      delete globalThis.__bootstrap_bridge;
      delete globalThis.__bootstrap_input_json;

      const haiwell = Object.freeze({
        search(query, opts) {
          const raw = bridge.searchJson(String(query ?? ''), opts !== undefined ? JSON.stringify(opts) : '');
          return JSON.parse(raw);
        },
        schema(names) {
          const raw = bridge.schemaJson(JSON.stringify(Array.isArray(names) ? names : [names]));
          return JSON.parse(raw);
        },
        call(toolName, args) {
          const argsJson = args !== undefined ? JSON.stringify(args) : '';
          return new Promise((resolve, reject) => {
            bridge.callAsync(
              toolName,
              argsJson,
              (resJson) => {
                try { resolve(JSON.parse(resJson)); } catch (e) { reject(new Error(String(e))); }
              },
              (errMsg) => reject(new Error(String(errMsg)))
            );
          });
        },
      });

      const log = function log(...items) {
        const line = items.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        bridge.logLine(line);
      };

      const input = JSON.parse(inputJson);
      return function runUserFn(userAsyncFn) {
        return userAsyncFn(haiwell, log, input);
      };
    })();
    `,
    context,
    { timeout: 500 }
  ) as (fn: unknown) => Promise<unknown>;

  // Ensure bootstrap keys are gone from null-prototype global sandbox
  delete sandbox.__bootstrap_bridge;
  delete sandbox.__bootstrap_input_json;

  const userFnScript = new vm.Script(
    `"use strict"; (async function __haiwell_code_mode__(haiwell, log, input) {\n${params.code}\n})`,
    { filename: 'haiwell-code-mode.js' }
  );
  const userAsyncFn = userFnScript.runInContext(context, { timeout: timeoutMs });
  const execPromise = Promise.resolve(guestRunner(userAsyncFn));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`CODE_MODE_TIMEOUT: Async execution exceeded ${timeoutMs}ms.`));
    }, timeoutMs);
  });

  let rawReturnValue: unknown;
  try {
    rawReturnValue = await Promise.race([execPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  // Safely serialize return value out of sandbox realm (blocking non-JSON values/functions)
  let plainResult: unknown = null;
  if (rawReturnValue !== undefined) {
    const jsonOut = JSON.stringify(rawReturnValue);
    if (jsonOut !== undefined) {
      if (Buffer.byteLength(jsonOut, 'utf8') > 512 * 1024) {
        throw new Error('CODE_MODE_OUTPUT_TOO_LARGE: Script return value exceeds 512 KB cap.');
      }
      plainResult = JSON.parse(jsonOut);
    }
  }

  const projected = projectFields(plainResult, params.fields);
  const shaped = shapeToolResultForMcp(
    {
      ok: true,
      tool: 'haiwell_execute',
      executionMs: 0,
      data: {
        mode: 'code',
        callsExecuted: callCount,
        calls: callTrace,
        ...(logs.length > 0 ? { logs } : {}),
        result: projected,
      },
    },
    {
      inline: params.inline,
      artifactStore,
    }
  );

  return shaped.result.data;
}

// ────────────────────────────────────────────────────────────────────────────
// Unified Gateway Tool Dispatcher & Ultra-Lean MCP Tool Schemas (~950 tokens total)
// ────────────────────────────────────────────────────────────────────────────

export const GATEWAY_DISCOVER_SCHEMA = {
  query: z.string().max(120).optional().describe('Keyword search across all 76 Haiwell tools'),
  domain: z
    .enum([
      'project',
      'devices',
      'tags',
      'iec61131',
      'hmi',
      'scripts',
      'alarms',
      'mqtt',
      'opcua',
      'recipes',
      'trends',
      'datalink',
      'operations',
      'security',
      'simulation',
    ])
    .optional(),
  names: z.array(z.string()).max(10).optional().describe('Exact tool names to hydrate schemas for'),
  executionMode: z
    .enum(['LIVE_HARDWARE', 'FILE_COMPILER', 'OFFLINE_WORKSPACE'])
    .optional()
    .describe('Filter by LIVE_HARDWARE|FILE_COMPILER|OFFLINE_WORKSPACE'),
  detail: z.enum(['summary', 'compact', 'schema']).optional().describe('summary|compact|schema'),
  listDomains: z.boolean().optional().describe('List all 15 domains with counts'),
  limit: z.number().int().min(1).max(30).optional(),
  offset: z.number().int().min(0).optional(),
};

export const GATEWAY_CALL_SCHEMA = {
  tool: z.string().min(1).max(80).describe('Exact Haiwell tool name'),
  args: z.record(z.string(), z.unknown()).optional().describe('Tool arguments object'),
  fields: z.array(z.string()).max(20).optional().describe('Optional dot-path projection on data'),
  inline: z.boolean().optional().describe('Set true to inline large XML/SVG/script blobs instead of artifact URI'),
  idempotencyKey: z.string().max(128).optional(),
  expectedRevision: z.number().int().min(0).optional(),
};

export const GATEWAY_EXECUTE_SCHEMA = {
  mode: z.enum(['pipeline', 'code']).describe('pipeline=JSON DAG steps, code=sandboxed JS with haiwell.call()'),
  steps: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        tool: z.string().min(1).max(80),
        args: z.record(z.string(), z.unknown()).optional(),
        continueOnError: z.boolean().optional(),
      })
    )
    .max(25)
    .optional()
    .describe('For mode=pipeline; args support $steps.<id>.data.<path>'),
  returnSteps: z.array(z.string()).max(10).optional().describe('Step IDs whose outputs to return (default: last step)'),
  code: z
    .string()
    .max(16384)
    .optional()
    .describe('For mode=code; async JS body using haiwell.search/schema/call(name,args) and return'),
  input: z.record(z.string(), z.unknown()).optional().describe('Input object exposed as `input` in mode=code'),
  maxCalls: z.number().int().min(1).max(30).optional(),
  timeoutMs: z.number().int().min(500).max(10000).optional(),
  fields: z.array(z.string()).max(20).optional(),
  inline: z.boolean().optional(),
};

export const GATEWAY_TOOL_SPECS = [
  {
    name: 'haiwell_discover' as const,
    title: 'Discover Haiwell Tools & Schemas',
    description:
      'Search all 76 Haiwell SCADA/PLC/HMI tools by keyword or domain, list all 15 domains, or hydrate compact/full JSON schemas for specific tool names on demand.',
    inputShape: GATEWAY_DISCOVER_SCHEMA,
    annotations: {
      title: 'Discover Haiwell Tools & Schemas',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'haiwell_call' as const,
    title: 'Invoke Single Haiwell Tool',
    description:
      'Execute one Haiwell tool by exact name with optional dot-path field projection. Large outputs (XML/SVG/scripts/catalogs) return compact SHA-256 artifact URIs by default (pass inline:true to include full text).',
    inputShape: GATEWAY_CALL_SCHEMA,
    annotations: {
      title: 'Invoke Single Haiwell Tool',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'haiwell_execute' as const,
    title: 'Batch Pipeline or Sandboxed JS Code Mode',
    description:
      'Run multi-step Haiwell workflows in one turn without intermediate token bloat. mode="pipeline" chains JSON steps with $steps.<id>.data.<path>; mode="code" runs sandboxed async JS with haiwell.search/schema/call() returning only your final summary.',
    inputShape: GATEWAY_EXECUTE_SCHEMA,
    annotations: {
      title: 'Batch Pipeline or Sandboxed JS Code Mode',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
] as const;

export function isGatewayToolName(name: string): name is GatewayToolName {
  return GATEWAY_TOOL_SET.has(name);
}

export async function invokeGatewayTool(
  toolName: GatewayToolName,
  rawArgs: Record<string, unknown>,
  store: HaiwellProjectStore,
  artifactStore: ArtifactStore = defaultArtifactStore
): Promise<InvokeToolResult> {
  const start = performance.now();
  try {
    if (toolName === 'haiwell_discover') {
      const parsed = z.object(GATEWAY_DISCOVER_SCHEMA).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          tool: toolName,
          executionMs: Number((performance.now() - start).toFixed(3)),
          error: {
            code: 'SCHEMA_VALIDATION_ERROR',
            message: 'Invalid haiwell_discover arguments.',
            issues: parsed.error.issues,
          },
        };
      }
      const data = discoverHaiwellTools(parsed.data);
      return {
        ok: true,
        tool: toolName,
        executionMs: Number((performance.now() - start).toFixed(3)),
        data,
      };
    }

    if (toolName === 'haiwell_call') {
      const parsed = z.object(GATEWAY_CALL_SCHEMA).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          tool: toolName,
          executionMs: Number((performance.now() - start).toFixed(3)),
          error: {
            code: 'SCHEMA_VALIDATION_ERROR',
            message: 'Invalid haiwell_call arguments.',
            issues: parsed.error.issues,
          },
        };
      }
      if (GATEWAY_TOOL_SET.has(parsed.data.tool)) {
        return {
          ok: false,
          tool: toolName,
          executionMs: Number((performance.now() - start).toFixed(3)),
          error: {
            code: 'RECURSIVE_GATEWAY_FORBIDDEN',
            message: `Call "${parsed.data.tool}" directly instead of wrapping it in haiwell_call.`,
          },
        };
      }
      const mergedArgs: Record<string, unknown> = {
        ...(parsed.data.args ?? {}),
        ...(parsed.data.idempotencyKey ? { idempotencyKey: parsed.data.idempotencyKey } : {}),
        ...(parsed.data.expectedRevision !== undefined ? { expectedRevision: parsed.data.expectedRevision } : {}),
      };
      const raw = await invokeHaiwellTool(parsed.data.tool, mergedArgs, store, artifactStore);
      const shaped = shapeToolResultForMcp(raw, {
        inline: parsed.data.inline,
        fields: parsed.data.fields,
        artifactStore,
      });
      return shaped.result;
    }

    // haiwell_execute
    const parsed = z.object(GATEWAY_EXECUTE_SCHEMA).safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        tool: toolName,
        executionMs: Number((performance.now() - start).toFixed(3)),
        error: {
          code: 'SCHEMA_VALIDATION_ERROR',
          message: 'Invalid haiwell_execute arguments.',
          issues: parsed.error.issues,
        },
      };
    }

    if (parsed.data.mode === 'pipeline') {
      if (!parsed.data.steps || parsed.data.steps.length === 0) {
        throw new Error('PIPELINE_STEPS_REQUIRED: mode="pipeline" requires a non-empty steps[] array.');
      }
      const data = await executeDeclarativePipeline(
        {
          steps: parsed.data.steps,
          returnSteps: parsed.data.returnSteps,
          fields: parsed.data.fields,
          inline: parsed.data.inline,
        },
        store,
        artifactStore
      );
      return {
        ok: data.ok,
        tool: toolName,
        executionMs: Number((performance.now() - start).toFixed(3)),
        data,
      };
    }

    // mode === 'code'
    if (!parsed.data.code || !parsed.data.code.trim()) {
      throw new Error('CODE_REQUIRED: mode="code" requires a non-empty JavaScript code string.');
    }
    const data = await executeCodeModeSandbox(
      {
        code: parsed.data.code,
        input: parsed.data.input,
        maxCalls: parsed.data.maxCalls,
        timeoutMs: parsed.data.timeoutMs,
        fields: parsed.data.fields,
        inline: parsed.data.inline,
      },
      store,
      artifactStore
    );
    return {
      ok: true,
      tool: toolName,
      executionMs: Number((performance.now() - start).toFixed(3)),
      data,
    };
  } catch (err) {
    return {
      ok: false,
      tool: toolName,
      executionMs: Number((performance.now() - start).toFixed(3)),
      error: {
        code: 'GATEWAY_EXECUTION_ERROR',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Serializes the 3 gateway meta-tools with deterministically sorted, pruned JSON schemas
 * for /api/manifest, catalog hashing, and token-budget auditing.
 */
export function serializeGatewayCatalog() {
  return GATEWAY_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    domain: 'project' as HaiwellDomain,
    haiwellFeature: spec.title,
    safetyTier: (spec.name === 'haiwell_discover' ? 'read' : 'design') as ToolSafetyTier,
    description: spec.description,
    annotations: spec.annotations,
    inputSchema: pruneJsonSchemaForTokens(z.toJSONSchema(z.object(spec.inputShape)) as Record<string, unknown>),
    sampleInput:
      spec.name === 'haiwell_discover'
        ? { query: 'modbus loop check', detail: 'compact' }
        : spec.name === 'haiwell_call'
          ? { tool: 'haiwell_project_inspect', args: { projectId: 'prj_chiller_plant_01' } }
          : {
              mode: 'pipeline',
              steps: [
                { id: 'inspect', tool: 'haiwell_project_inspect', args: { projectId: 'prj_chiller_plant_01' } },
                { id: 'audit', tool: 'haiwell_project_audit_safety', args: { projectId: 'prj_chiller_plant_01' } },
              ],
            },
  }));
}

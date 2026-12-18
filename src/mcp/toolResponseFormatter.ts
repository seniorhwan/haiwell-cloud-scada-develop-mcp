/**
 * Dual-Format MCP Tool Response Formatter (2026-07-28 Ergonomics).
 *
 * Emits:
 * 1. `content[0].text`: concise, deterministic human/LLM-readable summary with
 *    key metrics, spilled artifact URIs, and actionable `ToolError` recovery hints.
 * 2. `structuredContent`: complete typed JSON payload for programmatic consumers.
 * 3. Optional `_meta.ui` pointer for inline MCP Apps visual previews.
 */

export interface ToolResultEnvelope {
  ok: boolean;
  tool?: string;
  executionMs?: number;
  executionMode?: string;
  data?: unknown;
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
    hint?: string;
  };
  [key: string]: unknown;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function collectArtifactUris(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || out.length >= 5) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectArtifactUris(item, out, depth + 1);
    return out;
  }
  const obj = asRecord(value);
  if (!obj) return out;
  if (obj._artifact === true && (typeof obj.resourceUri === 'string' || typeof obj.uri === 'string')) {
    const uri = typeof obj.resourceUri === 'string' ? obj.resourceUri : String(obj.uri);
    const bytes = typeof obj.bytes === 'number' ? ` (${obj.bytes} B)` : '';
    out.push(`${uri}${bytes}`);
    return out;
  }
  for (const v of Object.values(obj)) {
    collectArtifactUris(v, out, depth + 1);
  }
  return out;
}

export function buildActionableErrorHint(code?: string, toolName?: string, message?: string): string {
  const msg = message ?? '';
  switch (code) {
    case 'TOOL_NOT_FOUND':
    case 'UNKNOWN_TOOL':
      return 'Use haiwell_discover(query) to find exact registered tool names.';
    case 'SCHEMA_VALIDATION_ERROR':
    case 'VALIDATION_ERROR':
      return toolName
        ? `Hydrate the exact schema via haiwell_discover(names: ["${toolName}"], detail: "schema") and fix invalid fields.`
        : 'Check parameter types and required fields via haiwell_discover(detail: "schema").';
    case 'REVISION_CONFLICT':
      return 'Fetch the latest project revision via haiwell_project_get and retry with updated expectedRevision.';
    case 'RECURSIVE_GATEWAY_FORBIDDEN':
      return 'Call concrete Haiwell domain tool names inside haiwell_call / haiwell_execute rather than nesting gateway meta-tools.';
    case 'HOST_NOT_ALLOWLISTED':
      return 'Add the target PLC IPv4/CIDR to HAIWELL_LIVE_PLC_ALLOWLIST before probing or writing live hardware.';
    case 'APPROVAL_REQUIRED':
    case 'HUMAN_APPROVAL_REQUIRED':
    case 'HUMAN_APPROVAL_FAILED':
      return 'Approve the pending challenge out-of-band via POST /api/approvals/:challengeId/approve, then retry with the single-use approvalToken.';
    case 'SAFETY_OVERRIDE_REQUIRED':
    case 'RELEASE_GATE_FAILED':
      return 'Run haiwell_project_audit_safety and haiwell_project_run_fat until deploymentReady=true before deploying.';
    case 'TOOL_NOT_IN_PROFILE':
      return 'Switch to --profile=all or call through the default gateway tools (haiwell_discover / haiwell_call).';
    case 'EXECUTION_ERROR':
    case 'GATEWAY_EXECUTION_ERROR': {
      if (msg.includes('ALLOWLIST') || msg.includes('not allowlisted')) {
        return 'Add the target PLC IPv4/CIDR to HAIWELL_LIVE_PLC_ALLOWLIST before probing or writing live hardware.';
      }
      if (msg.includes('HUMAN_APPROVAL') || msg.includes('CHALLENGE_')) {
        return 'Inspect GET /api/approvals/:challengeId and approve out-of-band via POST /api/approvals/:challengeId/approve before retrying.';
      }
      if (msg.includes('RELEASE_GATE_FAILED')) {
        return 'Run haiwell_project_audit_safety and haiwell_project_run_fat until deploymentReady=true before proposing hardware deployment.';
      }
      return 'Inspect structuredContent.error for details or run haiwell_project_audit_safety to diagnose project state.';
    }
    default:
      return 'Inspect structuredContent.error for details or run haiwell_project_audit_safety to diagnose project state.';
  }
}

export function formatToolSummaryText(result: ToolResultEnvelope): string {
  const toolLabel = result.tool ? `${result.tool}` : 'haiwell_tool';
  const modeTag = result.executionMode ? ` [${result.executionMode}]` : '';
  const timing = typeof result.executionMs === 'number' ? ` (${result.executionMs.toFixed(1)}ms)` : '';

  if (!result.ok) {
    const code = result.error?.code ?? 'TOOL_ERROR';
    const msg = result.error?.message ?? 'Tool execution failed.';
    const hint = result.error?.hint ?? buildActionableErrorHint(code, result.tool, msg);
    return `ERROR [${code}] ${toolLabel}${modeTag}: ${msg}\nNext step: ${hint}`;
  }

  const lines: string[] = [`OK ${toolLabel}${modeTag}${timing}`];
  const data = asRecord(result.data);

  if (data) {
    const highlights: string[] = [];
    const scalarKeys = [
      'projectId',
      'screenId',
      'screenName',
      'status',
      'deploymentReady',
      'valid',
      'passed',
      'totalTools',
      'totalMatches',
      'count',
      'upsertedCount',
      'stepsExecuted',
      'revision',
      'challengeId',
      'fileName',
      'pageCount',
      'bytes',
      'downloadUrl',
      'projectPdfUrl',
      'savedPath',
    ];
    for (const key of scalarKeys) {
      const val = data[key];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        highlights.push(`${key}=${String(val)}`);
      }
    }
    if (Array.isArray(data.tools)) {
      const names = data.tools
        .slice(0, 8)
        .map((t) => {
          const rec = asRecord(t);
          return typeof rec?.name === 'string' ? rec.name : '';
        })
        .filter(Boolean);
      highlights.push(`tools=[${names.join(', ')}${data.tools.length > 8 ? ', ...' : ''}]`);
    }
    if (Array.isArray(data.findings)) {
      highlights.push(`findings=${data.findings.length}`);
    }
    if (Array.isArray(data.diagnostics)) {
      highlights.push(`diagnostics=${data.diagnostics.length}`);
    }
    if (highlights.length > 0) {
      lines.push(highlights.join(' | '));
    }
    if (typeof data.summary === 'string' && data.summary.trim()) {
      lines.push(data.summary.trim().slice(0, 240));
    }
  } else if (typeof result.data === 'string' && result.data.trim()) {
    lines.push(result.data.trim().slice(0, 240));
  }

  const artifacts = collectArtifactUris(result.data);
  if (artifacts.length > 0) {
    lines.push(`Artifacts: ${artifacts.join(', ')}`);
  }

  return lines.join('\n');
}

export function buildMcpToolResponse(
  result: ToolResultEnvelope,
  options: { uiMeta?: Record<string, unknown> } = {}
) {
  const summaryText = formatToolSummaryText(result);
  return {
    isError: !result.ok,
    structuredContent: result,
    content: [
      {
        type: 'text' as const,
        text: summaryText,
      },
    ],
    ...(options.uiMeta ? { _meta: options.uiMeta } : {}),
  };
}

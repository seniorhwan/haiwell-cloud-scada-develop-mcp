/**
 * Dual-Spec MCP Protocol Adapter (2026-07-28 Stateless + 2025-03-26 Legacy).
 *
 * Implements the core 2026-07-28 specification primitives cleanly without breaking
 * existing 2025-03-26 clients:
 * - `server/discover` stateless capability discovery with public caching metadata
 * - Per-request `_meta` negotiation (`io.modelcontextprotocol/protocolVersion`,
 *   `clientInfo`, `clientCapabilities`)
 * - `resultType` ("complete" | "inputRequired") and `_meta['io.modelcontextprotocol/serverInfo']`
 * - Multi-Round-Trip Requests (MRTR) elicitation:
 *   - Form mode (`mode: "form"`) strictly for non-sensitive industrial parameters
 *   - URL mode (`mode: "url"`) strictly for out-of-band OT human approval challenges
 * - MCP Apps extension advertisement (`io.modelcontextprotocol/ui`)
 */

import { HMI_PREVIEW_APP_URI } from './hmiPreviewApp';
import { SERVER_VERSION } from './version';
import { HAIWELL_TOOLS, type ToolProfile } from './toolRegistry';
import { getExecutionModeCounts } from './tools/shared';

export const MCP_LATEST_VERSION = '2026-07-28' as const;
export const MCP_LEGACY_VERSION = '2025-03-26' as const;
export const MCP_SUPPORTED_VERSIONS = [MCP_LATEST_VERSION, MCP_LEGACY_VERSION] as const;

export type SupportedMcpProtocolVersion = (typeof MCP_SUPPORTED_VERSIONS)[number];

export const MCP_META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const MCP_META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const MCP_META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const MCP_META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
export const MCP_META_INPUT_RESPONSES = 'io.modelcontextprotocol/inputResponses';
export const MCP_EXT_UI = 'io.modelcontextprotocol/ui';

export const VISUAL_HMI_TOOL_NAMES = new Set<string>([
  'haiwell_hmi_screen_render_svg',
  'haiwell_hmi_template_instantiate',
  'haiwell_hmi_screen_generate',
  'haiwell_hmi_pid_compile',
  'haiwell_hmi_layout_solve',
]);

export interface ElicitationResponseEntry {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export interface McpRequestContext {
  protocolVersion: SupportedMcpProtocolVersion;
  is2026: boolean;
  clientInfo?: { name?: string; version?: string };
  clientCapabilities: Record<string, unknown>;
  supportsFormElicitation: boolean;
  supportsUrlElicitation: boolean;
  supportsMcpApps: boolean;
  inputResponses: Record<string, ElicitationResponseEntry>;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function resolveProtocolVersion(
  metaVersion?: unknown,
  headerVersion?: unknown
): SupportedMcpProtocolVersion {
  const candidates = [metaVersion, headerVersion]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === MCP_LATEST_VERSION) return MCP_LATEST_VERSION;
    if (candidate === MCP_LEGACY_VERSION) return MCP_LEGACY_VERSION;
  }
  return MCP_LEGACY_VERSION;
}

export function extractMcpRequestContext(
  rpcMessage: unknown,
  headerProtocolVersion?: string | string[]
): McpRequestContext {
  const msg = asRecord(rpcMessage);
  const params = asRecord(msg?.params);
  const meta = asRecord(params?._meta);
  const hdr = Array.isArray(headerProtocolVersion) ? headerProtocolVersion[0] : headerProtocolVersion;

  const isDiscoverMethod = msg?.method === 'server/discover';
  const metaVersion = meta?.[MCP_META_PROTOCOL_VERSION];
  const protocolVersion: SupportedMcpProtocolVersion = isDiscoverMethod
    ? MCP_LATEST_VERSION
    : resolveProtocolVersion(metaVersion, hdr);

  const clientInfoRaw = asRecord(meta?.[MCP_META_CLIENT_INFO]);
  const clientInfo = clientInfoRaw
    ? {
        name: typeof clientInfoRaw.name === 'string' ? clientInfoRaw.name : undefined,
        version: typeof clientInfoRaw.version === 'string' ? clientInfoRaw.version : undefined,
      }
    : undefined;

  const clientCapabilities = asRecord(meta?.[MCP_META_CLIENT_CAPABILITIES]) ?? {};
  const elicitationCap = asRecord(clientCapabilities.elicitation);
  let supportsFormElicitation = false;
  let supportsUrlElicitation = false;
  if (elicitationCap) {
    const keys = Object.keys(elicitationCap);
    // Per 2026-07-28 spec: empty `{}` is equivalent to `{ form: {} }`
    supportsFormElicitation = keys.length === 0 || Boolean(asRecord(elicitationCap.form) ?? elicitationCap.form === true);
    supportsUrlElicitation = Boolean(asRecord(elicitationCap.url) ?? elicitationCap.url === true);
  }

  const extensions = asRecord(clientCapabilities.extensions);
  const supportsMcpApps = Boolean(extensions && MCP_EXT_UI in extensions);

  const rawResponses =
    asRecord(params?.inputResponses) ?? asRecord(meta?.[MCP_META_INPUT_RESPONSES]) ?? {};
  const inputResponses: Record<string, ElicitationResponseEntry> = {};
  for (const [key, val] of Object.entries(rawResponses)) {
    const entry = asRecord(val);
    if (!entry) continue;
    const action = entry.action;
    if (action === 'accept' || action === 'decline' || action === 'cancel') {
      inputResponses[key] = {
        action,
        content: asRecord(entry.content),
      };
    }
  }

  return {
    protocolVersion,
    is2026: protocolVersion === MCP_LATEST_VERSION,
    clientInfo,
    clientCapabilities,
    supportsFormElicitation,
    supportsUrlElicitation,
    supportsMcpApps,
    inputResponses,
  };
}

export function buildServerInfoMeta() {
  return {
    [MCP_META_SERVER_INFO]: {
      name: 'haiwell-cloud-scada-mcp',
      version: SERVER_VERSION,
    },
  };
}

export function buildServerDiscoverResult(profile: ToolProfile, instructions: string) {
  return {
    resultType: 'complete' as const,
    supportedVersions: [...MCP_SUPPORTED_VERSIONS],
    capabilities: {
      tools: {},
      resources: {},
      prompts: {},
      extensions: {
        [MCP_EXT_UI]: {
          mimeTypes: ['text/html;profile=mcp-app'],
        },
      },
    },
    _meta: {
      ...buildServerInfoMeta(),
      'io.haiwell/profile': profile,
      'io.haiwell/executionModes': getExecutionModeCounts(HAIWELL_TOOLS),
    },
    instructions,
    ttlMs: 3_600_000,
    cacheScope: 'public' as const,
  };
}

export function decorate2026JsonRpcResponse<T>(
  payload: T,
  protocolVersion: SupportedMcpProtocolVersion
): T {
  if (protocolVersion !== MCP_LATEST_VERSION) return payload;
  if (Array.isArray(payload)) {
    return payload.map((item) => decorate2026JsonRpcResponse(item, protocolVersion)) as unknown as T;
  }
  const obj = asRecord(payload);
  if (!obj || !('result' in obj)) return payload;
  const result = asRecord(obj.result);
  if (!result) return payload;

  const existingMeta = asRecord(result._meta) ?? {};
  const negotiatedPatch =
    typeof result.protocolVersion === 'string'
      ? { protocolVersion: MCP_LATEST_VERSION }
      : {};
  return {
    ...obj,
    result: {
      resultType: typeof result.resultType === 'string' ? result.resultType : 'complete',
      ...result,
      ...negotiatedPatch,
      _meta: {
        ...buildServerInfoMeta(),
        ...existingMeta,
      },
    },
  } as T;
}

export interface ElicitationInputRequest {
  method: 'elicitation/create';
  params:
    | {
        mode: 'form';
        message: string;
        requestedSchema: {
          type: 'object';
          properties: Record<string, Record<string, unknown>>;
          required?: string[];
        };
      }
    | {
        mode: 'url';
        message: string;
        elicitationId: string;
        url: string;
      };
}

export interface InputRequiredResult {
  resultType: 'inputRequired';
  inputRequests: Record<string, ElicitationInputRequest>;
  _meta: Record<string, unknown>;
}

export interface PreCallElicitationOutcome {
  action: 'proceed' | 'elicit' | 'cancelled';
  mergedArgs: Record<string, unknown>;
  inputRequiredResult?: InputRequiredResult;
  cancelMessage?: string;
}

/**
 * Stateless MRTR Form Elicitation for non-sensitive industrial parameters.
 * Strictly NEVER collects passwords, API keys, or approval secrets via form mode.
 */
export function evaluatePreCallElicitation(
  rpcToolName: string,
  rawArgs: Record<string, unknown>,
  ctx: McpRequestContext
): PreCallElicitationOutcome {
  if (!ctx.supportsFormElicitation) {
    return { action: 'proceed', mergedArgs: rawArgs };
  }

  // Unwrap gateway `haiwell_call` so form elicitation works identically in gateway & direct modes
  // Note: haiwell_call's schema uses `args` (also accept legacy `arguments` alias defensively).
  const isGatewayCall = rpcToolName === 'haiwell_call';
  const targetTool = isGatewayCall && typeof rawArgs.tool === 'string' ? rawArgs.tool : rpcToolName;
  const targetArgs: Record<string, unknown> = isGatewayCall
    ? { ...(asRecord(rawArgs.args) ?? asRecord(rawArgs.arguments) ?? {}) }
    : { ...rawArgs };

  const applyMerged = (updated: Record<string, unknown>): Record<string, unknown> => {
    if (!isGatewayCall) return updated;
    const next: Record<string, unknown> = { ...rawArgs, args: updated };
    delete next.arguments;
    return next;
  };

  // 1. Live Modbus TCP probe missing target PLC IP/host or startAddress
  if (targetTool === 'haiwell_plc_live_probe') {
    const existingHost = typeof targetArgs.host === 'string' ? targetArgs.host.trim() : '';
    const hasStartAddr = typeof targetArgs.startAddress === 'number';
    if (!existingHost || !hasStartAddr) {
      const resp = ctx.inputResponses['haiwell_plc_target'];
      if (resp) {
        if (resp.action !== 'accept') {
          return {
            action: 'cancelled',
            mergedArgs: rawArgs,
            cancelMessage: 'Live PLC probe cancelled by operator.',
          };
        }
        const content = resp.content ?? {};
        const merged: Record<string, unknown> = {
          ...targetArgs,
          ...(typeof content.host === 'string' && content.host.trim() ? { host: content.host.trim() } : {}),
          ...(typeof content.port === 'number' ? { port: content.port } : {}),
          ...(typeof content.unitId === 'number' ? { unitId: content.unitId } : {}),
          ...(typeof content.functionCode === 'number' ? { functionCode: content.functionCode } : {}),
          ...(typeof content.startAddress === 'number' ? { startAddress: content.startAddress } : {}),
          ...(typeof content.quantity === 'number' ? { quantity: content.quantity } : {}),
        };
        if (typeof merged.host === 'string' && merged.host.trim() && typeof merged.startAddress === 'number') {
          return { action: 'proceed', mergedArgs: applyMerged(merged) };
        }
      }
      return {
        action: 'elicit',
        mergedArgs: rawArgs,
        inputRequiredResult: {
          resultType: 'inputRequired',
          inputRequests: {
            haiwell_plc_target: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message:
                  'Enter the allowlisted PLC Modbus TCP target settings to probe (read-only).',
                requestedSchema: {
                  type: 'object',
                  properties: {
                    host: {
                      type: 'string',
                      title: 'PLC IPv4 Address',
                      description: 'Target PLC IPv4 host listed in HAIWELL_LIVE_PLC_ALLOWLIST (e.g. 192.168.1.50).',
                      minLength: 7,
                      maxLength: 64,
                    },
                    port: {
                      type: 'integer',
                      title: 'Modbus TCP Port',
                      description: 'Standard Modbus TCP port (default 502).',
                      minimum: 1,
                      maximum: 65535,
                      default: 502,
                    },
                    unitId: {
                      type: 'integer',
                      title: 'Station / Unit ID',
                      description: 'Modbus slave/station ID (0-255).',
                      minimum: 0,
                      maximum: 255,
                      default: 1,
                    },
                    functionCode: {
                      type: 'integer',
                      title: 'Modbus Read Function Code',
                      description: 'Read-only FC: 1=Coils, 2=Discrete Inputs, 3=Holding Registers, 4=Input Registers.',
                      enum: [1, 2, 3, 4],
                      default: 3,
                    },
                    startAddress: {
                      type: 'integer',
                      title: 'Start Register Address (0-based)',
                      description: 'Zero-based Modbus start address (0-65535).',
                      minimum: 0,
                      maximum: 65535,
                      default: 0,
                    },
                    quantity: {
                      type: 'integer',
                      title: 'Register Count',
                      description: 'Number of registers/coils to read (1-125).',
                      minimum: 1,
                      maximum: 125,
                      default: 2,
                    },
                  },
                  required: ['host', 'startAddress'],
                },
              },
            },
          },
          _meta: buildServerInfoMeta(),
        },
      };
    }
  }

  // 2. Project creation missing id, name, or target hardware model
  if (targetTool === 'haiwell_project_create') {
    const hasId = typeof targetArgs.id === 'string' && /^[a-z0-9_-]{3,48}$/.test(targetArgs.id.trim());
    const hasName = typeof targetArgs.name === 'string' && targetArgs.name.trim().length >= 2;
    const hasHw = typeof targetArgs.targetHardware === 'string' && targetArgs.targetHardware.trim().length > 0;
    if (!hasId || !hasName || !hasHw) {
      const resp = ctx.inputResponses['haiwell_project_setup'];
      if (resp) {
        if (resp.action !== 'accept') {
          return {
            action: 'cancelled',
            mergedArgs: rawArgs,
            cancelMessage: 'Project creation cancelled by user.',
          };
        }
        const content = resp.content ?? {};
        const resolvedName =
          typeof content.name === 'string' && content.name.trim()
            ? content.name.trim()
            : typeof targetArgs.name === 'string'
              ? targetArgs.name.trim()
              : '';
        const slugFromName = resolvedName
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 48);
        const resolvedId =
          typeof content.id === 'string' && /^[a-z0-9_-]{3,48}$/.test(content.id.trim())
            ? content.id.trim()
            : hasId
              ? String(targetArgs.id).trim()
              : slugFromName.length >= 3
                ? slugFromName
                : `prj_${slugFromName || 'scada'}`;
        const merged: Record<string, unknown> = {
          ...targetArgs,
          id: resolvedId,
          ...(resolvedName ? { name: resolvedName } : {}),
          ...(typeof content.targetHardware === 'string' ? { targetHardware: content.targetHardware } : {}),
          ...(typeof content.description === 'string' ? { description: content.description } : {}),
        };
        if (typeof merged.id === 'string' && typeof merged.name === 'string' && typeof merged.targetHardware === 'string') {
          return { action: 'proceed', mergedArgs: applyMerged(merged) };
        }
      }
      return {
        action: 'elicit',
        mergedArgs: rawArgs,
        inputRequiredResult: {
          resultType: 'inputRequired',
          inputRequests: {
            haiwell_project_setup: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Specify the new Haiwell SCADA project ID, name, and target HMI/SCADA hardware.',
                requestedSchema: {
                  type: 'object',
                  properties: {
                    id: {
                      type: 'string',
                      title: 'Project ID (slug)',
                      description: 'Lowercase alphanumeric, dash, or underscore (3-48 chars, e.g. chiller_line2). Optional — auto-generated from name if omitted.',
                      minLength: 3,
                      maxLength: 48,
                    },
                    name: {
                      type: 'string',
                      title: 'Project Name',
                      description: 'Descriptive plant or machine project name (e.g. Chiller_Plant_Line2).',
                      minLength: 2,
                      maxLength: 120,
                    },
                    targetHardware: {
                      type: 'string',
                      title: 'Target Hardware',
                      description: 'Haiwell HMI panel, CBOX, or PC SCADA target.',
                      enum: [
                        'CLOUD_HMI_C10',
                        'CLOUD_HMI_C7',
                        'CLOUD_HMI_B10',
                        'CLOUD_HMI_B7',
                        'CLOUD_HMI_A10_PRO',
                        'CLOUD_HMI_D10_PRO',
                        'CLOUD_BOX_CBOX',
                        'PC_SCADA',
                        'IPC_SCADA',
                      ],
                      default: 'CLOUD_HMI_C10',
                    },
                    description: {
                      type: 'string',
                      title: 'Engineering Notes',
                      description: 'Optional process or line description.',
                      maxLength: 240,
                    },
                  },
                  required: ['name', 'targetHardware'],
                },
              },
            },
          },
          _meta: buildServerInfoMeta(),
        },
      };
    }
  }

  return { action: 'proceed', mergedArgs: rawArgs };
}

/**
 * Stateless MRTR URL-Mode Elicitation for sensitive out-of-band OT human approvals.
 * Complies with 2026-07-28 security rules: sensitive approval credentials NEVER travel
 * through form mode or the MCP client — operators approve out-of-band via URL.
 */
export function evaluatePostCallUrlElicitation(
  toolResult: Record<string, unknown>,
  ctx: McpRequestContext,
  baseUrl?: string
): InputRequiredResult | null {
  if (!ctx.supportsUrlElicitation) return null;
  const data = asRecord(toolResult.data);
  if (!data) return null;

  const handoff = asRecord(data.hardwareDeployHandoff);
  const challenge =
    asRecord(data.challenge) ??
    asRecord(handoff?.challenge) ??
    asRecord(data.approvalChallenge) ??
    asRecord(data.pendingApprovalChallenge);
  const challengeId =
    typeof challenge?.challengeId === 'string'
      ? challenge.challengeId
      : typeof data.challengeId === 'string'
        ? data.challengeId
        : undefined;
  const challengeStatus = typeof challenge?.status === 'string' ? challenge.status.toUpperCase() : '';
  const dataStatus = typeof data.status === 'string' ? data.status.toUpperCase() : '';
  const explicitRequired =
    data.requiresHumanApproval === true ||
    data.awaitingHumanApproval === true ||
    handoff?.requiresHumanApproval === true;
  const statusPending =
    challengeStatus === 'PENDING' ||
    dataStatus.includes('APPROVAL') ||
    dataStatus.includes('PENDING');
  // Do NOT re-trigger elicitation for already approved/consumed/rejected challenges
  const alreadyFinalized =
    challengeStatus === 'APPROVED' ||
    challengeStatus === 'CONSUMED' ||
    challengeStatus === 'REJECTED' ||
    challengeStatus === 'EXPIRED' ||
    handoff?.authorized === true;

  const requiresApproval = Boolean(challengeId) && !alreadyFinalized && (explicitRequired || statusPending);

  if (!requiresApproval || !challengeId) return null;

  const normalizedBase = (baseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const approvalUrl = `${normalizedBase}/api/approvals/${encodeURIComponent(challengeId)}`;

  return {
    resultType: 'inputRequired',
    inputRequests: {
      haiwell_ot_human_approval: {
        method: 'elicitation/create',
        params: {
          mode: 'url',
          elicitationId: challengeId,
          url: approvalUrl,
          message:
            `Physical OT action requires out-of-band operator approval (challenge ${challengeId}). ` +
            'Complete approval out-of-band with your operator credentials, then retry with the issued single-use approvalToken.',
        },
      },
    },
    _meta: {
      ...buildServerInfoMeta(),
      'io.haiwell/challengeId': challengeId,
      'io.haiwell/approvalEndpoint': approvalUrl,
    },
  };
}

export function isVisualHmiTool(toolName: string): boolean {
  return VISUAL_HMI_TOOL_NAMES.has(toolName);
}

export function resolveVisualUiMeta(
  rpcToolName: string,
  args?: Record<string, unknown>
): Record<string, unknown> | undefined {
  const effectiveTool =
    rpcToolName === 'haiwell_call' && typeof args?.tool === 'string' ? args.tool : rpcToolName;
  if (!isVisualHmiTool(effectiveTool)) return undefined;
  return {
    ui: {
      resourceUri: HMI_PREVIEW_APP_URI,
    },
  };
}

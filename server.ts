/**
 * 100% HEADLESS, ZERO-UI MCP Server for Haiwell Cloud SCADA Develop.
 * Serves exclusively machine-readable JSON-RPC 2.0, JSON, OpenAPI 3.1, and text/plain endpoints:
 * - GET  /                        -> Machine-readable MCP discovery & client onboarding JSON (ZERO HTML/UI)
 * - POST /mcp                     -> MCP 2025-03-26 Streamable HTTP (JSON-RPC 2.0)
 * - POST /api/rpc                 -> Direct single or batch low-latency tool execution
 * - GET  /llms.txt                -> Plain-text agent capability index
 * - GET  /openapi.json            -> OpenAPI 3.1 machine-readable specification
 * - GET  /api/manifest            -> Full tools + Zod JSON schemas + resources + prompts + IDE configs
 * - GET  /api/skills/skill.md     -> Drop-in SKILL.md agent playbook
 * - GET  /api/skills/:client      -> Ready-to-use config for vscode, antigravity, claude-code, codex
 * - GET  /api/projects/:id/export -> Full Haiwell project bundle export
 * - GET  /api/health              -> Lightweight health probe
 */

import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createHaiwellMcpServer, getMcpServerInstructions } from './src/mcp/createMcpServer';
import {
  buildServerDiscoverResult,
  decorate2026JsonRpcResponse,
  evaluatePostCallUrlElicitation,
  evaluatePreCallElicitation,
  extractMcpRequestContext,
  MCP_SUPPORTED_VERSIONS,
} from './src/mcp/mcp2026Protocol';
import {
  compileProjectPdfDossier,
  PDF_DOSSIER_SECTIONS,
  sanitizePdfDownloadFileName,
  type PdfDossierSection,
  type PdfLanguage,
  type PdfPaperSize,
} from './src/mcp/pdfDossierCompiler';
import { defaultProjectStore, type HaiwellProjectStore } from './src/mcp/projectStore';
import { SERVER_VERSION } from './src/mcp/version';
import {
  generateAgentSkillMarkdown,
  generateClientConfigs,
  generateLlmsTxt,
  HAIWELL_CAPABILITY_MATRIX,
  HAIWELL_PROMPTS,
  HAIWELL_RESOURCES,
  HAIWELL_RESOURCE_TEMPLATES,
} from './src/mcp/resourcesAndPrompts';
import {
  buildProjectExportBundle,
  computeToolCatalogHash,
  EXECUTION_MODE_DESCRIPTIONS,
  getExecutionModeCounts,
  getToolsForProfile,
  HAIWELL_TOOLS,
  invokeHaiwellTool,
  normalizeAgentArgs,
  resolveToolProfile,
  serializeToolCatalog,
} from './src/mcp/toolRegistry';
import { defaultArtifactStore, type ArtifactStore } from './src/mcp/artifactStore';
import {
  GATEWAY_TOOL_NAMES,
  invokeGatewayTool,
  isGatewayToolName,
  serializeGatewayCatalog,
} from './src/mcp/gatewayEngine';
import { defaultHumanApprovalGate, type HumanApprovalGate } from './src/mcp/humanApprovalGate';

const __filename = fileURLToPath(import.meta.url);
const PORT = Number(process.env.PORT ?? 3000);

const VALID_HOST_REGEX = /^[a-zA-Z0-9._-]+(?::\d{1,5})?$/;

function getBaseUrl(req: express.Request): string {
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/$/, '');
  }
  const trustProxy = process.env.TRUST_PROXY === 'true';
  const rawProto = trustProxy
    ? String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
    : req.protocol || 'http';
  const proto = rawProto === 'https' ? 'https' : 'http';
  const rawHost = trustProxy
    ? String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim()
    : String(req.get('host') || '').trim();
  const host = VALID_HOST_REGEX.test(rawHost) ? rawHost : `localhost:${PORT}`;
  return `${proto}://${host}`;
}

export interface ServerSecurityOptions {
  authToken?: string;
  approvalAdminToken?: string;
  allowedOrigins?: string[];
  rateLimitPerMin?: number;
  approvalGate?: HumanApprovalGate;
  artifactStore?: ArtifactStore;
}

function timingSafeBearerMatch(headerVal: string | undefined, expectedToken: string): boolean {
  if (!headerVal || !headerVal.startsWith('Bearer ')) return false;
  const provided = Buffer.from(headerVal.slice(7).trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function normalizeHttpPath(rawPath: string): string {
  const cleaned = rawPath.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return cleaned.length > 0 ? cleaned : '/';
}

export function createApp(
  store: HaiwellProjectStore = defaultProjectStore,
  securityOpts: ServerSecurityOptions = {}
) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }
  app.use(express.json({ limit: '2mb' }));

  const authToken = securityOpts.authToken ?? process.env.HAIWELL_MCP_AUTH_TOKEN?.trim() ?? '';
  const approvalAdminToken =
    securityOpts.approvalAdminToken ?? process.env.HAIWELL_APPROVAL_ADMIN_TOKEN?.trim() ?? '';
  const approvalGate = securityOpts.approvalGate ?? defaultHumanApprovalGate;
  const artifactStore = securityOpts.artifactStore ?? defaultArtifactStore;
  const allowedOrigins = (
    securityOpts.allowedOrigins ??
    (process.env.HAIWELL_MCP_ALLOWED_ORIGINS
      ? process.env.HAIWELL_MCP_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
      : [])
  ).map((o) => o.toLowerCase());
  const rateLimitPerMin =
    securityOpts.rateLimitPerMin ?? Number(process.env.HAIWELL_MCP_RATE_LIMIT_PER_MIN ?? 600);

  // Bounded idle McpServer pool per profile to avoid rebuilding tool schemas on every HTTP request
  const mcpServerPool = new Map<string, McpServer[]>();
  const MAX_POOL_PER_PROFILE = 8;
  const borrowMcpServer = (profile: ReturnType<typeof resolveToolProfile>): McpServer => {
    const bucket = mcpServerPool.get(profile);
    if (bucket && bucket.length > 0) {
      return bucket.pop()!;
    }
    return createHaiwellMcpServer(store, profile, artifactStore);
  };
  const releaseMcpServer = async (
    profile: ReturnType<typeof resolveToolProfile>,
    srv: McpServer
  ): Promise<void> => {
    try {
      await srv.close();
      const bucket = mcpServerPool.get(profile) ?? [];
      if (bucket.length < MAX_POOL_PER_PROFILE) {
        bucket.push(srv);
        mcpServerPool.set(profile, bucket);
      }
    } catch {
      // Drop unhealthy server instance instead of returning it to pool
    }
  };

  // Per-IP Token Bucket rate limiter (prevents runaway agent retry loops)
  const buckets = new Map<string, { tokens: number; lastRefill: number }>();
  const consumeRateToken = (ip: string, cost = 1): { allowed: boolean; retryAfterSec: number } => {
    if (!Number.isFinite(rateLimitPerMin) || rateLimitPerMin <= 0) return { allowed: true, retryAfterSec: 0 };
    const now = Date.now();
    const capacity = Math.max(1, Math.min(rateLimitPerMin, 240));
    const refillPerMs = rateLimitPerMin / 60000;
    const entry = buckets.get(ip) ?? { tokens: capacity, lastRefill: now };
    const elapsed = Math.max(0, now - entry.lastRefill);
    entry.tokens = Math.min(capacity, entry.tokens + elapsed * refillPerMs);
    entry.lastRefill = now;
    const effectiveCost = Math.max(1, Math.floor(cost));
    if (entry.tokens < effectiveCost) {
      buckets.set(ip, entry);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((effectiveCost - entry.tokens) / (refillPerMs * 1000))),
      };
    }
    entry.tokens -= effectiveCost;
    buckets.set(ip, entry);
    if (buckets.size > 2000) {
      const oldest = buckets.keys().next().value;
      if (oldest) buckets.delete(oldest);
    }
    return { allowed: true, retryAfterSec: 0 };
  };

  // Request correlation ID + CORS + Origin DNS-rebinding protection
  app.use((req, res, next) => {
    const reqId = (req.headers['x-request-id'] as string | undefined)?.trim() || crypto.randomUUID();
    res.setHeader('X-Request-Id', reqId);

    const origin = (req.headers.origin as string | undefined)?.toLowerCase();
    if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes('*') && !allowedOrigins.includes(origin)) {
      res.status(403).json({
        ok: false,
        error: {
          code: 'ORIGIN_FORBIDDEN',
          message: `Origin "${req.headers.origin}" is rejected by DNS-rebinding policy (HAIWELL_MCP_ALLOWED_ORIGINS).`,
        },
      });
      return;
    }

    const normPath = normalizeHttpPath(req.path);
    const isApprovalRoute = normPath === '/api/approvals' || normPath.startsWith('/api/approvals/');
    const requiresAuth =
      normPath === '/mcp' ||
      normPath === '/api/rpc' ||
      normPath.startsWith('/api/projects/') ||
      normPath === '/api/artifacts' ||
      normPath.startsWith('/api/artifacts/');
    const blockWildcardCors = isApprovalRoute || (Boolean(authToken) && requiresAuth);
    if (blockWildcardCors) {
      // Never allow wildcard CORS on approval endpoints or authenticated routes
      if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes('*') && allowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin!);
        res.setHeader('Vary', 'Origin');
      }
    } else {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigins.length > 0 && origin ? req.headers.origin! : '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization, X-Request-Id, X-Human-Operator-Confirm'
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Mcp-Session-Id, Mcp-Protocol-Version, X-Execution-Time-Ms, X-Request-Id, Retry-After, X-Artifact-Sha256, X-Pdf-Page-Count'
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    // Enforce Bearer auth on execution/export/artifact/approval endpoints when configured
    if (isApprovalRoute) {
      const effectiveAdminToken = approvalAdminToken || authToken;
      if (effectiveAdminToken && !timingSafeBearerMatch(req.headers.authorization, effectiveAdminToken)) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="haiwell-human-approval-gate"');
        res.status(401).json({
          ok: false,
          error: {
            code: 'HUMAN_OPERATOR_AUTH_REQUIRED',
            message: 'Out-of-band human approval endpoints require valid operator Bearer token (HAIWELL_APPROVAL_ADMIN_TOKEN or HAIWELL_MCP_AUTH_TOKEN).',
          },
        });
        return;
      }
    } else if (authToken && requiresAuth && !timingSafeBearerMatch(req.headers.authorization, authToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="haiwell-cloud-scada-mcp"');
      res.status(401).json({
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Valid Authorization: Bearer <token> header required.' },
      });
      return;
    }

    // Apply token-bucket rate limiting on execution & heavy PDF export endpoints
    const isPdfRoute = normPath.endsWith('/documentation.pdf');
    if (normPath === '/mcp' || normPath === '/api/rpc' || isPdfRoute) {
      const clientKey = req.ip || req.socket.remoteAddress || 'local';
      const batchCost = isPdfRoute
        ? 10
        : normPath === '/api/rpc' && Array.isArray(req.body)
          ? Math.max(1, Math.min(req.body.length, 100))
          : 1;
      const rl = consumeRateToken(clientKey, batchCost);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        res.status(429).json({
          ok: false,
          error: {
            code: 'RATE_LIMITED',
            message: `Agent rate limit exceeded (${rateLimitPerMin}/min). Retry after ${rl.retryAfterSec}s.`,
            retryAfterSec: rl.retryAfterSec,
          },
        });
        return;
      }
    }

    next();
  });

  // Strict JSON error middleware: NEVER return HTML error pages on malformed JSON, oversized payloads, or errors!
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const errObj = err && typeof err === 'object' ? (err as { type?: string; status?: number; message?: string }) : {};
    const isMcpPath = normalizeHttpPath(req.path) === '/mcp';
    if (errObj.type === 'entity.parse.failed') {
      if (isMcpPath) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: malformed JSON payload.' },
        });
        return;
      }
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_JSON', message: 'Request body contains malformed JSON.' },
      });
      return;
    }
    if (errObj.type === 'entity.too.large') {
      if (isMcpPath) {
        res.status(413).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Request payload exceeds 2MB headless limit.' },
        });
        return;
      }
      res.status(413).json({
        ok: false,
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 2MB limit.' },
      });
      return;
    }
    const status = typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status < 600 ? errObj.status : 500;
    if (isMcpPath) {
      res.status(status).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: errObj.message ?? 'Internal server error' },
      });
      return;
    }
    res.status(status).json({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: errObj.message ?? 'Internal server error' },
    });
  });

  const computeProfileHash = (profile: ReturnType<typeof resolveToolProfile>): string => {
    if (profile === 'gateway') {
      return crypto.createHash('sha256').update(JSON.stringify(serializeGatewayCatalog())).digest('hex');
    }
    return computeToolCatalogHash(profile);
  };

  // =========================================================================
  // 0. ROOT DISCOVERY — 100% HEADLESS JSON (ZERO UI / ZERO HTML)
  // =========================================================================
  app.get('/', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const profile = resolveToolProfile(
      typeof req.query.profile === 'string' ? req.query.profile : process.env.HAIWELL_MCP_PROFILE
    );
    res.json({
      service: 'haiwell-cloud-scada-mcp',
      version: SERVER_VERSION,
      mode: 'headless-machine-readable-only',
      protocol: 'MCP 2026-07-28 / 2025-03-26',
      profile,
      catalogSha256: computeProfileHash(profile),
      availableProfiles: ['gateway', 'core', 'hmi', 'plc', 'iiot', 'all'],
      security: {
        bearerAuthEnabled: Boolean(authToken),
        originAllowlistEnabled: allowedOrigins.length > 0,
        rateLimitPerMin,
        toolAnnotations: true,
        structuredContent: true,
        idempotencyAndOptimisticLocking: true,
        tokenOptimizedGatewayDefault: true,
        artifactSpilloverEnabled: true,
        supportedMcpVersions: [...MCP_SUPPORTED_VERSIONS],
        mcpAppsPreview: true,
        mrtrElicitation: true,
      },
      transports: {
        streamableHttp: `POST ${baseUrl}/mcp`,
        scopedProfiles: `POST ${baseUrl}/mcp?profile=gateway|core|hmi|plc|iiot|all`,
        stdio: 'npx -y haiwell-cloud-scada-mcp',
      },
      endpoints: {
        mcp: `${baseUrl}/mcp`,
        rpc: `${baseUrl}/api/rpc`,
        artifacts: `${baseUrl}/api/artifacts`,
        projectDocumentationPdf: `${baseUrl}/api/projects/{projectId}/documentation.pdf`,
        manifest: `${baseUrl}/api/manifest`,
        openapi: `${baseUrl}/openapi.json`,
        llmsTxt: `${baseUrl}/llms.txt`,
        skillMd: `${baseUrl}/api/skills/skill.md`,
        clientConfigs: {
          vscode: `${baseUrl}/api/skills/vscode`,
          antigravity: `${baseUrl}/api/skills/antigravity`,
          claudeCode: `${baseUrl}/api/skills/claude-code`,
          codex: `${baseUrl}/api/skills/codex`,
        },
        health: `${baseUrl}/api/health`,
        humanApprovals: `${baseUrl}/api/approvals`,
      },
      counts: {
        domains: HAIWELL_CAPABILITY_MATRIX.length,
        tools: profile === 'gateway' ? GATEWAY_TOOL_NAMES.length : getToolsForProfile(profile).length,
        totalToolsAllProfiles: HAIWELL_TOOLS.length,
        executionModes: getExecutionModeCounts(HAIWELL_TOOLS),
        staticResources: HAIWELL_RESOURCES.length,
        resourceTemplates: HAIWELL_RESOURCE_TEMPLATES.length,
        prompts: HAIWELL_PROMPTS.length,
      },
      executionModes: EXECUTION_MODE_DESCRIPTIONS,
    });
  });

  // =========================================================================
  // 1. REAL MCP STREAMABLE HTTP TRANSPORT (JSON-RPC 2.0)
  // =========================================================================
  app.post('/mcp', async (req, res) => {
    const start = performance.now();

    if (!req.body || (typeof req.body !== 'object')) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: JSON-RPC 2.0 object or batch array required.' },
      });
      return;
    }

    const reqCtx = extractMcpRequestContext(
      Array.isArray(req.body) ? req.body[0] : req.body,
      req.headers['mcp-protocol-version']
    );
    const profile = resolveToolProfile(
      typeof req.query.profile === 'string' ? req.query.profile : process.env.HAIWELL_MCP_PROFILE
    );
    const baseUrl = getBaseUrl(req);

    // Handle pure JSON-RPC notifications (no "id", e.g., notifications/initialized) with 202 Accepted cleanly
    if (!Array.isArray(req.body) && req.body.id === undefined && typeof req.body.method === 'string' && req.body.method.startsWith('notifications/')) {
      res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
      res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
      res.status(202).end();
      return;
    }

    // Native MCP 2026-07-28 stateless server/discover endpoint
    if (!Array.isArray(req.body) && req.body.method === 'server/discover') {
      res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
      res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
      res.json({
        jsonrpc: '2.0',
        id: req.body.id ?? null,
        result: buildServerDiscoverResult(profile, getMcpServerInstructions(profile)),
      });
      return;
    }

    // Ensure Accept header satisfies MCP StreamableHTTPServerTransport for minimal agent HTTP clients
    if (!req.headers.accept || !req.headers.accept.includes('application/json')) {
      req.headers.accept = 'application/json, text/event-stream';
    } else if (!req.headers.accept.includes('text/event-stream')) {
      req.headers.accept = `${req.headers.accept}, text/event-stream`;
    }

    // Normalize common LLM serialization quirks (explicit null optionals, stringified JSON args)
    // before MCP SDK Zod validation runs on tools/call requests
    const normalizeRpcMessage = (msg: unknown): unknown => {
      if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
        const obj = msg as Record<string, unknown>;
        if (obj.method === 'tools/call' && obj.params && typeof obj.params === 'object') {
          const params = obj.params as Record<string, unknown>;
          return {
            ...obj,
            params: {
              ...params,
              arguments: normalizeAgentArgs(params.arguments),
            },
          };
        }
      }
      return msg;
    };
    let normalizedBody = Array.isArray(req.body) ? req.body.map(normalizeRpcMessage) : normalizeRpcMessage(req.body);

    // Stateless 2026-07-28 MRTR Pre-Call Form Elicitation (non-sensitive industrial setup only)
    if (
      reqCtx.is2026 &&
      !Array.isArray(normalizedBody) &&
      normalizedBody &&
      typeof normalizedBody === 'object' &&
      (normalizedBody as Record<string, unknown>).method === 'tools/call'
    ) {
      const rpcObj = normalizedBody as Record<string, unknown>;
      const params = (rpcObj.params ?? {}) as Record<string, unknown>;
      if (typeof params.name === 'string') {
        const elicit = evaluatePreCallElicitation(
          params.name,
          (params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {}),
          reqCtx
        );
        if (elicit.action === 'elicit' && elicit.inputRequiredResult) {
          res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
          res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
          res.json({
            jsonrpc: '2.0',
            id: rpcObj.id ?? null,
            result: elicit.inputRequiredResult,
          });
          return;
        }
        if (elicit.action === 'cancelled') {
          res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
          res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
          res.json(
            decorate2026JsonRpcResponse(
              {
                jsonrpc: '2.0',
                id: rpcObj.id ?? null,
                result: {
                  isError: false,
                  content: [{ type: 'text', text: elicit.cancelMessage ?? 'Action cancelled.' }],
                  structuredContent: { ok: false, cancelled: true, message: elicit.cancelMessage },
                },
              },
              reqCtx.protocolVersion
            )
          );
          return;
        }
        normalizedBody = {
          ...rpcObj,
          params: {
            ...params,
            arguments: elicit.mergedArgs,
          },
        };
      }
    }

    const server = borrowMcpServer(profile);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const origWriteHead = res.writeHead.bind(res);
    if (!reqCtx.is2026) {
      // Stamp negotiated Mcp-Protocol-Version and X-Execution-Time-Ms right as headers flush
      res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
        if (!res.headersSent) {
          res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
          res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
        }
        return origWriteHead(...args);
      }) as typeof res.writeHead;
    } else {
      // For 2026-07-28 requests, buffer writeHead + body chunks (including Uint8Array from
      // StreamableHTTPServerTransport), transform JSON-RPC with resultType/serverInfo/URL-elicitation,
      // then flush exact Content-Length cleanly without truncation or byte-array stringification.
      const chunks: Buffer[] = [];
      const toBuf = (chunk: unknown, encoding?: unknown): Buffer => {
        if (Buffer.isBuffer(chunk)) return chunk;
        if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const enc = typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf-8';
        return Buffer.from(String(chunk), enc);
      };

      let capturedStatus = 200;
      let capturedHeaders: Record<string, string | number | readonly string[]> = {};
      res.writeHead = ((statusCode: number, arg2?: unknown, arg3?: unknown) => {
        capturedStatus = statusCode;
        const rawHdrs = typeof arg2 === 'string' ? arg3 : arg2;
        if (rawHdrs && typeof rawHdrs === 'object') {
          if (Array.isArray(rawHdrs)) {
            for (let i = 0; i + 1 < rawHdrs.length; i += 2) {
              capturedHeaders[String(rawHdrs[i]).toLowerCase()] = String(rawHdrs[i + 1]);
            }
          } else {
            for (const [k, v] of Object.entries(rawHdrs as Record<string, unknown>)) {
              if (v !== undefined) {
                capturedHeaders[k.toLowerCase()] = v as string | number | readonly string[];
              }
            }
          }
        }
        return res;
      }) as typeof res.writeHead;

      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      res.write = ((chunk: unknown, encoding?: unknown) => {
        if (chunk !== undefined && chunk !== null) {
          chunks.push(toBuf(chunk, encoding));
        }
        return true;
      }) as typeof res.write;

      res.end = ((chunk?: unknown, ...rest: unknown[]) => {
        if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
          chunks.push(toBuf(chunk, typeof rest[0] === 'string' ? rest[0] : undefined));
        }
        const rawBuf = Buffer.concat(chunks);
        let finalBuf: Buffer = rawBuf;
        if (rawBuf.length > 0) {
          try {
            const parsed = JSON.parse(rawBuf.toString('utf-8')) as Record<string, unknown>;
            const resObj =
              parsed &&
              typeof parsed === 'object' &&
              !Array.isArray(parsed) &&
              parsed.result &&
              typeof parsed.result === 'object'
                ? (parsed.result as Record<string, unknown>)
                : undefined;
            let transformed: unknown = parsed;
            if (resObj && resObj.structuredContent && typeof resObj.structuredContent === 'object') {
              const urlElicit = evaluatePostCallUrlElicitation(
                resObj.structuredContent as Record<string, unknown>,
                reqCtx,
                baseUrl
              );
              if (urlElicit) {
                transformed = {
                  jsonrpc: '2.0',
                  id: parsed.id ?? null,
                  result: urlElicit,
                };
              }
            }
            transformed = decorate2026JsonRpcResponse(transformed, reqCtx.protocolVersion);
            finalBuf = Buffer.from(JSON.stringify(transformed), 'utf-8');
          } catch {
            // Non-JSON payload (e.g. empty 202 or raw SSE) passes through verbatim
          }
        }

        res.writeHead = origWriteHead;
        res.write = origWrite;
        res.end = origEnd;

        if (!res.headersSent) {
          for (const [k, v] of Object.entries(capturedHeaders)) {
            if (k === 'content-length') continue;
            res.setHeader(k, v);
          }
          res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
          res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
          if (finalBuf.length > 0) {
            res.setHeader('Content-Length', finalBuf.length);
          }
          origWriteHead(capturedStatus);
        }

        const cb = typeof chunk === 'function' ? chunk : rest.find((a) => typeof a === 'function');
        return origEnd(finalBuf, cb as (() => void) | undefined);
      }) as typeof res.end;
    }

    try {
      await server.connect(transport);
      res.setHeader('Mcp-Protocol-Version', reqCtx.protocolVersion);
      await transport.handleRequest(req, res, normalizedBody);
    } catch (err) {
      if (!res.headersSent) {
        res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
        res.status(500).json({
          jsonrpc: '2.0',
          id: Array.isArray(req.body) ? null : (req.body?.id ?? null),
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP server error',
          },
        });
      }
    } finally {
      await transport.close().catch(() => {});
      await releaseMcpServer(profile, server);
    }
  });

  app.get('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Stateless Streamable HTTP MCP endpoint accepts POST JSON-RPC 2.0 requests.',
      },
    });
  });

  app.delete('/mcp', (_req, res) => {
    res.status(204).end();
  });

  // =========================================================================
  // 2. LOW-LATENCY HEADLESS MACHINE-READABLE API ENDPOINTS
  // =========================================================================
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'haiwell-cloud-scada-mcp',
      version: SERVER_VERSION,
      ui: false,
      protocol: 'MCP 2026-07-28 & 2025-03-26 (Dual-Spec Stateless Streamable HTTP + stdio)',
      supportedVersions: [...MCP_SUPPORTED_VERSIONS],
      domains: HAIWELL_CAPABILITY_MATRIX.length,
      tools: HAIWELL_TOOLS.length,
      resources: HAIWELL_RESOURCES.length,
      resourceTemplates: HAIWELL_RESOURCE_TEMPLATES.length,
      prompts: HAIWELL_PROMPTS.length,
      projects: store.listProjects().length,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/llms.txt', (req, res) => {
    res.type('text/plain; charset=utf-8').send(generateLlmsTxt(getBaseUrl(req)));
  });

  app.get('/api/manifest', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const profile = resolveToolProfile(
      typeof req.query.profile === 'string' ? req.query.profile : process.env.HAIWELL_MCP_PROFILE
    );
    const tools = profile === 'gateway' ? serializeGatewayCatalog() : serializeToolCatalog(profile);
    const isAuthenticated = !authToken || timingSafeBearerMatch(req.headers.authorization, authToken);
    res.json({
      schemaVersion: SERVER_VERSION,
      profile,
      catalogSha256: computeProfileHash(profile),
      server: {
        name: 'haiwell-cloud-scada-mcp',
        version: SERVER_VERSION,
        mode: 'headless',
        mcpEndpoint: `${baseUrl}/mcp`,
        rpcEndpoint: `${baseUrl}/api/rpc`,
        artifactsEndpoint: `${baseUrl}/api/artifacts`,
        stdioCommand: 'npx -y haiwell-cloud-scada-mcp',
        transports: ['streamable-http', 'stdio'],
      },
      capabilities: HAIWELL_CAPABILITY_MATRIX,
      executionModes: EXECUTION_MODE_DESCRIPTIONS,
      executionModeCounts: getExecutionModeCounts(HAIWELL_TOOLS),
      tools,
      resources: HAIWELL_RESOURCES,
      resourceTemplates: HAIWELL_RESOURCE_TEMPLATES,
      prompts: HAIWELL_PROMPTS,
      clients: generateClientConfigs(baseUrl),
      skillMarkdown: generateAgentSkillMarkdown(`${baseUrl}/mcp`),
      ...(isAuthenticated ? { projects: store.listProjects() } : { projectsRedacted: true }),
    });
  });

  app.get('/api/skills/skill.md', (req, res) => {
    const baseUrl = getBaseUrl(req);
    res.type('text/markdown; charset=utf-8').send(generateAgentSkillMarkdown(`${baseUrl}/mcp`));
  });

  app.get('/api/skills/:client', (req, res) => {
    const configs = generateClientConfigs(getBaseUrl(req));
    const key = req.params.client as keyof typeof configs;
    if (!configs[key]) {
      res.status(404).json({
        error: `Unknown client "${req.params.client}". Supported: vscode, antigravity, claude-code, codex.`,
      });
      return;
    }
    res.json(configs[key]);
  });

  app.post('/api/rpc', async (req, res) => {
    const start = performance.now();
    const profile = resolveToolProfile(
      typeof req.query.profile === 'string' ? req.query.profile : process.env.HAIWELL_MCP_PROFILE
    );
    const allowedProfileTools =
      profile === 'all' || profile === 'gateway'
        ? null
        : new Set(getToolsForProfile(profile).map((t) => t.name));

    const invokeScoped = async (toolName: string, toolArgs: unknown) => {
      if (isGatewayToolName(toolName)) {
        const normalized = normalizeAgentArgs(toolArgs);
        return invokeGatewayTool(
          toolName,
          normalized && typeof normalized === 'object' ? (normalized as Record<string, unknown>) : {},
          store,
          artifactStore
        );
      }
      if (allowedProfileTools && !allowedProfileTools.has(toolName)) {
        return {
          ok: false,
          tool: toolName,
          executionMs: 0,
          error: {
            code: 'TOOL_NOT_IN_PROFILE',
            message: `Tool "${toolName}" is not available in profile "${profile}".`,
          },
        };
      }
      return invokeHaiwellTool(toolName, toolArgs, store, artifactStore);
    };

    if (Array.isArray(req.body)) {
      if (req.body.length > 100) {
        res.status(413).json({ ok: false, error: { code: 'BATCH_TOO_LARGE', message: 'Max 100 calls per batch.' } });
        return;
      }
      const results = [];
      for (const item of req.body) {
        results.push(await invokeScoped(String(item?.tool ?? ''), item?.arguments ?? {}));
      }
      res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
      res.json({ batch: true, profile, count: results.length, results });
      return;
    }

    const { tool, arguments: args } = req.body ?? {};
    if (!tool || typeof tool !== 'string') {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Request body must include string field "tool" and optional object "arguments".' },
      });
      return;
    }

    const result = await invokeScoped(tool, args ?? {});
    res.setHeader('X-Execution-Time-Ms', result.executionMs.toFixed(3));
    const status = result.ok ? 200 : result.error?.code === 'TOOL_NOT_IN_PROFILE' ? 403 : 422;
    res.status(status).json(result);
  });

  app.get('/api/projects/:projectId/export', (req, res) => {
    try {
      const project = store.getProject(req.params.projectId);
      res.json(buildProjectExportBundle(project));
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Project not found' });
    }
  });

  app.get('/api/projects/:projectId/documentation.pdf', async (req, res) => {
    const start = performance.now();
    try {
      const project = store.getProject(req.params.projectId);
      const rawLang = typeof req.query.language === 'string' ? req.query.language.trim().toLowerCase() : 'en';
      if (rawLang !== 'en' && rawLang !== 'zh' && rawLang !== 'bilingual') {
        res.status(400).json({
          ok: false,
          error: { code: 'INVALID_QUERY_PARAM', message: `Unsupported language "${rawLang}". Expected: en, zh, or bilingual.` },
        });
        return;
      }
      const language: PdfLanguage = rawLang;

      const rawPaper = typeof req.query.paperSize === 'string' ? req.query.paperSize.trim().toUpperCase() : 'A4';
      if (rawPaper !== 'A4' && rawPaper !== 'LETTER') {
        res.status(400).json({
          ok: false,
          error: { code: 'INVALID_QUERY_PARAM', message: `Unsupported paperSize "${rawPaper}". Expected: A4 or LETTER.` },
        });
        return;
      }
      const paperSize: PdfPaperSize = rawPaper;

      const validSections = new Set<string>(PDF_DOSSIER_SECTIONS);
      let sections: PdfDossierSection[] | undefined;
      if (typeof req.query.sections === 'string' && req.query.sections.trim().length > 0) {
        const requested = req.query.sections
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const invalid = requested.filter((s) => !validSections.has(s));
        if (invalid.length > 0) {
          res.status(400).json({
            ok: false,
            error: {
              code: 'INVALID_QUERY_PARAM',
              message: `Unknown section(s): ${invalid.join(', ')}. Valid: ${PDF_DOSSIER_SECTIONS.join(', ')}.`,
            },
          });
          return;
        }
        sections = requested as PdfDossierSection[];
      }
      const screenIds =
        typeof req.query.screenIds === 'string' && req.query.screenIds.trim().length > 0
          ? req.query.screenIds
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const includeAuditSummary = req.query.includeAuditSummary !== 'false';
      const includeWidgetTables = req.query.includeWidgetTables !== 'false';
      const disposition = req.query.disposition === 'inline' ? 'inline' : 'attachment';

      const compiled = await compileProjectPdfDossier(project, {
        language,
        paperSize,
        sections: sections && sections.length > 0 ? sections : undefined,
        screenIds,
        includeAuditSummary,
        includeWidgetTables,
      });

      const safeFileName = sanitizePdfDownloadFileName(compiled.fileName);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', compiled.bytes);
      res.setHeader('Content-Disposition', `${disposition}; filename="${safeFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Artifact-Sha256', compiled.sha256);
      res.setHeader('X-Pdf-Page-Count', String(compiled.pageCount));
      res.setHeader('ETag', `"${compiled.sha256}"`);
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.setHeader('X-Execution-Time-Ms', (performance.now() - start).toFixed(3));
      res.send(compiled.buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to compile PDF engineering dossier.';
      const status = msg.toLowerCase().includes('not found') ? 404 : 500;
      res.status(status).json({
        ok: false,
        error: { code: status === 404 ? 'PROJECT_NOT_FOUND' : 'PDF_COMPILE_ERROR', message: msg },
      });
    }
  });

  // =========================================================================
  // 2B. CONTENT-ADDRESSED ARTIFACT STORE (Spilled .hwExport / SVG / PDF / Scripts)
  // =========================================================================
  app.get('/api/artifacts', (_req, res) => {
    res.json({
      ok: true,
      stats: artifactStore.stats(),
      artifacts: artifactStore.list(),
    });
  });

  app.get('/api/artifacts/:artifactId', (req, res) => {
    const artifactId = String(req.params.artifactId ?? '').trim();
    if (!/^[a-z0-9_-]{4,64}$/i.test(artifactId)) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_ARTIFACT_ID', message: 'Artifact ID must match /^[a-z0-9_-]{4,64}$/i.' },
      });
      return;
    }

    const item = artifactStore.get(artifactId);
    if (!item) {
      res.status(404).json({
        ok: false,
        error: { code: 'ARTIFACT_NOT_FOUND', message: `Artifact "${artifactId}" not found or expired.` },
      });
      return;
    }

    const hasSlice =
      req.query.startLine !== undefined || req.query.endLine !== undefined || req.query.maxChars !== undefined;
    if (hasSlice) {
      if (item.isBinary) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'BINARY_ARTIFACT_NOT_SLICEABLE',
            message: `Artifact "${artifactId}" (${item.mimeType}) is binary; download without startLine/endLine query parameters.`,
          },
        });
        return;
      }
      const startLine = req.query.startLine !== undefined ? Number(req.query.startLine) : undefined;
      const endLine = req.query.endLine !== undefined ? Number(req.query.endLine) : undefined;
      const maxChars = req.query.maxChars !== undefined ? Number(req.query.maxChars) : undefined;
      const slice = artifactStore.readSlice(artifactId, {
        startLine: Number.isFinite(startLine) ? startLine : undefined,
        endLine: Number.isFinite(endLine) ? endLine : undefined,
        maxChars: Number.isFinite(maxChars) ? maxChars : undefined,
      });
      if (!slice) {
        res.status(404).json({
          ok: false,
          error: { code: 'ARTIFACT_NOT_FOUND', message: `Artifact "${artifactId}" not found or expired.` },
        });
        return;
      }
      res.setHeader('X-Artifact-Sha256', slice.sha256);
      res.json({ ok: true, ...slice });
      return;
    }

    const safeFileName = (item.fileName ?? `${item.artifactId}.${item.isBinary ? 'bin' : 'txt'}`)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '_');
    const disposition = req.query.disposition === 'inline' ? 'inline' : 'attachment';
    res.setHeader('Content-Type', item.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Artifact-Sha256', item.sha256);
    res.setHeader('ETag', `"${item.sha256}"`);
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeFileName}"`);
    if (item.isBinary && item.buffer) {
      res.setHeader('Content-Length', item.buffer.length);
      res.send(item.buffer);
      return;
    }
    res.send(item.content);
  });

  // =========================================================================
  // 3. OUT-OF-BAND HUMAN APPROVAL GATE (NEVER EXPOSED AS AN MCP TOOL)
  // =========================================================================
  app.get('/api/approvals', (req, res) => {
    const statusParam = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : undefined;
    const validStatuses = new Set(['PENDING', 'APPROVED', 'CONSUMED', 'REJECTED', 'EXPIRED']);
    const status = statusParam && validStatuses.has(statusParam)
      ? (statusParam as 'PENDING' | 'APPROVED' | 'CONSUMED' | 'REJECTED' | 'EXPIRED')
      : undefined;
    res.json({
      ok: true,
      challenges: approvalGate.listChallenges({ status }),
    });
  });

  app.get('/api/approvals/:challengeId', (req, res) => {
    const challenge = approvalGate.getChallenge(req.params.challengeId);
    if (!challenge) {
      res.status(404).json({
        ok: false,
        error: {
          code: 'CHALLENGE_NOT_FOUND',
          message: `No approval challenge found for id "${req.params.challengeId}".`,
        },
      });
      return;
    }
    const baseUrl = getBaseUrl(req);
    res.json({
      ok: true,
      challenge,
      approveEndpoint: `${baseUrl}/api/approvals/${encodeURIComponent(challenge.challengeId)}/approve`,
      rejectEndpoint: `${baseUrl}/api/approvals/${encodeURIComponent(challenge.challengeId)}/reject`,
      instructions:
        'Verify targetHost, actionType, summary, and payloadSha256 before posting operator sign-off to approveEndpoint.',
    });
  });

  app.post('/api/approvals/:challengeId/approve', (req, res) => {
    const confirmHeader = String(req.headers['x-human-operator-confirm'] ?? '').trim().toUpperCase();
    if (!approvalAdminToken && !authToken && confirmHeader !== 'APPROVE') {
      res.status(403).json({
        ok: false,
        error: {
          code: 'HUMAN_CONFIRM_HEADER_REQUIRED',
          message:
            'When HAIWELL_APPROVAL_ADMIN_TOKEN is not configured, include header "X-Human-Operator-Confirm: APPROVE" to confirm out-of-band operator sign-off.',
        },
      });
      return;
    }
    const operatorName =
      typeof req.body?.operatorName === 'string' && req.body.operatorName.trim().length > 0
        ? req.body.operatorName
        : typeof req.body?.approvedBy === 'string'
          ? req.body.approvedBy
          : '';
    const expectedPayloadSha256 =
      typeof req.body?.expectedPayloadSha256 === 'string' ? req.body.expectedPayloadSha256 : undefined;
    try {
      const result = approvalGate.approveChallengeAsHuman(
        req.params.challengeId,
        operatorName,
        expectedPayloadSha256
      );
      res.json({
        ok: true,
        challenge: result.challenge,
        approvalToken: result.approvalToken,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'APPROVAL_FAILED',
          message: err instanceof Error ? err.message : 'Unable to approve challenge.',
        },
      });
    }
  });

  app.post('/api/approvals/:challengeId/reject', (req, res) => {
    const confirmHeader = String(req.headers['x-human-operator-confirm'] ?? '').trim().toUpperCase();
    if (!approvalAdminToken && !authToken && confirmHeader !== 'REJECT' && confirmHeader !== 'APPROVE') {
      res.status(403).json({
        ok: false,
        error: {
          code: 'HUMAN_CONFIRM_HEADER_REQUIRED',
          message:
            'When HAIWELL_APPROVAL_ADMIN_TOKEN is not configured, include header "X-Human-Operator-Confirm: REJECT" to confirm out-of-band operator rejection.',
        },
      });
      return;
    }
    const operatorName =
      typeof req.body?.operatorName === 'string' && req.body.operatorName.trim().length > 0
        ? req.body.operatorName
        : typeof req.body?.approvedBy === 'string' && req.body.approvedBy.trim().length > 0
          ? req.body.approvedBy
          : 'operator';
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    try {
      const challenge = approvalGate.rejectChallengeAsHuman(req.params.challengeId, operatorName, reason);
      res.json({ ok: true, challenge });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'REJECTION_FAILED',
          message: err instanceof Error ? err.message : 'Unable to reject challenge.',
        },
      });
    }
  });

  app.get('/openapi.json', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const tools = serializeToolCatalog();
    res.json({
      openapi: '3.1.0',
      info: {
        title: 'Haiwell Cloud SCADA Develop MCP & Headless Automation API',
        version: SERVER_VERSION,
        description:
          'Zero-UI, machine-readable MCP Streamable HTTP and low-latency RPC API for AI agents automating Haiwell Cloud SCADA Develop.',
      },
      servers: [{ url: baseUrl }],
      paths: {
        '/': { get: { summary: 'Headless JSON server discovery index', responses: { '200': { description: 'Discovery JSON' } } } },
        '/mcp': {
          post: {
            summary: 'MCP 2026-07-28 / 2025-03-26 Streamable HTTP JSON-RPC 2.0 endpoint',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['jsonrpc', 'method'],
                    properties: {
                      jsonrpc: { type: 'string', enum: ['2.0'] },
                      id: { type: ['string', 'number'] },
                      method: {
                        type: 'string',
                        enum: [
                          'initialize',
                          'server/discover',
                          'notifications/initialized',
                          'ping',
                          'tools/list',
                          'tools/call',
                          'resources/list',
                          'resources/templates/list',
                          'resources/read',
                          'prompts/list',
                          'prompts/get',
                        ],
                      },
                      params: { type: 'object' },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'JSON-RPC 2.0 MCP response' }, '202': { description: 'Notification accepted' } },
          },
          get: { summary: 'Stateless Streamable HTTP SSE probe (returns 405 Method Not Allowed)', responses: { '405': { description: 'POST required' } } },
          delete: { summary: 'Stateless session termination no-op', responses: { '204': { description: 'No Content' } } },
        },
        '/api/health': { get: { summary: 'Health check, supported MCP versions, and capability counts', responses: { '200': { description: 'Health JSON' } } } },
        '/api/rpc': {
          post: {
            summary: 'Direct low-latency tool invocation (single or sequential batch array up to 100 calls)',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['tool'],
                    properties: {
                      tool: { type: 'string', enum: tools.map((t) => t.name) },
                      arguments: { type: 'object' },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'Structured tool output' } },
          },
        },
        '/api/manifest': { get: { summary: 'Complete capability matrix, JSON schemas, resources, prompts, and IDE configs', responses: { '200': { description: 'Manifest JSON' } } } },
        '/openapi.json': { get: { summary: 'OpenAPI 3.1.0 machine-readable API specification', responses: { '200': { description: 'OpenAPI JSON' } } } },
        '/llms.txt': { get: { summary: 'Plain-text machine-readable agent index', responses: { '200': { description: 'text/plain' } } } },
        '/api/skills/skill.md': { get: { summary: 'Dynamic Agent Skill markdown document', responses: { '200': { description: 'text/markdown' } } } },
        '/api/skills/{client}': {
          get: {
            summary: 'Pre-built MCP client configuration snippet',
            parameters: [{ name: 'client', in: 'path', required: true, schema: { type: 'string', enum: ['vscode', 'antigravity', 'claude-code', 'codex'] } }],
            responses: { '200': { description: 'Client config JSON' }, '404': { description: 'Unknown client' } },
          },
        },
        '/api/projects/{projectId}/export': {
          get: {
            summary: 'Export complete Haiwell Cloud SCADA project artifact bundle',
            parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'Export bundle JSON' } },
          },
        },
        '/api/projects/{projectId}/documentation.pdf': {
          get: {
            summary: 'Download complete vector PDF engineering documentation dossier (HMI diagrams, network topology, variable book, PLC logic, alarms, safety audit)',
            parameters: [
              { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'language', in: 'query', required: false, schema: { type: 'string', enum: ['en', 'zh', 'bilingual'] } },
              { name: 'paperSize', in: 'query', required: false, schema: { type: 'string', enum: ['A4', 'LETTER'] } },
              { name: 'sections', in: 'query', required: false, schema: { type: 'string' } },
              { name: 'screenIds', in: 'query', required: false, schema: { type: 'string' } },
              { name: 'disposition', in: 'query', required: false, schema: { type: 'string', enum: ['attachment', 'inline'] } },
            ],
            responses: {
              '200': { description: 'Binary application/pdf engineering dossier' },
              '404': { description: 'Project not found' },
            },
          },
        },
        '/api/artifacts': {
          get: {
            summary: 'List content-addressed spilled tool artifacts (.hwExport XML, SVGs, PDF dossiers, desktop scripts, catalogs)',
            responses: { '200': { description: 'Artifact metadata list and store stats' } },
          },
        },
        '/api/artifacts/{artifactId}': {
          get: {
            summary: 'Download full raw artifact (text or binary application/pdf) or line-sliced JSON for text artifacts (?startLine=1&endLine=200)',
            parameters: [
              { name: 'artifactId', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'startLine', in: 'query', required: false, schema: { type: 'integer' } },
              { name: 'endLine', in: 'query', required: false, schema: { type: 'integer' } },
            ],
            responses: { '200': { description: 'Raw artifact or paginated JSON slice' }, '404': { description: 'Artifact not found or expired' } },
          },
        },
        '/api/approvals': {
          get: {
            summary: 'Out-of-band human approval gate queue (never exposed as an MCP tool)',
            parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['PENDING', 'APPROVED', 'CONSUMED', 'REJECTED', 'EXPIRED'] } }],
            responses: { '200': { description: 'Approval challenge queue JSON' } },
          },
        },
        '/api/approvals/{challengeId}': {
          get: {
            summary: 'Inspect a single out-of-band human approval challenge',
            parameters: [{ name: 'challengeId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'Approval challenge details JSON' }, '404': { description: 'Challenge not found' } },
          },
        },
        '/api/approvals/{challengeId}/approve': {
          post: {
            summary: 'Human operator sign-off to approve a pending OT write/deploy challenge',
            parameters: [{ name: 'challengeId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'Approved challenge and single-use token' }, '400': { description: 'Approval failed' } },
          },
        },
        '/api/approvals/{challengeId}/reject': {
          post: {
            summary: 'Human operator rejection of a pending OT write/deploy challenge',
            parameters: [{ name: 'challengeId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'Rejected challenge JSON' }, '400': { description: 'Rejection failed' } },
          },
        },
      },
    });
  });

  // Strict JSON-only 404 fallback — ZERO HTML ever returned!
  app.use((req, res) => {
    res.status(404).json({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `Endpoint ${req.method} ${req.path} does not exist. Inspect GET / or GET /llms.txt.`,
      },
    });
  });

  // Final strict JSON error handler for any synchronous/async route throw (ZERO HTML ever!)
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const errObj = err && typeof err === 'object' ? (err as { status?: number; message?: string }) : {};
    const status = typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status < 600 ? errObj.status : 500;
    if (normalizeHttpPath(req.path) === '/mcp') {
      res.status(status).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: errObj.message ?? 'Internal server error' },
      });
      return;
    }
    res.status(status).json({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: errObj.message ?? 'Internal server error' },
    });
  });

  return app;
}

const entryBase = process.argv[1] ? path.basename(process.argv[1]) : '';
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === __filename &&
  (entryBase === 'server.ts' || entryBase === 'server.js')
) {
  const app = createApp(defaultProjectStore);
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[haiwell-cloud-scada-mcp] headless server listening on http://0.0.0.0:${PORT} (${HAIWELL_TOOLS.length} tools, ZERO UI)`
    );
  });
  const shutdown = (signal: string) => {
    console.log(`[haiwell-cloud-scada-mcp] received ${signal}, shutting down gracefully...`);
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

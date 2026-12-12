/**
 * Shared Dual-Spec (2026-07-28 + 2025-03-26) Stdio Transport Wrapper.
 *
 * Enforces the #1 `build-server` principle: NEVER write logs to stdout (stderr only),
 * while natively answering `server/discover` probes, negotiating per-request `_meta`,
 * executing stateless MRTR form/URL elicitations, and decorating 2026-07-28 results.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getMcpServerInstructions } from './createMcpServer';
import {
  buildServerDiscoverResult,
  decorate2026JsonRpcResponse,
  evaluatePostCallUrlElicitation,
  evaluatePreCallElicitation,
  extractMcpRequestContext,
  type McpRequestContext,
} from './mcp2026Protocol';
import { normalizeAgentArgs, type ToolProfile } from './toolRegistry';

export async function connectStdioDualSpec(
  server: McpServer,
  profile: ToolProfile
): Promise<StdioServerTransport> {
  const transport = new StdioServerTransport();
  const pending2026Contexts = new Map<string, McpRequestContext>();

  const origSend = transport.send.bind(transport);
  transport.send = async (message: Parameters<typeof origSend>[0]) => {
    const msg = message as unknown as Record<string, unknown>;
    const idKey = msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : null;
    if (idKey && pending2026Contexts.has(idKey)) {
      const ctx = pending2026Contexts.get(idKey)!;
      pending2026Contexts.delete(idKey);

      const resObj =
        msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
          ? (msg.result as Record<string, unknown>)
          : undefined;
      if (resObj && resObj.structuredContent && typeof resObj.structuredContent === 'object') {
        const urlElicit = evaluatePostCallUrlElicitation(
          resObj.structuredContent as Record<string, unknown>,
          ctx
        );
        if (urlElicit) {
          return origSend({
            jsonrpc: '2.0',
            id: msg.id as string | number,
            result: urlElicit,
          } as unknown as Parameters<typeof origSend>[0]);
        }
      }

      const decorated = decorate2026JsonRpcResponse(msg, ctx.protocolVersion);
      return origSend(decorated as unknown as Parameters<typeof origSend>[0]);
    }
    return origSend(message);
  };

  await server.connect(transport);

  const origOnMessage = transport.onmessage;
  if (origOnMessage) {
    transport.onmessage = (message) => {
      if (message && typeof message === 'object' && !Array.isArray(message)) {
        const msg = message as unknown as Record<string, unknown>;
        const ctx = extractMcpRequestContext(msg);

        // Native 2026-07-28 stateless discovery probe on stdio
        if (msg.method === 'server/discover') {
          const discoverPayload = {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: buildServerDiscoverResult(profile, getMcpServerInstructions(profile)),
          };
          void origSend(discoverPayload as unknown as Parameters<typeof origSend>[0]).catch((err) => {
            console.error('[haiwell-cloud-scada-mcp] failed to send server/discover response:', err);
          });
          return;
        }

        if (ctx.is2026 && msg.id !== undefined && msg.id !== null) {
          if (pending2026Contexts.size > 512) {
            const firstKey = pending2026Contexts.keys().next().value;
            if (firstKey !== undefined) pending2026Contexts.delete(firstKey);
          }
          pending2026Contexts.set(String(msg.id), ctx);
        }

        if (msg.method === 'tools/call') {
          const params =
            msg.params && typeof msg.params === 'object'
              ? ({ ...(msg.params as Record<string, unknown>) } as Record<string, unknown>)
              : {};
          const normalizedArgs = normalizeAgentArgs(params.arguments);

          if (ctx.is2026 && typeof params.name === 'string') {
            const elicit = evaluatePreCallElicitation(params.name, normalizedArgs, ctx);
            if (elicit.action === 'elicit' && elicit.inputRequiredResult) {
              if (msg.id !== undefined && msg.id !== null) pending2026Contexts.delete(String(msg.id));
              void origSend({
                jsonrpc: '2.0',
                id: msg.id ?? null,
                result: elicit.inputRequiredResult,
              } as unknown as Parameters<typeof origSend>[0]).catch((err) => {
                console.error('[haiwell-cloud-scada-mcp] failed to send elicitation response:', err);
              });
              return;
            }
            if (elicit.action === 'cancelled') {
              if (msg.id !== undefined && msg.id !== null) pending2026Contexts.delete(String(msg.id));
              void origSend(
                decorate2026JsonRpcResponse(
                  {
                    jsonrpc: '2.0',
                    id: msg.id ?? null,
                    result: {
                      isError: false,
                      content: [{ type: 'text', text: elicit.cancelMessage ?? 'Action cancelled.' }],
                      structuredContent: { ok: false, cancelled: true, message: elicit.cancelMessage },
                    },
                  },
                  ctx.protocolVersion
                ) as unknown as Parameters<typeof origSend>[0]
              ).catch((err) => {
                console.error('[haiwell-cloud-scada-mcp] failed to send cancel response:', err);
              });
              return;
            }
            params.arguments = elicit.mergedArgs;
          } else {
            params.arguments = normalizedArgs;
          }

          origOnMessage({ ...msg, params } as unknown as Parameters<typeof origOnMessage>[0]);
          return;
        }
      }
      origOnMessage(message);
    };
  }

  return transport;
}

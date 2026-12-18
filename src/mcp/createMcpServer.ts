/**
 * Shared @modelcontextprotocol/sdk McpServer factory binding:
 * - Default ultra-cheap `gateway` profile (3 progressive-disclosure meta-tools:
 *   haiwell_discover, haiwell_call, haiwell_execute — ~950 tokens total on wire!)
 * - Optional direct profiles (`core`, `hmi`, `plc`, `iiot`, `all`) with pruned
 *   deterministic schemas, zero repeated outputSchema bloat, and automatic
 *   artifact spillover for multi-KB outputs.
 * - Static resources, dynamic project/screen ResourceTemplates, and the new
 *   `haiwell://artifact/{artifactId}` ResourceTemplate for lossless artifact reading.
 */

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { defaultArtifactStore, shapeToolResultForMcp, type ArtifactStore } from './artifactStore';
import { GATEWAY_TOOL_SPECS, invokeGatewayTool } from './gatewayEngine';
import {
  buildHmiPreviewAppHtml,
  HMI_PREVIEW_APP_META,
  HMI_PREVIEW_APP_MIME,
  HMI_PREVIEW_APP_URI,
} from './hmiPreviewApp';
import { resolveVisualUiMeta } from './mcp2026Protocol';
import { compileProjectPdfDossier } from './pdfDossierCompiler';
import { defaultProjectStore, type HaiwellProjectStore } from './projectStore';
import { SERVER_VERSION } from './version';
import {
  buildPromptMessages,
  HAIWELL_PROMPTS,
  HAIWELL_RESOURCES,
  readHaiwellResource,
} from './resourcesAndPrompts';
import {
  getToolAnnotations,
  getToolsForProfile,
  invokeHaiwellTool,
  type ToolProfile,
} from './toolRegistry';
import { buildMcpToolResponse, type ToolResultEnvelope } from './toolResponseFormatter';

const GATEWAY_INSTRUCTIONS =
  'Haiwell Cloud SCADA 3.50.x headless MCP gateway (76 industrial tools across 15 domains; supports MCP 2026-07-28 & 2025-03-26). ' +
  'Use haiwell_discover(query/domain/executionMode/names) to search tools & hydrate schemas on demand; ' +
  'haiwell_call(tool,args) for one-off calls; haiwell_execute(mode="pipeline"|"code") to batch multi-step workflows in 1 turn without intermediate token bloat. ' +
  'Use haiwell_project_export_pdf to compile downloadable vector PDF engineering dossiers (HTTP URL, MCP binary blob, or sandboxed local save). ' +
  'Large artifacts (.hwExport XML, SVGs, PDFs, scripts) spill to haiwell://artifact/<id> receipts by default (pass inline:true to include raw text or render inline in ui://haiwell/hmi-preview). ' +
  'Physical PLC writes and hardware HMI deploys always require out-of-band human approval.';

const DIRECT_INSTRUCTIONS =
  'Headless Haiwell Cloud SCADA 3.50.x MCP server (MCP 2026-07-28 & 2025-03-26). Validate PLC addresses/IEC 61131-3 logic, run HMI design/spatial audits & FAT before export, and use haiwell_project_export_pdf for complete downloadable vector PDF dossiers. ' +
  'Large outputs spill to haiwell://artifact/<id> receipts by default (pass inline:true to include full content or render inline in ui://haiwell/hmi-preview).';

export function getMcpServerInstructions(profile: ToolProfile): string {
  return profile === 'gateway' ? GATEWAY_INSTRUCTIONS : DIRECT_INSTRUCTIONS;
}

export function createHaiwellMcpServer(
  store: HaiwellProjectStore = defaultProjectStore,
  profile: ToolProfile = 'gateway',
  artifactStore: ArtifactStore = defaultArtifactStore
): McpServer {
  const server = new McpServer(
    {
      name: 'haiwell-cloud-scada-mcp',
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: getMcpServerInstructions(profile),
    }
  );

  if (profile === 'gateway') {
    // Ultra-cheap 3-tool progressive-disclosure + Code Mode / Pipeline gateway (~1K tokens total!)
    for (const spec of GATEWAY_TOOL_SPECS) {
      server.registerTool(
        spec.name,
        {
          title: spec.title,
          description: spec.description,
          inputSchema: spec.inputShape,
          annotations: spec.annotations,
        },
        async (args: Record<string, unknown>) => {
          const result = await invokeGatewayTool(spec.name, args, store, artifactStore);
          const uiMeta = resolveVisualUiMeta(spec.name, args);
          return buildMcpToolResponse(result as unknown as ToolResultEnvelope, { uiMeta });
        }
      );
    }
  } else {
    // Direct profile (core|hmi|plc|iiot|all) sorted deterministically for prompt-cache stability,
    // without repeated outputSchema bloat, and with automatic artifact spillover on responses.
    const sortedTools = [...getToolsForProfile(profile)].sort((a, b) => a.name.localeCompare(b.name));
    for (const tool of sortedTools) {
      const inputSchemaShape: Record<string, z.ZodTypeAny> = {
        ...tool.inputSchema.shape,
        ...(tool.safetyTier !== 'read'
          ? {
              idempotencyKey: z.string().max(128).optional(),
              expectedRevision: z.number().int().min(0).optional(),
            }
          : {}),
        inline: z.boolean().optional(),
      };
      const toolUiMeta = resolveVisualUiMeta(tool.name);
      server.registerTool(
        tool.name,
        {
          title: tool.haiwellFeature,
          description: `[${tool.executionMode}|${tool.domain}|${tool.safetyTier}] ${tool.description}`,
          inputSchema: inputSchemaShape,
          annotations: getToolAnnotations(tool),
          ...(toolUiMeta ? { _meta: toolUiMeta } : {}),
        },
        async (args: Record<string, unknown>) => {
          const inline = args?.inline === true;
          const cleanArgs: Record<string, unknown> = { ...(args ?? {}) };
          delete cleanArgs.inline;
          const raw = await invokeHaiwellTool(tool.name, cleanArgs, store, artifactStore);
          const { result } = shapeToolResultForMcp(raw, { inline, artifactStore });
          return buildMcpToolResponse(result as unknown as ToolResultEnvelope, { uiMeta: toolUiMeta });
        }
      );
    }
  }

  // Register static MCP resources (including inline MCP App ui://haiwell/hmi-preview)
  for (const resource of HAIWELL_RESOURCES) {
    if (resource.uri === HMI_PREVIEW_APP_URI) {
      server.registerResource(
        resource.name,
        HMI_PREVIEW_APP_URI,
        {
          description: resource.description,
          mimeType: HMI_PREVIEW_APP_MIME,
          _meta: HMI_PREVIEW_APP_META,
        },
        async () => ({
          contents: [
            {
              uri: HMI_PREVIEW_APP_URI,
              mimeType: HMI_PREVIEW_APP_MIME,
              text: buildHmiPreviewAppHtml(),
              _meta: HMI_PREVIEW_APP_META,
            },
          ],
        })
      );
      continue;
    }
    server.registerResource(
      resource.name,
      resource.uri,
      {
        description: resource.description,
        mimeType: resource.mimeType,
      },
      async () => {
        const payload = readHaiwellResource(resource.uri, store, artifactStore);
        return {
          contents: [
            {
              uri: resource.uri,
              mimeType: payload.mimeType,
              text: payload.text,
            },
          ],
        };
      }
    );
  }

  // Register dynamic Vector PDF Engineering Dossier ResourceTemplate BEFORE generic {section}
  // so `haiwell://project/{projectId}/documentation.pdf` resolves to the binary PDF blob handler.
  server.registerResource(
    'Dynamic Project PDF Engineering Dossier',
    new ResourceTemplate('haiwell://project/{projectId}/documentation.pdf', {
      list: async () => ({
        resources: store.listProjects().map((p) => ({
          uri: `haiwell://project/${p.id}/documentation.pdf`,
          name: `${p.id}-dossier-rev${p.revision}.pdf`,
          mimeType: 'application/pdf',
        })),
      }),
    }),
    {
      description:
        'Full vector PDF engineering documentation package (HMI diagrams, network topology, variables/I/O, PLC logic, alarms, IIoT, safety audit) as a binary MCP blob.',
      mimeType: 'application/pdf',
    },
    async (uri, variables) => {
      const projectId = String(variables.projectId ?? '');
      const project = store.getProject(projectId);
      const compiled = await compileProjectPdfDossier(project);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/pdf',
            blob: compiled.buffer.toString('base64'),
          },
        ],
      };
    }
  );

  // Register dynamic MCP ResourceTemplates so ANY agent-created project/screen/artifact is readable!
  server.registerResource(
    'Dynamic Project Artifact',
    new ResourceTemplate('haiwell://project/{projectId}/{section}', {
      list: async () => ({
        resources: store.listProjects().flatMap((p) =>
          (['summary', 'tree', 'opcua-nodeset2', 'safety-audit', 'export-bundle', 'tags-csv'] as const).map((sec) => ({
            uri: `haiwell://project/${p.id}/${sec}`,
            name: `${p.id} (${sec})`,
            mimeType: sec === 'opcua-nodeset2' ? 'application/xml' : sec === 'tags-csv' ? 'text/csv' : 'application/json',
          }))
        ),
      }),
    }),
    {
      description: 'Read summary, tree, opcua-nodeset2, safety-audit, export-bundle, or tags-csv for any projectId.',
    },
    async (uri) => {
      const payload = readHaiwellResource(uri.href, store, artifactStore);
      return {
        contents: [{ uri: uri.href, mimeType: payload.mimeType, text: payload.text }],
      };
    }
  );

  server.registerResource(
    'Dynamic HMI Screen SVG',
    new ResourceTemplate('haiwell://project/{projectId}/screen/{screenId}/svg', {
      list: async () => ({
        resources: store.listProjects().flatMap((p) => {
          const prj = store.getProject(p.id);
          return prj.screens.map((s) => ({
            uri: `haiwell://project/${p.id}/screen/${s.id}/svg`,
            name: `${p.id}/${s.id}.svg`,
            mimeType: 'image/svg+xml',
          }));
        }),
      }),
    }),
    {
      description: 'Deterministic SVG blueprint for any screenId inside any projectId.',
      mimeType: 'image/svg+xml',
    },
    async (uri) => {
      const payload = readHaiwellResource(uri.href, store, artifactStore);
      return {
        contents: [{ uri: uri.href, mimeType: payload.mimeType, text: payload.text }],
      };
    }
  );

  // Register dynamic Spilled Artifact ResourceTemplates (full text/binary and line-sliced)
  server.registerResource(
    'Spilled Tool Artifact',
    new ResourceTemplate('haiwell://artifact/{artifactId}', {
      list: async () => ({
        resources: artifactStore.list().map((a) => ({
          uri: `haiwell://artifact/${a.artifactId}`,
          name: a.fileName ?? `${a.sourceTool}:${a.fieldName}`,
          mimeType: a.mimeType,
        })),
      }),
    }),
    {
      description: 'Read full lossless content of any spilled tool artifact (.hwExport XML, SVG, PDF dossier blob, scripts, catalogs).',
    },
    async (uri) => {
      const payload = readHaiwellResource(uri.href, store, artifactStore);
      if (payload.blob !== undefined) {
        return {
          contents: [{ uri: uri.href, mimeType: payload.mimeType, blob: payload.blob }],
        };
      }
      return {
        contents: [{ uri: uri.href, mimeType: payload.mimeType, text: payload.text }],
      };
    }
  );

  server.registerResource(
    'Spilled Tool Artifact Slice',
    new ResourceTemplate('haiwell://artifact/{artifactId}/lines/{startLine}/{endLine}', {
      list: undefined,
    }),
    {
      description: 'Read paginated line-sliced JSON chunk of any spilled tool artifact.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const payload = readHaiwellResource(uri.href, store, artifactStore);
      return {
        contents: [{ uri: uri.href, mimeType: payload.mimeType, text: payload.text }],
      };
    }
  );

  // Register all reusable Agent Skill Prompts
  for (const prompt of HAIWELL_PROMPTS) {
    const argShape: Record<string, z.ZodString | z.ZodOptional<z.ZodString>> = {};
    for (const arg of prompt.arguments) {
      argShape[arg.name] = arg.required
        ? z.string().describe(arg.description)
        : z.string().optional().describe(arg.description);
    }

    server.registerPrompt(
      prompt.name,
      {
        description: prompt.description,
        argsSchema: argShape,
      },
      async (args) => ({
        description: prompt.description,
        messages: buildPromptMessages(prompt.name, args),
      })
    );
  }

  return server;
}

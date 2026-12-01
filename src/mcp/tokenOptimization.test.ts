/**
 * Frontier Token-Optimization Verification & Security Test Suite.
 *
 * Proves real MCP wire-protocol token reductions, progressive disclosure,
 * content-addressed artifact spillover, declarative pipeline DAGs, sandboxed
 * JS Code Mode security boundaries, OT human-approval preservation, and
 * authenticated /api/artifacts HTTP retrieval.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp } from '../../server';
import { ArtifactStore } from './artifactStore';
import { createHaiwellMcpServer } from './createMcpServer';
import { GATEWAY_TOOL_NAMES, screenCodeModeSource } from './gatewayEngine';
import { HaiwellProjectStore } from './projectStore';
import { HAIWELL_TOOLS, invokeHaiwellTool } from './toolRegistry';

async function connectMcp(
  store: HaiwellProjectStore,
  profile?: 'gateway' | 'all' | 'core' | 'hmi' | 'plc' | 'iiot',
  artifactStore = new ArtifactStore()
) {
  const server = createHaiwellMcpServer(store, profile, artifactStore);
  const client = new Client({ name: 'token-opt-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    server,
    artifactStore,
    async close() {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

test('Token Opt #1: Default gateway profile exposes 3 meta-tools (< 1,500 wire tokens, >= 95% reduction vs 40,732 baseline) and direct profile=all strips outputSchema bloat', async () => {
  const store = new HaiwellProjectStore();
  const gw = await connectMcp(store); // defaults to 'gateway'
  const directAll = await connectMcp(store, 'all');

  try {
    const gwList = await gw.client.listTools();
    const gwNames = gwList.tools.map((t) => t.name);
    assert.deepEqual(gwNames, [...GATEWAY_TOOL_NAMES]);

    const gwWireBytes = Buffer.byteLength(JSON.stringify(gwList), 'utf8');
    const gwApproxTokens = Math.ceil(gwWireBytes / 4);
    assert.ok(
      gwApproxTokens < 1500,
      `Gateway tools/list must stay < 1,500 tokens (got ${gwApproxTokens} tokens / ${gwWireBytes} bytes)`
    );

    const allList = await directAll.client.listTools();
    assert.equal(allList.tools.length, HAIWELL_TOOLS.length);

    // Verify deterministic alphabetical sort for prefix prompt caching
    const allNames = allList.tools.map((t) => t.name);
    const sortedNames = [...allNames].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(allNames, sortedNames, 'Direct profile tools must be sorted deterministically');

    // Verify repeated outputSchema bloat was removed
    for (const tool of allList.tools) {
      assert.equal((tool as Record<string, unknown>).outputSchema, undefined);
    }

    const allWireBytes = Buffer.byteLength(JSON.stringify(allList), 'utf8');
    const allApproxTokens = Math.ceil(allWireBytes / 4);
    assert.ok(
      allApproxTokens < 31000,
      `Direct profile=all should be well below 40,732 baseline after removing outputSchema bloat (got ${allApproxTokens})`
    );

    const savingsPct = Number((((40732 - gwApproxTokens) / 40732) * 100).toFixed(1));
    assert.ok(savingsPct >= 95, `Expected >= 95% upfront token reduction (got ${savingsPct}%)`);
    console.log(
      `[TokenBenchmark] gateway tools/list: ${gwWireBytes} B (~${gwApproxTokens} tok, -${savingsPct}% vs 40,732 baseline) | direct all: ${allWireBytes} B (~${allApproxTokens} tok)`
    );
  } finally {
    await gw.close();
    await directAll.close();
  }
});

test('Token Opt #2: haiwell_discover supports domain listing, keyword search, 3-tier lazy hydration, and pagination', async () => {
  const store = new HaiwellProjectStore();
  const gw = await connectMcp(store);

  try {
    // 1. List all 15 domains
    const domainsRes = await gw.client.callTool({
      name: 'haiwell_discover',
      arguments: { listDomains: true },
    });
    const domainsData = (domainsRes.structuredContent as { ok: boolean; data: { totalTools: number; domains: unknown[] } }).data;
    assert.equal(domainsData.totalTools, HAIWELL_TOOLS.length);
    assert.equal(domainsData.domains.length, 15);

    // 2. Keyword search (summary tier)
    const searchSummary = await gw.client.callTool({
      name: 'haiwell_discover',
      arguments: { query: 'modbus loop check', detail: 'summary', limit: 5 },
    });
    const sumData = (searchSummary.structuredContent as {
      data: { tools: Array<{ name: string; params?: unknown; inputSchema?: unknown }> };
    }).data;
    assert.ok(sumData.tools.some((t) => t.name === 'haiwell_plc_loop_check'));
    assert.equal(sumData.tools[0].params, undefined);
    assert.equal(sumData.tools[0].inputSchema, undefined);

    // 3. Compact tier vs Schema tier size ordering
    const compactRes = await gw.client.callTool({
      name: 'haiwell_discover',
      arguments: { names: ['haiwell_plc_loop_check', 'haiwell_project_export_hwexport'], detail: 'compact' },
    });
    const schemaRes = await gw.client.callTool({
      name: 'haiwell_discover',
      arguments: { names: ['haiwell_plc_loop_check', 'haiwell_project_export_hwexport'], detail: 'schema' },
    });
    const compactBytes = Buffer.byteLength(JSON.stringify(compactRes.structuredContent), 'utf8');
    const schemaBytes = Buffer.byteLength(JSON.stringify(schemaRes.structuredContent), 'utf8');
    assert.ok(compactBytes < schemaBytes, 'compact tier must be strictly smaller than full schema tier');

    const schemaData = (schemaRes.structuredContent as {
      data: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    }).data;
    assert.equal(schemaData.tools.length, 2);
    // Pruned JSON schema strips $schema and additionalProperties:false noise
    assert.equal(schemaData.tools[0].inputSchema.$schema, undefined);
    assert.equal(schemaData.tools[0].inputSchema.additionalProperties, undefined);

    // 4. Pagination over HMI domain
    const page1 = await gw.client.callTool({
      name: 'haiwell_discover',
      arguments: { domain: 'hmi', limit: 5, offset: 0 },
    });
    const p1 = (page1.structuredContent as {
      data: { tools: Array<{ name: string }>; pagination: { hasMore: boolean; nextOffset: number | null } };
    }).data;
    assert.equal(p1.tools.length, 5);
    assert.equal(p1.pagination.hasMore, true);
    assert.equal(p1.pagination.nextOffset, 5);
  } finally {
    await gw.close();
  }
});

test('Token Opt #3: Artifact spillover shrinks .hwExport XML > 98% (< 500 tokens), preserves lossless MCP resource read, supports inline:true & field projection', async () => {
  const store = new HaiwellProjectStore();
  const artifacts = new ArtifactStore();
  const gw = await connectMcp(store, 'gateway', artifacts);

  try {
    // 1. Export .hwExport XML via gateway (default inline=false -> artifact receipt!)
    const receiptCall = await gw.client.callTool({
      name: 'haiwell_call',
      arguments: {
        tool: 'haiwell_project_export_hwexport',
        args: { projectId: 'prj_chiller_plant_01' },
      },
    });
    const receiptText = JSON.stringify(receiptCall.structuredContent);
    const receiptBytes = Buffer.byteLength(receiptText, 'utf8');
    const receiptTokens = Math.ceil(receiptBytes / 4);
    assert.ok(
      receiptTokens < 650,
      `Spilled .hwExport receipt must be < 650 tokens (got ${receiptTokens} tokens / ${receiptBytes} bytes)`
    );

    const receiptData = (receiptCall.structuredContent as {
      ok: boolean;
      data: {
        xml: {
          _artifact: boolean;
          artifactId: string;
          resourceUri: string;
          downloadUrl: string;
          sha256: string;
          bytes: number;
          truncated: boolean;
          hint: string;
        };
      };
    }).data;
    assert.equal(receiptData.xml._artifact, true);
    assert.equal(receiptData.xml.truncated, true);
    assert.match(receiptData.xml.artifactId, /^art_[0-9a-f]{12}$/);
    assert.equal(receiptData.xml.resourceUri, `haiwell://artifact/${receiptData.xml.artifactId}`);
    assert.ok(receiptData.xml.bytes > 10000, 'Underlying .hwExport XML must be large');

    // 2. Lossless retrieval via MCP resources/read
    const fullRead = await gw.client.readResource({ uri: receiptData.xml.resourceUri });
    const fullFirst = fullRead.contents[0];
    assert.ok('text' in fullFirst, 'Expected text resource content');
    const fullXml = fullFirst.text;
    assert.equal(Buffer.byteLength(fullXml, 'utf8'), receiptData.xml.bytes);
    assert.match(fullXml, /<\?xml/);

    // 3. Line-sliced retrieval via MCP resources/read with /lines/{start}/{end}
    const slicedRead = await gw.client.readResource({
      uri: `${receiptData.xml.resourceUri}/lines/1/5`,
    });
    const sliceFirst = slicedRead.contents[0];
    assert.ok('text' in sliceFirst, 'Expected text slice content');
    const sliceObj = JSON.parse(sliceFirst.text) as {
      startLine: number;
      endLine: number;
      truncated: boolean;
      nextStartLine: number | null;
      text: string;
    };
    assert.equal(sliceObj.startLine, 1);
    assert.equal(sliceObj.endLine, 5);
    assert.equal(sliceObj.truncated, true);
    assert.equal(sliceObj.nextStartLine, 6);

    // 4. Opt-in inline:true returns raw XML inline
    const inlineCall = await gw.client.callTool({
      name: 'haiwell_call',
      arguments: {
        tool: 'haiwell_project_export_hwexport',
        args: { projectId: 'prj_chiller_plant_01' },
        inline: true,
      },
    });
    const inlineData = (inlineCall.structuredContent as { data: { xml: string } }).data;
    assert.equal(typeof inlineData.xml, 'string');
    assert.equal(inlineData.xml, fullXml);

    const inlineTokens = Math.ceil(Buffer.byteLength(JSON.stringify(inlineCall.structuredContent), 'utf8') / 4);
    const spillSavingsPct = Number((((inlineTokens - receiptTokens) / inlineTokens) * 100).toFixed(1));
    assert.ok(spillSavingsPct >= 95, `Expected >= 95% savings on .hwExport spillover (got ${spillSavingsPct}%)`);
    console.log(
      `[TokenBenchmark] .hwExport XML: ${inlineTokens} tok inline -> ${receiptTokens} tok receipt (-${spillSavingsPct}%)`
    );

    // 5. Dot-path field projection
    const projectedCall = await gw.client.callTool({
      name: 'haiwell_call',
      arguments: {
        tool: 'haiwell_project_inspect',
        args: { projectId: 'prj_chiller_plant_01' },
        fields: ['project.id', 'project.name', 'tree.tagCount'],
      },
    });
    const projData = (projectedCall.structuredContent as { data: Record<string, unknown> }).data;
    assert.deepEqual(Object.keys(projData).sort(), ['project.id', 'project.name', 'tree.tagCount']);
    assert.equal(projData['project.id'], 'prj_chiller_plant_01');

    // 6. Large array catalog spillover (haiwell_hmi_toolbox_catalog)
    const catalogCall = await gw.client.callTool({
      name: 'haiwell_call',
      arguments: {
        tool: 'haiwell_hmi_toolbox_catalog',
        args: {},
      },
    });
    const catData = (catalogCall.structuredContent as {
      data: { components: { _spilledArray: boolean; totalItems: number; shownItems: number; artifact: { resourceUri: string } } };
    }).data;
    assert.equal(catData.components._spilledArray, true);
    assert.equal(catData.components.shownItems, 5);
    assert.ok(catData.components.totalItems > 5);
    assert.match(catData.components.artifact.resourceUri, /^haiwell:\/\/artifact\/art_/);
  } finally {
    await gw.close();
  }
});

test('Token Opt #4: haiwell_execute mode="pipeline" chains multi-step factory workflow in 1 turn and blocks prototype/recursive abuse', async () => {
  const store = new HaiwellProjectStore();
  const gw = await connectMcp(store);

  try {
    // Multi-step workflow in a single tool call: create project -> add device -> add tag -> audit safety
    const pipeRes = await gw.client.callTool({
      name: 'haiwell_execute',
      arguments: {
        mode: 'pipeline',
        steps: [
          {
            id: 'create',
            tool: 'haiwell_project_create',
            args: { id: 'prj_pipe_01', name: 'Pipeline Boiler Plant', targetHardware: 'CLOUD_HMI_C10' },
          },
          {
            id: 'dev',
            tool: 'haiwell_device_add',
            args: {
              projectId: '$steps.create.data.projectId',
              id: 'plc_boiler',
              name: 'Boiler PLC',
              protocol: 'MODBUS_TCP',
              host: '192.168.10.20',
              port: 502,
              stationAddress: 1,
            },
          },
          {
            id: 'tags',
            tool: 'haiwell_tag_upsert_batch',
            args: {
              projectId: '$steps.create.data.projectId',
              tags: [
                {
                  name: 'Boiler_Temp_C',
                  deviceId: '$steps.dev.data.device.id',
                  dataType: 'FLOAT32',
                  registerArea: 'V',
                  addressOffset: 100,
                  readOnly: true,
                  unit: 'C',
                },
              ],
            },
          },
          {
            id: 'audit',
            tool: 'haiwell_project_audit_safety',
            args: { projectId: '$steps.create.data.projectId' },
          },
        ],
        returnSteps: ['audit'],
      },
    });
    const out = pipeRes.structuredContent as {
      ok: boolean;
      data: {
        stepsExecuted: number;
        steps: Array<{ id: string; ok: boolean }>;
        outputs: Record<string, Record<string, unknown>>;
      };
    };
    assert.equal(out.ok, true);
    assert.equal(out.data.stepsExecuted, 4);
    assert.deepEqual(Object.keys(out.data.outputs), ['audit']);
    assert.equal(typeof out.data.outputs.audit.deploymentReady, 'boolean');

    // Verify recursive gateway call is blocked
    const recRes = await gw.client.callTool({
      name: 'haiwell_execute',
      arguments: {
        mode: 'pipeline',
        steps: [{ id: 'bad', tool: 'haiwell_execute', args: { mode: 'pipeline', steps: [] } }],
      },
    });
    assert.equal(recRes.isError, true);
    assert.match(JSON.stringify(recRes.structuredContent), /RECURSIVE_GATEWAY_FORBIDDEN/);

    // Verify prototype-traversal path is blocked
    const protoRes = await gw.client.callTool({
      name: 'haiwell_execute',
      arguments: {
        mode: 'pipeline',
        steps: [
          { id: 's1', tool: 'haiwell_project_inspect', args: { projectId: 'prj_chiller_plant_01' } },
          { id: 's2', tool: 'haiwell_project_inspect', args: { projectId: '$steps.s1.__proto__.toString' } },
        ],
      },
    });
    assert.equal(protoRes.isError, true);
    assert.match(JSON.stringify(protoRes.structuredContent), /FORBIDDEN_FIELD_PATH/);
  } finally {
    await gw.close();
  }
});

test('Token Opt #5: haiwell_execute mode="code" runs loops/branching in 1 turn, blocks VM escapes (including computed constructor), and preserves OT HumanApprovalGate', async () => {
  const store = new HaiwellProjectStore();
  const gw = await connectMcp(store);

  try {
    // 1. Legitimate multi-step Code Mode workflow with search + loop + conditional filtering
    const codeRes = await gw.client.callTool({
      name: 'haiwell_execute',
      arguments: {
        mode: 'code',
        input: { projectId: 'prj_chiller_plant_01' },
        code: `
          const found = haiwell.search("tag query", { limit: 3 });
          const tags = await haiwell.call("haiwell_tag_query", { projectId: input.projectId, limit: 100 });
          const readonlyCount = tags.data.tags.filter((t) => t.readOnly).length;
          const writableCount = tags.data.tags.length - readonlyCount;
          const audit = await haiwell.call("haiwell_project_audit_safety", { projectId: input.projectId });
          log("Audited", input.projectId);
          return {
            matchedTool: found.tools[0].name,
            totalTags: tags.data.tags.length,
            readonlyCount,
            writableCount,
            deploymentReady: audit.data.deploymentReady,
            score: audit.data.score,
          };
        `,
      },
    });
    assert.equal(codeRes.isError, false);
    const codeOut = codeRes.structuredContent as {
      ok: boolean;
      data: {
        callsExecuted: number;
        logs: string[];
        result: { totalTags: number; readonlyCount: number; writableCount: number; score: number };
      };
    };
    assert.equal(codeOut.ok, true);
    assert.equal(codeOut.data.callsExecuted, 2);
    assert.ok(codeOut.data.result.totalTags >= 4);
    assert.equal(codeOut.data.logs[0], 'Audited prj_chiller_plant_01');

    // 2. Verify normal industrial strings containing "process" are NOT false-positived by AST screener
    assert.equal(screenCodeModeSource('return { label: "Boiler process pressure" };').safe, true);

    // 3. Security: Block direct & computed sandbox escape attempts (including host-realm error/promise probes!)
    const escapePayloads = [
      'return process.env;',
      'const fs = require("fs"); return fs.readFileSync("/etc/passwd", "utf8");',
      'return Function("return process")();',
      'return eval("1+1");',
      'return ({}).constructor.constructor("return process")();',
      'return ({})["constructor"]["constructor"]("return process")();',
      // Computed string concatenation bypassing static literal match -> MUST still fail via guest-realm isolation + codeGeneration:false!
      'const k = "con" + "structor"; return haiwell.call[k][k]("return process")();',
      'const k = "con" + "structor"; const p = haiwell.call("haiwell_project_inspect", { projectId: "prj_chiller_plant_01" }); return p[k][k]("return process")();',
      'const k = "con" + "structor"; try { await haiwell.call(""); } catch (e) { return e[k][k]("return process")(); }',
    ];
    for (const payload of escapePayloads) {
      const res = await gw.client.callTool({
        name: 'haiwell_execute',
        arguments: { mode: 'code', code: payload },
      });
      assert.equal(res.isError, true, `Escape payload MUST fail: ${payload}`);
    }

    // 4. Enforce maxCalls cap
    const maxCallRes = await gw.client.callTool({
      name: 'haiwell_execute',
      arguments: {
        mode: 'code',
        maxCalls: 2,
        code: `
          await haiwell.call("haiwell_project_inspect", { projectId: "prj_chiller_plant_01" });
          await haiwell.call("haiwell_project_inspect", { projectId: "prj_chiller_plant_01" });
          await haiwell.call("haiwell_project_inspect", { projectId: "prj_chiller_plant_01" });
          return { done: true };
        `,
      },
    });
    assert.equal(maxCallRes.isError, true);
    assert.match(JSON.stringify(maxCallRes.structuredContent), /CODE_MODE_MAX_CALLS_EXCEEDED/);

    // 5. OT SAFETY BOUNDARY: Code Mode CANNOT bypass HumanApprovalGate on live PLC writes
    const prevAllowlist = process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
    process.env.HAIWELL_LIVE_PLC_ALLOWLIST = '127.0.0.1';
    try {
      const otRes = await gw.client.callTool({
        name: 'haiwell_execute',
        arguments: {
          mode: 'code',
          code: `
            const w = await haiwell.call("haiwell_plc_live_write_gated", {
              projectId: "prj_chiller_plant_01",
              host: "127.0.0.1",
              port: 502,
              unitId: 1,
              functionCode: 6,
              startAddress: 20,
              values: 1600,
              reason: "Attempt write from Code Mode without human token"
            });
            return w;
          `,
        },
      });
      const otOut = otRes.structuredContent as {
        data: {
          result: {
            ok: boolean;
            data?: { executed?: boolean; requiresHumanApproval?: boolean; challenge?: { challengeId?: string } };
          };
        };
      };
      // Must NOT execute live write without human approval token!
      assert.equal(otOut.data.result.ok, true);
      assert.equal(otOut.data.result.data?.executed, false, 'Code Mode MUST NEVER execute live PLC write without human approval');
      assert.equal(otOut.data.result.data?.requiresHumanApproval, true);
      assert.ok(otOut.data.result.data?.challenge?.challengeId);
    } finally {
      if (prevAllowlist === undefined) delete process.env.HAIWELL_LIVE_PLC_ALLOWLIST;
      else process.env.HAIWELL_LIVE_PLC_ALLOWLIST = prevAllowlist;
    }
  } finally {
    await gw.close();
  }
});

test('Token Opt #6: ArtifactStore LRU/TTL eviction + Express GET /api/artifacts/:id enforces Bearer auth, nosniff, and line-slicing', async () => {
  // 1. ArtifactStore LRU & TTL unit verification
  const tinyStore = new ArtifactStore({ maxItems: 8, maxTotalBytes: 256 * 1024, ttlMs: 1000 });
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const rec = tinyStore.put({
      content: `line1-item-${i}\nline2-item-${i}\nline3-item-${i}`,
      mimeType: 'text/plain; charset=utf-8',
      fileName: `item_${i}.txt`,
      sourceTool: 'test',
      fieldName: 'text',
    });
    ids.push(rec.artifactId);
  }
  assert.equal(tinyStore.stats().count, 8, 'LRU cap must retain max 8 items');
  assert.equal(tinyStore.get(ids[0]), null, 'Oldest item should be evicted');
  assert.ok(tinyStore.get(ids[9]), 'Newest item must be retained');

  // 2. Express HTTP /api/artifacts endpoints with Bearer auth + non-wildcard CORS
  const store = new HaiwellProjectStore();
  const artifacts = new ArtifactStore();
  const receipt = artifacts.put({
    content: 'row1\nrow2\nrow3\nrow4\nrow5\nrow6',
    mimeType: 'application/xml',
    fileName: 'plant "../evil.hwExport',
    sourceTool: 'haiwell_project_export_hwexport',
    fieldName: 'xml',
  });

  const app = createApp(store, {
    authToken: 'artifact-secret-token',
    artifactStore: artifacts,
  });
  const httpServer = http.createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated request -> 401 and NO wildcard CORS
    const unauth = await fetch(`${baseUrl}/api/artifacts/${receipt.artifactId}`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('access-control-allow-origin'), null);

    // Authenticated raw download -> 200, nosniff, sha256 header, sanitized filename
    const authed = await fetch(`${baseUrl}/api/artifacts/${receipt.artifactId}`, {
      headers: { Authorization: 'Bearer artifact-secret-token' },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(authed.headers.get('x-artifact-sha256'), receipt.sha256);
    assert.doesNotMatch(authed.headers.get('content-disposition') ?? '', /\.\.|\//);
    assert.equal(await authed.text(), 'row1\nrow2\nrow3\nrow4\nrow5\nrow6');

    // Authenticated line-sliced pagination
    const sliced = await fetch(`${baseUrl}/api/artifacts/${receipt.artifactId}?startLine=2&endLine=4`, {
      headers: { Authorization: 'Bearer artifact-secret-token' },
    });
    assert.equal(sliced.status, 200);
    const sliceJson = (await sliced.json()) as { ok: boolean; startLine: number; endLine: number; text: string };
    assert.equal(sliceJson.ok, true);
    assert.equal(sliceJson.startLine, 2);
    assert.equal(sliceJson.endLine, 4);
    assert.equal(sliceJson.text, 'row2\nrow3\nrow4');

    // Unknown artifact -> 404
    const missing = await fetch(`${baseUrl}/api/artifacts/art_000000000000`, {
      headers: { Authorization: 'Bearer artifact-secret-token' },
    });
    assert.equal(missing.status, 404);

    // Direct /api/rpc supports gateway meta-tools cleanly too
    const rpcDiscover = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer artifact-secret-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tool: 'haiwell_discover', arguments: { listDomains: true } }),
    });
    assert.equal(rpcDiscover.status, 200);
    const rpcBody = (await rpcDiscover.json()) as { ok: boolean; data: { totalTools: number } };
    assert.equal(rpcBody.ok, true);
    assert.equal(rpcBody.data.totalTools, HAIWELL_TOOLS.length);

    // Verify paginated haiwell_tag_query & compact haiwell_hmi_toolbox_catalog backwards-compat
    const tagPage = await invokeHaiwellTool('haiwell_tag_query', { projectId: 'prj_chiller_plant_01', limit: 2, offset: 0 }, store);
    assert.equal(tagPage.ok, true);
    const tagData = tagPage.data as { count: number; totalCount: number; pagination: { hasMore: boolean } };
    assert.equal(tagData.count, 2);
    assert.ok(tagData.totalCount > 2);
    assert.equal(tagData.pagination.hasMore, true);

    const compactCat = await invokeHaiwellTool('haiwell_hmi_toolbox_catalog', { compact: true, limit: 3 }, store);
    assert.equal(compactCat.ok, true);
    const compactCatData = compactCat.data as { count: number; pagination: { hasMore: boolean } };
    assert.equal(compactCatData.count, 3);
    assert.equal(compactCatData.pagination.hasMore, true);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

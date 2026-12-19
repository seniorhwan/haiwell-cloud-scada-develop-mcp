import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp } from '../../server';
import { ArtifactStore } from './artifactStore';
import { createHaiwellMcpServer } from './createMcpServer';
import {
  compileProjectPdfDossier,
  discoverCjkFontPath,
  resolveSafePdfOutputPath,
  sanitizePdfDownloadFileName,
  writeBufferSafelyNoFollow,
} from './pdfDossierCompiler';
import { HaiwellProjectStore } from './projectStore';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hasGhostscript(): boolean {
  try {
    execFileSync('gs', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function verifyPdfWithGhostscript(buf: Buffer, label: string, expectedPages: number): void {
  if (!hasGhostscript()) return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haiwell-gs-check-'));
  const pdfPath = path.join(tmpDir, `${label.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`);
  try {
    fs.writeFileSync(pdfPath, buf);
    const out = execFileSync(
      'gs',
      ['-dNOPAUSE', '-dBATCH', '-sDEVICE=nullpage', '-dPDFSTOPONERROR', pdfPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    assert.ok(
      !/Error:|Can't find.*font|Unable to substitute|incomplete|may be damaged/i.test(out),
      `Ghostscript reported rendering/font errors for ${label}:\n${out}`
    );
    const pageMatches = out.match(/^Page \d+/gm) ?? [];
    assert.equal(
      pageMatches.length,
      expectedPages,
      `Ghostscript rendered ${pageMatches.length} pages for ${label}, expected ${expectedPages}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('compileProjectPdfDossier compiles complete vector PDF dossier in EN and bilingual EN/ZH modes', async () => {
  const store = new HaiwellProjectStore();
  const project = store.getProject('prj_chiller_plant_01');

  const fullEn = await compileProjectPdfDossier(project, { language: 'en', paperSize: 'A4' });
  assert.ok(fullEn.buffer.subarray(0, 5).toString('ascii') === '%PDF-', 'PDF must start with %PDF- magic header');
  assert.ok(fullEn.buffer.subarray(-64).toString('latin1').includes('%%EOF'), 'PDF must end with %%EOF');
  assert.equal(fullEn.bytes, fullEn.buffer.length);
  assert.equal(fullEn.sha256, sha256Hex(fullEn.buffer));
  assert.ok(fullEn.pageCount >= 6 && fullEn.pageCount <= 12, `Expected compact full dossier (6..12 pages), got ${fullEn.pageCount}`);
  assert.ok(fullEn.screensRendered >= 1);
  assert.ok(fullEn.tagsDocumented >= 1);
  assert.ok(fullEn.devicesDocumented >= 1);
  assert.equal(fullEn.sectionsIncluded.length, 8);
  verifyPdfWithGhostscript(fullEn.buffer, 'full-en', fullEn.pageCount);

  // Clone seeded project with Chinese labels to verify bilingual Unicode CJK rendering
  const cloned = structuredClone(project);
  cloned.id = 'prj_cjk_pdf_test';
  cloned.name = '冷水机房自动化工程 Chiller Plant';
  cloned.screens[0].name = '主工艺总览 Process Overview';
  cloned.screens[0].widgets[0].label = '一号冷水机组供水温度';
  if (cloned.tags.Supply_Temp_C) {
    cloned.tags.Supply_Temp_C.description = '冷水机组供水温度传感器';
  }

  const cjkFontPath = discoverCjkFontPath();
  const bilingual = await compileProjectPdfDossier(cloned, {
    language: 'bilingual',
    paperSize: 'LETTER',
    sections: ['cover', 'hmi_screens', 'variables'],
  });
  assert.equal(bilingual.buffer.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.equal(bilingual.sectionsIncluded.length, 3);
  assert.ok(bilingual.pageCount >= 3 && bilingual.pageCount < fullEn.pageCount);
  if (cjkFontPath) {
    assert.equal(bilingual.cjkFontEmbedded, true, 'Container has CJK font installed, expected cjkFontEmbedded=true');
  }
  verifyPdfWithGhostscript(bilingual.buffer, 'bilingual-subset', bilingual.pageCount);
});

test('resolveSafePdfOutputPath blocks path traversal, non-PDF extensions, null bytes, and symlink escapes', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'haiwell-pdf-sandbox-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haiwell-pdf-outside-'));
  try {
    const safe1 = resolveSafePdfOutputPath('plant-dossier.pdf', tmpBase);
    assert.equal(safe1, path.join(fs.realpathSync(tmpBase), 'plant-dossier.pdf'));

    const safe2 = resolveSafePdfOutputPath('nested/chiller_rev2.pdf', tmpBase);
    assert.equal(safe2, path.join(fs.realpathSync(tmpBase), 'nested', 'chiller_rev2.pdf'));

    assert.throws(() => resolveSafePdfOutputPath('../escape.pdf', tmpBase), /PATH_TRAVERSAL_BLOCKED/i);
    assert.throws(() => resolveSafePdfOutputPath('/etc/passwd.pdf', tmpBase), /PATH_TRAVERSAL_BLOCKED/i);
    assert.throws(() => resolveSafePdfOutputPath('not-a-pdf.txt', tmpBase), /INVALID_OUTPUT_PATH/i);
    assert.throws(() => resolveSafePdfOutputPath('bad\0name.pdf', tmpBase), /INVALID_OUTPUT_PATH/i);

    // Symlink escape inside sandbox pointing outside
    const symlinkPath = path.join(tmpBase, 'link_out');
    fs.symlinkSync(outsideDir, symlinkPath);
    assert.throws(
      () => resolveSafePdfOutputPath('link_out/evil.pdf', tmpBase),
      /PATH_TRAVERSAL_BLOCKED|symlink/i
    );

    // Direct target-file symlink escape pointing to an existing file outside sandbox
    const victimFile = path.join(outsideDir, 'victim.pdf');
    fs.writeFileSync(victimFile, 'ORIGINAL');
    const targetSymlink = path.join(tmpBase, 'innocent.pdf');
    fs.symlinkSync(victimFile, targetSymlink);
    assert.throws(
      () => resolveSafePdfOutputPath('innocent.pdf', tmpBase),
      /PATH_TRAVERSAL_BLOCKED|symlink/i
    );

    // Broken target-file symlink escape pointing outside sandbox
    const brokenSymlink = path.join(tmpBase, 'broken.pdf');
    fs.symlinkSync(path.join(outsideDir, 'future_evil.pdf'), brokenSymlink);
    assert.throws(
      () => resolveSafePdfOutputPath('broken.pdf', tmpBase),
      /PATH_TRAVERSAL_BLOCKED|symlink/i
    );

    // O_NOFOLLOW write helper must refuse writing through a symlink directly
    assert.throws(() => writeBufferSafelyNoFollow(targetSymlink, Buffer.from('%PDF-test')));
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'ORIGINAL');

    // Windows drive-letter & UNC absolute paths blocked on all platforms
    assert.throws(() => resolveSafePdfOutputPath('C:\\Windows\\evil.pdf', tmpBase), /PATH_TRAVERSAL_BLOCKED/i);
    assert.throws(() => resolveSafePdfOutputPath('\\\\server\\share\\evil.pdf', tmpBase), /PATH_TRAVERSAL_BLOCKED/i);

    const sanitized = sanitizePdfDownloadFileName('My Plant "Rev 1"\r\n../../evil.pdf');
    assert.ok(sanitized.endsWith('.pdf'));
    assert.ok(!sanitized.includes('..'));
    assert.ok(!/[\r\n"/\\]/.test(sanitized));
    assert.equal(sanitized, 'My_Plant_Rev_1_evil.pdf');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('MCP gateway haiwell_project_export_pdf saves disk file and exposes binary PDF via artifact and dynamic project resources', async () => {
  const tmpExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haiwell-pdf-mcp-'));
  const prevExportDir = process.env.HAIWELL_PDF_EXPORT_DIR;
  process.env.HAIWELL_PDF_EXPORT_DIR = tmpExportDir;

  const store = new HaiwellProjectStore();
  const artifactStore = new ArtifactStore();
  const server = createHaiwellMcpServer(store, 'gateway', artifactStore);
  const client = new Client({ name: 'pdf-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const callRes = await client.callTool({
      name: 'haiwell_call',
      arguments: {
        tool: 'haiwell_project_export_pdf',
        args: {
          projectId: 'prj_chiller_plant_01',
          language: 'bilingual',
          outputPath: 'chiller_as_built.pdf',
        },
      },
    });

    assert.equal(callRes.isError ?? false, false);
    const structured = (callRes.structuredContent ?? {}) as {
      ok?: boolean;
      data?: {
        artifactId: string;
        fileName: string;
        mimeType: string;
        bytes: number;
        sha256: string;
        pageCount: number;
        downloadUrl: string;
        projectPdfUrl: string;
        resourceUri: string;
        projectResourceUri: string;
        savedPath: string;
        pdfBase64?: string;
      };
    };
    assert.equal(structured.ok, true);
    const data = structured.data!;
    assert.equal(data.mimeType, 'application/pdf');
    assert.ok(data.artifactId.startsWith('art_'));
    assert.equal(data.pdfBase64, undefined, 'pdfBase64 must NOT be returned unless inlineBase64=true');
    assert.ok(data.pageCount >= 6);
    assert.ok(data.bytes > 2000);
    assert.equal(data.downloadUrl, `/api/artifacts/${data.artifactId}`);
    assert.equal(data.resourceUri, `haiwell://artifact/${data.artifactId}`);
    assert.equal(data.projectResourceUri, 'haiwell://project/prj_chiller_plant_01/documentation.pdf');

    // Verify sandboxed disk export matches exact bytes and SHA-256
    assert.ok(fs.existsSync(data.savedPath), `Expected saved PDF at ${data.savedPath}`);
    const diskBuf = fs.readFileSync(data.savedPath);
    assert.equal(diskBuf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(sha256Hex(diskBuf), data.sha256);

    // Read binary PDF through MCP artifact resource
    const artRead = await client.readResource({ uri: data.resourceUri });
    const artContent = artRead.contents[0] as { uri: string; mimeType?: string; blob?: string };
    assert.equal(artContent.mimeType, 'application/pdf');
    assert.ok(typeof artContent.blob === 'string' && artContent.blob.length > 100);
    const artBuf = Buffer.from(artContent.blob, 'base64');
    assert.equal(artBuf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(sha256Hex(artBuf), data.sha256);

    // Read dynamic project PDF resource directly
    const dynRead = await client.readResource({ uri: data.projectResourceUri });
    const dynContent = dynRead.contents[0] as { uri: string; mimeType?: string; blob?: string };
    assert.equal(dynContent.mimeType, 'application/pdf');
    assert.ok(typeof dynContent.blob === 'string' && dynContent.blob.length > 100);
    const dynBuf = Buffer.from(dynContent.blob, 'base64');
    assert.equal(dynBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  } finally {
    await client.close();
    await server.close();
    if (prevExportDir === undefined) delete process.env.HAIWELL_PDF_EXPORT_DIR;
    else process.env.HAIWELL_PDF_EXPORT_DIR = prevExportDir;
    fs.rmSync(tmpExportDir, { recursive: true, force: true });
  }
});

test('HTTP endpoints serve binary PDF downloads, reject binary line-slicing, and enforce Bearer auth', async () => {
  const store = new HaiwellProjectStore();
  const artifactStore = new ArtifactStore();
  const authToken = 'test-pdf-secret-token-2026';
  const app = createApp(store, { authToken, artifactStore });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    srv.once('listening', () => resolve());
    srv.once('error', reject);
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unauthenticated PDF download must be blocked with 401
    const unauthRes = await fetch(`${baseUrl}/api/projects/prj_chiller_plant_01/documentation.pdf`);
    assert.equal(unauthRes.status, 401);

    // 2. Authenticated direct project PDF download with query params
    const pdfRes = await fetch(
      `${baseUrl}/api/projects/prj_chiller_plant_01/documentation.pdf?language=bilingual&sections=cover,hmi_screens,variables`,
      { headers: { Authorization: `Bearer ${authToken}` } }
    );
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(pdfRes.headers.get('content-disposition') ?? '', /^attachment; filename=".*\.pdf"$/);
    const expectedSha = pdfRes.headers.get('x-artifact-sha256');
    assert.ok(expectedSha && /^[a-f0-9]{64}$/.test(expectedSha));
    assert.ok(Number(pdfRes.headers.get('x-pdf-page-count')) >= 3);
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(sha256Hex(pdfBuf), expectedSha);

    // 3. Call haiwell_project_export_pdf via /api/rpc, then download via /api/artifacts/:id
    const rpcRes = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'haiwell_call',
        arguments: {
          tool: 'haiwell_project_export_pdf',
          args: { projectId: 'prj_chiller_plant_01', language: 'en' },
        },
      }),
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = (await rpcRes.json()) as {
      ok: boolean;
      data: { artifactId: string; downloadUrl: string; sha256: string; bytes: number };
    };
    assert.equal(rpcJson.ok, true);

    const artRes = await fetch(`${baseUrl}${rpcJson.data.downloadUrl}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get('content-type'), 'application/pdf');
    assert.equal(artRes.headers.get('x-content-type-options'), 'nosniff');
    const artBuf = Buffer.from(await artRes.arrayBuffer());
    assert.equal(artBuf.length, rpcJson.data.bytes);
    assert.equal(sha256Hex(artBuf), rpcJson.data.sha256);

    // 4. Slicing a binary PDF artifact with ?startLine=1 must return 400 BINARY_ARTIFACT_NOT_SLICEABLE
    const sliceRes = await fetch(`${baseUrl}${rpcJson.data.downloadUrl}?startLine=1`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.equal(sliceRes.status, 400);
    const sliceJson = (await sliceRes.json()) as { error?: { code?: string } };
    assert.equal(sliceJson.error?.code, 'BINARY_ARTIFACT_NOT_SLICEABLE');

    // 5. Invalid PDF query params must return 400 INVALID_QUERY_PARAM (never silently fall back)
    for (const qs of ['language=klingon', 'paperSize=A0', 'sections=cover,bogus']) {
      const badRes = await fetch(`${baseUrl}/api/projects/prj_chiller_plant_01/documentation.pdf?${qs}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      assert.equal(badRes.status, 400, `Expected 400 for ?${qs}, got ${badRes.status}`);
      const badJson = (await badRes.json()) as { error?: { code?: string } };
      assert.equal(badJson.error?.code, 'INVALID_QUERY_PARAM');
    }

    // 6. MCP 2026-07-28 initialize must return protocolVersion 2026-07-28 in BOTH header and body
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        'Mcp-Protocol-Version': '2026-07-28',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'verify', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('mcp-protocol-version'), '2026-07-28');
    const initJson = (await initRes.json()) as { result?: { protocolVersion?: string; resultType?: string } };
    assert.equal(initJson.result?.protocolVersion, '2026-07-28');
    assert.equal(initJson.result?.resultType, 'complete');
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('POST /api/approvals/:id/reject enforces X-Human-Operator-Confirm when no tokens are set', async () => {
  const store = new HaiwellProjectStore();
  const app = createApp(store, { authToken: '', approvalAdminToken: '' });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    srv.once('listening', () => resolve());
    srv.once('error', reject);
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const blocked = await fetch(`${baseUrl}/api/approvals/fake/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(blocked.status, 403);
    const blockedJson = (await blocked.json()) as { error?: { code?: string } };
    assert.equal(blockedJson.error?.code, 'HUMAN_CONFIRM_HEADER_REQUIRED');
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('Standalone .mcpb bundle compiles PDF without node_modules via pdfkit.standalone.js', async () => {
  const bundlePath = path.join(process.cwd(), 'dist', 'haiwell-cloud-scada-mcp.mcpb');
  if (!fs.existsSync(bundlePath)) {
    // Build .mcpb automatically if not present yet
    execFileSync(process.execPath, [path.join(process.cwd(), 'scripts', 'buildMcpb.mjs')], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
  }
  assert.ok(fs.existsSync(bundlePath), 'Expected dist/haiwell-cloud-scada-mcp.mcpb to exist');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haiwell-mcpb-pdf-'));
  const exportDir = path.join(tmpDir, 'out');
  fs.mkdirSync(exportDir, { recursive: true });
  try {
    try {
      execFileSync('unzip', ['-q', bundlePath, '-d', tmpDir], { stdio: 'pipe' });
    } catch {
      execFileSync('python3', ['-m', 'zipfile', '-e', bundlePath, tmpDir], { stdio: 'pipe' });
    }
    const cliEntry = path.join(tmpDir, 'dist', 'cli.js');
    assert.ok(fs.existsSync(cliEntry), 'Extracted .mcpb must contain dist/cli.js');
    assert.ok(!fs.existsSync(path.join(tmpDir, 'node_modules')), 'Standalone .mcpb test must have zero node_modules');

    const rpcResponse = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn(process.execPath, [cliEntry, '--stdio'], {
        cwd: tmpDir,
        env: { ...process.env, HAIWELL_PDF_EXPORT_DIR: exportDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Standalone .mcpb stdio timed out. stderr=${stderrBuf}`));
      }, 15000);

      child.stderr.on('data', (d) => {
        stderrBuf += d.toString('utf-8');
      });
      child.stdout.on('data', (d) => {
        stdoutBuf += d.toString('utf-8');
        const lines = stdoutBuf.split('\n').filter((l) => l.trim().length > 0);
        for (const line of lines) {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.id === 2) {
              clearTimeout(timer);
              child.stdin.end();
              child.kill('SIGKILL');
              resolve(msg);
              return;
            }
          } catch {
            // wait for complete line
          }
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      const initReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'mcpb-pdf-smoke', version: '1.0.0' },
        },
      });
      const callReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'haiwell_call',
          arguments: {
            tool: 'haiwell_project_export_pdf',
            args: {
              projectId: 'prj_chiller_plant_01',
              language: 'bilingual',
              sections: ['cover', 'hmi_screens', 'variables'],
              outputPath: 'standalone_smoke.pdf',
            },
          },
        },
      });
      child.stdin.write(`${initReq}\n${callReq}\n`);
    });

    const result = rpcResponse.result as {
      isError?: boolean;
      structuredContent?: { ok?: boolean; data?: { savedPath?: string; pageCount?: number; sha256?: string } };
    };
    assert.equal(result.isError ?? false, false);
    assert.equal(result.structuredContent?.ok, true);
    const savedPath = result.structuredContent?.data?.savedPath;
    const pageCount = result.structuredContent?.data?.pageCount ?? 0;
    assert.ok(savedPath && fs.existsSync(savedPath), 'Standalone .mcpb must write valid PDF to exportDir');
    const savedBuf = fs.readFileSync(savedPath);
    assert.equal(savedBuf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(sha256Hex(savedBuf), result.structuredContent?.data?.sha256);
    assert.equal(pageCount, 3, `Expected 3 pages for cover+hmi_screens+variables, got ${pageCount}`);
    verifyPdfWithGhostscript(savedBuf, 'mcpb-standalone-bilingual', pageCount);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

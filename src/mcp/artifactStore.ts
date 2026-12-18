/**
 * Bounded Content-Addressed Artifact Store & MCP Response Shaping Middleware.
 *
 * Prevents "token tsunamis" (29K-token .hwExport XML, 10K-token catalogs, SVGs,
 * desktop PowerShell/Python scripts) from flooding LLM context windows by
 * spilling large payloads to an LRU+TTL store and returning ~150-token receipts
 * with MCP resource URIs (haiwell://artifact/<id>) and HTTP download URLs.
 */

import crypto from 'node:crypto';
import type { InvokeToolResult } from './toolRegistry';

export interface StoredArtifact {
  artifactId: string;
  content: string;
  isBinary?: boolean;
  buffer?: Buffer;
  mimeType: string;
  fileName?: string;
  sourceTool: string;
  fieldName: string;
  bytes: number;
  sha256: string;
  lineCount: number;
  createdAt: string;
  expiresAtMs: number;
}

export interface ArtifactReceipt {
  _artifact: true;
  artifactId: string;
  resourceUri: string;
  downloadUrl: string;
  mimeType: string;
  isBinary?: boolean;
  fileName?: string;
  bytes: number;
  approxTokens: number;
  sha256: string;
  lineCount: number;
  preview: string;
  truncated: true;
  hint: string;
}

export interface ArtifactSliceResult {
  artifactId: string;
  mimeType: string;
  fileName?: string;
  sha256: string;
  bytes: number;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  nextStartLine: number | null;
  text: string;
}

export interface ArtifactStoreOptions {
  maxItems?: number;
  maxTotalBytes?: number;
  ttlMs?: number;
}

const DEFAULT_MAX_ITEMS = 256;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MB cap
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 60 minutes

const PREVIEW_CHARS = 280;

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function safePreview(text: string, maxChars = PREVIEW_CHARS): string {
  if (text.length <= maxChars) return text;
  // Avoid splitting a UTF-16 surrogate pair
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${text.slice(0, end)}...`;
}

export class ArtifactStore {
  private readonly items = new Map<string, StoredArtifact>();
  private readonly maxItems: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private totalBytes = 0;

  constructor(options: ArtifactStoreOptions = {}) {
    this.maxItems = Math.max(8, options.maxItems ?? DEFAULT_MAX_ITEMS);
    this.maxTotalBytes = Math.max(256 * 1024, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
    this.ttlMs = Math.max(1000, options.ttlMs ?? DEFAULT_TTL_MS);
  }

  private pruneExpired(nowMs = Date.now()): void {
    for (const [id, item] of this.items) {
      if (item.expiresAtMs <= nowMs) {
        this.totalBytes -= item.bytes;
        this.items.delete(id);
      }
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  private evictIfNeeded(incomingBytes: number): void {
    while (
      this.items.size > 0 &&
      (this.items.size >= this.maxItems || this.totalBytes + incomingBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.items.keys().next().value;
      if (!oldestKey) break;
      const old = this.items.get(oldestKey);
      if (old) this.totalBytes -= old.bytes;
      this.items.delete(oldestKey);
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  put(params: {
    content: string;
    mimeType: string;
    fileName?: string;
    sourceTool: string;
    fieldName: string;
  }): ArtifactReceipt {
    const nowMs = Date.now();
    this.pruneExpired(nowMs);

    const sha256 = crypto.createHash('sha256').update(params.content, 'utf8').digest('hex');
    const artifactId = `art_${sha256.slice(0, 12)}`;
    const bytes = Buffer.byteLength(params.content, 'utf8');
    const lineCount = countLines(params.content);

    const existing = this.items.get(artifactId);
    if (existing) {
      // Refresh LRU position & TTL
      this.items.delete(artifactId);
      existing.expiresAtMs = nowMs + this.ttlMs;
      this.items.set(artifactId, existing);
    } else {
      if (bytes <= this.maxTotalBytes) {
        this.evictIfNeeded(bytes);
        const record: StoredArtifact = {
          artifactId,
          content: params.content,
          mimeType: params.mimeType,
          fileName: params.fileName,
          sourceTool: params.sourceTool,
          fieldName: params.fieldName,
          bytes,
          sha256,
          lineCount,
          createdAt: new Date(nowMs).toISOString(),
          expiresAtMs: nowMs + this.ttlMs,
        };
        this.items.set(artifactId, record);
        this.totalBytes += bytes;
      }
    }

    const resourceUri = `haiwell://artifact/${artifactId}`;
    const downloadUrl = `/api/artifacts/${artifactId}`;
    return {
      _artifact: true,
      artifactId,
      resourceUri,
      downloadUrl,
      mimeType: params.mimeType,
      ...(params.fileName ? { fileName: params.fileName } : {}),
      bytes,
      approxTokens: Math.ceil(bytes / 4),
      sha256,
      lineCount,
      preview: safePreview(params.content),
      truncated: true,
      hint: `Read via MCP resource "${resourceUri}" (or "${resourceUri}/lines/1/200"), GET ${downloadUrl}, or re-call with inline:true.`,
    };
  }

  putBinary(params: {
    buffer: Buffer;
    mimeType: string;
    fileName?: string;
    sourceTool: string;
    fieldName: string;
    preview?: string;
  }): ArtifactReceipt {
    const nowMs = Date.now();
    this.pruneExpired(nowMs);

    const sha256 = crypto.createHash('sha256').update(params.buffer).digest('hex');
    const artifactId = `art_${sha256.slice(0, 12)}`;
    const bytes = params.buffer.length;

    const existing = this.items.get(artifactId);
    if (existing) {
      this.items.delete(artifactId);
      existing.expiresAtMs = nowMs + this.ttlMs;
      this.items.set(artifactId, existing);
    } else if (bytes <= this.maxTotalBytes) {
      this.evictIfNeeded(bytes);
      const record: StoredArtifact = {
        artifactId,
        content: '',
        isBinary: true,
        buffer: Buffer.from(params.buffer),
        mimeType: params.mimeType,
        fileName: params.fileName,
        sourceTool: params.sourceTool,
        fieldName: params.fieldName,
        bytes,
        sha256,
        lineCount: 0,
        createdAt: new Date(nowMs).toISOString(),
        expiresAtMs: nowMs + this.ttlMs,
      };
      this.items.set(artifactId, record);
      this.totalBytes += bytes;
    }

    const resourceUri = `haiwell://artifact/${artifactId}`;
    const downloadUrl = `/api/artifacts/${artifactId}`;
    const preview =
      params.preview ??
      `Binary ${params.mimeType} (${(bytes / 1024).toFixed(1)} KB, sha256:${sha256.slice(0, 12)})`;
    return {
      _artifact: true,
      artifactId,
      resourceUri,
      downloadUrl,
      mimeType: params.mimeType,
      isBinary: true,
      ...(params.fileName ? { fileName: params.fileName } : {}),
      bytes,
      approxTokens: Math.ceil(bytes / 4),
      sha256,
      lineCount: 0,
      preview,
      truncated: true,
      hint: `Download directly via GET ${downloadUrl} or read binary blob via MCP resource "${resourceUri}".`,
    };
  }

  get(artifactId: string): StoredArtifact | null {
    const nowMs = Date.now();
    const clean = artifactId.trim();
    const item = this.items.get(clean);
    if (!item) return null;
    if (item.expiresAtMs <= nowMs) {
      this.totalBytes -= item.bytes;
      this.items.delete(clean);
      return null;
    }
    // Touch LRU
    this.items.delete(clean);
    this.items.set(clean, item);
    return item;
  }

  readSlice(
    artifactId: string,
    opts: { startLine?: number; endLine?: number; maxChars?: number } = {}
  ): ArtifactSliceResult | null {
    const item = this.get(artifactId);
    if (!item || item.isBinary) return null;

    const lines = item.content.split('\n');
    const totalLines = lines.length;
    const startLine = Math.max(1, Math.min(totalLines, Math.floor(opts.startLine ?? 1)));
    const requestedEnd =
      opts.endLine !== undefined
        ? Math.max(startLine, Math.min(totalLines, Math.floor(opts.endLine)))
        : totalLines;
    const maxChars = Math.max(256, Math.min(opts.maxChars ?? 32768, 262144));

    let text = lines.slice(startLine - 1, requestedEnd).join('\n');
    let actualEndLine = requestedEnd;
    let truncated = requestedEnd < totalLines;

    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      actualEndLine = startLine + countLines(text) - 1;
      truncated = true;
    }

    return {
      artifactId: item.artifactId,
      mimeType: item.mimeType,
      ...(item.fileName ? { fileName: item.fileName } : {}),
      sha256: item.sha256,
      bytes: item.bytes,
      startLine,
      endLine: actualEndLine,
      totalLines,
      truncated,
      nextStartLine: truncated && actualEndLine < totalLines ? actualEndLine + 1 : null,
      text,
    };
  }

  list(): Array<Omit<StoredArtifact, 'content' | 'buffer' | 'expiresAtMs'>> {
    this.pruneExpired();
    return Array.from(this.items.values()).map(({ content: _c, buffer: _b, expiresAtMs: _e, ...meta }) => meta);
  }

  stats(): { count: number; totalBytes: number; maxItems: number; maxTotalBytes: number } {
    this.pruneExpired();
    return {
      count: this.items.size,
      totalBytes: this.totalBytes,
      maxItems: this.maxItems,
      maxTotalBytes: this.maxTotalBytes,
    };
  }

  clear(): void {
    this.items.clear();
    this.totalBytes = 0;
  }
}

export const defaultArtifactStore = new ArtifactStore();

// ────────────────────────────────────────────────────────────────────────────
// Response Shaping & Automatic Artifact Spillover
// ────────────────────────────────────────────────────────────────────────────

const KNOWN_BLOB_FIELDS: Record<string, { mimeType: string; minBytes: number; ext: string }> = {
  xml: { mimeType: 'application/xml', minBytes: 512, ext: '.xml' },
  hwExportXml: { mimeType: 'application/xml', minBytes: 512, ext: '.hwExport' },
  nodeSet2Xml: { mimeType: 'application/xml', minBytes: 512, ext: '.xml' },
  opcUaXml: { mimeType: 'application/xml', minBytes: 512, ext: '.xml' },
  svg: { mimeType: 'image/svg+xml', minBytes: 512, ext: '.svg' },
  svgMarkup: { mimeType: 'image/svg+xml', minBytes: 512, ext: '.svg' },
  script: { mimeType: 'text/plain; charset=utf-8', minBytes: 600, ext: '.ps1' },
  pythonScript: { mimeType: 'text/x-python; charset=utf-8', minBytes: 600, ext: '.py' },
  powershellScript: { mimeType: 'text/plain; charset=utf-8', minBytes: 600, ext: '.ps1' },
  inspectScript: { mimeType: 'text/plain; charset=utf-8', minBytes: 600, ext: '.ps1' },
  rollbackScript: { mimeType: 'text/plain; charset=utf-8', minBytes: 600, ext: '.ps1' },
  csv: { mimeType: 'text/csv; charset=utf-8', minBytes: 1024, ext: '.csv' },
  tagsCsv: { mimeType: 'text/csv; charset=utf-8', minBytes: 1024, ext: '.csv' },
  markdownReport: { mimeType: 'text/markdown; charset=utf-8', minBytes: 1200, ext: '.md' },
  asciiMap: { mimeType: 'text/plain; charset=utf-8', minBytes: 2048, ext: '.txt' },
};

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function getSafeDotPath(root: unknown, dotPath: string): unknown {
  const segments = dotPath.split('.').filter(Boolean);
  let cur: unknown = root;
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new Error(`FORBIDDEN_FIELD_PATH: Segment "${seg}" is not permitted.`);
    }
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      const rec = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(rec, seg)) return undefined;
      cur = rec[seg];
    }
  }
  return cur;
}

export function projectFields(data: unknown, fields?: string[]): unknown {
  if (!fields || fields.length === 0) return data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const out: Record<string, unknown> = {};
  for (const rawPath of fields) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const val = getSafeDotPath(data, trimmed);
    if (val !== undefined) {
      out[trimmed] = val;
    }
  }
  return out;
}

export interface ResponseShapingOptions {
  inline?: boolean;
  fields?: string[];
  stringSpilloverBytes?: number;
  arraySpilloverBytes?: number;
  arrayPreviewCount?: number;
  artifactStore?: ArtifactStore;
  includeBudgetMeta?: boolean;
}

export interface ShapedMcpResponse {
  result: InvokeToolResult;
  spilledArtifacts: ArtifactReceipt[];
  approxTokens: number;
  bytes: number;
}

/**
 * Shapes an InvokeToolResult for token-efficient MCP transport:
 * - Optional field projection (dot-paths)
 * - Automatic artifact spillover for known heavy blobs & oversized strings/arrays (unless inline=true)
 * - Explicit truncation receipts with resourceUri & downloadUrl (never silent truncation)
 */
export function shapeToolResultForMcp(
  rawResult: InvokeToolResult,
  options: ResponseShapingOptions = {}
): ShapedMcpResponse {
  const store = options.artifactStore ?? defaultArtifactStore;
  const inline = options.inline === true;
  const stringThreshold = options.stringSpilloverBytes ?? 4096;
  const arrayThreshold = options.arraySpilloverBytes ?? 6144;
  const arrayPreviewCount = options.arrayPreviewCount ?? 5;
  const spilledArtifacts: ArtifactReceipt[] = [];

  if (!rawResult.ok || rawResult.data === undefined) {
    const json = JSON.stringify(rawResult);
    const bytes = Buffer.byteLength(json, 'utf8');
    return { result: rawResult, spilledArtifacts, bytes, approxTokens: Math.ceil(bytes / 4) };
  }

  const projectedData = projectFields(rawResult.data, options.fields);

  const spillValue = (value: unknown, fieldName: string, depth: number, siblingFileName?: string): unknown => {
    if (value === null || value === undefined || depth > 8) return value;

    if (typeof value === 'string') {
      if (inline || fieldName === 'pdfBase64') return value;
      const bytes = Buffer.byteLength(value, 'utf8');
      const known = KNOWN_BLOB_FIELDS[fieldName];
      const threshold = known ? known.minBytes : stringThreshold;
      if (bytes >= threshold) {
        const receipt = store.put({
          content: value,
          mimeType: known?.mimeType ?? 'text/plain; charset=utf-8',
          fileName: siblingFileName ?? `${rawResult.tool}_${fieldName}${known?.ext ?? '.txt'}`,
          sourceTool: rawResult.tool,
          fieldName,
        });
        spilledArtifacts.push(receipt);
        return receipt;
      }
      return value;
    }

    if (Array.isArray(value)) {
      if (!inline && value.length > arrayPreviewCount) {
        const serialized = JSON.stringify(value);
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (bytes >= arrayThreshold) {
          const receipt = store.put({
            content: serialized,
            mimeType: 'application/json',
            fileName: `${rawResult.tool}_${fieldName}.json`,
            sourceTool: rawResult.tool,
            fieldName,
          });
          spilledArtifacts.push(receipt);
          return {
            _spilledArray: true,
            totalItems: value.length,
            shownItems: arrayPreviewCount,
            truncated: true,
            previewItems: value.slice(0, arrayPreviewCount).map((el) => spillValue(el, fieldName, depth + 1)),
            artifact: receipt,
          };
        }
      }
      return value.map((el) => spillValue(el, fieldName, depth + 1));
    }

    if (typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      const fileHint = typeof rec.fileName === 'string' ? rec.fileName : undefined;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(rec)) {
        const v = rec[key];
        if (v === undefined) continue;
        out[key] = spillValue(v, key, depth + 1, fileHint);
      }
      return out;
    }

    return value;
  };

  const shapedData = spillValue(projectedData, 'data', 0);

  const shapedResult: InvokeToolResult = {
    ok: rawResult.ok,
    tool: rawResult.tool,
    ...(rawResult.domain ? { domain: rawResult.domain } : {}),
    ...(rawResult.safetyTier ? { safetyTier: rawResult.safetyTier } : {}),
    executionMs: rawResult.executionMs,
    ...(rawResult.idempotentReplay ? { idempotentReplay: true } : {}),
    data: shapedData,
  };

  if (options.includeBudgetMeta) {
    const preBytes = Buffer.byteLength(JSON.stringify(shapedResult), 'utf8');
    shapedResult._budget = {
      approxTokens: Math.ceil(preBytes / 4),
      spilledCount: spilledArtifacts.length,
    };
  }

  const finalJson = JSON.stringify(shapedResult);
  const bytes = Buffer.byteLength(finalJson, 'utf8');
  return {
    result: shapedResult,
    spilledArtifacts,
    bytes,
    approxTokens: Math.ceil(bytes / 4),
  };
}

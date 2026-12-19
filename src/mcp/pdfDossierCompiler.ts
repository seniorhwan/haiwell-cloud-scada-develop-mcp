/**
 * Pure-Node Vector PDF Engineering Dossier Compiler for Haiwell Cloud SCADA Develop.
 *
 * Compiles any HaiwellProject into a print-ready, multi-chapter vector PDF engineering
 * binder containing:
 *   1. cover              — Title sheet, hardware specs, readiness KPIs & TOC with page numbers
 *   2. architecture       — Vector Network/PLC Topology diagram & RS-485/TCP driver tables
 *   3. hmi_screens        — Crisp vector HMI screen diagrams (SVG -> native PDF paths) + widget-to-tag tables
 *   4. variables          — Complete Variable & PLC I/O Register Book (scaling, ranges, SIL, offsets)
 *   5. logic_and_scripts  — IEC 61131-3 POUs (ST/LD/FBD), Haiwell JS tasks & declarative triggers
 *   6. alarms             — ISA-18.2 Alarm Matrix, deadbands, delays, channels & audio hooks
 *   7. iiot_and_data      — MQTT, OPC UA, Recipes, Trends, Data Groups, Data-Link, Reporting & Schedules
 *   8. security_and_audit — Live pre-deploy safety audit certificate, RBAC user groups, RFID & audit log
 *
 * Zero external browser binaries and zero outbound network requests.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import SVGtoPDF from 'svg-to-pdfkit';
import { renderScreenToSvg, validateHmiScreen } from './hmiGenerator';
import { runProjectSafetyAudit } from './projectAuditAndExport';
import type { HaiwellProject, HmiScreen, TagDefinition } from './types';
import { SERVER_VERSION } from './version';

export const PDF_DOSSIER_SECTIONS = [
  'cover',
  'architecture',
  'hmi_screens',
  'variables',
  'logic_and_scripts',
  'alarms',
  'iiot_and_data',
  'security_and_audit',
] as const;

export type PdfDossierSection = (typeof PDF_DOSSIER_SECTIONS)[number];
export type PdfLanguage = 'en' | 'zh' | 'bilingual';
export type PdfPaperSize = 'A4' | 'LETTER';

export interface PdfDossierOptions {
  sections?: PdfDossierSection[];
  screenIds?: string[];
  language?: PdfLanguage;
  paperSize?: PdfPaperSize;
  includeAuditSummary?: boolean;
  includeWidgetTables?: boolean;
  maxItemsPerTable?: number;
  generatedAt?: string;
}

export interface PdfDossierResult {
  buffer: Buffer;
  sha256: string;
  bytes: number;
  pageCount: number;
  fileName: string;
  language: PdfLanguage;
  cjkFontEmbedded: boolean;
  sectionsIncluded: PdfDossierSection[];
  screensRendered: number;
  tagsDocumented: number;
  devicesDocumented: number;
  alarmsDocumented: number;
  pousDocumented: number;
  scriptsDocumented: number;
  deploymentReady: boolean;
}

// Industrial ISA-101 / Engineering Drawing Color System
const COLORS = {
  ink: '#0F172A',
  body: '#1E293B',
  muted: '#475569',
  subtle: '#64748B',
  accent: '#0284C7',
  accentDark: '#0369A1',
  accentSoft: '#E0F2FE',
  border: '#CBD5E1',
  borderDark: '#94A3B8',
  zebra: '#F8FAFC',
  panelBg: '#F1F5F9',
  white: '#FFFFFF',
  passBg: '#DCFCE7',
  passText: '#15803D',
  warnBg: '#FEF3C7',
  warnText: '#B45309',
  critBg: '#FEE2E2',
  critText: '#B91C1C',
  codeBg: '#0F172A',
  codeText: '#E2E8F0',
};

const CJK_REGEX = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

function containsCjk(value: unknown): boolean {
  if (typeof value === 'string') return CJK_REGEX.test(value);
  if (Array.isArray(value)) return value.some((v) => containsCjk(v));
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) => containsCjk(v));
  }
  return false;
}

export interface EmbeddedFontBundle {
  sans: string | null;
  sansBold: string | null;
  sansItalic: string | null;
  sansBoldItalic: string | null;
  mono: string | null;
  monoBold: string | null;
  cjk: string | null;
}

function firstExistingFile(candidates: Array<string | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable system font path
    }
  }
  return null;
}

let cachedCjkFontCacheKey: string | undefined;
let cachedCjkFontPath: string | null = null;

export function discoverCjkFontPath(): string | null {
  const envOverride = process.env.HAIWELL_PDF_CJK_FONT_PATH?.trim() || '';
  const cacheKey = envOverride || '__auto__';
  if (cachedCjkFontCacheKey === cacheKey) return cachedCjkFontPath;
  cachedCjkFontCacheKey = cacheKey;
  cachedCjkFontPath = firstExistingFile([
    envOverride || undefined,
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansSC-Regular.otf',
    '/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
    '/usr/share/fonts/opentype/unifont/unifont.otf',
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
    'C:\\Windows\\Fonts\\msyh.ttc',
    'C:\\Windows\\Fonts\\simhei.ttf',
  ]);
  return cachedCjkFontPath;
}

let cachedFontBundle: EmbeddedFontBundle | null | undefined;

/**
 * Discover portable TrueType/OpenType system fonts to embed directly inside generated PDFs.
 * Embedding avoids unembedded Standard-14 font crashes (e.g. Ghostscript /invalidfont on
 * minimal Linux containers without URW base35 fonts installed).
 */
export function discoverEmbeddedFontBundle(): EmbeddedFontBundle {
  if (cachedFontBundle) return cachedFontBundle;
  cachedFontBundle = {
    sans: firstExistingFile([
      '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
      '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '/System/Library/Fonts/Supplemental/Arial.ttf',
      'C:\\Windows\\Fonts\\arial.ttf',
    ]),
    sansBold: firstExistingFile([
      '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
      '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
      '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
      'C:\\Windows\\Fonts\\arialbd.ttf',
    ]),
    sansItalic: firstExistingFile([
      '/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf',
      '/usr/share/fonts/truetype/noto/NotoSans-Italic.ttf',
      '/System/Library/Fonts/Supplemental/Arial Italic.ttf',
      'C:\\Windows\\Fonts\\ariali.ttf',
    ]),
    sansBoldItalic: firstExistingFile([
      '/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf',
      '/usr/share/fonts/truetype/noto/NotoSans-BoldItalic.ttf',
      '/System/Library/Fonts/Supplemental/Arial Bold Italic.ttf',
      'C:\\Windows\\Fonts\\arialbi.ttf',
    ]),
    mono: firstExistingFile([
      '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
      '/System/Library/Fonts/Supplemental/Courier New.ttf',
      'C:\\Windows\\Fonts\\consola.ttf',
      'C:\\Windows\\Fonts\\cour.ttf',
    ]),
    monoBold: firstExistingFile([
      '/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf',
      '/System/Library/Fonts/Supplemental/Courier New Bold.ttf',
      'C:\\Windows\\Fonts\\consolab.ttf',
      'C:\\Windows\\Fonts\\courbd.ttf',
    ]),
    cjk: discoverCjkFontPath(),
  };
  return cachedFontBundle;
}

const LABELS: Record<string, { en: string; zh: string }> = {
  docTitle: { en: 'SCADA / HMI / PLC ENGINEERING DOSSIER', zh: '海为云组态 SCADA / HMI / PLC 工程技术文档' },
  docSubtitle: { en: 'As-Built Interface Diagrams, I/O Register Book, Logic & Safety Audit', zh: '竣工组态界面矢量图、变量寄存器表、控制逻辑与安全审校报告' },
  tocTitle: { en: 'Table of Contents', zh: '文档目录' },
  cover: { en: 'Executive Engineering Control Sheet', zh: '工程概览与控制页' },
  architecture: { en: 'System & Network Topology Architecture', zh: '系统网络拓扑与通讯架构' },
  hmi_screens: { en: 'HMI Interface Diagrams & Widget Cross-Reference', zh: 'HMI 组态界面矢量图与控件变量对照表' },
  variables: { en: 'Variable & PLC I/O Register Book', zh: '变量数据库与 PLC I/O 寄存器清单' },
  logic_and_scripts: { en: 'IEC 61131-3 Logic POUs, JS Tasks & Event Triggers', zh: 'IEC 61131-3 控制逻辑、JS 脚本与事件触发器' },
  alarms: { en: 'ISA-18.2 Alarm Matrix & Audio Alert Routing', zh: 'ISA-18.2 报警策略矩阵与声光推送路由' },
  iiot_and_data: { en: 'IIoT Protocols (MQTT / OPC UA), Recipes, Trends & Reporting', zh: '工业物联网 (MQTT / OPC UA)、配方、趋势与报表配置' },
  security_and_audit: { en: 'Safety Audit Certificate, Security Policy & Revision Trail', zh: '部署前安全审校证书、权限安全策略与变更审计' },
  ready: { en: 'DEPLOYMENT READY', zh: '具备部署条件' },
  blocked: { en: 'ACTION REQUIRED', zh: '需整改后部署' },
  page: { en: 'Page', zh: '第' },
  of: { en: 'of', zh: '/' },
  noneConfigured: { en: 'No entries configured in this project.', zh: '本工程暂未配置此项。' },
};

function label(key: keyof typeof LABELS, language: PdfLanguage, hasCjkFont: boolean): string {
  const entry = LABELS[key];
  if (!entry) return key;
  if (language === 'en' || !hasCjkFont) return entry.en;
  if (language === 'zh') return entry.zh;
  return `${entry.en}  /  ${entry.zh}`;
}

/**
 * Strip unsafe active SVG nodes or remote resource refs before vector PDF conversion.
 */
function sanitizeSvgForPdf(svgMarkup: string): string {
  return svgMarkup
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<foreignObject\b[^>]*\/?>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<image\b[^>]*\/?>/gi, '')
    .replace(/<feImage\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|javascript:|vbscript:|data:)[^"]*"|'\s*(?:https?:|javascript:|vbscript:|data:)[^']*'|(?:https?:|javascript:|vbscript:|data:)[^\s>]+)/gi,
      ''
    );
}

function safeText(value: unknown, hasCjkFont: boolean, maxLen = 220): string {
  if (value === null || value === undefined) return '—';
  let str = typeof value === 'string' ? value : String(value);
  str = str.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  if (!hasCjkFont && CJK_REGEX.test(str)) {
    // Prevent PDFKit WinAnsi font crash/mojibake if host has no CJK font installed
    str = str.replace(/[^\x20-\x7E\n\t°±µΩ≤≥×÷—–•]/g, '?');
  }
  if (str.length > maxLen) {
    return `${str.slice(0, maxLen - 1)}…`;
  }
  return str || '—';
}

function formatFooterPageText(page: number, total: number, language: PdfLanguage, hasCjkFont: boolean): string {
  if (language === 'zh' && hasCjkFont) return `第 ${page} / ${total} 页`;
  if (language === 'bilingual' && hasCjkFont) return `Page ${page} / ${total}`;
  return `Page ${page} of ${total}`;
}

function compactTopologyBadge(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (upper === 'SIGNANDENCRYPT') return 'SIGN+ENC';
  if (upper === 'SIGN') return 'SIGN';
  if (upper.length > 9) return `${upper.slice(0, 8)}…`;
  return upper;
}

export function sanitizePdfDownloadFileName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_-]+$/g, '')
    .slice(0, 96);
  const base = cleaned || 'haiwell-engineering-dossier';
  return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
}

export function resolveSafePdfOutputPath(outputPath: string, baseDirOverride?: string): string {
  const raw = String(outputPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('INVALID_OUTPUT_PATH: outputPath must be a non-empty .pdf filename or relative path.');
  }
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Absolute drive or UNC paths are not allowed.');
  }
  if (!raw.toLowerCase().endsWith('.pdf')) {
    throw new Error('INVALID_OUTPUT_PATH: outputPath must end with ".pdf".');
  }
  const baseDir = path.resolve(
    baseDirOverride ?? process.env.HAIWELL_PDF_EXPORT_DIR?.trim() ?? path.resolve(process.cwd(), 'exports')
  );
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
  const boundary = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!resolved.startsWith(boundary)) {
    throw new Error(
      `PATH_TRAVERSAL_BLOCKED: outputPath must resolve strictly inside "${baseDir}". Received "${outputPath}".`
    );
  }

  // Reject any symlink at the target path itself (including broken symlinks!)
  try {
    const targetStat = fs.lstatSync(resolved);
    if (targetStat.isSymbolicLink()) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Target path "${outputPath}" is a symlink.`);
    }
    if (targetStat.isDirectory()) {
      throw new Error(`INVALID_OUTPUT_PATH: Target path "${outputPath}" is a directory.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  // Verify every existing ancestor between baseDir and target is not a symlink escaping the sandbox
  const realBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir;
  const realBoundary = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  let cursor = path.dirname(resolved);
  while (cursor.startsWith(boundary) || cursor === baseDir) {
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        const realCursor = fs.existsSync(cursor) ? fs.realpathSync(cursor) : '';
        if (!realCursor || (realCursor !== realBase && !realCursor.startsWith(realBoundary))) {
          throw new Error(`PATH_TRAVERSAL_BLOCKED: Parent directory symlink escapes "${baseDir}".`);
        }
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlinked parent directory inside "${baseDir}" is disallowed.`);
      }
      const realCursor = fs.realpathSync(cursor);
      if (realCursor !== realBase && !realCursor.startsWith(realBoundary)) {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Parent directory resolves outside "${baseDir}".`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (cursor === baseDir) break;
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  return resolved;
}

/**
 * Write PDF bytes safely without following symlinks (mitigates TOCTOU symlink swaps).
 */
export function writeBufferSafelyNoFollow(targetPath: string, buffer: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_TRUNC |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(targetPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, buffer);
  } finally {
    fs.closeSync(fd);
  }
}

interface TableColumn {
  header: string;
  width: number;
  align?: 'left' | 'right' | 'center';
  mono?: boolean;
}

const cachedFontBuffers = new Map<string, Buffer>();

function readCachedFontBuffer(filePath: string): Buffer {
  const hit = cachedFontBuffers.get(filePath);
  if (hit) return hit;
  const buf = fs.readFileSync(filePath);
  cachedFontBuffers.set(filePath, buf);
  return buf;
}

class DossierBuilder {
  readonly doc: PDFKit.PDFDocument;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly margin = 40;
  readonly contentWidth: number;
  readonly headerBottomY = 46;
  readonly footerTopY: number;
  readonly hasCjkFont: boolean;
  readonly hasSansFont: boolean;
  readonly hasSansBoldFont: boolean;
  readonly hasSansItalicFont: boolean;
  readonly hasSansBoldItalicFont: boolean;
  readonly hasMonoFont: boolean;
  readonly hasMonoBoldFont: boolean;
  readonly language: PdfLanguage;
  readonly project: HaiwellProject;
  readonly generatedAt: string;
  readonly maxItemsPerTable: number;
  readonly chapterPages: Array<{ section: PdfDossierSection; title: string; pageNumber: number }> = [];
  private currentPageHeaderTitle = '';

  constructor(project: HaiwellProject, options: Required<Pick<PdfDossierOptions, 'language' | 'paperSize' | 'maxItemsPerTable' | 'generatedAt'>>) {
    this.project = project;
    this.language = options.language;
    this.maxItemsPerTable = options.maxItemsPerTable;
    this.generatedAt = options.generatedAt;

    const size: [number, number] = options.paperSize === 'LETTER' ? [612, 792] : [595.28, 841.89];
    this.pageWidth = size[0];
    this.pageHeight = size[1];
    this.contentWidth = this.pageWidth - this.margin * 2;
    this.footerTopY = this.pageHeight - 36;

    // Zero PDFKit auto-margins so explicit DossierBuilder pagination is the single source of truth;
    // non-zero bottom margins previously triggered silent blank pages when drawing footers at footerTopY + 6.
    this.doc = new PDFDocument({
      size,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      bufferPages: true,
      autoFirstPage: true,
      info: {
        Title: `${project.name} — Haiwell Cloud SCADA Engineering Dossier (Rev ${project.revision})`,
        Author: 'Haiwell Cloud SCADA MCP Server',
        Subject: `Industrial SCADA/HMI/PLC Engineering Documentation (${project.targetHardware})`,
        Keywords: `Haiwell, SCADA, HMI, PLC, ${project.targetHardware}, ISA-101, IEC 61131-3`,
        Creator: `haiwell-cloud-scada-mcp v${SERVER_VERSION}`,
      },
    });

    const bundle = discoverEmbeddedFontBundle();
    // Pass raw Buffer bytes (never file path strings) so pdfkit.standalone.js inside .mcpb embeds fonts identically to Node pdfkit
    const tryRegister = (alias: string, filePath: string | null): boolean => {
      if (!filePath) return false;
      try {
        const fontBytes = readCachedFontBuffer(filePath);
        this.doc.registerFont(alias, fontBytes);
        return true;
      } catch {
        return false;
      }
    };

    this.hasSansFont = tryRegister('Sans', bundle.sans);
    this.hasSansBoldFont = tryRegister('SansBold', bundle.sansBold);
    this.hasSansItalicFont = tryRegister('SansItalic', bundle.sansItalic);
    this.hasSansBoldItalicFont = tryRegister('SansBoldItalic', bundle.sansBoldItalic);
    this.hasMonoFont = tryRegister('Mono', bundle.mono);
    this.hasMonoBoldFont = tryRegister('MonoBold', bundle.monoBold);

    // Attempt CJK / Unicode font registration when bilingual/zh requested or project contains CJK text
    const needsCjk = options.language !== 'en' || containsCjk(project);
    this.hasCjkFont = needsCjk ? tryRegister('CJK', bundle.cjk) : false;
  }

  fontRegular(text?: string): string {
    if (this.hasCjkFont && text && CJK_REGEX.test(text)) {
      return 'CJK';
    }
    if (this.hasSansFont) return 'Sans';
    return 'Helvetica';
  }

  fontBold(text?: string): string {
    if (this.hasCjkFont && text && CJK_REGEX.test(text)) {
      return 'CJK';
    }
    if (this.hasSansBoldFont) return 'SansBold';
    if (this.hasSansFont) return 'Sans';
    return 'Helvetica-Bold';
  }

  fontMono(text?: string): string {
    if (this.hasCjkFont && text && CJK_REGEX.test(text)) {
      return 'CJK';
    }
    if (this.hasMonoFont) return 'Mono';
    return 'Courier';
  }

  private resolveSvgFont(family: string, bold: boolean, italic: boolean, screenHasCjk: boolean): string {
    if (this.hasCjkFont && screenHasCjk) {
      return 'CJK';
    }
    if (/mono|courier|consolas/i.test(family)) {
      if (bold && this.hasMonoBoldFont) return 'MonoBold';
      if (this.hasMonoFont) return 'Mono';
      return bold ? 'Courier-Bold' : 'Courier';
    }
    if (bold && italic) {
      if (this.hasSansBoldItalicFont) return 'SansBoldItalic';
      if (this.hasSansBoldFont) return 'SansBold';
      return 'Helvetica-BoldOblique';
    }
    if (bold) {
      if (this.hasSansBoldFont) return 'SansBold';
      return 'Helvetica-Bold';
    }
    if (italic) {
      if (this.hasSansItalicFont) return 'SansItalic';
      if (this.hasSansFont) return 'Sans';
      return 'Helvetica-Oblique';
    }
    if (this.hasSansFont) return 'Sans';
    return 'Helvetica';
  }

  currentPageNumber(): number {
    return this.doc.bufferedPageRange().count;
  }

  startNewPage(headerTitle?: string): void {
    if (headerTitle !== undefined) this.currentPageHeaderTitle = headerTitle;
    this.doc.addPage();
    this.doc.y = 56;
  }

  ensureSpace(requiredHeight: number): void {
    if (this.doc.y + requiredHeight > this.footerTopY - 10) {
      this.startNewPage();
    }
  }

  private truncateToWidth(text: string, fontName: string, fontSize: number, maxWidth: number): string {
    this.doc.font(fontName).fontSize(fontSize);
    if (this.doc.widthOfString(text) <= maxWidth) return text;
    let end = text.length;
    while (end > 1 && this.doc.widthOfString(`${text.slice(0, end)}…`) > maxWidth) {
      end--;
    }
    return `${text.slice(0, Math.max(1, end))}…`;
  }

  drawChapterHeader(section: PdfDossierSection, chapterNum: number): void {
    const title = `${chapterNum}. ${label(section, this.language, this.hasCjkFont)}`;
    this.startNewPage(title);
    this.chapterPages.push({ section, title, pageNumber: this.currentPageNumber() });

    const y = this.doc.y;
    const fontName = this.fontBold(title);
    const fontSize = this.language === 'bilingual' ? 10.2 : 12;
    this.doc.font(fontName).fontSize(fontSize);
    const textHeight = this.doc.heightOfString(title, { width: this.contentWidth - 20 });
    const bannerH = Math.max(22, Math.ceil(textHeight + 10));

    this.doc.save();
    this.doc.rect(this.margin, y, 4, bannerH).fill(COLORS.accent);
    this.doc.rect(this.margin + 4, y, this.contentWidth - 4, bannerH).fill(COLORS.panelBg);
    this.doc
      .font(fontName)
      .fontSize(fontSize)
      .fillColor(COLORS.ink)
      .text(title, this.margin + 12, y + Math.max(5, (bannerH - textHeight) / 2), { width: this.contentWidth - 20 });
    this.doc.restore();
    this.doc.y = y + bannerH + 10;
  }

  drawSubHeading(text: string): void {
    const safe = safeText(text, this.hasCjkFont, 160);
    this.ensureSpace(26);
    const y = this.doc.y;
    this.doc
      .font(this.fontBold(safe))
      .fontSize(9.5)
      .fillColor(COLORS.accentDark)
      .text(safe, this.margin, y, { width: this.contentWidth });
    const lineY = this.doc.y + 2;
    this.doc.moveTo(this.margin, lineY).lineTo(this.margin + this.contentWidth, lineY).lineWidth(0.6).strokeColor(COLORS.border).stroke();
    this.doc.y = lineY + 6;
  }

  drawMutedNote(text: string): void {
    const safe = safeText(text, this.hasCjkFont, 320);
    this.ensureSpace(18);
    this.doc
      .font(this.fontRegular(safe))
      .fontSize(8)
      .fillColor(COLORS.muted)
      .text(safe, this.margin, this.doc.y, { width: this.contentWidth });
    this.doc.y += 6;
  }

  drawTable(columns: TableColumn[], rows: string[][], opts: { fontSize?: number; emptyText?: string } = {}): void {
    const fontSize = opts.fontSize ?? 7.4;
    if (rows.length === 0) {
      this.drawMutedNote(opts.emptyText ?? label('noneConfigured', this.language, this.hasCjkFont));
      return;
    }

    const clipped = rows.length > this.maxItemsPerTable;
    const displayRows = clipped ? rows.slice(0, this.maxItemsPerTable) : rows;

    const totalConfigured = columns.reduce((sum, c) => sum + c.width, 0);
    const scale = totalConfigured > 0 ? this.contentWidth / totalConfigured : 1;
    const widths = columns.map((c) => c.width * scale);

    const drawHeaderRow = (): void => {
      const hy = this.doc.y;
      const headerH = 18;
      this.doc.save();
      this.doc.rect(this.margin, hy, this.contentWidth, headerH).fill(COLORS.ink);
      let cx = this.margin;
      for (let i = 0; i < columns.length; i++) {
        const col = columns[i];
        const txt = safeText(col.header, this.hasCjkFont, 48);
        this.doc
          .font(this.fontBold(txt))
          .fontSize(fontSize)
          .fillColor(COLORS.white)
          .text(txt, cx + 4, hy + 5, {
            width: widths[i] - 8,
            align: col.align ?? 'left',
            ellipsis: true,
            lineBreak: false,
          });
        cx += widths[i];
      }
      this.doc.restore();
      this.doc.y = hy + headerH;
    };

    this.ensureSpace(40);
    drawHeaderRow();

    for (let r = 0; r < displayRows.length; r++) {
      const row = displayRows[r];
      // Measure row height accurately across all cells
      let rowH = 15;
      for (let i = 0; i < columns.length; i++) {
        const cell = safeText(row[i] ?? '—', this.hasCjkFont, 180);
        const fnt = columns[i].mono ? this.fontMono(cell) : this.fontRegular(cell);
        this.doc.font(fnt).fontSize(fontSize);
        const h = this.doc.heightOfString(cell, { width: Math.max(12, widths[i] - 8) });
        if (h + 7 > rowH) rowH = Math.min(72, Math.ceil(h + 7));
      }

      if (this.doc.y + rowH > this.footerTopY - 8) {
        this.startNewPage();
        drawHeaderRow();
      }

      const ry = this.doc.y;
      if (r % 2 === 1) {
        this.doc.save();
        this.doc.rect(this.margin, ry, this.contentWidth, rowH).fill(COLORS.zebra);
        this.doc.restore();
      }

      let cx = this.margin;
      for (let i = 0; i < columns.length; i++) {
        const cell = safeText(row[i] ?? '—', this.hasCjkFont, 180);
        const col = columns[i];
        const fnt = col.mono ? this.fontMono(cell) : this.fontRegular(cell);
        this.doc
          .font(fnt)
          .fontSize(fontSize)
          .fillColor(COLORS.body)
          .text(cell, cx + 4, ry + 3.5, {
            width: Math.max(12, widths[i] - 8),
            height: rowH - 5,
            align: col.align ?? 'left',
            ellipsis: true,
          });
        cx += widths[i];
      }

      this.doc
        .moveTo(this.margin, ry + rowH)
        .lineTo(this.margin + this.contentWidth, ry + rowH)
        .lineWidth(0.35)
        .strokeColor(COLORS.border)
        .stroke();
      this.doc.y = ry + rowH;
    }

    if (clipped) {
      this.drawMutedNote(
        `Showing first ${this.maxItemsPerTable} of ${rows.length} rows (increase maxItemsPerTable to export more).`
      );
    } else {
      this.doc.y += 8;
    }
  }

  drawCodeBlock(title: string, code: string, metaLine?: string): void {
    const safeTitle = safeText(title, this.hasCjkFont, 120);
    const MAX_CODE_CHARS = 16000;
    const MAX_CODE_LINES = 200;
    const rawNormalized = String(code ?? '').replace(/\r\n/g, '\n');
    const allLines = rawNormalized.split('\n');
    const charTruncated = rawNormalized.length > MAX_CODE_CHARS;
    const boundedText = safeText(code, this.hasCjkFont, MAX_CODE_CHARS);
    const boundedLines = boundedText.split('\n');
    const lineTruncated = boundedLines.length > MAX_CODE_LINES;
    const lines = lineTruncated ? boundedLines.slice(0, MAX_CODE_LINES) : boundedLines;
    const estimatedHeight = Math.min(280, Math.max(38, lines.length * 9.5 + 32));
    this.ensureSpace(Math.min(110, estimatedHeight));

    const headerY = this.doc.y;
    this.doc.save();
    this.doc.rect(this.margin, headerY, this.contentWidth, 18).fill('#1E293B');
    this.doc
      .font(this.fontBold(safeTitle))
      .fontSize(8)
      .fillColor(COLORS.white)
      .text(safeTitle, this.margin + 8, headerY + 5, { width: this.contentWidth * 0.65, lineBreak: false, ellipsis: true });
    if (metaLine) {
      const sm = safeText(metaLine, this.hasCjkFont, 80);
      this.doc
        .font(this.fontRegular(sm))
        .fontSize(7)
        .fillColor('#94A3B8')
        .text(sm, this.margin + this.contentWidth * 0.65, headerY + 5.5, {
          width: this.contentWidth * 0.35 - 8,
          align: 'right',
          lineBreak: false,
          ellipsis: true,
        });
    }
    this.doc.restore();
    this.doc.y = headerY + 18;

    // Render monospace lines chunked safely across page boundaries with exact measured height
    const chunkSize = 36;
    for (let i = 0; i < lines.length; i += chunkSize) {
      const slice = lines.slice(i, i + chunkSize).join('\n');
      const codeFont = this.fontMono(slice);
      this.doc.font(codeFont).fontSize(7.2);
      const measuredH = this.doc.heightOfString(slice, {
        width: this.contentWidth - 16,
        lineGap: 1.5,
      });
      const boxH = Math.max(20, Math.ceil(measuredH + 12));
      if (this.doc.y + boxH > this.footerTopY - 8) {
        this.startNewPage();
      }
      const by = this.doc.y;
      this.doc.save();
      this.doc.rect(this.margin, by, this.contentWidth, boxH).fill(COLORS.codeBg);
      this.doc
        .font(codeFont)
        .fontSize(7.2)
        .fillColor(COLORS.codeText)
        .text(slice, this.margin + 8, by + 6, { width: this.contentWidth - 16, lineGap: 1.5 });
      this.doc.restore();
      this.doc.y = by + boxH;
    }
    if (lineTruncated || charTruncated) {
      this.drawMutedNote(
        `Source truncated for PDF layout (showing ${lines.length} of ${allLines.length} lines, ${Math.min(rawNormalized.length, MAX_CODE_CHARS)} of ${rawNormalized.length} chars). Export full source via haiwell_project_export.`
      );
    } else {
      this.doc.y += 8;
    }
  }

  /**
   * Draw an auto-generated crisp vector System & Network Topology schematic.
   */
  drawTopologyDiagram(): void {
    const devices = this.project.devices;
    const upstreamNodes: Array<{ title: string; subtitle: string; badge: string }> = [];
    if (this.project.mqtt.brokerUri || this.project.mqtt.bindings.length > 0) {
      upstreamNodes.push({
        title: `MQTT (${this.project.mqtt.mode})`,
        subtitle: `${this.project.mqtt.brokerUri} (${this.project.mqtt.bindings.length} bindings)`,
        badge: this.project.mqtt.tlsEnabled ? 'TLS' : 'PLAIN',
      });
    }
    if (this.project.opcua.nodes.length > 0 || this.project.opcua.endpointUrl) {
      upstreamNodes.push({
        title: `OPC UA ${this.project.opcua.role}`,
        subtitle: `${this.project.opcua.nodes.length} nodes · ${this.project.opcua.securityPolicy}`,
        badge: this.project.opcua.securityMode,
      });
    }
    if (this.project.cloudMonitor.enabled) {
      upstreamNodes.push({
        title: this.project.cloudMonitor.platform,
        subtitle: `NetPort ${this.project.cloudMonitor.networkProjectPort} · Web=${this.project.cloudMonitor.webScadaEnabled ? 'ON' : 'OFF'}`,
        badge: 'CLOUD',
      });
    }
    for (const rpt of this.project.dataReportingServers.slice(0, 2)) {
      upstreamNodes.push({
        title: rpt.name,
        subtitle: `${rpt.protocol} · ${rpt.reportMode} (${rpt.intervalMs}ms)`,
        badge: rpt.tlsRequired ? 'TLS' : 'LAN',
      });
    }
    if (upstreamNodes.length === 0) {
      upstreamNodes.push({
        title: 'Local Operator HMI',
        subtitle: `Port ${this.project.networkProjectPort} · Standalone`,
        badge: 'OFFLINE',
      });
    }

    const leftDevices = devices.slice(0, 6);
    const maxNodes = Math.max(1, leftDevices.length, upstreamNodes.length);
    const diagramH = Math.max(135, Math.min(250, maxNodes * 36 + 34));
    this.ensureSpace(diagramH + 20);

    const topY = this.doc.y;
    const x0 = this.margin;
    const w = this.contentWidth;

    this.doc.save();
    // Blueprint frame
    this.doc.roundedRect(x0, topY, w, diagramH, 4).fillAndStroke(COLORS.zebra, COLORS.borderDark);
    this.doc.rect(x0, topY, w, 18).fill(COLORS.ink);
    this.doc
      .font(this.fontBold())
      .fontSize(7.5)
      .fillColor(COLORS.white)
      .text('SYSTEM & FIELD COMMUNICATIONS TOPOLOGY (VECTOR SCHEMATIC)', x0 + 8, topY + 5, {
        width: w - 16,
        lineBreak: false,
      });

    const colW = 148;
    const centerW = 152;
    const leftX = x0 + 12;
    const centerX = x0 + (w - centerW) / 2;
    const rightX = x0 + w - colW - 12;
    const innerTop = topY + 26;
    const innerH = diagramH - 34;

    // Center Haiwell SCADA/HMI Core Node
    const coreH = 74;
    const coreY = innerTop + (innerH - coreH) / 2;
    this.doc.roundedRect(centerX, coreY, centerW, coreH, 5).fillAndStroke(COLORS.ink, COLORS.accent);
    this.doc.rect(centerX, coreY, centerW, 16).fill(COLORS.accent);
    this.doc
      .font(this.fontBold())
      .fontSize(7.5)
      .fillColor(COLORS.white)
      .text('HAIWELL SCADA / HMI CORE', centerX + 6, coreY + 4.5, { width: centerW - 12, align: 'center', lineBreak: false });
    this.doc
      .font(this.fontBold(this.project.targetHardware))
      .fontSize(8.5)
      .fillColor(COLORS.white)
      .text(safeText(this.project.targetHardware, this.hasCjkFont, 26), centerX + 6, coreY + 23, {
        width: centerW - 12,
        align: 'center',
        lineBreak: false,
      });
    this.doc
      .font(this.fontMono())
      .fontSize(7)
      .fillColor('#BAE6FD')
      .text(
        `${this.project.resolution.width}x${this.project.resolution.height} · Port ${this.project.networkProjectPort}`,
        centerX + 6,
        coreY + 38,
        { width: centerW - 12, align: 'center', lineBreak: false }
      );
    this.doc
      .font(this.fontRegular())
      .fontSize(6.8)
      .fillColor('#CBD5E1')
      .text(
        `${Object.keys(this.project.tags).length} Tags · ${this.project.screens.length} Screens · ${this.project.pous.length} POUs`,
        centerX + 6,
        coreY + 52,
        { width: centerW - 12, align: 'center', lineBreak: false }
      );

    // Left column: Field PLC / RTU Drivers
    const leftCount = Math.max(1, leftDevices.length);
    const leftSlot = innerH / leftCount;
    for (let i = 0; i < leftCount; i++) {
      const dev = leftDevices[i];
      const boxH = Math.min(30, leftSlot - 6);
      const by = innerTop + i * leftSlot + (leftSlot - boxH) / 2;
      this.doc.roundedRect(leftX, by, colW, boxH, 3).fillAndStroke(COLORS.white, COLORS.borderDark);
      const rawTitle = dev ? safeText(`${dev.name} (St:${dev.stationId})`, this.hasCjkFont, 40) : 'Internal Tags Only';
      const titleFont = this.fontBold(rawTitle);
      const title = this.truncateToWidth(rawTitle, titleFont, 7, colW - 10);
      const rawSub = dev
        ? dev.transport === 'RTU'
          ? `${dev.protocol} · ${dev.serialPort ?? 'COM1'} ${dev.baudRate ?? 9600}`
          : `${dev.protocol} · ${dev.host ?? '0.0.0.0'}:${dev.port ?? 502}`
        : 'No external PLC drivers configured';
      const subFont = this.fontMono(rawSub);
      const sub = this.truncateToWidth(safeText(rawSub, this.hasCjkFont, 54), subFont, 6.2, colW - 10);
      this.doc.font(titleFont).fontSize(7).fillColor(COLORS.ink).text(title, leftX + 5, by + 4, {
        lineBreak: false,
      });
      this.doc.font(subFont).fontSize(6.2).fillColor(COLORS.muted).text(sub, leftX + 5, by + 15, {
        lineBreak: false,
      });

      // Orthogonal connector -> center core
      const startX = leftX + colW;
      const startY = by + boxH / 2;
      const midX = startX + (centerX - startX) / 2;
      const endY = coreY + coreH / 2;
      this.doc
        .moveTo(startX, startY)
        .lineTo(midX, startY)
        .lineTo(midX, endY)
        .lineTo(centerX, endY)
        .lineWidth(0.9)
        .strokeColor(COLORS.accent)
        .stroke();
    }

    // Right column: Upstream IIoT / Cloud / OPC UA
    const rightSlot = innerH / upstreamNodes.length;
    for (let i = 0; i < upstreamNodes.length; i++) {
      const node = upstreamNodes[i];
      const boxH = Math.min(30, rightSlot - 6);
      const by = innerTop + i * rightSlot + (rightSlot - boxH) / 2;
      this.doc.roundedRect(rightX, by, colW, boxH, 3).fillAndStroke(COLORS.white, COLORS.borderDark);
      const badge = compactTopologyBadge(node.badge);
      const badgeW = 42;
      const nodeTitleFont = this.fontBold(node.title);
      const nodeTitle = this.truncateToWidth(safeText(node.title, this.hasCjkFont, 40), nodeTitleFont, 7, colW - badgeW - 12);
      const nodeSubFont = this.fontRegular(node.subtitle);
      const nodeSub = this.truncateToWidth(safeText(node.subtitle, this.hasCjkFont, 54), nodeSubFont, 6.2, colW - 10);
      this.doc.font(nodeTitleFont).fontSize(7).fillColor(COLORS.ink).text(nodeTitle, rightX + 5, by + 4, {
        lineBreak: false,
      });
      this.doc.font(this.fontMono(badge)).fontSize(5.8).fillColor(COLORS.accentDark).text(badge, rightX + colW - badgeW - 4, by + 4.5, {
        width: badgeW,
        align: 'right',
        lineBreak: false,
      });
      this.doc.font(nodeSubFont).fontSize(6.2).fillColor(COLORS.muted).text(nodeSub, rightX + 5, by + 15, {
        lineBreak: false,
      });

      const startX = centerX + centerW;
      const startY = coreY + coreH / 2;
      const midX = startX + (rightX - startX) / 2;
      const endY = by + boxH / 2;
      this.doc
        .moveTo(startX, startY)
        .lineTo(midX, startY)
        .lineTo(midX, endY)
        .lineTo(rightX, endY)
        .lineWidth(0.9)
        .strokeColor(COLORS.accentDark)
        .stroke();
    }

    this.doc.restore();
    this.doc.y = topY + diagramH + 6;
    const omittedNotes: string[] = [];
    if (devices.length > 6) {
      omittedNotes.push(`+${devices.length - 6} additional PLC driver(s) listed in table below`);
    }
    if (this.project.dataReportingServers.length > 2) {
      omittedNotes.push(`+${this.project.dataReportingServers.length - 2} additional reporting server(s) in IIoT chapter`);
    }
    if (omittedNotes.length > 0) {
      this.drawMutedNote(`Topology schematic capped for clarity: ${omittedNotes.join('; ')}.`);
    } else {
      this.doc.y += 6;
    }
  }

  /**
   * Render an HMI Screen SVG natively into vector PDF primitives inside a framed drawing block.
   */
  drawVectorHmiScreen(screen: HmiScreen, includeWidgetTable: boolean): void {
    const validation = validateHmiScreen(screen, this.project.tags);
    const svg = sanitizeSvgForPdf(renderScreenToSvg(screen, this.project.tags));

    const aspect = screen.height / Math.max(1, screen.width);
    const maxDiagramW = this.contentWidth - 16;
    const maxDiagramH = 290;
    let drawW = maxDiagramW;
    let drawH = drawW * aspect;
    if (drawH > maxDiagramH) {
      drawH = maxDiagramH;
      drawW = drawH / aspect;
    }

    const frameH = drawH + 34;
    this.ensureSpace(frameH + 24);
    const frameY = this.doc.y;

    this.doc.save();
    this.doc.roundedRect(this.margin, frameY, this.contentWidth, frameH, 4).fillAndStroke(COLORS.white, COLORS.borderDark);
    this.doc.rect(this.margin, frameY, this.contentWidth, 22).fill(COLORS.ink);

    const screenHeader = `${screen.name}  [${screen.id}]  ·  ${screen.width}x${screen.height}px  ·  ${screen.widgets.length} widgets`;
    this.doc
      .font(this.fontBold(screenHeader))
      .fontSize(8.2)
      .fillColor(COLORS.white)
      .text(safeText(screenHeader, this.hasCjkFont, 88), this.margin + 8, frameY + 6.5, {
        width: this.contentWidth - 140,
        lineBreak: false,
        ellipsis: true,
      });

    const isClean = validation.collisions.length === 0 && validation.outOfBounds.length === 0;
    const badgeText = isClean
      ? '0 COLLISIONS · 0 OOB'
      : `${validation.collisions.length} COLL · ${validation.outOfBounds.length} OOB`;
    this.doc
      .roundedRect(this.margin + this.contentWidth - 122, frameY + 4, 114, 14, 2)
      .fill(isClean ? COLORS.passBg : COLORS.warnBg);
    this.doc
      .font(this.fontBold())
      .fontSize(6.8)
      .fillColor(isClean ? COLORS.passText : COLORS.warnText)
      .text(badgeText, this.margin + this.contentWidth - 120, frameY + 7.5, {
        width: 110,
        align: 'center',
        lineBreak: false,
      });
    this.doc.restore();

    // Render SVG natively into vector PDF paths
    const svgX = this.margin + (this.contentWidth - drawW) / 2;
    const svgY = frameY + 28;
    const screenHasCjk = containsCjk(screen);
    try {
      SVGtoPDF(this.doc, svg, svgX, svgY, {
        width: drawW,
        height: drawH,
        preserveAspectRatio: 'xMidYMid meet',
        assumePt: true,
        fontCallback: (family: string, bold: boolean, italic: boolean) =>
          this.resolveSvgFont(family, bold, italic, screenHasCjk),
      });
    } catch {
      // Fallback vector outline if an unusual SVG primitive fails parsing
      this.doc.save();
      this.doc.rect(svgX, svgY, drawW, drawH).fillAndStroke(COLORS.panelBg, COLORS.borderDark);
      for (const w of screen.widgets) {
        const sx = svgX + (w.x / Math.max(1, screen.width)) * drawW;
        const sy = svgY + (w.y / Math.max(1, screen.height)) * drawH;
        const sw = Math.max(4, (w.width / Math.max(1, screen.width)) * drawW);
        const sh = Math.max(4, (w.height / Math.max(1, screen.height)) * drawH);
        this.doc.rect(sx, sy, sw, sh).strokeColor(COLORS.accentDark).lineWidth(0.5).stroke();
      }
      this.doc.restore();
    }

    this.doc.y = frameY + frameH + 8;

    if (includeWidgetTable) {
      const widgetRows = screen.widgets.map((w) => {
        const tag: TagDefinition | undefined = w.tagName ? this.project.tags[w.tagName] : undefined;
        const bindingMeta = tag
          ? `${tag.dataType} (${tag.access}${tag.address ? ` @ ${tag.address}` : ''})`
          : w.tagName
            ? 'UNBOUND TAG'
            : 'Static / Navigation';
        return [
          w.id,
          w.type,
          `(${w.x},${w.y}) ${w.width}x${w.height}`,
          w.tagName ?? '—',
          bindingMeta,
          w.label ?? '—',
        ];
      });
      this.drawTable(
        [
          { header: 'Widget ID', width: 82, mono: true },
          { header: 'Type', width: 92, mono: true },
          { header: 'Geometry (px)', width: 88, mono: true },
          { header: 'Bound Tag', width: 98, mono: true },
          { header: 'PLC Type / Access', width: 86 },
          { header: 'Label / Caption', width: 70 },
        ],
        widgetRows,
        { fontSize: 6.9, emptyText: 'No widgets placed on this screen.' }
      );
    }
  }

  /**
   * Stamp cover page with live TOC page numbers, and add consistent running headers/footers to all pages.
   */
  stampCoverAndChrome(
    hasCover: boolean,
    auditSummary: ReturnType<typeof runProjectSafetyAudit>,
    docFingerprintPrefix: string
  ): void {
    const range = this.doc.bufferedPageRange();
    const totalPages = range.count;

    // 1. Populate Table of Contents on Page 0 if cover was enabled
    if (hasCover && totalPages >= 1) {
      this.doc.switchToPage(0);
      const tocY = 478;
      this.doc.save();
      this.doc
        .font(this.fontBold(label('tocTitle', this.language, this.hasCjkFont)))
        .fontSize(10.5)
        .fillColor(COLORS.ink)
        .text(label('tocTitle', this.language, this.hasCjkFont), this.margin, tocY, {
          width: this.contentWidth,
          lineBreak: false,
        });
      this.doc
        .moveTo(this.margin, tocY + 15)
        .lineTo(this.margin + this.contentWidth, tocY + 15)
        .lineWidth(1)
        .strokeColor(COLORS.accent)
        .stroke();

      let rowY = tocY + 24;
      const tocFontSize = this.language === 'bilingual' ? 8.1 : 9;
      for (const ch of this.chapterPages) {
        if (rowY > this.footerTopY - 22) break;
        const chFont = this.fontRegular(ch.title);
        const chTitle = this.truncateToWidth(safeText(ch.title, this.hasCjkFont, 120), chFont, tocFontSize, this.contentWidth - 58);
        this.doc
          .font(chFont)
          .fontSize(tocFontSize)
          .fillColor(COLORS.body)
          .text(chTitle, this.margin + 4, rowY, {
            lineBreak: false,
          });
        this.doc
          .font(this.fontMono())
          .fontSize(tocFontSize)
          .fillColor(COLORS.accentDark)
          .text(`p. ${ch.pageNumber}`, this.margin + this.contentWidth - 48, rowY, {
            width: 44,
            align: 'right',
            lineBreak: false,
          });
        this.doc
          .moveTo(this.margin + 4, rowY + 13)
          .lineTo(this.margin + this.contentWidth - 4, rowY + 13)
          .lineWidth(0.3)
          .strokeColor(COLORS.border)
          .stroke();
        rowY += 20;
      }

      // Bottom readiness summary strip on cover
      const stripY = Math.max(rowY + 14, this.footerTopY - 62);
      const ready = auditSummary.deploymentReady;
      const blockingCount = auditSummary.counts.critical + auditSummary.counts.high;
      const advisoryCount = auditSummary.counts.medium + auditSummary.counts.low;
      const safetyScore = Math.max(
        0,
        100 -
          auditSummary.counts.critical * 25 -
          auditSummary.counts.high * 15 -
          auditSummary.counts.medium * 5 -
          auditSummary.counts.low * 2
      );
      const readyStripText = `${ready ? label('ready', this.language, this.hasCjkFont) : label('blocked', this.language, this.hasCjkFont)}   ·   Critical/High: ${blockingCount}  |  Med/Low: ${advisoryCount}  |  Safety Score: ${safetyScore}/100`;
      this.doc.roundedRect(this.margin, stripY, this.contentWidth, 38, 4).fill(ready ? COLORS.passBg : COLORS.warnBg);
      this.doc
        .font(this.fontBold(readyStripText))
        .fontSize(8.5)
        .fillColor(ready ? COLORS.passText : COLORS.warnText)
        .text(readyStripText, this.margin + 12, stripY + 13, {
          width: this.contentWidth - 24,
          lineBreak: false,
        });
      this.doc.restore();
    }

    // 2. Running header (pages > 0) and footer (all pages)
    for (let i = 0; i < totalPages; i++) {
      this.doc.switchToPage(i);
      this.doc.save();
      if (i > 0 || !hasCover) {
        const hdrLeft = safeText(`${this.project.name} (${this.project.id}) · Rev ${this.project.revision}`, this.hasCjkFont, 70);
        const hdrRight = safeText(`${this.project.targetHardware} · ${this.project.resolution.width}x${this.project.resolution.height}`, this.hasCjkFont, 42);
        this.doc
          .font(this.fontBold(hdrLeft))
          .fontSize(7.2)
          .fillColor(COLORS.muted)
          .text(hdrLeft, this.margin, 22, { width: this.contentWidth * 0.65, lineBreak: false, ellipsis: true });
        this.doc
          .font(this.fontMono(hdrRight))
          .fontSize(7)
          .fillColor(COLORS.subtle)
          .text(hdrRight, this.margin + this.contentWidth * 0.65, 22, {
            width: this.contentWidth * 0.35,
            align: 'right',
            lineBreak: false,
          });
        this.doc
          .moveTo(this.margin, 34)
          .lineTo(this.margin + this.contentWidth, 34)
          .lineWidth(0.5)
          .strokeColor(COLORS.border)
          .stroke();
      }

      // Footer rule + left fingerprint + right Page X of Y
      const footerLeftText = `Haiwell Cloud SCADA MCP v${SERVER_VERSION}  ·  ${this.generatedAt}  ·  Doc:${docFingerprintPrefix}`;
      const footerPageText = formatFooterPageText(i + 1, totalPages, this.language, this.hasCjkFont);
      this.doc
        .moveTo(this.margin, this.footerTopY)
        .lineTo(this.margin + this.contentWidth, this.footerTopY)
        .lineWidth(0.5)
        .strokeColor(COLORS.border)
        .stroke();
      this.doc
        .font(this.fontMono(footerLeftText))
        .fontSize(6.8)
        .fillColor(COLORS.subtle)
        .text(footerLeftText, this.margin, this.footerTopY + 6, {
          width: this.contentWidth * 0.72,
          lineBreak: false,
          ellipsis: true,
        });
      this.doc
        .font(this.fontBold(footerPageText))
        .fontSize(7.2)
        .fillColor(COLORS.muted)
        .text(footerPageText, this.margin + this.contentWidth * 0.72, this.footerTopY + 6, {
          width: this.contentWidth * 0.28,
          align: 'right',
          lineBreak: false,
        });
      this.doc.restore();
    }
  }
}

export async function compileProjectPdfDossier(
  project: HaiwellProject,
  options: PdfDossierOptions = {}
): Promise<PdfDossierResult> {
  const sectionsIncluded: PdfDossierSection[] =
    options.sections && options.sections.length > 0
      ? [...new Set(options.sections)]
      : [...PDF_DOSSIER_SECTIONS];
  const language: PdfLanguage = options.language ?? 'en';
  const paperSize: PdfPaperSize = options.paperSize ?? 'A4';
  const includeAuditSummary = options.includeAuditSummary !== false;
  const includeWidgetTables = options.includeWidgetTables !== false;
  const maxItemsPerTable = Math.max(20, Math.min(2000, Math.floor(options.maxItemsPerTable ?? 500)));
  const generatedAt = options.generatedAt ?? new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC';

  const auditSummary = runProjectSafetyAudit(project);
  const tagList = Object.values(project.tags).sort((a, b) => a.name.localeCompare(b.name));
  const selectedScreens =
    options.screenIds && options.screenIds.length > 0
      ? project.screens.filter((s) => options.screenIds!.includes(s.id))
      : project.screens;
  const totalWidgets = project.screens.reduce((sum, s) => sum + s.widgets.length, 0);

  const builder = new DossierBuilder(project, {
    language,
    paperSize,
    maxItemsPerTable,
    generatedAt,
  });

  const chunks: Buffer[] = [];
  const donePromise = new Promise<Buffer>((resolve, reject) => {
    builder.doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    builder.doc.on('end', () => resolve(Buffer.concat(chunks)));
    builder.doc.on('error', reject);
  });

  const hasCover = sectionsIncluded.includes('cover');
  let chapterNum = 0;

  // =========================================================================
  // COVER PAGE
  // =========================================================================
  if (hasCover) {
    const doc = builder.doc;
    const m = builder.margin;
    const w = builder.contentWidth;

    doc.save();
    // Top deep-slate industrial banner
    doc.rect(0, 0, builder.pageWidth, 152).fill(COLORS.ink);
    doc.rect(0, 152, builder.pageWidth, 5).fill(COLORS.accent);

    const kTitle = label('docTitle', language, builder.hasCjkFont);
    const kSub = label('docSubtitle', language, builder.hasCjkFont);
    doc
      .font(builder.fontBold(kTitle))
      .fontSize(9.5)
      .fillColor('#38BDF8')
      .text(kTitle, m, 32, { width: w });
    doc
      .font(builder.fontBold(project.name))
      .fontSize(21)
      .fillColor(COLORS.white)
      .text(safeText(project.name, builder.hasCjkFont, 72), m, 52, { width: w });
    doc
      .font(builder.fontRegular(kSub))
      .fontSize(10)
      .fillColor('#CBD5E1')
      .text(kSub, m, 108, { width: w });
    doc.restore();

    // Project Identification Control Block
    const metaY = 176;
    doc.save();
    doc.roundedRect(m, metaY, w, 128, 4).fillAndStroke(COLORS.zebra, COLORS.borderDark);
    const metaPairs: Array<[string, string]> = [
      ['Project ID', project.id],
      ['Project File', project.hwdevFileName],
      ['Target Hardware', project.targetHardware],
      ['Display Resolution', `${project.resolution.width} × ${project.resolution.height} px`],
      ['Version / Revision', `v${project.version} (Rev ${project.revision})`],
      ['Default Language', project.defaultLanguage],
      ['Network / Cloud Port', `${project.networkProjectPort} (Cloud: ${project.cloudEnabled ? 'Enabled' : 'Disabled'})`],
      ['Generated Timestamp', generatedAt],
    ];
    const halfW = w / 2;
    metaPairs.forEach(([k, v], idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const px = m + 14 + col * halfW;
      const py = metaY + 14 + row * 28;
      doc.font(builder.fontBold()).fontSize(7.2).fillColor(COLORS.subtle).text(k.toUpperCase(), px, py, {
        width: halfW - 24,
        lineBreak: false,
      });
      doc.font(builder.fontMono(v)).fontSize(8.8).fillColor(COLORS.ink).text(safeText(v, builder.hasCjkFont, 44), px, py + 10, {
        width: halfW - 24,
        lineBreak: false,
        ellipsis: true,
      });
    });
    doc.restore();

    // 8-Tile Engineering KPI Grid
    const kpiY = 322;
    const kpiSafetyScore = Math.max(
      0,
      100 -
        auditSummary.counts.critical * 25 -
        auditSummary.counts.high * 15 -
        auditSummary.counts.medium * 5 -
        auditSummary.counts.low * 2
    );
    const kpis: Array<[string, string]> = [
      ['PLC / Drivers', String(project.devices.length)],
      ['Variables / Tags', String(tagList.length)],
      ['HMI Screens', String(project.screens.length)],
      ['HMI Widgets', String(totalWidgets)],
      ['IEC 61131-3 POUs', String(project.pous.length)],
      ['JS Scripts / Triggers', `${project.scripts.length} / ${project.eventTriggers.length}`],
      ['ISA-18.2 Alarms', String(project.alarms.length)],
      ['Safety Score', `${kpiSafetyScore}/100`],
    ];
    const tileGap = 8;
    const tileW = (w - tileGap * 3) / 4;
    const tileH = 58;
    kpis.forEach(([k, v], idx) => {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      const tx = m + col * (tileW + tileGap);
      const ty = kpiY + row * (tileH + tileGap);
      doc.save();
      doc.roundedRect(tx, ty, tileW, tileH, 4).fillAndStroke(COLORS.white, COLORS.border);
      doc.rect(tx, ty, tileW, 3).fill(COLORS.accent);
      doc.font(builder.fontBold()).fontSize(17).fillColor(COLORS.ink).text(v, tx + 10, ty + 14, {
        width: tileW - 20,
        lineBreak: false,
      });
      doc.font(builder.fontRegular()).fontSize(7.4).fillColor(COLORS.muted).text(k, tx + 10, ty + 38, {
        width: tileW - 20,
        lineBreak: false,
      });
      doc.restore();
    });
  }

  // =========================================================================
  // CHAPTER: ARCHITECTURE & COMMUNICATIONS
  // =========================================================================
  if (sectionsIncluded.includes('architecture')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('architecture', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'architecture',
        title: `${chapterNum}. ${label('architecture', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    builder.drawTopologyDiagram();
    builder.drawSubHeading('PLC & Fieldbus Communication Drivers');
    builder.drawTable(
      [
        { header: 'ID', width: 58, mono: true },
        { header: 'Device Name', width: 88 },
        { header: 'Protocol', width: 86, mono: true },
        { header: 'Endpoint / RS-485 COM', width: 112, mono: true },
        { header: 'Stn', width: 26, align: 'center', mono: true },
        { header: 'Poll/TO/Retry', width: 64, mono: true },
        { header: 'Order/Base', width: 54, mono: true },
        { header: 'State', width: 32, align: 'center' },
      ],
      project.devices.map((d) => [
        d.id,
        d.name,
        d.protocol,
        d.transport === 'RTU'
          ? `${d.serialPort ?? 'COM1'} ${d.baudRate ?? 9600},${d.dataBits ?? 8},${d.parity ?? 'NONE'},${d.stopBits ?? 1}`
          : `${d.host ?? '—'}:${d.port ?? 502}`,
        String(d.stationId),
        `${d.pollIntervalMs}/${d.timeoutMs}/${d.retryCount}`,
        `${d.byteOrder}/${d.addressOffset ?? 'BASE_0'}`,
        d.enabled ? 'ON' : 'OFF',
      ])
    );

    if (project.transparentTunnel) {
      const tun = project.transparentTunnel;
      builder.drawSubHeading('Cloud Transparent Tunnel (CBOX)');
      builder.drawTable(
        [
          { header: 'Enabled', width: 55 },
          { header: 'CBOX Serial', width: 115, mono: true },
          { header: 'Target Device', width: 95, mono: true },
          { header: 'A/B Key', width: 55 },
          { header: 'SSL', width: 50 },
          { header: 'Allowed Operations', width: 145 },
        ],
        [[
          tun.enabled ? 'YES' : 'NO',
          tun.cboxSerialNumber,
          tun.targetDeviceId,
          tun.abKeyRequired ? 'Required' : 'No',
          `${tun.sslBits}-bit`,
          tun.allowedOperations.join(', '),
        ]]
      );
    }
  }

  // =========================================================================
  // CHAPTER: HMI INTERFACE DIAGRAMS & WIDGET CROSS-REFERENCE
  // =========================================================================
  if (sectionsIncluded.includes('hmi_screens')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('hmi_screens', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'hmi_screens',
        title: `${chapterNum}. ${label('hmi_screens', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    if (selectedScreens.length === 0) {
      builder.drawMutedNote(label('noneConfigured', language, builder.hasCjkFont));
    } else {
      for (let i = 0; i < selectedScreens.length; i++) {
        if (i > 0) builder.startNewPage();
        builder.drawVectorHmiScreen(selectedScreens[i], includeWidgetTables);
      }
    }

    if (project.faceplates.length > 0) {
      builder.drawSubHeading('Reusable HMI Faceplates');
      builder.drawTable(
        [
          { header: 'Faceplate ID', width: 92, mono: true },
          { header: 'Name', width: 108 },
          { header: 'Size (px)', width: 64, mono: true },
          { header: 'Parameters', width: 182 },
          { header: 'Widgets', width: 68, align: 'center' },
        ],
        project.faceplates.map((fp) => [
          fp.id,
          fp.name,
          `${fp.width}x${fp.height}`,
          fp.tagPlaceholders.join(', ') || '—',
          String(fp.widgets.length),
        ])
      );
    }

    if (project.shapeLibrary.length > 0 || project.fonts.length > 0) {
      builder.drawSubHeading('Embedded Fonts & Custom Shape Library');
      builder.drawTable(
        [
          { header: 'Kind', width: 68 },
          { header: 'ID', width: 100, mono: true },
          { header: 'Name / Family', width: 150 },
          { header: 'Specification', width: 196 },
        ],
        [
          ...project.fonts.map((f) => [
            'FONT',
            f.id,
            f.familyName,
            `${f.defaultSizePt}pt · ${f.weight} · ${f.charset} · Embed=${f.embedInHmiPackage ? 'YES' : 'NO'}`,
          ]),
          ...project.shapeLibrary.map((sh) => [
            'SHAPE',
            sh.id,
            sh.name,
            `${sh.category} · ${sh.format} · ${sh.width}x${sh.height}px · ${sh.stateCount} states`,
          ]),
        ]
      );
    }
  }

  // =========================================================================
  // CHAPTER: COMPLETE VARIABLE & PLC I/O REGISTER BOOK
  // =========================================================================
  if (sectionsIncluded.includes('variables')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('variables', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'variables',
        title: `${chapterNum}. ${label('variables', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    builder.drawMutedNote(
      `Total Variables: ${tagList.length}  |  PLC Mapped: ${tagList.filter((t) => t.scope === 'PLC').length}  |  Internal/System: ${tagList.filter((t) => t.scope !== 'PLC').length}  |  SIL1-3 Interlocked: ${tagList.filter((t) => t.safetyClass !== 'SIL0' || t.requiresInterlock).length}`
    );

    builder.drawTable(
      [
        { header: 'Tag Name', width: 92, mono: true },
        { header: 'Scope/Dev', width: 64, mono: true },
        { header: 'Address', width: 54, mono: true },
        { header: 'Type', width: 44, mono: true },
        { header: 'Acc', width: 24, align: 'center', mono: true },
        { header: 'Unit', width: 32, align: 'center' },
        { header: 'Scaling / Range', width: 78, mono: true },
        { header: 'SIL', width: 30, align: 'center', mono: true },
        { header: 'Val', width: 34, align: 'right', mono: true },
        { header: 'Description', width: 66 },
      ],
      tagList.map((t) => {
        const scaleParts: string[] = [];
        if (t.scaling) {
          scaleParts.push(`${t.scaling.rawMin}..${t.scaling.rawMax}->${t.scaling.engMin}..${t.scaling.engMax}`);
        }
        if (t.safeMin !== undefined || t.safeMax !== undefined) {
          scaleParts.push(`[${t.safeMin ?? '-inf'}..${t.safeMax ?? '+inf'}]`);
        }
        return [
          t.name,
          t.deviceId ? `${t.scope}:${t.deviceId}` : t.scope,
          t.address ?? '—',
          t.wordSpan && t.wordSpan > 1 ? `${t.dataType}(${t.wordSpan}W)` : t.dataType,
          t.access,
          t.unit ?? '—',
          scaleParts.join(' ') || '—',
          t.requiresInterlock ? `${t.safetyClass}*` : t.safetyClass,
          String(t.currentValue),
          t.description ?? '—',
        ];
      }),
      { fontSize: 6.7 }
    );
  }

  // =========================================================================
  // CHAPTER: IEC 61131-3 LOGIC, JS TASKS & EVENT TRIGGERS
  // =========================================================================
  if (sectionsIncluded.includes('logic_and_scripts')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('logic_and_scripts', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'logic_and_scripts',
        title: `${chapterNum}. ${label('logic_and_scripts', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    builder.drawSubHeading(`IEC 61131-3 POUs (${project.pous.length})`);
    if (project.pous.length === 0) {
      builder.drawMutedNote(label('noneConfigured', language, builder.hasCjkFont));
    } else {
      for (const pou of project.pous) {
        const errCount = pou.diagnostics.filter((d) => d.severity === 'ERROR').length;
        const warnCount = pou.diagnostics.filter((d) => d.severity === 'WARNING').length;
        builder.drawCodeBlock(
          `${pou.pouType} ${pou.name} (${pou.language})`,
          pou.source,
          `Tags: ${pou.boundTags.length} · Err:${errCount} Warn:${warnCount}`
        );
      }
    }

    builder.drawSubHeading(`Haiwell JavaScript Tasks (${project.scripts.length})`);
    if (project.scripts.length === 0) {
      builder.drawMutedNote(label('noneConfigured', language, builder.hasCjkFont));
    } else {
      for (const sc of project.scripts) {
        builder.drawCodeBlock(
          `${sc.name} [${sc.trigger}${sc.intervalMs ? ` ${sc.intervalMs}ms` : ''}]`,
          sc.code,
          `${sc.validated ? 'VALIDATED' : 'UNVALIDATED'} · Tags: ${sc.referencedTags.length}`
        );
      }
    }

    builder.drawSubHeading(`Declarative Event Triggers (${project.eventTriggers.length})`);
    builder.drawTable(
      [
        { header: 'ID', width: 72, mono: true },
        { header: 'Name', width: 96 },
        { header: 'Trigger Tag', width: 92, mono: true },
        { header: 'Condition', width: 94, mono: true },
        { header: 'Action Target', width: 120 },
        { header: 'On', width: 38, align: 'center' },
      ],
      project.eventTriggers.map((tr) => [
        tr.id,
        tr.name,
        tr.sourceTag,
        `${tr.condition}${tr.threshold !== undefined ? ` (${tr.threshold})` : ''}`,
        `${tr.actionType}: ${tr.targetId}${tr.actionValue !== undefined ? `=${tr.actionValue}` : ''}`,
        tr.enabled ? 'YES' : 'NO',
      ])
    );
  }

  // =========================================================================
  // CHAPTER: ISA-18.2 ALARMS & AUDIO ROUTING
  // =========================================================================
  if (sectionsIncluded.includes('alarms')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('alarms', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'alarms',
        title: `${chapterNum}. ${label('alarms', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    builder.drawTable(
      [
        { header: 'Alarm ID', width: 64, mono: true },
        { header: 'Name', width: 82 },
        { header: 'Tag', width: 80, mono: true },
        { header: 'Cond / Thresh', width: 68, mono: true },
        { header: 'DB / Delays', width: 62, mono: true },
        { header: 'Pri', width: 24, align: 'center', mono: true },
        { header: 'Channels', width: 70 },
        { header: 'Message', width: 68 },
      ],
      project.alarms.map((a) => [
        a.id,
        a.name,
        a.tagName,
        `${a.condition} ${a.threshold}`,
        `${a.deadband} / ${a.delayOnMs}ms`,
        `P${a.priority}`,
        a.channels.join(', '),
        a.messageTemplate,
      ]),
      { fontSize: 6.9 }
    );

    if (project.audioClips.length > 0) {
      builder.drawSubHeading('Audio / Voice TTS Alert Clips');
      builder.drawTable(
        [
          { header: 'ID', width: 80, mono: true },
          { header: 'Name', width: 100 },
          { header: 'Source Type', width: 80 },
          { header: 'Trigger Tag', width: 92, mono: true },
          { header: 'File / TTS Text', width: 162 },
        ],
        project.audioClips.map((ac) => [
          ac.id,
          ac.name,
          ac.sourceType,
          ac.triggerTag ?? '—',
          ac.filePathOrTtsText,
        ])
      );
    }
  }

  // =========================================================================
  // CHAPTER: IIOT PROTOCOLS, RECIPES, TRENDS & REPORTING
  // =========================================================================
  if (sectionsIncluded.includes('iiot_and_data')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('iiot_and_data', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'iiot_and_data',
        title: `${chapterNum}. ${label('iiot_and_data', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    builder.drawSubHeading(
      `MQTT Broker (${project.mqtt.mode} · ${project.mqtt.brokerUri} · TLS=${project.mqtt.tlsEnabled ? 'ON' : 'OFF'})`
    );
    builder.drawTable(
      [
        { header: 'Binding ID', width: 74, mono: true },
        { header: 'Topic', width: 146, mono: true },
        { header: 'Dir', width: 52, align: 'center' },
        { header: 'QoS', width: 28, align: 'center', mono: true },
        { header: 'Format', width: 64 },
        { header: 'Bound Tags', width: 150, mono: true },
      ],
      project.mqtt.bindings.map((b) => [
        b.id,
        b.topic,
        b.direction,
        String(b.qos),
        b.format,
        b.tags.join(', '),
      ])
    );

    builder.drawSubHeading(
      `OPC UA (${project.opcua.role} · ${project.opcua.endpointUrl} · ${project.opcua.securityPolicy}/${project.opcua.securityMode})`
    );
    builder.drawTable(
      [
        { header: 'Node ID', width: 120, mono: true },
        { header: 'Browse Name', width: 120 },
        { header: 'Tag Name', width: 112, mono: true },
        { header: 'Data Type', width: 82, mono: true },
        { header: 'Access', width: 80 },
      ],
      project.opcua.nodes.map((n) => [n.nodeId, n.browseName, n.tagName, n.dataType, n.accessLevel])
    );

    builder.drawSubHeading(`Recipes (${project.recipes.length}) & Historical Trends (${project.trends.length})`);
    builder.drawTable(
      [
        { header: 'Kind', width: 58 },
        { header: 'ID', width: 86, mono: true },
        { header: 'Name', width: 112 },
        { header: 'Tags / Parameters', width: 258, mono: true },
      ],
      [
        ...project.recipes.map((r) => [
          'RECIPE',
          r.id,
          r.name,
          `${r.records.length} records · Tags: ${r.tagNames.join(', ')}`,
        ]),
        ...project.trends.map((tr) => [
          'TREND',
          tr.id,
          tr.name,
          `${tr.sampleIntervalMs}ms · ${tr.retentionDays}d · ${tr.tagNames.join(', ')}`,
        ]),
      ]
    );

    builder.drawSubHeading(
      `Data Groups (${project.dataGroups.length}), Data-Links (${project.dataLinks.length}), Reporting (${project.dataReportingServers.length}) & Schedules (${project.schedules.length})`
    );
    builder.drawTable(
      [
        { header: 'Module', width: 78 },
        { header: 'ID / Name', width: 128 },
        { header: 'Configuration Summary', width: 308 },
      ],
      [
        ...project.dataGroups.map((dg) => [
          'DATA_GROUP',
          `${dg.id} (${dg.name})`,
          `${dg.collectMode} ${dg.intervalMs}ms · ${dg.tagNames.length} tags · Enabled=${dg.enabled ? 'YES' : 'NO'}`,
        ]),
        ...project.dataLinks.map((dl) => [
          'DATA_LINK',
          `${dl.id} (${dl.name})`,
          `${dl.engine} ${dl.host}:${dl.port}/${dl.database}.${dl.tableName} (${dl.syncMode} ${dl.intervalMs}ms · ${dl.columnMappings.length} cols)`,
        ]),
        ...project.dataReportingServers.map((rs) => [
          'REPORT_SRV',
          `${rs.id} (${rs.name})`,
          `${rs.protocol} ${rs.endpointUrl} · ${rs.reportMode} · TLS=${rs.tlsRequired ? 'ON' : 'OFF'}`,
        ]),
        ...project.schedules.map((sc) => [
          'SCHEDULE',
          `${sc.id} (${sc.name})`,
          `CRON "${sc.cron}" -> ${sc.actionType}:${sc.targetId}`,
        ]),
        ...project.reports.map((rp) => [
          'REPORT',
          `${rp.id} (${rp.name})`,
          `Format=${rp.format} · Schedule=${rp.schedule} · ${rp.columns.length} cols`,
        ]),
      ]
    );
  }

  // =========================================================================
  // CHAPTER: SAFETY AUDIT CERTIFICATE, SECURITY POLICY & REVISION TRAIL
  // =========================================================================
  if (sectionsIncluded.includes('security_and_audit')) {
    chapterNum++;
    if (hasCover || chapterNum > 1) {
      builder.drawChapterHeader('security_and_audit', chapterNum);
    } else {
      builder.chapterPages.push({
        section: 'security_and_audit',
        title: `${chapterNum}. ${label('security_and_audit', language, builder.hasCjkFont)}`,
        pageNumber: builder.currentPageNumber(),
      });
    }

    if (includeAuditSummary) {
      const auditScore = Math.max(
        0,
        100 -
          auditSummary.counts.critical * 25 -
          auditSummary.counts.high * 15 -
          auditSummary.counts.medium * 5 -
          auditSummary.counts.low * 2
      );
      builder.drawSubHeading(
        `Pre-Deploy Safety Audit Certificate — Score ${auditScore}/100 (${auditSummary.deploymentReady ? 'DEPLOYMENT READY' : 'BLOCKED'})`
      );
      builder.drawTable(
        [
          { header: 'Severity', width: 56, align: 'center', mono: true },
          { header: 'Domain', width: 64, mono: true },
          { header: 'Code', width: 108, mono: true },
          { header: 'Finding & Remediation', width: 286 },
        ],
        auditSummary.findings.map((f) => [
          f.severity,
          f.domain,
          f.code,
          `${f.message}${f.remediation ? `  [Fix: ${f.remediation}]` : ''}`,
        ]),
        { fontSize: 6.9, emptyText: 'All pre-deployment safety checks passed with zero findings.' }
      );
    }

    builder.drawSubHeading(
      `Security Policy (SSL ${project.security.sslBits}-bit · A/B Key=${project.security.abKeyEnabled ? 'ON' : 'OFF'} · Output Interlock=${project.security.requireInterlockForOutputs ? 'ON' : 'OFF'})`
    );
    builder.drawTable(
      [
        { header: 'User Group', width: 112 },
        { header: 'Privilege', width: 58, align: 'center', mono: true },
        { header: 'Write Tags', width: 66, align: 'center' },
        { header: 'Ack Alarms', width: 66, align: 'center' },
        { header: 'Recipes', width: 66, align: 'center' },
        { header: 'Remote Tunnel', width: 86, align: 'center' },
      ],
      project.security.userGroups.map((g) => [
        g.groupName,
        String(g.privilegeLevel),
        g.canWriteTags ? 'YES' : 'NO',
        g.canAckAlarms ? 'YES' : 'NO',
        g.canTransferRecipes ? 'YES' : 'NO',
        g.canRemoteTunnel ? 'YES' : 'NO',
      ])
    );

    if (project.rfid.enabled || project.rfid.cards.length > 0) {
      builder.drawSubHeading(`RFID Access Control (${project.rfid.transport} @ ${project.rfid.portOrHost})`);
      builder.drawTable(
        [
          { header: 'Card UID', width: 120, mono: true },
          { header: 'Operator Name', width: 140 },
          { header: 'User Group', width: 140 },
          { header: 'Enabled', width: 114, align: 'center' },
        ],
        project.rfid.cards.map((c) => [c.cardUid, c.userName, c.userGroup, c.enabled ? 'YES' : 'NO'])
      );
    }

    builder.drawSubHeading(
      project.auditLog.length > 40
        ? `Recent Engineering Audit Trail (latest 40 of ${project.auditLog.length} entries)`
        : `Recent Engineering Audit Trail (${project.auditLog.length} entries)`
    );
    builder.drawTable(
      [
        { header: 'Timestamp', width: 102, mono: true },
        { header: 'Actor', width: 72, mono: true },
        { header: 'Action', width: 96, mono: true },
        { header: 'Outcome', width: 54, align: 'center' },
        { header: 'Detail', width: 190 },
      ],
      project.auditLog.slice(-40).reverse().map((e) => [
        e.timestamp.slice(0, 19).replace('T', ' '),
        e.actor,
        e.action,
        e.outcome,
        e.detail,
      ]),
      { fontSize: 6.7, emptyText: 'No audit log entries recorded yet.' }
    );
  }

  // Compute stable fingerprint prefix for cover/footer chrome before finalizing
  const fingerprintSeed = `${project.id}:${project.revision}:${tagList.length}:${selectedScreens.length}:${sectionsIncluded.join(',')}`;
  const docFingerprintPrefix = crypto.createHash('sha256').update(fingerprintSeed).digest('hex').slice(0, 10);

  builder.stampCoverAndChrome(hasCover, auditSummary, docFingerprintPrefix);
  const pageCount = builder.currentPageNumber();
  builder.doc.end();

  const buffer = await donePromise;
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const fileName = sanitizePdfDownloadFileName(`${project.id}-dossier-rev${project.revision}.pdf`);

  return {
    buffer,
    sha256,
    bytes: buffer.length,
    pageCount,
    fileName,
    language,
    cjkFontEmbedded: builder.hasCjkFont,
    sectionsIncluded,
    screensRendered: selectedScreens.length,
    tagsDocumented: tagList.length,
    devicesDocumented: project.devices.length,
    alarmsDocumented: project.alarms.length,
    pousDocumented: project.pous.length,
    scriptsDocumented: project.scripts.length,
    deploymentReady: auditSummary.deploymentReady,
  };
}

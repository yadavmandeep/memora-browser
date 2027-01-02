/**
 * Universal Document Extractor — zero dependencies (node:zlib + Buffer only).
 *
 * Turns a non-HTML response (PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML/RSS, Markdown, plain
 * text, ZIP, images, other binaries) into structured blocks, rendered both as Markdown (what
 * agents read) and as a small HTML document (what the DOM, semantic snapshot and selectors use).
 *
 * Type detection: magic bytes first, then Content-Type, then the URL / file extension.
 * `detectDocumentKind()` returns null for HTML, which stays on the normal browser path.
 */

import { inflateSync, inflateRawSync, constants as zc } from 'node:zlib';
import { constants as bufferConstants } from 'node:buffer';
import { decodeAs } from '../network/charset.js';

export type DocumentKind =
  | 'pdf' | 'docx' | 'pptx' | 'xlsx'
  | 'csv' | 'tsv' | 'json' | 'xml' | 'markdown' | 'text'
  | 'zip' | 'image' | 'binary';

export type DocBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'table'; rows: string[][] }
  | { type: 'code'; text: string; lang?: string }
  | { type: 'notice'; text: string };

export interface DocumentSource {
  bytes: Uint8Array;
  contentType?: string;
  url?: string;
  fileName?: string;
}

export interface DocumentExtractOptions {
  // Optional cap on extracted text (characters). Default: no cap, the whole document is extracted.
  maxChars?: number;
  // Optional cap on table rows per CSV/TSV/sheet/JSON table. Default: no cap.
  maxRows?: number;
}

export interface DocumentExtraction {
  kind: DocumentKind;
  mimeType: string;
  title: string;
  byteLength: number;
  blocks: DocBlock[];
  markdown: string;
  html: string;
  meta: Record<string, string | number | boolean>;
  warnings: string[];
  truncated: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Detection
// ─────────────────────────────────────────────────────────────────────────────

const OFFICE_MIME: Record<string, DocumentKind> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

const EXT_KIND: Record<string, DocumentKind> = {
  pdf: 'pdf', docx: 'docx', pptx: 'pptx', xlsx: 'xlsx',
  csv: 'csv', tsv: 'tsv', tab: 'tsv', json: 'json', geojson: 'json', jsonl: 'text', ndjson: 'text',
  xml: 'xml', rss: 'xml', atom: 'xml', svg: 'xml',
  md: 'markdown', markdown: 'markdown', txt: 'text', text: 'text', log: 'text',
  zip: 'zip',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', ico: 'image', avif: 'image', tif: 'image', tiff: 'image',
};

function mimeOf(contentType?: string): string {
  return (contentType || '').split(';')[0].trim().toLowerCase();
}

function charsetOf(contentType?: string): string | undefined {
  const m = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType || '');
  return m ? m[1].toLowerCase() : undefined;
}

function extensionOf(src: DocumentSource): string {
  const name = src.fileName || (() => {
    try {
      return new URL(src.url || '').pathname;
    } catch {
      return src.url || '';
    }
  })();
  const m = /\.([a-z0-9]{1,10})$/i.exec(name.split(/[?#]/)[0]);
  return m ? m[1].toLowerCase() : '';
}

function startsWith(bytes: Uint8Array, sig: number[], at = 0): boolean {
  if (bytes.length < at + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (bytes[at + i] !== sig[i]) return false;
  return true;
}

function isPdf(bytes: Uint8Array): boolean {
  // %PDF- may follow a few junk bytes
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

function imageType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  return null;
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 512)).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function looksLikeText(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 4096);
  if (sample.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
  } catch {
    return false;
  }
  let control = 0;
  for (const b of sample) if (b < 9 || (b > 13 && b < 32)) control++;
  return control <= sample.length * 0.01;
}

function officeKindOfZip(bytes: Uint8Array): DocumentKind {
  try {
    const names = new Set(readZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).map(e => e.name));
    if (names.has('word/document.xml')) return 'docx';
    if (names.has('ppt/presentation.xml')) return 'pptx';
    if (names.has('xl/workbook.xml')) return 'xlsx';
  } catch {}
  return 'zip';
}

/** Kind of document the bytes hold, or null when it is HTML (left to the HTML pipeline). */
export function detectDocumentKind(src: DocumentSource): DocumentKind | null {
  const { bytes } = src;
  const mime = mimeOf(src.contentType);
  const ext = extensionOf(src);

  // 1. Magic bytes win over a wrong Content-Type
  if (isPdf(bytes)) return 'pdf';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) return officeKindOfZip(bytes);
  if (imageType(bytes)) return 'image';

  // 2. Content-Type
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return null;
  if (mime === 'application/pdf' || OFFICE_MIME[mime] || mime === 'application/zip' || mime === 'application/octet-stream' || mime === '') {
    // Error pages served under a document type are still HTML
    if (looksLikeHtml(bytes)) return null;
  }
  if (mime === 'application/pdf') return 'pdf';
  if (OFFICE_MIME[mime]) return 'binary'; // claimed Office but no ZIP signature
  if (mime === 'text/csv' || mime === 'application/csv') return 'csv';
  if (mime === 'text/tab-separated-values') return 'tsv';
  if (mime === 'application/json' || mime === 'text/json' || mime.endsWith('+json')) return 'json';
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'markdown';
  if (mime === 'application/xml' || mime === 'text/xml' || mime.endsWith('+xml')) return 'xml';
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/zip' || mime === 'application/x-zip-compressed') return 'zip';
  if (mime === 'text/plain') {
    const byExt = EXT_KIND[ext];
    return byExt && ['csv', 'tsv', 'json', 'xml', 'markdown'].includes(byExt) ? byExt : 'text';
  }
  if (mime.startsWith('text/') || mime === 'application/javascript' || mime === 'application/x-javascript') return 'text';

  // 3. Unknown / octet-stream: extension, then sniff
  if (mime === '' && looksLikeHtml(bytes)) return null;
  const byExt = EXT_KIND[ext];
  if (byExt && byExt !== 'pdf' && byExt !== 'docx' && byExt !== 'pptx' && byExt !== 'xlsx' && byExt !== 'zip' && byExt !== 'image') {
    return looksLikeText(bytes) ? byExt : 'binary';
  }
  if (mime === '') return looksLikeText(bytes) ? 'text' : 'binary';
  return looksLikeText(bytes) ? 'text' : 'binary';
}

// ─────────────────────────────────────────────────────────────────────────────
// Block builder + rendering
// ─────────────────────────────────────────────────────────────────────────────

class Builder {
  blocks: DocBlock[] = [];
  chars = 0;
  truncated = false;
  constructor(private maxChars: number) {}

  private room(n: number): boolean {
    if (this.truncated) return false;
    if (this.chars + n > this.maxChars) {
      this.truncated = true;
      return false;
    }
    this.chars += n;
    return true;
  }
  get full(): boolean {
    return this.truncated;
  }
  heading(text: string, level = 2): void {
    const t = clean(text);
    if (t && this.room(t.length)) this.blocks.push({ type: 'heading', level, text: t });
  }
  paragraph(text: string): void {
    const t = text.replace(/[ \t]+\n/g, '\n').trim();
    if (!t) return;
    if (!this.room(t.length)) {
      const left = this.maxChars - this.chars;
      if (left > 200) {
        this.blocks.push({ type: 'paragraph', text: t.slice(0, left) });
        this.chars = this.maxChars;
      }
      return;
    }
    this.blocks.push({ type: 'paragraph', text: t });
  }
  list(items: string[]): void {
    const its = items.map(clean).filter(Boolean);
    if (its.length && this.room(its.join('').length)) this.blocks.push({ type: 'list', items: its });
  }
  table(rows: string[][]): void {
    const width = Math.max(0, ...rows.map(r => r.length));
    if (!width || !rows.length) return;
    const norm = rows.map(r => {
      const out = r.map(c => clean(c));
      while (out.length < width) out.push('');
      return out;
    });
    if (this.room(norm.reduce((n, r) => n + r.join('').length + r.length, 0))) this.blocks.push({ type: 'table', rows: norm });
  }
  code(text: string, lang?: string): void {
    let t = text.replace(/\s+$/, '');
    if (!t) return;
    if (!this.room(t.length)) {
      const left = this.maxChars - this.chars;
      if (left <= 200) return;
      t = t.slice(0, left);
      this.chars = this.maxChars;
    }
    this.blocks.push({ type: 'code', text: t, lang });
  }
  notice(text: string): void {
    this.blocks.push({ type: 'notice', text });
  }
}

function clean(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim();
}

function mdCell(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

export function renderMarkdown(blocks: DocBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'heading':
        out.push(`${'#'.repeat(Math.min(6, Math.max(1, b.level)))} ${b.text}`);
        break;
      case 'paragraph':
        out.push(b.text);
        break;
      case 'list':
        out.push(b.items.map(i => `- ${i}`).join('\n'));
        break;
      case 'table': {
        const [head, ...rest] = b.rows;
        const lines = [
          `| ${head.map(mdCell).join(' | ')} |`,
          `| ${head.map(() => '---').join(' | ')} |`,
          ...rest.map(r => `| ${r.map(mdCell).join(' | ')} |`),
        ];
        out.push(lines.join('\n'));
        break;
      }
      case 'code': {
        const fence = b.text.includes('```') ? '~~~~' : '```';
        out.push(`${fence}${b.lang || ''}\n${b.text}\n${fence}`);
        break;
      }
      case 'notice':
        out.push(b.text.split('\n').map(l => `> ${l}`).join('\n'));
        break;
    }
  }
  return out.join('\n\n') + '\n';
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderHtml(title: string, kind: DocumentKind, blocks: DocBlock[]): string {
  const body: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'heading': {
        const l = Math.min(6, Math.max(1, b.level));
        body.push(`<h${l}>${esc(b.text)}</h${l}>`);
        break;
      }
      case 'paragraph':
        body.push(`<p>${esc(b.text).replace(/\n/g, '<br>')}</p>`);
        break;
      case 'list':
        body.push(`<ul>${b.items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`);
        break;
      case 'table': {
        const [head, ...rest] = b.rows;
        body.push(`<table><thead><tr>${head.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rest
          .map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`);
        break;
      }
      case 'code':
        body.push(`<pre><code${b.lang ? ` class="language-${esc(b.lang)}"` : ''}>${esc(b.text)}</code></pre>`);
        break;
      case 'notice':
        body.push(`<blockquote>${esc(b.text).replace(/\n/g, '<br>')}</blockquote>`);
        break;
    }
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="orbis-document" content="${kind}"><title>${esc(title)}</title></head><body><main>${body.join('\n')}</main></body></html>`;
}

function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const KIND_LABEL: Record<DocumentKind, string> = {
  pdf: 'PDF document', docx: 'Word document (DOCX)', pptx: 'PowerPoint presentation (PPTX)', xlsx: 'Excel workbook (XLSX)',
  csv: 'CSV file', tsv: 'TSV file', json: 'JSON document', xml: 'XML document', markdown: 'Markdown document', text: 'Text file',
  zip: 'ZIP archive', image: 'Image', binary: 'Binary file',
};

const DEFAULT_MIME: Record<DocumentKind, string> = {
  pdf: 'application/pdf', docx: Object.keys(OFFICE_MIME)[0], pptx: Object.keys(OFFICE_MIME)[1], xlsx: Object.keys(OFFICE_MIME)[2],
  csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', xml: 'application/xml', markdown: 'text/markdown',
  text: 'text/plain', zip: 'application/zip', image: 'image/*', binary: 'application/octet-stream',
};

function fileNameOf(src: DocumentSource): string {
  if (src.fileName) return src.fileName;
  try {
    const last = new URL(src.url || '').pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : '';
  } catch {
    return '';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

interface Extracted {
  title?: string;
  meta: Record<string, string | number | boolean>;
  warnings: string[];
  markdownOverride?: string;
}

/** Extract a document. `kind` defaults to detectDocumentKind(); HTML input is treated as text. */
export function extractDocument(src: DocumentSource, options: DocumentExtractOptions = {}, kind?: DocumentKind): DocumentExtraction {
  const k: DocumentKind = kind || detectDocumentKind(src) || 'text';
  const bytes = Buffer.from(src.bytes.buffer, src.bytes.byteOffset, src.bytes.byteLength);
  const b = new Builder(options.maxChars ?? Infinity);
  const maxRows = options.maxRows ?? Infinity;
  const fileName = fileNameOf(src);
  let res: Extracted = { meta: {}, warnings: [] };

  // Content blocks go after the title + summary line, which are added once the title is known
  try {
    switch (k) {
      case 'pdf': res = extractPdf(bytes, b); break;
      case 'docx': res = extractDocx(bytes, b); break;
      case 'pptx': res = extractPptx(bytes, b); break;
      case 'xlsx': res = extractXlsx(bytes, b, maxRows); break;
      case 'csv': case 'tsv': res = extractDelimited(decodeText(bytes, src.contentType), k === 'tsv' ? '\t' : null, b, maxRows); break;
      case 'json': res = extractJson(decodeText(bytes, src.contentType), b, maxRows); break;
      case 'xml': res = extractXml(decodeText(bytes, src.contentType), b); break;
      case 'markdown': res = extractMarkdown(decodeText(bytes, src.contentType), b); break;
      case 'text': res = extractText(decodeText(bytes, src.contentType), b); break;
      case 'zip': res = extractZipListing(bytes, b); break;
      case 'image': res = extractImageMeta(bytes); break;
      case 'binary': res = { meta: {}, warnings: [] }; break;
    }
  } catch (e: any) {
    res.warnings.push(`Could not fully parse this ${KIND_LABEL[k]}: ${e?.message || e}`);
  }

  const mimeType = mimeOf(src.contentType) || (k === 'image' ? imageType(bytes) || DEFAULT_MIME[k] : DEFAULT_MIME[k]);
  const title = clean(res.title || '') || fileName || KIND_LABEL[k];
  const summary = [KIND_LABEL[k], ...summaryParts(res.meta), humanSize(bytes.length)].join(' · ');

  const head: DocBlock[] = [{ type: 'heading', level: 1, text: title }, { type: 'paragraph', text: summary }];
  if (k === 'binary' || k === 'image') {
    const rows: string[][] = [['Property', 'Value'], ['Type', mimeType], ['Size', `${humanSize(bytes.length)} (${bytes.length} bytes)`]];
    if (fileName) rows.push(['File name', fileName]);
    for (const [key, v] of Object.entries(res.meta)) rows.push([key, String(v)]);
    head.push({ type: 'table', rows });
    if (k === 'binary') head.push({ type: 'notice', text: 'Binary file: no readable text content. Only metadata is shown.' });
  }
  for (const w of res.warnings) b.notice(w);
  if (b.truncated) b.notice(`Content truncated at ${(options.maxChars ?? Infinity).toLocaleString('en-US')} characters.`);

  const blocks = [...head, ...b.blocks];
  const markdown = res.markdownOverride !== undefined
    ? renderMarkdown(head) + '\n' + res.markdownOverride.trim() + '\n' + (res.warnings.length ? '\n' + renderMarkdown(b.blocks.filter(x => x.type === 'notice')) : '')
    : renderMarkdown(blocks);
  return {
    kind: k,
    mimeType,
    title,
    byteLength: bytes.length,
    blocks,
    markdown,
    html: renderHtml(title, k, blocks),
    meta: res.meta,
    warnings: res.warnings,
    truncated: b.truncated,
  };
}

function summaryParts(meta: Record<string, string | number | boolean>): string[] {
  const parts: string[] = [];
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (typeof meta.pages === 'number') parts.push(plural(meta.pages, 'page'));
  if (typeof meta.slides === 'number') parts.push(plural(meta.slides, 'slide'));
  if (typeof meta.sheets === 'number') parts.push(plural(meta.sheets, 'sheet'));
  if (typeof meta.rows === 'number') parts.push(plural(meta.rows, 'row'));
  if (typeof meta.entries === 'number') parts.push(plural(meta.entries, 'entry').replace('entrys', 'entries'));
  if (typeof meta.width === 'number' && typeof meta.height === 'number') parts.push(`${meta.width}×${meta.height}`);
  return parts;
}

function decodeText(bytes: Buffer, contentType?: string): string {
  let cs = charsetOf(contentType);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) cs = 'utf-16be';
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) cs = 'utf-16le';
  try {
    return decodeAs(cs || 'utf-8', bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Plain text, Markdown, CSV/TSV, JSON, XML
// ─────────────────────────────────────────────────────────────────────────────

function extractText(text: string, b: Builder): Extracted {
  const norm = text.replace(/\r\n?/g, '\n');
  for (const para of norm.split(/\n\s*\n/)) {
    if (b.full) break;
    b.paragraph(para);
  }
  const lines = norm.split('\n').length;
  return { meta: { lines }, warnings: [] };
}

function extractMarkdown(text: string, b: Builder): Extracted {
  const norm = text.replace(/\r\n?/g, '\n');
  let title: string | undefined;
  let inFence = false;
  let para: string[] = [];
  const flush = () => {
    if (para.length) b.paragraph(para.join('\n'));
    para = [];
  };
  for (const line of norm.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = !inFence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      if (!title && h[1].length === 1) title = h[2];
      b.heading(h[2], h[1].length);
    } else if (!inFence && !line.trim()) flush();
    else para.push(line);
  }
  flush();
  return { title, meta: {}, warnings: [], markdownOverride: norm };
}

function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQ = false;
  let quotedField = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQ = false;
      } else field += c;
    } else if (c === '"' && field === '' && !quotedField) {
      inQ = true;
      quotedField = true;
    } else if (c === delim) {
      row.push(field);
      field = '';
      quotedField = false;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      quotedField = false;
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

function extractDelimited(text: string, delim: string | null, b: Builder, maxRows: number): Extracted {
  const t = text.replace(/^\uFEFF/, '');
  let d = delim;
  if (!d) {
    const first = t.split(/\r?\n/, 1)[0] || '';
    const count = (ch: string) => first.split(ch).length - 1;
    d = [',', ';', '\t', '|'].sort((x, y) => count(y) - count(x))[0];
    if (count(d) === 0) d = ',';
  }
  const rows = parseDelimited(t, d);
  const warnings: string[] = [];
  if (rows.length > maxRows + 1) warnings.push(`Showing the first ${maxRows} of ${rows.length - 1} data rows.`);
  b.table(rows.slice(0, maxRows + 1));
  return { meta: { rows: Math.max(0, rows.length - 1), columns: rows[0]?.length || 0 }, warnings };
}

function isPrimitive(v: unknown): boolean {
  return v === null || ['string', 'number', 'boolean'].includes(typeof v);
}

function extractJson(text: string, b: Builder, maxRows: number): Extracted {
  let data: any;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e: any) {
    b.code(text, 'json');
    return { meta: {}, warnings: [`Invalid JSON (${e?.message || e}); shown as raw text.`] };
  }
  const meta: Record<string, string | number | boolean> = { type: Array.isArray(data) ? 'array' : typeof data };
  if (Array.isArray(data)) meta.items = data.length;
  const warnings: string[] = [];
  // Array of flat records → table
  if (Array.isArray(data) && data.length && data.every(r => r && typeof r === 'object' && !Array.isArray(r) && Object.values(r).every(isPrimitive))) {
    const cols: string[] = [];
    for (const r of data.slice(0, maxRows)) for (const key of Object.keys(r)) if (!cols.includes(key)) cols.push(key);
    const rows = [cols, ...data.slice(0, maxRows).map((r: any) => cols.map(c => (r[c] === undefined || r[c] === null ? '' : String(r[c]))))];
    if (data.length > maxRows) warnings.push(`Showing the first ${maxRows} of ${data.length} records.`);
    b.table(rows);
  } else {
    b.code(JSON.stringify(data, null, 2), 'json');
  }
  return { meta, warnings };
}

export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e: string) => {
    const l = e.toLowerCase();
    if (l === 'lt') return '<';
    if (l === 'gt') return '>';
    if (l === 'amp') return '&';
    if (l === 'quot') return '"';
    if (l === 'apos') return "'";
    const cp = l.startsWith('#x') ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
    try {
      return String.fromCodePoint(cp);
    } catch {
      return m;
    }
  });
}

// Text content of an XML/HTML fragment (CDATA kept verbatim, tags dropped)
function xmlText(s: string): string {
  const parts: string[] = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    parts.push(decodeXmlEntities(s.slice(last, m.index).replace(/<[^>]*>/g, ' ')));
    parts.push(m[1]);
    last = re.lastIndex;
  }
  parts.push(decodeXmlEntities(s.slice(last).replace(/<[^>]*>/g, ' ')));
  // RSS descriptions often carry escaped HTML: drop the tags it decodes to
  return parts.join('').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function firstTag(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? xmlText(m[1]) : undefined;
}

function extractXml(text: string, b: Builder): Extracted {
  const x = text.replace(/^\uFEFF/, '');
  const isRss = /<rss[\s>]|<rdf:RDF[\s>]/.test(x);
  const isAtom = /<feed[\s>]/.test(x) && /<entry[\s>]/.test(x);
  if (isRss || isAtom) {
    const items = topLevel(x, [isRss ? 'item' : 'entry']);
    const head = x.slice(0, x.search(isRss ? /<item[\s>]/ : /<entry[\s>]/) >>> 0 || undefined);
    const title = firstTag(head, 'title');
    const desc = firstTag(head, isRss ? 'description' : 'subtitle');
    if (desc) b.paragraph(desc);
    for (const it of items) {
      if (b.full) break;
      const t = firstTag(it.inner, 'title') || '(untitled)';
      let link = firstTag(it.inner, 'link');
      if (!link) link = /<link\b[^>]*href="([^"]+)"/.exec(it.inner)?.[1];
      const date = firstTag(it.inner, 'pubDate') || firstTag(it.inner, 'updated') || firstTag(it.inner, 'published') || firstTag(it.inner, 'dc:date');
      const summary = firstTag(it.inner, 'description') || firstTag(it.inner, 'summary') || firstTag(it.inner, 'content');
      b.heading(link ? `${t} — ${link}` : t, 3);
      const lines = [date ? `Date: ${date}` : '', summary || ''].filter(Boolean);
      if (lines.length) b.paragraph(lines.join('\n'));
    }
    return { title, meta: { feed: isRss ? 'rss' : 'atom', entries: items.length }, warnings: [] };
  }
  const root = /<([A-Za-z_][\w:.-]*)[\s>/]/.exec(x.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, ''))?.[1];
  b.code(x.trim(), 'xml');
  return { title: firstTag(x, 'title'), meta: root ? { root } : {}, warnings: [] };
}

// ─────────────────────────────────────────────────────────────────────────────
// XML helpers for OOXML
// ─────────────────────────────────────────────────────────────────────────────

function escRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Top-level elements with one of `tags`, in document order (nesting of the same tags is respected). */
export function topLevel(xml: string, tags: string[]): Array<{ tag: string; open: string; inner: string }> {
  const re = new RegExp(`<(/?)(${tags.map(escRe).join('|')})(?=[\\s/>])([^>]*)>`, 'g');
  const out: Array<{ tag: string; open: string; inner: string }> = [];
  let depth = 0;
  let cur = '';
  let open = '';
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const closing = m[1] === '/';
    const tag = m[2];
    const self = !closing && m[3].endsWith('/');
    if (depth === 0) {
      if (closing) continue;
      if (self) {
        out.push({ tag, open: m[0], inner: '' });
        continue;
      }
      cur = tag;
      open = m[0];
      start = re.lastIndex;
      depth = 1;
      continue;
    }
    if (tag !== cur) continue;
    if (closing) {
      depth--;
      if (depth === 0) out.push({ tag: cur, open, inner: xml.slice(start, m.index) });
    } else if (!self) depth++;
  }
  return out;
}

function attr(tagText: string, name: string): string | undefined {
  const m = new RegExp(`\\s${escRe(name)}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tagText);
  return m ? decodeXmlEntities(m[2] ?? m[3]) : undefined;
}

// Text of OOXML runs: <x:t> text, tabs and breaks in order
function runsText(xml: string, ns: string): string {
  const re = new RegExp(`<${ns}:t(?:\\s[^>]*)?>([^<]*)</${ns}:t>|<${ns}:t\\s*/>|<${ns}:tab\\b[^>]*/>|<${ns}:(?:br|cr)\\b[^>]*/>`, 'g');
  let s = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) s += decodeXmlEntities(m[1]);
    else if (/:tab\b/.test(m[0])) s += '\t';
    else if (/:(br|cr)\b/.test(m[0])) s += '\n';
  }
  return s;
}

function readRels(zip: ZipFile, relsPath: string): Map<string, string> {
  const map = new Map<string, string>();
  const xml = zip.text(relsPath);
  if (!xml) return map;
  const baseDir = relsPath.replace(/_rels\/[^/]+\.rels$/, '');
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (!id || !target || attr(m[0], 'TargetMode') === 'External') continue;
    map.set(id, resolveZipPath(baseDir, target));
  }
  return map;
}

function resolveZipPath(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = (baseDir + target).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

function coreTitle(zip: ZipFile): string | undefined {
  const core = zip.text('docProps/core.xml');
  const t = core && /<dc:title>([\s\S]*?)<\/dc:title>/.exec(core);
  return t ? clean(decodeXmlEntities(t[1])) || undefined : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// ZIP reader (stored + deflate, central directory)
// ─────────────────────────────────────────────────────────────────────────────

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

// Node's own Buffer ceiling: no extra limit beyond what the runtime can hold
const MAX_ENTRY_BYTES = bufferConstants.MAX_LENGTH;

export function readZip(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP end-of-central-directory record not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let k = 0; k < count && p + 46 <= buf.length; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    entries.push({
      name: buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen),
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function readZipEntry(buf: Buffer, e: ZipEntry): Buffer {
  if (e.compressedSize === 0xffffffff || e.offset === 0xffffffff) throw new Error(`ZIP64 entry not supported: ${e.name}`);
  if (buf.readUInt32LE(e.offset) !== 0x04034b50) throw new Error(`Bad local header for ${e.name}`);
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return data;
  if (e.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
  throw new Error(`Unsupported ZIP compression method ${e.method} for ${e.name}`);
}

class ZipFile {
  readonly entries: ZipEntry[];
  private byName = new Map<string, ZipEntry>();
  constructor(private buf: Buffer) {
    this.entries = readZip(buf);
    for (const e of this.entries) this.byName.set(e.name, e);
  }
  has(name: string): boolean {
    return this.byName.has(name);
  }
  text(name: string): string | undefined {
    const e = this.byName.get(name);
    if (!e) return undefined;
    try {
      return readZipEntry(this.buf, e).toString('utf8').replace(/^\uFEFF/, '');
    } catch {
      return undefined;
    }
  }
}

function extractZipListing(bytes: Buffer, b: Builder): Extracted {
  const entries = readZip(bytes);
  const files = entries.filter(e => !e.name.endsWith('/'));
  const rows = [['File', 'Size', 'Compressed'], ...files.map(e => [e.name, humanSize(e.size), humanSize(e.compressedSize)])];
  b.table(rows);
  const warnings: string[] = [];
  const total = files.reduce((n, e) => n + e.size, 0);
  return { meta: { entries: files.length, uncompressedBytes: total }, warnings };
}

// ─────────────────────────────────────────────────────────────────────────────
// DOCX
// ─────────────────────────────────────────────────────────────────────────────

function docxParagraph(p: { open: string; inner: string }): { text: string; level: number; list: boolean } {
  const pPr = /<w:pPr\b[\s\S]*?<\/w:pPr>/.exec(p.inner)?.[0] || '';
  const text = runsText(p.inner.replace(/<w:pPr\b[\s\S]*?<\/w:pPr>/, ''), 'w');
  let level = 0;
  const outline = /<w:outlineLvl\s+w:val="(\d)"/.exec(pPr);
  const style = /<w:pStyle\s+w:val="([^"]+)"/.exec(pPr)?.[1] || '';
  if (outline) level = Math.min(6, Number(outline[1]) + 1);
  else if (/^Title$/i.test(style)) level = 1;
  else {
    const h = /^heading\s*(\d)$/i.exec(style);
    if (h) level = Math.min(6, Number(h[1]) + 1);
  }
  return { text, level, list: /<w:numPr\b/.test(pPr) };
}

function extractDocx(bytes: Buffer, b: Builder): Extracted {
  const zip = new ZipFile(bytes);
  const doc = zip.text('word/document.xml');
  if (!doc) throw new Error('word/document.xml missing');
  const body = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(doc)?.[1] || doc;
  let list: string[] = [];
  let paragraphs = 0;
  let tables = 0;
  const flushList = () => {
    if (list.length) b.list(list);
    list = [];
  };
  for (const el of topLevel(body, ['w:p', 'w:tbl', 'w:sdt'])) {
    if (b.full) break;
    // Content controls (w:sdt) wrap ordinary paragraphs/tables
    const items = el.tag === 'w:sdt' ? topLevel(el.inner, ['w:p', 'w:tbl']) : [el];
    for (const it of items) {
      if (it.tag === 'w:tbl') {
        flushList();
        tables++;
        const rows = topLevel(it.inner, ['w:tr']).map(tr =>
          topLevel(tr.inner, ['w:tc']).map(tc => topLevel(tc.inner, ['w:p']).map(p => runsText(p.inner, 'w')).join(' ')),
        );
        b.table(rows);
        continue;
      }
      const para = docxParagraph(it);
      if (!para.text.trim()) continue;
      paragraphs++;
      if (para.list) {
        list.push(para.text);
        continue;
      }
      flushList();
      if (para.level) b.heading(para.text, Math.min(6, para.level + 1));
      else b.paragraph(para.text);
    }
  }
  flushList();
  return { title: coreTitle(zip), meta: { paragraphs, tables }, warnings: [] };
}

// ─────────────────────────────────────────────────────────────────────────────
// PPTX
// ─────────────────────────────────────────────────────────────────────────────

function extractPptx(bytes: Buffer, b: Builder): Extracted {
  const zip = new ZipFile(bytes);
  const pres = zip.text('ppt/presentation.xml') || '';
  const rels = readRels(zip, 'ppt/_rels/presentation.xml.rels');
  let slides: string[] = [];
  for (const m of pres.matchAll(/<p:sldId\b[^>]*>/g)) {
    const target = rels.get(attr(m[0], 'r:id') || '');
    if (target && zip.has(target)) slides.push(target);
  }
  if (!slides.length) {
    slides = zip.entries
      .map(e => e.name)
      .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, c) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(c)![1]));
  }
  let firstTitle: string | undefined;
  let notesCount = 0;
  slides.forEach((path, i) => {
    if (b.full) return;
    const xml = zip.text(path) || '';
    let title = '';
    const content: Array<{ kind: 'p' | 'li'; text: string } | { kind: 'table'; rows: string[][] }> = [];
    for (const el of topLevel(xml, ['p:sp', 'a:tbl'])) {
      if (el.tag === 'a:tbl') {
        content.push({
          kind: 'table',
          rows: topLevel(el.inner, ['a:tr']).map(tr => topLevel(tr.inner, ['a:tc']).map(tc => topLevel(tc.inner, ['a:p']).map(p => runsText(p.inner, 'a')).join(' '))),
        });
        continue;
      }
      const ph = /<p:ph\b[^>]*>/.exec(el.inner)?.[0];
      const phType = ph ? attr(ph, 'type') || 'body' : '';
      if (['sldNum', 'dt', 'ftr', 'hdr'].includes(phType)) continue;
      const paras = topLevel(el.inner, ['a:p']).map(p => runsText(p.inner, 'a').trim()).filter(Boolean);
      if (!paras.length) continue;
      if ((phType === 'title' || phType === 'ctrTitle') && !title) {
        title = paras.join(' ');
        continue;
      }
      for (const t of paras) content.push({ kind: ph ? 'li' : 'p', text: t });
    }
    if (i === 0 && title) firstTitle = title;
    b.heading(title ? `Slide ${i + 1}: ${title}` : `Slide ${i + 1}`, 2);
    let list: string[] = [];
    const flush = () => {
      if (list.length) b.list(list);
      list = [];
    };
    for (const c of content) {
      if (c.kind === 'li') {
        list.push(c.text);
        continue;
      }
      flush();
      if (c.kind === 'table') b.table(c.rows);
      else b.paragraph(c.text);
    }
    flush();
    // Speaker notes (body placeholder of the slide's notes page)
    const slideRels = readRels(zip, path.replace(/([^/]+)$/, '_rels/$1.rels'));
    const notesPath = [...slideRels.values()].find(t => /notesSlides\/[^/]+\.xml$/.test(t));
    const notesXml = notesPath ? zip.text(notesPath) : undefined;
    if (notesXml) {
      const notes = topLevel(notesXml, ['p:sp'])
        .filter(sp => /<p:ph\b[^>]*type="body"/.test(sp.inner))
        .flatMap(sp => topLevel(sp.inner, ['a:p']).map(p => runsText(p.inner, 'a').trim()))
        .filter(Boolean);
      if (notes.length) {
        notesCount++;
        b.paragraph(`Notes: ${notes.join('\n')}`);
      }
    }
  });
  return { title: coreTitle(zip) || firstTitle, meta: { slides: slides.length, ...(notesCount ? { notes: notesCount } : {}) }, warnings: [] };
}

// ─────────────────────────────────────────────────────────────────────────────
// XLSX
// ─────────────────────────────────────────────────────────────────────────────

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() || '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function extractXlsx(bytes: Buffer, b: Builder, maxRows: number): Extracted {
  const zip = new ZipFile(bytes);
  const wb = zip.text('xl/workbook.xml') || '';
  const rels = readRels(zip, 'xl/_rels/workbook.xml.rels');
  const sstXml = zip.text('xl/sharedStrings.xml') || '';
  const shared = topLevel(sstXml, ['si']).map(si => {
    const noPhonetic = si.inner.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    return [...noPhonetic.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(m => decodeXmlEntities(m[1])).join('');
  });
  const sheets: Array<{ name: string; path: string; hidden: boolean }> = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const path = rels.get(attr(m[0], 'r:id') || '');
    if (path && zip.has(path)) sheets.push({ name: attr(m[0], 'name') || path, path, hidden: !!attr(m[0], 'state') && attr(m[0], 'state') !== 'visible' });
  }
  const warnings: string[] = [];
  let totalRows = 0;
  for (const sh of sheets) {
    if (b.full) break;
    const xml = zip.text(sh.path) || '';
    const grid: string[][] = [];
    let rowCount = 0;
    for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (!rm[2]) continue;
      const cells: string[] = [];
      let seq = 0;
      for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1];
        const ref = attr(attrs, 'r');
        const col = ref ? colIndex(ref) : seq;
        seq = col + 1;
        const t = attr(attrs, 't');
        const inner = cm[2] || '';
        const v = /<v>([^<]*)<\/v>/.exec(inner)?.[1];
        let val = '';
        if (t === 's') val = shared[Number(v)] ?? '';
        else if (t === 'inlineStr') val = [...inner.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(m => decodeXmlEntities(m[1])).join('');
        else if (t === 'b') val = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
        else if (v !== undefined) val = decodeXmlEntities(v);
        if (col >= 0) cells[col] = val;
      }
      for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
      if (!cells.some(c => c.trim())) continue;
      rowCount++;
      if (grid.length <= maxRows) grid.push(cells);
    }
    totalRows += rowCount;
    b.heading(`Sheet: ${sh.name}${sh.hidden ? ' (hidden)' : ''}`, 2);
    if (!grid.length) {
      b.paragraph('(empty sheet)');
      continue;
    }
    // Trim columns that are empty in every row
    let width = Math.max(...grid.map(r => r.length));
    while (width > 0 && grid.every(r => !(r[width - 1] || '').trim())) width--;
    b.table(grid.map(r => r.slice(0, width)));
    if (rowCount > maxRows + 1) warnings.push(`Sheet "${sh.name}": showing the first ${maxRows} of ${rowCount - 1} data rows.`);
  }
  return { title: coreTitle(zip), meta: { sheets: sheets.length, rows: totalRows }, warnings };
}

// ─────────────────────────────────────────────────────────────────────────────
// Images
// ─────────────────────────────────────────────────────────────────────────────

function extractImageMeta(bytes: Buffer): Extracted {
  const meta: Record<string, string | number | boolean> = {};
  const type = imageType(bytes);
  try {
    if (type === 'image/png' && bytes.length >= 24) {
      meta.width = bytes.readUInt32BE(16);
      meta.height = bytes.readUInt32BE(20);
    } else if (type === 'image/gif' && bytes.length >= 10) {
      meta.width = bytes.readUInt16LE(6);
      meta.height = bytes.readUInt16LE(8);
    } else if (type === 'image/jpeg') {
      let p = 2;
      while (p + 9 < bytes.length) {
        if (bytes[p] !== 0xff) {
          p++;
          continue;
        }
        const marker = bytes[p + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          meta.height = bytes.readUInt16BE(p + 5);
          meta.width = bytes.readUInt16BE(p + 7);
          break;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          p += 2;
          continue;
        }
        p += 2 + bytes.readUInt16BE(p + 2);
      }
    }
  } catch {}
  return { meta, warnings: ['Image file: no text layer. Only metadata is shown (use a vision/OCR step to read its content).'] };
}

// ─────────────────────────────────────────────────────────────────────────────
// PDF
// ─────────────────────────────────────────────────────────────────────────────

class PdfName {
  constructor(public readonly name: string) {}
}
class PdfRef {
  constructor(public readonly num: number, public readonly gen: number) {}
}
class PdfString {
  constructor(public readonly bytes: Buffer) {}
}
class PdfOp {
  constructor(public readonly op: string) {}
}
class PdfStream {
  constructor(public readonly dict: PdfDict, public readonly raw: Buffer) {}
}
type PdfDict = Map<string, PdfObj>;
type PdfObj = null | boolean | number | PdfName | PdfRef | PdfString | PdfOp | PdfStream | PdfDict | PdfObj[];

const PDF_WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const PDF_DELIM = new Set('()<>[]{}/%'.split('').map(c => c.charCodeAt(0)));

function skipWs(s: string, i: number): number {
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (PDF_WS.has(c)) i++;
    else if (c === 0x25) {
      // comment
      while (i < s.length && s.charCodeAt(i) !== 0x0a && s.charCodeAt(i) !== 0x0d) i++;
    } else break;
  }
  return i;
}

function isRegular(c: number): boolean {
  return !PDF_WS.has(c) && !PDF_DELIM.has(c) && !Number.isNaN(c);
}

const NUM_RE = /[+-]?(?:\d+\.?\d*|\.\d+)/y;
const REF_RE = /\s+(\d+)\s+R(?=[\s/[\]<>()%]|$)/y;

function parseLiteral(s: string, i: number): [PdfString, number] {
  const out: number[] = [];
  let depth = 1;
  i++;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x5c) {
      const n = s[i + 1];
      i += 2;
      switch (n) {
        case 'n': out.push(10); break;
        case 'r': out.push(13); break;
        case 't': out.push(9); break;
        case 'b': out.push(8); break;
        case 'f': out.push(12); break;
        case '\r': if (s[i] === '\n') i++; break;
        case '\n': break;
        default:
          if (n >= '0' && n <= '7') {
            let oct = n;
            while (oct.length < 3 && s[i] >= '0' && s[i] <= '7') oct += s[i++];
            out.push(parseInt(oct, 8) & 0xff);
          } else if (n !== undefined) out.push(n.charCodeAt(0));
      }
      continue;
    }
    if (c === 0x28) depth++;
    else if (c === 0x29) {
      depth--;
      if (depth === 0) {
        i++;
        break;
      }
    }
    out.push(c & 0xff);
    i++;
  }
  return [new PdfString(Buffer.from(out)), i];
}

function parseObj(s: string, i: number, refs = true): [PdfObj, number] {
  i = skipWs(s, i);
  const c = s[i];
  if (c === '<' && s[i + 1] === '<') {
    const dict: PdfDict = new Map();
    i += 2;
    for (let guard = 0; guard < 100000; guard++) {
      i = skipWs(s, i);
      if (i >= s.length) break;
      if (s[i] === '>' && s[i + 1] === '>') {
        i += 2;
        break;
      }
      const [key, ni] = parseObj(s, i, refs);
      if (ni <= i) {
        i++;
        continue;
      }
      i = ni;
      if (!(key instanceof PdfName)) continue;
      const [val, vi] = parseObj(s, i, refs);
      i = vi;
      dict.set(key.name, val);
    }
    return [dict, i];
  }
  if (c === '<') {
    const end = s.indexOf('>', i);
    let hex = s.slice(i + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '');
    if (hex.length % 2) hex += '0';
    return [new PdfString(Buffer.from(hex, 'hex')), end < 0 ? s.length : end + 1];
  }
  if (c === '[') {
    const arr: PdfObj[] = [];
    i++;
    for (let guard = 0; guard < 1000000; guard++) {
      i = skipWs(s, i);
      if (i >= s.length) break;
      if (s[i] === ']') {
        i++;
        break;
      }
      const [v, ni] = parseObj(s, i, refs);
      if (ni <= i) {
        i++;
        continue;
      }
      arr.push(v);
      i = ni;
    }
    return [arr, i];
  }
  if (c === '(') return parseLiteral(s, i);
  if (c === '/') {
    let j = i + 1;
    while (j < s.length && isRegular(s.charCodeAt(j))) j++;
    const name = s.slice(i + 1, j).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    return [new PdfName(name), j];
  }
  NUM_RE.lastIndex = i;
  const nm = NUM_RE.exec(s);
  if (nm) {
    const j = i + nm[0].length;
    if (refs && /^\d+$/.test(nm[0])) {
      REF_RE.lastIndex = j;
      const rm = REF_RE.exec(s);
      if (rm) return [new PdfRef(Number(nm[0]), Number(rm[1])), REF_RE.lastIndex];
    }
    return [Number(nm[0]), j];
  }
  let j = i;
  while (j < s.length && isRegular(s.charCodeAt(j))) j++;
  if (j === i) return [null, i + 1];
  const word = s.slice(i, j);
  if (word === 'true') return [true, j];
  if (word === 'false') return [false, j];
  if (word === 'null') return [null, j];
  return [new PdfOp(word), j];
}

function pngUnpredict(data: Buffer, columns: number, bpp: number): Buffer {
  const rowLen = columns * bpp;
  const rows: Buffer[] = [];
  let prev = Buffer.alloc(rowLen);
  for (let p = 0; p + 1 <= data.length; p += rowLen + 1) {
    const type = data[p];
    const row = Buffer.from(data.subarray(p + 1, p + 1 + rowLen));
    for (let x = 0; x < row.length; x++) {
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev[x];
      const ul = x >= bpp ? prev[x - bpp] : 0;
      switch (type) {
        case 1: row[x] = (row[x] + left) & 0xff; break;
        case 2: row[x] = (row[x] + up) & 0xff; break;
        case 3: row[x] = (row[x] + ((left + up) >> 1)) & 0xff; break;
        case 4: {
          const pp = left + up - ul;
          const pa = Math.abs(pp - left), pb = Math.abs(pp - up), pc = Math.abs(pp - ul);
          row[x] = (row[x] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul)) & 0xff;
          break;
        }
      }
    }
    rows.push(row);
    prev = row;
  }
  return Buffer.concat(rows);
}

function lzwDecode(data: Buffer, early: number): Buffer {
  const out: number[] = [];
  let table: number[][] = [];
  const reset = () => {
    table = [];
    for (let i = 0; i < 256; i++) table.push([i]);
    table.push([], []);
  };
  reset();
  let codeLen = 9;
  let prev: number[] | null = null;
  let bitPos = 0;
  const total = data.length * 8;
  while (bitPos + codeLen <= total) {
    let code = 0;
    for (let k = 0; k < codeLen; k++) {
      const bit = (data[(bitPos + k) >> 3] >> (7 - ((bitPos + k) & 7))) & 1;
      code = (code << 1) | bit;
    }
    bitPos += codeLen;
    if (code === 256) {
      reset();
      codeLen = 9;
      prev = null;
      continue;
    }
    if (code === 257) break;
    let entry: number[];
    if (code < table.length && table[code].length) entry = table[code];
    else if (prev && code === table.length) entry = [...prev, prev[0]];
    else break;
    for (const v of entry) out.push(v);
    if (prev) table.push([...prev, entry[0]]);
    prev = entry;
    if (table.length + early >= 1 << codeLen && codeLen < 12) codeLen++;
    if (out.length > MAX_ENTRY_BYTES) break;
  }
  return Buffer.from(out);
}

function ascii85(data: Buffer): Buffer {
  const s = data.toString('latin1').replace(/\s/g, '').replace(/^<~/, '').replace(/~>.*$/, '');
  const out: number[] = [];
  let group: number[] = [];
  for (const ch of s) {
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      let v = 0;
      for (const g of group) v = v * 85 + g;
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
      group = [];
    }
  }
  if (group.length) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const g of group) v = v * 85 + g;
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...bytes.slice(0, n - 1));
  }
  return Buffer.from(out);
}

function inflateLenient(data: Buffer): Buffer {
  try {
    return inflateSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
  } catch {
    try {
      // Truncated / missing checksum streams are common in the wild
      return inflateSync(data, { finishFlush: zc.Z_SYNC_FLUSH, maxOutputLength: MAX_ENTRY_BYTES });
    } catch {
      return inflateRawSync(data.subarray(2), { finishFlush: zc.Z_SYNC_FLUSH, maxOutputLength: MAX_ENTRY_BYTES });
    }
  }
}

class PdfDocument {
  readonly s: string;
  private offsets = new Map<number, number>();
  private compressed = new Map<number, { src: string; at: number }>();
  private objStmCandidates: number[] = [];
  private objStmLoaded = false;
  private cache = new Map<number, PdfObj>();

  constructor(readonly buf: Buffer) {
    this.s = buf.toString('latin1');
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.s))) {
      const num = Number(m[1]);
      this.offsets.set(num, re.lastIndex); // later definitions (incremental updates) win
      const peek = this.s.slice(re.lastIndex, re.lastIndex + 400);
      if (/\/Type\s*\/ObjStm\b/.test(peek)) this.objStmCandidates.push(num);
    }
  }

  get objectCount(): number {
    return this.offsets.size;
  }

  private loadObjStreams(): void {
    if (this.objStmLoaded) return;
    this.objStmLoaded = true;
    for (const num of this.objStmCandidates) {
      const st = this.get(num);
      if (!(st instanceof PdfStream)) continue;
      const data = this.decode(st);
      if (!data) continue;
      const src = data.toString('latin1');
      const n = this.num(st.dict.get('N')) ?? 0;
      const first = this.num(st.dict.get('First')) ?? 0;
      const header = src.slice(0, first).trim().split(/\s+/).map(Number);
      for (let k = 0; k + 1 < header.length && k / 2 < n; k += 2) {
        if (!this.compressed.has(header[k])) this.compressed.set(header[k], { src, at: first + header[k + 1] });
      }
    }
  }

  get(num: number): PdfObj {
    if (this.cache.has(num)) return this.cache.get(num)!;
    this.cache.set(num, null); // cycle guard
    let val: PdfObj = null;
    const off = this.offsets.get(num);
    if (off !== undefined) {
      const [v, end] = parseObj(this.s, off);
      val = v;
      if (v instanceof Map) {
        const j = skipWs(this.s, end);
        if (this.s.startsWith('stream', j)) val = this.readStream(v, j + 6);
      }
    } else {
      this.loadObjStreams();
      const c = this.compressed.get(num);
      if (c) val = parseObj(c.src, c.at)[0];
    }
    this.cache.set(num, val);
    return val;
  }

  private readStream(dict: PdfDict, afterKeyword: number): PdfStream {
    let start = afterKeyword;
    if (this.s[start] === '\r') start++;
    if (this.s[start] === '\n') start++;
    const len = this.num(this.resolve(dict.get('Length')));
    let end = -1;
    if (len !== undefined && len >= 0 && start + len <= this.s.length) {
      const tail = this.s.slice(start + len, start + len + 32);
      if (/^\s*endstream/.test(tail)) end = start + len;
    }
    if (end < 0) {
      end = this.s.indexOf('endstream', start);
      if (end < 0) end = this.s.length;
      while (end > start && (this.s[end - 1] === '\n' || this.s[end - 1] === '\r')) end--;
    }
    return new PdfStream(dict, this.buf.subarray(start, end));
  }

  resolve(v: PdfObj | undefined, depth = 0): PdfObj {
    if (v instanceof PdfRef && depth < 20) return this.resolve(this.get(v.num), depth + 1);
    return v === undefined ? null : v;
  }

  dict(v: PdfObj | undefined): PdfDict | null {
    const r = this.resolve(v);
    if (r instanceof Map) return r;
    if (r instanceof PdfStream) return r.dict;
    return null;
  }

  num(v: PdfObj | undefined): number | undefined {
    const r = this.resolve(v);
    return typeof r === 'number' ? r : undefined;
  }

  name(v: PdfObj | undefined): string | undefined {
    const r = this.resolve(v);
    return r instanceof PdfName ? r.name : undefined;
  }

  array(v: PdfObj | undefined): PdfObj[] {
    const r = this.resolve(v);
    return Array.isArray(r) ? r : r === null ? [] : [r];
  }

  decode(st: PdfStream): Buffer | null {
    const filters = this.array(st.dict.get('Filter')).map(f => this.name(f) || '');
    const parmsList = this.array(st.dict.get('DecodeParms') ?? st.dict.get('DP'));
    let data: Buffer = st.raw;
    for (let k = 0; k < filters.length; k++) {
      const f = filters[k];
      const parms = this.dict(parmsList[k] ?? null);
      if (f === 'FlateDecode' || f === 'Fl' || f === 'LZWDecode' || f === 'LZW') {
        data = f.startsWith('F') ? inflateLenient(data) : lzwDecode(data, this.num(parms?.get('EarlyChange')) ?? 1);
        const predictor = this.num(parms?.get('Predictor')) ?? 1;
        if (predictor >= 10) {
          const colors = this.num(parms?.get('Colors')) ?? 1;
          const bpc = this.num(parms?.get('BitsPerComponent')) ?? 8;
          const columns = this.num(parms?.get('Columns')) ?? 1;
          data = pngUnpredict(data, Math.ceil((columns * colors * bpc) / 8), Math.max(1, Math.ceil((colors * bpc) / 8)));
        }
      } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
        let hex = data.toString('latin1').replace(/>.*$/s, '').replace(/[^0-9a-fA-F]/g, '');
        if (hex.length % 2) hex += '0';
        data = Buffer.from(hex, 'hex');
      } else if (f === 'ASCII85Decode' || f === 'A85') {
        data = ascii85(data);
      } else if (f) {
        return null; // image codecs (DCT, JPX, CCITT, JBIG2) and others: not text
      }
    }
    return data;
  }

  trailerRef(key: string): PdfRef | null {
    const re = new RegExp(`/${key}\\s+(\\d+)\\s+(\\d+)\\s+R`, 'g');
    let last: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.s))) last = m;
    return last ? new PdfRef(Number(last[1]), Number(last[2])) : null;
  }
}

// ── PDF fonts ───────────────────────────────────────────────────────────────

const WIN_ANSI_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

function winAnsi(): string[] {
  const t: string[] = [];
  for (let i = 0; i < 256; i++) {
    if (i < 32) t.push(i === 9 || i === 10 || i === 13 ? ' ' : '');
    else if (i >= 0x80 && i < 0xa0) t.push(WIN_ANSI_HIGH[i - 0x80] ? String.fromCharCode(WIN_ANSI_HIGH[i - 0x80]) : '');
    else t.push(String.fromCharCode(i));
  }
  return t;
}

const GLYPHS: Record<string, string> = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'",
  parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-', period: '.', slash: '/',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[',
  backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`', braceleft: '{', bar: '|',
  braceright: '}', asciitilde: '~', quoteleft: '‘', quoteright: '’', quotedblleft: '“',
  quotedblright: '”', quotesinglbase: '‚', quotedblbase: '„', endash: '–', emdash: '—',
  bullet: '•', ellipsis: '…', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', minus: '−',
  degree: '°', copyright: '©', registered: '®', trademark: '™', section: '§',
  paragraph: '¶', dagger: '†', daggerdbl: '‡', periodcentered: '·', nbspace: ' ',
  Euro: '€', sterling: '£', yen: '¥', cent: '¢', multiply: '×', divide: '÷',
  plusminus: '±', guillemotleft: '«', guillemotright: '»', germandbls: 'ß', ae: 'æ',
  AE: 'Æ', oe: 'œ', OE: 'Œ', oslash: 'ø', Oslash: 'Ø', dotlessi: 'ı',
  exclamdown: '¡', questiondown: '¿', mu: 'µ', onehalf: '½', onequarter: '¼',
  threequarters: '¾', florin: 'ƒ', perthousand: '‰', currency: '¤', brokenbar: '¦',
};
const ACCENTS: Record<string, string> = {
  acute: '́', grave: '̀', circumflex: '̂', dieresis: '̈', tilde: '̃', ring: '̊', cedilla: '̧', caron: '̌',
};

function glyphToUnicode(name: string): string | undefined {
  if (/^[A-Za-z]$/.test(name)) return name;
  if (GLYPHS[name] !== undefined) return GLYPHS[name];
  const acc = /^([A-Za-z])(acute|grave|circumflex|dieresis|tilde|ring|cedilla|caron)$/.exec(name);
  if (acc) return (acc[1] + ACCENTS[acc[2]]).normalize('NFC');
  const uni = /^uni([0-9A-Fa-f]{4})+$/.exec(name);
  if (uni) return name.slice(3).match(/.{4}/g)!.map(h => String.fromCharCode(parseInt(h, 16))).join('');
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) return String.fromCodePoint(parseInt(u[1], 16));
  const base = /^([A-Za-z]+)\.\w+$/.exec(name); // a.sc, one.oldstyle
  if (base) return glyphToUnicode(base[1]);
  return undefined;
}

class CMap {
  codespaces: Array<{ len: number; lo: number; hi: number }> = [];
  chars = new Map<string, string>();
  ranges: Array<{ len: number; lo: number; hi: number; dst: number[] | string[] }> = [];

  lengths(): number[] {
    return [...new Set(this.codespaces.map(c => c.len))].sort((a, b) => a - b);
  }
  lookup(len: number, code: number): string | undefined {
    const hit = this.chars.get(`${len}:${code}`);
    if (hit !== undefined) return hit;
    for (const r of this.ranges) {
      if (r.len !== len || code < r.lo || code > r.hi) continue;
      if (typeof r.dst[0] === 'string') return (r.dst as string[])[code - r.lo];
      const units = (r.dst as number[]).slice();
      units[units.length - 1] += code - r.lo;
      return String.fromCharCode(...units);
    }
    return undefined;
  }
}

function hexUnits(hex: string): number[] {
  if (hex.length <= 2) return [parseInt(hex || '0', 16)];
  const units: number[] = [];
  const h = hex.length % 4 ? hex.padStart(hex.length + (4 - (hex.length % 4)), '0') : hex;
  for (let i = 0; i < h.length; i += 4) units.push(parseInt(h.slice(i, i + 4), 16));
  return units;
}

function parseCMap(text: string): CMap {
  const cm = new CMap();
  for (const blk of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      cm.codespaces.push({ len: m[1].length / 2, lo: parseInt(m[1], 16), hi: parseInt(m[2], 16) });
    }
  }
  for (const blk of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\/([^\s<[\]]+))/g)) {
      const dst = m[2] !== undefined ? String.fromCharCode(...hexUnits(m[2])) : glyphToUnicode(m[3]) || '';
      cm.chars.set(`${m[1].length / 2}:${parseInt(m[1], 16)}`, dst);
    }
  }
  for (const blk of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\[([^\]]*)\])/g)) {
      const len = m[1].length / 2;
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (m[3] !== undefined) cm.ranges.push({ len, lo, hi, dst: hexUnits(m[3]) });
      else cm.ranges.push({ len, lo, hi, dst: [...m[4].matchAll(/<([0-9a-fA-F]*)>/g)].map(x => String.fromCharCode(...hexUnits(x[1]))) });
    }
  }
  return cm;
}

interface PdfFont {
  cmap: CMap | null;
  twoByte: boolean;
  ucs2: boolean;
  enc: string[];
  widths: Map<number, number>;
  defaultWidth: number;
}

function buildFont(pdf: PdfDocument, dict: PdfDict | null): PdfFont {
  const font: PdfFont = { cmap: null, twoByte: false, ucs2: false, enc: winAnsi(), widths: new Map(), defaultWidth: 500 };
  if (!dict) return font;
  const toUni = pdf.resolve(dict.get('ToUnicode'));
  if (toUni instanceof PdfStream) {
    const data = pdf.decode(toUni);
    if (data) font.cmap = parseCMap(data.toString('latin1'));
  }
  const subtype = pdf.name(dict.get('Subtype'));
  if (subtype === 'Type0') {
    font.twoByte = true;
    const encName = pdf.name(dict.get('Encoding')) || '';
    font.ucs2 = /UCS2|UTF16/i.test(encName);
    const desc = pdf.dict(pdf.array(dict.get('DescendantFonts'))[0] ?? null);
    if (desc) {
      font.defaultWidth = pdf.num(desc.get('DW')) ?? 1000;
      const w = pdf.array(desc.get('W')).map(x => pdf.resolve(x));
      for (let i = 0; i < w.length; ) {
        const first = w[i];
        const next = w[i + 1];
        if (typeof first !== 'number') break;
        if (Array.isArray(next)) {
          next.forEach((v, k) => {
            const n = pdf.num(v);
            if (n !== undefined) font.widths.set(first + k, n);
          });
          i += 2;
        } else if (typeof next === 'number' && typeof w[i + 2] === 'number') {
          for (let c = first; c <= next && c - first < 65536; c++) font.widths.set(c, w[i + 2] as number);
          i += 3;
        } else break;
      }
    }
    return font;
  }
  const first = pdf.num(dict.get('FirstChar')) ?? 0;
  pdf.array(dict.get('Widths')).forEach((v, k) => {
    const n = pdf.num(v);
    if (n !== undefined) font.widths.set(first + k, n);
  });
  const fd = pdf.dict(dict.get('FontDescriptor'));
  const missing = pdf.num(fd?.get('MissingWidth'));
  if (missing) font.defaultWidth = missing;
  const enc = pdf.resolve(dict.get('Encoding'));
  const encDict = enc instanceof Map ? enc : null;
  const diffs = encDict ? pdf.array(encDict.get('Differences')) : [];
  let code = 0;
  for (const d of diffs) {
    const v = pdf.resolve(d);
    if (typeof v === 'number') code = v;
    else if (v instanceof PdfName) {
      const u = glyphToUnicode(v.name);
      if (u !== undefined && code < 256) font.enc[code] = u;
      code++;
    }
  }
  return font;
}

function decodePdfTextString(bytes: Buffer): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const units: number[] = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) units.push((bytes[i] << 8) | bytes[i + 1]);
    return String.fromCharCode(...units);
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8');
  const table = winAnsi();
  return [...bytes].map(b => (b >= 32 ? table[b] || String.fromCharCode(b) : ' ')).join('');
}

// ── PDF content stream → text ───────────────────────────────────────────────

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function mul(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

class TextSink {
  out = '';
  glyphs = 0;
  unmapped = 0;
  images = 0;
  private lastX: number | null = null;
  private lastY = 0;
  private lastSize = 10;

  // Pen at (x, y) in device space with font size `size`: decide on a line break or a space
  place(x: number, y: number, size: number): void {
    if (this.lastX === null) {
      this.lastX = x;
      this.lastY = y;
      this.lastSize = size;
      return;
    }
    const ref = Math.max(1, Math.min(this.lastSize, size) || this.lastSize);
    const dy = y - this.lastY;
    if (Math.abs(dy) > ref * 0.5) {
      this.out = this.out.replace(/[ \t]+$/, '');
      this.out += dy < -ref * 1.9 || dy > ref * 4 ? '\n\n' : '\n';
    } else if (x - this.lastX > ref * 0.15 && !/\s$/.test(this.out)) {
      this.out += ' ';
    }
    this.lastSize = size;
  }
  advance(x: number, y: number): void {
    this.lastX = x;
    this.lastY = y;
  }
  write(text: string): void {
    this.out += text;
  }
}

interface GState {
  ctm: Matrix;
}

function runContent(pdf: PdfDocument, content: Buffer, resources: PdfDict | null, sink: TextSink, ctm0: Matrix, fontCache: Map<unknown, PdfFont>, depth: number): void {
  // Cycle guard for Form XObjects that draw themselves (malformed files), not a content limit
  if (depth > 64) return;
  const s = content.toString('latin1');
  const fonts = pdf.dict(resources?.get('Font'));
  const xobjects = pdf.dict(resources?.get('XObject'));
  let ops: PdfObj[] = [];
  const stack: GState[] = [];
  let gs: GState = { ctm: ctm0 };
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;
  let font: PdfFont = buildFont(pdf, null);
  let fontSize = 10;
  let charSpacing = 0;
  let wordSpacing = 0;
  let hScale = 1;
  let leading = 0;
  let rise = 0;

  const fontFor = (name: string): PdfFont => {
    const ref = fonts?.get(name);
    if (ref === undefined) return buildFont(pdf, null);
    const key = ref instanceof PdfRef ? `r${ref.num}` : ref;
    if (!fontCache.has(key)) fontCache.set(key, buildFont(pdf, pdf.dict(ref)));
    return fontCache.get(key)!;
  };

  const show = (str: PdfString) => {
    const trm = mul([fontSize * hScale, 0, 0, fontSize, 0, rise], mul(tm, gs.ctm));
    const size = Math.hypot(trm[2], trm[3]) || fontSize;
    sink.place(trm[4], trm[5], size);
    const bytes = str.bytes;
    const lens = font.cmap?.lengths().length ? font.cmap.lengths() : [font.twoByte ? 2 : 1];
    let text = '';
    let adv = 0;
    for (let p = 0; p < bytes.length; ) {
      let len = lens[0];
      let code = 0;
      for (const L of lens) {
        if (p + L > bytes.length) continue;
        let c = 0;
        for (let k = 0; k < L; k++) c = c * 256 + bytes[p + k];
        const spaces = font.cmap?.codespaces.filter(cs => cs.len === L) || [];
        if (!spaces.length || spaces.some(cs => c >= cs.lo && c <= cs.hi)) {
          len = L;
          code = c;
          break;
        }
      }
      if (p + len > bytes.length) break;
      if (!code) for (let k = 0; k < len; k++) code = code * 256 + bytes[p + k];
      p += len;
      sink.glyphs++;
      let ch = font.cmap?.lookup(len, code);
      if (ch === undefined) {
        if (font.twoByte) {
          if (font.ucs2) ch = String.fromCharCode(code);
          else {
            sink.unmapped++;
            ch = '';
          }
        } else ch = font.enc[code & 0xff] ?? '';
      }
      text += ch;
      const w = (font.widths.get(code) ?? font.defaultWidth) / 1000;
      adv += (w * fontSize + charSpacing + (len === 1 && code === 32 ? wordSpacing : 0)) * hScale;
    }
    sink.write(text.replace(/[\u0000-\u0008\u000b-\u001f]/g, ''));
    tm = mul([1, 0, 0, 1, adv, 0], tm);
    const end = mul([1, 0, 0, 1, 0, rise], mul(tm, gs.ctm));
    sink.advance(end[4], end[5]);
  };

  const nextLine = () => {
    tlm = mul([1, 0, 0, 1, 0, -leading], tlm);
    tm = tlm;
  };

  let i = 0;
  while (i < s.length) {
    i = skipWs(s, i);
    if (i >= s.length) break;
    const c = s[i];
    if (/[0-9+\-.]/.test(c) || c === '/' || c === '(' || c === '<' || c === '[') {
      const [v, ni] = parseObj(s, i, false);
      ops.push(v);
      i = ni > i ? ni : i + 1;
      continue;
    }
    if (c === ']' || c === '>' || c === ')' || c === '{' || c === '}') {
      i++;
      continue;
    }
    let j = i;
    while (j < s.length && isRegular(s.charCodeAt(j))) j++;
    const op = s.slice(i, j);
    i = j;
    const n = (k: number) => (typeof ops[k] === 'number' ? (ops[k] as number) : 0);
    switch (op) {
      case 'q': stack.push({ ...gs }); break;
      case 'Q': gs = stack.pop() || gs; break;
      case 'cm': gs = { ctm: mul([n(0), n(1), n(2), n(3), n(4), n(5)], gs.ctm) }; break;
      case 'BT': tm = IDENTITY; tlm = IDENTITY; break;
      case 'Tf': {
        const nm = ops[0];
        if (nm instanceof PdfName) font = fontFor(nm.name);
        fontSize = n(1) || fontSize;
        break;
      }
      case 'Tc': charSpacing = n(0); break;
      case 'Tw': wordSpacing = n(0); break;
      case 'Tz': hScale = n(0) / 100; break;
      case 'TL': leading = n(0); break;
      case 'Ts': rise = n(0); break;
      case 'Td': tlm = mul([1, 0, 0, 1, n(0), n(1)], tlm); tm = tlm; break;
      case 'TD': leading = -n(1); tlm = mul([1, 0, 0, 1, n(0), n(1)], tlm); tm = tlm; break;
      case 'Tm': tlm = [n(0), n(1), n(2), n(3), n(4), n(5)]; tm = tlm; break;
      case 'T*': nextLine(); break;
      case 'Tj': if (ops[0] instanceof PdfString) show(ops[0]); break;
      case "'": nextLine(); if (ops[0] instanceof PdfString) show(ops[0]); break;
      case '"': wordSpacing = n(0); charSpacing = n(1); nextLine(); if (ops[2] instanceof PdfString) show(ops[2]); break;
      case 'TJ': {
        const arr = Array.isArray(ops[0]) ? ops[0] : [];
        for (const el of arr) {
          if (el instanceof PdfString) show(el);
          else if (typeof el === 'number') tm = mul([1, 0, 0, 1, (-el / 1000) * fontSize * hScale, 0], tm);
        }
        break;
      }
      case 'Do': {
        const nm = ops[0];
        const xo = nm instanceof PdfName ? pdf.resolve(xobjects?.get(nm.name)) : null;
        if (xo instanceof PdfStream) {
          const sub = pdf.name(xo.dict.get('Subtype'));
          if (sub === 'Image') sink.images++;
          else if (sub === 'Form') {
            const data = pdf.decode(xo);
            const mtx = pdf.array(xo.dict.get('Matrix')).map(v => pdf.num(v) ?? 0);
            const m: Matrix = mtx.length === 6 ? (mtx as Matrix) : IDENTITY;
            if (data) runContent(pdf, data, pdf.dict(xo.dict.get('Resources')) || resources, sink, mul(m, gs.ctm), fontCache, depth + 1);
          }
        }
        break;
      }
      case 'BI': {
        // Inline image: skip its binary data up to EI
        const id = s.indexOf('ID', i);
        const ei = id < 0 ? -1 : s.slice(id + 3).search(/\sEI(?=[\s]|$)/);
        i = ei < 0 ? s.length : id + 3 + ei + 3;
        sink.images++;
        break;
      }
    }
    ops = [];
  }
}

function extractPdf(bytes: Buffer, b: Builder): Extracted {
  const pdf = new PdfDocument(bytes);
  const warnings: string[] = [];
  const meta: Record<string, string | number | boolean> = {};
  const version = /%PDF-(\d\.\d)/.exec(pdf.s.slice(0, 1024))?.[1];
  if (version) meta.version = version;

  let title: string | undefined;
  const info = pdf.dict(pdf.trailerRef('Info'));
  const t = pdf.resolve(info?.get('Title'));
  if (t instanceof PdfString) title = clean(decodePdfTextString(t.bytes)) || undefined;

  if (/\/Encrypt\s+(\d+\s+\d+\s+R|<<)/.test(pdf.s)) {
    meta.encrypted = true;
    warnings.push('This PDF is encrypted (password-protected or permission-restricted). Its text cannot be extracted without decrypting it first.');
    return { title, meta, warnings };
  }

  // Page tree walk (inherits Resources), with a flat scan as fallback
  const pages: Array<{ dict: PdfDict; resources: PdfDict | null }> = [];
  const seen = new Set<PdfDict>();
  const walk = (node: PdfDict | null, inherited: PdfDict | null, depth: number) => {
    if (!node || seen.has(node) || depth > 256) return;
    seen.add(node);
    const res = pdf.dict(node.get('Resources')) || inherited;
    const type = pdf.name(node.get('Type'));
    if (type === 'Page' || (!type && !node.has('Kids'))) pages.push({ dict: node, resources: res });
    else for (const kid of pdf.array(node.get('Kids'))) walk(pdf.dict(kid), res, depth + 1);
  };
  const catalog = pdf.dict(pdf.trailerRef('Root'));
  walk(pdf.dict(catalog?.get('Pages')), null, 0);
  if (!pages.length) {
    for (const m of pdf.s.matchAll(/(\d+)\s+\d+\s+obj\b/g)) {
      const d = pdf.dict(pdf.get(Number(m[1])));
      if (d && pdf.name(d.get('Type')) === 'Page') pages.push({ dict: d, resources: pdf.dict(d.get('Resources')) });
    }
  }
  meta.pages = pages.length;

  const fontCache = new Map<unknown, PdfFont>();
  let glyphs = 0;
  let unmapped = 0;
  let images = 0;
  let textChars = 0;
  pages.forEach((page, idx) => {
    if (b.full) return;
    const sink = new TextSink();
    const streams = pdf.array(page.dict.get('Contents')).map(c => pdf.resolve(c)).filter((c): c is PdfStream => c instanceof PdfStream);
    const data = Buffer.concat(streams.map(st => pdf.decode(st)).filter((d): d is Buffer => !!d).flatMap(d => [d, Buffer.from('\n')]));
    try {
      runContent(pdf, data, page.resources, sink, IDENTITY, fontCache, 0);
    } catch (e: any) {
      warnings.push(`Page ${idx + 1}: ${e?.message || e}`);
    }
    glyphs += sink.glyphs;
    unmapped += sink.unmapped;
    images += sink.images;
    const text = sink.out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    textChars += text.replace(/\s/g, '').length;
    if (pages.length > 1) b.heading(`Page ${idx + 1}`, 2);
    if (!text) {
      b.paragraph(sink.images ? '(no text layer on this page: image only)' : '(no text on this page)');
      return;
    }
    for (const para of text.split(/\n\n+/)) b.paragraph(para);
  });

  if (!pages.length) warnings.push('No pages could be located in this PDF (it may be damaged).');
  else if (textChars < pages.length * 5) {
    if (images) {
      meta.scanned = true;
      warnings.push(`This PDF appears to be scanned (image-only): ${images} image(s) across ${pages.length} page(s) and no extractable text layer. OCR is needed to read it.`);
    } else if (unmapped) {
      warnings.push('This PDF uses embedded fonts without a Unicode mapping (no /ToUnicode), so its text cannot be decoded reliably.');
    } else {
      warnings.push('No extractable text was found in this PDF (text may be drawn as vector outlines).');
    }
  } else if (glyphs && unmapped / glyphs > 0.3) {
    warnings.push(`About ${Math.round((unmapped / glyphs) * 100)}% of glyphs have no Unicode mapping; some text may be missing.`);
  }
  if (images) meta.images = images;
  return { title, meta, warnings };
}

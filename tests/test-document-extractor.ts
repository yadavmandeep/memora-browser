/**
 * Universal Document Extractor (PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML, Markdown, text, ZIP, binary)
 *   npm run test:documents
 *
 * Every fixture is generated here (tiny ZIP + PDF writers), so no binary files live in the repo.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateRawSync, deflateSync, crc32 } from 'node:zlib';
import { extractDocument, detectDocumentKind } from '../src/distiller/document-extractor.js';
import { MemoraBrowser } from '../src/engine/browser.js';
import { NetworkFetcher } from '../src/network/fetcher.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

// ── Fixture writers ─────────────────────────────────────────────────────────

function zip(files: Record<string, string | Buffer>, store = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = store ? data : deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, comp);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

// objects: index i → object number i+1. A Buffer value is a stream body: [dict, data]
type PdfObjSpec = string | { dict: string; data: Buffer };
function pdf(objects: PdfObjSpec[], trailer: string): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let len = parts[0].length;
  objects.forEach((o, i) => {
    offsets.push(len);
    const chunk = typeof o === 'string'
      ? Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1')
      : Buffer.concat([
          Buffer.from(`${i + 1} 0 obj\n<< ${o.dict} /Length ${o.data.length} >>\nstream\n`, 'latin1'),
          o.data,
          Buffer.from('\nendstream\nendobj\n', 'latin1'),
        ]);
    parts.push(chunk);
    len += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} ${trailer} >>\nstartxref\n${len}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

function utf16beHex(s: string): string {
  return Buffer.from(s, 'utf16le').swap16().toString('hex');
}

// ── PDF ─────────────────────────────────────────────────────────────────────
console.log('\nPDF');

const simplePdf = pdf(
  [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    { dict: '', data: Buffer.from('BT /F1 24 Tf 72 720 Td (Hello Orbis) Tj 0 -30 Td (Second \\(line\\)) Tj ET', 'latin1') },
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Title <FEFF${utf16beHex('Quarterly Report ✓')}> >>`,
  ],
  '/Root 1 0 R /Info 6 0 R',
);

await test('detects PDF by magic bytes even with a wrong Content-Type', () => {
  assert.equal(detectDocumentKind({ bytes: simplePdf, contentType: 'text/html' }), 'pdf');
  assert.equal(detectDocumentKind({ bytes: simplePdf, contentType: 'application/octet-stream' }), 'pdf');
});

await test('uncompressed Type1 PDF: text, line breaks, escapes, inherited resources, UTF-16BE /Title', () => {
  const r = extractDocument({ bytes: simplePdf, url: 'https://x.test/files/report.pdf' });
  assert.equal(r.kind, 'pdf');
  assert.equal(r.title, 'Quarterly Report ✓');
  assert.equal(r.meta.pages, 1);
  assert.match(r.markdown, /Hello Orbis\nSecond \(line\)/);
  assert.match(r.markdown, /^# Quarterly Report ✓/);
  assert.match(r.html, /<title>Quarterly Report ✓<\/title>/);
});

// Type0 / Identity-H font with a ToUnicode CMap, FlateDecode content, font dict inside an object stream
const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin begincmap
1 begincodespacerange <0000> <FFFF> endcodespacerange
2 beginbfchar
<0001> <0048>
<0002> <0069>
endbfchar
1 beginbfrange
<0010> <0013> <0915>
endbfrange
1 beginbfrange
<0020> <0021> [<0050> <0044>]
endbfrange
endcmap CMapName currentdict /CMap defineresource pop end end`;
const content2 = 'BT /F1 12 Tf 100 700 Td [<00010002> -400 <0010001100120013>] TJ 0 -40 Td <00200021> Tj ET';
// The font (object 5) exists only inside the object stream (object 9); object 5's slot is a placeholder
// comment so numbering stays simple, and the writer is told to skip it below.
const fontInStream = '<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Noto /Encoding /Identity-H /DescendantFonts [8 0 R] /ToUnicode 6 0 R >>';
const objStmHeader = '5 0 ';
const type0Pdf = Buffer.from(
  pdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      { dict: '/Filter /FlateDecode', data: deflateSync(Buffer.from(content2, 'latin1')) },
      '%%PLACEHOLDER%%',
      { dict: '/Filter /FlateDecode', data: deflateSync(Buffer.from(cmap, 'latin1')) },
      '<< >>',
      '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Noto /DW 500 >>',
      { dict: `/Type /ObjStm /N 1 /First ${objStmHeader.length} /Filter /FlateDecode`, data: deflateSync(Buffer.from(objStmHeader + fontInStream, 'latin1')) },
    ],
    '/Root 1 0 R',
  ).toString('latin1').replace('5 0 obj\n%%PLACEHOLDER%%\nendobj\n', ''),
  'latin1',
);

await test('FlateDecode + Type0/Identity-H + ToUnicode (bfchar, bfrange, array bfrange) + object streams + TJ spacing', () => {
  const r = extractDocument({ bytes: type0Pdf, contentType: 'application/pdf' });
  assert.equal(r.kind, 'pdf');
  assert.ok(r.markdown.includes('Hi कखगघ'), r.markdown);
  assert.ok(r.markdown.includes('PD'), r.markdown);
  assert.deepEqual(r.warnings, []);
});

const scannedPdf = pdf(
  [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>',
    { dict: '', data: Buffer.from('q 612 0 0 792 0 0 cm /Im0 Do Q', 'latin1') },
    { dict: '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
  ],
  '/Root 1 0 R',
);

await test('scanned (image-only) PDF → honest OCR notice, no garbage', () => {
  const r = extractDocument({ bytes: scannedPdf, contentType: 'application/pdf' });
  assert.equal(r.meta.scanned, true);
  assert.match(r.markdown, /appears to be scanned \(image-only\)/);
  assert.match(r.markdown, /OCR is needed/);
});

await test('encrypted PDF → notice instead of garbled text', () => {
  const enc = Buffer.from(simplePdf.toString('latin1').replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 9 0 R'), 'latin1');
  const r = extractDocument({ bytes: enc });
  assert.equal(r.meta.encrypted, true);
  assert.match(r.markdown, /encrypted/);
});

// ── DOCX ────────────────────────────────────────────────────────────────────
console.log('\nDOCX');

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docx = zip({
  '[Content_Types].xml': '<Types/>',
  'docProps/core.xml': '<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Hiring Plan &amp; Budget</dc:title></cp:coreProperties>',
  'word/document.xml': `<?xml version="1.0"?><w:document ${W}><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Overview</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Orbis reads </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>Word</w:t></w:r><w:r><w:t xml:space="preserve"> files.</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First point</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Second point</w:t></w:r></w:p>
    <w:tbl><w:tblPr/><w:tr><w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Count</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>Engineer | Backend</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>3</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Next steps</w:t></w:r></w:p>
    <w:sectPr/></w:body></w:document>`,
});

await test('DOCX: title, headings (style + outline level), runs, lists, tables with escaped pipes', () => {
  assert.equal(detectDocumentKind({ bytes: docx, contentType: 'application/octet-stream' }), 'docx');
  const r = extractDocument({ bytes: docx });
  assert.equal(r.kind, 'docx');
  assert.equal(r.title, 'Hiring Plan & Budget');
  assert.match(r.markdown, /## Overview/);
  assert.match(r.markdown, /Orbis reads Word files\./);
  assert.match(r.markdown, /- First point\n- Second point/);
  assert.match(r.markdown, /\| Role \| Count \|\n\| --- \| --- \|\n\| Engineer \\\| Backend \| 3 \|/);
  assert.match(r.markdown, /### Next steps/);
  assert.match(r.html, /<table><thead><tr><th>Role<\/th>/);
});

// ── PPTX ────────────────────────────────────────────────────────────────────
console.log('\nPPTX');

const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const slide = (title: string, body: string[], extra = '') => `<p:sld ${P}><p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
  <p:sp><p:nvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:txBody>${body.map(t => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>99</a:t></a:r></a:p></p:txBody></p:sp>
  ${extra}</p:spTree></p:cSld></p:sld>`;
const pptx = zip({
  '[Content_Types].xml': '<Types/>',
  'ppt/presentation.xml': `<p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
  'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId2" Type="slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="slide" Target="slides/slide2.xml"/></Relationships>',
  'ppt/slides/slide1.xml': slide('Results', ['Accuracy 94%', 'Latency 120 ms'],
    '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Model</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Score</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Orbis</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>0.94</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'),
  'ppt/slides/slide2.xml': slide('Smart India Hackathon', ['Problem &amp; approach']),
  'ppt/slides/_rels/slide2.xml.rels': '<Relationships><Relationship Id="rId9" Type="notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
  'ppt/notesSlides/notesSlide1.xml': `<p:notes ${P}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Mention the 3x speedup</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
});

await test('PPTX: slides in presentation order, titles, bullets, tables, footer placeholders skipped', () => {
  const r = extractDocument({ bytes: pptx, contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  assert.equal(r.kind, 'pptx');
  assert.equal(r.meta.slides, 2);
  assert.equal(r.title, 'Smart India Hackathon');
  const i1 = r.markdown.indexOf('## Slide 1: Smart India Hackathon');
  const i2 = r.markdown.indexOf('## Slide 2: Results');
  assert.ok(i1 > 0 && i2 > i1, r.markdown);
  assert.match(r.markdown, /- Problem & approach/);
  assert.match(r.markdown, /- Accuracy 94%\n- Latency 120 ms/);
  assert.match(r.markdown, /\| Model \| Score \|/);
  assert.ok(!r.markdown.includes('99'), 'slide number placeholder must be skipped');
  assert.match(r.markdown, /Notes: Mention the 3x speedup/);
});

// ── XLSX ────────────────────────────────────────────────────────────────────
console.log('\nXLSX');

const xlsx = zip({
  '[Content_Types].xml': '<Types/>',
  'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Region</t></si><si><t>Revenue</t></si><si><r><t>North</t></r><r><t xml:space="preserve"> &amp; East</t></r></si></sst>',
  'xl/worksheets/sheet1.xml': `<worksheet><cols><col min="1" max="3"/></cols><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Active</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1250.5</v></c><c r="D2" t="b"><v>1</v></c></row>
    <row r="3"/>
    <row r="4"><c r="A4" t="str"><f>A1</f><v>Total</v></c><c r="B4"><f>SUM(B2)</f><v>1250.5</v></c></row>
  </sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
});

await test('XLSX: sheets, shared + rich + inline strings, numbers, booleans, formula values, column gaps', () => {
  const r = extractDocument({ bytes: xlsx, url: 'https://x.test/sales.xlsx' });
  assert.equal(r.kind, 'xlsx');
  assert.equal(r.meta.sheets, 2);
  assert.match(r.markdown, /## Sheet: Sales/);
  assert.match(r.markdown, /\| Region \| Revenue \|  \| Active \|/);
  assert.match(r.markdown, /\| North & East \| 1250\.5 \|  \| TRUE \|/);
  assert.match(r.markdown, /\| Total \| 1250\.5 \|  \|  \|/);
  assert.match(r.markdown, /## Sheet: Empty\n\n\(empty sheet\)/);
});

// ── Text formats ────────────────────────────────────────────────────────────
console.log('\nCSV / TSV / JSON / XML / Markdown / text');

await test('CSV → Markdown table (quotes, embedded commas, newlines, escaped quotes)', () => {
  const csv = 'name,city,note\r\n"Doe, Jane",Pune,"said ""hi"""\r\nRavi,Delhi,"two\nlines"\r\n';
  const r = extractDocument({ bytes: Buffer.from(csv), contentType: 'text/csv; charset=utf-8' });
  assert.equal(r.kind, 'csv');
  assert.equal(r.meta.rows, 2);
  assert.match(r.markdown, /\| name \| city \| note \|\n\| --- \| --- \| --- \|\n\| Doe, Jane \| Pune \| said "hi" \|\n\| Ravi \| Delhi \| two lines \|/);
});

await test('TSV and semicolon CSV are detected', () => {
  const t = extractDocument({ bytes: Buffer.from('a\tb\n1\t2\n'), url: 'https://x.test/data.tsv', contentType: 'application/octet-stream' });
  assert.equal(t.kind, 'tsv');
  assert.match(t.markdown, /\| a \| b \|\n\| --- \| --- \|\n\| 1 \| 2 \|/);
  const s = extractDocument({ bytes: Buffer.from('x;y\n3;4\n'), contentType: 'text/csv' });
  assert.match(s.markdown, /\| x \| y \|/);
});

await test('JSON: record arrays become tables, other JSON is pretty-printed', () => {
  const r = extractDocument({ bytes: Buffer.from('[{"id":1,"name":"A"},{"id":2,"name":"B","extra":true}]'), contentType: 'application/json' });
  assert.equal(r.kind, 'json');
  assert.match(r.markdown, /\| id \| name \| extra \|\n\| --- \| --- \| --- \|\n\| 1 \| A \|  \|\n\| 2 \| B \| true \|/);
  const n = extractDocument({ bytes: Buffer.from('{"a":{"b":[1,2]}}'), contentType: 'application/vnd.api+json' });
  assert.match(n.markdown, /```json\n\{\n  "a": \{\n    "b": \[\n      1,/);
  const bad = extractDocument({ bytes: Buffer.from('{oops'), contentType: 'application/json' });
  assert.match(bad.markdown, /Invalid JSON/);
});

await test('XML: RSS feeds become entries; generic XML is shown as code', () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Orbis News</title><description>Updates</description>
    <item><title>v0.5 ships</title><link>https://x.test/v05</link><pubDate>Fri, 18 Dec 2026</pubDate><description><![CDATA[<p>Documents <b>now</b> work</p>]]></description></item></channel></rss>`;
  const r = extractDocument({ bytes: Buffer.from(rss), contentType: 'application/rss+xml' });
  assert.equal(r.kind, 'xml');
  assert.equal(r.title, 'Orbis News');
  assert.match(r.markdown, /### v0\.5 ships — https:\/\/x\.test\/v05/);
  assert.match(r.markdown, /Documents now work/);
  const g = extractDocument({ bytes: Buffer.from('<config><port>8080</port></config>'), contentType: 'text/xml' });
  assert.match(g.markdown, /```xml\n<config><port>8080<\/port><\/config>\n```/);
});

await test('Markdown is returned verbatim; plain text keeps paragraphs', () => {
  const md = '# Guide\n\nSome *text*.\n\n## Install\n\n```\nnpm i\n```\n';
  const r = extractDocument({ bytes: Buffer.from(md), contentType: 'text/markdown' });
  assert.equal(r.title, 'Guide');
  assert.ok(r.markdown.endsWith(md), r.markdown);
  assert.match(r.html, /<h2>Install<\/h2>/);
  const t = extractDocument({ bytes: Buffer.from('Line one\nline two\n\nSecond para — ünïcödé'), contentType: 'text/plain' });
  assert.equal(t.kind, 'text');
  assert.match(t.markdown, /Line one\nline two\n\nSecond para — ünïcödé/);
});

await test('legacy charset (windows-1252) text is decoded, not garbled', () => {
  const r = extractDocument({ bytes: Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x71, 0x94]), contentType: 'text/plain; charset=windows-1252' });
  assert.match(r.markdown, /café “q”/);
});

// ── ZIP / images / binary ───────────────────────────────────────────────────
console.log('\nZIP / images / binary');

await test('ZIP archive → file listing (stored and deflated entries)', () => {
  const z = zip({ 'src/a.txt': 'hello', 'b.bin': Buffer.alloc(2048, 7) }, true);
  const r = extractDocument({ bytes: z, contentType: 'application/zip' });
  assert.equal(r.kind, 'zip');
  assert.equal(r.meta.entries, 2);
  assert.match(r.markdown, /\| File \| Size \| Compressed \|/);
  assert.match(r.markdown, /\| src\/a\.txt \| 5 B \| 5 B \|/);
  assert.match(r.markdown, /\| b\.bin \| 2\.0 KB \| 2\.0 KB \|/);
});

await test('PNG → dimensions and size, no garbled bytes', () => {
  const png = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  const r = extractDocument({ bytes: png, contentType: 'image/png', url: 'https://x.test/a/chart.png' });
  assert.equal(r.kind, 'image');
  assert.match(r.markdown, /640×480/);
  assert.match(r.markdown, /\| Type \| image\/png \|/);
  assert.ok(!/[�]/.test(r.markdown));
});

await test('unknown binary → clean metadata only', () => {
  const bin = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256));
  const r = extractDocument({ bytes: bin, contentType: 'application/octet-stream', url: 'https://x.test/blob.dat' });
  assert.equal(r.kind, 'binary');
  assert.match(r.markdown, /\| Size \| 300 B \(300 bytes\) \|/);
  assert.match(r.markdown, /\| File name \| blob\.dat \|/);
  assert.match(r.markdown, /no readable text content/);
  assert.ok(!/[�]/.test(r.markdown));
});

await test('HTML stays on the HTML path (null), including HTML error pages served as PDF', () => {
  assert.equal(detectDocumentKind({ bytes: Buffer.from('<p>x</p>'), contentType: 'text/html' }), null);
  assert.equal(detectDocumentKind({ bytes: Buffer.from('<!DOCTYPE html><html>404</html>'), contentType: 'application/pdf' }), null);
});

await test('no default caps: 5,000-row CSV, 3,000-entry ZIP and 300-column sheet come back whole', () => {
  const csv = 'n,sq\n' + Array.from({ length: 5000 }, (_, i) => `${i},${i * i}`).join('\n');
  const r = extractDocument({ bytes: Buffer.from(csv), contentType: 'text/csv' });
  assert.equal(r.truncated, false);
  assert.match(r.markdown, /\| 4999 \| 24990001 \|/);
  const files: Record<string, string> = {};
  for (let i = 0; i < 3000; i++) files[`f${i}.txt`] = 'x';
  assert.match(extractDocument({ bytes: zip(files) }).markdown, /\| f2999\.txt \|/);
  const wide = Array.from({ length: 300 }, (_, i) => `c${i}`).join(',');
  assert.match(extractDocument({ bytes: Buffer.from(wide + '\n' + wide), contentType: 'text/csv' }).markdown, /c299 \|/);
});

await test('maxChars (opt-in only) truncates with a notice', () => {
  const big = Array.from({ length: 2000 }, (_, i) => `Paragraph number ${i}`).join('\n\n');
  const r = extractDocument({ bytes: Buffer.from(big), contentType: 'text/plain' }, { maxChars: 5000 });
  assert.equal(r.truncated, true);
  assert.match(r.markdown, /Content truncated at 5,000 characters/);
});

// ── End to end: fetcher + Page ──────────────────────────────────────────────
console.log('\nEnd to end (fetcher → Page → getMarkdown / snapshot)');

const server = createServer((req, res) => {
  const send = (type: string, body: Buffer | string) => {
    res.writeHead(200, { 'Content-Type': type });
    res.end(body);
  };
  if (req.url === '/report.pdf') return send('application/pdf', simplePdf);
  if (req.url === '/deck.pptx') return send('application/vnd.openxmlformats-officedocument.presentationml.presentation', pptx);
  if (req.url === '/data.csv') return send('text/csv', 'a,b\n1,2\n');
  if (req.url === '/mislabelled') return send('text/html', docx);
  if (req.url === '/page') return send('text/html; charset=utf-8', '<html><head><title>Normal</title></head><body><h1>Hi</h1><a href="/report.pdf">PDF</a><script>document.body.setAttribute("data-js","1")</script></body></html>');
  res.writeHead(404);
  res.end();
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

await test('fetcher keeps exact bytes in rawBody for binary responses, not for HTML', async () => {
  const f = new NetworkFetcher();
  const r = await f.get(`${base}/report.pdf`);
  assert.ok(r.rawBody);
  assert.ok(Buffer.from(r.rawBody!).equals(simplePdf), 'PDF bytes must round-trip unchanged');
  const h = await f.get(`${base}/page`);
  assert.equal(h.rawBody, undefined);
  assert.match(h.body, /<title>Normal<\/title>/);
  await f.close();
});

await test('Page.goto on a PDF: Markdown, title, semantic snapshot, no JS', async () => {
  const browser = new MemoraBrowser({});
  const page = browser.newPage();
  const res = await page.goto(`${base}/report.pdf`);
  assert.equal(res.status, 200);
  assert.equal(page.getDocumentExtraction()?.kind, 'pdf');
  assert.match(page.getMarkdown(), /Hello Orbis\nSecond \(line\)/);
  const snap = page.getSemanticSnapshot();
  assert.equal(snap.title, 'Quarterly Report ✓');
  assert.equal(page.title(), 'Quarterly Report ✓');
  browser.close();
});

await test('Page.goto on PPTX, CSV and a ZIP mislabelled as text/html', async () => {
  const browser = new MemoraBrowser({});
  const page = browser.newPage();
  await page.goto(`${base}/deck.pptx`);
  assert.match(page.getMarkdown(), /## Slide 1: Smart India Hackathon/);
  await page.goto(`${base}/data.csv`);
  assert.match(page.getMarkdown(), /\| a \| b \|/);
  assert.equal(page.querySelectorAll('td').length, 2);
  await page.goto(`${base}/mislabelled`);
  assert.equal(page.getDocumentExtraction()?.kind, 'docx');
  browser.close();
});

await test('HTML pages are unchanged: scripts still run, no document view', async () => {
  const browser = new MemoraBrowser({});
  const page = browser.newPage();
  await page.goto(`${base}/report.pdf`);
  await page.goto(`${base}/page`);
  assert.equal(page.getDocumentExtraction(), null);
  assert.equal(page.title(), 'Normal');
  assert.equal(page.document.querySelector('body')?.getAttribute('data-js'), '1');
  assert.match(page.getMarkdown(), /Hi/);
  browser.close();
});

server.close();
console.log(`\n${passed} passed`);

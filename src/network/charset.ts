// Character encodings of pages, scripts and stylesheets, found the way browsers do: byte order mark, Content-Type,
// <meta charset>, then UTF-8. An undeclared page that is not valid UTF-8 is read as windows-1252.

const labels = new Map<string, string | null>();

// Standard name of an encoding label ("latin1" -> "windows-1252"); null when unknown
export function encodingName(label: string | undefined | null): string | null {
  const key = (label ?? '').trim().toLowerCase();
  if (!key) return null;
  let name = labels.get(key);
  if (name === undefined) {
    try { name = new TextDecoder(key).encoding; } catch { name = null; }
    // Labels come from pages
    if (labels.size < 1000) labels.set(key, name);
  }
  return name;
}

// Spelling of document.characterSet
export function displayName(encoding: string): string {
  if (/^(windows-|gb18030|macintosh|x-)/.test(encoding)) return encoding;
  return ({ shift_jis: 'Shift_JIS', big5: 'Big5' } as Record<string, string>)[encoding] ?? encoding.toUpperCase();
}

export function charsetOfContentType(contentType: string | undefined | null): string | null {
  return encodingName(/;\s*charset\s*=\s*(?:"([^"]*)"|([^\s;]+))/i.exec(contentType ?? '')?.slice(1).find(Boolean));
}

function byteOrderMark(b: Uint8Array): string | null {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  return null;
}

// <meta charset> / <meta http-equiv=content-type> in the first bytes, or an XML declaration
function declaredInMarkup(bytes: Uint8Array): string | null {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 4096)).toString('latin1').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const xml = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head);
  let label: string | undefined;
  for (const [tag] of head.matchAll(/<meta\s[^>]*>/gi)) {
    label = /\bcharset\s*=\s*["']?\s*([^\s"'>;/]+)/i.exec(tag)?.[1];
    if (label) break;
  }
  const name = encodingName(label ?? xml?.[1]);
  // The declaration was readable as ASCII, so it cannot be UTF-16
  return name?.startsWith('utf-16') ? 'utf-8' : name;
}

// Node 20 reads windows-1252 as latin1 (curly quotes and the euro sign become control characters), but not when streaming
export function decodeAs(label: string, bytes: Uint8Array | ArrayBuffer): string {
  const decoder = new TextDecoder(label);
  return decoder.decode(bytes, { stream: true }) + decoder.decode();
}

export function decodeBytes(bytes: Uint8Array, encoding: string): string {
  // Node's own UTF-8 path is the fastest
  if (encoding === 'utf-8') {
    const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    return Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start).toString('utf8');
  }
  return decodeAs(encoding, bytes);
}

export function decodeHtml(bytes: Uint8Array, contentType?: string): { text: string; charset: string } {
  const declared = byteOrderMark(bytes) ?? charsetOfContentType(contentType) ?? declaredInMarkup(bytes);
  const text = decodeBytes(bytes, declared ?? 'utf-8');
  if (!declared && text.includes('\ufffd')) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return { text: decodeBytes(bytes, 'windows-1252'), charset: 'windows-1252' }; }
  }
  return { text, charset: declared ?? 'utf-8' };
}

// Scripts and stylesheets: `fallback` is the charset attribute or the page's encoding
export function decodeText(bytes: Uint8Array, contentType?: string, fallback?: string): string {
  return decodeBytes(bytes, byteOrderMark(bytes) ?? charsetOfContentType(contentType) ?? encodingName(fallback) ?? 'utf-8');
}

// ---- Encoding, for forms of pages in other encodings

const tables = new Map<string, Map<string, number[]>>();
// Every one- and two-byte sequence, decoded once per encoding
function tableOf(encoding: string): Map<string, number[]> {
  let table = tables.get(encoding);
  if (table) return table;
  tables.set(encoding, (table = new Map()));
  const add = (bytes: number[]) => {
    const text = decodeAs(encoding, new Uint8Array(bytes));
    if ([...text].length === 1 && text !== '\ufffd' && !table!.has(text)) table!.set(text, bytes);
  };
  for (let a = 0x80; a < 0x100; a++) add([a]);
  if (!/^(windows-|iso-8859|koi8|ibm866|macintosh|x-mac)/.test(encoding)) for (let a = 0x81; a < 0xff; a++) for (let b = 0x30; b < 0xff; b++) add([a, b]);
  return table;
}

function bytesOf(ch: string, table: Map<string, number[]>): number[] {
  const code = ch.codePointAt(0)!;
  return code < 0x80 ? [code] : table.get(ch) ?? [...`&#${code};`].map(c => c.charCodeAt(0));
}
// Form text that is sent as it is (text/plain and multipart forms), in the page's encoding
export function encodeText(text: string, encoding: string): Buffer {
  const name = encodingName(encoding) ?? 'utf-8';
  if (/^utf-|^iso-2022/.test(name)) return Buffer.from(text);
  const table = tableOf(name);
  return Buffer.from([...text].flatMap(ch => bytesOf(ch, table)));
}

// Percent-encodes a form field in the page's encoding. Characters it does not have become &#N;, as in browsers
export function encodeFormComponent(text: string, encoding: string): string {
  const name = encodingName(encoding) ?? 'utf-8';
  // UTF-16 pages submit UTF-8; ISO-2022-JP needs escape sequences between characters
  if (/^utf-|^iso-2022/.test(name)) return new URLSearchParams([['', text]]).toString().slice(1);
  const table = tableOf(name);
  let out = '';
  for (const ch of text) {
    for (const b of bytesOf(ch, table)) out += b === 0x20 ? '+' : (b < 0x80 && /[\w*.-]/.test(String.fromCharCode(b))) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

export function encodeForm(entries: Iterable<[string, string]>, encoding = 'utf-8'): string {
  return [...entries].map(([k, v]) => `${encodeFormComponent(k, encoding)}=${encodeFormComponent(v, encoding)}`).join('&');
}

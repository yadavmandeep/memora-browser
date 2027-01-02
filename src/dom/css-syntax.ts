// CSS Syntax Level 3: component values of a declaration, and the rules of a stylesheet. Nothing here knows properties.

export type TokenType = 'ident' | 'fn' | 'block' | 'hash' | 'str' | 'url' | 'num' | 'pct' | 'dim' | 'ws' | 'delim';
export interface Token {
  t: TokenType;
  // Name, text, opening bracket of a block, or the character
  v: string;
  // Of numbers
  n?: number;
  unit?: string;
  int?: boolean;
  signed?: boolean;
  // Of functions and blocks
  args?: Token[];
}

const NAME = /(?:\\[0-9a-fA-F]{1,6}(?:\r\n|[ \t\r\n\f])?|\\[^\r\n\f0-9a-fA-F]|[\w-]|[^\x00-\x7f])+/y;
const IDENT_START = /^(?:--|-?(?:[a-zA-Z_]|[^\x00-\x7f]|\\[^\r\n\f]))/;
const NUMBER = /[+-]?(?:\d+\.\d+|\.\d+|\d+)(?:[eE][+-]?\d+)?/y;
const SPACE = /[ \t\r\n\f]+/y;
const at = (re: RegExp, text: string, i: number): string | null => { re.lastIndex = i; return re.exec(text)?.[0] ?? null; };

export function unescapeName(name: string): string {
  if (!name.includes('\\')) return name;
  return name.replace(/\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|\\([^])/g, (_m, hex, ch) => {
    if (!hex) return ch;
    const code = parseInt(hex, 16);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
  });
}

// CSS.escape()
export function escapeIdent(name: string): string {
  if (/^-?[a-zA-Z_][\w-]*$/.test(name)) return name;
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const ch = name[i], c = name.charCodeAt(i);
    if (c === 0) out += '\ufffd';
    else if (c < 32 || c === 127 || (c >= 48 && c <= 57 && (i === 0 || (i === 1 && name[0] === '-')))) out += `\\${c.toString(16)} `;
    else if (ch === '-' && name.length === 1) out += '\\-';
    else if (c >= 128 || /[\w-]/.test(ch)) out += ch;
    else out += `\\${ch}`;
  }
  return out;
}

export function quote(text: string): string {
  return `"${text.replace(/[\0\x01-\x1f\x7f"\\]/g, ch => (ch === '\0' ? '\ufffd' : ch === '"' || ch === '\\' ? `\\${ch}` : `\\${ch.charCodeAt(0).toString(16)} `))}"`;
}

// Six digits, as Chrome writes numbers
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? 'NaN' : n < 0 ? '-infinity' : 'infinity';
  const s = String(Number.isInteger(n) ? n : Number(n.toPrecision(6)));
  return s === '-0' ? '0' : s;
}

const CLOSING: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

// Component values of a text; null: not valid in any declaration (a stray bracket, a broken string)
export function parseValues(text: string): Token[] | null {
  let i = 0;
  let broken = false;
  const string = (q: string): string => {
    let out = '';
    for (i++; i < text.length; i++) {
      const ch = text[i];
      if (ch === q) { i++; return out; }
      if (ch === '\n' || ch === '\r' || ch === '\f') { broken = true; return out; }
      if (ch !== '\\') { out += ch; continue; }
      const m = /^\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\r\n\f])?|\r\n|[^])/.exec(text.slice(i, i + 9))?.[0];
      if (!m) continue;
      if (!/^\\[\r\n\f]/.test(m)) out += unescapeName(m);
      i += m.length - 1;
    }
    return out;
  };
  const url = (): string | null => {
    // After `url(`: an unquoted address up to the parenthesis
    at(SPACE, text, i) && (i = SPACE.lastIndex);
    let out = '';
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === ')') { i++; return out; }
      if (/[ \t\r\n\f]/.test(ch)) {
        at(SPACE, text, i); i = SPACE.lastIndex;
        if (i >= text.length || text[i] === ')') { i++; return out; }
        broken = true; return null;
      }
      if (ch === '"' || ch === "'" || ch === '(' || ch.charCodeAt(0) < 32) { broken = true; return null; }
      if (ch !== '\\') { out += ch; continue; }
      const m = /^\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f])/.exec(text.slice(i, i + 9))?.[0];
      if (!m) { broken = true; return null; }
      out += unescapeName(m);
      i += m.length - 1;
    }
    return out;
  };
  const list = (close: string): Token[] => {
    const out: Token[] = [];
    while (i < text.length && !broken) {
      const ch = text[i];
      if (ch === close) { i++; return out; }
      if (ch === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue; }
      if (at(SPACE, text, i)) { i = SPACE.lastIndex; if (out[out.length - 1]?.t !== 'ws') out.push({ t: 'ws', v: ' ' }); continue; }
      if (ch === '"' || ch === "'") { out.push({ t: 'str', v: string(ch) }); continue; }
      if (ch === '#') {
        const name = at(NAME, text, i + 1);
        if (name) { i = NAME.lastIndex; out.push({ t: 'hash', v: unescapeName(name) }); } else { i++; out.push({ t: 'delim', v: '#' }); }
        continue;
      }
      if (/[\d.+-]/.test(ch)) {
        const num = at(NUMBER, text, i);
        if (num) {
          i = NUMBER.lastIndex;
          const n = Number(num);
          const base = { n, int: /^[+-]?\d+$/.test(num), signed: /^[+-]/.test(num) };
          if (text[i] === '%') { i++; out.push({ t: 'pct', v: '%', ...base }); }
          else if (IDENT_START.test(text.slice(i, i + 3))) { const unit = unescapeName(at(NAME, text, i)!).toLowerCase(); i = NAME.lastIndex; out.push({ t: 'dim', v: unit, unit, ...base }); }
          else out.push({ t: 'num', v: num, ...base });
          continue;
        }
      }
      if (IDENT_START.test(text.slice(i, i + 3))) {
        const name = unescapeName(at(NAME, text, i)!);
        i = NAME.lastIndex;
        if (text[i] !== '(') { out.push({ t: 'ident', v: name }); continue; }
        i++;
        const lower = name.toLowerCase();
        if (lower === 'url' && !/^[ \t\r\n\f]*["']/.test(text.slice(i, i + 40))) {
          const address = url();
          if (address !== null) out.push({ t: 'url', v: address });
          continue;
        }
        const args = list(')');
        const words = args.filter(a => a.t !== 'ws');
        if (lower === 'url' && words.length === 1 && words[0].t === 'str') out.push({ t: 'url', v: words[0].v });
        else out.push({ t: 'fn', v: name.startsWith('--') ? name : lower, args });
        continue;
      }
      i++;
      if (ch in CLOSING) { out.push({ t: 'block', v: ch, args: list(CLOSING[ch]) }); continue; }
      if (ch === ')' || ch === ']' || ch === '}') { broken = true; break; }
      out.push({ t: 'delim', v: ch });
    }
    return out;
  };
  const out = list('');
  return broken ? null : trimTokens(out);
}

export function trimTokens(tokens: Token[]): Token[] {
  let from = 0, to = tokens.length;
  while (from < to && tokens[from].t === 'ws') from++;
  while (to > from && tokens[to - 1].t === 'ws') to--;
  return from === 0 && to === tokens.length ? tokens : tokens.slice(from, to);
}

export function splitTokens(tokens: Token[], by = ','): Token[][] {
  const out: Token[][] = [[]];
  for (const t of tokens) if (t.t === 'delim' && t.v === by) out.push([]); else out[out.length - 1].push(t);
  return out.map(trimTokens);
}

// ---- Rules

// One item of a stylesheet or block. Bodies are read when asked for: most rules of a page never are
export interface RuleNode {
  // Of at-rules, lower case; '' for style rules
  at: string;
  prelude: string;
  // null: a statement (@import ...;)
  body: string | null;
}
export interface DeclarationText { name: string; value: string; important: boolean }
export type BlockItem = RuleNode | DeclarationText;
export const isRule = (item: BlockItem): item is RuleNode => 'at' in item;

class Scanner {
  public pos = 0;
  constructor(public readonly css: string) {}

  // Moves behind the next of `stops` outside strings, comments and brackets; gives the character, or '' at the end
  public until(stops: string): string {
    const { css } = this;
    let depth = 0;
    while (this.pos < css.length) {
      const ch = css[this.pos];
      if (ch === '\\') { this.pos += 2; continue; }
      if (ch === '"' || ch === "'") { this.string(ch); continue; }
      if (ch === '/' && css[this.pos + 1] === '*') { const end = css.indexOf('*/', this.pos + 2); this.pos = end < 0 ? css.length : end + 2; continue; }
      if (!depth && stops.includes(ch)) { this.pos++; return ch; }
      if (ch === '(') {
        // Addresses may hold any of the characters looked for
        if (/url$/i.test(css.slice(Math.max(0, this.pos - 3), this.pos)) && !/^\(\s*["']/.test(css.slice(this.pos, this.pos + 40))) {
          const end = css.indexOf(')', this.pos);
          this.pos = end < 0 ? css.length : end + 1;
          continue;
        }
        depth++;
      } else if (ch === '[') depth++;
      else if (ch === ')' || ch === ']') { if (depth) depth--; }
      this.pos++;
    }
    return '';
  }
  private string(q: string): void {
    const { css } = this;
    for (this.pos++; this.pos < css.length; this.pos++) {
      const ch = css[this.pos];
      if (ch === '\\') this.pos++;
      else if (ch === q) { this.pos++; return; }
      else if (ch === '\n') return;
    }
  }
  // After `{`: the text up to the brace that closes it
  public block(): string {
    const from = this.pos;
    for (let depth = 1; ;) {
      const ch = this.until('{}');
      if (!ch) return this.css.slice(from);
      depth += ch === '{' ? 1 : -1;
      if (!depth) return this.css.slice(from, this.pos - 1);
    }
  }
}

export const stripComments = (text: string): string => (text.includes('/*') ? text.replace(/("(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*')|\/\*[^]*?(?:\*\/|$)/g, (m, str, at) => str ?? apart(text, at, at + m.length)) : text);
// What a comment leaves behind: names on both sides of it stay two, which in a compound selector (`a/**/b`) is an error
function apart(text: string, from: number, to: number): string {
  if (!/[\w-]/.test(text[from - 1] ?? '') || !/[\w-]/.test(text[to] ?? '')) return '';
  return text.trimStart()[0] === '@' || text.lastIndexOf('[', from) > text.lastIndexOf(']', from) ? ' ' : '\u0001';
}

function ruleOf(prelude: string, body: string | null): RuleNode {
  const at = /^@((?:[\w-]|[^\x00-\x7f]|\\.)+)/.exec(prelude);
  return at ? { at: at[1].toLowerCase(), prelude: prelude.slice(at[0].length).trim(), body } : { at: '', prelude, body };
}

// Rules of a stylesheet (`top`) or of a block that holds rules only
export function parseRules(css: string, top = true): RuleNode[] {
  const scan = new Scanner(css);
  const out: RuleNode[] = [];
  for (;;) {
    const from = scan.pos;
    const isAt = /^(?:\s|<!--|-->|\/\*[^]*?\*\/)*@/.test(css.slice(from, from + 2000));
    // Only at-rules end with a semicolon
    const end = scan.until(isAt ? '{;}' : '{}');
    const prelude = stripComments(css.slice(from, end ? scan.pos - 1 : scan.pos)).replace(top ? /<!--|-->/g : /^\b$/, ' ').trim();
    if (end === '{') { out.push(ruleOf(prelude, scan.block())); continue; }
    if (isAt && prelude.startsWith('@')) out.push(ruleOf(prelude, null));
    if (!end) return out;
  }
}

export function declarationOf(text: string): DeclarationText | null {
  const colon = text.indexOf(':');
  if (colon < 0) return null;
  let name = stripComments(text.slice(0, colon)).trim();
  if (!/^(?:--|-?(?:[a-zA-Z_]|[^\x00-\x7f]|\\.))(?:[\w-]|[^\x00-\x7f]|\\[^])*$/.test(name)) return null;
  name = unescapeName(name);
  if (!name.startsWith('--')) name = name.toLowerCase();
  let value = text.slice(colon + 1);
  const priority = /!(?:\s|\/\*[^]*?\*\/)*important(?:\s|\/\*[^]*?\*\/)*$/i.exec(value);
  if (priority) value = value.slice(0, priority.index);
  return { name, value: value.trim(), important: !!priority };
}

// Declarations of a style attribute, where rules cannot be: one takes the declaration behind it along
export function parseDeclarations(text: string): DeclarationText[] {
  const out: DeclarationText[] = [];
  const scan = new Scanner(text);
  for (;;) {
    while (/[\s;]/.test(text[scan.pos] ?? '')) scan.pos++;
    const from = scan.pos;
    if (text[from] === '@') { if (scan.until('{;') === '{') scan.block(); if (scan.pos >= text.length) return out; continue; }
    let end = scan.until('{;');
    while (end === '{') { scan.block(); end = scan.until('{;'); }
    const d = declarationOf(text.slice(from, end ? scan.pos - 1 : scan.pos));
    if (d) out.push(d);
    if (!end) return out;
  }
}

// Declarations and nested rules of a style rule, in order
export function parseBlock(body: string): BlockItem[] {
  const out: BlockItem[] = [];
  if (!body.includes('{')) {
    const scan = new Scanner(body);
    for (;;) {
      const from = scan.pos;
      const end = scan.until(';');
      const text = body.slice(from, end ? scan.pos - 1 : scan.pos);
      const isAt = text.trimStart().startsWith('@');
      if (isAt) out.push(ruleOf(stripComments(text).trim(), null));
      else { const d = declarationOf(text); if (d) out.push(d); }
      if (!end) return out;
    }
  }
  const scan = new Scanner(body);
  for (;;) {
    const from = scan.pos;
    let end = scan.until('{;}');
    let text = body.slice(from, end ? scan.pos - 1 : scan.pos);
    if (end === '{') {
      const prelude = stripComments(text).trim();
      if (/^--[^\s:]*\s*:/.test(prelude)) {
        // The value of a custom property may hold blocks
        do { if (end === '{') scan.block(); end = scan.until('{;'); } while (end === '{');
        text = body.slice(from, end ? scan.pos - 1 : scan.pos);
        const d = declarationOf(text);
        if (d) out.push(d);
      } else out.push(ruleOf(prelude, scan.block()));
      if (!end) return out;
      continue;
    }
    const isAt = stripComments(text).trimStart().startsWith('@');
    if (isAt) out.push(ruleOf(stripComments(text).trim(), null));
    else { const d = declarationOf(text); if (d) out.push(d); }
    if (!end) return out;
  }
}

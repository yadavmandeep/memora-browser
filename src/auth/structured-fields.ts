// The subset of RFC 9651 Structured Field Values that HTTP Message Signatures (RFC 9421) and Web Bot
// Auth need: dictionaries whose members are items or inner lists, with parameters.

export type BareItem = string | number | boolean | Uint8Array | SfToken;
export class SfToken { constructor(public readonly value: string) {} toString() { return this.value; } }
export type Params = Array<[string, BareItem]>;
export interface Item { value: BareItem; params: Params }
export interface InnerList { items: Item[]; params: Params }
export type Member = Item | InnerList;
export type Dictionary = Map<string, Member>;

export function isInnerList(m: Member): m is InnerList {
  return Array.isArray((m as InnerList).items);
}

// ── Serialization ────────────────────────────────────────────────────────────

export function serializeBareItem(v: BareItem): string {
  if (v instanceof SfToken) return v.value;
  if (v instanceof Uint8Array) return `:${Buffer.from(v).toString('base64')}:`;
  if (typeof v === 'boolean') return v ? '?1' : '?0';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('Structured field numbers must be finite');
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
  }
  if (/[^\x20-\x7e]/.test(v)) throw new Error('Structured field strings must be printable ASCII');
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function serializeParams(params: Params): string {
  return params.map(([k, v]) => (v === true ? `;${k}` : `;${k}=${serializeBareItem(v)}`)).join('');
}

export function serializeItem(item: Item): string {
  return serializeBareItem(item.value) + serializeParams(item.params);
}

export function serializeInnerList(list: InnerList): string {
  return `(${list.items.map(serializeItem).join(' ')})${serializeParams(list.params)}`;
}

export function serializeMember(m: Member): string {
  return isInnerList(m) ? serializeInnerList(m) : serializeItem(m);
}

export function serializeDictionary(dict: Dictionary): string {
  return [...dict].map(([k, m]) => {
    if (!isInnerList(m) && m.value === true) return k + serializeParams(m.params);
    return `${k}=${serializeMember(m)}`;
  }).join(', ');
}

// ── Parsing ──────────────────────────────────────────────────────────────────

class Parser {
  i = 0;
  constructor(private readonly s: string) {}
  peek() { return this.s[this.i]; }
  eof() { return this.i >= this.s.length; }
  skipSP() { while (this.s[this.i] === ' ') this.i++; }
  skipOWS() { while (this.s[this.i] === ' ' || this.s[this.i] === '\t') this.i++; }
  fail(msg: string): never { throw new Error(`Invalid structured field (${msg}) at ${this.i}`); }

  key(): string {
    const m = /^[a-z*][a-z0-9_\-.*]*/.exec(this.s.slice(this.i));
    if (!m) this.fail('key');
    this.i += m[0].length;
    return m[0];
  }

  bareItem(): BareItem {
    const c = this.peek();
    if (c === '"') {
      let out = '';
      for (this.i++; ; this.i++) {
        if (this.eof()) this.fail('unterminated string');
        const ch = this.s[this.i];
        if (ch === '\\') {
          const nx = this.s[++this.i];
          if (nx !== '"' && nx !== '\\') this.fail('bad escape');
          out += nx;
        } else if (ch === '"') { this.i++; return out; }
        else out += ch;
      }
    }
    if (c === ':') {
      const end = this.s.indexOf(':', this.i + 1);
      if (end < 0) this.fail('unterminated byte sequence');
      const b64 = this.s.slice(this.i + 1, end);
      if (!/^[A-Za-z0-9+/=]*$/.test(b64)) this.fail('byte sequence');
      this.i = end + 1;
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    if (c === '?') {
      const v = this.s[this.i + 1];
      if (v !== '0' && v !== '1') this.fail('boolean');
      this.i += 2;
      return v === '1';
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      const m = /^-?\d+(\.\d+)?/.exec(this.s.slice(this.i));
      if (!m) this.fail('number');
      this.i += m[0].length;
      return Number(m[0]);
    }
    const t = /^[A-Za-z*][!#$%&'*+\-.^_`|~0-9A-Za-z:/]*/.exec(this.s.slice(this.i));
    if (!t) this.fail('item');
    this.i += t[0].length;
    return new SfToken(t[0]);
  }

  params(): Params {
    const out: Params = [];
    while (this.peek() === ';') {
      this.i++;
      this.skipSP();
      const k = this.key();
      let v: BareItem = true;
      if (this.peek() === '=') { this.i++; v = this.bareItem(); }
      const at = out.findIndex(([n]) => n === k);
      if (at >= 0) out[at] = [k, v]; else out.push([k, v]);
    }
    return out;
  }

  item(): Item { const value = this.bareItem(); return { value, params: this.params() }; }

  member(): Member {
    if (this.peek() !== '(') return this.item();
    this.i++;
    const items: Item[] = [];
    for (;;) {
      this.skipSP();
      if (this.peek() === ')') { this.i++; break; }
      if (this.eof()) this.fail('unterminated inner list');
      items.push(this.item());
      if (this.peek() !== ' ' && this.peek() !== ')') this.fail('inner list');
    }
    return { items, params: this.params() };
  }
}

export function parseDictionary(input: string): Dictionary {
  const p = new Parser(input.trim());
  const dict: Dictionary = new Map();
  if (p.eof()) return dict;
  for (;;) {
    const k = p.key();
    let m: Member;
    if (p.peek() === '=') { p.i++; m = p.member(); } else m = { value: true, params: p.params() };
    dict.delete(k);
    dict.set(k, m);
    p.skipOWS();
    if (p.eof()) return dict;
    if (p.peek() !== ',') p.fail('expected comma');
    p.i++;
    p.skipOWS();
    if (p.eof()) p.fail('trailing comma');
  }
}

export function parseItem(input: string): Item {
  const p = new Parser(input.trim());
  const it = p.item();
  if (!p.eof()) p.fail('trailing characters');
  return it;
}

export function paramValue(params: Params, key: string): BareItem | undefined {
  return params.find(([k]) => k === key)?.[1];
}

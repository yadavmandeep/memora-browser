// One-time codes sent by email/SMS. An OtpInbox waits for the next matching message and extracts the
// code; where messages come from (a mail-to-webhook service, an SMS gateway, a file a script appends to)
// is the deployment's choice.
import fs from 'node:fs';

export interface OtpMessage {
  from?: string;
  subject?: string;
  text: string;
  receivedAt: number;   // ms since epoch
}

export interface OtpWaitOptions {
  from?: string;        // substring (case-insensitive) or /regex/ of the sender
  pattern?: string;     // regex whose first capture group (or whole match) is the code
  timeoutMs: number;
  since?: number;       // only messages received at/after this time (default: when waiting starts)
}

export interface OtpResult { code: string; from?: string; receivedAt: number }

export interface OtpInbox {
  waitForCode(opts: OtpWaitOptions): Promise<OtpResult>;
  close?(): void;
}

// A standalone run of 4-8 digits; sites with letter codes pass their own pattern
const DEFAULT_CODE = /(?<![\d])(\d{4,8})(?![\d])/;

function toRegex(spec: string, flags = 'i'): RegExp {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(spec);
  return m ? new RegExp(m[1], m[2]) : new RegExp(spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
}

export function extractCode(msg: OtpMessage, opts: Pick<OtpWaitOptions, 'from' | 'pattern'>): string | null {
  if (opts.from && !toRegex(opts.from).test(msg.from || '')) return null;
  const re = opts.pattern ? new RegExp(opts.pattern.replace(/^\/(.*)\/[a-z]*$/s, '$1')) : DEFAULT_CODE;
  for (const part of [msg.subject || '', msg.text]) {
    const m = re.exec(part);
    if (m) return m[1] ?? m[0];
  }
  return null;
}

function normalize(raw: any): OtpMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const text = String(raw.text ?? raw.body ?? raw.content ?? raw.message ?? '');
  const t = raw.receivedAt ?? raw.received_at ?? raw.date ?? raw.timestamp;
  const receivedAt = typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : t ? Date.parse(String(t)) : Date.now();
  return { from: raw.from ?? raw.sender, subject: raw.subject, text, receivedAt: Number.isFinite(receivedAt) ? receivedAt : Date.now() };
}

async function poll(read: () => Promise<OtpMessage[]>, opts: OtpWaitOptions, intervalMs: number): Promise<OtpResult> {
  const since = opts.since ?? Date.now();
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const msgs = (await read().catch(() => [] as OtpMessage[])).filter((m) => m.receivedAt >= since).sort((a, b) => b.receivedAt - a.receivedAt);
    for (const m of msgs) {
      const code = extractCode(m, opts);
      if (code) return { code, from: m.from, receivedAt: m.receivedAt };
    }
    if (Date.now() >= deadline) throw new Error(`No one-time code arrived within ${Math.round(opts.timeoutMs / 1000)}s`);
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
  }
}

// Polls an HTTP endpoint that returns recent messages: a JSON array, or { messages: [...] }, of
// { from, subject, text|body, receivedAt|date }.
export class HttpOtpInbox implements OtpInbox {
  constructor(private readonly opts: { url: string; headers?: Record<string, string>; intervalMs?: number; fetchImpl?: typeof fetch }) {}
  waitForCode(o: OtpWaitOptions): Promise<OtpResult> {
    const f = this.opts.fetchImpl ?? fetch;
    return poll(async () => {
      const res = await f(this.opts.url, { headers: { Accept: 'application/json', ...(this.opts.headers || {}) } });
      if (!res.ok) return [];
      const body = await res.json() as any;
      const list = Array.isArray(body) ? body : Array.isArray(body?.messages) ? body.messages : [];
      return list.map(normalize).filter(Boolean) as OtpMessage[];
    }, o, this.opts.intervalMs ?? 2000);
  }
}

// Reads a local file another process appends to: JSON Lines of messages, or plain text lines. Only what
// is appended after waiting starts counts, so an old code in the file is never reused.
export class FileOtpInbox implements OtpInbox {
  constructor(private readonly opts: { file: string; intervalMs?: number }) {}
  waitForCode(o: OtpWaitOptions): Promise<OtpResult> {
    const size = () => (fs.existsSync(this.opts.file) ? fs.statSync(this.opts.file).size : 0);
    const startAt = size();
    const since = o.since ?? Date.now();
    return poll(async () => {
      const end = size();
      if (end <= startAt) return [];
      const fd = fs.openSync(this.opts.file, 'r');
      const buf = Buffer.alloc(end - startAt);
      try { fs.readSync(fd, buf, 0, buf.length, startAt); } finally { fs.closeSync(fd); }
      const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
      return lines.map((line, i) => {
        if (line.trim().startsWith('{')) {
          try { const m = normalize(JSON.parse(line)); if (m) return m; } catch { /* plain text */ }
        }
        // Later lines are newer
        return { text: line, receivedAt: since + i } as OtpMessage;
      });
    }, { ...o, since }, this.opts.intervalMs ?? 500);
  }
}

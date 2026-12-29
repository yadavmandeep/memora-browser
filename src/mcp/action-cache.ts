// Action cache and Skill Compiler (memora_cache). A recording keeps the successful tool calls of a task
// together with fingerprints of the elements they used (role, accessible name, text, key attributes), so
// a replay can find the same element on a fresh page without the model. Typed text becomes a named
// parameter; password values are never stored (the parameter has no default and must be passed).
// Files: .orbis/cache/<name>.json (recordings) and .orbis/skills/<name>.ts|json (compiled skills).
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveOutputDir, writeNew } from '../engine/output-paths.js';
import type { InteractiveElement } from '../types/index.js';

export interface Fingerprint {
  role: string;
  tag: string;
  text: string;
  name?: string;
  type?: string;
  placeholder?: string;
  href?: string;
  domId?: string;
  frame?: string;
  selector: string;
}

export interface ParamSpec {
  secret: boolean;
  default?: string;
  description: string;
}

export interface CachedStep {
  tool: string;
  args: Record<string, any>;
  // Element fingerprints for the @ids the call used, keyed by argument path ("actionId", "fields.@3")
  targets: Record<string, Fingerprint>;
  url: string;
  // The step sent something (a form post, an API call other than GET): never repeated on its own
  sends?: boolean;
}

export interface CachedRecording {
  version: 1;
  name: string;
  createdAt: string;
  startUrl: string;
  params: Record<string, ParamSpec>;
  steps: CachedStep[];
  // Text the page shows when the task has worked (may hold {{parameters}})
  expect?: string;
}

// The last step of an unfinished replay that sent something. It outlives the process: after a crash nobody
// else knows whether the order went out
export interface RunMark {
  step: number;
  label: string;
  // sending: the answer never came back, so it may or may not have been carried out
  state: 'sending' | 'sent';
  at: string;
}

// Tool calls worth replaying. Of the reads only those that return data: as the last step they are the task's answer
const RECORDED: Record<string, (args: any) => boolean> = {
  memora_browse: () => true,
  memora_act: () => true,
  memora_fill_form: () => true,
  memora_navigate: () => true,
  memora_reload: () => true,
  memora_wait: () => true,
  memora_smart_wait: () => true,
  memora_tabs: (a) => a.action !== 'list',
  memora_dialog: (a) => a.action === 'policy',
  memora_emulate: (a) => !a.listDevices,
  memora_network: (a) => a.action === 'mock' || a.action === 'unmock',
  memora_storage: (a) => ['set', 'remove', 'clear'].includes(a.action),
  memora_cookies: (a) => a.action === 'set' || a.action === 'clear',
  memora_eval: () => true,
  memora_extract: () => true,
  memora_extract_schema: () => true,
  memora_download: () => true,
  // Login helpers record the secret's reference only; the value is resolved again on replay
  memora_vault_fill: (a) => !!(a.ref && a.actionId),
  memora_totp: (a) => !!a.actionId,
  memora_otp: (a) => !!a.actionId,
};

export function isRecordable(tool: string, args: any): boolean {
  return !!RECORDED[tool]?.(args || {});
}

export function fingerprintOf(el: InteractiveElement): Fingerprint {
  return {
    role: el.role,
    tag: el.tag,
    text: el.text,
    ...(el.name ? { name: el.name } : {}),
    ...(el.type ? { type: el.type } : {}),
    ...(el.placeholder ? { placeholder: el.placeholder } : {}),
    ...(el.href ? { href: el.href } : {}),
    ...(el.domId ? { domId: el.domId } : {}),
    ...(el.frame ? { frame: el.frame } : {}),
    selector: el.selector,
  };
}

const norm = (s: string | undefined) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();

// How well an element matches a fingerprint. Identity attributes (id, name, text, href, placeholder)
// carry the weight; role / tag / type only separate candidates that share them.
export function matchScore(fp: Fingerprint, el: InteractiveElement): number {
  if (fp.tag !== el.tag) return 0;
  let identity = 0;
  if (fp.domId && fp.domId === el.domId) identity += 6;
  if (fp.name && fp.name === el.name) identity += 3;
  if (fp.text && norm(fp.text) === norm(el.text)) identity += 4;
  else if (fp.text && el.text && (norm(el.text).includes(norm(fp.text)) || norm(fp.text).includes(norm(el.text)))) identity += 1;
  if (fp.href && fp.href === el.href) identity += 2;
  if (fp.placeholder && fp.placeholder === el.placeholder) identity += 2;
  if (fp.selector && fp.selector === el.selector) identity += 2;
  if (!identity) return 0;
  let score = identity;
  if (fp.role === el.role) score += 1;
  if ((fp.type || '') === (el.type || '')) score += 1;
  if ((fp.frame || '') !== (el.frame || '')) score -= 2;
  return score;
}

export function bestMatch(fp: Fingerprint, actions: InteractiveElement[]): { el: InteractiveElement; score: number; ambiguous: boolean } | null {
  let best: InteractiveElement | null = null;
  let bestScore = 0;
  let ties = 0;
  for (const el of actions) {
    const s = matchScore(fp, el);
    if (s > bestScore) { best = el; bestScore = s; ties = 0; } else if (s === bestScore && s > 0) ties++;
  }
  return best ? { el: best, score: bestScore, ambiguous: ties > 0 } : null;
}

// Parameter name for typed text, from the field's own attributes (language-neutral: no word lists)
export function paramNameFor(fp: Fingerprint | undefined, taken: Set<string>): string {
  const raw = fp?.name || fp?.domId || fp?.placeholder || fp?.text || (fp?.type === 'password' ? 'password' : 'text');
  // Letters, marks and digits of any script are kept (marks carry vowels in many scripts)
  let base = raw.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'text';
  if (/^\d/.test(base)) base = `p_${base}`;
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
  taken.add(name);
  return name;
}

export const isSecretField = (fp: Fingerprint | undefined): boolean => (fp?.type || '').toLowerCase() === 'password';

// Recording names become file names: keep them plain
export function cacheName(name: unknown): string {
  const n = String(name ?? '').trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(n) || n.includes('..')) {
    throw new Error('"name" must be letters, digits, ".", "_" or "-" (it becomes a file name)');
  }
  return n;
}

export function cacheDir(): string {
  return resolveOutputDir(undefined, 'cache');
}

export function cacheFile(name: string): string {
  return path.join(cacheDir(), `${name}.json`);
}

export function saveRecording(rec: CachedRecording): string {
  return writeNew(cacheFile(rec.name), Buffer.from(JSON.stringify(rec, null, 2)));
}

// A repaired recording replaces the old one
export function updateRecording(rec: CachedRecording): void {
  const file = cacheFile(rec.name);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(rec, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

// One mark per recording and parameter values: ordering something else is another task. Secrets are left out
function markFile(rec: CachedRecording, values: Record<string, string>): string {
  const open = Object.entries(values).filter(([k]) => !rec.params[k]?.secret).sort(([a], [b]) => (a < b ? -1 : 1));
  const key = crypto.createHash('sha256').update(JSON.stringify(open)).digest('hex').slice(0, 12);
  return path.join(resolveOutputDir(undefined, path.join('cache', 'runs')), `${rec.name}.${key}.json`);
}

export function readRunMark(rec: CachedRecording, values: Record<string, string>): RunMark | null {
  const file = markFile(rec, values);
  if (!fs.existsSync(file)) return null;
  // Half-written: the process ended while marking, so the step may have started
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { step: 0, label: 'unknown step', state: 'sending', at: 'unknown time' }; }
}

export function writeRunMark(rec: CachedRecording, values: Record<string, string>, mark: RunMark | null): void {
  const file = markFile(rec, values);
  if (mark) fs.writeFileSync(file, JSON.stringify(mark));
  else fs.rmSync(file, { force: true });
}

export function loadRecording(name: string): CachedRecording {
  const file = cacheFile(name);
  if (!fs.existsSync(file)) throw new Error(`No cached recording "${name}" (memora_cache "list" shows them)`);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!rec || rec.version !== 1 || !Array.isArray(rec.steps)) throw new Error(`${file} is not an Orbis action cache file`);
  return rec;
}

export function listRecordings(): Array<{ name: string; steps: number; params: string[]; createdAt: string; startUrl: string }> {
  const dir = cacheDir();
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as CachedRecording;
      if (rec?.version !== 1) continue;
      out.push({ name: rec.name, steps: rec.steps.length, params: Object.keys(rec.params || {}), createdAt: rec.createdAt, startUrl: rec.startUrl });
    } catch { /* not ours */ }
  }
  return out;
}

export function deleteRecording(name: string): boolean {
  const file = cacheFile(name);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

// Replaces {{param}} placeholders in step arguments
export function bindParams(value: any, params: Record<string, string>): any {
  if (typeof value === 'string') {
    return value.replace(/\{\{([\p{L}\p{M}\p{N}_]+)\}\}/gu, (m, k) => (k in params ? params[k] : m));
  }
  if (Array.isArray(value)) return value.map((v) => bindParams(v, params));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bindParams(v, params)]));
  return value;
}

// Parameter values for a replay: given ones, else defaults; a secret without a value is an error
export function resolveParams(rec: CachedRecording, given: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const [k, spec] of Object.entries(rec.params || {})) {
    if (given[k] !== undefined && given[k] !== null) out[k] = String(given[k]);
    else if (spec.default !== undefined) out[k] = spec.default;
    else missing.push(k);
  }
  const unknown = Object.keys(given).filter((k) => !(k in (rec.params || {})));
  if (unknown.length) throw new Error(`Unknown parameter(s) for "${rec.name}": ${unknown.join(', ')} (it takes: ${Object.keys(rec.params || {}).join(', ') || 'none'})`);
  if (missing.length) throw new Error(`"${rec.name}" needs "params" for: ${missing.join(', ')} (secret values are never stored)`);
  return out;
}

// The step with @ids swapped for the recorded selectors: compiled skills run without a snapshot
function portableArgs(step: CachedStep): Record<string, any> {
  const args = JSON.parse(JSON.stringify(step.args));
  for (const [key, fp] of Object.entries(step.targets)) {
    if (key.startsWith('fields.')) {
      const id = key.slice(7);
      if (args.fields && id in args.fields) {
        args.fields[fp.domId ? `#${fp.domId}` : fp.selector] = args.fields[id];
        delete args.fields[id];
      }
    } else if (typeof args[key] === 'string') {
      args[key] = fp.domId ? `#${fp.domId}` : fp.selector;
    }
  }
  return args;
}

const tsString = (s: string) => JSON.stringify(s);
const tsIdent = (s: string) => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : JSON.stringify(s));

// A reusable script: typed params, and a run() that sends each step to an Orbis MCP tool caller
export function compileSkill(rec: CachedRecording, format: 'ts' | 'json'): { file: string; text: string } {
  const steps = rec.steps.map((s) => ({ tool: s.tool, args: portableArgs(s), ...(Object.keys(s.targets).length ? { targets: s.targets } : {}) }));
  const dir = resolveOutputDir(undefined, 'skills');
  if (format === 'json') {
    const text = JSON.stringify({ version: 1, name: rec.name, compiledAt: new Date().toISOString(), startUrl: rec.startUrl, params: rec.params, steps }, null, 2);
    return { file: writeNew(path.join(dir, `${rec.name}.json`), Buffer.from(text)), text };
  }
  const typeName = rec.name.replace(/[^\p{L}\p{N}]+(.)?/gu, (_, c: string) => (c ? c.toUpperCase() : '')).replace(/^./, (c) => c.toUpperCase()).replace(/^(\d)/, 'S$1') + 'Params';
  const paramLines = Object.entries(rec.params).map(([k, p]) =>
    `  /** ${p.description}${p.secret ? ' (secret: never stored)' : ''} */\n  ${tsIdent(k)}${p.default !== undefined ? '?' : ''}: string;`);
  const defaults = Object.entries(rec.params).filter(([, p]) => p.default !== undefined).map(([k, p]) => `  ${tsIdent(k)}: ${tsString(p.default!)},`);
  const text = [
    `// Orbis skill "${rec.name}", compiled from .orbis/cache/${rec.name}.json on ${new Date().toISOString()}.`,
    `// Started at ${rec.startUrl || '(no page)'}. Run it with any caller of Orbis MCP tools, e.g.`,
    `// run((tool, args) => client.callTool({ name: tool, arguments: args }), { ... }).`,
    `// Each step's element was recorded by selector; "targets" keeps the full fingerprints.`,
    '',
    `export interface ${typeName} {`,
    ...paramLines,
    '}',
    '',
    `export const defaults: Partial<${typeName}> = {`,
    ...defaults,
    '};',
    '',
    `export const steps: Array<{ tool: string; args: Record<string, unknown>; targets?: Record<string, unknown> }> = ${JSON.stringify(steps, null, 2)};`,
    '',
    'function bind(value: unknown, params: Record<string, string>): unknown {',
    "  if (typeof value === 'string') return value.replace(/\\{\\{([\\p{L}\\p{M}\\p{N}_]+)\\}\\}/gu, (m, k) => (k in params ? params[k] : m));",
    '  if (Array.isArray(value)) return value.map((v) => bind(v, params));',
    "  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bind(v, params)]));",
    '  return value;',
    '}',
    '',
    `export async function run(call: (tool: string, args: Record<string, unknown>) => Promise<unknown>, params: ${typeName}): Promise<unknown[]> {`,
    '  const values = { ...defaults, ...params } as Record<string, string>;',
    '  const results: unknown[] = [];',
    '  for (const step of steps) results.push(await call(step.tool, bind(step.args, values) as Record<string, unknown>));',
    '  return results;',
    '}',
    '',
  ].join('\n');
  return { file: writeNew(path.join(dir, `${rec.name}.ts`), Buffer.from(text)), text };
}

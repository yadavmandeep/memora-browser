// Credential vault for login autofill. The agent only ever names a secret by reference ("env:GITHUB_PW",
// "file:github/password", "op://Private/GitHub/password", "bw:<item>/password"); the value is resolved
// here, typed into the page by the engine, and never returned, logged or put in an error.
//
// Separate from src/vault (SessionVault), which stores whole browser sessions (cookies/storage).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { writeNew } from '../engine/output-paths.js';

export const MASK = '••••';

export interface CredentialProvider {
  // Ref scheme this provider answers, e.g. "env", "file", "op", "bw"
  readonly scheme: string;
  get(ref: string): Promise<string>;
  // Origins a ref may be filled on, when the provider stores that itself (encrypted file entries)
  originsFor?(ref: string): Promise<string[] | undefined>;
  list?(): Promise<string[]>;
}

// ── Redaction ────────────────────────────────────────────────────────────────

// Remembers every secret resolved in this process and scrubs it (and simple encodings of it) from text
export class SecretRedactor {
  private secrets = new Set<string>();
  add(secret: string): void { if (secret && secret.length >= 3) this.secrets.add(secret); }
  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) {
      for (const form of [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1), Buffer.from(s).toString('base64')]) {
        if (form) out = out.split(form).join(MASK);
      }
    }
    return out;
  }
  error(err: unknown): Error {
    const msg = err instanceof Error ? err.message : String(err);
    return new Error(this.redact(msg));
  }
}

// ── Environment variables ───────────────────────────────────────────────────

// Only variables with the configured prefix are reachable: refs come from the agent, and the agent can be
// steered by a page, so "env:" must not be a way to read arbitrary process environment.
export class EnvCredentialProvider implements CredentialProvider {
  readonly scheme = 'env';
  constructor(private readonly prefix = 'ORBIS_SECRET_') {}
  async get(ref: string): Promise<string> {
    const name = ref.replace(/^env:/, '');
    const full = name.startsWith(this.prefix) ? name : this.prefix + name;
    const v = process.env[full];
    if (v === undefined || v === '') throw new Error(`Secret env:${name} is not set (expected environment variable ${full})`);
    return v;
  }
  async list(): Promise<string[]> {
    return Object.keys(process.env).filter((k) => k.startsWith(this.prefix)).map((k) => `env:${k.slice(this.prefix.length)}`);
  }
}

// ── Encrypted local file ─────────────────────────────────────────────────────

interface EncryptedFileFormat {
  format: 'orbis-credentials';
  version: 1;
  kdf: { name: 'scrypt'; salt: string; N: number; r: number; p: number };
  iv: string;
  tag: string;
  data: string;
}

export interface CredentialEntry {
  fields: Record<string, string>;   // e.g. { username, password, totp }
  origins?: string[];               // where it may be filled, e.g. ["https://github.com"]
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1 };

function scryptKey(passphrase: string, salt: Buffer, p: { N: number; r: number; p: number }): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, { N: p.N, r: p.r, p: p.p, maxmem: 256 * p.N * p.r });
}

export function encryptCredentials(entries: Record<string, CredentialEntry>, passphrase: string): string {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = scryptKey(passphrase, salt, SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(entries), 'utf8'), cipher.final()]);
  const doc: EncryptedFileFormat = {
    format: 'orbis-credentials', version: 1,
    kdf: { name: 'scrypt', salt: salt.toString('base64'), ...SCRYPT },
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
  };
  return JSON.stringify(doc, null, 2);
}

export function decryptCredentials(text: string, passphrase: string): Record<string, CredentialEntry> {
  const doc = JSON.parse(text) as EncryptedFileFormat;
  if (doc.format !== 'orbis-credentials' || doc.version !== 1 || doc.kdf?.name !== 'scrypt') throw new Error('Not an Orbis credentials file');
  const key = scryptKey(passphrase, Buffer.from(doc.kdf.salt, 'base64'), doc.kdf);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(doc.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(doc.tag, 'base64'));
  try {
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(doc.data, 'base64')), decipher.final()]).toString('utf8'));
  } catch {
    throw new Error('Credentials file could not be decrypted (wrong passphrase or modified file)');
  }
}

// "file:<entry>/<field>" (field defaults to "password")
export class EncryptedFileCredentialProvider implements CredentialProvider {
  readonly scheme = 'file';
  constructor(private readonly file: string, private readonly passphraseEnv = 'ORBIS_CREDENTIALS_PASSPHRASE') {}

  private passphrase(): string {
    const p = process.env[this.passphraseEnv];
    if (!p) throw new Error(`Set ${this.passphraseEnv} to unlock the credentials file`);
    return p;
  }

  private load(): Record<string, CredentialEntry> {
    if (!fs.existsSync(this.file)) return {};
    return decryptCredentials(fs.readFileSync(this.file, 'utf8'), this.passphrase());
  }

  private split(ref: string): [string, string] {
    const body = ref.replace(/^file:/, '');
    const slash = body.lastIndexOf('/');
    return slash < 0 ? [body, 'password'] : [body.slice(0, slash), body.slice(slash + 1)];
  }

  async get(ref: string): Promise<string> {
    const [entry, field] = this.split(ref);
    const e = this.load()[entry];
    const v = e?.fields?.[field];
    if (v === undefined) throw new Error(`No credential file:${entry}/${field}`);
    return v;
  }

  async originsFor(ref: string): Promise<string[] | undefined> {
    return this.load()[this.split(ref)[0]]?.origins;
  }

  async list(): Promise<string[]> {
    return Object.entries(this.load()).flatMap(([name, e]) => Object.keys(e.fields).map((f) => `file:${name}/${f}`));
  }

  // Written by the person setting Orbis up (CLI), never by the agent. Replaces the file atomically.
  set(entry: string, value: CredentialEntry): void {
    const all = this.load();
    all[entry] = value;
    const text = encryptCredentials(all, this.passphrase());
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.replaceFile(text);
  }

  // Written to a fresh temp name (never over an existing file), then renamed over the old version
  private replaceFile(text: string): void {
    const tmp = writeNew(`${this.file}.tmp`, Buffer.from(text, 'utf8'));
    try { fs.chmodSync(tmp, 0o600); } catch { /* not supported on every filesystem */ }
    fs.renameSync(tmp, this.file);
  }

  remove(entry: string): boolean {
    const all = this.load();
    if (!(entry in all)) return false;
    delete all[entry];
    this.replaceFile(encryptCredentials(all, this.passphrase()));
    return true;
  }
}

// ── Password-manager CLIs ────────────────────────────────────────────────────

export interface CommandProviderOptions {
  scheme: string;
  command: string;                      // executable, run without a shell
  args: (ref: string) => string[];      // argv for one lookup
  timeoutMs?: number;                   // default 30000
  env?: Record<string, string>;         // extra environment (e.g. session tokens), merged over process.env
}

export class CommandCredentialProvider implements CredentialProvider {
  readonly scheme: string;
  constructor(private readonly opts: CommandProviderOptions) { this.scheme = opts.scheme; }
  get(ref: string): Promise<string> {
    const argv = this.opts.args(ref);
    return new Promise((resolve, reject) => {
      execFile(this.opts.command, argv, {
        timeout: this.opts.timeoutMs ?? 30000, windowsHide: true, maxBuffer: 1 << 20,
        env: this.opts.env ? { ...process.env, ...this.opts.env } : process.env,
      }, (err, stdout) => {
        // stderr and stdout are dropped on failure: a CLI can echo what it was asked for
        if (err) return reject(new Error(`${this.opts.command} could not read ${this.scheme} secret (exit ${(err as any).code ?? 'error'})`));
        resolve(String(stdout).replace(/\r?\n$/, ''));
      });
    });
  }
}

// 1Password CLI: "op://vault/item/field" → `op read op://vault/item/field`
export function onePasswordProvider(opts: Partial<CommandProviderOptions> = {}): CommandCredentialProvider {
  return new CommandCredentialProvider({
    scheme: 'op', command: opts.command ?? 'op',
    args: (ref) => ['read', '--no-newline', ref.startsWith('op://') ? ref : `op://${ref.replace(/^op:/, '')}`],
    ...opts,
  } as CommandProviderOptions);
}

// Bitwarden CLI: "bw:<item>/<field>" → `bw get <field> <item>` (field: password | username | totp | notes)
export function bitwardenProvider(opts: Partial<CommandProviderOptions> = {}): CommandCredentialProvider {
  return new CommandCredentialProvider({
    scheme: 'bw', command: opts.command ?? 'bw',
    args: (ref) => {
      const body = ref.replace(/^bw:/, '');
      const slash = body.lastIndexOf('/');
      const [item, field] = slash < 0 ? [body, 'password'] : [body.slice(0, slash), body.slice(slash + 1)];
      return ['get', field, item];
    },
    ...opts,
  } as CommandProviderOptions);
}

// ── Vault ────────────────────────────────────────────────────────────────────

export interface CredentialVaultOptions {
  providers: CredentialProvider[];
  // ref pattern ("*" wildcard) → origins it may be filled on. Encrypted-file entries can carry their own.
  bindings?: Record<string, string[]>;
  // Refuse to fill a ref that has no origin binding (default true)
  requireBinding?: boolean;
}

function schemeOf(ref: string): string {
  if (ref.startsWith('op://')) return 'op';
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(ref);
  if (!m) throw new Error(`Secret reference "${ref}" needs a scheme (env:, file:, op://, bw:)`);
  return m[1].toLowerCase();
}

function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(value);
}

function originMatches(allowed: string, origin: string): boolean {
  if (allowed === origin) return true;
  // "https://*.example.com" covers subdomains
  return allowed.includes('*') && globMatch(allowed, origin);
}

export class CredentialVault {
  readonly redactor = new SecretRedactor();
  private providers = new Map<string, CredentialProvider>();
  constructor(private readonly opts: CredentialVaultOptions) {
    for (const p of opts.providers) this.providers.set(p.scheme, p);
  }

  schemes(): string[] { return [...this.providers.keys()]; }

  async list(): Promise<string[]> {
    const out: string[] = [];
    for (const p of this.providers.values()) if (p.list) out.push(...(await p.list().catch(() => [])));
    return out;
  }

  async allowedOrigins(ref: string): Promise<string[] | undefined> {
    const own = await this.providers.get(schemeOf(ref))?.originsFor?.(ref);
    const bound = Object.entries(this.opts.bindings || {}).filter(([pat]) => globMatch(pat, ref)).flatMap(([, o]) => o);
    if (!own && !bound.length) return undefined;
    return [...(own || []), ...bound];
  }

  // Resolves a secret for filling on `origin`. The value goes straight to the engine; callers must not
  // return or log it.
  async resolve(ref: string, origin: string | undefined): Promise<string> {
    if (typeof ref !== 'string' || !ref) throw new Error('A secret reference is required');
    const provider = this.providers.get(schemeOf(ref));
    if (!provider) throw new Error(`No credential provider for "${schemeOf(ref)}:" (configured: ${this.schemes().join(', ') || 'none'})`);
    const allowed = await this.allowedOrigins(ref);
    if (allowed) {
      if (!origin || !allowed.some((a) => originMatches(a, origin))) {
        throw new Error(`Secret ${ref} is not allowed on ${origin || 'this page'} (bound to ${allowed.join(', ')})`);
      }
    } else if (this.opts.requireBinding !== false) {
      throw new Error(`Secret ${ref} has no origin binding; add one in the credential vault configuration before it can be filled`);
    }
    let value: string;
    try { value = await provider.get(ref); } catch (e) { throw this.redactor.error(e); }
    this.redactor.add(value);
    return value;
  }
}

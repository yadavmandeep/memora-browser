import { selectAll } from '../dom/selector.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type * as Esbuild from 'esbuild';
import type { BuildOptions, Plugin } from 'esbuild';
import type { MemoraDocument } from '../dom/node.js';
import { recordRequest, type PageTiming } from './page-performance.js';
import type { NetworkFetcher } from '../network/fetcher.js';
import type { V8Sandbox } from './v8-sandbox.js';
import { inlineText } from '../network/local-urls.js';

// Loaded with the first module of a page
let loaded: typeof Esbuild | undefined;
const esbuild = (): typeof Esbuild => (loaded ??= createRequire(import.meta.url)('esbuild'));

// ES modules for page scripts, with the semantics of a browser's module map: one graph per document, every
// module fetched and evaluated once however many scripts import it, static imports loaded before anything
// runs, and import() loaded only when the page calls it.
//
// Node offers no ESM linker for vm contexts without an experimental flag, so esbuild compiles each module on
// its own into a function body; imports become calls to a linker function that returns the live exports object
// of the other module.

// esbuild treats import()/require() with a computed path ("./" + name) as a glob and reads every
// matching file from the local disk, outside any plugin. For page code that means a website could
// pull files from the Orbis process's machine into its bundle (and then fetch() them out). Non-literal
// calls are rewritten first: import() to the page's own loader (which only fetches over the network),
// require() to a helper that throws, as nothing defines it in a browser.
const NON_LITERAL_DYNAMIC = /(?<![.\w$])(import|require)(\s*)\((?!\s*(['"])[^'"\n\\]*\3\s*\))/g;

export function neutralizeDynamicImports(code: string): string {
  return code.replace(NON_LITERAL_DYNAMIC, (_m, kind: string, space: string) => `${kind === 'import' ? '__orbisImport' : '__orbisRequire'}${space}(`);
}

// `import(a) {`: a method of that name
const METHOD = /^\([^()]*\)\s*\{/;
// `import(` in a classic script becomes a call of `loader`, except in strings, comments and regular expressions
export function replaceImports(code: string, loader: string): string {
  const token = /\/\*[^]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*'|`|\$\{|[{}]|\/|\bimport\s*(?=\()|[\w$]+|[^\s\w$]/g;
  // After these a slash starts a regular expression; after other words, ), ] and literals it divides
  const before = /^(?:return|typeof|case|in|of|void|delete|do|else|instanceof|new|throw|await|yield)$|^[^\w$)\]"'`]$/;
  const regex = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
  let out = '';
  let from = 0;
  let last = '{';
  // Open braces; true: of a ${} in a template
  const open: boolean[] = [];
  const template = (at: number): void => {
    for (let i = at; i < code.length; i++) {
      if (code[i] === '\\') i++;
      else if (code[i] === '`') { token.lastIndex = i + 1; last = '`'; return; }
      else if (code[i] === '$' && code[i + 1] === '{') { token.lastIndex = i + 2; open.push(true); last = '{'; return; }
    }
    token.lastIndex = code.length;
  };
  for (let m = token.exec(code); m; m = token.exec(code)) {
    const t = m[0];
    if (t.startsWith('//') || t.startsWith('/*')) continue;
    if (t === '`') { template(token.lastIndex); continue; }
    if (t === '{') open.push(false);
    if (t === '}' && open.pop()) { template(token.lastIndex); continue; }
    if (t === '/' && before.test(last)) {
      regex.lastIndex = m.index;
      if (regex.test(code)) { token.lastIndex = regex.lastIndex; last = ')'; continue; }
    }
    if (t.startsWith('import') && /^import\s*$/.test(t) && last !== '.' && last !== 'function' && !METHOD.test(code.slice(token.lastIndex, token.lastIndex + 200))) {
      out += code.slice(from, m.index) + loader;
      from = token.lastIndex;
    }
    last = t;
  }
  return out + code.slice(from);
}

// Working directory for esbuild: an empty folder, so anything that still resolves against the disk finds nothing
let emptyDir: string | null = null;
function emptyWorkingDir(): string {
  if (!emptyDir || !fs.existsSync(emptyDir)) {
    if (!emptyDir) process.once('exit', () => { try { fs.rmdirSync(emptyDir!); } catch { /* gone, or not empty */ } });
    emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-esm-'));
  }
  return emptyDir;
}

// Marks the import paths esbuild leaves in its output, so they are told apart from page strings
const MARK = `orbis-${Math.random().toString(36).slice(2)}:`;

export interface CompiledModule {
  // Function body; parameters are MODULE_PARAMS
  code: string;
  // Specifiers of the static imports, in evaluation order
  imports: string[];
  // Uses top-level await: the body returns a promise
  isAsync: boolean;
}

export const MODULE_PARAMS = ['module', '__orbisLink', '__orbisImport', '__orbisRequire', '__orbisResolve'];

export async function compileModule(source: string, url: string): Promise<CompiledModule> {
  // The export marks the source as ESM even without import/export statements; otherwise esbuild would take a
  // UMD library for CommonJS and it would never set its global
  const contents = `${neutralizeDynamicImports(source)}\nexport {};`;
  const imports = new Set<string>();
  const external = (kind: string, spec: string) => {
    if (kind === 'import-statement') imports.add(spec);
    const tag = kind === 'import-statement' ? 'link' : kind === 'dynamic-import' ? 'import' : 'require';
    return { path: `${MARK}${tag}:${spec}`, external: true };
  };
  const base: BuildOptions = {
    bundle: true,
    write: false,
    logLevel: 'silent',
    target: 'es2022',
    platform: 'browser',
    // Every module keeps all of its code: other modules may import any part of it
    treeShaking: false,
    ignoreAnnotations: true,
    absWorkingDir: emptyWorkingDir(),
    define: { 'import.meta.url': JSON.stringify(url), 'import.meta.resolve': '__orbisResolve', module: 'undefined', require: 'undefined' },
  };
  // require("<mark>link:x") -> __orbisLink("x"), import("<mark>import:x") -> __orbisImport("x"), ...
  const finish = (text: string) => text
    .replaceAll(`require("${MARK}link:`, '__orbisLink("')
    .replaceAll(`import("${MARK}import:`, '__orbisImport("')
    .replaceAll(`require("${MARK}require:`, '__orbisRequire("');

  try {
    const leaves: Plugin = {
      name: 'orbis-imports',
      setup(b) { b.onResolve({ filter: /.*/ }, args => external(args.kind, args.path)); },
    };
    const out = await esbuild().build({ ...base, format: 'cjs', stdin: { contents, loader: 'js', sourcefile: 'module.js' }, plugins: [leaves] });
    return { code: finish(out.outputFiles![0].text), imports: [...imports], isAsync: false };
  } catch (err: any) {
    if (!err?.errors?.length || !err.errors.every((e: any) => /^Top-level await/.test(e.text))) throw compileError(err);
  }

  // Top-level await: esbuild only supports it in ESM output. Importing the module lazily from a stub makes
  // esbuild wrap it in an async initializer, which leaves no import/export statement in the output. The first
  // import hands out the exports object before anything else runs (modules may import themselves).
  imports.clear();
  const wrapped: Plugin = {
    name: 'orbis-async-module',
    setup(b) {
      b.onResolve({ filter: /.*/ }, args => {
        if (args.path === `${MARK}expose`) return { path: 'expose', namespace: 'orbis-expose' };
        if (args.namespace !== 'orbis-module') return { path: 'module.js', namespace: 'orbis-module' };
        if (args.kind === 'import-statement') {
          imports.add(args.path);
          return { path: args.path, namespace: 'orbis-link' };
        }
        return external(args.kind, args.path);
      });
      b.onLoad({ filter: /.*/, namespace: 'orbis-module' }, () => ({ contents: `import "${MARK}expose";${contents}`, loader: 'js' }));
      b.onLoad({ filter: /.*/, namespace: 'orbis-expose' }, () => ({ contents: 'import * as self from "module.js"; __orbisExpose(self);', loader: 'js' }));
      b.onLoad({ filter: /.*/, namespace: 'orbis-link' }, args => ({ contents: `module.exports = __orbisLink(${JSON.stringify(args.path)});`, loader: 'js' }));
    },
  };
  try {
    const out = await esbuild().build({ ...base, format: 'esm', stdin: { contents: '__orbisAsyncModule(() => import("module.js"));', loader: 'js' }, plugins: [wrapped] });
    return {
      code: `let __orbisRun; const __orbisAsyncModule = (run) => { __orbisRun = run; };`
        + `const __orbisExpose = (ns) => { module.exports = Object.defineProperty(ns, "__esModule", { value: true }); };\n${finish(out.outputFiles![0].text)}\nreturn __orbisRun();`,
      imports: [...imports],
      isAsync: true,
    };
  } catch (err: any) {
    throw compileError(err);
  }
}

function compileError(err: any): Error {
  const first = err?.errors?.[0];
  if (!first) return err instanceof Error ? err : new Error(String(err));
  const at = first.location ? ` (line ${first.location.line})` : '';
  return new SyntaxError(`${first.text}${at}`);
}

// Inline <script type="module"> of a document set synchronously (setContent). Nothing can import from an inline
// module, so its exports are dropped; static imports need a navigation (see ModuleGraph).
export function transformInlineModule(code: string): string {
  try {
    try {
      return esbuild().transformSync(code, { format: 'iife', target: 'es2022' }).code;
    } catch {
      // Top-level await has no IIFE form. In ESM output esbuild prints the exports as one final statement.
      const out = esbuild().transformSync(code, { format: 'esm', target: 'es2022' }).code;
      return `(async () => {\n${out.replace(/^export \{[^}]*\};\s*$(?![\s\S])/m, '')}\n})()`;
    }
  } catch (err: any) {
    throw new Error(`Failed to transform inline module: ${err.message || String(err)}`);
  }
}

export function parseImportMap(doc: MemoraDocument, baseUrl: string): Record<string, string> {
  const map: Record<string, string> = {};
  const scripts = selectAll('script[type="importmap"]', doc);

  for (const script of scripts) {
    const raw = script.textContent.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed.imports && typeof parsed.imports === 'object') {
        for (const [key, val] of Object.entries(parsed.imports)) {
          if (typeof val === 'string') {
            try {
              map[key] = new URL(val, baseUrl).toString();
            } catch {
              map[key] = val;
            }
          }
        }
      }
    } catch {
      // Ignore malformed importmap JSON
    }
  }

  return map;
}

export interface ModuleRecord {
  url: string;
  compiled: CompiledModule;
  // import specifier -> module map key
  deps: Map<string, string>;
  module: { exports: any };
  started: boolean;
  awaits?: boolean;
  // Set while a module that uses (or waits for) top-level await is evaluating
  pending?: Promise<void>;
  failure?: { error: unknown };
}

export interface ModuleGraphOptions {
  fetcher: NetworkFetcher;
  baseUrl: string;
  importMap: Record<string, string>;
  // Referer of the page's module requests
  pageUrl: string;
  sandbox: () => V8Sandbox;
  // Of a page, which lists its requests
  timing?: PageTiming;
}

export class ModuleGraph {
  // The document's module map. Failures stay in it: a module is requested once
  private records = new Map<string, Promise<ModuleRecord>>();
  private linked = new Map<string, ModuleRecord>();

  constructor(private readonly options: ModuleGraphOptions) {}

  // Loads a module and everything it statically imports; nothing runs yet
  public async load(url: string, timeoutMs?: number): Promise<ModuleRecord> {
    const record = await this.fetchModule(url, this.options.pageUrl, timeoutMs);
    await this.link(record, new Set(), timeoutMs);
    return record;
  }

  public async loadInline(code: string, timeoutMs?: number): Promise<ModuleRecord> {
    const record = await this.createRecord(code, this.options.baseUrl);
    await this.link(record, new Set(), timeoutMs);
    return record;
  }

  private fetchModule(url: string, referer: string, timeoutMs?: number): Promise<ModuleRecord> {
    let record = this.records.get(url);
    if (!record) {
      record = (async () => {
        const own = await inlineText(url);
        const resp = own !== null ? { status: 200, body: own, url } : await recordRequest(this.options.timing, url, 'script', this.options.fetcher.fetchResource(url, { timeoutMs, referer, accept: '*/*', cors: 'anonymous' })).catch((err: any) => { throw new TypeError(`Failed to fetch module ${url}: ${err?.message ?? err}`); });
        if (resp.status < 200 || resp.status >= 300) throw new TypeError(`Failed to fetch module ${url}: HTTP ${resp.status}`);
        try {
          return await this.createRecord(resp.body, resp.url || url);
        } catch (err: any) {
          throw new SyntaxError(`${url}: ${err?.message || err}`);
        }
      })();
      this.records.set(url, record);
      record.then(r => this.linked.set(url, r), () => {});
    }
    return record;
  }

  private async createRecord(source: string, url: string): Promise<ModuleRecord> {
    const compiled = await compileModule(source, url);
    const deps = new Map(compiled.imports.map(spec => [spec, this.resolve(spec, url)]));
    return { url, compiled, deps, module: { exports: {} }, started: false };
  }

  private async link(record: ModuleRecord, seen: Set<ModuleRecord>, timeoutMs?: number): Promise<void> {
    if (seen.has(record)) return;
    seen.add(record);
    await Promise.all([...record.deps.values()].map(async url => this.link(await this.fetchModule(url, record.url, timeoutMs), seen, timeoutMs)));
  }

  // Import map first (exact keys, then the longest "prefix/" key), then relative and absolute URLs
  private resolve(spec: string, parentUrl: string): string {
    const { importMap } = this.options;
    let asUrl: string | undefined;
    if (/^(\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(spec)) {
      try { asUrl = new URL(spec, parentUrl).href; } catch { /* reported below */ }
    }
    for (const key of asUrl ? [asUrl, spec] : [spec]) {
      if (Object.hasOwn(importMap, key)) return this.networkUrl(importMap[key], spec);
      const prefix = Object.keys(importMap).filter(k => k.endsWith('/') && key.startsWith(k)).sort((a, b) => b.length - a.length)[0];
      if (prefix) return this.networkUrl(new URL(key.slice(prefix.length), importMap[prefix]).href, spec);
    }
    if (!asUrl) throw new TypeError(`Failed to resolve module specifier "${spec}"`);
    return this.networkUrl(asUrl, spec);
  }

  private networkUrl(url: string, spec: string): string {
    if (!/^(https?|blob|data):/i.test(url)) throw new TypeError(`Unsupported module URL "${spec}"`);
    return url;
  }

  // Runs a loaded module after its imports, each module once. Returns a promise only when top-level await
  // is involved, so ordinary graphs finish within the current script turn.
  public evaluate(record: ModuleRecord, stack: Set<ModuleRecord> = new Set()): Promise<void> | undefined {
    if (record.failure) throw record.failure.error;
    // An import cycle: the importer sees the bindings as they are so far
    if (stack.has(record)) return undefined;
    if (record.started) return record.pending;
    record.started = true;
    stack.add(record);

    const fail = (error: unknown): never => {
      record.failure = { error };
      throw error;
    };
    // Compiled code binds its exports, then asks for its imports in order: evaluating each one at that point is
    // the ESM order, and in an import cycle both sides already see each other's (hoisted) exports. Modules that
    // wait for top-level await cannot be evaluated from inside that call, so such imports run beforehand.
    const deps = this.awaits(record) ? [...record.deps.values()].map(url => this.linked.get(url)!) : [];
    const run = (from: number): Promise<void> | undefined => {
      for (let i = from; i < deps.length; i++) {
        const wait = this.evaluate(deps[i], stack);
        if (wait) return wait.then(() => run(i + 1));
      }
      return this.execute(record, stack);
    };
    let pending: Promise<void> | undefined;
    try {
      pending = run(0);
    } catch (error) {
      fail(error);
    } finally {
      if (!pending) stack.delete(record);
    }
    if (!pending) return undefined;
    record.pending = pending.then(() => { record.pending = undefined; stack.delete(record); }, error => { stack.delete(record); return fail(error); });
    // Whoever started the evaluation reports the error; other holders of the promise may not exist
    record.pending.catch(() => {});
    return record.pending;
  }

  // Whether the module or anything it imports uses top-level await
  private awaits(record: ModuleRecord): boolean {
    if (record.awaits === undefined) {
      const seen = new Set<ModuleRecord>([record]);
      // the set grows while it is walked
      for (const r of seen) for (const url of r.deps.values()) seen.add(this.linked.get(url)!);
      record.awaits = [...seen].some(r => r.compiled.isAsync);
    }
    return record.awaits;
  }

  private execute(record: ModuleRecord, stack: Set<ModuleRecord>): Promise<void> | undefined {
    const sandbox = this.options.sandbox();
    const link = (spec: string) => {
      const dep = this.linked.get(record.deps.get(spec)!)!;
      this.evaluate(dep, stack);
      return dep.module.exports;
    };
    const load = sandbox.pagePromise((spec: any) => this.importDynamic(String(spec), record.url));
    const noRequire = () => { throw new ReferenceError('require is not defined'); };
    const resolve = (spec: any) => this.resolve(String(spec), record.url);
    if (record.compiled.isAsync) sandbox.usesModules();
    const fn = sandbox.compileFunction(record.compiled.code, MODULE_PARAMS, record.url);
    const result = sandbox.enter(() => fn.call(undefined, record.module, link, load, noRequire, resolve));
    return record.compiled.isAsync ? result : undefined;
  }

  // import() of scripts that are not modules
  public importer(from: string): (spec: any) => Promise<any> {
    return this.options.sandbox().pagePromise((spec: any) => this.importDynamic(String(spec), from));
  }

  private async importDynamic(spec: string, parentUrl: string): Promise<any> {
    const record = await this.load(this.resolve(spec, parentUrl));
    await this.options.sandbox().runTimed(() => this.evaluate(record));
    return record.module.exports;
  }
}

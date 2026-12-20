// Agent side of WebMCP: discover and run a page's tools through engine.evaluate(), on either engine.
import { WEBMCP_SHIM_SOURCE } from './shim.js';

export interface EvaluatingEngine { evaluate(code: string): Promise<any> }

export interface WebMCPToolAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
  debugging?: boolean;
  destructiveHint?: boolean; // explainer-era / MCP annotation, still sent by older sites
  [k: string]: unknown;
}

export interface WebMCPTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown> | null;
  outputSchema: Record<string, unknown> | null;
  origin: string;
  annotations: WebMCPToolAnnotations | null;
}

export interface WebMCPCallResult {
  name: string;
  raw: string;          // the JSON string Tool.execute() resolved with
  value: unknown;       // raw parsed
}

// Installs the polyfill on the current page (no-op when the page or the browser already has WebMCP).
// Returns 'installed' | 'present' | 'native'.
export async function ensureWebMCP(engine: EvaluatingEngine): Promise<string> {
  return String(await engine.evaluate(WEBMCP_SHIM_SOURCE));
}

export async function listWebMCPTools(engine: EvaluatingEngine): Promise<WebMCPTool[]> {
  await ensureWebMCP(engine);
  const json = await engine.evaluate(`(async () => {
    const mc = document.modelContext;
    if (!mc || typeof mc.getTools !== 'function') return '[]';
    const tools = await mc.getTools();
    return JSON.stringify(tools.map((t) => ({
      name: t.name, title: t.title || '', description: t.description || '',
      inputSchema: t.inputSchema || null, outputSchema: t.outputSchema || null,
      origin: t.origin || '', annotations: t.annotations || null,
    })));
  })()`);
  return JSON.parse(String(json || '[]'));
}

// What a call can do, from the spec's annotations: only a tool that says it is read-only and not
// consequential counts as harmless. Missing annotations mean "may change state".
export function webmcpCallIsReadOnly(tool: WebMCPTool | undefined): boolean {
  const a = tool?.annotations;
  if (!a) return false;
  return a.readOnlyHint === true && a.consequentialHint !== true && a.destructiveHint !== true;
}

export async function callWebMCPTool(engine: EvaluatingEngine, name: string, args: unknown = {}): Promise<WebMCPCallResult> {
  if (typeof name !== 'string' || !name) throw new Error('WebMCP call needs a tool name');
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('WebMCP tool arguments must be a JSON object');
  await ensureWebMCP(engine);
  // Name and arguments go in as JSON literals, never spliced as code
  const out = await engine.evaluate(`(async () => {
    const name = ${JSON.stringify(name)};
    const input = ${JSON.stringify(args)};
    const tools = await document.modelContext.getTools();
    const tool = tools.find((t) => t.name === name);
    if (!tool) return JSON.stringify({ error: 'not-found', available: tools.map((t) => t.name) });
    try {
      return JSON.stringify({ ok: await tool.execute(input) });
    } catch (e) {
      return JSON.stringify({ error: (e && (e.name ? e.name + ': ' : '') + (e.message || String(e))) || 'tool failed' });
    }
  })()`);
  const r = JSON.parse(String(out));
  if (r.error === 'not-found') throw new Error(`No WebMCP tool named "${name}" on this page${r.available?.length ? ` (available: ${r.available.join(', ')})` : ' (the page registers none)'}`);
  if (r.error) throw new Error(`WebMCP tool "${name}" failed: ${r.error}`);
  let value: unknown = r.ok;
  try { value = JSON.parse(r.ok); } catch { /* keep the string */ }
  return { name, raw: r.ok, value };
}

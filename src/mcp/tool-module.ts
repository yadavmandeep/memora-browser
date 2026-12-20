// Plug-in point for groups of MCP tools that live outside server.ts. The server lists each module's
// tools, routes calls to it, and runs every call through the same firewall, PII masking and
// untrusted-content wrapping as its built-in tools.
import type { Capability } from '../firewall/policy.js';
import type { FlowSink } from '../firewall/dataflow.js';
import type { IMemoraEngine } from './server.js';

export interface ToolDefinition {
  name: string;                       // must start with "memora_"
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema object
}

export interface ToolContext {
  engine: IMemoraEngine;
  // Current page URL (for firewall/domain checks and logging)
  currentUrl(): Promise<string>;
  // Writes a line to the server's stderr log
  log(message: string): void;
  // Asks the person running Orbis (the firewall's confirmation channel: MCP elicitation, or the
  // server's confirm option). Resolves false when nobody can be asked or they decline; never asks the model.
  confirm?(request: { summary: string; tool?: string; capability?: Capability; url?: string; target?: string }): Promise<boolean>;
}

export interface ToolClassification {
  capability: Capability;
  url?: string;
  target?: string;
  also?: Array<{ capability: Capability; url?: string; target?: string }>;
}

export interface ToolModule {
  name: string;
  tools: ToolDefinition[];
  // Firewall capability for a call (the server adds tool name and args)
  classify(tool: string, args: any, ctx: ToolContext): Promise<ToolClassification> | ToolClassification;
  // Returns the text shown to the agent. Throw for errors.
  call(tool: string, args: any, ctx: ToolContext): Promise<string>;
  // True when the call can change the page (the server rescans it for hidden instructions afterwards)
  changesPage?(tool: string, args: any): boolean;
  // True when the output is page/site content (wrapped as untrusted and PII-masked)
  returnsPageContent?(tool: string, args: any): boolean;
  // Values the call sends out of the agent, for the firewall's cross-site data-flow gate (null: none)
  flowSink?(tool: string, args: any, ctx: ToolContext): FlowSink | null | Promise<FlowSink | null>;
  close?(): Promise<void>;
  // Scripts the server installs in every engine it runs (before page scripts, every document and iframe),
  // including engines started later (--engine auto switching, handoff)
  initScripts?: string[];
}

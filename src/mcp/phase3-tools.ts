// Phase 3 MCP tools (WebMCP, login helpers, live view / video, agent payments) as one ToolModule.
// Register with `new MCPServer(engine, { toolModules: [createPhase3Tools(config)] })` or
// `server.registerToolModule(...)`; see docs/PHASE3_INTEGRATION.md.
import type { ToolContext, ToolClassification, ToolDefinition, ToolModule } from './tool-module.js';
import { callWebMCPTool, listWebMCPTools, webmcpCallIsReadOnly, type WebMCPTool } from '../webmcp/client.js';
import { CredentialVault, MASK, SecretRedactor } from '../auth/credentials.js';
import { parseTotpSeed, totp } from '../auth/totp.js';
import type { OtpInbox } from '../auth/otp-inbox.js';
import { PasskeyManager, type VirtualAuthenticatorOptions } from '../auth/passkey.js';
import { activePage, defaultPageProvider, type PageProvider } from '../live/chrome-page.js';
import { FrameHub, ScreencastSource, ScreenshotPollingSource } from '../live/frames.js';
import { LiveViewServer } from '../live/live-server.js';
import { VideoRecorder } from '../live/video.js';
import { resolveOutputFile, writeNew } from '../engine/output-paths.js';
import type { HttpRequester, PaymentService } from '../payments/pay.js';
import { WEBMCP_SHIM_SOURCE } from '../webmcp/shim.js';

export interface Phase3Config {
  // Tools to leave out entirely (e.g. ['memora_pay'])
  disable?: string[];
  // Login helpers: where memora_vault_fill / memora_totp resolve secret references
  vault?: CredentialVault;
  // Where memora_otp waits for emailed / texted codes
  otpInbox?: OtpInbox;
  // Chrome page accessor (default: engine.getActivePage())
  pageProvider?: PageProvider;
  passkeyOptions?: VirtualAuthenticatorOptions;
  live?: {
    port?: number;              // default: any free port
    takeover?: boolean;         // default for memora_live start
    intervalMs?: number;        // native engine screenshot interval (default 1000)
    quality?: number;           // JPEG quality (default 70)
    ffmpeg?: string | false;    // ffmpeg binary, or false to always write the HTML replay
    onUrl?: (url: string) => void; // e.g. print the viewer URL for the person, not the agent
  };
  // HTTP 402 handling (x402, pay per crawl). Without it memora_pay only explains that payments are off.
  payments?: PaymentService;
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'memora_webmcp',
    description: 'Use the tools a web page exposes through WebMCP (window.toolManager / document.modelContext) instead of clicking through its UI. action "list" returns each tool with its description, input schema and annotations; action "call" runs one with JSON args and returns its JSON result. Prefer this over DOM actions when the page offers a matching tool.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'call'] },
        name: { type: 'string', description: 'Tool name (call)' },
        args: { type: 'object', description: 'Tool input matching its inputSchema (call)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memora_vault_fill',
    description: 'Type a stored credential (password, username, API token...) into a field without ever seeing it. "ref" names the secret (env:NAME, file:entry/field, op://vault/item/field, bw:item/field); omit "ref" to list the references available. With totp:true the ref must hold a TOTP seed and the current one-time code is typed instead. The output never contains the value.',
    inputSchema: {
      type: 'object',
      properties: {
        actionId: { type: 'string', description: 'Field to fill (@id from the snapshot or a CSS selector)' },
        ref: { type: 'string', description: 'Secret reference' },
        totp: { type: 'boolean', description: 'Treat the secret as a TOTP seed and fill the current code' },
      },
    },
  },
  {
    name: 'memora_totp',
    description: 'Fill the current TOTP (authenticator app) code for a stored seed into a field. "ref" names the seed (base32 or otpauth:// URI) in the credential vault. The code itself is never returned.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        actionId: { type: 'string', description: 'Field to fill' },
      },
      required: ['ref'],
    },
  },
  {
    name: 'memora_otp',
    description: 'Wait for a one-time code sent by email or SMS to the configured inbox and type it into a field. Optional "from" (sender substring or /regex/) and "pattern" (regex, first group is the code). The code is never returned.',
    inputSchema: {
      type: 'object',
      properties: {
        actionId: { type: 'string', description: 'Field to fill' },
        from: { type: 'string' },
        pattern: { type: 'string' },
        timeoutSec: { type: 'number', description: 'How long to wait (default 120)' },
      },
      required: ['actionId'],
    },
  },
  {
    name: 'memora_passkey',
    description: 'Chrome only. "enable" attaches a virtual passkey authenticator (CTAP2 platform authenticator with resident keys and user verification) to the current tab so the site can register and use passkeys; "list" shows the passkeys it holds (ids and sites only); "remove" detaches it and discards its passkeys.',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['enable', 'list', 'remove'] } },
      required: ['action'],
    },
  },
  {
    name: 'memora_live',
    description: 'Live view for a person to watch this browser session: "start" opens a token-protected viewer on 127.0.0.1 (with takeover:true the person can also click and type into the page; Chrome only), "status" reports viewers and the current frame (snapshot:true saves it under .orbis/live/), "stop" closes it.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'status'] },
        takeover: { type: 'boolean' },
        snapshot: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memora_record_video',
    description: 'Record the session as video. "start" begins capturing frames; "stop" writes an MP4 (when ffmpeg is installed) or a self-contained HTML replay under .orbis/video/ and returns its path.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop'] },
        name: { type: 'string', description: 'Recording folder name (start)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memora_pay',
    description: 'Handle "HTTP 402 Payment Required" (x402 or Cloudflare pay per crawl). "quote" shows what the site asks for and whether the payment policy allows it; "pay" pays the allowed (cheapest) option, or "option" by number, after a person approves it, and returns the unlocked content. url defaults to the current page.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['quote', 'pay'] },
        url: { type: 'string' },
        option: { type: 'number', description: 'Option number from quote (pay)' },
      },
      required: ['action'],
    },
  },
];

function formatTools(tools: WebMCPTool[]): string {
  if (!tools.length) return 'This page registers no WebMCP tools.';
  return tools.map((t) => {
    const flags: string[] = [];
    if (webmcpCallIsReadOnly(t)) flags.push('read-only');
    if (t.annotations?.consequentialHint || t.annotations?.destructiveHint) flags.push('consequential');
    if (t.annotations?.untrustedContentHint) flags.push('untrusted output');
    return [
      `- ${t.name}${t.title ? ` (${t.title})` : ''}${flags.length ? ` [${flags.join(', ')}]` : ''}`,
      `  ${t.description}`,
      `  input: ${JSON.stringify(t.inputSchema ?? {})}`,
    ].join('\n');
  }).join('\n');
}

// Hook 5c: quote / pay through the engine's tab (its cookies, proxy, firewall and Web Bot Auth signing)
// rather than a bare Node fetch, when the engine has requestWithHeaders
function engineRequester(ctx: ToolContext): HttpRequester | undefined {
  const engine = ctx.engine as any;
  if (typeof engine.requestWithHeaders !== 'function') return undefined;
  return (url, init) => engine.requestWithHeaders(url, init.headers);
}

export function createPhase3Tools(config: Phase3Config = {}): ToolModule {
  const disabled = new Set(config.disable || []);
  const tools = TOOLS.filter((t) => !disabled.has(t.name));
  // Tool annotations per page URL, so classify() of a call doesn't re-list on every call
  const annotationCache = new Map<string, WebMCPTool[]>();
  const redactor = config.vault?.redactor ?? new SecretRedactor();
  const passkeys = new PasskeyManager();
  const pageProvider = config.pageProvider ?? defaultPageProvider;

  let hub: FrameHub | null = null;
  let live: LiveViewServer | null = null;
  let recorder: VideoRecorder | null = null;

  // One frame source shared by the live view and the recorder: CDP screencast on Chrome, screenshots otherwise
  let hubEngine: unknown = null;
  async function frameHub(ctx: ToolContext): Promise<FrameHub> {
    // --engine auto may have moved the session to the other engine since the idle hub was made
    if (hub && hubEngine !== ctx.engine && !live && !recorder?.recording) { await hub.stop().catch(() => {}); hub = null; }
    if (hub) return hub;
    hubEngine = ctx.engine;
    const page = await Promise.resolve(pageProvider(ctx.engine)).catch(() => null);
    const source = page && typeof (page as any).context === 'function'
      ? new ScreencastSource(page, { quality: config.live?.quality })
      : new ScreenshotPollingSource(ctx.engine as any, { intervalMs: config.live?.intervalMs, quality: config.live?.quality });
    hub = new FrameHub(source);
    return hub;
  }

  async function releaseHub(): Promise<void> {
    if (!live && !recorder?.recording && hub) { await hub.stop(); hub = null; }
  }

  function needVault(): CredentialVault {
    if (!config.vault) throw new Error('No credential vault is configured (see docs/PHASE3_INTEGRATION.md, credential vault)');
    return config.vault;
  }

  async function originOf(ctx: ToolContext): Promise<string | undefined> {
    try { return new URL(await ctx.currentUrl()).origin; } catch { return undefined; }
  }

  // Types a secret into the page. Prefers the engine's fillSecret hook, which keeps the value out of
  // Flight Recorder traces; act('fill') is the fallback until that hook exists.
  async function fillSecret(ctx: ToolContext, target: string, value: string, origin?: string): Promise<void> {
    if (typeof target !== 'string' || !target) throw new Error('actionId is required');
    const engine = ctx.engine as any;
    try {
      // The engine re-checks `origin` against the field's own document (iframes, a page that navigated)
      if (typeof engine.fillSecret === 'function') await engine.fillSecret(target, value, origin);
      else await ctx.engine.act(target, 'fill', value);
    } catch (e) {
      throw redactor.error(e);
    }
  }

  async function totpCode(ref: string, origin: string | undefined) {
    const seed = await needVault().resolve(ref, origin);
    const p = parseTotpSeed(seed);
    const r = totp(p);
    redactor.add(r.code);
    return { ...r, digits: p.digits ?? 6, period: p.period ?? 30 };
  }

  async function webmcpTools(ctx: ToolContext, refresh = false): Promise<WebMCPTool[]> {
    const url = await ctx.currentUrl();
    if (!refresh && annotationCache.has(url)) return annotationCache.get(url)!;
    const list = await listWebMCPTools(ctx.engine);
    annotationCache.clear();
    annotationCache.set(url, list);
    return list;
  }

  async function dispatch(tool: string, args: any, ctx: ToolContext): Promise<string> {
    if (disabled.has(tool)) throw new Error(`${tool} is disabled`);
    switch (tool) {
      case 'memora_webmcp': {
        if (args?.action === 'list') return formatTools(await webmcpTools(ctx, true));
        if (args?.action === 'call') {
          const r = await callWebMCPTool(ctx.engine, String(args.name ?? ''), args.args ?? {});
          return `WebMCP ${r.name} returned:\n${typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2)}`;
        }
        throw new Error('memora_webmcp action must be "list" or "call"');
      }

      case 'memora_vault_fill': {
        const vault = needVault();
        if (!args?.ref) {
          const refs = await vault.list();
          if (!refs.length) return `No listable secrets. Configured providers: ${vault.schemes().join(', ') || 'none'}.`;
          const lines = await Promise.all(refs.map(async (r) => {
            const o = await vault.allowedOrigins(r).catch(() => undefined);
            return `- ${r}${o ? ` (origins: ${o.join(', ')})` : ''}`;
          }));
          return `Secret references:\n${lines.join('\n')}`;
        }
        const origin = await originOf(ctx);
        if (args.totp) {
          const c = await totpCode(String(args.ref), origin);
          await fillSecret(ctx, String(args.actionId ?? ''), c.code, origin);
          return `Filled ${MASK} (TOTP from ${args.ref}, valid ${c.remainingSec}s) into ${args.actionId}`;
        }
        const value = await vault.resolve(String(args.ref), origin);
        await fillSecret(ctx, String(args.actionId ?? ''), value, origin);
        return `Filled ${MASK} (${args.ref}) into ${args.actionId}`;
      }

      case 'memora_totp': {
        const totpOrigin = await originOf(ctx);
        const c = await totpCode(String(args?.ref ?? ''), totpOrigin);
        if (!args?.actionId) return `TOTP for ${args.ref}: ${c.digits} digits, ${c.period}s period, current code valid ${c.remainingSec}s more. Pass actionId to fill it.`;
        await fillSecret(ctx, String(args.actionId), c.code, totpOrigin);
        return `Filled ${MASK} (TOTP from ${args.ref}, valid ${c.remainingSec}s) into ${args.actionId}`;
      }

      case 'memora_otp': {
        if (!config.otpInbox) throw new Error('No OTP inbox is configured (see docs/PHASE3_INTEGRATION.md, OTP inbox)');
        const timeoutMs = Math.max(1, Number(args?.timeoutSec ?? 120)) * 1000;
        let r;
        try {
          r = await config.otpInbox.waitForCode({ from: args?.from, pattern: args?.pattern, timeoutMs });
        } catch (e) { throw redactor.error(e); }
        redactor.add(r.code);
        // At least the field must be in the page itself, not in an iframe from another site
        await fillSecret(ctx, String(args?.actionId ?? ''), r.code, await originOf(ctx));
        return `Filled ${MASK} (${r.code.length}-character code${r.from ? ` from ${redactor.redact(r.from)}` : ''}) into ${args.actionId}`;
      }

      case 'memora_passkey': {
        const action = args?.action;
        if (action === 'enable') {
          const page = await activePage(ctx.engine, pageProvider);
          await passkeys.enable(page, config.passkeyOptions);
          return 'Virtual passkey authenticator attached to the current tab (CTAP2, internal transport, resident keys, user verification). Passkey prompts on this tab are answered automatically.';
        }
        if (action === 'list') {
          if (!passkeys.enabled) return 'No virtual authenticator is attached. Use action "enable" first.';
          const list = await passkeys.list();
          if (!list.length) return 'The virtual authenticator holds no passkeys yet.';
          return list.map((p) => `- ${p.rpId ?? '(unknown site)'} id=${p.credentialId}${p.resident ? ' (discoverable)' : ''} uses=${p.signCount}`).join('\n');
        }
        if (action === 'remove') return (await passkeys.remove()) ? 'Virtual authenticator removed; its passkeys are gone.' : 'No virtual authenticator was attached.';
        throw new Error('memora_passkey action must be "enable", "list" or "remove"');
      }

      case 'memora_live': {
        const action = args?.action;
        if (action === 'start') {
          if (live) return `Live view already running: ${live.url}`;
          const h = await frameHub(ctx);
          const wantTakeover = !!(args?.takeover ?? config.live?.takeover);
          live = new LiveViewServer(h, {
            port: config.live?.port, takeover: wantTakeover,
            status: async () => ({ url: await ctx.currentUrl().catch(() => '') }),
          });
          try { await live.start(); } catch (e) { live = null; await releaseHub(); throw e; }
          config.live?.onUrl?.(live.url);
          ctx.log(`[live] viewer at ${live.url}`);
          return [
            `Live view running (${h.source.kind === 'screencast' ? 'Chrome screencast' : `screenshots every ${config.live?.intervalMs ?? 1000}ms`}). Open this on this machine:`,
            live.url,
            wantTakeover && !live.takeover ? 'Take-over needs the Chrome engine; this view is watch-only.' : live.takeover ? 'Take-over is on: the person can click and type into the page.' : 'View only.',
          ].join('\n');
        }
        if (action === 'status') {
          const latest = hub?.latest;
          let saved = '';
          if (args?.snapshot) {
            if (!latest) throw new Error('No frame captured yet');
            saved = writeNew(resolveOutputFile(undefined, 'live', `frame-${new Date().toISOString().replace(/[:.]/g, '-')}`, '.jpg'), latest.data);
          }
          if (!live) return `Live view is not running.${saved ? ` Saved frame: ${saved}` : ''}`;
          return [
            `Live view: ${live.url}`,
            `viewers: ${live.viewers}, take-over: ${live.takeover ? 'on' : 'off'}, input events: ${live.inputEvents}`,
            latest ? `last frame: ${new Date(latest.timestamp).toISOString()}${latest.width ? ` (${latest.width}x${latest.height})` : ''}` : 'no frame yet',
            ...(saved ? [`saved frame: ${saved}`] : []),
          ].join('\n');
        }
        if (action === 'stop') {
          if (!live) return 'Live view is not running.';
          await live.stop();
          live = null;
          await releaseHub();
          return 'Live view stopped.';
        }
        throw new Error('memora_live action must be "start", "stop" or "status"');
      }

      case 'memora_record_video': {
        if (args?.action === 'start') {
          if (recorder?.recording) return `Already recording into ${recorder.dir}`;
          recorder = new VideoRecorder(await frameHub(ctx), { name: args?.name, ffmpeg: config.live?.ffmpeg });
          const dir = await recorder.start();
          return `Recording into ${dir}`;
        }
        if (args?.action === 'stop') {
          if (!recorder?.recording) return 'Not recording.';
          const r = await recorder.stop();
          recorder = null;
          await releaseHub();
          if (!r.frames) return `Recording stopped; no frames were captured (${r.dir}).`;
          const out = r.video ?? r.replay;
          return `Recording stopped: ${r.frames} frames, ${(r.durationMs / 1000).toFixed(1)}s.\n${r.video ? 'Video' : 'HTML replay'}: ${out}${r.ffmpegError ? `\n(ffmpeg failed, wrote the HTML replay instead: ${r.ffmpegError.split('\n')[0]})` : ''}`;
        }
        throw new Error('memora_record_video action must be "start" or "stop"');
      }

      case 'memora_pay': {
        const svc = config.payments;
        if (!svc) throw new Error('Payments are not configured in Orbis (no payment policy); the page requires payment and cannot be unlocked here.');
        const url = String(args?.url || (await ctx.currentUrl()));
        const request = engineRequester(ctx);
        if (args?.action === 'quote') {
          const q = await svc.quote(url, { request });
          if (!q.required) return `${url} does not ask for payment (HTTP ${q.response?.status ?? 'status unknown'}).`;
          const pr = q.required;
          const lines = [`${url} requires payment (HTTP 402${pr.x402 ? `, x402 v${pr.x402.x402Version}` : ''}${pr.crawler ? ', pay per crawl' : ''}).`];
          if (pr.x402?.resource?.description) lines.push(`Resource: ${pr.x402.resource.description}`);
          if (pr.x402?.error) lines.push(`Server says: ${pr.x402.error}`);
          if (pr.crawlerError) lines.push(`crawler-error: ${pr.crawlerError}`);
          for (const v of q.decision!.verdicts) lines.push(`#${v.option.index} ${v.option.display} — ${v.allowed ? 'allowed by policy' : `not allowed: ${v.reasons.join('; ')}`}`);
          lines.push(q.decision!.chosen ? `"pay" would use #${q.decision!.chosen.index} after a person approves it.` : 'No option is allowed by the payment policy.');
          return lines.join('\n');
        }
        if (args?.action === 'pay') {
          // The person approves through the server's confirmation channel (MCP elicitation) unless the
          // PaymentService was built with its own approver
          const approve = ctx.confirm
            ? (q: { summary: string; url: string; payee: string }) => ctx.confirm!({ summary: q.summary, tool: 'memora_pay', capability: 'submit', url: q.url, target: q.payee })
            : undefined;
          const r = await svc.pay(url, args?.option !== undefined ? Number(args.option) : undefined, { request, approve });
          // Through the engine the unlocked page is in the tab: return it as the page reads, not raw bytes
          const content = request && r.status < 400 ? await ctx.engine.getMarkdown().catch(() => r.body) : r.body;
          const s = r.settlement;
          const settled = s ? (s.protocol === 'x402' ? `settlement: ${s.success ? 'success' : `failed (${s.errorReason ?? 'unknown'})`}${s.transaction ? ` tx ${s.transaction}` : ''}` : `charged: ${s.charged ? `${s.charged.currency} ${s.charged.amount}` : 'unknown'}`) : 'no settlement header';
          return [`Paid ${r.option.display}${r.test ? ' [test signer: no real funds moved]' : ''}; HTTP ${r.status}; ${settled}${r.receipt ? `; receipt ${r.receipt}` : ''}.${request ? ' The unlocked page is loaded in the current tab.' : ''}`, '', content].join('\n');
        }
        throw new Error('memora_pay action must be "quote" or "pay"');
      }
    }
    throw new Error(`Unknown tool ${tool}`);
  }

  return {
    name: 'phase3',
    tools,
    // The WebMCP shim before page scripts, so sites that feature-detect at load register their tools
    initScripts: disabled.has('memora_webmcp') ? [] : [WEBMCP_SHIM_SOURCE],

    // A WebMCP call hands its arguments to the page's own code: they go to the page's site
    async flowSink(tool: string, args: any, ctx: ToolContext) {
      if (tool !== 'memora_webmcp' || args?.action !== 'call' || !args?.args || typeof args.args !== 'object') return null;
      const values: string[] = [];
      const walk = (v: unknown, depth: number) => {
        if (depth > 6) return;
        if (typeof v === 'string') values.push(v);
        else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
        else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk(x, depth + 1));
      };
      walk(args.args, 0);
      return values.length ? { url: await ctx.currentUrl().catch(() => undefined), values } : null;
    },

    async classify(tool: string, args: any, ctx: ToolContext): Promise<ToolClassification> {
      const url = await ctx.currentUrl().catch(() => undefined);
      switch (tool) {
        case 'memora_webmcp': {
          if (args?.action !== 'call') return { capability: 'read', url };
          // Annotations are the site's own claim; anything not declared read-only may change state
          const list = await webmcpTools(ctx, true).catch(() => [] as WebMCPTool[]);
          const t = list.find((x) => x.name === args?.name);
          return { capability: webmcpCallIsReadOnly(t) ? 'interact' : 'submit', url, target: `webmcp:${String(args?.name ?? '')}` };
        }
        // Typing a stored credential is an interaction that also uses credentials (session capability)
        case 'memora_vault_fill':
          if (!args?.ref || !args?.actionId) return { capability: 'read', url };
          return { capability: 'interact', url, target: String(args.actionId), also: [{ capability: 'session', url, target: String(args.ref) }] };
        case 'memora_totp':
          if (!args?.actionId) return { capability: 'session', url, target: String(args?.ref ?? '') };
          return { capability: 'interact', url, target: String(args.actionId), also: [{ capability: 'session', url, target: String(args?.ref ?? '') }] };
        case 'memora_otp':
          return { capability: 'interact', url, target: String(args?.actionId ?? ''), also: [{ capability: 'session', url, target: 'otp-inbox' }] };
        case 'memora_passkey':
          return args?.action === 'list' ? { capability: 'read', url } : { capability: 'session', url, target: 'webauthn' };
        // Watching is read-only for the agent; take-over hands the page to a person, which is interaction
        case 'memora_live':
          if (args?.action === 'start' && (args?.takeover ?? config.live?.takeover)) return { capability: 'read', url, also: [{ capability: 'interact', url, target: 'live-takeover' }] };
          if (args?.action === 'status' && args?.snapshot) return { capability: 'download', url, target: 'live/' };
          return { capability: 'read', url };
        // Paying is a submission, plus a second gate that names the amount and payee for the person approving
        case 'memora_pay': {
          const target = String(args?.url || url || '');
          if (args?.action !== 'pay') return { capability: 'read', url: target };
          // Only what is already known (a quote or an observed 402): classifying must not send requests
          let what = `payment for ${target}`;
          const q = config.payments?.peek(target);
          const o = args?.option !== undefined ? q?.required.options.find((x) => x.index === Number(args.option)) : q?.decision.chosen;
          if (o) what = `pay ${o.display}`;
          return { capability: 'submit', url: target, target: 'memora_pay', also: [{ capability: 'submit', url: target, target: what }] };
        }
        // Writes files, like memora_pdf
        case 'memora_record_video':
          return args?.action === 'start' ? { capability: 'download', url, target: 'video/' } : { capability: 'read', url };
      }
      throw new Error(`Unknown tool ${tool}`);
    },

    // Secrets resolved in this process are scrubbed from every output and error, whatever produced them
    async call(tool: string, args: any, ctx: ToolContext): Promise<string> {
      try {
        return redactor.redact(await dispatch(tool, args, ctx));
      } catch (e) {
        throw redactor.error(e);
      }
    },

    changesPage(tool: string, args: any): boolean {
      if (tool === 'memora_webmcp') return args?.action === 'call';
      if (tool === 'memora_vault_fill') return !!(args?.ref && args?.actionId);
      if (tool === 'memora_totp') return !!args?.actionId;
      return tool === 'memora_otp';
    },

    returnsPageContent(tool: string, _args: any): boolean {
      return tool === 'memora_webmcp' || tool === 'memora_pay';
    },

    async close(): Promise<void> {
      annotationCache.clear();
      await passkeys.remove().catch(() => {});
      if (recorder?.recording) await recorder.stop().catch(() => {});
      recorder = null;
      await live?.stop().catch(() => {});
      live = null;
      await hub?.stop().catch(() => {});
      hub = null;
    },
  };
}

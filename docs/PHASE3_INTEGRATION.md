# Phase 3 integration hooks

Phase 3 code lives in `src/auth/`, `src/webmcp/`, `src/live/`, `src/payments/` and `src/mcp/phase3-tools.ts`.
It only uses the public engine surface. Everything below is a hook that has to be added in files owned by
other work (engines, fetcher, server, CLI). Each hook is optional: without it the Phase 3 code falls back to
the behaviour described under "Without the hook".

**Status (2026-12-19): every hook below is wired.** Where the code differs from the snippets:
1a `src/network/fetcher.ts` `signRequest()` (request/pageFetch, every hop) · 1b `ChromeEngine.interceptRequests()`
(per-tab CDP Fetch, every hop) plus `routeAgent()` (Playwright route: out-of-process iframes, popups; main-frame
requests are left to Fetch because Playwright re-applies route headers to redirect hops) · 1c `src/cli/phase3-options.ts`
`applyWebBotAuth()` (all server modes) · 2 `EngineAgentAPI.addInitScript` (native: run when a document's JS context is
created, iframes share the list; Chrome: context init script, per tab over `--cdp-url`); modules declare
`ToolModule.initScripts` and `MCPServer` installs them in every engine it starts · 3a `buildPhase3Module()` ·
3b `fillSecret()` on both engines (also redacts the value from the network log, HAR, traces and all tool output) ·
3c `ChromeEngine.getActivePage()` · 4 `live.onUrl` → stderr · 5a payments approve through `ToolContext.confirm`
(the server's confirmation channel), not a CLI-built approver · 5b `NetworkOptions.onResponse` (native fetcher,
Chrome `attachPage`) · 5c `requestWithHeaders()` on both engines, used per call by `memora_pay`.

<!-- sections are appended per item -->

## 1. Web Bot Auth request signing

Spec: draft-ietf-webbotauth-httpsig-protocol-01 (29 Oct 2026, IETF webbotauth WG) on RFC 9421. All three
Ed25519 vectors in its Appendix E.2 (request, legacy request, signed directory) reproduce byte for byte in
`tests/test-phase3-webbotauth.ts`.

API (`src/auth/web-bot-auth.ts`):

```ts
import { createRequestSigner } from '../auth/web-bot-auth.js';
const sign = createRequestSigner({
  keys: { env: 'ORBIS_WBA_KEY' },                 // or { file }, { pem }, { jwk }, a KeyRing; default ORBIS_WBA_KEY / ORBIS_WBA_KEY_FILE, else a fresh key
  signatureAgent: 'https://bots.example.com/.well-known/http-message-signatures-directory',
  extraComponents: ['@method', '@path'],            // optional narrowing
});
const add: Record<string, string> = sign({ method, url, headers }); // Signature-Agent, Signature-Input, Signature
```

The price headers `crawler-exact-price` / `crawler-max-price` are covered automatically when present (Cloudflare
requires that), so sign **after** all other headers are final.

### Hook 1a: native fetcher (`src/network/fetcher.ts`)

Add a signer option and call it after the interceptor may have rewritten the request, right before
`undiciFetch`, on every hop (each redirect hop has its own authority):

```ts
// FetcherOptions (or NetworkOptions)
requestSigner?: (req: { method: string; url: string; headers: Record<string, string> }) => Record<string, string>;

// in request(), just before `const resp = await undiciFetch(currentUrl, {`
if (this.options.requestSigner) {
  for (const k of Object.keys(headers)) if (/^signature(-input|-agent)?$/i.test(k)) delete headers[k];
  Object.assign(headers, this.options.requestSigner({ method, url: currentUrl, headers }));
}
```

Do the same in `fetchResource()` and `pageFetch()` (subresources and page `fetch()`), with the final header
object each sends.

### Hook 1b: Chrome (`src/engine/chrome-engine.ts`)

Chrome sets its own headers, so the signature has to be added where requests are paused. In
`interceptRequests()` replace the final `Fetch.continueRequest` with:

```ts
if (this.network.requestSigner) {
  const headers: Record<string, string> = { ...e.request.headers };
  const add = this.network.requestSigner({ method: e.request.method, url, headers });
  await cdp.send('Fetch.continueRequest', {
    requestId: e.requestId,
    headers: Object.entries({ ...headers, ...add }).map(([name, value]) => ({ name, value: String(value) })),
  });
} else {
  await cdp.send('Fetch.continueRequest', { requestId: e.requestId });
}
```

`interceptRequests()` currently runs only when the firewall/robots need it; call it whenever
`network.requestSigner` is set as well. (`Fetch.continueRequest` with `headers` replaces the header list,
which is why the original headers are merged in.)

### Hook 1c: CLI flags (`src/cli/index.ts`)

```ts
// --wba-key <file> | env ORBIS_WBA_KEY, --wba-agent <https url>, --wba-serve <port>
import { createRequestSigner, createDirectoryHandler } from '../auth/web-bot-auth.js';
const signer = opts.wbaAgent || process.env.ORBIS_WBA_KEY || opts.wbaKey
  ? createRequestSigner({ keys: opts.wbaKey ? { file: opts.wbaKey } : undefined, signatureAgent: opts.wbaAgent })
  : undefined;
network.requestSigner = signer;
if (opts.wbaServe && signer) {
  const handler = createDirectoryHandler(signer.keyRing);
  http.createServer((q, r) => { if (!handler(q, r)) r.writeHead(404).end(); }).listen(Number(opts.wbaServe));
}
```

The directory must be reachable over https at the `signatureAgent` URL in production; put the handler behind
the TLS front end that serves that host. Key rotation: `signer.keyRing.add(generateSigningKey({ notBefore, expiresAt }))`.

Without the hook: requests are unsigned; `createRequestSigner` / `verifyMessage` / the directory handler are
usable from code.

## 2. WebMCP

Spec: W3C Web Machine Learning CG "WebMCP" Draft Community Group Report, 18 Dec 2026
(https://webmachinelearning.github.io/webmcp/). Sites register with `window.toolManager.registerTool({ name,
naturalLanguageProperties: { title, description, inputSchema, outputSchema, annotations }, execute }, { signal })`;
agents read `document.modelContext.getTools()` and call `Tool.execute(input)` (resolves to a JSON string).
Annotations: `readOnlyHint`, `untrustedContentHint`, `consequentialHint`, `debugging`. The shim
(`src/webmcp/shim.ts`) also accepts the explainer-era `navigator.modelContext.registerTool / provideContext`
shape (flat `{ name, description, inputSchema, execute, annotations }`, incl. `destructiveHint`) into the same
registry. Note: the gap analysis says `document.modelContext` for registration; in the current report
registration is on `window.toolManager` and `document.modelContext` is the consumer side.

Firewall: `memora_webmcp list` → `read`; `call` → `interact` only when the tool is annotated
`readOnlyHint: true` and not `consequentialHint`/`destructiveHint`; otherwise (or unknown tool) `submit`.

### Hook 2: init script in both engines

The shim must run before page scripts so feature-detecting sites register their tools at load. Without it the
shim is injected on first `memora_webmcp` use, which only catches sites that register later (SPA route
changes, `toolchange`-driven code), not ones that feature-detect once at load.

Add to `EngineAgentAPI` (`src/engine/agent-api.ts`):

```ts
// Source evaluated in every new document before its own scripts (all tabs, all navigations)
addInitScript?(source: string): Promise<void>;
```

Chrome (`src/engine/chrome-engine.ts`):

```ts
private initScripts: string[] = [];
public async addInitScript(source: string): Promise<void> {
  this.initScripts.push(source);
  if (this.context) await this.context.addInitScript({ content: source });
}
// and right after the BrowserContext is created/attached (launch, persistent and cdp modes):
for (const s of this.initScripts) await ctx.addInitScript({ content: s });
```

Native (`src/engine/page.ts`, `loadDocumentWithScripts`), right after `const sandbox = this.sandbox;` and before
the first `executeScriptElements` (store the list on the page; the adapter forwards `addInitScript` to every
page/tab it creates):

```ts
for (const s of this.initScripts) {
  try { sandbox.evaluateRaw(s, 5000); } catch (e: any) { sandbox.log('error', [`init script failed: ${e?.message || e}`]); }
}
```

Wiring (CLI/server startup, when the Phase 3 module is registered):

```ts
import { WEBMCP_SHIM_SOURCE } from '../webmcp/shim.js';
await engine.addInitScript?.(WEBMCP_SHIM_SOURCE);
```

## 3. Login helpers (TOTP, credential vault, OTP inbox, passkeys)

Specs: RFC 4226 (HOTP) and RFC 6238 (TOTP); all Appendix vectors pass. CDP `WebAuthn` domain
(`enable`, `addVirtualAuthenticator` with `protocol: 'ctap2'`, `ctap2Version: 'ctap2_1'`, `transport: 'internal'`,
`hasResidentKey`, `hasUserVerification`, `isUserVerified`, `automaticPresenceSimulation`, `getCredentials`,
`removeVirtualAuthenticator`).

### Credential vault vs. the existing `memora_vault`

`memora_vault` (server.ts, `src/vault/SessionVault`) stores whole browser sessions (cookies/storage) and is left
as is. Login secrets are a different thing: the agent names them by reference and never sees them, so they live in
`src/auth/credentials.ts` (`CredentialVault`) and are used through `memora_vault_fill` / `memora_totp` /
`memora_otp`. Suggested addition to the `memora_vault` description so agents find the new tools:
"To type a stored password or one-time code into a login form, use memora_vault_fill / memora_totp / memora_otp."

References: `env:NAME` (only `ORBIS_SECRET_NAME`), `file:entry/field` (scrypt N=2^15,r=8,p=1 → AES-256-GCM file,
passphrase from `ORBIS_CREDENTIALS_PASSPHRASE`), `op://vault/item/field` (1Password `op read`), `bw:item/field`
(Bitwarden `bw get <field> <item>`). Command providers exist only when configured. Every secret is bound to origins
(file entries carry `origins`; others via `bindings`); an unbound ref is refused unless `requireBinding: false`.

### Hook 3a: CLI / server wiring (`src/cli/index.ts`)

```ts
import path from 'node:path';
import { outputRoot } from '../engine/output-paths.js';
import { CredentialVault, EnvCredentialProvider, EncryptedFileCredentialProvider, onePasswordProvider, bitwardenProvider } from '../auth/credentials.js';
import { FileOtpInbox, HttpOtpInbox } from '../auth/otp-inbox.js';
import { createPhase3Tools } from '../mcp/phase3-tools.js';

const providers = [
  new EnvCredentialProvider(),                                                   // ORBIS_SECRET_*
  new EncryptedFileCredentialProvider(opts.credentials || path.join(outputRoot(), 'credentials.json')),
  ...(opts.onePassword ? [onePasswordProvider()] : []),                          // --1password
  ...(opts.bitwarden ? [bitwardenProvider({ env: process.env.BW_SESSION ? { BW_SESSION: process.env.BW_SESSION } : undefined })] : []), // --bitwarden
];
const vault = new CredentialVault({ providers, bindings: opts.secretBindings /* JSON: { "env:GITHUB_*": ["https://github.com"] } */ });
const otpInbox = opts.otpUrl ? new HttpOtpInbox({ url: opts.otpUrl, headers: opts.otpAuth ? { Authorization: opts.otpAuth } : undefined })
  : opts.otpFile ? new FileOtpInbox({ file: opts.otpFile }) : undefined;
server.registerToolModule(createPhase3Tools({ vault, otpInbox, /* payments, live: see §4–5 */ }));
```

A small `orbis credentials set <entry> --origin https://site --field password` subcommand should call
`EncryptedFileCredentialProvider.set(entry, { fields, origins })` reading the value from a hidden TTY prompt (never
from argv, which ends up in shell history).

### Hook 3b: `fillSecret` on both engines (keeps secrets out of Flight Recorder traces)

Without it the module falls back to `engine.act(target, 'fill', value)`. Both engines already mask
`type="password"` fields in traces, but usernames, TOTP/OTP fields and API-token fields would be recorded in clear
when a Flight Recorder session is active, and the native failure hook may pass the value to the Chrome retry.

Add to `EngineAgentAPI`:

```ts
// Same as act(target, 'fill', value), but the value is never recorded, logged, PII-scanned or retried elsewhere
fillSecret?(target: string, value: string): Promise<ActResult>;
```

Chrome (`chrome-engine.ts`): implement as `act()` with `traced = '••••'` and no `traceValue(text)`; same failure
handling. Native (`native-adapter.ts`): `act()` path with `traced = '••••'` and the failure hook skipped (or called
with the value replaced).

### Hook 3c: Chrome page accessor (passkeys, live view, input forwarding)

`ChromeEngine` has no public page accessor. Add:

```ts
// The active tab's Playwright page (null before the first navigation)
public getActivePage(): Page | null { return this.page; }
```

`src/live/chrome-page.ts` calls `engine.getActivePage()` when present; tests simulate it with
`pageProvider: (e) => e.page`. A virtual authenticator belongs to one tab: after `newTab()/switchTab()` the agent
calls `memora_passkey enable` again.

Firewall classes: `memora_vault_fill`/`memora_totp`/`memora_otp` → `interact` on the field + `also: session`
(credential use; `confirm` under the standard preset). Listing refs → `read`. `memora_passkey enable/remove` →
`session`, `list` → `read`.

## 4. Live view and video recording

`src/live/`: `ScreencastSource` (CDP `Page.startScreencast` JPEG frames, each acked with
`Page.screencastFrameAck`), `ScreenshotPollingSource` (native engine: `engine.screenshot({ format: 'jpeg' })`
every `intervalMs`, identical frames skipped), `FrameHub` (one source shared by viewer and recorder),
`LiveViewServer` (`node:http` on 127.0.0.1 only, random 32-byte base64url token in `?token=` or
`Authorization: Bearer`, Host header must be 127.0.0.1/localhost/[::1] with the bound port against DNS rebinding,
MJPEG at `/stream`, `/frame.jpg`, `/status`, `POST /input` with JSON only, forwarded as CDP
`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` when take-over is on), `VideoRecorder` (frames to
`<output root>/video/<name>/frame-NNNNNN.jpg` via `writeNew`; on stop an MP4 through `ffmpeg` (ffconcat with real
per-frame durations, `-n` so nothing is overwritten) when `ffmpeg` (or `ORBIS_FFMPEG`) runs, else a self-contained
`replay.html`). `memora_live status snapshot:true` saves the current frame under `<output root>/live/`.

Chrome needs Hook 3c (`getActivePage()`); without it the module falls back to screenshot polling on Chrome too
(watch-only, no take-over).

Firewall classes: `memora_live start/stop/status` → `read` (`start` with take-over adds `also: interact`);
`status snapshot:true` and `memora_record_video start` → `download` (they write files, like `memora_pdf`);
`memora_record_video stop` → `read`.

### Hook 4: print the viewer URL for the person

The viewer URL (with token) is returned to the agent and logged through `ctx.log`. To show it to the person
running Orbis instead, pass `live: { onUrl: (u) => process.stderr.write(`[orbis] live view: ${u}\n`) }` to
`createPhase3Tools`. CLI flags worth adding: `--live-port <n>`, `--live-takeover`, `--ffmpeg <path>`.

## 5. x402, pay per crawl and AP2 mandates

Specs: coinbase/x402 `specs/x402-specification-v2.md` + `specs/transports-v2/http.md` (v2: base64
`PAYMENT-REQUIRED` response header, `PAYMENT-SIGNATURE` request header, `PAYMENT-RESPONSE` settlement; CAIP-2
networks; `amount` in atomic units) with v1 fallback (`accepts` in the JSON body, `maxAmountRequired`, `X-PAYMENT`,
`X-PAYMENT-RESPONSE`). Cloudflare pay per crawl: `crawler-price` on the 402, `crawler-exact-price` /
`crawler-max-price` on the request (one per request, covered by the Web Bot Auth signature since the
2025-12-10 change), `crawler-charged` on the 200, `crawler-error` codes. AP2: `IntentMandate` per
`code/sdk/python/ap2/models/mandate.py` and `OpenPaymentMandate` (`vct: mandate.payment.open.1`, constraints
`payment.allowed_payees`, `payment.amount_range`, `payment.budget`, `payment.agent_recurrence`,
`payment.execution_date`, `cnf`) per `code/sdk/python/ap2/sdk/generated/open_payment_mandate.py` in
google-agentic-commerce/AP2. AP2 delivers mandates as SD-JWT; `TestMandateSigner` issues a plain EdDSA JWS.

Safety: nothing is paid unless `PaymentPolicy.enabled` and a per-unit limit exists for the option (units:
`<network>/<asset>` in atomic units for x402, ISO currency in decimal for pay per crawl); payees, networks and
schemes can be allow-listed; per-day totals come from receipts in `<output root>/payments/<date>/`. Every `pay`
needs `approve()` to return true (no approver: refused), on top of the firewall (`submit` + `also: submit` naming
amount and payee). Only `FakePaymentSigner` exists: its x402 signatures verify against nothing, and it refuses to
send pay-per-crawl prices to anything but loopback hosts (a `crawler-exact-price` header is a real charge on a
real Cloudflare zone).

### Hook 5a: module registration with payments (`src/cli/index.ts`)

```ts
import { PaymentService } from '../payments/pay.js';
import { PaymentLedger } from '../payments/policy.js';
import { FakePaymentSigner } from '../payments/signer.js';

// --payment-policy <file.json>: { "enabled": true, "limits": { "USD": { "perRequest": "0.01", "perDay": "1" } }, "allowedNetworks": ["eip155:84532"] }
const payments = opts.paymentPolicy ? new PaymentService({
  policy: JSON.parse(fs.readFileSync(opts.paymentPolicy, 'utf8')),
  signer: new FakePaymentSigner(),            // a real wallet signer would be plugged in here by the user
  ledger: new PaymentLedger({ persist: true }),
  requestSigner: signer,                       // from Hook 1c, required for pay per crawl
  approve: async (r) => (await confirmHandler({ tool: 'memora_pay', capability: 'submit', url: r.url, summary: r.summary } as any)) === true,
}) : undefined;
server.registerToolModule(createPhase3Tools({ vault, otpInbox, payments, live: { onUrl } }));
```

`confirmHandler` is the server's own `ConfirmHandler` (MCP elicitation). The server does not expose it to modules
today; either export the one the CLI builds, or add `confirm?(summary: string): Promise<boolean>` to `ToolContext`
in a later revision of the tool-module contract (left unchanged here as instructed).

### Hook 5b: 402 observation in both engines

So `memora_pay quote` can use the response the agent already got instead of re-requesting it:

```ts
// NetworkOptions
onResponse?: (r: { url: string; status: number; headers: Record<string, string>; body?: string }) => void;
```

Native (`fetcher.ts`, in `request()` right after `respHeaders` is built for the final hop):
`if (resp.status === 402) this.options.onResponse?.({ url: currentUrl, status: 402, headers: respHeaders, body: <decoded body> });`
Chrome (`chrome-engine.ts`, `attachPage()`):
`page.on('response', async (r) => { if (r.status() === 402) this.network.onResponse?.({ url: r.url(), status: 402, headers: await r.allHeaders(), body: await r.text().catch(() => undefined) }); });`
Wire with `network.onResponse = (r) => payments?.observe(r)`.

### Hook 5c: paid request through the engine

Without it, `quote` (when nothing was observed) and `pay` use Node `fetch` (signed with Web Bot Auth when a
signer is set), so the page's cookies/proxy are not applied and the unlocked content is returned as tool output,
not loaded in the tab. With an engine method

```ts
// One request with extra headers (not applied to subresources), result loaded into the current tab
requestWithHeaders?(url: string, headers: Record<string, string>): Promise<{ url: string; status: number; headers: Record<string, string>; body: string }>;
```

pass `request: (url, init) => engine.requestWithHeaders(url, init.headers)` to `PaymentService`. Native:
`fetcher.request(url, { headers })` then render; Chrome: `page.route(url, (route) => route.continue({ headers: { ...route.request().headers(), ...headers } }), { times: 1 })` then `goto`.

## 6. Tests and package scripts

```
npx tsx tests/test-phase3-webbotauth.ts
npx tsx tests/test-phase3-webmcp.ts
npx tsx tests/test-phase3-login.ts
npx tsx tests/test-phase3-live.ts
npx tsx tests/test-phase3-payments.ts
npx tsx tests/test-phase3-mcp.ts        # module registered in the real MCPServer with the standard firewall
```

Suggested `package.json` scripts:

```json
"test:phase3": "tsx tests/test-phase3-webbotauth.ts && tsx tests/test-phase3-webmcp.ts && tsx tests/test-phase3-login.ts && tsx tests/test-phase3-live.ts && tsx tests/test-phase3-payments.ts && tsx tests/test-phase3-mcp.ts",
"test:phase3:wba": "tsx tests/test-phase3-webbotauth.ts",
"test:phase3:webmcp": "tsx tests/test-phase3-webmcp.ts",
"test:phase3:login": "tsx tests/test-phase3-login.ts",
"test:phase3:live": "tsx tests/test-phase3-live.ts",
"test:phase3:payments": "tsx tests/test-phase3-payments.ts"
```

Chrome parts (WebMCP on Chrome, passkeys, screencast/take-over, native screenshots) skip when no Chrome/Edge is
installed. Simulated hooks in tests: shim injected with `evaluate()` (Hook 2), `pageProvider: (e) => e.page`
(Hook 3c), signer/directory called directly (Hook 1), `PaymentService` requests via Node `fetch` (Hook 5c).

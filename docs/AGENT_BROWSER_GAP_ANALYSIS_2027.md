# Orbis vs. the AI-agent browser market: gap analysis for 2027

Prepared 2026-12-18. Sources:
- Live web research of the market (vendor pages, GitHub, IETF and Chrome standards work, analyst notes).
- Vercel agent-browser's GitHub repository, docs and changelog (v0.45.1, 2026-12-12).
- Orbis source code in `src/` (package 0.4.0). The repo's other Markdown files were not used.

Vendor performance numbers below are vendors' own claims unless a third-party test is named.

---

## 1. Where Orbis stands today, checked in code

**Real strengths that few competitors have:**
- **Two engines.** A lightweight native engine (its own DOM plus a V8 sandbox) and a Chrome/Playwright engine.
- **Works as a server, not only a client.** Orbis serves CDP (for Playwright and Puppeteer) and W3C WebDriver (for Selenium). Vercel agent-browser only drives other browsers.
- **Universal document extraction, no dependencies.** PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML/RSS, ZIP and images, on both engines. This shipped in this change.
- **Prompt-injection firewall.** It scans for hidden text and invisible characters, applies allow/confirm/deny per capability, filters by domain and category, and keeps a hash-chained audit log.
- **Ethical crawling controls.** Obeys robots.txt, detects challenge pages, applies a cooldown, and can hand off to a human for CAPTCHAs.
- **Extraction and orchestration tools.**
  - Schema extraction, metadata, parallel smart search, crawling.
  - Batch form fill.
  - Session fork and a shared blackboard.
  - Self-healing locators.
  - A Flight Recorder trace with replay.
  - Adapters for LangChain, Stagehand and Browser-Use, plus a Python package.

**Things claimed elsewhere that do not exist in code:**
- **Skill Compiler:** `src/skills/` is empty.
- **Live View:** `src/live/` is empty.
- **Auto-Declutter:** no code.
- **Website-to-API:** no code.
- **PII masking:** the code exists (`ChromeEngine.setPIIMasking`), but no MCP or CLI path calls it, so users cannot turn it on.

---

## 2. Vercel agent-browser vs Orbis

**What Vercel agent-browser is:**
- A Rust CLI plus a background daemon per session that drives browsers over CDP.
- About 80 commands, with a ref-based accessibility snapshot (`@e1`) and `--delta` snapshots.
- Engines it can drive: Chrome, Lightpanda, Obscura, Firefox (BiDi), Safari/iOS, and five or more cloud providers.
- It also runs inside Vercel Sandbox microVMs (`@agent-browser/sandbox`).

### Vercel has, Orbis lacks (priority order)

| # | Feature | How to build it in Orbis |
|---|---|---|
| 1 | Full action set in MCP: press, hover, select, check, scroll, dblclick, drag, upload, mouse buttons and modifiers | Widen `memora_act`. The native engine already has `selectDropdownOption`, `setChecked` and `cdp/input.ts`. On Chrome, map to Playwright `hover/selectOption/setInputFiles/keyboard.press/dragTo`. |
| 2 | Back/forward and tab management (list, new, switch, close) | `memora_navigate`, `memora_tabs`. Native history already exists in `page.ts`. |
| 3 | Explicit waits (selector, text, URL, load state, function, download) | Expose the existing `waitForSelector/waitForFunction`. Make `smart_wait` work on the native engine too. |
| 4 | Dialogs (alert, confirm, prompt) | Chrome: `page.on('dialog')`. Native: sandbox stubs plus a `memora_dialog` tool. |
| 5 | Iframes, including cross-origin, inside the snapshot | Chrome: walk `page.frames()` with frame-scoped refs. Native: load child documents. |
| 6 | Network request log, route/mock/abort, HAR | `NetworkFetcher` sees every native request. Chrome: `page.route` and `recordHar`. Expose as `memora_network`. |
| 7 | Connect to the user's running Chrome (`--cdp`, auto-connect) | `chromium.connectOverCDP()`. This is the biggest win for logged-in sessions. |
| 8 | Emulation: viewport, device, geolocation, timezone, locale, offline, color scheme | The Chrome viewport is hard-coded to 1280x800. Pass these into `newContext`. Native: implement CDP `Emulation.*`. |
| 9 | Persistent CLI daemon with `--session` | `orbis daemon`, with the client using the existing unix-socket support. |
| 10 | Headed mode, live stream, dashboard | `Page.startScreencast` over WebSocket. Fills `src/live/`. |
| 11 | Saving downloads and printing to PDF | `waitForEvent('download')`, `page.pdf()`. Native: save the bytes alongside extraction. |
| 12 | Video recording and Chrome trace/profiler | `recordVideo` and `context.tracing`, linked from Flight Recorder. |
| 13 | `find` / `get` / `is` commands (box, styles, visibility) | Expose `dom/locators.ts` as `memora_find`. |
| 14 | Credential vault with auto-login | Store encrypted credentials in `SessionVault`; fill them through `fillForm` behind a firewall confirmation. |
| 15 | Snapshot options: depth limit, link URLs, hints for icon-only controls, refs stable across updates | `semantic-tree.ts`, using a WeakMap from node to ref. |
| 16 | Full-page and conditional screenshots, visual diff | The renderer already supports full page. Add a pixel diff. |
| 17 | Cloud providers (Browserbase, Kernel, Browserless) | Connector layer over `connectOverCDP`. |
| 18 | a11y audit, Web Vitals, clipboard, init scripts and extensions, `doctor`/`upgrade`, MCP tool profiles, skills package | Lower-priority developer and QA extras. |
| 19 | WebMCP `list/invoke` | See section 3. This becomes important in 2027. |

### Orbis has, Vercel lacks

CDP and WebDriver *server*, native no-Chrome engine, document extraction, prompt-injection firewall with audit log, robots.txt and challenge cooldown, built-in stealth, schema/metadata/smart-search extraction, batch form fill, SPA hydration wait, session fork and blackboard, self-healing locators, Flight Recorder, LangChain/Stagehand/Browser-Use adapters.

---

## 3. Market: table stakes Orbis is still missing

Most of the market already offers these:

| Table-stakes feature | Orbis status |
|---|---|
| CDP endpoint, MCP server | Yes |
| Live view with human takeover | Partial: headed Chrome is used only for CAPTCHA handoff |
| Session replay (video plus DOM) | Partial: DOM trace only, no video |
| Persistent profiles/contexts | Partial: encrypted vault of sessions; no Chrome profiles |
| Residential/geo proxies | Bring-your-own proxy only; no managed pool |
| CAPTCHA solving | No: human handoff only |
| Natural-language `act/extract/observe` with schemas | Partial: schema extraction exists; no NL act/observe that uses an LLM |
| Scrape, screenshot and PDF endpoints | Scrape and screenshot yes; PDF printing no |
| File upload and download | Upload partial (not in MCP); download no |
| Usage-metered cloud (about $0.05–0.12 per browser-hour, 25–100 concurrent) | No cloud product |

---

## 4. Differentiators to target, and what 2027 needs

| 2027 driver | Evidence | What Orbis should build |
|---|---|---|
| **Verified agents (Web Bot Auth)** | IETF working-group draft (Oct 2026). Cloudflare and Akamai verify signed agents; OpenAI, Browserbase, Anchor and AWS AgentCore sign theirs. Unsigned traffic is increasingly blocked. | Ed25519 HTTP Message Signatures (RFC 9421) on every request, a `Signature-Agent` header, a hosted JWKS directory and key rotation. Make signed mode the default and keep stealth as the fallback. Fits easily into `NetworkFetcher.baseHeaders`. |
| **Pay-per-crawl and x402 (HTTP 402)** | Cloudflare pay-per-crawl (signed crawlers only) and the x402 gateway; Steel and Kernel accept agent payments | Handle 402 responses: price headers, x402 payment callbacks, per-session spending caps, entries in the audit log. |
| **WebMCP** (`document.modelContext`) | Chrome origin trial for 149–162 ends Mar 2027; Edge joining; Cloudflare Kitesurf supports it | Discover and call a site's WebMCP tools before falling back to the DOM. Both engines, plus a `memora_webmcp` tool. |
| **Agent payments (AP2, ACP, Visa TAP, Mastercard Agent Pay)** | Specs and pilots in 2026 | Mandate-aware checkout: signed intent, TAP tags, and required human approval through the existing firewall `confirm` capability. |
| **Login without exposing secrets** | 1Password Agentic Autofill (Browserbase), Bitwarden/1Password/Azure Key Vault (Skyvern), Notte personas. Developers call passkeys and OTP "unsolved". | Vault integrations where the model never sees the secret; TOTP generation (RFC 6238 with `node:crypto`, no dependency); email/SMS OTP inbox hooks; WebAuthn virtual authenticator on Chrome. |
| **Token cost** | Microsoft now recommends its CLI over MCP (about 27k vs 114k tokens per task); Vercel `--delta`; Perplexity sends only changes | Compact refs, delta snapshots by default, an **action cache** (replay a successful run without the LLM, self-heal on failure), compiling runs into scripts (the missing Skill Compiler), per-task cost and token reporting. |
| **Lightweight engines with automatic escalation** | Lightpanda 1.0, Obscura (34 MB), Kitesurf | Orbis already has the native engine. Add per-domain automatic fallback to Chrome on empty SPA shells, JS challenges or 403s, and remember which engine works for each domain. |
| **Multi-agent and parallel work** | Gartner: a third of agent deployments will be multi-agent by 2027; A2A 1.0 | Parallel tabs and sessions, the existing fork and blackboard, and an A2A agent card for Orbis. |
| **Governance (EU AI Act, SOC 2)** | Article 50 disclosure in force since Aug 2026; high-risk logging deferred to Dec 2027; Gartner predicts 40%+ of agent projects canceled over risk | Already strong (hash-chained audit log, firewall). Add: PII masking actually exposed in MCP/CLI, redaction in HAR and replays, 6-month retention export, SSO/RBAC for a cloud product, VPC/air-gapped Docker. |
| **Security against cross-origin data theft** | University of Washington study (Atlas); "PleaseFix" vulnerabilities (Comet); Perplexity has no allowlist | Orbis's firewall is a selling point. Add cross-origin data-flow guards (stop text read on site A from being typed into site B without confirmation). |

---

## 5. Recommended build order

**Phase 1: catch up with Vercel and the table stakes (fastest wins, mostly wiring existing code)**
1. Full action set, back/forward, tabs, explicit waits, dialogs in MCP (items 1–4).
2. Connect to the user's running Chrome (`--cdp`) and Chrome profiles (item 7).
3. Emulation (viewport, geolocation, timezone, locale, device) (item 8).
4. Downloads, PDF printing, full-page screenshots (items 11 and 16).
5. Turn PII masking on from MCP and CLI (the code already exists).

**Phase 2: reliability and token cost**
6. Iframes on both engines; network log, mocking and HAR (items 5–6).
7. Delta snapshots by default, stable refs, snapshot options (item 15).
8. Action cache and replay, plus a Skill Compiler that turns a successful run into a reusable script.
9. Automatic engine fallback with a per-domain learning cache.

**Phase 3: 2027 differentiators**
10. Web Bot Auth signing with JWKS hosting.
11. WebMCP discovery and invocation.
12. TOTP, OTP hooks, credential vault autofill, WebAuthn virtual authenticator.
13. Live view and screencast dashboard, video recording (items 10 and 12).
14. x402 and pay-per-crawl handling, mandate-aware checkout.

**Phase 4: business layer**
15. Orbis Cloud: session API, warm pool, metering, cloud-provider connectors, persistent CLI daemon (items 9 and 17).

---

## 6. Caveats

- Vercel's performance figures (7 MB install, 8 MB daemon, 617 ms cold start) are Vercel's own changelog numbers and were not measured.
- Leaderboard scores (Online-Mind2Web and others) vary a lot by grader. Browser Use's 97% score was graded by its own judge.
- Reddit was not sampled. Developer complaints come from GitHub issues, Hacker News and blogs.
- No 2026 data was found on llms.txt/NLWeb adoption or on Menlo/Sequoia 2027 predictions.

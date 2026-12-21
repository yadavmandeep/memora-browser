# <img src="https://orbis.memora.company/orbis-logo.svg" alt="Orbis Logo" width="36" height="36" align="center" /> Orbis by Memora

A fast, lightweight headless browser for AI agents and web automation (`@memoracompany/memora-orbis`). It executes page JavaScript and builds the DOM without rendering pixels, outputting clean Markdown and numbered action maps (`@1`, `@2`, `@3`) over CDP, W3C WebDriver, HTTP, or MCP.

**Docs:** [orbis.memora.company/docs](https://orbis.memora.company/docs) | **Benchmarks:** [memora.company/browser/benchmarks](https://memora.company/browser/benchmarks) | **Blog:** [memora.company/blog/category/orbis](https://memora.company/blog/category/orbis)

[![Version](https://img.shields.io/badge/version-0.5.0-green.svg)](https://www.npmjs.com/package/@memoracompany/memora-orbis)
[![License](https://img.shields.io/badge/license-Commercial%20%26%20Community%20Evaluation-blue.svg)](https://github.com/memora-company/memora-orbis/blob/main/LICENSE.md)
[![CDP](https://img.shields.io/badge/CDP-Playwright%20%26%20Puppeteer-blue.svg)](#playwright-and-puppeteer-integration)
[![WebDriver](https://img.shields.io/badge/W3C%20WebDriver-Selenium%20Ready-orange.svg)](#selenium-and-w3c-webdriver)

<p align="center">
  <img src="https://orbis.memora.company/orbis-hero.png" alt="Orbis by Memora architecture: URL and JS to V8 sandbox to Markdown and numbered action maps" width="100%" />
</p>

## Contents

- [Why Orbis?](#why-orbis)
- [Benchmarks vs. Headless Chrome](#benchmarks-vs-headless-chrome)
- [Quick Start](#quick-start)
- [What's New in 0.5.0](#whats-new-in-050)
- [Presets & Chrome Retry](#presets-and-chrome-retry)
- [MCP Server (Claude Code, Cursor, Windsurf)](#mcp-server-claude-code-cursor-windsurf)
- [Autonomous Agent Loop (`OrbisAgent`)](#autonomous-agent-loop-orbisagent)
- [Universal Locators](#universal-locators)
- [Local Agent Features](#local-agent-features)
- [Session Daemon & A2A](#session-daemon-and-a2a)
- [Playwright and Puppeteer Integration](#playwright-and-puppeteer-integration)
- [Selenium and W3C WebDriver](#selenium-and-w3c-webdriver)
- [Python SDK](#python-sdk)
- [Orbis CDP Domain & REST API](#orbis-cdp-domain-and-rest-api)
- [Proxy & Stealth Options](#proxy-and-stealth-options)
- [robots.txt Compliance (`--obey-robots`)](#robotstxt-compliance---obey-robots)
- [Prompt Injection Firewall](#prompt-injection-firewall)
- [FAQ & Limitations](#faq-and-limitations)
- [License](#license)

---

## Why Orbis?

Standard headless browsers (Chromium, Firefox, WebKit) were built to paint pixels for human screens. When AI agents or scrapers drive them, most of that work goes unused:

- Layout, font rasterization, and GPU compositing burn RAM and CPU on pixels an LLM never reads.
- Raw HTML fills prompt windows with `<svg>` paths, wrapper `<div>` trees, and inline scripts.
- Screenshot-based clicking forces vision models to guess coordinates on dynamic pages.

Orbis skips graphical rendering by default and runs pages in a Node + V8 sandbox (`undici` + `parse5`):

1. **No-render native engine:** Loaded 200 local test pages 11x faster than headless Chrome (0.31 s vs 3.4 s) and used 11x less memory with 10 tabs open (107 MB vs 1,154 MB).
2. **Action maps & Markdown (~4 ms per page):** Converts pages into clean Markdown and numbered interactive elements (`[@1]`, `[@2]`, `[@3]`). Across four test fixtures, this used 33–40% fewer tokens than raw HTML (link-heavy pages can still produce larger outputs).
3. **In-memory page forking (`page.fork()`):** Clones a page along with cookies and storage in ~4.9 ms median so an agent can test a branch without mutating the original tab.
4. **Protocol compatibility:** Exposes Chrome DevTools Protocol (`ws://localhost:9222`), W3C WebDriver, REST HTTP, and MCP so Playwright, Puppeteer, Selenium, Browser-Use, and Stagehand work over standard interfaces.
5. **Hybrid Chrome retry:** When a native `click` or `type` fails on a complex HTTP/HTTPS page, `createChromeRetryHook` can spin up a one-shot headless Chrome retry with the same cookies and close Chrome right after.

---

## Benchmarks vs. Headless Chrome

Measured on a Windows 11 laptop (Node 22), October 2026, median of three runs against Playwright's headless Chrome shell. Run `npm run benchmark` in the repo to test on your own machine.

| Measurement | Headless Chrome | Orbis |
| :--- | :--- | :--- |
| Load 200 local test pages sequentially | 3.4 s | **0.31 s** (11x faster) |
| Memory with 10 tabs open | 1,154 MB | **107 MB** (11x less) |
| Tokens vs. raw HTML (4 fixture pages) | Baseline | **33–40% fewer** (37% avg) |
| Parse + build action map & Markdown | — | **~4 ms** per fixture page |
| `page.fork()` (400 interactive elements) | — | **4.9 ms** median |

| Capability | Headless Chrome | Orbis |
| :--- | :--- | :--- |
| Target elements | CSS / XPath | **Numbered IDs (`@1`, `@2`)** + CSS / XPath / Playwright locators |
| Playwright / Puppeteer | Native | **CDP server** (common commands; see limitations) |
| Selenium | Needs chromedriver | **Built-in W3C WebDriver server** |
| Multi-step form filling | Manual code | **Built-in (`fillForm`)** |
| DOM state diffing | Manual code | **Built-in (`diff()`)** |
| Proxies | Yes | **HTTP(S) and SOCKS5 with bypass list** |
| Visual regression / PDFs | **Yes** | Through an installed Chrome/Edge (`memora_visual`, `memora_pdf`, JavaScript off) |

---

## Quick Start

Run directly with `npx` (no global install needed):

### 1. Start the standalone CDP server
```bash
npx @memoracompany/memora-orbis --port 9222
# Stealth is on by default; pass --no-stealth to disable
```

### 2. Inspect a page from the terminal
```bash
npx @memoracompany/memora-orbis --eval https://example.com
npx @memoracompany/memora-orbis fetch https://example.com --dump action_map
npx @memoracompany/memora-orbis fetch https://example.com --dump markdown
```

> Note: The older `memora-browser` CLI alias is deprecated and will be removed in v2.0. Use `orbis` or `memora-orbis`.

---

## What's New in 0.5.0

Orbis 0.5.0 turns the MCP server into a full agent browser. Full notes: [CHANGELOG.md](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md).

- **47 MCP tools (24 new):** every common action (`press`, `hover`, `select`, `check`, `scroll`, `upload`, `drag`), tabs, back/forward, waits, dialogs, iframes, device emulation, downloads, PDF, network log and HAR, an action cache that replays tasks without the model, accessibility audits, Web Vitals, visual regression, and consent-banner cleanup.
- **Delta snapshots and stable `@ids`:** `memora_browse { "mode": "delta" }`, `memora_snapshot` and `orbis snap --delta` return only what changed. An element keeps its `@id` while it stays on the page.
- **Session daemon:** `orbis open`, `snap`, `click`, `type`, `press` and `do` share one background browser from the shell.
- **A2A 1.0 server:** `orbis a2a` publishes an Agent Card and serves the browser tools to other agents.
- **Cross-site data-flow guard:** with the firewall on, Orbis asks before text read on one site is typed, filled or sent to another site.
- **Documents:** PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML/RSS and ZIP URLs come back as Markdown on both engines, with no new dependencies.
- **Your own Chrome:** `--cdp-url`, `--chrome-profile`, `--headed`. With `--engine auto` (the default), pages load natively first and move to Chrome per domain only when needed.
- **Login helpers:** `memora_vault_fill` (encrypted file, `env:`, 1Password, Bitwarden), TOTP, OTP inbox and passkeys (Chrome). Also Web Bot Auth request signing and WebMCP.

### Upgrading from 0.4.0

Pin the new version and restart your MCP client:

```json
"args": ["-y", "@memoracompany/memora-orbis@0.5.0", "--mcp"]
```

```bash
npm install @memoracompany/memora-orbis@0.5.0     # Node.js
pip install --upgrade memora-orbis==0.5.0         # Python (no API changes)
```

Check these seven changes ([upgrade guide](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-040-to-050)):

1. `--engine auto` starts with the native engine. 0.4.0 used Chrome whenever it was installed. Pass `--engine chrome` to keep that behaviour.
2. `memora_browse` returns the whole page. 0.4.0 stopped at 4,000 characters and 80 actions. Use `maxActions`, `interactiveOnly`, `selector` or `mode: "delta"` to keep replies small.
3. `memora_act` and `memora_fill_form` reply with only what changed. Pass `"snapshot": "full"` for the whole page.
4. `file:` and browser-internal URLs are refused. Start Orbis with `--allow-file-urls` if you need them.
5. With `--firewall standard` or `strict`, cross-site data flows ask for approval (`"dataFlow": { "crossSite": "allow" }` turns that off).
6. `OrbisAgent.newTab(url)` goes through the firewall's `navigate` gate.
7. `--mask-pii` now works and uses `[PII:TYPE:N]` placeholders.

---

## Presets and Chrome Retry


Common flag combinations are available as single CLI presets:

```bash
# Ultra-low RAM mode: blocks media/images and strips CSS/SVGs
npx @memoracompany/memora-orbis fetch https://example.com --eco

# Smart agent mode: low memory with adaptive native/Chrome handling
npx @memoracompany/memora-orbis serve --agent --port 9222

# Locked-down security: strict firewall, private IP & sensitive domain blocking
npx @memoracompany/memora-orbis --mcp --secure
```

When a native action fails on a live `http:` or `https:` page, Orbis's `createChromeRetryHook` can start a temporary headless Chrome instance, copy your session cookies, retry that single selector, and close Chrome immediately in a `finally` block so idle agents don't hold Chromium processes in RAM.

---

## MCP Server (Claude Code, Cursor, Windsurf)

Orbis runs as a local stdio MCP server for coding and desktop agents. Add this to `mcp.json` or `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "orbis": {
      "command": "npx",
      "args": ["-y", "@memoracompany/memora-orbis", "--mcp"]
    }
  }
}
```

### Exposed MCP Tools (47)

`tools/list` is the authoritative list. Calls to `orbis_*` names are accepted as aliases of `memora_*`.

| Group | Tools |
| :--- | :--- |
| Navigate and read | `memora_browse`, `memora_snapshot`, `memora_inspect`, `memora_diff`, `memora_navigate`, `memora_reload`, `memora_tabs`, `memora_frames`, `memora_wait`, `memora_smart_wait`, `memora_dialog` |
| Act | `memora_act` (click, dblclick, rightclick, type, fill, press, hover, focus, select, check, uncheck, scroll, upload, drag), `memora_fill_form`, `memora_fork` |
| Extract | `memora_extract`, `memora_extract_schema`, `memora_html`, `memora_metadata`, `memora_smart_search`, `memora_console` |
| State | `memora_cookies`, `memora_storage`, `memora_session`, `memora_vault`, `memora_blackboard` |
| Browser and network | `memora_engine`, `memora_emulate`, `memora_network`, `memora_download`, `memora_pdf`, `memora_screenshot`, `memora_cache` |
| Login | `memora_vault_fill`, `memora_totp`, `memora_otp`, `memora_passkey` (Chrome), `memora_handoff` |
| Agents and web standards | `memora_webmcp`, `memora_pay` (off without `--payment-policy`; test signer only), `memora_live`, `memora_record_video` |
| QA and cleanup | `memora_a11y`, `memora_vitals` (Chrome), `memora_visual`, `memora_declutter` |
| Safety and scripting | `memora_firewall`, `memora_eval` |

Every tool's inputs are listed in [docs/COMMANDS_AND_FEATURES.md](docs/COMMANDS_AND_FEATURES.md#5-model-context-protocol-mcp-tools-reference).

---

## Autonomous Agent Loop (`OrbisAgent`)

```typescript
import { OrbisAgent } from '@memoracompany/memora-orbis';

const agent = await OrbisAgent.launch({ stealth: true, cdpPort: 9222 });

const snapshot = await agent.goto('https://app.example.com/checkout');
console.log(snapshot.actionMapText);
/*
=== INTERACTIVE ACTION MAP ===
[@1] [input:text] "First Name" (selector: #fname)
[@2] [input:email] "Email Address" (selector: #email)
[@3] [select] "Country" (selector: #country)
[@4] [input:checkbox] "Subscribe to updates" (selector: #newsletter)
[@5] [button] "Proceed to Payment" (selector: #btn-next)
*/

await agent.fillForm({
  'label:First Name': 'Alex Rivera',
  'label:Email Address': 'alex@example.com',
  '#country': 'United States',
  'input[name="newsletter"]': 'true'
}, 'text=Proceed to Payment');

const diff = agent.diff();
console.log(diff.summary);

agent.saveSession('./sessions/auth.json');

const speculativeBranch = agent.fork();
await speculativeBranch.act('@5');

await agent.close();
```

---

## Universal Locators

| Strategy | Pattern | Example | Best For |
| :--- | :--- | :--- | :--- |
| Action ID | `@<number>` | `await agent.act('@4', 'alex@example.com')` | LLM agents (short tokens, no selector guessing) |
| Semantic Alias | `@<name>` | `await agent.act('@email', 'alex@example.com')` | Workflows that need stable aliases |
| Playwright Label | `label:<text>` | `await agent.act('label:Email Address', '...')` | Deterministic form tests |
| Playwright Text | `text=<text>` | `await agent.act('text=Create Account')` | Buttons and links |
| Placeholder | `placeholder:<text>` | `await agent.act('placeholder:Password', '...')` | Inputs without visible `<label>` tags |
| ARIA Role | `role:<role>[name="..."]` | `await agent.act('role:button[name="Submit"]')` | Accessible UI controls |
| Test ID | `testid:<id>` | `await agent.act('testid:submit-btn')` | `data-testid` test suites |
| XPath | `//...` or `xpath:...` | `await agent.act('//button[@type="submit"]')` | Existing Selenium migrations |
| CSS | `#id`, `.class`, `[attr]` | `await agent.act('#country-select')` | Standard DOM scripts |

---

## Local Agent Features

### 1. Flight Recorder & Offline Replay
Record multi-turn sessions and scrub through snapshots offline:
```bash
orbis --mcp --record
orbis replay
```

### 2. Encrypted Cookie Importer
Import cookies (`cookies.txt` or JSON) into an encrypted vault profile:
```bash
orbis import-cookies ~/Downloads/cookies.txt --url https://github.com --profile work-github
```

### 3. 4-Tier Self-Healing Locators
If a selector breaks after a UI update, Orbis checks text content, ARIA labels, placeholders/names, and semantic role hierarchy before failing.

### 4. Client-Side Two-Way PII Masking (MCP)
Start the MCP server (or daemon / A2A) with `--mask-pii`. Card numbers, API keys, bearer tokens, private keys, emails, phone numbers and government IDs in tool output become placeholders such as `[PII:CREDIT_CARD:1]`. When the agent sends a placeholder back in `memora_act`, `memora_fill_form`, `memora_storage` or `memora_cookies`, Orbis types the real value locally:
```bash
npx @memoracompany/memora-orbis --mcp --mask-pii
```
```json
{ "name": "memora_act", "arguments": { "actionId": "@4", "type": "fill", "text": "[PII:CREDIT_CARD:1]" } }
```

### 5. Multi-Tab Shared Blackboard
Share structured facts and variables across tabs in a compact Markdown summary:
```typescript
agent.blackboard.recordFact('User selected enterprise plan ($99/mo)', 'checkout');
agent.blackboard.setVar('plan_id', 'tier_3');
console.log(agent.blackboard.generateSummary());
```

### 6. Smart-Wait SPA Hydration (`smartWaitForPage`)
Wait for `fetch`/`XHR` quiescence, DOM mutation silence, and Next.js, Nuxt, Vue, Angular, or React hydration instead of hardcoding `sleep()`:
```typescript
await agent.goto('https://app.example.com');
await agent.smartWait({ checkHydration: true, networkIdleMs: 300 });
```

### 7. Visual Badge Overlays (`@v1`, `@v2`)
For multimodal models that do inspect screenshots, render bounding-box badges over interactive elements:
```typescript
const { imageBase64, actionMap } = await agent.screenshot({ withBoundingBoxes: true });
await agent.act('@v1');
```

---

## Session Daemon and A2A

**Session daemon (0.5.0).** Short shell commands share one background browser, so agents that work through a shell keep the page, cookies and `@refs` between commands:

```bash
orbis open https://example.com     # starts the "default" session on first use
orbis type @3 "hello" && orbis press Enter @3
orbis snap --delta
orbis daemon stop
```

Firewall confirmations are asked in the calling terminal. A non-interactive caller declines them. See [COMMANDS_AND_FEATURES.md](docs/COMMANDS_AND_FEATURES.md#orbis-daemon--open--snap--click--type--press--do-session-daemon).

**A2A (0.5.0).** `orbis a2a` publishes an A2A 1.0 Agent Card (`/.well-known/agent-card.json`) and answers `SendMessage`. Other agents call browser tools with a data part `{"tool": "browse", "args": {...}}`, and each `contextId` is its own browser session. Bearer token required; firewall `confirm` actions are refused over A2A.

---

## Playwright and Puppeteer Integration

Point Playwright or Puppeteer at Orbis's CDP endpoint:

```typescript
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://localhost:9222');
const context = browser.contexts()[0];
const page = context.pages()[0] || await context.newPage();

await page.goto('https://example.com');
console.log('Title:', await page.title());

await browser.close();
```

---

## Selenium and W3C WebDriver

Orbis implements W3C WebDriver Classic directly, so no separate `chromedriver` binary is required:

```bash
npx @memoracompany/memora-orbis serve --protocol webdriver --port 9222
```

```python
from selenium import webdriver

options = webdriver.ChromeOptions()
driver = webdriver.Remote(
    command_executor="http://localhost:9222",
    options=options
)

driver.get("https://example.com")
print(driver.title)
driver.quit()
```

---

## Python SDK

Install the Python client for Browser-Use, LangChain, and CrewAI integrations:

```bash
pip install memora-orbis
```

```python
from memora import OrbisAgent

agent = OrbisAgent.connect("http://localhost:9222")
snap = agent.goto("https://news.ycombinator.com")
print(f"Title: {snap.title} | Tokens: ~{snap.token_estimate}")
print(snap.action_map_text)

agent.act("@1")
diff = agent.diff()
print(diff["diff"]["summary"])
```

---

## Orbis CDP Domain & REST API

Alongside standard CDP domains (`Page`, `Runtime`, `DOM`, `Network`, `Target`, `Input`), Orbis exposes native agent helpers:

- **CDP (`Orbis.*` / `Memora.*`):** `Orbis.getSemanticSnapshot`, `Orbis.diff`, `Orbis.fillForm`, `Orbis.saveSession`, `Orbis.loadSession`, `Orbis.act`, `Orbis.getMarkdown`.
- **REST HTTP:** `GET /orbis/snapshot`, `GET|POST /orbis/diff`, `POST /orbis/fill-form`, `POST /orbis/act`, `GET|POST /orbis/session`, `GET /orbis/goto?url={url}`.

---

## Proxy & Stealth Options

```bash
npx @memoracompany/memora-orbis serve --http-proxy 'http://user:pass@proxy.example.com:3128'
npx @memoracompany/memora-orbis fetch https://example.com --http-proxy socks5://localhost:1080 --proxy-bypass localhost,.internal.corp
npx @memoracompany/memora-orbis serve --use-env-proxy
```

| Flag | Purpose |
| :--- | :--- |
| `--http-proxy <url>` | `http://`, `https://`, or `socks5://` proxy with optional `user:pass@` |
| `--proxy-bearer-token <token>` | Sends `Proxy-Authorization: Bearer <token>` |
| `--proxy-bypass <hosts>` | Comma-separated hosts that bypass the proxy |
| `--use-env-proxy` | Reads `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` |
| `--http-header "Name: Value"` | Adds a custom header to outgoing requests |
| `--user-agent <ua>` | Overrides the `User-Agent` header |
| `--http-timeout <ms>` | Request timeout in milliseconds |
| `--insecure-disable-tls-host-verification` | Skips TLS verification for self-signed/MITM proxies |

---

## robots.txt Compliance (`--obey-robots`)

Opt in to RFC 9309 `robots.txt` enforcement across navigations, redirects, and page `fetch()`/`XHR` calls:

```bash
npx @memoracompany/memora-orbis serve --obey-robots
npx @memoracompany/memora-orbis fetch https://example.com --obey-robots --robots-agent MyCustomBot
```

- Singleflight fetch per origin, cached up to 24 hours.
- `4xx` responses allow crawling; `5xx` and network errors fail closed (`disallowAll`).
- Disallowed CDP navigations fail with `net::ERR_BLOCKED_BY_CLIENT`.

---

## Prompt Injection Firewall

Orbis includes an opt-in firewall layer between web pages and your agent ([full design doc](https://github.com/memora-company/memora-orbis/blob/main/PROMPT_INJECTION_FIREWALL.md)):

| Control | Behavior |
| :--- | :--- |
| Content isolation | Wraps page output in `<untrusted_content_NONCE>` tags with a per-session nonce |
| Action gates | Maps 9 capabilities (`read`, `navigate`, `interact`, `submit`, `storage`, `cookies`, `script`, `session`, `download`) to `allow`, `confirm`, or `deny` |
| Domain rules | Enforces `--allow-domain`, `--block-domain`, and `--block-sensitive-domains` at the network layer on every request and redirect |
| Text sanitization | Strips zero-width/bidi/Unicode-tag characters and scans CSS-hidden HTML, `aria-hidden`, and comments |
| Cross-site data flow | Asks the user before text the agent read on one site is typed, filled, put in a URL or search query, or run as code on another site (MCP tools; copied runs of 10+ characters) |
| Audit log | Appends hash-chained JSONL entries (HMAC-signed with `ORBIS_AUDIT_KEY`); verify with `orbis firewall verify` |

```bash
npx @memoracompany/memora-orbis --mcp --firewall strict \
  --allow-domain docs.example.com \
  --block-domain pastebin.com \
  --audit-log ./orbis-audit.jsonl
```

Heuristic phrase filters flag 54.5% of Lakera "ignore instructions" payloads and 7.6% of deepset's prompt-injection set in our measurements (0% false positives on tested benign pages), which is why network-layer domain rules and capability `confirm`/`deny` gates do the real enforcement.

---

## FAQ and Limitations

**Does Orbis require Chrome or Chromium to run?**
No. Orbis runs on Node.js (`undici`, `parse5`, and V8). An installed Chrome or Edge is used only when you pass `--engine chrome` (or `--cdp-url`, `--chrome-profile`, `--headed`), when `--engine auto` finds that a page needs a real browser (an empty app shell or a JavaScript challenge), for screenshots and PDFs, and for `createChromeRetryHook` / `--chrome-retry`.

**What doesn't Orbis handle natively?**
Because Orbis doesn't paint pixels, it isn't meant for pixel-accurate visual regression testing or bypassing strict anti-bot challenges (like Cloudflare Turnstile) without a real browser. Stealth hides `navigator.webdriver` and normalizes headers/Client Hints, but doesn't alter Node's TLS fingerprint.

**How do I verify my local setup?**
```bash
npx @memoracompany/memora-orbis --eval https://example.com
```
If it prints the page title, action map, and Markdown, your installation is working.

---

## About Memora

**[Memora](https://memora.company/)** builds organizational memory and enterprise search across Slack, GitHub, Jira, Confluence, Linear, Notion, and Google Drive, answering engineering and product questions with links to the underlying sources. Learn more at [memora.company](https://memora.company/) or [orbis.memora.company](https://orbis.memora.company).

## License

Orbis Commercial & Community Evaluation License v1.0 (see [LICENSE.md](https://github.com/memora-company/memora-orbis/blob/main/LICENSE.md)). Free for personal development, learning, testing, and evaluation; commercial production deployments require a license (`enterprise@memora.company`).

© 2026 Memora ([memora.company](https://memora.company)). All rights reserved.

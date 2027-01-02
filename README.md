# <img src="https://orbis.memora.company/orbis-logo.svg" alt="Orbis Logo" width="36" height="36" align="center" /> Orbis by Memora

Orbis is a headless browser for AI agents. You give it a URL. It gives back the page as Markdown plus a numbered list of everything you can click or type into. Your agent says "click @3", and Orbis does it.

It does not draw pixels, so it starts fast and uses little memory. Playwright, Puppeteer, Selenium, MCP clients and plain HTTP can all drive it.

[![npm version](https://img.shields.io/npm/v/@memoracompany/memora-orbis.svg?color=blue)](https://www.npmjs.com/package/@memoracompany/memora-orbis)
[![PyPI](https://img.shields.io/pypi/v/memora-orbis.svg?color=brightgreen)](https://pypi.org/project/memora-orbis/)
[![Changelog](https://img.shields.io/badge/changelog-v0.6.0-blue.svg)](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md)
[![MCP](https://img.shields.io/badge/MCP-47%20tools-teal.svg)](#use-it-from-an-mcp-client)
[![License](https://img.shields.io/badge/license-Commercial%20%26%20Community%20Evaluation-blue.svg)](https://github.com/memora-company/memora-orbis/blob/main/LICENSE.md)

- Website: [memora.company/orbis](https://memora.company/orbis)
- Documentation: [memora.company/orbis/docs](https://memora.company/orbis/docs)
- Guides and examples on GitHub: [github.com/memora-company/memora-orbis](https://github.com/memora-company/memora-orbis)
- Changelog: [CHANGELOG.md](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md)
- Upgrading: [docs/upgrading.md](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md)
- Python client: [memora-orbis on PyPI](https://pypi.org/project/memora-orbis/)
- Blog: [memora.company/blog/category/orbis](https://memora.company/blog/category/orbis)

<p align="center">
  <img src="https://orbis.memora.company/orbis-hero.png" alt="Orbis by Memora: a URL goes in, Markdown and a numbered action map come out" width="100%" />
</p>

## Benchmarks

**8X faster and 18X less memory than Chrome in our local benchmarks.**

| | Orbis | Chrome | Edge |
| :--- | ---: | ---: | ---: |
| Load: MDN article | **209 ms** | 274 ms | 271 ms |
| Load: Wikipedia article | **671 ms** | 974 ms | 808 ms |
| Load: Hacker News | **1,009 ms** | 1,290 ms | 1,276 ms |
| Load: GitHub repository | 1,004 ms | **671 ms** | 676 ms |
| Load: memora.company/orbis | **336 ms** | 420 ms | 415 ms |
| Load: example.com | **73 ms** | 100 ms | 117 ms |
| Cold start to first local page | **74 ms** | 654 ms | 533 ms |
| 100 local pages, one tab | **338 ms** | 2,877 ms | 4,216 ms |
| Memory, 10 tabs open | **92 MB** | 1,080 MB | 1,089 MB |
| Memory, 20 tabs open | **96 MB** | 1,725 MB | 1,748 MB |

The first line compares loading 100 local pages and the memory of 20 open tabs, both with small test pages. On live sites the network takes most of the time, so the difference is smaller: Orbis 0.6.0 was faster on 5 of the 6. Heavy live sites also narrow the difference in memory. JavaScript was on. None of the pages logged a script error in Orbis. Orbis does not load images or draw the page, which Chrome and Edge do, so part of the difference is work it skips. "Load" is the page's load event. By default `goto()` also waits for requests the page starts afterwards, which takes 0.5 to 1.5 more seconds on MDN, Wikipedia, GitHub and memora.company.

One Windows 11 laptop, January 2027, median of 3 runs. Network times change from day to day. Cold start is a single run: for Chrome and Edge it includes launching the browser, for Orbis it does not include starting Node.js or importing the package.

**Full reports:** [live websites](https://github.com/memora-company/memora-orbis/blob/main/reports/real-world-benchmark.md) · [speed and memory](https://github.com/memora-company/memora-orbis/blob/main/reports/benchmark-comparison.md) · [747 test cases in 44 suites](https://github.com/memora-company/memora-orbis/blob/main/reports/latest-report.md) · [how to run them yourself](https://github.com/memora-company/memora-orbis/blob/main/docs/testing-and-benchmarks.md)

## See it first

```bash
npx -y @memoracompany/memora-orbis --eval https://example.com
```

That prints the page title, the action map and the Markdown. On a login page the action map looks like this:

```text
=== INTERACTIVE ACTION MAP (4 elements) ===
[@1] [input] "Work email" type="email" placeholder="Work email"
[@2] [input] "Password" type="password" placeholder="Password"
[@3] [button] "Sign in" type="submit"
[@4] [link] "Forgot password?" href="/forgot"
```

A model can read that in a few hundred tokens. It does not need to guess selectors or look at a screenshot. After an action, Orbis tells it what changed.

## Contents

- [Benchmarks](#benchmarks)
- [Install](#install)
- [Quick start](#quick-start)
- [What's new in 0.6](#whats-new-in-06)
- [What's new in 0.5](#whats-new-in-05)
- [Tokens and features](#tokens-and-features)
- [Use it from an MCP client](#use-it-from-an-mcp-client)
- [Use it from TypeScript](#use-it-from-typescript)
- [Locators](#locators)
- [Use it from Playwright or Puppeteer](#use-it-from-playwright-or-puppeteer)
- [Use it from Selenium](#use-it-from-selenium)
- [Use it from Python](#use-it-from-python)
- [REST and CDP helpers](#rest-and-cdp-helpers)
- [Use it from the shell or another agent](#use-it-from-the-shell-or-another-agent)
- [More things it can do](#more-things-it-can-do)
- [Proxies, headers and robots.txt](#proxies-headers-and-robotstxt)
- [Prompt injection firewall](#prompt-injection-firewall)
- [CLI at a glance](#cli-at-a-glance)
- [Before you deploy](#before-you-deploy)
- [What Orbis does not do](#what-orbis-does-not-do)
- [Documentation](#documentation)
- [Examples](#examples)
- [Contributing](#contributing)
- [About Memora](#about-memora)
- [License](#license)

## Install

You need Node.js 20.19 or newer. It is tested on Node 20 and 22. Chrome or Edge is optional; see [What Orbis does not do](#what-orbis-does-not-do) for when Orbis uses it.

```bash
npm install @memoracompany/memora-orbis      # in a project
npm install -g @memoracompany/memora-orbis   # global `orbis` command
```

Or skip the install and use `npx -y @memoracompany/memora-orbis`. Note that `npx memora-orbis` (without the scope) is not on npm.

The commands `orbis` and `memora-orbis` are the same thing. The old `memora-browser` command still works but will be removed in 2.0.

Step by step, with checks: [Getting started](https://github.com/memora-company/memora-orbis/blob/main/docs/getting-started.md).

## Quick start

Read a page from the terminal:

```bash
orbis fetch https://example.com                        # Markdown
orbis fetch https://example.com --dump action_map      # numbered actions
orbis fetch https://example.com --dump structured_data # metadata and JSON-LD
```

Start a server that Playwright, Puppeteer, the Python client and REST calls can connect to:

```bash
orbis --port 9222
```

Stealth is on by default. Pass `--no-stealth` to turn it off.

## What's new in 0.6

**0.6.0** makes the native engine follow browser rules much more closely, so more pages work without Chrome. It is also faster than 0.5.3 and uses less memory. Read [what can change for you](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-053-to-060) before you upgrade.

### Speed and memory

| | 0.5.3 | 0.6.0 | Chrome 159 |
| :--- | ---: | ---: | ---: |
| 100 local pages, one tab | 345 ms | **325 ms** | 2,877 ms |
| Memory, 10 tabs open | 93 MB | **89 MB** | 1,080 MB |

The two Orbis versions were measured side by side on one Windows 11 laptop, and the numbers are approximate. Chrome's come from the separate run under [Benchmarks](#benchmarks), where 0.6.0 took 338 ms and 92 MB. Orbis now builds the parts of a page only when something uses them, and reads documents, scripts and stylesheets with less work per request.

### Security and network

- **CORS:** a page can read another site's answer only if that site allows it. `--no-cors` turns this and the cookie rules off.
- **`SameSite` cookies** are enforced, and cookies for a whole public suffix such as `github.io` are refused.
- `Referer`, `Origin` and `Sec-Fetch-Site` are sent as in Chrome for links, forms, scripts and page requests.
- An `Authorization` header is not passed on when a request is redirected to another origin.

### Forms and input

- Values typed into React and Vue forms stay, on every way to fill a field.
- Forms are checked before they are sent: `required`, `pattern`, `min`, `max`, `setCustomValidity()` and the rest.
- `click()` in page code follows links, checks boxes, and submits or resets forms.
- Text selection, number and date inputs, `FormData` and form-associated custom elements work as in browsers.

### Page scripts

- Scripts run while the page is read, and `document.write()` works.
- Session history and `location` behave as in browsers, also in frames.
- Errors reach the page through `window.onerror` and `unhandledrejection`.
- Pages find XPath, `<dialog>`, popovers, `cookieStore`, `element.animate()`, `IntersectionObserver`, `ResizeObserver`, `Range` and `Selection`.
- Web components: customized built-ins, slots, declarative shadow roots and `ElementInternals`.

### Styles and text

- `getComputedStyle()` answers from the page's stylesheets, with inheritance, custom properties and `calc()`.
- Page code can read and change stylesheets, and use selectors such as `:has()` and `:is()`.
- `innerText` is the text a user would see, without what CSS hides.

Canvas drawing, real layout and media playback are still not part of the native engine: see [What Orbis does not do](#what-orbis-does-not-do). Every change is in the [changelog](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md).

## What's new in 0.5

**0.5.3** uses less memory and runs more of what pages need. The Python API only got additions.

- Common CSS selectors are matched directly, and scripts a site allows to be cached are downloaded once per browser context.
- Pages find `MutationObserver`, `Worker`, `EventSource`, `indexedDB` and service workers. Snapshots include shadow DOM and leave out what a stylesheet hides.
- `waitUntil: 'ready'` returns without waiting for prefetches and other sites' scripts.
- `memora_cache` replay goes on after a stop and does not send a form twice.
- Several agents can share one server, each with its own page and cookies.

**0.5.2** loads real pages faster and closer to how a browser does. Tools, commands and the Python API did not change.

- HTTPS requests to a site share one HTTP/2 connection, and each ES module is downloaded and run once per page.
- Every page has its own prototypes. A script on one page can no longer change another page or your application.
- Frameworks find more of what they need: custom elements, `attachShadow` and slots, `<template>` content, `TreeWalker`, streams.
- `page.goto(url, { waitUntil: 'commit' })` returns server-rendered HTML without running scripts.

**0.5.0**, the short version: the MCP server grew from 23 tools to 47, and Orbis can now be used from the shell and by other agents. The full list is in the [changelog](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md).

- 24 new MCP tools. You get `press`, `hover`, `select`, `check`, `scroll`, `upload` and `drag`, plus tabs, back and forward, waits, dialogs, iframes, device emulation, downloads, PDF, the network log and HAR export. There is also an action cache that replays a task without the model, accessibility checks, Web Vitals, visual comparison and cookie-banner cleanup.
- Smaller replies. `memora_browse { "mode": "delta" }`, `memora_snapshot` and `orbis snap --delta` return only what changed. An element keeps its `@id` while it stays on the page.
- A session daemon. `orbis open`, `snap`, `click`, `type`, `press` and `do` share one browser that stays open between commands.
- An A2A 1.0 server. `orbis a2a` publishes an Agent Card and lets other agents call the browser tools.
- A check on data moving between sites. With the firewall on, Orbis asks before text read on one site is typed, filled or sent to another.
- Documents. PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML/RSS and ZIP URLs come back as Markdown, on both engines, with no new dependencies.
- Your own Chrome. Use `--cdp-url`, `--chrome-profile` or `--headed`. With `--engine auto` (the default) pages load in the built-in engine first and move to Chrome per domain only when they need it.
- Login help. `memora_vault_fill` reads from an encrypted file, `env:`, 1Password or Bitwarden. There is also TOTP, an OTP inbox, passkeys (Chrome), Web Bot Auth request signing and WebMCP.

### Upgrading

Use `@latest` and restart your MCP client:

```json
"args": ["-y", "@memoracompany/memora-orbis@latest", "--mcp"]
```

```bash
npm install @memoracompany/memora-orbis@latest
pip install --upgrade memora-orbis   # the Python API did not change
```

From 0.5.0 or 0.5.1, changing the version is enough for most setups; [these are the engine changes](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-050-or-051-to-052).

From 0.4.0, seven things behave differently. The [upgrade guide](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-040-to-050) explains each one.

1. `--engine auto` starts with the built-in engine. 0.4.0 used Chrome whenever it was installed. Pass `--engine chrome` to keep the old behaviour.
2. `memora_browse` returns the whole page. 0.4.0 stopped at 4,000 characters and 80 actions. Use `maxActions`, `interactiveOnly`, `selector` or `mode: "delta"` to keep replies small.
3. `memora_act` and `memora_fill_form` reply with only what changed. Pass `"snapshot": "full"` for the whole page.
4. `file:` and browser-internal URLs are refused. Start Orbis with `--allow-file-urls` if you need them.
5. With `--firewall standard` or `strict`, moving data between sites asks for approval. `"dataFlow": { "crossSite": "allow" }` turns that off.
6. `OrbisAgent.newTab(url)` goes through the firewall's `navigate` check.
7. `--mask-pii` now works, and uses `[PII:TYPE:N]` placeholders.

## Tokens and features

On four local test pages, the snapshot used 46 to 52% fewer tokens than the raw HTML (50% on average).

The saving depends on the page. The Hacker News front page gives about 5,700 estimated tokens against 8,000 for its HTML, and a long Wikipedia article 39,100 against 104,600. The action map prints the first 80 actions (`snapshot.actions` has all of them). To send less, use `focusSelector`, `excludeSelectors` or `maxActions`. [Best practices](https://github.com/memora-company/memora-orbis/blob/main/docs/best-practices.md) shows how.

How Orbis compares on features:

| | Headless Chrome | Orbis |
| :--- | :--- | :--- |
| Pick an element | CSS or XPath | Numbered IDs (`@1`), plus CSS, XPath and Playwright-style locators |
| Playwright and Puppeteer | built in | through the CDP server (common commands) |
| Selenium | needs chromedriver | built-in W3C WebDriver server |
| Fill a whole form | write it yourself | `fillForm` |
| See what changed | write it yourself | `diff()` |
| Proxies | yes | HTTP, HTTPS and SOCKS5 with a bypass list |
| Pixel screenshots, PDFs, visual tests | yes | through an installed Chrome or Edge, with JavaScript off |

## Use it from an MCP client

Add this to `mcp.json` or `claude_desktop_config.json`. It works in Claude Desktop, Claude Code, Cursor, Windsurf and other MCP clients.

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

In Claude Code you can run `claude mcp add orbis -- npx -y @memoracompany/memora-orbis --mcp` instead.

There are 47 tools. `tools/list` is the source of truth. Names starting with `orbis_` work as aliases for `memora_`.

| Group | Tools |
| :--- | :--- |
| Navigate and read | `memora_browse`, `memora_snapshot`, `memora_inspect`, `memora_diff`, `memora_navigate`, `memora_reload`, `memora_tabs`, `memora_frames`, `memora_wait`, `memora_smart_wait`, `memora_dialog` |
| Act | `memora_act` (click, dblclick, rightclick, type, fill, press, hover, focus, select, check, uncheck, scroll, upload, drag), `memora_fill_form`, `memora_fork` |
| Extract | `memora_extract`, `memora_extract_schema`, `memora_html`, `memora_metadata`, `memora_smart_search`, `memora_console` |
| State | `memora_cookies`, `memora_storage`, `memora_session`, `memora_vault`, `memora_blackboard` |
| Browser and network | `memora_engine`, `memora_emulate`, `memora_network`, `memora_download`, `memora_pdf`, `memora_screenshot`, `memora_cache` |
| Login | `memora_vault_fill`, `memora_totp`, `memora_otp`, `memora_passkey` (Chrome), `memora_handoff` |
| Agents and web standards | `memora_webmcp`, `memora_pay` (off unless `--payment-policy` is set; test signer only), `memora_live`, `memora_record_video` |
| QA and cleanup | `memora_a11y`, `memora_vitals` (Chrome), `memora_visual`, `memora_declutter` |
| Safety and scripting | `memora_firewall`, `memora_eval` |

Every tool's inputs, engine choice and client setup: [MCP server guide](https://github.com/memora-company/memora-orbis/blob/main/docs/mcp.md#tool-reference).

## Use it from TypeScript

```typescript
import { OrbisAgent } from '@memoracompany/memora-orbis';

const agent = await OrbisAgent.launch({ cdpPort: 9222 });
try {
  const snapshot = await agent.goto('https://news.ycombinator.com');
  console.log(`${snapshot.title}: ${snapshot.interactiveCount} actions, ~${snapshot.tokenEstimate} tokens`);
  console.log(snapshot.actionMapText);

  // act() fires a click event. activate() also follows links and submits forms.
  await agent.page.activate('text=new');

  console.log(agent.diff().summary);   // what changed since the last snapshot
} finally {
  await agent.close();
}
```

Fill and submit a form in one call. `fillForm` submits by default; pass `false` as the second argument to only fill. Fields it could not find come back in `skipped`.

```typescript
const result = await agent.fillForm({
  'label:Email Address': 'alex@example.com',
  'placeholder:Password': process.env.APP_PASSWORD ?? '',
}, 'text=Sign In');
console.log(result.filled, result.skipped, result.submitted, result.url);
```

Save a login, and try a risky step on a copy of the page:

```typescript
agent.saveSession('./sessions/auth.json');   // cookies, localStorage, sessionStorage

const branch = agent.fork();   // independent copy: DOM, cookies, storage
await branch.act('@5');        // the original page is untouched
```

Open more tabs, or a separate cookie jar for a second account:

```typescript
const searchTab = await agent.newTab('https://news.ycombinator.com/newest', { switch: false });
console.log(agent.tabs.length); // 2

const isolated = agent.newContext();
const workerPage = isolated.newPage();
await workerPage.goto('https://example.com/dashboard');

agent.closeTab(searchTab.id);
```

All classes, options and types: [TypeScript SDK](https://github.com/memora-company/memora-orbis/blob/main/docs/typescript-sdk.md). How snapshots, diffs and forks behave: [Concepts](https://github.com/memora-company/memora-orbis/blob/main/docs/concepts.md).

## Locators

Anywhere Orbis takes a target, you can use any of these:

| Strategy | Example | Good for |
| :--- | :--- | :--- |
| Action ID | `@4` | Agent loops. An element keeps its ID until the page navigates |
| Alias | `@email`, `@submit` | Short names matched against name, placeholder, text or selector |
| Text | `text=Create Account` | Buttons and links (case-insensitive) |
| Label | `label:Email Address` | Fields with a `<label>` or `aria-label` |
| Placeholder | `placeholder:Search` | Inputs without a label |
| Test ID | `testid:submit-btn` | `data-testid`, `data-test-id`, `data-qa`, `data-cy` |
| Role | `role:button[name="Submit"]` | ARIA roles and accessible names |
| XPath | `//button[@type="submit"]` or `xpath=...` | Moving over from Selenium |
| CSS | `#country-select`, `.card > input` | Normal selectors |
| Bare name | `username` | Tries `#username`, then `[name="username"]`, then `[data-testid="username"]` |

Order of matching and common mistakes: [Locators](https://github.com/memora-company/memora-orbis/blob/main/docs/locators.md).

## Use it from Playwright or Puppeteer

Start `orbis --port 9222`, then connect over CDP:

```typescript
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://localhost:9222');
const context = browser.contexts()[0] ?? (await browser.newContext());
const page = await context.newPage();
await page.goto('https://example.com');
console.log(await page.title());
await browser.close();
```

Which commands work and which do not: [Playwright and Puppeteer](https://github.com/memora-company/memora-orbis/blob/main/docs/playwright-puppeteer.md).

## Use it from Selenium

Orbis speaks W3C WebDriver itself, so you do not need chromedriver:

```bash
orbis serve --protocol webdriver --port 9515
```

```python
from selenium import webdriver

driver = webdriver.Remote(command_executor="http://localhost:9515", options=webdriver.ChromeOptions())
driver.get("https://example.com")
print(driver.title)
driver.quit()
```

More: [Selenium and WebDriver](https://github.com/memora-company/memora-orbis/blob/main/docs/selenium-webdriver.md).

## Use it from Python

The Python client is its own package. It only uses the standard library and talks to an Orbis server over HTTP. Use the same version on both sides. If you pin one, pin the other: `memora-orbis==<version>` with `@memoracompany/memora-orbis@<version>`.

```bash
pip install memora-orbis
npx -y @memoracompany/memora-orbis --port 9222   # in another terminal
```

```python
from orbis import OrbisAgent   # "from memora import OrbisAgent" also works

agent = OrbisAgent.connect("http://localhost:9222")
snap = agent.goto("https://news.ycombinator.com")
print(snap.title, snap.interactive_count)
print(snap.action_map_text)

agent.act("@1")
print(agent.diff()["diff"]["summary"])
```

It also has `fill_form`, `select_option`, sessions, typed errors, and helpers for Browser-Use and LangChain. See the [Python README on PyPI](https://pypi.org/project/memora-orbis/) and the [Python SDK guide](https://github.com/memora-company/memora-orbis/blob/main/docs/python-sdk.md).

## REST and CDP helpers

The server answers the normal CDP domains (`Page`, `Runtime`, `DOM`, `Network`, `Target`, `Input`) and adds a few of its own:

- CDP: `Orbis.getSemanticSnapshot`, `Orbis.diff`, `Orbis.fillForm`, `Orbis.act`, `Orbis.getMarkdown`, `Orbis.saveSession`, `Orbis.loadSession`. The `Memora.*` names work too.
- REST: `GET /orbis/goto?url=...`, `GET /orbis/snapshot`, `GET|POST /orbis/diff`, `POST /orbis/act`, `POST /orbis/fill-form`, `GET|POST /orbis/session`.

```bash
curl "http://localhost:9222/orbis/goto?url=https://example.com"
```

Every endpoint with request and response bodies: [HTTP API](https://github.com/memora-company/memora-orbis/blob/main/docs/http-api.md).

## Use it from the shell or another agent

The session daemon keeps one browser open in the background. Short commands share it, so the page, cookies and `@refs` survive between them:

```bash
orbis open https://example.com     # starts the "default" session on first use
orbis type @3 "hello" && orbis press Enter @3
orbis snap --delta
orbis daemon stop
```

If the firewall wants a confirmation, it asks in your terminal. A script with no terminal gets a "no".

`orbis a2a` serves the same tools over A2A 1.0. It publishes an Agent Card at `/.well-known/agent-card.json` and answers `SendMessage`. Other agents send a data part like `{"tool": "browse", "args": {...}}`. Each `contextId` gets its own browser session. A bearer token (`ORBIS_A2A_TOKEN`) is required, and actions that need a firewall confirmation are refused.

```bash
ORBIS_A2A_TOKEN=change-me orbis a2a --port 8787
```

Details: [Session daemon](https://github.com/memora-company/memora-orbis/blob/main/docs/cli-reference.md#session-daemon-050) and [`orbis a2a`](https://github.com/memora-company/memora-orbis/blob/main/docs/cli-reference.md#orbis-a2a-050).

## More things it can do

Presets. One flag sets several options at once:

```bash
orbis fetch https://example.com --eco    # blocks images and media, strips hidden content
orbis serve --agent --port 9222          # low memory, built-in engine first, Chrome when needed
orbis --mcp --secure                     # strict firewall
```

Chrome retry. When a click or type fails on a live `http:` or `https:` page, `createChromeRetryHook` (or `--chrome-retry` for MCP) tries that one action again in a headless Chrome with your cookies, then closes Chrome. Idle agents do not keep Chrome in memory.

Recording and replay. Record an MCP session and step through it offline:

```bash
orbis --mcp --record
orbis replay
```

Cookie import. Load a `cookies.txt` or JSON export into an encrypted profile:

```bash
orbis import-cookies ~/Downloads/cookies.txt --url https://github.com --profile work-github
```

Locators that recover. If a selector stops matching after a UI change, Orbis tries to find the same element again before it reports a failure.

PII masking for MCP. Start with `--mask-pii` (it also works for the daemon and A2A). Card numbers, API keys, bearer tokens, private keys, emails, phone numbers and government IDs in tool output become placeholders like `[PII:CREDIT_CARD:1]`. When the model sends a placeholder back in `memora_act`, `memora_fill_form`, `memora_storage` or `memora_cookies`, Orbis types the real value locally. The model never sees it.

```json
{ "name": "memora_act", "arguments": { "actionId": "@4", "type": "fill", "text": "[PII:CREDIT_CARD:1]" } }
```

Shared notes across tabs. The `memora_blackboard` MCP tool keeps facts and variables (`record_fact`, `set_var`, `get_var`, `list_facts`, `summary`) that every tab can read.

Waiting for single-page apps. Instead of `sleep()`, wait until network requests stop, the page stops changing and the framework has finished loading:

```typescript
await agent.goto('https://app.example.com');
const ready = await agent.page.smartWait({ checkHydration: true, networkIdleMs: 300 });
console.log(ready.settled);
```

Badges for vision models. On the Chrome engine, `memora_screenshot` with `withBoundingBoxes: true` draws `@v1`, `@v2` badges on the screenshot, and `memora_act` accepts those IDs.

Screenshots and failure snapshots. With Chrome or Edge installed, `page.screenshot()`, Playwright `screenshot: 'only-on-failure'`, Selenium `takeScreenshot()` and `memora_screenshot` render a copy of the page on demand.

Uploads, cookies and sockets. File uploads work through `page.setInputFiles`, Playwright `locator.setInputFiles`, CDP `DOM.setFileInputFiles` and Selenium `send_keys`. Page scripts get a `document.cookie` that respects `HttpOnly`, `Secure` and `Path`, and `WebSocket` connections that go through your proxy, cookies and firewall.

Bot checks. Cloudflare Turnstile, reCAPTCHA v2/v3, AWS WAF and HTTP 429 are detected and reported, with stop and cooldown policies. Orbis does not solve them. See [CAPTCHAs, bot checks and rate limits](https://github.com/memora-company/memora-orbis/blob/main/docs/challenges.md).

More local features: [Local agent capabilities](https://github.com/memora-company/memora-orbis/blob/main/docs/local-agent-capabilities.md).

## Proxies, headers and robots.txt

```bash
orbis serve --http-proxy 'http://user:pass@proxy.example.com:3128'
orbis fetch https://example.com --http-proxy socks5://localhost:1080 --proxy-bypass localhost,.internal.corp
orbis serve --use-env-proxy
```

| Flag | What it does |
| :--- | :--- |
| `--http-proxy <url>` | `http://`, `https://` or `socks5://` proxy, with optional `user:pass@` |
| `--proxy-bearer-token <token>` | Sends `Proxy-Authorization: Bearer <token>` |
| `--proxy-bypass <hosts>` | Comma-separated hosts that skip the proxy |
| `--use-env-proxy` | Reads `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` |
| `--http-header "Name: Value"` | Adds a header to every request |
| `--user-agent <ua>` | Replaces the `User-Agent` header |
| `--http-timeout <ms>` | Request timeout |
| `--insecure-disable-tls-host-verification` | Skips TLS checks, for self-signed or intercepting proxies |

To follow robots.txt (RFC 9309), add `--obey-robots`. It applies to navigations, redirects and the page's own `fetch()` and XHR calls.

```bash
orbis fetch https://example.com --obey-robots --robots-agent MyCustomBot
```

Each site's robots.txt is fetched once and kept for up to 24 hours. A `4xx` answer allows crawling. A `5xx` or network error blocks the whole site. Blocked CDP navigations fail with `net::ERR_BLOCKED_BY_CLIENT`.

Stealth is on by default. It sends a consistent Chrome-on-Windows set of headers and hides common automation signals such as `navigator.webdriver`. It does not change Node's TLS fingerprint. See [Stealth](https://github.com/memora-company/memora-orbis/blob/main/docs/stealth.md) and [Network and proxies](https://github.com/memora-company/memora-orbis/blob/main/docs/network-and-proxies.md).

## Prompt injection firewall

Web pages can contain text written to trick your agent. The firewall is off by default. Turn it on like this:

```bash
orbis --mcp --firewall strict \
  --allow-domain docs.example.com \
  --block-domain pastebin.com \
  --audit-log ./orbis-audit.jsonl
```

| Part | What it does |
| :--- | :--- |
| Content isolation | Wraps page output in `<untrusted_content_NONCE>` tags, with a new nonce per session |
| Action gates | Sets each of 9 capabilities (`read`, `navigate`, `interact`, `submit`, `storage`, `cookies`, `script`, `session`, `download`) to `allow`, `confirm` or `deny` |
| Domain rules | Applies `--allow-domain`, `--block-domain` and `--block-sensitive-domains` to every request and redirect |
| Text cleanup | Removes zero-width, bidi and Unicode-tag characters, and checks CSS-hidden HTML, `aria-hidden` and comments |
| Cross-site data flow | Asks before text read on one site is typed, filled, put in a URL or search, or run as code on another site (MCP tools; copied runs of 10 or more characters) |
| Audit log | Writes hash-chained JSONL, signed with `ORBIS_AUDIT_KEY`. Check it with `orbis firewall verify` |

Phrase filters alone are weak. In our tests they caught 54.5% of Lakera "ignore instructions" payloads and 7.6% of deepset's prompt-injection set, with no false alarms on the normal pages we tried. That is why the domain rules and the `confirm`/`deny` gates do the real work.

Full guide: [Prompt injection firewall](https://github.com/memora-company/memora-orbis/blob/main/docs/prompt-injection-firewall.md).

## CLI at a glance

```bash
orbis                                          # CDP + REST server on localhost:9222 (same as `orbis serve`)
orbis --port 9333                              # another port
orbis serve --protocol webdriver --port 9515   # W3C WebDriver server for Selenium
orbis --mcp                                    # MCP server over stdio
orbis --mcp --engine native                    # built-in engine only (default auto: built-in first, Chrome when needed)
orbis open https://example.com && orbis snap   # session daemon
ORBIS_A2A_TOKEN=secret orbis a2a --port 8787   # tools for other agents over A2A 1.0
orbis --eval https://example.com               # one shot: action map and Markdown
orbis fetch <url> --dump markdown|html|structured_data|action_map
orbis --no-stealth                             # stealth off
orbis --obey-robots --robots-agent MyCrawler   # respect robots.txt
orbis --no-cors                                # native engine: no CORS and SameSite rules (trusted pages only)
```

There are no `--cdp`, `--webdriver`, `--stealth` or `--headless` flags. Every flag: [CLI reference](https://github.com/memora-company/memora-orbis/blob/main/docs/cli-reference.md).

## Before you deploy

Orbis servers are meant for trusted networks. Read [Security](https://github.com/memora-company/memora-orbis/blob/main/docs/security.md) and [Production deployment](https://github.com/memora-company/memora-orbis/blob/main/docs/production-deployment.md) first. The short list:

- Page JavaScript is sandboxed, but the sandbox is not a security boundary. Run Orbis in an isolated container with no secrets when it visits sites you do not control.
- By default the server listens on `127.0.0.1` only. In a container use `--host 0.0.0.0`, set `ORBIS_API_KEY` and keep the port on a private network.
- With `ORBIS_API_KEY` set, the CDP, REST and WebDriver servers refuse requests that do not send it.
- Give each agent its own cookies with `agent.newContext()` or `agent.newTab(url, { isolated: true })`.
- Action maps show `[FILLED]` instead of what was typed. Passwords never appear.
- MCP agents can upload local files and write to `.orbis/`. Turn on the firewall (`--firewall standard`) when untrusted pages are involved.
- Production use needs a commercial license. See [License](#license).

## What Orbis does not do

Orbis does not lay out or paint the page: positions and sizes are estimates, a canvas cannot be drawn on, and audio and video do not play. It works well on server-rendered pages and pages with a moderate amount of JavaScript. Heavy client-side apps may not work; use `--engine chrome` for those.

Chrome or Edge is not needed to run Orbis. It is only used when:

- you pass `--engine chrome`, `--cdp-url`, `--chrome-profile` or `--headed`
- `--engine auto` sees that a page needs a real browser (an empty app shell or a JavaScript challenge)
- you take a screenshot or a PDF (rendered with JavaScript off; over CDP or WebDriver without Chrome you get a 1x1 placeholder)
- you use `createChromeRetryHook` or `--chrome-retry`

Orbis is not for pixel-exact visual tests, and it cannot get past strict bot checks such as Cloudflare Turnstile without a real browser.

The full list, with workarounds: [Limitations and known issues](https://github.com/memora-company/memora-orbis/blob/main/docs/limitations.md). Something broken? [Troubleshooting](https://github.com/memora-company/memora-orbis/blob/main/docs/troubleshooting.md).

## Documentation

Everything here is covered in more depth in the guides. Read them on [memora.company/orbis/docs](https://memora.company/orbis/docs) or in the [memora-orbis repository](https://github.com/memora-company/memora-orbis).

| Guide | Read it when you want to |
| :--- | :--- |
| [Getting started](https://github.com/memora-company/memora-orbis/blob/main/docs/getting-started.md) | install Orbis and run your first page and first agent |
| [Concepts](https://github.com/memora-company/memora-orbis/blob/main/docs/concepts.md) | understand snapshots, action IDs, diffs, forks and the two engines |
| [CLI reference](https://github.com/memora-company/memora-orbis/blob/main/docs/cli-reference.md) | look up a command or flag, including `daemon`, `a2a` and `credentials` |
| [MCP server guide](https://github.com/memora-company/memora-orbis/blob/main/docs/mcp.md) | set up an MCP client and see the inputs of all 47 tools |
| [TypeScript SDK](https://github.com/memora-company/memora-orbis/blob/main/docs/typescript-sdk.md) | use `OrbisAgent`, `OrbisBrowser` and `OrbisPage` from Node.js |
| [Python SDK](https://github.com/memora-company/memora-orbis/blob/main/docs/python-sdk.md) | use the `memora-orbis` Python client |
| [HTTP API](https://github.com/memora-company/memora-orbis/blob/main/docs/http-api.md) | call the `/orbis/*` REST endpoints |
| [Locators](https://github.com/memora-company/memora-orbis/blob/main/docs/locators.md) | pick elements reliably |
| [Playwright and Puppeteer](https://github.com/memora-company/memora-orbis/blob/main/docs/playwright-puppeteer.md) | point existing scripts at Orbis over CDP |
| [Selenium and WebDriver](https://github.com/memora-company/memora-orbis/blob/main/docs/selenium-webdriver.md) | run Selenium without chromedriver |
| [Framework integrations](https://github.com/memora-company/memora-orbis/blob/main/docs/integrations.md) | plug Orbis into LangChain, CrewAI, AutoGen, Browser-Use or Stagehand |
| [Sessions and authentication](https://github.com/memora-company/memora-orbis/blob/main/docs/sessions-and-auth.md) | log in once and reuse it, inject tokens, use the encrypted vault or import cookies |
| [Network, proxies and robots.txt](https://github.com/memora-company/memora-orbis/blob/main/docs/network-and-proxies.md) | send traffic through a proxy or respect robots.txt |
| [Stealth mode](https://github.com/memora-company/memora-orbis/blob/main/docs/stealth.md) | know what stealth changes and what it does not |
| [CAPTCHAs, bot checks and rate limits](https://github.com/memora-company/memora-orbis/blob/main/docs/challenges.md) | handle challenge pages and cooldowns |
| [Prompt injection firewall](https://github.com/memora-company/memora-orbis/blob/main/docs/prompt-injection-firewall.md) | write a policy, set domain rules, check the audit log |
| [Security](https://github.com/memora-company/memora-orbis/blob/main/docs/security.md) | read the threat model and the hardening checklist |
| [Production deployment](https://github.com/memora-company/memora-orbis/blob/main/docs/production-deployment.md) | run Orbis as a service |
| [Best practices](https://github.com/memora-company/memora-orbis/blob/main/docs/best-practices.md) | keep agent loops reliable and token costs low |
| [Use-case cookbook](https://github.com/memora-company/memora-orbis/blob/main/docs/use-cases.md) | copy a full recipe: research agent, RAG ingestion, price monitoring and more |
| [Limitations and known issues](https://github.com/memora-company/memora-orbis/blob/main/docs/limitations.md) | check whether your site will work |
| [Troubleshooting and FAQ](https://github.com/memora-company/memora-orbis/blob/main/docs/troubleshooting.md) | fix a common error |
| [Upgrading](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md) | move between versions, including 0.5.3 to 0.6.0, 0.4.0 to 0.5.0 and 0.5.x to 0.5.3 |

## Examples

Projects you can run, in [`examples/`](https://github.com/memora-company/memora-orbis/tree/main/examples):

- [`01-autonomous-agent`](https://github.com/memora-company/memora-orbis/tree/main/examples/01-autonomous-agent): snapshot, act, diff, fork and sessions with the TypeScript SDK
- [`02-playwright-cdp`](https://github.com/memora-company/memora-orbis/tree/main/examples/02-playwright-cdp): an existing Playwright script connected over CDP
- [`03-selenium-webdriver`](https://github.com/memora-company/memora-orbis/tree/main/examples/03-selenium-webdriver): Selenium in Python and TypeScript with no chromedriver
- [`04-dynamic-dropdown-wizard`](https://github.com/memora-company/memora-orbis/tree/main/examples/04-dynamic-dropdown-wizard): dependent dropdowns (country, then state) with stable locators and diffs
- [`05-browser-use-ai`](https://github.com/memora-company/memora-orbis/tree/main/examples/05-browser-use-ai): Browser-Use over CDP (experimental)
- [`06-mcp-server`](https://github.com/memora-company/memora-orbis/tree/main/examples/06-mcp-server): MCP configs and a raw JSON-RPC client

## Contributing

Bug reports, doc fixes and examples are welcome. Start with the [contributing guide](https://github.com/memora-company/memora-orbis/blob/main/CONTRIBUTING.md) and the [code of conduct](https://github.com/memora-company/memora-orbis/blob/main/CODE_OF_CONDUCT.md). Use the [bug template](https://github.com/memora-company/memora-orbis/blob/main/.github/ISSUE_TEMPLATE/bug_report.md) or the [feature template](https://github.com/memora-company/memora-orbis/blob/main/.github/ISSUE_TEMPLATE/feature_request.md). Please report security problems privately, as described in [SECURITY.md](https://github.com/memora-company/memora-orbis/blob/main/SECURITY.md).

## About Memora

[Memora](https://memora.company/) connects Slack, GitHub, Jira, Confluence, Linear, Notion, Google Drive and meeting transcripts into one memory your team can search, with citations.

- [Organizational Memory](https://memora.company/solutions/organizational-memory) keeps the reasoning behind decisions as they are made.
- [Enterprise Knowledge Search](https://memora.company/solutions/enterprise-knowledge-search) lets you ask one question across all your tools.
- [AI Meeting Notes](https://memora.company/solutions/ai-meeting-notes) links meeting decisions and action items to the code and tickets they touch.
- [Orbis](https://memora.company/orbis) is the browser in this package.

## License

Orbis Commercial & Community Evaluation License v1.0. See [LICENSE.md](https://github.com/memora-company/memora-orbis/blob/main/LICENSE.md). Personal development, learning, testing and evaluation are free. Commercial production use needs a license: `enterprise@memora.company`.

© 2026 Memora ([memora.company](https://memora.company)). All rights reserved.

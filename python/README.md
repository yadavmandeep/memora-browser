# memora-orbis: the Python client for Orbis

[Orbis by Memora](https://memora.company/orbis) is a headless browser for AI agents. You give it a URL. It gives back the page as Markdown plus a numbered list of everything you can click or type into. Your agent says "click @3", and Orbis does it.

This package lets you drive Orbis from Python. It is small, it has no dependencies outside the standard library, and it talks to an Orbis server over HTTP.

[![PyPI](https://img.shields.io/pypi/v/memora-orbis.svg?color=brightgreen)](https://pypi.org/project/memora-orbis/)
[![npm version](https://img.shields.io/npm/v/@memoracompany/memora-orbis.svg?color=blue)](https://www.npmjs.com/package/@memoracompany/memora-orbis)
[![Changelog](https://img.shields.io/badge/changelog-v0.6.0-blue.svg)](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md)

- Website: [memora.company/orbis](https://memora.company/orbis)
- Documentation: [memora.company/orbis/docs](https://memora.company/orbis/docs)
- Python SDK guide: [docs/python-sdk.md](https://github.com/memora-company/memora-orbis/blob/main/docs/python-sdk.md)
- Guides and examples on GitHub: [github.com/memora-company/memora-orbis](https://github.com/memora-company/memora-orbis)
- Changelog: [CHANGELOG.md](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md)
- Upgrading: [docs/upgrading.md](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md)
- The server on npm: [@memoracompany/memora-orbis](https://www.npmjs.com/package/@memoracompany/memora-orbis)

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

The numbers are for the Orbis server that this package talks to. The first line compares loading 100 local pages and the memory of 20 open tabs, both with small test pages. On live sites the network takes most of the time, so the difference is smaller: Orbis 0.6.0 was faster on 5 of the 6. Heavy live sites also narrow the difference in memory. JavaScript was on. None of the pages logged a script error in Orbis. Orbis does not load images or draw the page, which Chrome and Edge do, so part of the difference is work it skips. "Load" is the page's load event. By default `goto()` also waits for requests the page starts afterwards, which takes 0.5 to 1.5 more seconds on MDN, Wikipedia, GitHub and memora.company.

One Windows 11 laptop, January 2027, median of 3 runs. Network times change from day to day. Cold start is a single run: for Chrome and Edge it includes launching the browser, for Orbis it does not include starting Node.js or importing the package.

**Full reports:** [live websites](https://github.com/memora-company/memora-orbis/blob/main/reports/real-world-benchmark.md) · [speed and memory](https://github.com/memora-company/memora-orbis/blob/main/reports/benchmark-comparison.md) · [747 test cases in 44 suites](https://github.com/memora-company/memora-orbis/blob/main/reports/latest-report.md) · [how to run them yourself](https://github.com/memora-company/memora-orbis/blob/main/docs/testing-and-benchmarks.md)

## Contents

- [What you need](#what-you-need)
- [Install and start the server](#install-and-start-the-server)
- [Your first script](#your-first-script)
- [What a snapshot looks like](#what-a-snapshot-looks-like)
- [Methods](#methods)
- [Errors](#errors)
- [Browser-Use and LangChain](#browser-use-and-langchain)
- [The other 47 tools](#the-other-47-tools)
- [What's new in 0.6](#whats-new-in-06)
- [Running it in production](#running-it-in-production)
- [More documentation](#more-documentation)
- [License](#license)

## What you need

- Python 3.9 or newer
- Node.js 20 or newer on the machine that runs the Orbis server

## Install and start the server

```bash
pip install memora-orbis
```

Then start the server in a second terminal:

```bash
npx -y @memoracompany/memora-orbis@latest --port 9222
```

Keep the two on the same version. If you pin one, pin the other: `memora-orbis==<version>` with `@memoracompany/memora-orbis@<version>`.

The server only listens on `127.0.0.1`. If you set `ORBIS_API_KEY` for the server, every request has to send that key. The Python client picks up `ORBIS_API_KEY` from its own environment, or you can pass `api_key=`.

## Your first script

```python
from orbis import OrbisAgent   # "from memora import OrbisAgent" also works

agent = OrbisAgent.connect("http://localhost:9222")

snap = agent.goto("https://news.ycombinator.com")
print(snap.title, snap.interactive_count, snap.token_estimate)
print(snap.action_map_text[:1000])   # one line per element: "[@1] [link] ..."
print(snap.markdown[:1000])          # the page text

agent.act("@1")                              # click by action ID
agent.act("label:Email", "dev@example.com")  # type into a field
agent.act("text=Sign in")                    # click by visible text

print(agent.diff()["diff"]["summary"])       # what changed since the last snapshot

result = agent.fill_form(
    {"label:Email": "dev@example.com", "label:Password": "..."},
    submit="text=Sign in",                   # True, or a locator for the submit button
)
print(result["success"], result.get("skipped"))
```

`fill_form()` only fills the fields unless you pass `submit`. It returns `success: False` when a field was not found or a submit you asked for did not happen.

You can point at an element in many ways: `@1`, `@email`, `text=`, `label:`, `placeholder:`, `testid:`, `role:`, XPath and CSS. See [Locators](https://github.com/memora-company/memora-orbis/blob/main/docs/locators.md).

## What a snapshot looks like

On a login page, `snap.action_map_text` reads like this:

```text
=== INTERACTIVE ACTION MAP (4 elements) ===
[@1] [input] "Work email" type="email" placeholder="Work email"
[@2] [input] "Password" type="password" placeholder="Password"
[@3] [button] "Sign in" type="submit"
[@4] [link] "Forgot password?" href="/forgot"
```

Hand that to your model, let it pick `@3`, and call `agent.act("@3")`.

Action IDs follow the order of the page, so take a fresh snapshot before you use one. On pages with many links the full map can get long; [Best practices](https://github.com/memora-company/memora-orbis/blob/main/docs/best-practices.md) shows how to keep it short.

## Methods

| Method | What it does | Returns |
| :--- | :--- | :--- |
| `OrbisAgent.connect(base_url="http://localhost:9222", api_key=None, timeout=60)` | Connects to a running server | `OrbisAgent` |
| `goto(url)` | Opens a page | `OrbisSnapshot` |
| `snapshot(focus_selector=None, exclude_selectors=None)` | Reads the current page again, optionally just one part | `OrbisSnapshot` |
| `markdown()` | Gets the page text only | `str` |
| `act(target, text=None)` | Clicks, or types when you pass `text` | `dict` with `success`, `url`, `snapshot` |
| `select_option(target, value_or_text)` | Picks an option in a `<select>` | `dict` with `success`, `url`, `snapshot` |
| `fill_form(fields, submit=False)` | Fills several fields, and submits if asked | `dict` |
| `diff()` | Lists what changed since the last snapshot | `dict` with `diff` and `currentSnapshot` |
| `save_session(path)` / `load_session(path)` | Saves or restores cookies and storage | `dict` |
| `to_browser_use()` | Settings for Browser-Use | `dict` (`cdp_url`, `disable_security`) |
| `to_langchain_tools()` | LangChain tools (needs `pip install langchain`) | list of tools |

An `OrbisSnapshot` has `url`, `title`, `markdown`, `action_map_text`, `actions`, `token_estimate`, `interactive_count`, `challenge`, `challenge_cooldown_sec`, `blocked` and `raw`.

A click from `act()` behaves like a real click: it follows links and submits forms.

Session files live on the server's machine. They must be `.json` files inside the folder where the server was started, or inside `ORBIS_SESSION_DIR`.

`MemoraAgent` and `MemoraSnapshot` are older names for the same classes and still work.

Every option in detail: [Python SDK guide](https://github.com/memora-company/memora-orbis/blob/main/docs/python-sdk.md).

## Errors

Every error is a subclass of `urllib.error.HTTPError`, so code that already catches `HTTPError` keeps working.

| Exception | When you get it |
| :--- | :--- |
| `ChallengeDetectedError` | The page is a CAPTCHA, bot check, block page or 429, and the server runs with `--on-challenge stop`. Has `challenge` and `cooldown_sec`. |
| `ChallengeCooldownError` | Requests to this site are paused after a challenge (HTTP 429). Has `host` and `remaining_sec`. |
| `FirewallBlockedError` | The server's firewall refused the URL (HTTP 403). Has `rule` and `blocked_url`. |

Without `--on-challenge stop`, a challenge page loads like any other page and `snap.blocked` is `True`. Orbis tells you about challenges. It does not solve them.

```python
from orbis import OrbisAgent, FirewallBlockedError

# Server started with: npx -y @memoracompany/memora-orbis --port 9222 --block-sensitive-domains
agent = OrbisAgent.connect("http://localhost:9222")
try:
    agent.goto("https://mail.google.com/")
except FirewallBlockedError as e:
    print(e.rule, e.blocked_url)
```

More about challenge pages: [CAPTCHAs, bot checks and rate limits](https://github.com/memora-company/memora-orbis/blob/main/docs/challenges.md).

## Browser-Use and LangChain

```python
agent = OrbisAgent.connect("http://localhost:9222")

config = agent.to_browser_use()     # {"cdp_url": "http://localhost:9222", "disable_security": True}
tools = agent.to_langchain_tools()  # orbis_navigate, orbis_act, orbis_diff
```

Browser-Use connects to Orbis over CDP. Where you pass `cdp_url` depends on your Browser-Use version. CrewAI, AutoGen and others are covered in [Framework integrations](https://github.com/memora-company/memora-orbis/blob/main/docs/integrations.md).

## The other 47 tools

Orbis 0.5 has 47 MCP tools: tabs, waits, downloads, PDF, the network log, accessibility checks and more. They are not Python methods, but you can still call them from Python. Start the A2A server:

```bash
ORBIS_A2A_TOKEN=change-me npx -y @memoracompany/memora-orbis@latest a2a --port 8787
```

Then send it requests:

```python
import json, urllib.request

def a2a(tool, args, context_id=None, url="http://127.0.0.1:8787/a2a", token="change-me"):
    message = {"messageId": "m1", "role": "ROLE_USER", "parts": [{"data": {"tool": tool, "args": args}}]}
    if context_id:
        message["contextId"] = context_id
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "SendMessage", "params": {"message": message}}).encode()
    req = urllib.request.Request(url, body, {"content-type": "application/json", "authorization": f"Bearer {token}"})
    reply = json.load(urllib.request.urlopen(req))["result"]["message"]
    return reply["parts"][0]["text"], reply["contextId"]

text, ctx = a2a("browse", {"url": "https://example.com"})
text, ctx = a2a("tabs", {"action": "list"}, ctx)   # same browser session
```

Each `contextId` is its own browser session. The full tool list is in the [MCP server guide](https://github.com/memora-company/memora-orbis/blob/main/docs/mcp.md#tool-reference).

## What's new in 0.6

Existing Python code keeps working, so upgrading is one line:

```bash
pip install --upgrade memora-orbis
```

Upgrade the server to 0.6.0 at the same time. The news is on the server side: see [what can change for you](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-053-to-060).

The engine follows browser rules much more closely, so more pages work without Chrome. It is also faster than 0.5.3 and uses less memory.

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

Canvas drawing, real layout and media playback are still not part of the native engine: see [Limitations](https://github.com/memora-company/memora-orbis/blob/main/docs/limitations.md). Every change is in the [changelog](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md).

### Earlier versions

0.5.3:

- `OrbisAgent.connect(isolated=True)` gives an agent its own page, cookies and storage on a shared server.
- The server uses less memory, and pages find `MutationObserver`, `Worker`, `EventSource` and `indexedDB`.
- Snapshots include shadow DOM and leave out what a stylesheet hides.

0.5.2:

- Pages load over HTTP/2 when the site supports it, and each ES module runs once per page.
- Every page has its own prototypes, so a script on one page can no longer change another page.

0.5.0:

- 47 MCP tools, up from 23. You can reach all of them from Python through A2A, as shown above.
- A session daemon (`orbis open`, `snap`, `click`, `type`, `press`, `do`) that keeps one browser open between shell commands.
- PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML/RSS and ZIP URLs come back as Markdown.
- With the firewall on, Orbis asks before text read on one site is typed or sent to another.

Server changes that may affect you are listed in the [upgrade guide](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md). Everything else is in the [changelog](https://github.com/memora-company/memora-orbis/blob/main/CHANGELOG.md).

## Running it in production

- All Python clients of one server share one page. Run one server per agent or worker that works in parallel.
- The client waits up to 60 seconds per call (`timeout=`). The server gives each page load up to 20 seconds by default.
- Read [Security](https://github.com/memora-company/memora-orbis/blob/main/docs/security.md) and [Production deployment](https://github.com/memora-company/memora-orbis/blob/main/docs/production-deployment.md) before you let anything outside your machine reach the server.

## More documentation

Read the guides on [memora.company/orbis/docs](https://memora.company/orbis/docs) or in the [memora-orbis repository](https://github.com/memora-company/memora-orbis). The server has its own [README on npm](https://www.npmjs.com/package/@memoracompany/memora-orbis).

| Guide | Read it when you want to |
| :--- | :--- |
| [Python SDK guide](https://github.com/memora-company/memora-orbis/blob/main/docs/python-sdk.md) | see every method, option and error in this package |
| [Getting started](https://github.com/memora-company/memora-orbis/blob/main/docs/getting-started.md) | install Orbis and write your first agent in Python |
| [Concepts](https://github.com/memora-company/memora-orbis/blob/main/docs/concepts.md) | understand snapshots, action IDs, diffs and the two engines |
| [Locators](https://github.com/memora-company/memora-orbis/blob/main/docs/locators.md) | pick elements reliably |
| [HTTP API](https://github.com/memora-company/memora-orbis/blob/main/docs/http-api.md) | call the server without this package |
| [Framework integrations](https://github.com/memora-company/memora-orbis/blob/main/docs/integrations.md) | plug Orbis into LangChain, CrewAI, AutoGen or Browser-Use |
| [Sessions and authentication](https://github.com/memora-company/memora-orbis/blob/main/docs/sessions-and-auth.md) | log in once and reuse the session |
| [CAPTCHAs, bot checks and rate limits](https://github.com/memora-company/memora-orbis/blob/main/docs/challenges.md) | handle challenge pages and cooldowns |
| [Prompt injection firewall](https://github.com/memora-company/memora-orbis/blob/main/docs/prompt-injection-firewall.md) | limit what an agent may do and where it may go |
| [MCP server guide](https://github.com/memora-company/memora-orbis/blob/main/docs/mcp.md) | see the inputs of all 47 tools |
| [CLI reference](https://github.com/memora-company/memora-orbis/blob/main/docs/cli-reference.md) | look up a server flag, `daemon` or `a2a` |
| [Use-case cookbook](https://github.com/memora-company/memora-orbis/blob/main/docs/use-cases.md) | copy a full recipe |
| [Troubleshooting and FAQ](https://github.com/memora-company/memora-orbis/blob/main/docs/troubleshooting.md) | fix a common error |
| [Upgrading](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md) | move between versions |

Found a bug? See [CONTRIBUTING.md](https://github.com/memora-company/memora-orbis/blob/main/CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](https://github.com/memora-company/memora-orbis/blob/main/SECURITY.md).

## License

Orbis Commercial & Community Evaluation License. See [LICENSE.md](https://github.com/memora-company/memora-orbis/blob/main/LICENSE.md). Personal development, learning, testing and evaluation are free. Production use needs a commercial license: [enterprise@memora.company](mailto:enterprise@memora.company).

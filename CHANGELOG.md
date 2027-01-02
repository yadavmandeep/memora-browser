# Orbis Changelog

All notable changes to the Orbis headless browser engine (`@memoracompany/memora-orbis` on npm and `memora-orbis` on PyPI) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.6.0] - 2027-01-01

The native engine follows browser rules much more closely. Some of them can change a setup that works today: read [Upgrading from 0.5.3 to 0.6.0](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-053-to-060) first.

### Added
- **CORS on the native engine, on by default.** What a page requests with `fetch()`, `XMLHttpRequest`, `EventSource`, `sendBeacon()`, module scripts and `<script crossorigin>` follows the rules of browsers: another origin's answer is readable only if that origin allows it, with preflights, `mode`, `credentials` and `redirect`. Before, any page could read any site with the cookies of the session. The console says why a request was blocked.
- **`SameSite` cookies on the native engine, on by default.** `Strict`, `Lax` and `None` are enforced; a cookie without the attribute counts as `Lax`. The attribute is kept in saved sessions and over CDP, WebDriver and the switch to Chrome.
- `Referer` (with the page's referrer policy), `Origin` and `Sec-Fetch-Site` are sent as in Chrome for links, forms, scripts and page requests.
- `--no-cors` / `network.cors: false` turns these rules off.
- **XPath for page code:** `document.evaluate()`, `createExpression()`, `XPathEvaluator`, `XPathResult`, with namespaces.
- **Elements as variables:** `<div id="menu">` is `window.menu`, a control of a form is `form.email`, a form of the document is `document.search`.
- **`<dialog>`:** `show()`, `showModal()`, `close()`, `requestClose()`, `returnValue`, `:modal`, `<form method="dialog">` and Escape, with the events of browsers. A closed dialog is hidden.
- `cookieStore` with change events (secure pages), `new Audio()` and the members of `<audio>` and `<video>` (nothing is played: `play()` is rejected as in a browser without a matching codec), `form.reset()`, `defaultSelected`, `iframe.sandbox`, `delegatesFocus`, `shadowRoot.activeElement`, `ToggleEvent`, `CSSStyleDeclaration`, and `classList =`, `relList =`, `part =`, `style =`.
- **Form checks:** `checkValidity()`, `reportValidity()`, `setCustomValidity()`, `validity`, `validationMessage`, `willValidate`, and `:valid`, `:invalid`, `:in-range`, `:out-of-range`.
- **Text fields and typed inputs:** `selectionStart`, `selectionEnd`, `selectionDirection`, `setSelectionRange()`, `setRangeText()` and the `select` event; `valueAsNumber`, `valueAsDate`, `stepUp()`, `stepDown()`; `select.add()`, `remove()`, `item()` and `length`.
- **Errors reach the page:** `window.onerror`, `unhandledrejection` and `rejectionhandled`. An error the page handles is not written to the log.
- `Range`, `Selection`, `TreeWalker`, `NodeIterator`, `DOMParser` and `XMLSerializer` for XML, `FileReader`, `localStorage.name = value`, and the selectors of CSS Selectors 4 that need no layout (`:has()`, `:is()`, `:where()`, `:nth-child(… of …)`, `:dir()`, `:lang()`).
- **Forms:** the `formdata` event and `FormDataEvent`, `new FormData(form, submitter)`, `text/plain` forms, `target` of forms and links that names a frame, `select.options` that can be written to (`options[0] = new Option(…)`, `options.length = 0`, `add()`, `selectedIndex`), `form[0]`, `select[0]` and `autocomplete`.
- `document.elementFromPoint()` and `elementsFromPoint()` answer from the estimated layout.
- **Scripts run while the page is read**, as in browsers: each one sees the elements above it and none below. `document.write()`, `writeln()`, `open()` and `close()` work, while the page loads and later, also for frames that a page writes.
- **`getComputedStyle()` works out every property** from the stylesheets, inheritance, custom properties, `calc()` and the browser's own defaults. `document.styleSheets`, `insertRule()`, `deleteRule()`, `new CSSStyleSheet()` and `adoptedStyleSheets` can be read and changed by page code, and `CSS.supports()` and `CSS.escape()` answer as browsers do.
- **Web components:** customized built-ins (`is="…"`), form-associated elements with `ElementInternals`, `slotchange`, `slot.assign()`, declarative and clonable shadow roots, `setHTMLUnsafe()`, `getHTML()`, scoped registries, `:state()` and the Tab order through shadow trees.
- **Popovers and button commands:** `showPopover()`, `popovertarget`, `command` and `commandfor`, with light dismiss and Escape.
- **`element.animate()`** and the Web Animations API. Values change with time as in a browser; nothing is drawn. CSS transitions and animations do not run.
- `IntersectionObserver` and `ResizeObserver` with margins, thresholds and real entries, `FontFace` and `document.fonts`, pointer capture, the table API (`rows`, `insertRow()`…), every stream class, `console.table()`, `group()`, `time()` and `count()`, `window.event`, and text edits with `document.execCommand()`.
- **Requests in `performance`:** `getEntriesByType('resource')` and `PerformanceObserver` list scripts, stylesheets, `fetch()` and `XMLHttpRequest`, with sizes and times only where the server allows it.
- `import()` in classic scripts, module addresses relative to the script file, `performance.timing`, the `navigation` entry, `DOMPoint`, `DOMRect`, `DOMQuad` and `DOMMatrix`.
- **`moveBefore()`**: moves a node and keeps its focus, frames and open dialogs, with `connectedMoveCallback` for custom elements. `outerText`, and attributes of processing instructions.
- **Text tracks of `<video>`:** `textTracks`, `addTextTrack()`, `track.track`, `VTTCue`. Subtitle files are not loaded. Pages that looked for them stopped with an error.
- `canvas.getContext()` answers `null`, `toDataURL()` `data:,` and `toBlob()` `null`, as browsers do when they cannot draw. The functions were missing, and some pages drew themselves again and again until their script was stopped.

### Fixed
- **`<base href>` counts for `link.href`**, and frames without an address of their own resolve addresses as the page around them does.
- **`Object.defineProperty(window, name, { writable: false })` lost the value** of the property. Consent managers and other scripts that protect a function this way stopped the page's code after them.
- **What a page draws with `requestAnimationFrame()` or `requestIdleCallback()` is waited for**, like its short timers. Before, the page could be read without it.
- **`innerText` is the text that is shown**, with line breaks between blocks, tabs between table cells, collapsed spaces and `text-transform`, and without what CSS hides. Before, it was `textContent`. Writing it turns line breaks into `<br>`.
- **Pages that change and measure in turns are faster.** A new node or a written attribute made the engine match every CSS rule against every element again. Now only the rules whose answer can change are asked again. On a recorded news page with 3,000 such rules this took a third off the processor time.
- **The `load` event of a script comes right after the script.** Other scripts and timers could run in between, and `document.currentScript` was still set.
- **`<details name="…">`**: only one of a group is open. `toggle` fires however `open` was changed, a fragment of the address opens the `<details>` it is in, and Enter and Space work on `<summary>`.
- A button replaces the `submit()` its click listener called, and a form taken out of the page by a `formdata` listener is not sent.
- `document.name` finds `<object>` by `id` and `<img>` by both, `document.body` can be assigned, and `document.title` follows the rules for SVG and XML.
- `touchstart`, `touchmove` and `wheel` listeners on the window, document and body are passive unless the page says otherwise, and pages can detect the `passive` option.
- Members of DOM classes called on a wrong object, or with too few arguments, throw the `TypeError` of the page, and are listed by `for…in` as in browsers.
- **Large pages are faster:** the address of every link was worked out with a search through the whole document (4.5 of 9 seconds on one page), and repeated `getElementById()` and simple `querySelector()` calls are answered from an index.
- **Session history is that of browsers:** `history.state`, `pushState()`, `go()`, `hashchange` and entries of frames, in the order and with the events of the HTML Standard.
- **Handlers written as attributes** (`onclick="…"`) and as properties exist for every event, also on `<body>` for the window, keep their place among the listeners and can stop the default action.
- **A page could end the Orbis process** by calling a method of a stream on a wrong object, and objects of Node.js reached page code through stream callbacks.
- `Array.isArray()` no longer takes the result of `querySelectorAll()` for an array, and arrays the engine hands to a page belong to the page.
- `checkVisibility()` honours its options, and `composedPath()` and `relatedTarget` hide what is in a closed shadow tree.
- A server that ends HTTP/2 connections (`GOAWAY`) is asked again over HTTP/1.1. A failed `import()` rejects with a `TypeError`.
- A script tag with an empty `src` fires `error` and no longer runs its text.
- **Clicks made by page scripts do something.** `click()` and a dispatched `MouseEvent` ran the listeners only. Now they follow the link, check the box, submit or reset the form, open `<details>` and pass from a label to its control, as in browsers. Engine clicks use the same code: a click on a label reaches its control, links to a place in the page change `location.hash`, and `javascript:` links run.
- **`location` can be assigned.** `location = url`, `location.hash`, `search`, `pathname` and the other parts had no effect. A new hash changes the address without a page load and fires `popstate` and `hashchange`. `history.back()` answers in a later task, as in browsers.
- Events of the engine are instances of the page's classes (`PointerEvent`, `FocusEvent`, `KeyboardEvent`...) with `isTrusted`; before, many were plain objects.
- `textContent` left HTML comments in, `textarea.value` was empty until something was typed, and `Object.keys(element.dataset)` and `delete element.dataset.x` did not work.
- `focus()` does nothing on elements that cannot have the focus, are hidden, disabled or inert. `document.activeElement` is the host for an element in a shadow tree.
- `getComputedStyle()` follows the element and cannot be written to. SVG elements are `SVGElement`, not `HTMLElement`, and `createElementNS()` keeps the namespace.
- `form.submit()` and links clicked in scripts of `page.evaluate()` (CDP) and `executeScript` (WebDriver) navigate.
- **`import-session` lost cookies.** Cookies with an expiry date were dropped, because seconds were read as milliseconds, and `#HttpOnly_` lines of Netscape files were skipped as comments.
- **Filled fields reach React.** On the native engine, `fill`, `memora_fill_form`, `page.type()`, `fillForm()` and Playwright's `fill()` put text into a field that React did not notice: it disappeared with the next render, while Orbis reported success. Checkboxes in `fillForm()` had the same problem. `act('type')` worked, but React's `onChange` ran twice per key; now it runs once.
- `HTMLInputElement.prototype` has its own `value` and `checked`, and `HTMLTextAreaElement`, `HTMLSelectElement` and `HTMLOptionElement` their own `value`. Scripts that take the native setter from there failed before.
- **Text in windows-1252 on Node.js 20:** curly quotes, dashes and the euro sign in pages, documents and forms of that encoding were read as control characters. Node.js 22 was not affected.
- **Pages with slow API calls are not read too early.** The Chrome engine waits up to 6 seconds (before: 1.5) for the calls a page load or an action started, and for the calls their answers lead to. The native engine waits up to 5 seconds after an action (before: 2). A request that a server holds open delays only the first visit.
- **Two frames that used each other's window could stop a page**: each ran the other's promise queue until the stack was full.
- A `form="id"` attribute decides the form of a control also when the control is inside another form, and `atob()` and `btoa()` refuse invalid text.
- **Forms around table rows** (`<table><form><tr>…`) own their fields. Before, they were sent empty.
- **A form sent inside a frame** fires `load` on the frame element, so that pages waiting for the answer go on.
- What a form sends follows the HTML Standard: no fields of a disabled `<fieldset>`, no disabled options, the coordinates of an image button, line breaks as CRLF, `formaction=""` as the address of the page, and names and texts in the encoding of the page.
- Of several radio buttons checked in the HTML only the last one is. `selected` and `checked` follow the user and scripts: writing the attribute later changes only what `reset()` restores.
- `document.title` has no extra white space, and `Object.prototype.toString.call()` gives `[object HTMLInputElement]`, `[object Window]` and so on, not `[object Object]`.
- A click on a link or other interactive content inside a `<label>` no longer clicks the control of the label.
- Text and XML files in a frame are documents the page can read.

### Changed
- Redirects of page requests are followed one by one: each hop passes the firewall and robots.txt, and its cookies are kept.
- Calls to `goto()` count as the user's own navigation: all cookies of the site are sent, and no `Referer`.
- `fillForm()` fires no events for a checkbox or radio button that already has the wanted state, and fires `click` when it changes one, as in browsers.
- `'oninput' in document`, `'onclick' in element` and the like are true for the events the engine fires.
- Node.js 20.19 or newer is required (before: 20.0), because of css-select 7.
- **A form with invalid fields is not sent** by a click on its button, by Enter or by `requestSubmit()`, as in browsers. The page console says which field and why. `novalidate`, `formnovalidate`, `form.submit()` and the engine's own `submitForm()` send it anyway.
- Elements only have the properties of their class: `'value' in div` is false. An unknown element is an `HTMLUnknownElement`.
- `querySelector()` throws `SyntaxError` for an invalid selector, `removeChild()` throws when the node is not a child, `innerHTML` keeps comments, and `children`, `childNodes` and `getElementsBy…()` follow the document.
- `getAttribute('value')` and `hasAttribute('checked')` in page code return what the HTML says, not what the user entered. `input.value` is cleaned as in browsers: an invalid number or date is empty.
- `load` waits for the frames of a page.
- Enter in a field sends a form without a submit button only if it has one text field, as in browsers. Use `form.requestSubmit()` or the engine's `submitForm()` for the others.
- Pages load about 5 % faster than in 0.5.3 and take less memory, although each page has more APIs (100 local pages: about 325 ms against 345 ms; 10 open tabs: 89 MB against 93 MB, both versions measured on the same machine). What a page does not use (history, events, Node's own fetch library) is now made only when it is first needed.

### Security
- An `Authorization` header is not passed on when a navigation or resource is redirected to another origin.
- Cookies for a whole public suffix (`Domain=com`, `Domain=github.io`) are refused.
- `ws`, `parse5` and `css-select` are updated to versions without known vulnerabilities (`npm audit --omit=dev` reported 5 affected packages).

---

## [0.5.3] - 2026-12-30

### Added
- **`memora_cache` replay goes on after a stop.** `fix: "@id"` uses another element for the failing step and keeps it in the recording; `from: <step>` goes on after a step you did yourself. `stop` takes `expect`, text every replay must find at the end. `memora_extract` and `memora_extract_schema` are recorded: as the last step, the replay returns their data instead of a page.
- **Replay does not send twice.** A step that sent something (a form post, an API call other than GET) is not tried again when it fails. If a run ended before the task was complete, also by a crash, the next one with the same parameters does not start unless you pass `rerun: true`. Such a step also no longer picks one of several equal elements.
- **`waitUntil: 'ready'`** in `page.goto()`, `network.waitUntil` and `--wait-until <mode>` (native engine). Like `'load'`, but does not wait for prefetches, for requests and timers of other sites' scripts, or for timers that keep restarting themselves. Requests of the page itself are still waited for, so sites without such extra work load in the same time.
- **Page APIs of the native engine:** `MutationObserver` calls its callbacks. `Worker` (classic and module), `SharedWorker`, `MessageChannel`, `BroadcastChannel`, `EventSource`, `indexedDB`, service workers and `caches` exist. Workers share the thread of the page; databases and caches live in memory; service workers answer `fetch()` and XHR, not navigations. `--no-service-workers` turns service workers off.
- **Stylesheets decide what is hidden.** Snapshots, Markdown, `waitForSelector` and WebDriver `displayed` leave out elements hidden by `display: none` or `visibility: hidden` in `<style>`, linked sheets and `@import`. `--no-stylesheets` restores the old behaviour.
- **Shadow DOM** is part of snapshots and Markdown, with slots in their place.
- **HTTP sessions:** `POST /orbis/sessions` gives a client its own page and cookies; send the ID in `X-Orbis-Session`. `--max-sessions` and `--session-idle-timeout` now apply to them too.
- `GET /metrics` (Prometheus) and `GET /health` on the CDP and WebDriver servers.
- `--max-memory <mb>`: over the limit, idle pages are closed and new ones refused.
- `--supervise` runs the server in a child process and starts it again when it crashes or hangs. `orbis_restarts_total` counts it.
- **WebDriver:** frames, shadow roots, dialogs and `/print`. Dialogs are answered when they open; the capability `orbis:dialogAnswer` sets the answer.
- **PDF over CDP:** Playwright `page.pdf()` works when Chrome or Edge is installed.
- **Frames:** `parent`, `top`, `frameElement`, `contentWindow` and `postMessage` connect a page and its iframes, also between origins.
- **Sessions in the SDKs:** `OrbisAgent.connect(isolated=True)` in Python, `openSession()` on the TypeScript remote agent.
- Limits: responses over 100 MB (`--max-response`) and request bodies over 64 MB are refused.

### Changed
- `--recycle-after` only gives unused memory back. It used to close pages that were in use.
- `GET /health` answers without the API key, with the status only.
- A server on a loopback address without an API key refuses requests with a foreign `Host` (DNS rebinding).
- A page load downloads the page's stylesheets, so it makes more requests than before.
- The 5 second limit covers all page code. Endless promise chains, async functions, timers, event handlers and workers used to block the process for good.
- Pages with scripts load about 2 ms slower than in 0.5.2 (median 10.9 ms against 8.8 ms on a local test page), because each page has more APIs and its own promise queue.
- `goto()` and `waitForIdle()` no longer wait for `keepalive` requests (analytics), nor for one-shot timers longer than 500 ms (before: 1000 ms). For content a page shows after a longer delay, wait for the element or text.
- The network log (`memora_network`) also lists scripts and stylesheets answered from the cache.

### Performance
- Scripts and ES modules are cached per browser context while their `Cache-Control` or `Expires` headers allow it, as stylesheets already were. Opening more pages of a site no longer downloads its scripts again. Responses that vary by cookie are not cached, and request interception, mocks and offline emulation bypass the cache.
- The published bundles are minified but no longer string-encrypted. Decoding the strings at run time slowed down large pages and startup.
- Common CSS selectors (tags, classes, ids, attributes, `:not()` and combinators) are matched directly instead of through css-select, for page styles as well as `querySelectorAll`, `matches` and `closest`.
- The timezone and locale wrappers around `Date` and `Intl` are installed only when emulation sets one.

### Fixed
- `document.createTextNode(42)` and `textNode.textContent = 42` store text, as in browsers. Snapshots and Markdown failed with `node.data.replace is not a function` on pages that did this.
- Pages in other encodings than UTF-8 are decoded by their header, byte order mark or `<meta charset>`.
- `fetch(new Request(url, { method, headers, body }))` in a page sends the method, headers and body of the request.
- An error in a REST handler answers with an error instead of ending the process.

---

## [0.5.2] - 2026-12-23

### Added
- Native `waitUntil: 'load' | 'domcontentloaded' | 'commit'` option in `page.goto()`.

### Performance
- **HTTP/2 multiplexing:** direct HTTPS requests to an origin run concurrently on one HTTP/2 connection. Origins without HTTP/2 get parallel HTTP/1.1 connections, requests with side effects get their own connection, and WebSocket handshakes always use HTTP/1.1.
- **O(N) semantic distillation (`src/distiller/semantic-tree.ts`):** O(1) `#id`/`.class` exclude matching, pre-indexed `<label for>` map, and top-down visibility pruning (`1.5×–2.0×` faster `snapMs`). 500 pages in a row load and distil at `467.7 pages/sec` (`p50 1.62 ms · p95 4.73 ms · p99 6.56 ms`).
- **One ES module graph per page:** each module is downloaded, compiled and evaluated once, however many `<script type="module">` tags import it, and `import()` chunks load only when the page asks for them.

### Fixed
- Module scripts follow browser semantics: shared module state, import cycles, top-level `await`, `export *`, `import()` with computed paths (network only), `import.meta.resolve` and import map prefixes.
- Chrome engine: checking a box that submits its form no longer fails with a timeout after the action worked.
- An action ID never acts on another element. When the element behind `@3` had left the page, `act('@3')` could click a different one and report success. It now returns `false` (an error in MCP). An element that moved, or that a framework re-rendered, keeps its ID.
- The update notice appears only when a newer version exists. 0.5.1 could suggest "updating" to 0.5.0.
- Page errors in `fetch().then(...)` chains, `requestAnimationFrame` and `requestIdleCallback` callbacks no longer end the host Node process; they go to the page console.
- Microtasks run between classic scripts with `document.currentScript` still set.
- `<script nomodule>` is skipped, as in every browser with ES modules. Legacy polyfills used to run and could break pages opened later in the same process.
- `classList` and other token lists are readable by index (`el.classList[0]`).
- `CDPServer.stop()` disconnects connected clients; it used to wait until they left on their own.
- Pages no longer share prototypes. A script patching `Element.prototype`, `URL.prototype`, `classList`, storage or `location` used to change every page of the process, and could change `Object.prototype` of the host application. Each page now has its own, and its patches apply to its own elements, as in browsers. Engine code (snapshots, selectors, forms) does not run through page patches of attribute and tree methods.
- `el.constructor` is the element's class (`HTMLDivElement`), and `response.json()` and `structuredClone()` return objects of the page's own realm.
- Each page has its own `performance` timeline. Pages used to see the marks and requests of other pages and of the host application.
- Snapshots of long lists of similar elements no longer count siblings again for every element.
- DOM members frameworks need: custom elements, `attachShadow` and slots, `<template>.content`, document fragments, `TreeWalker`/`NodeIterator`, `insertAdjacentHTML`, `before`/`after`/`replaceWith`/`replaceChildren`, a full `classList`, `HTML*Element` classes, `crypto`, `DOMParser`, streams, `navigator.sendBeacon` and `location.origin`. Shadow trees are not part of snapshots, Markdown or selectors yet.
- Exposed `AbortSignal` in `src/runtime/v8-sandbox.ts` alongside `AbortController`.
- Aligned MCP native screenshot test assertion in `tests/test-screenshots-all.ts` to `DEFAULT_VIEWPORT` (`1280×800`).

---

## [0.5.1] - 2026-12-22

- Documentation updates.

---

## [0.5.0] - 2026-12-22

The MCP server now has 47 tools (up from 23). This release also adds a session daemon, an A2A server, a cross-site data-flow check in the firewall, and text extraction for PDF, Office, CSV and JSON files.

If you are on 0.4.0, read [Upgrading from 0.4.0 to 0.5.0](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-040-to-050) first. Seven changes can affect a setup that works today.

### Added

#### MCP actions and navigation
- `memora_act` accepts `click`, `dblclick`, `rightclick`, `type`, `fill`, `press`, `hover`, `focus`, `select`, `check`, `uncheck`, `scroll`, `upload` and `drag`, plus `modifiers`, `button` and `clickCount`. 0.4.0 accepted only `click` and `type`.
- `memora_navigate` (back, forward, reload) and `memora_tabs` (list, new, switch, close).
- `memora_wait` waits for a selector, text, URL, load state, JavaScript condition or a fixed time.
- `memora_dialog` lists the `alert`, `confirm` and `prompt` dialogs that were answered, and sets whether later ones are accepted or dismissed.
- `memora_snapshot` returns the current page without navigating. Options: `interactiveOnly`, `maxDepth`, `selector`, `compact`.
- `memora_frames` lists the page's iframes, including cross-origin ones. The native engine now loads iframe documents and includes them in snapshots; in 0.4.0 they were empty.
- `memora_emulate`, and the flags `--device`, `--viewport`, `--locale`, `--timezone`, `--geolocation` and `--color-scheme`. Call `memora_emulate` with `{ "listDevices": true }` for the device names.
- `memora_download` saves a file by URL or by clicking an element. The firewall gates it with the `download` capability.
- `memora_pdf` saves the page as a PDF.
- `memora_network` shows the request log, mocks requests and exports HAR 1.2. Credential headers and filled secrets are redacted.
- `memora_engine` shows which engine is in use and the per-domain choices made by `--engine auto`. It can also switch engines.
- `memora_cache` records the tool calls of a task and replays them without the model, or compiles them to a script in `.orbis/skills/`. Typed text becomes a parameter. Passwords are not stored.
- Delta views: `memora_browse` with `"mode": "delta"` and `orbis snap --delta` return only what changed since the last view of the same document.
- Action IDs are stable within a document. An element keeps its `@id` even when other elements are inserted before it. After a navigation, numbering starts again at `@1`.
- `--engine auto` falls back per domain. Each page loads in the native engine first. If the result is an empty app shell, a JavaScript challenge, or a 403/429 behind a challenge, Orbis loads it again in Chrome and records the choice for that domain in `.orbis/engine-cache.json`.

#### Chrome connection
- `--cdp-url <url>` attaches to a Chrome you started yourself (`chrome --remote-debugging-port=9222`), so its logins are available.
- `--chrome-profile <dir>` uses a Chrome user-data directory that persists between runs.
- `--headed` shows the Chrome window.

#### Documents
- PDF, DOCX, PPTX, XLSX, CSV/TSV, JSON, XML/RSS, Markdown, plain text and ZIP responses are converted to Markdown on both engines. Images and other binaries are identified but not converted. The type is detected from the first bytes, then `Content-Type`, then the file extension. No new dependencies.
- `memora_browse` returns the whole document instead of a 4,000-character preview.
- TypeScript exports: `extractDocument()`, `detectDocumentKind()`, `page.getDocumentExtraction()`.

#### Session daemon
- New commands: `orbis daemon start|stop|status|list|tools`, and `orbis open <url>`, `snap [--delta]`, `click <target>`, `type <target> <text>`, `press <key> [target]`, `do <tool> [json]`.
- The daemon runs the MCP server in the background with the same tools, firewall and flags. The page, cookies and `@refs` are kept between commands.
- It listens on a local socket (a named pipe on Windows). Each call must send the token stored in `~/.orbis/daemon/<session>.json`.
- `--session <name>` or `ORBIS_SESSION` selects a session; each session has its own browser.
- The daemon exits after `--idle-timeout` seconds without a command (default 1800, `0` disables it).
- Firewall confirmations are asked in the terminal that ran the command. If that is not an interactive terminal, for example an agent's shell or a pipe, the action is refused.

#### A2A 1.0 server
- `orbis a2a --port 8787` serves an Agent Card at `/.well-known/agent-card.json` with one skill per tool, and handles `SendMessage` at `/a2a`.
- A message with the data part `{"tool": "browse", "args": {...}}` runs that tool. Each `contextId` gets its own browser. There are at most `--max-sessions` of them (default 8), and each closes after 15 minutes without use.
- Requests need a bearer token from `ORBIS_A2A_TOKEN`. If it is not set, one is generated and printed.
- Actions the firewall marks `confirm` are refused, since there is nobody to approve them.

#### Prompt injection firewall
- New setting `dataFlow.crossSite` (`confirm`, `deny` or `allow`). Orbis keeps the page text shown to the agent, per site. If the agent then types, fills, runs, stores or puts into a URL or search query a run of at least `dataFlow.minLength` characters (default 10) that came from a different site, Orbis asks first. Matching is done on characters, so it does not depend on the page language.
- The check runs in the MCP server, the daemon, the A2A server, and in `OrbisAgent` for text passed through `observe()` (answer with `onConfirm`). `DataFlowGuard` is exported for other agent loops. CDP and WebDriver clients are not checked.
- A form that a page submits from its own script (for example `onchange="this.form.submit()"`) is stopped before the request is sent and goes through the `submit` gate.

#### Logins
- `memora_vault_fill` types a secret into a field by reference: `env:`, `file:`, `op://` (1Password CLI) or `bw:` (Bitwarden CLI). The value is removed from tool output, traces, HAR files and cache recordings.
- Each secret can only be filled on the origins it is bound to: `--origin` for entries in the credentials file, `--secret-bindings` for the other reference types. A reference with no binding is refused.
- `orbis credentials set <entry> --field password --origin https://site` adds an entry to the encrypted credentials file (scrypt, AES-256-GCM). Values are read from a hidden prompt, not from the command line. Pass the file with `--credentials` and the passphrase in `ORBIS_CREDENTIALS_PASSPHRASE`.
- `memora_totp` fills the current TOTP code. `memora_otp` waits for an emailed or texted code from `--otp-url` or `--otp-file`.
- `memora_passkey` adds a virtual passkey authenticator to the tab (Chrome engine only).

#### Request signing, WebMCP and payments
- `--wba-key`, `--wba-agent` and `--wba-serve` sign requests with an Ed25519 key following draft-ietf-webbotauth-httpsig-protocol (RFC 9421). Both engines sign redirect hops, subresources, page `fetch()` calls and iframes.
- `memora_webmcp` lists and calls tools that a page registers through WebMCP.
- `memora_pay` handles HTTP 402 (x402) responses: it quotes the price and pays only after a person approves in the MCP client. It is disabled unless `--payment-policy <file>` is given. Only a test signer is included, so no real money is moved.

#### Live view and recording
- `memora_live` serves a live view of the page on 127.0.0.1, protected by a token. On the Chrome engine a person can take control (`--live-port`, `--live-takeover`).
- `memora_record_video` records the tab to MP4 when ffmpeg is available (`--ffmpeg <path>`), otherwise to an HTML replay.

#### QA
- `memora_a11y` checks alt text, form labels, button and link names, page language and title, heading order, ARIA roles and references, focusable elements inside `aria-hidden`, positive `tabindex`, viewports that block zoom, and duplicate ids. On Chrome it also measures text contrast. Each issue lists the WCAG criterion, impact and element.
- `memora_vitals` (Chrome engine) reports LCP, CLS, INP, FCP and TTFB with good / needs improvement / poor ratings. These are lab measurements.
- `memora_visual` saves a screenshot baseline and later compares against it, returning the changed pixels, the changed area and `<name>.diff.png`.

#### Cookie banners and overlays
- `memora_declutter` and `--declutter [hide|reject]` hide consent banners and overlays that cover the page, and restore scrolling if they locked it. Banners are detected from the markup of 18 consent platforms, other overlays from their position and size.
- Cookies are never accepted. `hide` makes no choice; `reject` calls the platform's own reject-all. Page headers, navigation, login dialogs and the focused field are left alone, and elements are hidden rather than removed.

### Changed

These can need action; see the [upgrade guide](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-040-to-050).

- `--engine auto` (the default) now starts with the native engine. In 0.4.0 it used Chrome or Edge whenever one was installed. Pass `--engine chrome` for the old behaviour.
- `memora_browse` no longer truncates. 0.4.0 cut the Markdown at 4,000 characters and the action map at 80 entries. Use `maxActions`, `interactiveOnly`, `maxDepth`, `selector`, `focus`/`exclude` or `"mode": "delta"` to get smaller replies.
- `memora_act` and `memora_fill_form` now reply with what changed instead of the full action map (0.4.0 returned up to 50 actions). Earlier `@ids` stay valid. Pass `"snapshot": "full"` for the whole page.
- `file:` URLs and browser-internal schemes (`chrome://`, `view-source:`, `devtools:`, `edge:` and others) are refused as top-level navigations on both engines, because they let an agent read local files. Use `--allow-file-urls` to allow them.
- With `--firewall standard` or `strict`, cross-site data flows now ask for approval. Set `"dataFlow": { "crossSite": "allow" }` in a policy file to turn this off.
- `OrbisAgent.newTab(url)` now goes through the firewall's `navigate` gate like `goto()`. If the URL is refused, no tab is left open.
- `--mask-pii` works now. It was listed in the 0.3.0 notes, but nothing enabled it in 0.3.0 or 0.4.0. With the flag (MCP, daemon, A2A), card numbers, API keys, bearer tokens, private keys, emails, phone numbers and government IDs in tool output are replaced with `[PII:TYPE:N]` placeholders, and the real values are put back when the agent sends a placeholder in `memora_act`, `memora_fill_form`, `memora_storage` or `memora_cookies`. The 0.3.0 notes showed `{{CARD_1}}`; that format was never used.
- `memora_act` with `"type": "upload"` reads files from the machine running Orbis. The 0.3.0 notes said uploads were not available over MCP. With the firewall on, uploads go through the `submit` gate (`confirm` in `standard`); without it they are not gated.
- The MCP server, CDP `Browser.getVersion`, WebDriver `/status` and `orbis --version` report `0.5.0`.

### Python SDK
- No API changes in `memora-orbis` 0.5.0. It works with a 0.5.0 server without code changes. The new tools are not Python methods; call them through the A2A server or `orbis do` (example in the [upgrade guide](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md#upgrading-from-040-to-050)).
- The `orbis/python` folder in this repository had not been updated since 0.1.2 and was missing `FirewallBlockedError`. It now matches the published package.

---

## [0.4.0] - 2026-11-30

0.4.0 was published without a changelog entry, and some of its changes were listed under 0.3.0. They are listed here instead.

### Added
- Screenshots from `page.screenshot()`, Playwright, Puppeteer (`Page.captureScreenshot`), Selenium (`takeScreenshot()`, `element.takeScreenshot()`) and MCP `memora_screenshot` are rendered by headless Chrome or Edge from a copy of the page with scripts removed and JavaScript off. Firewall domain rules apply. Chrome starts on the first screenshot and closes after 30 seconds idle. Without Chrome or Edge, or with `ORBIS_SCREENSHOTS=0`, CDP and WebDriver return a 1×1 PNG.
- DOM changes so Playwright traces (`trace: 'on'` / `'retain-on-failure'`) record DOM snapshots: `element.tagName` is uppercase for HTML elements and lowercase in SVG/MathML, `element.attributes` is a `NamedNodeMap` (the internal map is `attributeMap`), plus `Node.prototype` getters, `XMLSerializer`, `document.baseURI` / `URL` / `doctype`, `meta.httpEquiv`, `img.currentSrc`, detached `ownerDocument`, raw-text `innerHTML`, and `CSSStyleSheet` / `StyleSheet` / `CSSGroupingRule` stubs.
- Failure snapshots: `buildDomSnapshot()`, `page.captureDomSnapshot()` and CDP `Orbis.captureDomSnapshot`. A failed action saves the trace right away, and `orbis replay` shows the snapshot in a sandboxed iframe. `--record [name]` and `--chrome-retry` work with `--mcp`. Fixed an ESM `require` crash in `orbis replay` and `orbis import-cookies`.
- File uploads: `page.setInputFiles(target, files)`, binary-safe `multipart/form-data`, `input.files`, `C:\fakepath\` in `input.value`, page-script `File`, `DataTransfer`, `new FormData(form)` and `fetch({ body: formData })`, CDP `DOM.setFileInputFiles` (Playwright `locator.setInputFiles`), and WebDriver `send_keys` / `clear` on `<input type="file">`. Uploads were not added to the MCP tools in this version.
- Page scripts get `document.cookie` backed by the context's cookie jar (`HttpOnly` cookies are hidden and can't be overwritten; `Secure` only on `https:`, `wss:` and localhost) and a `WebSocket` that goes through `NetworkFetcher.openWebSocket()`, so proxy, cookies, `Origin`, `User-Agent`, firewall domain rules and challenge cooldown apply. Sockets are closed on navigation.
- `createChromeRetryHook`: when a native action fails on an `http:` or `https:` page, it retries that action once in headless Chrome with the same cookies, then closes Chrome.
- npm and Python package versions set to 0.4.0.

---

## [0.3.0] - 2026-11-22

Release v0.3.0 is a milestone upgrade focused on **Local-First Autonomous AI Agent Execution**. It introduces autonomous self-healing locators, client-side PII masking, session flight recording with offline replay, cross-tab blackboard memory, authenticated session vaults, zero-login cookie importing, smart hydration waiting, vision-annotated screenshots, and 4-level RAM optimizations.

### Added
- **Autonomous 4-Tier Self-Healing Locators:** When a CSS selector or ID breaks due to DOM mutations, Orbis recovers within 2.5s using a 4-tier fallback: (1) Text & Content matching, (2) ARIA attributes (`aria-label`, `title`), (3) Form placeholders and names, and (4) Semantic element roles (`role="button"`, `input[type="submit"]`).
- **Agent Flight Recorder & Offline Replay Scrubber:** Passing `--record` captures end-to-end multi-turn agent browsing sessions into `.orbis/traces/` and generates a standalone, zero-dependency interactive HTML replay player.
- **`orbis replay [traceFile]` CLI Command:** Discovers and launches recorded agent session replays in the default local browser with step-by-step scrubber timelines, action badges, and DOM diff views.
- **Client-Side Two-Way PII Masking Firewall:** Passing `--mask-pii` intercepts sensitive personal data before sending snapshots to LLM context windows. Credit cards (Luhn-algorithm validated), API keys (`sk-`, `ghp_`), passwords, emails, and SSNs are tokenized inbound (`{{CARD_1}}`) and transparently restored outbound directly into DOM input fields.
- **Zero-Login Host Cookie Importer:** Added `orbis import-cookies <filePath> [--url <url>] [--profile <name>]` to import Netscape `cookies.txt` or JSON cookies from desktop browsers directly into Orbis sessions or encrypted vaults, bypassing login screens, 2FA, and CAPTCHAs.
- **Cross-Tab Shared Blackboard:** In-memory working scratchpad for multi-tab agent workflows (`agent.blackboard`). Records categorized facts, key-value variables, and produces an ultra-compact ~100-token Markdown digest for LLM system prompts.
- **AES-256-GCM Encrypted Session Vault:** Replaces plaintext session files with hardware-derived PBKDF2 (100,000 iterations) and authenticated AES-256-GCM encryption. Supports multi-profile management (`saveProfile`, `loadProfile`, `listProfiles`, `deleteProfile`) and automated cookie expiration checks.
- **Smart-Wait Framework Hydration Settle:** Solves "dead clicks" in modern SPAs (Next.js, React, Vue, Nuxt, Angular, Svelte) by monitoring framework readiness flags, tracking active in-flight `fetch()` / XHR requests, and observing DOM mutations.
- **Vision Annotator with Numbered Badges (`@v1`, `@v2`):** Captures high-contrast neon badge overlays on interactive DOM elements for multimodal (vision) models. Clicks can target visual tags directly via `agent.act('@v1')`.
- **4-Level RAM & Local IPC Optimization:** Added `--eco` (preset for ~20MB RAM, stripping invisible CSS and blocking media), `--low-memory` (256MB V8 heap cap), `--block-media`, `--block-images`, `--strip-mode invisible`, and local socket binding (`--unix-socket <path>` / Windows Named Pipes `\\.\pipe\...`).
- **REST Management Endpoints:** Added `GET /orbis/memory` (and `/memora/memory`) for live heap statistics and `POST /orbis/gc` (and `/memora/gc`) for manual garbage collection trigger.
- **6 New MCP Tools (23 Total):** Exposed `memora_smart_wait`, `memora_screenshot`, `memora_vault`, `memora_blackboard`, `memora_extract_schema`, and `memora_smart_search` over stdio JSON-RPC for Claude Desktop, Cursor, Antigravity, and Windsurf.

### Changed
- `ChromeEngine.act()` default action timeout is capped at 2.5s for fast-failing selectors, allowing autonomous self-healing to kick in immediately without hanging workflows.
- `memora_act` and `fillForm()` automatically resolve both DOM Action IDs (`@1`), Playwright selectors, and visual bounding box badges (`@v1`).
- Default banner and protocol negotiation updated to v0.3.0.

## [0.2.0] - 2026-11-02

Upgrading? The [upgrade guide](https://github.com/memora-company/memora-orbis/blob/main/docs/upgrading.md) lists what to check, especially if you come from 0.1.0 or 0.1.1.

### Security
- **Fixed: a web page could read files from the computer running Orbis.** By loading a JavaScript module with a computed path, a page could make the native engine read files from the folder Orbis was started in (and folders above it), then send them elsewhere. Such module imports are now refused. Some pages could also crash the whole process this way; a module that fails to load is now reported in the page's console instead. **All 0.1.x users should upgrade.**

### Added
- **Prompt injection firewall** (off by default; turn on with `--firewall standard` or `strict`). Risky actions such as running JavaScript, reading cookies or storage, using session files and submitting forms ask you before they run. You can limit your agent to sites you allow, and email, banking, account-settings and admin sites are blocked by default. Page text reaches the model labelled as untrusted, common injection phrases and hidden text are flagged or removed, and every action can be written to a signed activity log. See the [guide](https://github.com/memora-company/memora-orbis/blob/main/docs/prompt-injection-firewall.md).
- `orbis firewall scan <url>`, `orbis firewall verify <file>`, `orbis firewall policy`, and the read-only `memora_firewall` MCP tool.
- Site rules for every mode: `--allow-domain`, `--block-domain`, `--block-sensitive-domains`.
- Python SDK: `FirewallBlockedError`.

### Changed (may need action, see the upgrade guide)
- `page.click()` and `agent.act()` are async and follow links / submit forms like a real click.
- `fillForm()` (TypeScript, Python, REST, LangChain) no longer submits unless asked.
- `OrbisAgent.connect(url)` returns a `RemoteOrbisAgent` that drives the remote daemon (before, it ran a local browser).
- `--host localhost` binds `127.0.0.1` only; use `--host 0.0.0.0` for containers.
- The API key is enforced on HTTP and WebSocket; requests from web pages in a browser are refused (no CORS).
- Session files over the network or MCP must be `.json` files inside the server's folder or `ORBIS_SESSION_DIR`.
- Cookies are scoped per site (domain, path, Secure, expiry); session files gain `cookieList`.
- Action maps show `[FILLED]` instead of typed values; passwords are never included.
- `orbis fetch` and `--eval` exit 1 on HTTP 4xx/5xx or failure.
- Python SDK default timeout is 60 s, configurable.
- JavaScript module imports with a computed path (`import("./" + name)`) are refused in the native engine (see Security).
- The MCP server supports protocol versions up to 2025-11-25 and answers clients that ask for an unknown version with the newest one it supports (it used to answer 2024-11-05).
- MCP `memora_eval` (native engine) awaits promises (up to 10 s) and returns plain values like the Chrome engine (strings as-is, other values as JSON) instead of `{type, value}`; thrown or rejected errors are tool errors.
- `fillForm()` returns `success: false` when a field was not found (listed in `skipped`) or a requested submit did not happen; a multi-step fill succeeds only if every step did.
- The WebDriver server requires the API key when `ORBIS_API_KEY` is set (`x-api-key`, `Authorization: Bearer`, Basic auth with the key as password, or `?apiKey=`); missing or wrong key gives HTTP 401, cross-site browser requests get 403. In Selenium use `http://orbis:KEY@host:port`.

### Fixed
All known issues of 0.1.x (full list in [limitations.md](https://github.com/memora-company/memora-orbis/blob/main/docs/limitations.md#10-issues-fixed-in-020)), including:
- Security: page scripts could reach the host Node.js process through `constructor` chains (known routes now blocked); the server listened on all interfaces; the API key was not checked; session endpoints wrote anywhere; cookies leaked between sites.
- `--http-proxy` and `--http-timeout` now work; `Crawl-delay` is honoured with `--obey-robots`.
- Page scripts get `XMLHttpRequest`, `history`, `Event` constructors, `element.style`, `dataset`, `remove()`; `select.value` works; storage survives navigation.
- Locators: `<label>` names inputs, `label:` is case-insensitive, `role:link` matches `<a>`, `@alias` picks the best match, IDs from filtered snapshots resolve correctly.
- Playwright: `newCDPSession`, `page.route()`, `page.selectOption()` and console events work; `Browser.close` closes only the caller's pages.
- MCP tool calls run in order; update notices go to stderr; `--engine chrome` without Chrome gives a clear error.
- `goto('about:blank')`, `extract()` attributes, `waitForFunction(string)`, fork `close()`, REST `/orbis/goto?id=`, REST `act` diff baseline, Python `select_option()`.
- Chrome engine: after a navigation was blocked (by robots.txt or the firewall), the next navigation could fail with "interrupted by another navigation".
- Broken characters (such as `â€”`) in CLI help and messages.
- MCP `memora_eval` (native engine) awaits promises; `memora_diff` shows changes made by `memora_act` and `memora_fill_form`; tool descriptions no longer claim "95% token savings".
- HTML output (`page.content()`, `orbis fetch --dump html`, REST and MCP) starts with `<!DOCTYPE html>` instead of a `<#document>` wrapper.
- `fillForm()` no longer reports success when fields were skipped or a requested submit did not happen.
- `new OrbisBrowser({ timeout })` sets the default navigation timeout.
- Playwright `context.addCookies()`, `cookies()` and `clearCookies()` work (CDP `Storage` and `Network` cookie methods, per browser context).
- REST endpoints answer a wrong HTTP method with 405 and an `Allow` header (before, `/orbis/session` hung and POST-only routes gave 404).
- `/json/new?<url>` opens the new tab at that URL and returns its URL and title.
- The WebDriver server checks the API key; its idle session timeout is configurable with `--session-idle-timeout <sec>` (default 300, `0` disables).
- Python `fill_form()` accepts a submit selector (`submit: Union[bool, str]`); PyPI metadata lists "Other/Proprietary License" instead of MIT.

### Performance
Measured on a Windows 11 laptop (Node 22), 0.1.2 and 0.2.0 run on the same machine.


| What | 0.1.2 | 0.2.0 | Result |
|---|---|---|---|
| Action map for nodejs.org (thousands of links) | over 120 s (looked stuck) | about 93 ms | Much faster |
| Engine memory at start | 79.6 MB | 73.6 MB | About 6 MB less |

---

## [0.1.2] - 2026-10-31

### Changed
- **Package Rebranding & Alignment:** Formally rebranded npm package to `@memoracompany/memora-orbis` to ensure 100% naming parity across npm (`@memoracompany/memora-orbis`) and PyPI (`memora-orbis`).
- **Repository URLs:** Updated all metadata and documentation references to `https://github.com/memora-company/memora-orbis`.
- **Distribution Packages:** Generated hardened `memoracompany-memora-orbis-0.1.2.tgz` and PyPI wheels.

---

## [0.1.1] - 2026-10-31

### Highlights
- **Multi-Tab & Worker Concurrency (High-Concurrency Fleet):** Full support for managing hundreds of concurrent background tabs within a single Orbis browser process. Dedicated `OrbisContext` / `BrowserContext` isolation ensures cookie jars, local storage, and page lifecycles never collide.
- **Isolated Cookie Jars:** Per-tab and per-context RFC 6265 compliant cookie management. Prevents cross-tenant session leaks when running multiple agent personas simultaneously.
- **Memory Leak & Lifecycle Hardening:** In-flight network requests are automatically aborted via `AbortController` on tab teardown. Forked pages now properly register with the parent browser.
- **Automated Bot Challenge & CAPTCHA Detection:** Early-warning signal engine for Cloudflare Turnstile, reCAPTCHA v2/v3, AWS WAF, Akamai, DataDome, and 429 rate limits, with typed Python exceptions and configurable CLI policies.

---

### Added

#### 1. Multi-Tab Fleet Management (`OrbisAgent`)
- Added `agent.tabs`: Returns an array of all active `OrbisPage` tabs currently open in the browser.
- Added `agent.newTab(url?, options?)`: Spawns a new tab, optionally navigates to a URL, and automatically sets the active agent focus. Supports `{ isolated: true }` to run inside a separate browser context.
- Added `agent.switchTab(tabIdOrIndex)`: Seamlessly switch the active tab context using either numerical index (`0`, `1`, ...) or target page ID.
- Added `agent.closeTab(tabId?)`: Closes a designated tab or the active working tab, gracefully aborting any pending fetch requests and releasing DOM resources.
- Added `agent.newContext(options?)`: Spawns a fresh `OrbisContext` for isolated multi-tenant parallel workflows.

```typescript
import { OrbisAgent } from '@memoracompany/memora-orbis';

const agent = await OrbisAgent.launch({ cdpPort: 9222 });

// Open multiple tabs concurrently
const researchTab = await agent.newTab('https://news.ycombinator.com', { switch: true });
const adminTab = await agent.newTab('https://dashboard.example.com', { isolated: true });

console.log(`Active tabs: ${agent.tabs.length}`);

// Switch between tabs instantly without reloading
agent.switchTab(0);
console.log(`Working on: ${agent.page.url}`);

// Close tab and release resources
agent.closeTab(adminTab.id);
```

#### 2. Isolated Browser Contexts (`OrbisContext`)
- Introduced `OrbisContext` (`src/engine/context.ts`):
  - Encapsulates separate cookie jars, security boundaries, and page groups.
  - Default browser context for standard tabs, with on-demand isolated contexts for parallel agent workers.
  - Full CDP Target domain integration:
    - `Target.createBrowserContext`: Creates isolated contexts over CDP.
    - `Target.disposeBrowserContext`: Closes and tears down context tabs and cookies.
    - `Target.createTarget`: Accepts `browserContextId` for fine-grained tab creation.

#### 3. Per-Context Domain-Scaped `CookieJar`
- Introduced `CookieJar` (`src/network/cookie-jar.ts`):
  - In-memory RFC 6265 compliant cookie jar with domain, path, and secure scoping.
  - Prevents credential bleed across different agent personas operating in parallel tabs.
  - Supports cookie serialization, cloning for page forks, and Set-Cookie header parsing.

#### 4. Challenge Detection & Early Warning
- Added `ChallengeSignal` detection across major bot management platforms:
  - Cloudflare Turnstile and Managed Challenges
  - Google reCAPTCHA v2 and v3
  - AWS WAF Challenge & Captcha
  - Akamai Bot Manager & DataDome
  - HTTP 429 Too Many Requests
- Added `--on-challenge flag` (default) and `--on-challenge stop` CLI options.
- Added Python SDK typed errors:
  - `ChallengeDetectedError`
  - `ChallengeCooldownError`
  - `snapshot.challenge` and `snapshot.blocked` properties.

---

### Changed & Improved

- **Page Fork Lifecycle Registration:** Forked pages created via `page.fork()` or `agent.fork()` are now explicitly registered in `browser.pages` and linked to their parent `OrbisContext`.
- **Resource Teardown:** `page.close()` now terminates all pending HTTP/HTTPS requests in the fetch pipeline using `AbortController`, preventing memory accumulation during high-frequency scraping.
- **Concurrency Guards:** Implemented `browser.maxConcurrentPages` limit (default: 100 tabs) to prevent accidental memory exhaustion on high-throughput server fleets.
- **Obfuscation & Build Stability:** Removed redundant npm lifecycle hooks (`prepublishOnly` removed in favor of `prepack`) avoiding Windows file locking collisions during packaging.
- **ESM Exports:** Hardened TypeScript declarations with explicit `export type` syntax to guarantee compatibility with Node 20/22 native ESM loaders.

---

### Fixed

- **Link Distillation Origin Preservation:** Fixed bug in `cleanUrlForLLM` where relative and absolute links stripped origins inappropriately.
- **CLI Proxy Forwarding:** Fixed issue where `--http-proxy` flags were not propagated to the internal undici agent.

---

## [0.1.0] - 2026-10-31

### Initial Release

The initial public evaluation release of **Orbis by Memora** — the lightweight headless browser built from the ground up for autonomous AI agents.

### Core Features

- **No-Render Headless Engine:** Downloads HTML, constructs the DOM, and executes JavaScript in an isolated V8 sandbox without layout or painting overhead. Runs in ~107 MB RAM across 10 tabs (vs >1,100 MB for Headless Chrome).
- **Interactive Action Map:** Automatically annotates interactive controls with numbered action IDs (`@1`, `@2`, `@email`), HTML roles, labels, and CSS selectors.
- **Markdown Distillation:** Produces clean, token-efficient Markdown representations of web content, saving 33–40% tokens compared to raw HTML.
- **10-Strategy Locator Engine:** Resolves elements by:
  1. Action ID (`@1`, `@2`)
  2. Semantic alias (`@email`, `@submit`)
  3. Visible text (`text=Sign In`)
  4. Form label (`label:Email`)
  5. Placeholder (`placeholder:Search`)
  6. Test ID (`testid:checkout-btn`)
  7. ARIA role (`role:button[name="Submit"]`)
  8. XPath (`//button[...]`)
  9. CSS selector (`#login-btn`)
  10. Bare name fallback (`username`)
- **State Diffs (`diff()`):** Calculates atomic page state deltas between turns, reporting added, removed, and mutated interactive elements.
- **Page Branching (`fork()`):** Clones page DOM, storage, and cookies in <5ms for speculative exploration.
- **Multi-Protocol Connectivity:**
  - TypeScript SDK (`@memoracompany/memora-orbis`)
  - Python SDK (`memora-orbis`)
  - Chrome DevTools Protocol (CDP) server for Playwright and Puppeteer
  - W3C WebDriver server for Selenium
  - Model Context Protocol (MCP) server exposing 15 tools for Claude, Cursor, and Windsurf
  - Command-line interface (`orbis fetch`, `orbis --eval`, `orbis serve`)
- **Stealth Profile:** Built-in evasion profile mimicking Chrome on Windows with proper navigator attributes and automation flags masked by default.
- **Compliance:** Opt-in RFC 9309 robots.txt compliance (`--obey-robots`).

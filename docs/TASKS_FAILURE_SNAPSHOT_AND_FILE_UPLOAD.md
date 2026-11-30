# Tasks: failure snapshots, file uploads, document.cookie and WebSocket (Memora Browser)

These are three of the five "where Chrome wins" gaps. Task 4 (heavy SPAs) is not started. Task 5 (pixel rendering) stays a non-goal.

## Status (2026-11-28)

All three tasks are implemented, with tests in `tests/test-failure-snapshot.ts`, `tests/test-file-upload.ts` and `tests/test-cookie-websocket.ts`. Open items:

- ~~Playwright `locator.setInputFiles()` fails.~~ Fixed: `tagName` is now uppercase for HTML elements (`"INPUT"`), lowercase inside SVG/MathML, as in browsers. Internal code compares `localName`. **Breaking for library users** who compared `el.tagName === 'button'`: use `el.localName`.
- **Playwright/CDP test runs** (added after a QA demo run showed no snapshot): CDP method `Orbis.captureDomSnapshot` returns the same snapshot for any CDP client. `orbis-qa-demo/tests/orbis-fixture.js` saves it as `orbis-failure-snapshot.html` and attaches it to the report when a test fails. With `ORBIS_CHROME_RETRY=1` it retries the test in headless Chrome and annotates the verdict. Playwright's own `screenshot: 'only-on-failure'` and `page.screenshot()` now produce a **real PNG**. CDP `Page.captureScreenshot` takes the page's HTML+CSS snapshot and renders it in the installed Chrome/Edge (headless, JavaScript off). Requests from the renderer pass the page's firewall domain rules. Chrome starts on the first screenshot and closes after 30 s idle, so runs where every test passes never start it. Without Chrome/Edge, or with `ORBIS_SCREENSHOTS=0`, the old 1×1 placeholder is returned.
  - Limits: the image shows the DOM state Memora computed, laid out by Chrome. Canvas and WebGL content and JS-driven animation aren't drawn. Element screenshots (`locator.screenshot()`) use Memora's synthetic layout boxes for the clip, so they can be misplaced.
- **Playwright trace (`trace: 'retain-on-failure'` / `'on'`)** now records a DOM snapshot for every action, so the Trace Viewer shows the page before, during and after each step, start to end. Before this fix the trace had the action list but 0 snapshots: Playwright's in-page snapshot streamer crashed on missing DOM APIs. Added, as in browsers:
  - `Node.prototype` accessors (`firstChild`, `nextSibling`, …)
  - `element.attributes` as a NamedNodeMap (`length`, `[i]`, `item()`, `getNamedItem()`, iterates Attr objects). Engine code uses `element.attributeMap` instead.
  - `CSSStyleSheet`, `CSSGroupingRule` and `StyleSheet` classes
  - `document.baseURI` / `Node.baseURI`, `document.URL`, `document.doctype`
  - `meta.httpEquiv`, `img.currentSrc`
  - `ownerDocument` on detached nodes made by `createElement`
  - Still missing: the screencast filmstrip (no `Page.startScreencast`).
- **Screenshots in every client** (same renderer: the page's HTML+CSS rendered by the installed Chrome/Edge):

  | Client | Page screenshot | Element screenshot |
  |---|---|---|
  | Playwright / Puppeteer (CDP `Page.captureScreenshot`) | ✅ | ⚠️ Clip comes from Memora's synthetic layout |
  | Selenium (`takeScreenshot()`, `element.takeScreenshot()`) | ✅ | ✅ Rendered by Chrome at the element's real box |
  | MCP `memora_screenshot` (native engine) | ✅ | n/a |
  | Library `page.screenshot({ element?, format?, fullPage? })` | ✅ | ✅ |

  Tests: `tests/test-screenshots-all.ts`. Without Chrome/Edge, WebDriver and CDP return the old 1×1 placeholder, and `page.screenshot()` / MCP throw a clear error.
- `--record` is wired for `--mcp` only. The docs show `orbis --record --port 9222` (CDP server mode), which is still not wired.

---

## Task 1: Failure DOM snapshot in the Flight Recorder, plus a Chrome retry hook

### Current state (verified in code, 2026-11-28)

- `FlightRecorder` (`src/recorder/flight-recorder.ts`) records only URL, title, action, action map, markdown, diff summary and console logs. There is no DOM snapshot.
- Only `ChromeEngine.act()` calls `recordStep`, and only on **success**. When an action fails, it throws before anything is recorded.
- `ChromeEngine.enableRecording()` is **never called**. `--record` appears in the docs but is not wired to the CLI or the MCP server. The native engine (`NativeEngineAdapter`) has no recorder at all.
- When a native action fails there's no fallback. The agent just gets the error.

### Goal

When an action fails, the trace holds a self-contained HTML+CSS snapshot of the page at that moment. The replay player shows that snapshot. Optionally, the failed action is retried once in real Chrome, and the trace records whether the retry succeeded. That tells you whether the bug is in Memora's engine or in the site/test.

### Design

1. **Snapshot builder** (`src/recorder/snapshot.ts`)
   - `buildDomSnapshot({ html, url, stylesheets?, maxBytes? })` returns `{ html, url, capturedAt, bytes, truncated, inlinedStylesheets }`.
   - Strips `<script>` and `<noscript>`, plus inline `on*=` handlers. A replay must never execute page code.
   - Injects `<base href="<page url>">` so relative images and fonts resolve when the snapshot is opened.
   - Inlines linked stylesheets as `<style data-orbis-inlined="<href>">`, replacing each `<link rel=stylesheet>`. CSS `url(...)` references are resolved against the sheet's own URL.
   - Size cap is 2 MB by default. Anything over the cap is cut and `truncated: true` is set.
2. **Capturing CSS**
   - Native engine: fetches up to 8 linked same-page stylesheets through the page's own fetcher (same proxy, cookies, firewall rules). Each fetch is bounded by a 3 s timeout, and failures are ignored.
   - Chrome engine: `page.evaluate` reads `document.styleSheets[*].cssRules` (which includes CSS applied by JS). Cross-origin sheets that throw on `cssRules` fall back to their `href`.
3. **Recorder API**
   - `FlightStep.domSnapshot?: FlightDomSnapshot`, `FlightStep.retry?: FlightRetry`.
   - `recordFailure({ url, title, action, error, domSnapshot, retry? })` records a step with `action.success = false` and saves the trace right away, so it survives a crash.
4. **Engine wiring**
   - `NativeEngineAdapter`: `enableRecording(name?)`, `stopRecording()`, `getFlightRecorder()`. `act()` records successes and failures. A failure captures a snapshot **before** rethrowing.
   - `ChromeEngine.act()`: when self-healing also fails, record the failure with a snapshot.
5. **Chrome retry hook**
   - `NativeEngineAdapter.setFailureHook(hook)`. The hook receives `{ target, selector, type, text, error, url, cookies }` and returns an act result, or `null` to give up.
   - Built-in hook `createChromeRetryHook(network)` (`src/engine/chrome-retry.ts`) works like this:
     1. Lazily start one headless `ChromeEngine`.
     2. Copy cookies.
     3. `goto(url)` and retry the same selector.
     4. Close Chrome.
   - The result goes into `step.retry = { engine: 'chrome', success, error?, durationMs }`.
   - If the retry succeeds, the native `act()` call still **throws**, with a message that the action works in Chrome. The native page did not change, so pretending it succeeded would leave the agent on a stale page. The retry is a diagnosis, not a hidden engine switch.
6. **CLI / MCP**
   - `orbis --mcp --record [name]` starts recording on the MCP engine and saves on shutdown (stdin close, SIGINT, or SIGTERM).
   - `orbis --mcp --chrome-retry` installs the retry hook (native engine only, and only when Chrome is installed).
7. **Replay player**: on failed steps, shows the error, the retry badge, and the snapshot in `<iframe sandbox srcdoc=...>`. The empty `sandbox` attribute means no scripts, forms or navigation.

### Acceptance criteria

- [x] A failing `act()` on the native engine with recording on writes a trace whose last step has `action.success === false`, `action.error`, and `domSnapshot.html`. That HTML contains the page's markup and its linked CSS, and contains no `<script>`.
- [x] The replay HTML renders the snapshot in a sandboxed iframe.
- [x] With a failure hook installed, `step.retry` is filled in. When the hook returns a result, the error message says the action worked in Chrome.
- [x] Recording off means no extra work on the hot path: no snapshot, no CSS fetches.
- [x] Snapshots over the cap are truncated and flagged.

### Non-goals

Pixel screenshots, video, and the Playwright trace-viewer format.

---

## Task 2: File uploads (`setInputFiles` / `DOM.setFileInputFiles`)

### Current state (verified in code, 2026-11-28)

- `DOM.setFileInputFiles` throws `File uploads are not supported by Memora` (`src/cdp/dispatcher.ts`).
- `collectFormData` skips `type=file`, and `submitForm` always posts `application/x-www-form-urlencoded`.
- The fetcher's request body is `string` only, so binary multipart can't be sent.
- WebDriver `sendKeys` on a file input sets only a fake filename in `value` (`src/webdriver/server.ts`).
- The page sandbox has `FormData` and `Blob` but no `File`, no `DataTransfer`, and no `input.files`. `new FormData(form)` doesn't read the form.

### Goal

Upload tests pass without Chrome, through Playwright (CDP), Selenium (WebDriver), the library API, and page JS that builds `FormData`.

### Design

1. **DOM** (`src/dom/node.ts`)
   - `MemoraElement.files`: a `FileList`-like array (`length`, `item(i)`, iterable) of WHATWG `File` objects, for `<input type=file>` only. Other elements return `null`.
   - The setter accepts any array-like of `File`. This is what Playwright's injected `DataTransfer` path does.
   - `value` on a file input returns `C:\fakepath\<first name>` (browser behaviour). Setting `value = ''` clears the files. Any other value is ignored.
2. **Page API** (`src/engine/page.ts`)
   - `page.setInputFiles(target, files)`. `files` is a path, a `{ name, mimeType, buffer }` payload, or an array of either.
   - Reads each path from disk and infers the MIME type from the extension. Rejects multiple files unless the input has `multiple`, and rejects non-file inputs.
   - Fires `input` and then `change`, both bubbling.
3. **Form submission**
   - `collectFormData` returns `[name, string | File]`. A file input with no files contributes an empty `File` (`filename=""`, `application/octet-stream`), as browsers do.
   - `submitForm` with `method=post` and `enctype=multipart/form-data` (or `formenctype` on the submitter) builds the body with WHATWG `FormData`, serialised through `Request`. That gives a correct boundary and `Content-Type`.
   - Urlencoded and GET submissions send the file **name**, as browsers do.
   - The fetcher's `RequestOptions.body` widens to `string | Uint8Array`. The CDP interceptor still sees a string (`postData`, decoded as latin1 so that byte offsets are kept).
4. **Page JS** (`src/runtime/v8-sandbox.ts`)
   - Exposes `File` and a minimal `DataTransfer` (`items.add`, `items.remove`, `items.clear`, `files`).
   - `new FormData(formElement)` reads the form's entries, files included.
   - `fetch(url, { body: formData })` already goes to undici, which encodes multipart.
5. **CDP**: `DOM.setFileInputFiles { files: string[], nodeId | backendNodeId | objectId }` calls `page.setInputFiles`, which validates that the node is `<input type=file>`.
6. **WebDriver**: `sendKeys` on a file input with newline-separated local paths calls `setInputFiles` when the paths exist. Otherwise it keeps the old filename-only behaviour.

### Security

- Uploading reads local files. This is exposed **only** to callers that already run code on the machine: CDP clients (Playwright/Puppeteer), WebDriver clients, and the library API.
- It is **not** exposed to MCP agents (`memora_act` or `memora_fill_form`). An agent that can name any local path could exfiltrate files. Adding agent uploads later needs a firewall capability, an allow-listed upload directory, and per-upload confirmation.

### Acceptance criteria

- [x] `page.setInputFiles('#f', 'a.txt')`, then submitting a `multipart/form-data` form, sends a body that a server parses with the correct filename, type and bytes (binary-safe).
- [x] Playwright `locator.setInputFiles(path)` and `setInputFiles({ name, mimeType, buffer })` both work over CDP.
- [x] Page JS `new FormData(form)` and `fetch(..., { body: fd })` upload the file.
- [x] `input.files.length`, `input.files[0].name` and `input.value` match browser behaviour.
- [x] Multiple files without `multiple` are rejected, and so are non-file targets.
- [ ] The docs no longer list file upload as unsupported. *(The memora-browser docs never listed it. `orbis/docs/limitations.md`, `playwright-puppeteer.md` and `troubleshooting.md` still do. Update them when the change is released.)*

### Non-goals

Drag-and-drop file drops onto non-input drop zones (this needs `DragEvent`), and the `showOpenFilePicker` file-system access API.

---

## Task 3: `document.cookie` and WebSocket

### Previous state (verified in code, 2026-11-28)

- `document.cookie` did not exist. Page JS read `undefined`, and writes went nowhere.
- Page JS had no `WebSocket`, so real-time dashboards and chat UIs failed on load.

### Design

1. **`document.cookie`** (`src/dom/node.ts`, `src/engine/page.ts`, `src/network/cookie-jar.ts`)
   - `MemoraDocument.cookie` is a getter/setter. The page binds it to the context's `CookieJar` for the page's current URL.
   - Reading returns the cookies that URL would receive, **minus HttpOnly ones**.
   - Writing follows `Set-Cookie` rules (Path, Domain, Max-Age, Expires, Secure), plus the limits browsers put on scripts:
     - `HttpOnly` can't be set.
     - An existing HttpOnly cookie can't be replaced or deleted.
     - `Secure` is accepted only from https or localhost.
   - Non-http(s) pages (`about:blank`, `setContent`) read `""` and ignore writes.
2. **WebSocket** (`src/runtime/websocket.ts`, `NetworkFetcher.openWebSocket`)
   - Page JS gets a browser-shaped `WebSocket`: the constants, `on*` handlers, `add`/`removeEventListener`, `binaryType`, `protocol`, and `send`/`close` validation.
   - The underlying client is undici's WebSocket, opened through the page's fetcher:
     - Firewall domain rules and challenge cooldown are checked first.
     - The proxy dispatcher is the same one `fetch()` uses.
     - The handshake sends User-Agent, Origin (the page origin) and the cookies for the socket's URL (HttpOnly included), as browsers do.
   - Relative and `http(s):` URLs resolve to `ws(s):`. Other schemes and fragments throw `SyntaxError`.
   - Events are re-dispatched by Memora. A throwing page listener is reported to the page console and does not crash the host process.
   - Open sockets close when the page navigates or closes.

### Acceptance criteria

- [x] `document.cookie` hides HttpOnly cookies. Script-set cookies are sent on later requests.
- [x] Scripts can't set, overwrite or delete HttpOnly cookies. Secure cookies only from secure origins. Path and Max-Age=0 work.
- [x] WebSocket echo works for text and binary, with subprotocol negotiation.
- [x] The handshake carries cookies, Origin and the browser User-Agent.
- [x] Listener exceptions are contained. Sockets close on navigation. Firewall-blocked hosts throw.

### Not covered

- CDP `Network.webSocket*` events: Playwright's `page.on('websocket')` won't see these sockets.
- Request interception (`route()`) does not apply to WebSocket handshakes.
- `EventSource` (server-sent events).


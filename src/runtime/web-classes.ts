// XMLHttpRequest, FileReader and text tracks, written as page code: they are made of the page's own EventTarget, fetch() and Blob, so a
// request goes through the same proxy, cookies, CORS and firewall rules as fetch()

// The names of the classes. They are made together, when the page or the engine asks for the first one
export const WEB_CLASS_NAMES = ['TextTrackCue', 'VTTCue', 'TextTrackCueList', 'TextTrack', 'TextTrackList', 'XMLHttpRequestEventTarget', 'XMLHttpRequestUpload', 'XMLHttpRequest', 'FileReader'];
// Part of the boot script of a page (v8-sandbox.ts). It is given the window's own functions, which page code may have replaced by then
export const WEB_CLASSES = `(EventTarget, ownFetch, later) => {
  const g = globalThis;
  const classes = {};
  // on<type> properties: a listener that is there from the first assignment on
  const handlers = (Class, types) => {
    for (const type of types) {
      const own = new WeakMap();
      Object.defineProperty(Class.prototype, 'on' + type, {
        get() { const e = own.get(this); return e ? e.fn : null; },
        set(fn) {
          fn = typeof fn === 'function' || (typeof fn === 'object' && fn !== null) ? fn : null;
          let e = own.get(this);
          if (!e) {
            if (!fn) return;
            own.set(this, (e = { fn }));
            this.addEventListener(type, (ev) => { if (typeof e.fn === 'function' && e.fn.call(this, ev) === false) ev.preventDefault(); });
          }
          e.fn = fn;
        }, configurable: true, enumerable: true,
      });
    }
  };
  const tag = (Class, name) => Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: name, configurable: true });
  const constants = (Class, values) => { for (const [k, value] of Object.entries(values)) for (const o of [Class, Class.prototype]) Object.defineProperty(o, k, { value, enumerable: true }); };
  const expose = (name, value) => { classes[name] = value; };
  const progress = (target, type, loaded = 0, total = 0) => target.dispatchEvent(new g.ProgressEvent(type, { loaded, total, lengthComputable: total > 0 }));

  // ---- Text tracks. Files of subtitles are not loaded: a track has the cues that page code adds
  const TRACK = {};
  const closed = (key) => { if (key !== TRACK) throw new TypeError('Illegal constructor'); };
  const tracks = new WeakMap(), lists = new WeakMap(), cues = new WeakMap();
  const KINDS = new Set(['subtitles', 'captions', 'descriptions', 'chapters', 'metadata']);
  const MODES = new Set(['disabled', 'hidden', 'showing']);
  const fill = (list, items) => {
    for (let i = 0; i < items.length || Object.hasOwn(list, i); i++) if (i < items.length) Object.defineProperty(list, i, { value: items[i], configurable: true, enumerable: true }); else delete list[i];
    return list;
  };
  class TextTrackCue extends EventTarget {
    constructor(key, start, end) { closed(key); super(); cues.set(this, { track: null, id: '', start, end, pause: false }); }
    get track() { return cues.get(this).track; }
    get id() { return cues.get(this).id; } set id(v) { cues.get(this).id = String(v); }
    get startTime() { return cues.get(this).start; } set startTime(v) { cues.get(this).start = time(v, 'startTime'); }
    get endTime() { return cues.get(this).end; } set endTime(v) { cues.get(this).end = time(v, 'endTime', true); }
    get pauseOnExit() { return cues.get(this).pause; } set pauseOnExit(v) { cues.get(this).pause = !!v; }
  }
  const time = (v, name, endless) => {
    v = Number(v);
    if (Number.isNaN(v) || (!Number.isFinite(v) && !(endless && v > 0))) throw new TypeError("Failed to set the '" + name + "' property on 'TextTrackCue': The provided double value is non-finite.");
    return v;
  };
  handlers(TextTrackCue, ['enter', 'exit']);
  class VTTCue extends TextTrackCue {
    constructor(start, end, text) {
      if (arguments.length < 3) throw new TypeError("Failed to construct 'VTTCue': 3 arguments required, but only " + arguments.length + ' present.');
      super(TRACK, time(start, 'startTime'), time(end, 'endTime', true));
      Object.assign(cues.get(this), { text: String(text), vertical: '', snapToLines: true, line: 'auto', position: 'auto', size: 100, align: 'center' });
    }
    get text() { return cues.get(this).text; } set text(v) { cues.get(this).text = String(v); }
    getCueAsHTML() { const f = g.document.createDocumentFragment(); f.append(this.text.replace(/<[^>]*>/g, '')); return f; }
  }
  const member = (name, check) => Object.defineProperty(VTTCue.prototype, name, { get() { return cues.get(this)[name]; }, set(v) { v = check(v); if (v !== undefined) cues.get(this)[name] = v; }, configurable: true, enumerable: true });
  const oneOf = (...values) => (v) => (values.includes(String(v)) ? String(v) : undefined);
  const percent = (v) => { v = Number(v); if (!(v >= 0 && v <= 100)) throw new DOMException('The value provided (' + v + ') is outside the range [0, 100].', 'IndexSizeError'); return v; };
  member('vertical', oneOf('', 'rl', 'lr')); member('align', oneOf('start', 'center', 'end', 'left', 'right')); member('snapToLines', Boolean); member('size', percent);
  member('line', (v) => (v === 'auto' ? v : Number(v))); member('position', (v) => (v === 'auto' ? v : percent(v)));
  class TextTrackCueList {
    constructor(key) { closed(key); lists.set(this, []); }
    get length() { return lists.get(this).length; }
    getCueById(id) { return lists.get(this).find((c) => c.id === String(id) && c.id) || null; }
    [Symbol.iterator]() { return lists.get(this)[Symbol.iterator](); }
  }
  // 'from': the <track> it belongs to, whose attributes it follows
  class TextTrack extends EventTarget {
    constructor(key, state) { closed(key); super(); tracks.set(this, Object.assign(state, { cues: new TextTrackCueList(TRACK), active: new TextTrackCueList(TRACK) })); }
    get kind() { const s = tracks.get(this); return s.from ? s.from.kind : s.kind; }
    get label() { const s = tracks.get(this); return s.from ? s.from.label : s.label; }
    get language() { const s = tracks.get(this); return s.from ? s.from.srclang : s.language; }
    get id() { const s = tracks.get(this); return s.from ? s.from.id : ''; }
    get inBandMetadataTrackDispatchType() { return ''; }
    get mode() { return tracks.get(this).mode; }
    set mode(v) {
      const s = tracks.get(this);
      v = String(v);
      if (!MODES.has(v) || v === s.mode) return;
      s.mode = v;
      const list = s.list || (s.from && s.from.parentNode && lists.get(s.from.parentNode));
      if (list && !list.telling) { list.telling = true; later(() => { list.telling = false; list.object.dispatchEvent(new Event('change')); }, 0); }
    }
    get cues() { const s = tracks.get(this); return s.mode === 'disabled' ? null : s.cues; }
    get activeCues() { const s = tracks.get(this); return s.mode === 'disabled' ? null : s.active; }
    addCue(cue) {
      const c = cues.get(cue), s = tracks.get(this);
      if (!c) throw new TypeError("Failed to execute 'addCue' on 'TextTrack': parameter 1 is not of type 'TextTrackCue'.");
      if (c.track) c.track.removeCue(cue);
      c.track = this;
      const items = lists.get(s.cues);
      items.push(cue);
      items.sort((a, b) => a.startTime - b.startTime || b.endTime - a.endTime);
      fill(s.cues, items);
    }
    removeCue(cue) {
      const c = cues.get(cue), s = tracks.get(this);
      if (!c) throw new TypeError("Failed to execute 'removeCue' on 'TextTrack': parameter 1 is not of type 'TextTrackCue'.");
      if (c.track !== this) throw new DOMException("Failed to execute 'removeCue' on 'TextTrack': The specified cue is not listed in the TextTrack's list of cues.", 'NotFoundError');
      c.track = null;
      const items = lists.get(s.cues);
      items.splice(items.indexOf(cue), 1);
      fill(s.cues, items);
    }
  }
  handlers(TextTrack, ['cuechange']);
  class TextTrackList extends EventTarget {
    constructor(key, all) { closed(key); super(); lists.set(this, all); }
    get length() { const all = lists.get(this)(); fill(this, all); return all.length; }
    getTrackById(id) { return lists.get(this)().find((t) => t.id === String(id) && t.id) || null; }
    [Symbol.iterator]() { return lists.get(this)()[Symbol.iterator](); }
  }
  handlers(TextTrackList, ['change', 'addtrack', 'removetrack']);
  for (const [name, Class] of Object.entries({ TextTrackCue, VTTCue, TextTrackCueList, TextTrack, TextTrackList })) { tag(Class, name); expose(name, Class); }
  const trackOf = (el, mode) => { let t = trackOf.known.get(el); if (!t) trackOf.known.set(el, t = new TextTrack(TRACK, { from: el, mode })); return t; };
  trackOf.known = new WeakMap();
  const textTracks = (media, elements) => {
    let s = lists.get(media);
    if (!s) lists.set(media, s = { added: [], telling: false });
    s.elements = elements;
    s.object ??= new TextTrackList(TRACK, () => { const own = []; for (const [el, mode] of s.elements()) own.push(trackOf(el, mode)); return own.concat(s.added); });
    fill(s.object, lists.get(s.object)());
    return s;
  };
  const addTextTrack = (media, elements, kind, label, language) => {
    if (!KINDS.has(kind)) throw new TypeError("Failed to execute 'addTextTrack' on 'HTMLMediaElement': The provided value '" + kind + "' is not a valid enum value of type TextTrackKind.");
    const list = textTracks(media, elements);
    const track = new TextTrack(TRACK, { kind, label, language, mode: 'hidden', list });
    list.added.push(track);
    textTracks(media, elements);
    later(() => { const e = new Event('addtrack'); Object.defineProperty(e, 'track', { value: track, enumerable: true }); list.object.dispatchEvent(e); }, 0);
    return track;
  };

  // ---- XMLHttpRequest
  const KEY = {};
  class XMLHttpRequestEventTarget extends EventTarget { constructor(key) { super(); if (key !== KEY && new.target !== XMLHttpRequest) throw new TypeError('Illegal constructor'); } }
  handlers(XMLHttpRequestEventTarget, ['loadstart', 'progress', 'abort', 'error', 'load', 'timeout', 'loadend']);
  class XMLHttpRequestUpload extends XMLHttpRequestEventTarget { constructor(key) { super(key); } }
  const TOKEN = /^[!#$%&'*+.^_\`|~0-9A-Za-z-]+$/;
  const FORBIDDEN = new Set('accept-charset accept-encoding access-control-request-headers access-control-request-method connection content-length cookie cookie2 date dnt expect host keep-alive origin referer set-cookie te trailer transfer-encoding upgrade via'.split(' '));
  const TYPES = new Set(['', 'arraybuffer', 'blob', 'document', 'json', 'text']);
  const isXml = (mime) => /^(text|application)\\/xml$|\\+xml$/.test(mime);
  const failed = (method, why, name) => new DOMException("Failed to " + method + " on 'XMLHttpRequest': " + why, name);
  const states = new WeakMap();
  const of = (x) => { const s = states.get(x); if (!s) throw new TypeError('Illegal invocation'); return s; };
  const fresh = () => ({ status: 0, statusText: '', url: '', headers2: null, bytes: null, text: null, xml: undefined, json: undefined, blob: undefined });
  class XMLHttpRequest extends XMLHttpRequestEventTarget {
    constructor() {
      super(KEY);
      states.set(this, { state: 0, method: '', address: '', sent: false, headers: [], type: '', timeout: 0, credentials: false, mime: null, run: 0, control: null, clock: 0, done: true, upload: new XMLHttpRequestUpload(KEY), ...fresh() });
    }
    get readyState() { return of(this).state; }
    get upload() { return of(this).upload; }
    get status() { return of(this).status; }
    get statusText() { return of(this).statusText; }
    get responseURL() { return of(this).url; }
    get timeout() { return of(this).timeout; }
    set timeout(v) { of(this).timeout = v >>> 0; watch(this); }
    get withCredentials() { return of(this).credentials; }
    set withCredentials(v) {
      const s = of(this);
      if (s.state > 1 || s.sent) throw failed("set the 'withCredentials' property", 'The value may only be set if the object\\'s state is UNSENT or OPENED.', 'InvalidStateError');
      s.credentials = !!v;
    }
    get responseType() { return of(this).type; }
    set responseType(v) {
      const s = of(this);
      v = String(v);
      if (!TYPES.has(v) || (v === 'document' && !g.document)) return;
      if (s.state > 2) throw failed("set the 'responseType' property", "The response type cannot be set if the object's state is LOADING or DONE.", 'InvalidStateError');
      if (s.sync && g.document && s.state === 1) throw failed("set the 'responseType' property", 'The response type cannot be changed for synchronous requests made from a document.', 'InvalidAccessError');
      s.type = v;
    }
    open(method, url, async = true, user, password) {
      if (arguments.length < 2) throw new TypeError("Failed to execute 'open' on 'XMLHttpRequest': 2 arguments required, but only " + arguments.length + ' present.');
      const s = of(this);
      method = String(method);
      if (!TOKEN.test(method)) throw failed("execute 'open'", "'" + method + "' is not a valid HTTP method.", 'SyntaxError');
      if (/^(connect|trace|track)$/i.test(method)) throw failed("execute 'open'", "'" + method + "' HTTP method is unsupported.", 'SecurityError');
      if (/^(delete|get|head|options|post|put)$/i.test(method)) method = method.toUpperCase();
      let to;
      try { to = new URL(String(url), g.document ? g.document.baseURI : g.location.href); } catch (e) { throw failed("execute 'open'", 'Invalid URL', 'SyntaxError'); }
      if (user !== undefined && user !== null) to.username = String(user);
      if (password !== undefined && password !== null) to.password = String(password);
      if (!async && g.document && (s.type !== '' || s.timeout)) throw failed("execute 'open'", 'Synchronous requests from a document must not set a response type or timeout.', 'InvalidAccessError');
      stop(s);
      Object.assign(s, { method, headers: [], sent: false, address: to.href, sync: !async, done: false }, fresh());
      if (to.username || to.password) {
        s.headers.push(['Authorization', 'Basic ' + g.btoa(decodeURIComponent(to.username) + ':' + decodeURIComponent(to.password))]);
        to.username = to.password = '';
        s.address = to.href;
      }
      if (s.state !== 1) { s.state = 1; changed(this); }
    }
    setRequestHeader(name, value) {
      if (arguments.length < 2) throw new TypeError("Failed to execute 'setRequestHeader' on 'XMLHttpRequest': 2 arguments required, but only " + arguments.length + ' present.');
      const s = of(this);
      if (s.state !== 1 || s.sent) throw failed("execute 'setRequestHeader'", "The object's state must be OPENED.", 'InvalidStateError');
      name = String(name);
      value = String(value).replace(/^[\\t\\n\\r ]+|[\\t\\n\\r ]+$/g, '');
      if (!TOKEN.test(name)) throw failed("execute 'setRequestHeader'", "'" + name + "' is not a valid HTTP header field name.", 'SyntaxError');
      if (/[\\0\\n\\r]|[^\\0-\\xff]/.test(value)) throw failed("execute 'setRequestHeader'", "'" + value + "' is not a valid HTTP header field value.", 'SyntaxError');
      const lower = name.toLowerCase();
      if (FORBIDDEN.has(lower) || /^(proxy|sec)-/.test(lower) || (/^x-(http-method|http-method-override|method-override)$/.test(lower) && /(^|,)\\s*(connect|trace|track)\\s*(,|$)/i.test(value))) return;
      const known = s.headers.find((h) => h[0].toLowerCase() === lower);
      if (known) known[1] += ', ' + value; else s.headers.push([name, value]);
    }
    overrideMimeType(mime) {
      const s = of(this);
      if (s.state > 2) throw failed("execute 'overrideMimeType'", "MimeType cannot be overridden when the state is LOADING or DONE.", 'InvalidStateError');
      mime = String(mime);
      s.mime = /^\\s*[!#$%&'*+.^_\`|~0-9A-Za-z-]+\\/[!#$%&'*+.^_\`|~0-9A-Za-z-]+\\s*(;.*)?$/.test(mime) ? mime.trim() : 'application/octet-stream';
    }
    getResponseHeader(name) { const s = of(this); name = String(name).toLowerCase(); return s.headers2 && !/^set-cookie2?$/.test(name) && TOKEN.test(name) ? s.headers2.get(name) : null; }
    getAllResponseHeaders() {
      const s = of(this);
      if (!s.headers2) return '';
      const out = [];
      s.headers2.forEach((v, k) => { k = k.toLowerCase(); if (!/^set-cookie2?$/.test(k)) out.push([k, v]); });
      const up = (k) => k.toUpperCase();
      return out.sort((a, b) => (up(a[0]) < up(b[0]) ? -1 : 1)).map((h) => h[0] + ': ' + h[1] + '\\r\\n').join('');
    }
    abort() {
      const s = of(this);
      const running = (s.state === 1 && s.sent) || s.state === 2 || s.state === 3;
      stop(s);
      if (running) end(this, 'abort');
      if (s.state === 4) { s.state = 0; Object.assign(s, fresh()); s.headers2 = null; }
    }
    send(body = null) {
      const s = of(this);
      if (s.state !== 1 || s.sent) throw failed("execute 'send'", "The object's state must be OPENED.", 'InvalidStateError');
      if (s.method === 'GET' || s.method === 'HEAD') body = null;
      const has = (name) => s.headers.find((h) => h[0].toLowerCase() === name);
      const isDocument = body !== null && g.document && typeof body === 'object' && body.nodeType === 9;
      const plain = typeof body === 'object' && body !== null && (body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof ReadableStream);
      if (isDocument) {
        const html = body.contentType === 'text/html';
        body = html ? '<!DOCTYPE html>' + body.documentElement.outerHTML : new XMLSerializer().serializeToString(body);
        if (!has('content-type')) s.headers.push(['Content-Type', (html ? 'text/html' : 'application/xml') + ';charset=UTF-8']);
      } else if (body !== null && body !== undefined && !plain) body = String(body);
      if (body === undefined) body = null;
      const kind = has('content-type');
      if (typeof body === 'string' && kind) kind[1] = kind[1].replace(/(;\\s*charset=)("[^"]*"|[^;\\s]*)/i, (all, key, value) => (/^"?utf-8"?$/i.test(value) ? all : key + 'UTF-8'));
      const size = body === null ? 0 : typeof body === 'string' ? new TextEncoder().encode(body).length : body.size || body.byteLength || 0;
      const run = ++s.run;
      s.sent = true;
      s.control = new AbortController();
      s.uploaded = body === null;
      s.started = Date.now();
      progress(this, 'loadstart');
      if (!s.uploaded) progress(s.upload, 'loadstart', 0, size);
      if (s.run !== run || s.state !== 1) return;
      watch(this);
      const init = { method: s.method, headers: s.headers, signal: s.control.signal, credentials: s.credentials ? 'include' : 'same-origin' };
      if (body !== null) init.body = body;
      let work;
      try { work = (ownFetch || g.fetch)(s.address, init, 'xmlhttprequest'); } catch (e) { work = Promise.reject(e); }
      const mine = () => s.run === run && !s.done;
      work.then(async (r) => {
        if (!mine()) return;
        if (!s.uploaded) { s.uploaded = true; progress(s.upload, 'progress', size, size); progress(s.upload, 'load', size, size); progress(s.upload, 'loadend', size, size); }
        if (!mine()) return;
        s.status = r.status; s.statusText = r.statusText; s.url = (r.url || s.address).split('#')[0]; s.headers2 = r.headers;
        s.state = 2; changed(this);
        if (!mine()) return;
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (!mine()) return;
        const total = r.headers.get('content-encoding') ? 0 : Number(r.headers.get('content-length')) || 0;
        s.bytes = bytes;
        if (bytes.length) { s.state = 3; changed(this); if (!mine()) return; progress(this, 'progress', bytes.length, total); if (!mine()) return; }
        clearTimeout(s.clock);
        s.sent = false; s.done = true; s.state = 4;
        changed(this);
        if (s.run !== run || s.state !== 4) return;
        progress(this, 'load', bytes.length, total);
        if (s.run === run) progress(this, 'loadend', bytes.length, total);
      }).catch((e) => { if (mine()) { stop(s); end(this, 'error'); } });
    }
    get responseText() {
      const s = of(this);
      if (s.type !== '' && s.type !== 'text') throw failed("read the 'responseText' property", "The value is only accessible if the object's 'responseType' is '' or 'text' (was '" + s.type + "').", 'InvalidStateError');
      return s.state < 3 ? '' : textOf(s);
    }
    get responseXML() {
      const s = of(this);
      if (s.type !== '' && s.type !== 'document') throw failed("read the 'responseXML' property", "The value is only accessible if the object's 'responseType' is '' or 'document' (was '" + s.type + "').", 'InvalidStateError');
      return s.state === 4 ? documentOf(s) : null;
    }
    get response() {
      const s = of(this);
      if (s.type === '' || s.type === 'text') return s.state < 3 ? '' : textOf(s);
      if (s.state !== 4 || !s.bytes) return null;
      if (s.type === 'arraybuffer') return (s.buffer ??= s.bytes.slice().buffer);
      if (s.type === 'blob') return (s.blob ??= new Blob([s.bytes], { type: mimeOf(s) }));
      if (s.type === 'document') return documentOf(s);
      if (s.json === undefined) { try { s.json = JSON.parse(new TextDecoder().decode(s.bytes)); } catch (e) { s.json = null; } }
      return s.json;
    }
  }
  const changed = (x) => x.dispatchEvent(new Event('readystatechange'));
  handlers(XMLHttpRequest, ['readystatechange']);
  constants(XMLHttpRequest, { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 });
  const stop = (s) => { s.run++; clearTimeout(s.clock); if (s.control) { s.control.abort(); s.control = null; } };
  // The request ended without an answer
  const end = (x, type) => {
    const s = of(x);
    Object.assign(s, fresh(), { state: 4, sent: false, done: true, headers2: null });
    const run = s.run;
    changed(x);
    if (!s.uploaded) { s.uploaded = true; progress(s.upload, type); progress(s.upload, 'loadend'); }
    progress(x, type);
    if (s.run === run) progress(x, 'loadend');
  };
  const watch = (x) => {
    const s = of(x);
    clearTimeout(s.clock);
    if (!s.sent || !s.timeout) return;
    s.clock = later(() => { if (s.sent) { stop(s); end(x, 'timeout'); } }, Math.max(0, s.started + s.timeout - Date.now()));
  };
  const mimeOf = (s) => s.mime || (s.headers2 && s.headers2.get('content-type')) || 'text/xml';
  const essence = (mime) => mime.split(';')[0].trim().toLowerCase();
  const charsetOf = (mime) => { const m = /;\\s*charset\\s*=\\s*("[^"]*"|[^;\\s]*)/i.exec(mime); return m ? m[1].replace(/"/g, '') : null; };
  const decode = (bytes, label) => {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = 'utf-8';
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = 'utf-16be';
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = 'utf-16le';
    let d;
    try { d = new TextDecoder(label || 'utf-8'); } catch (e) { d = new TextDecoder(); }
    // In two steps: Node 20 reads windows-1252 as latin1 otherwise
    return d.decode(bytes, { stream: true }) + d.decode();
  };
  const textOf = (s) => {
    if (s.text === null || s.text === undefined) {
      if (!s.bytes) return '';
      let label = charsetOf(mimeOf(s));
      if (!label && s.type === '' && isXml(essence(mimeOf(s)))) label = (/^\\s*<\\?xml[^>]*?encoding\\s*=\\s*["']([\\w.:-]+)/.exec(new TextDecoder('latin1').decode(s.bytes.subarray(0, 200))) || [])[1];
      s.text = decode(s.bytes, label);
    }
    return s.text;
  };
  const documentOf = (s) => {
    if (s.xml !== undefined) return s.xml;
    s.xml = null;
    const mime = essence(mimeOf(s));
    if (!s.bytes || !g.DOMParser || !(isXml(mime) || (mime === 'text/html' && s.type === 'document'))) return null;
    const label = charsetOf(mimeOf(s)) || (/(?:encoding|charset)\\s*=\\s*["']?([\\w.:-]+)/i.exec(new TextDecoder('latin1').decode(s.bytes.subarray(0, 1024))) || [])[1];
    const text = decode(s.bytes, label);
    if (mime === 'text/html') return (s.xml = new DOMParser().parseFromString(text, 'text/html'));
    const doc = new DOMParser().parseFromString(text, /^(application\\/xhtml\\+xml|image\\/svg\\+xml|text\\/xml)$/.test(mime) ? mime : 'application/xml');
    return (s.xml = doc.getElementsByTagName('parsererror').length && !text.includes('parsererror') ? null : doc);
  };
  tag(XMLHttpRequestEventTarget, 'XMLHttpRequestEventTarget'); tag(XMLHttpRequestUpload, 'XMLHttpRequestUpload'); tag(XMLHttpRequest, 'XMLHttpRequest');
  expose('XMLHttpRequestEventTarget', XMLHttpRequestEventTarget); expose('XMLHttpRequestUpload', XMLHttpRequestUpload); expose('XMLHttpRequest', XMLHttpRequest);

  // ---- FileReader
  const reads = new WeakMap();
  const read = (reader, blob, method, make) => {
    if (!(blob instanceof Blob)) throw new TypeError("Failed to execute '" + method + "' on 'FileReader': parameter 1 is not of type 'Blob'.");
    const s = reads.get(reader);
    if (s.state === 1) throw new DOMException("Failed to execute '" + method + "' on 'FileReader': The object is already busy reading Blobs.", 'InvalidStateError');
    const run = ++s.run;
    Object.assign(s, { state: 1, result: null, error: null });
    const mine = () => s.run === run;
    const finish = (fn) => later(() => { if (mine()) fn(); }, 0);
    blob.arrayBuffer().then((buffer) => {
      finish(() => {
        progress(reader, 'loadstart', 0, blob.size);
        finish(() => {
          if (blob.size) progress(reader, 'progress', blob.size, blob.size);
          if (!mine()) return;
          finish(() => {
            s.state = 2;
            s.result = make(buffer, blob);
            progress(reader, 'load', blob.size, blob.size);
            if (mine() && s.state !== 1) progress(reader, 'loadend', blob.size, blob.size);
          });
        });
      });
    }, (e) => finish(() => { s.state = 2; s.error = e instanceof DOMException ? e : new DOMException('The requested file could not be read.', 'NotReadableError'); progress(reader, 'error'); if (mine()) progress(reader, 'loadend'); }));
  };
  const binary = (buffer) => { const bytes = new Uint8Array(buffer); let out = ''; for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return out; };
  class FileReader extends EventTarget {
    constructor() { super(); reads.set(this, { state: 0, result: null, error: null, run: 0 }); }
    get readyState() { return reads.get(this).state; }
    get result() { return reads.get(this).result; }
    get error() { return reads.get(this).error; }
    readAsArrayBuffer(blob) { read(this, blob, 'readAsArrayBuffer', (b) => b); }
    readAsBinaryString(blob) { read(this, blob, 'readAsBinaryString', binary); }
    readAsDataURL(blob) { read(this, blob, 'readAsDataURL', (b, from) => 'data:' + (from.type || 'application/octet-stream') + ';base64,' + g.btoa(binary(b))); }
    readAsText(blob, label) {
      read(this, blob, 'readAsText', (b, from) => {
        let known = null;
        try { if (label !== undefined) known = new TextDecoder(String(label)).encoding; } catch (e) { /* unknown */ }
        return decode(new Uint8Array(b), known || charsetOf(from.type));
      });
    }
    abort() {
      const s = reads.get(this);
      if (s.state !== 1) { s.result = null; return; }
      const run = ++s.run;
      s.state = 2; s.result = null;
      s.error = new DOMException('The user aborted a request.', 'AbortError');
      progress(this, 'abort');
      if (s.run === run) progress(this, 'loadend');
    }
  }
  handlers(FileReader, ['loadstart', 'progress', 'load', 'abort', 'error', 'loadend']);
  constants(FileReader, { EMPTY: 0, LOADING: 1, DONE: 2 });
  tag(FileReader, 'FileReader');
  expose('FileReader', FileReader);
  for (const Class of [XMLHttpRequest, FileReader]) for (const key of Object.getOwnPropertyNames(Class.prototype)) {
    const d = Object.getOwnPropertyDescriptor(Class.prototype, key);
    if (key !== 'constructor' && d.configurable) Object.defineProperty(Class.prototype, key, { ...d, enumerable: true });
  }
  return { classes, trackOf, textTracks: (media, elements) => textTracks(media, elements).object, addTextTrack };
}`;

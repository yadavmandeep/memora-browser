// WebMCP polyfill, shaped after the W3C Web Machine Learning CG "WebMCP" Draft Community Group Report
// (18 Dec 2026): sites register tools on window.toolManager, agents discover them with
// document.modelContext.getTools() and run them with Tool.execute(), which resolves to a JSON string.
// It is installed only where the browser has no native implementation, so sites that feature-detect
// keep working in Orbis. The earlier explainer shape (navigator.modelContext.registerTool /
// provideContext, flat {name, description, inputSchema, execute}) feeds the same registry, because sites
// built for the 2025-2026 origin trials still ship it.
//
// The source is a self-contained string: it runs as an init script (before page scripts) or through
// engine.evaluate() on an already loaded page, in Chrome and in the native V8 sandbox alike.

export const WEBMCP_SHIM_VERSION = '2026-12-18';

export const WEBMCP_SHIM_SOURCE = String.raw`(function () {
  var g = typeof window !== 'undefined' ? window : globalThis;
  if (g.__orbisWebMCP) return 'present';
  var nativeModelContext = typeof document !== 'undefined' && document.modelContext && typeof document.modelContext.getTools === 'function';
  var nativeToolManager = g.toolManager && typeof g.toolManager.registerTool === 'function';
  if (nativeModelContext && nativeToolManager) {
    g.__orbisWebMCP = { version: '${WEBMCP_SHIM_VERSION}', polyfilled: false };
    return 'native';
  }

  var registry = new Map(); // name -> definition
  var seq = 0;
  var readyPromises = [];

  function domError(name, msg) {
    try { return new DOMException(msg, name); } catch (e) { var err = new Error(msg); err.name = name; return err; }
  }
  // Schemas are stored as JSON strings, like the spec's "serialize a tool schema"
  function serializeSchema(schema) {
    if (schema === undefined || schema === null) return null;
    var s = JSON.stringify(schema);
    if (typeof s !== 'string') throw new TypeError('Tool schema must serialize to a JSON object');
    var parsed = JSON.parse(s);
    if (parsed === null || typeof parsed !== 'object') throw new TypeError('Tool schema must serialize to a JSON object');
    return s;
  }
  function makeEventTarget() {
    try { return new EventTarget(); } catch (e) {
      var listeners = {};
      return {
        addEventListener: function (t, f) { (listeners[t] = listeners[t] || []).push(f); },
        removeEventListener: function (t, f) { listeners[t] = (listeners[t] || []).filter(function (x) { return x !== f; }); },
        dispatchEvent: function (ev) { (listeners[ev.type] || []).slice().forEach(function (f) { try { f.call(this, ev); } catch (_) {} }); return true; }
      };
    }
  }
  function fire(target, type, init) {
    var ev;
    try { ev = new Event(type); } catch (e) { ev = { type: type }; }
    if (init) for (var k in init) { try { Object.defineProperty(ev, k, { value: init[k], enumerable: true }); } catch (_) { ev[k] = init[k]; } }
    var handler = target['on' + type];
    if (typeof handler === 'function') { try { handler.call(target, ev); } catch (_) {} }
    target.dispatchEvent(ev);
  }

  var modelContext = nativeModelContext ? document.modelContext : makeEventTarget();
  var toolManager = nativeToolManager ? g.toolManager : makeEventTarget();
  function changed() { if (!nativeModelContext) fire(modelContext, 'toolchange'); }

  function define(def) {
    if (registry.has(def.name)) throw domError('InvalidStateError', 'A tool named "' + def.name + '" is already registered');
    registry.set(def.name, def);
    changed();
  }

  // Current spec: window.toolManager.registerTool(ToolManagerTool, { signal, exposedTo })
  if (!nativeToolManager) {
    toolManager.ontoolactivated = null;
    toolManager.ontoolcancel = null;
    toolManager.registerTool = function (tool, options) {
      return new Promise(function (resolve, reject) {
        try {
          options = options || {};
          if (!tool || typeof tool.name !== 'string' || !tool.name) throw new TypeError('Tool name is required');
          if (typeof tool.execute !== 'function') throw new TypeError('Tool execute callback is required');
          if (options.signal && options.signal.aborted) throw domError('AbortError', 'Registration aborted');
          var nlp = tool.naturalLanguageProperties || null;
          var def = {
            id: ++seq, name: tool.name, execute: tool.execute, legacy: false,
            title: nlp && typeof nlp.title === 'string' ? nlp.title : '',
            description: nlp ? String(nlp.description) : '',
            inputSchema: nlp ? serializeSchema(nlp.inputSchema) : null,
            outputSchema: nlp ? serializeSchema(nlp.outputSchema) : null,
            annotations: nlp && nlp.annotations ? JSON.parse(JSON.stringify(nlp.annotations)) : null,
            exposed: !!nlp // only tools with natural language properties reach the agent
          };
          define(def);
          if (options.signal) options.signal.addEventListener('abort', function () {
            if (registry.get(def.name) === def) { registry.delete(def.name); changed(); }
          });
          resolve(undefined);
        } catch (e) { reject(e); }
      });
    };
    toolManager.waitForToolsUntil = function (promise) { readyPromises.push(Promise.resolve(promise).catch(function () {})); };
    try { Object.defineProperty(g, 'toolManager', { value: toolManager, configurable: true, enumerable: true }); } catch (e) { g.toolManager = toolManager; }
  }

  function originOf() {
    var loc = g.location;
    if (!loc) return '';
    if (loc.origin && loc.origin !== 'null') return String(loc.origin);
    try { return new URL(String(loc.href)).origin; } catch (e) { return loc.protocol && loc.host ? loc.protocol + '//' + loc.host : ''; }
  }

  function toolObject(def) {
    var t = {};
    var ann = def.annotations ? JSON.parse(JSON.stringify(def.annotations)) : null;
    Object.defineProperties(t, {
      name: { value: def.name, enumerable: true },
      title: { value: def.title, enumerable: true },
      description: { value: def.description, enumerable: true },
      inputSchema: { value: def.inputSchema ? JSON.parse(def.inputSchema) : null, enumerable: true },
      outputSchema: { value: def.outputSchema ? JSON.parse(def.outputSchema) : null, enumerable: true },
      source: { value: g, enumerable: true },
      origin: { value: originOf(), enumerable: true },
      annotations: { value: ann, enumerable: true }
    });
    t.execute = function (inputObject, options) {
      options = options || {};
      return new Promise(function (resolve, reject) {
        if (registry.get(def.name) !== def) return reject(domError('InvalidStateError', 'Tool "' + def.name + '" is no longer registered'));
        var input;
        try {
          var s = JSON.stringify(inputObject === undefined ? {} : inputObject);
          input = JSON.parse(s);
          if (input === null || typeof input !== 'object') throw new TypeError('Tool input must be a JSON object');
        } catch (e) { return reject(e); }
        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        if (options.signal) {
          if (options.signal.aborted) return reject(domError('AbortError', 'Aborted'));
          options.signal.addEventListener('abort', function () {
            if (controller) controller.abort();
            if (!nativeToolManager) fire(toolManager, 'toolcancel', { toolName: def.name });
            reject(domError('AbortError', 'Aborted'));
          });
        }
        if (!nativeToolManager) fire(toolManager, 'toolactivated', { toolName: def.name });
        var result;
        try {
          if (def.legacy) {
            // Explainer-era callback: execute(input, client) with client.requestUserInteraction(cb)
            result = def.execute(input, { requestUserInteraction: function (cb) { return Promise.resolve(typeof cb === 'function' ? cb() : undefined); } });
          } else {
            result = def.execute(input, { signal: controller ? controller.signal : undefined });
          }
        } catch (e) { return reject(e); }
        Promise.resolve(result).then(function (v) {
          var out;
          try { out = JSON.stringify(v === undefined ? null : v); } catch (e) { return reject(domError('DataError', 'unserializable result')); }
          resolve(out === undefined ? 'null' : out);
        }, reject);
      });
    };
    return t;
  }

  if (!nativeModelContext) {
    modelContext.ontoolchange = null;
    modelContext.getTools = function (options) {
      var origins = options && options.fromOrigins;
      return Promise.all(readyPromises).then(function () {
        var out = [];
        registry.forEach(function (def) {
          if (!def.exposed) return;
          var t = toolObject(def);
          if (origins && origins.length && origins.indexOf(t.origin) < 0) return;
          out.push(t);
        });
        return out;
      });
    };
    try { Object.defineProperty(document, 'modelContext', { value: modelContext, configurable: true, enumerable: true }); } catch (e) { document.modelContext = modelContext; }
  }

  // Explainer-era API on navigator.modelContext
  if (typeof navigator !== 'undefined' && !navigator.modelContext) {
    var legacyNames = new Set();
    function legacyDef(tool) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) throw new TypeError('Tool name is required');
      if (typeof tool.execute !== 'function') throw new TypeError('Tool execute callback is required');
      return {
        id: ++seq, name: tool.name, execute: tool.execute, legacy: true,
        title: typeof tool.title === 'string' ? tool.title : '',
        description: String(tool.description || ''),
        inputSchema: serializeSchema(tool.inputSchema || { type: 'object', properties: {} }),
        outputSchema: serializeSchema(tool.outputSchema),
        annotations: tool.annotations ? JSON.parse(JSON.stringify(tool.annotations)) : null,
        exposed: true
      };
    }
    var legacy = {
      registerTool: function (tool) {
        var def = legacyDef(tool);
        define(def);
        legacyNames.add(def.name);
        return { unregister: function () { legacy.unregisterTool(def.name); } };
      },
      unregisterTool: function (name) { if (registry.has(name)) { registry.delete(name); legacyNames.delete(name); changed(); } },
      provideContext: function (ctx) {
        legacyNames.forEach(function (n) { registry.delete(n); });
        legacyNames.clear();
        ((ctx && ctx.tools) || []).forEach(function (t) { var d = legacyDef(t); registry.set(d.name, d); legacyNames.add(d.name); });
        changed();
      },
      clearContext: function () { legacyNames.forEach(function (n) { registry.delete(n); }); legacyNames.clear(); changed(); }
    };
    try { Object.defineProperty(navigator, 'modelContext', { value: legacy, configurable: true, enumerable: true }); } catch (e) { try { navigator.modelContext = legacy; } catch (_) {} }
  }

  g.__orbisWebMCP = { version: '${WEBMCP_SHIM_VERSION}', polyfilled: true };
  return 'installed';
})()`;

// Auto-declutter: hides cookie / consent banners and page-blocking overlays so the agent reads (and can
// act on) the page instead of the popup.
//
// - Consent platforms are found by their own container ids/classes (vendor markup, not words), so any
//   language works. Nothing is ever accepted: "hide" only hides the banner (no choice is recorded), and
//   "reject" first calls the platform's own reject-all API where it has one, then hides the banner.
// - Other overlays are found by layout: fixed-position elements that cover most of the viewport, or a
//   full-width bar at the top or bottom edge. Navigation bars, page headers, login dialogs (password
//   fields) and the element being typed in are left alone. Page scroll locked by the popup is restored.
// - Elements are hidden (hidden attribute + display:none), not removed, so page frameworks keep working.
//
// The function source runs in the page on both engines (the native engine has computed styles and
// layout boxes but no MutationObserver; Chrome also watches for banners injected later).

import { INIT_ALWAYS_MARKER } from '../engine/page.js';

export type DeclutterMode = 'hide' | 'reject';

export interface DeclutterConfig {
  mode: DeclutterMode;
  // Also hide overlays found by layout (default true); vendor banners are always handled
  structural?: boolean;
}

export interface DeclutterReport {
  hidden: Array<{ reason: string; tag: string; id: string; className: string }>;
  rejected: string[];
  scrollUnlocked: boolean;
}

// Vendor consent platforms: containers to hide, and the reject-all call where the platform offers one
export const CONSENT_PLATFORMS: Array<{ name: string; selectors: string[]; reject?: string }> = [
  { name: 'OneTrust', selectors: ['#onetrust-consent-sdk', '#onetrust-banner-sdk', '.onetrust-pc-dark-filter'], reject: 'window.OneTrust && typeof OneTrust.RejectAll === "function" && (OneTrust.RejectAll(), true)' },
  { name: 'Cookiebot', selectors: ['#CybotCookiebotDialog', '#CybotCookiebotDialogBodyUnderlay', '#cookiebanner'], reject: 'window.Cookiebot && (typeof Cookiebot.decline === "function" ? (Cookiebot.decline(), true) : typeof Cookiebot.submitCustomConsent === "function" && (Cookiebot.submitCustomConsent(false, false, false), true))' },
  { name: 'Didomi', selectors: ['#didomi-host', '.didomi-popup-backdrop'], reject: 'window.Didomi && typeof Didomi.setUserDisagreeToAll === "function" && (Didomi.setUserDisagreeToAll(), true)' },
  { name: 'Usercentrics', selectors: ['#usercentrics-root', '#usercentrics-cmp-ui', '#uc-banner'], reject: 'window.UC_UI && typeof UC_UI.denyAllConsents === "function" && (UC_UI.denyAllConsents(), true)' },
  { name: 'consentmanager', selectors: ['#cmpbox', '#cmpbox2'], reject: 'typeof window.__cmp === "function" && (__cmp("setConsent", 0), true)' },
  { name: 'Quantcast Choice', selectors: ['#qc-cmp2-container', '.qc-cmp2-container'] },
  { name: 'TrustArc', selectors: ['#truste-consent-track', '#consent_blackbar', '.truste_overlay', '.truste_box_overlay'] },
  { name: 'Sourcepoint', selectors: ['div[id^="sp_message_container_"]'] },
  { name: 'Google consent', selectors: ['.fc-consent-root', '.fc-dialog-overlay'] },
  { name: 'Osano', selectors: ['.osano-cm-window', '.osano-cm-dialog'] },
  { name: 'CookieYes', selectors: ['.cky-consent-container', '.cky-overlay', '.cky-modal'] },
  { name: 'Complianz', selectors: ['#cmplz-cookiebanner-container', '.cmplz-cookiebanner'] },
  { name: 'iubenda', selectors: ['#iubenda-cs-banner'] },
  { name: 'Klaro', selectors: ['.klaro .cookie-notice', '.klaro .cookie-modal'] },
  { name: 'Borlabs', selectors: ['#BorlabsCookieBox'] },
  { name: 'Cookie Consent', selectors: ['.cc-window', '.cc-banner', '#cc-main', '#cc--main'] },
  { name: 'Termly', selectors: ['#termly-code-snippet-support'] },
  { name: 'Shopify', selectors: ['#shopify-pc__banner'] },
];

// The in-page function. Returns a DeclutterReport. Idempotent: hidden elements are marked and skipped.
export const DECLUTTER_FN = `function __orbisDeclutter(cfg) {
  cfg = cfg || {};
  var report = { hidden: [], rejected: [], scrollUnlocked: false };
  var doc = document;
  var root = doc.documentElement;
  if (!root) return report;
  var platforms = ${JSON.stringify(CONSENT_PLATFORMS.map((p) => ({ name: p.name, selectors: p.selectors })))};
  var rejectors = {${CONSENT_PLATFORMS.filter((p) => p.reject).map((p) => `${JSON.stringify(p.name)}: function () { return ${p.reject}; }`).join(', ')}};
  var MARK = 'data-orbis-decluttered';
  var hide = function (el, reason) {
    if (!el || el.getAttribute(MARK) !== null || el === root || el === doc.body) return;
    el.setAttribute(MARK, reason);
    el.setAttribute('hidden', '');
    el.setAttribute('aria-hidden', 'true');
    var style = el.getAttribute('style') || '';
    el.setAttribute('style', style + (style && !/;\\s*$/.test(style) ? ';' : '') + 'display:none !important');
    report.hidden.push({ reason: reason, tag: (el.tagName || '').toLowerCase(), id: el.id || '', className: String(el.getAttribute('class') || '').slice(0, 80) });
  };
  var q = function (sel) { try { return Array.prototype.slice.call(doc.querySelectorAll(sel)); } catch (e) { return []; } };

  // 1. Consent platforms
  for (var i = 0; i < platforms.length; i++) {
    var p = platforms[i];
    var found = [];
    for (var j = 0; j < p.selectors.length; j++) found = found.concat(q(p.selectors[j]));
    // Outermost containers only: a banner inside an already-found container goes with it
    found = found.filter(function (el, idx) {
      if (el.getAttribute(MARK) !== null) return false;
      for (var a = el.parentElement; a; a = a.parentElement) if (a.getAttribute(MARK) !== null || found.indexOf(a) >= 0) return false;
      return found.indexOf(el) === idx;
    });
    if (!found.length) continue;
    if (cfg.mode === 'reject' && rejectors[p.name]) {
      try { if (rejectors[p.name]()) report.rejected.push(p.name); } catch (e) {}
    }
    for (var k = 0; k < found.length; k++) hide(found[k], 'consent:' + p.name);
  }

  // 2. Overlays found by layout
  if (cfg.structural !== false && typeof getComputedStyle === 'function') {
    var vw = window.innerWidth || root.clientWidth || 1280;
    var vh = window.innerHeight || root.clientHeight || 800;
    var active = doc.activeElement;
    var keep = function (el) {
      var tag = (el.tagName || '').toLowerCase();
      if (tag === 'header' || tag === 'nav' || tag === 'video') return true;
      var role = el.getAttribute('role');
      if (role === 'navigation' || role === 'banner' || role === 'menubar' || role === 'toolbar') return true;
      if (el.querySelector && (el.querySelector('nav, [role="navigation"], input[type="password"]'))) return true;
      if (active && active !== doc.body && el.contains && el.contains(active)) return true;
      if (el.querySelectorAll && el.querySelectorAll('a[href]').length >= 6) return true;
      return false;
    };
    var all = q('body *');
    for (var n = 0; n < all.length && n < 5000; n++) {
      var el = all[n];
      if (el.getAttribute(MARK) !== null) continue;
      var cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      if (!cs || cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (parseFloat(cs.opacity) === 0) continue;
      // Skip children of an already-fixed ancestor: the outermost fixed element is the overlay
      var parentFixed = false;
      for (var a = el.parentElement; a && a !== doc.body; a = a.parentElement) {
        try { if (getComputedStyle(a).position === 'fixed') { parentFixed = true; break; } } catch (e) {}
      }
      if (parentFixed) continue;
      var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r || r.width <= 0 || r.height <= 0) continue;
      var w = Math.min(r.right, vw) - Math.max(r.left, 0);
      var h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (w <= 0 || h <= 0) continue;
      var cover = (w * h) / (vw * vh);
      var fullWidth = w >= vw * 0.9;
      // Pinned by its offsets too (the native engine lays fixed elements out without bottom:)
      var off = function (v) { return v && v !== 'auto' ? parseFloat(v) : NaN; };
      var pinnedTop = off(cs.top) <= 4;
      var pinnedBottom = off(cs.bottom) <= 4 && !(off(cs.top) <= 4);
      var atEdge = r.top <= 4 || r.bottom >= vh - 4 || pinnedTop || pinnedBottom;
      var bar = fullWidth && atEdge && h <= vh * 0.4 && h >= 24;
      if (cover < 0.5 && !bar) continue;
      if (keep(el)) continue;
      // A top bar is a site header unless it is obviously a notice (has a button and little else)
      if (bar && cover < 0.5 && (r.top <= 4 || pinnedTop) && !pinnedBottom) {
        var buttons = el.querySelectorAll ? el.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]').length : 0;
        if (!buttons) continue;
      }
      hide(el, cover >= 0.5 ? 'overlay' : 'bar');
    }
  }

  // 3. Scroll locked by a popup
  if (report.hidden.length) {
    var unlock = function (el) {
      if (!el) return;
      var cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      var ovs = [cs && cs.overflow, cs && cs.overflowY, el.style && el.style.overflow, el.style && el.style.overflowY];
      if (ovs.indexOf('hidden') >= 0 || ovs.indexOf('clip') >= 0) {
        var s = el.getAttribute('style') || '';
        el.setAttribute('style', s + (s && !/;\\s*$/.test(s) ? ';' : '') + 'overflow:visible !important');
        report.scrollUnlocked = true;
      }
    };
    unlock(root);
    unlock(doc.body);
  }
  return report;
}`;

// Evaluated by memora_declutter: runs once now and returns the report
export function declutterCall(cfg: DeclutterConfig): string {
  return `(${DECLUTTER_FN})(${JSON.stringify({ mode: cfg.mode, structural: cfg.structural !== false })})`;
}

// Installed in every document when Orbis runs with --declutter: runs when the page is parsed and loaded,
// twice more for late popups, and (where MutationObserver works) on new nodes for the first 15 s. After
// the first click or key press on the page, these runs hide only consent-platform banners: an overlay
// that appears then was most likely opened by the agent (memora_declutter still checks layout).
export function declutterInitScript(cfg: DeclutterConfig): string {
  const c = JSON.stringify({ mode: cfg.mode, structural: cfg.structural !== false });
  return `${INIT_ALWAYS_MARKER}(() => {
  if (window.__orbisDeclutterInstalled) return;
  window.__orbisDeclutterInstalled = true;
  const fn = ${DECLUTTER_FN};
  const cfg = ${c};
  const log = [];
  // Once the page has been clicked or typed in, an overlay that shows up is most likely one the agent
  // opened (a login or address dialog), so later runs only handle consent platforms, not layout
  let touched = false;
  const touch = () => { touched = true; };
  for (const t of ['pointerdown', 'mousedown', 'click', 'keydown', 'input', 'submit']) window.addEventListener(t, touch, true);
  const run = () => { try { const r = fn(touched ? Object.assign({}, cfg, { structural: false }) : cfg); if (r.hidden.length || r.rejected.length) log.push(r); } catch (e) {} };
  Object.defineProperty(window, '__orbisDeclutterLog', { value: log, enumerable: false });
  // Native engine: the document is already parsed when init scripts run, and it fires no load events
  if (document.body && document.body.firstChild) { run(); setTimeout(run, 0); setTimeout(run, 500); }
  document.addEventListener('DOMContentLoaded', run);
  window.addEventListener('load', () => { run(); setTimeout(run, 1500); setTimeout(run, 4000); });
  try {
    let pending = false;
    const mo = new MutationObserver(() => { if (!pending) { pending = true; setTimeout(() => { pending = false; run(); }, 200); } });
    let watching = false;
    const start = () => { if (!watching && document.documentElement) { watching = true; mo.observe(document.documentElement, { childList: true, subtree: true }); } };
    // Chrome runs init scripts before <html> exists: attach once it does
    start();
    document.addEventListener('readystatechange', start);
    document.addEventListener('DOMContentLoaded', start);
    setTimeout(() => mo.disconnect(), 15000);
  } catch (e) {}
})();`;
}

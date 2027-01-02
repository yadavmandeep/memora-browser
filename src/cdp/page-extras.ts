import type { MemoraPage } from '../engine/page.js';
import { MemoraElement, MemoraNode, domVersion } from '../dom/node.js';
import { OBSERVERS } from '../runtime/page-observers.js';
import { FONTS } from '../runtime/page-fonts.js';
import { ANIMATIONS } from '../runtime/page-animations.js';
import { MORE_EVENTS, WINDOW_PARTS } from '../runtime/page-window.js';
import { defineLazy } from '../runtime/realm.js';
import { setAnswer, setKit } from '../dom/document-extras.js';
import { sheetElements } from '../dom/style.js';
import { isElementRendered } from './dom-compat.js';
import { ruleTexts } from '../dom/cssom.js';
import { computedStyleOf } from '../dom/computed.js';
import { canonicalName } from '../dom/css-properties.js';

// Globals of a page's window that most pages do not use: built when first read

const isNode = (o: any): boolean => o !== null && typeof o === 'object' && MemoraNode.isNode(o);

// marginTop: margin-top
const dashed = (name: string) => (name.startsWith('--') ? name : name.replace(/^(webkit|moz)(?=[A-Z])/, '-$1').replace(/[A-Z]/g, c => `-${c.toLowerCase()}`));

export function installPageExtras(page: MemoraPage): void {
  const { sandbox } = page;
  const { realm, globals: win } = sandbox;
  const lazy: Record<string, () => any> = {};
  const report = (err: unknown) => sandbox.reportError('Uncaught', err);
  // Classes made together by a piece of page code. Compiled as a function: running a script would run the page's
  // waiting promise callbacks in the middle of the code that asked for the class
  const several = (names: string[], source: string, host: () => object, file: string) => {
    let all: Record<string, any> | undefined;
    const make = () => (all ??= sandbox.compileFunction(source, ['host'], file)(host()) as Record<string, any>);
    for (const name of names) if (!(name in win)) lazy[name] = () => make()[name];
    return make;
  };

  several(['IntersectionObserver', 'IntersectionObserverEntry', 'ResizeObserver', 'ResizeObserverEntry', 'ResizeObserverSize'], OBSERVERS, () => ({
    version: domVersion,
    measure: (el: MemoraElement) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height, isElementRendered(el)]; },
    isElement: (o: any) => isNode(o) && o.nodeType === 1,
    isDocument: (o: any) => isNode(o) && o.nodeType === 9,
    report,
  }), 'orbis-observers.js');

  several(['BarProp', 'locationbar', 'menubar', 'personalbar', 'scrollbars', 'statusbar', 'toolbar', 'moveTo', 'moveBy', 'resizeTo', 'resizeBy', 'close', 'stop'], WINDOW_PARTS, () => ({
    // A navigation the page itself started
    stop: () => { sandbox.takePendingNavigation(); },
  }), 'orbis-window-parts.js');
  several(['TransitionEvent', 'AnimationEvent', 'ClipboardEvent', 'StorageEvent', 'PageTransitionEvent', 'CommandEvent'], MORE_EVENTS, () => ({}), 'orbis-more-events.js');
  for (const name of ['screenX', 'screenY', 'screenLeft', 'screenTop']) lazy[name] = () => 0;
  lazy.crossOriginIsolated = () => false;
  lazy.clientInformation = () => win.navigator;
  // A plain value: pages declare functions of this name
  win.status = '';

  const document = page.document as any;
  const fonts = several(['FontFace', 'FontFaceSet', 'FontFaceSetLoadEvent'], FONTS, () => ({
    fetch: sandbox.pagePromise(async (url: string) => {
      const answer = await realm.host.fetch(url);
      if (!answer.ok) throw new Error(String(answer.status));
      return answer.arrayBuffer();
    }),
    base: () => document.baseURI,
    sheets: () => sheetElements(document).flatMap((el: any) => {
      const { sheet } = el;
      const rules = sheet ? ruleTexts(sheet).filter(text => /^@font-face\b/i.test(text)) : [];
      return rules.length ? [{ rules, base: sheet.href || document.baseURI }] : [];
    }),
    report,
  }), 'orbis-fonts.js');

  setAnswer(document, { modified: page.lastHeaders['last-modified'], zone: () => sandbox.getEnv().timezoneId });
  let animated: Record<string, any> | undefined;
  const animations = several(['Animation', 'AnimationEffect', 'KeyframeEffect', 'AnimationTimeline', 'DocumentTimeline', 'AnimationPlaybackEvent'], ANIMATIONS, () => ({
    isElement: (o: any) => isNode(o) && o.nodeType === 1,
    knows: (name: string) => !!canonicalName(dashed(name)),
    styleOf: (el: MemoraElement, name: string) => computedStyleOf(el)?.text(canonicalName(dashed(name)) ?? name) ?? '',
    write: (el: any, name: string, value: string) => { el.style[name] = value; },
    report,
  }), 'orbis-animations.js');
  setKit(realm, { fonts: () => fonts().fonts, animations: () => (animated = animations()), styled: el => animated?.styled(el) ?? null });
  defineLazy(win, lazy, true, true);
}

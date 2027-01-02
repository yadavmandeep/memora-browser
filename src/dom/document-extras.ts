import { MemoraDocument, MemoraElement, REALM } from './node.js';

// Members of a document about its window and its answer

// The Last-Modified header a document came with, and the time zone it is shown in
const answers = new WeakMap<MemoraDocument, { modified?: string; zone(): string | null }>();
export function setAnswer(doc: MemoraDocument, answer: { modified?: string; zone(): string | null }): void { answers.set(doc, answer); }

export function installDocumentExtras(define: (proto: any, name: string, desc: PropertyDescriptor) => void): void {
  const proto = MemoraDocument.prototype;
  define(proto, 'lastModified', {
    get(this: MemoraDocument) {
      const { modified = '', zone } = answers.get(this) ?? {};
      const time = Date.parse(modified);
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone?.() ?? undefined, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return parts.format(Number.isNaN(time) ? Date.now() : time).replace(', ', ' ');
    },
  });
  define(proto, 'hidden', { get() { return false; } });
  // Orbis has no screen to fill: requestFullscreen() is not there
  for (const name of ['fullscreenEnabled', 'webkitFullscreenEnabled', 'fullscreen', 'webkitIsFullScreen']) define(proto, name, { get() { return false; } });
  for (const name of ['fullscreenElement', 'webkitFullscreenElement']) define(proto, name, { get() { return null; } });
  // Chrome checks the value and changes nothing: pages of one site no longer share an origin that way
  const { get } = Object.getOwnPropertyDescriptor(proto, 'domain')!;
  Object.defineProperty(proto, 'domain', {
    get, configurable: true, enumerable: false,
    set(this: MemoraDocument, v: any) {
      const host = get!.call(this) as string;
      const wanted = String(v);
      const refuse = (why: string) => new DOMException(`Failed to set the 'domain' property on 'Document': ${why}`, 'SecurityError');
      if (!(this as any).defaultView) throw refuse('A browsing context is required to set a domain.');
      if (!wanted) throw refuse("'' is an empty domain.");
      if (wanted !== host && !host.endsWith(`.${wanted}`)) throw refuse(`'${wanted}' is not a suffix of '${host}'.`);
    },
  });
  // Its fonts (runtime/page-fonts.ts)
  define(proto, 'fonts', { get(this: MemoraDocument) { return kitOf(this)?.fonts(); } });
  // Its animations (runtime/page-animations.ts)
  define(proto, 'timeline', { get(this: MemoraDocument) { return kitOf(this)?.animations().timeline; } });
  define(proto, 'getAnimations', { value: function getAnimations(this: MemoraDocument) { return kitOf(this)?.animations().animationsOf(this, true) ?? []; } });
  define(MemoraElement.prototype, 'animate', {
    value: function animate(this: MemoraElement, _keyframes: any) {
      if (!arguments.length) throw new TypeError("Failed to execute 'animate' on 'Element': 1 argument required, but only 0 present.");
      return kitOf(this)?.animations().animate(this, _keyframes, arguments[1]);
    },
    enumerable: true,
  });
  define(MemoraElement.prototype, 'getAnimations', { value: function getAnimations(this: MemoraElement) { return kitOf(this)?.animations().animationsOf(this, !!arguments[0]?.subtree) ?? []; }, enumerable: true });
}

// What a page's window provides for its document, set by cdp/page-extras.ts
export interface WindowKit {
  fonts(): any;
  animations(): any;
  // What running animations make of an element's style; null for most
  styled(el: MemoraElement): Record<string, string> | null;
}
const kits = new WeakMap<object, WindowKit>();
export function setKit(realm: object, kit: WindowKit): void { kits.set(realm, kit); }
export const kitOf = (node: any): WindowKit | undefined => (node[REALM] ? kits.get(node[REALM]) : undefined);

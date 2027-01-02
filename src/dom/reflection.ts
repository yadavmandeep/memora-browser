import { type MemoraElement, REALM, getAttr, hasAttr, removeAttr, setAttr, animatedString, tokenList, type MemoraTokenList } from './node.js';
// SVG elements with an address
const SVG_LINKS = new Set(['a', 'use', 'image', 'feImage', 'mpath', 'pattern', 'linearGradient', 'radialGradient', 'textPath', 'script', 'animate', 'set', 'animateMotion', 'animateTransform']);

// Properties of HTML elements that stand for an attribute, by class, as the HTML standard lists them. An element only
// has those of its own class: a page can ask ('loading' in img), and a property a page adds itself stays its own.
//
// An entry is `property`, `property:attribute` when the names differ, and `(…)` for a default or the bounds and default.

type Members = Record<string, PropertyDescriptor>;
type Read = (value: string | null, el: MemoraElement) => any;
type Write = (value: any, name: string, cls: string) => string | null;

const MAX = 2147483647;
export const integer = (text: string | null): number | null => {
  const m = text === null ? null : /^[\t\n\f\r ]*([+-]?\d+)/.exec(text);
  return m && Math.abs(+m[1]) <= MAX + (m[1][0] === '-' ? 1 : 0) ? +m[1] || 0 : null;
};
const natural = (text: string | null): number | null => { const n = integer(text); return n !== null && n >= 0 ? n : null; };
export const decimal = (text: string | null): number | null => {
  const m = text === null ? null : /^[\t\n\f\r ]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(text);
  return m && Number.isFinite(+m[1]) ? +m[1] || 0 : null;
};
const finite = (v: any, name: string, cls: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new TypeError(`Failed to set the '${name}' property on '${cls}': The provided double value is non-finite.`);
  return n;
};
const badSize = (name: string, cls: string, why: string) => new DOMException(`Failed to set the '${name}' property on '${cls}': ${why}`, 'IndexSizeError');

export const urlOf = (el: MemoraElement, value: string | null): string => {
  if (value === null) return '';
  try { return new URL(value, (el as any).baseURI).href; } catch { return value; }
};

const property = (attr: string, name: string, cls: string, read: Read, write: Write = String): PropertyDescriptor => ({
  get(this: MemoraElement) { return read(getAttr(this, attr), this); },
  set(this: MemoraElement, v: any) { const text = write(v, name, cls); if (text === null) removeAttr(this, attr); else setAttr(this, attr, text); },
  configurable: true, enumerable: true,
});

const lists = new WeakMap<MemoraElement, Map<string, MemoraTokenList>>();
const tokensOf = (el: MemoraElement, attr: string): MemoraTokenList => {
  let own = lists.get(el);
  if (!own) lists.set(el, (own = new Map()));
  let list = own.get(attr);
  if (!list) own.set(attr, (list = tokenList(el, attr)));
  return list;
};

type Kind = (attr: string, name: string, cls: string, args: number[]) => PropertyDescriptor;
const KINDS: Record<string, Kind> = {
  text: (attr, name, cls) => property(attr, name, cls, v => v ?? ''),
  // null empties it
  nulltext: (attr, name, cls) => property(attr, name, cls, v => v ?? '', v => (v === null ? '' : String(v))),
  url: (attr, name, cls) => property(attr, name, cls, (v, el) => urlOf(el, v)),
  // Without a value: the page itself
  action: (attr, name, cls) => property(attr, name, cls, (v, el) => (v ? urlOf(el, v) : el.ownerDocument?.URL ?? '')),
  flag: (attr, name, cls) => property(attr, name, cls, v => v !== null, v => (v ? '' : null)),
  tokens: (attr) => ({ get(this: MemoraElement) { return tokensOf(this, attr); }, set(this: MemoraElement, v: any) { setAttr(this, attr, String(v)); }, configurable: true, enumerable: true }),
  long: (attr, name, cls, [fallback = 0]) => property(attr, name, cls, v => integer(v) ?? fallback, v => String(v | 0)),
  // -1: no limit
  limit: (attr, name, cls) => property(attr, name, cls, v => natural(v) ?? -1, v => {
    if ((v | 0) < 0) throw badSize(name, cls, `The value provided (${v | 0}) is negative.`);
    return String(v | 0);
  }),
  count: (attr, name, cls, [fallback = 0]) => property(attr, name, cls, v => natural(v) ?? fallback, v => String(v >>> 0 > MAX ? fallback : v >>> 0)),
  positive: (attr, name, cls, [fallback = 1]) => property(attr, name, cls, v => natural(v) || fallback, v => {
    if (v >>> 0 === 0) throw badSize(name, cls, 'The value provided is 0, which is an invalid size.');
    return String(v >>> 0 > MAX ? fallback : v >>> 0);
  }),
  fallback: (attr, name, cls, [fallback = 1]) => property(attr, name, cls, v => natural(v) || fallback, v => String(v >>> 0 > MAX ? fallback : v >>> 0 || fallback)),
  clamp: (attr, name, cls, [min, max, fallback]) => property(attr, name, cls, v => {
    const n = /^[\t\n\f\r ]*\+?\d/.test(v ?? '') ? parseInt(v!, 10) : null;
    return n === null ? fallback : Math.min(max, Math.max(min, n));
  }, v => String(v >>> 0 > MAX ? fallback : v >>> 0)),
  double: (attr, name, cls, [fallback = 0]) => property(attr, name, cls, v => decimal(v) ?? fallback, v => String(finite(v, name, cls))),
};

const TABLE: Record<string, Record<string, string>> = {
  HTMLElement: { text: 'title lang accessKey nonce', flag: 'inert autofocus' },
  HTMLBaseElement: { text: 'target' },
  HTMLLinkElement: { url: 'href', text: 'rel media integrity hreflang type imageSrcset imageSizes charset rev target', tokens: 'relList:rel sizes', flag: 'disabled' },
  HTMLMetaElement: { text: 'name httpEquiv:http-equiv content media scheme' },
  HTMLStyleElement: { text: 'media type' },
  HTMLQuoteElement: { url: 'cite' },
  HTMLOListElement: { flag: 'reversed compact', long: 'start(1)', text: 'type' },
  HTMLLIElement: { long: 'value', text: 'type' },
  HTMLAnchorElement: { text: 'download ping rel coords charset name rev shape hreflang type target', tokens: 'relList:rel' },
  HTMLDataElement: { text: 'value' },
  HTMLTimeElement: { text: 'dateTime' },
  HTMLModElement: { url: 'cite', text: 'dateTime' },
  HTMLSourceElement: { url: 'src', text: 'type srcset sizes media', count: 'width height' },
  HTMLImageElement: { text: 'alt srcset sizes useMap name align', url: 'src lowsrc longDesc', flag: 'isMap', count: 'hspace vspace', nulltext: 'border' },
  HTMLIFrameElement: { url: 'src longDesc', text: 'srcdoc name allow width height align scrolling frameBorder', tokens: 'sandbox', flag: 'allowFullscreen', nulltext: 'marginHeight marginWidth' },
  HTMLEmbedElement: { url: 'src', text: 'type width height align name' },
  HTMLObjectElement: { url: 'data codeBase', text: 'type name width height align archive code standby codeType useMap', flag: 'declare', count: 'hspace vspace', nulltext: 'border' },
  HTMLVideoElement: { count: 'width height', url: 'poster', flag: 'playsInline' },
  HTMLTrackElement: { url: 'src', text: 'srclang label', flag: 'default' },
  HTMLMediaElement: { url: 'src', flag: 'autoplay loop controls defaultMuted:muted', tokens: 'controlsList' },
  HTMLMapElement: { text: 'name' },
  HTMLAreaElement: { text: 'alt coords shape download ping rel hreflang type target', tokens: 'relList:rel', flag: 'noHref' },
  HTMLTableColElement: { clamp: 'span(1,1000,1)', text: 'align ch:char chOff:charoff vAlign width' },
  HTMLTableCellElement: { clamp: 'colSpan(1,1000,1) rowSpan(0,65534,1)', text: 'headers abbr align axis height width ch:char chOff:charoff vAlign', flag: 'noWrap', nulltext: 'bgColor' },
  HTMLFormElement: { text: 'acceptCharset:accept-charset name target rel', flag: 'noValidate', tokens: 'relList:rel', action: 'action' },
  HTMLLabelElement: { text: 'htmlFor:for' },
  HTMLInputElement: {
    text: 'accept alt dirName formTarget max min name pattern placeholder step align useMap', flag: 'disabled formNoValidate multiple readOnly required',
    limit: 'maxLength minLength', positive: 'size(20)', url: 'src', action: 'formAction',
  },
  HTMLButtonElement: { flag: 'disabled formNoValidate', text: 'formTarget name value', action: 'formAction' },
  HTMLSelectElement: { flag: 'disabled multiple required', text: 'name', count: 'size' },
  HTMLOptGroupElement: { flag: 'disabled', text: 'label' },
  HTMLOptionElement: { flag: 'disabled' },
  HTMLTextAreaElement: { fallback: 'cols(20) rows(2)', text: 'dirName name placeholder wrap', flag: 'disabled readOnly required', limit: 'maxLength minLength' },
  HTMLOutputElement: { tokens: 'htmlFor:for', text: 'name' },
  HTMLFieldSetElement: { flag: 'disabled', text: 'name' },
  HTMLDetailsElement: { text: 'name' },
  HTMLDialogElement: { flag: 'open' },
  HTMLTemplateElement: {
    flag: 'shadowRootDelegatesFocus:shadowrootdelegatesfocus shadowRootClonable:shadowrootclonable shadowRootSerializable:shadowrootserializable',
    text: 'shadowRootCustomElementRegistry:shadowrootcustomelementregistry',
  },
  HTMLScriptElement: { url: 'src', text: 'type integrity charset event htmlFor:for', flag: 'noModule defer' },
  HTMLSlotElement: { text: 'name' },
  HTMLCanvasElement: { count: 'width(300) height(150)' },
  HTMLMarqueeElement: { text: 'behavior bgColor direction height width', count: 'hspace scrollAmount(6) scrollDelay(85) vspace', flag: 'trueSpeed' },
  HTMLFrameSetElement: { text: 'cols rows' },
  HTMLFrameElement: { text: 'name scrolling frameBorder', url: 'src longDesc', flag: 'noResize', nulltext: 'marginHeight marginWidth' },
  HTMLBodyElement: { nulltext: 'text link vLink aLink bgColor', text: 'background' },
  HTMLBRElement: { text: 'clear' },
  HTMLTableCaptionElement: { text: 'align' },
  HTMLDirectoryElement: { flag: 'compact' },
  HTMLDivElement: { text: 'align' },
  HTMLDListElement: { flag: 'compact' },
  HTMLFontElement: { nulltext: 'color', text: 'face size' },
  HTMLHeadingElement: { text: 'align' },
  HTMLHRElement: { text: 'align color size width', flag: 'noShade' },
  HTMLHtmlElement: { text: 'version' },
  HTMLLegendElement: { text: 'align' },
  HTMLMenuElement: { flag: 'compact' },
  HTMLParagraphElement: { text: 'align' },
  HTMLParamElement: { text: 'name value type valueType' },
  HTMLPreElement: { long: 'width' },
  HTMLTableElement: { text: 'align border frame rules summary width', nulltext: 'bgColor cellPadding cellSpacing' },
  HTMLTableSectionElement: { text: 'align ch:char chOff:charoff vAlign' },
  HTMLTableRowElement: { text: 'align ch:char chOff:charoff vAlign', nulltext: 'bgColor' },
  HTMLUListElement: { flag: 'compact', text: 'type' },
};

// ---- Attributes with a fixed set of values: [values, when missing, when unknown, other spellings]
type Choice = [values: string, missing?: string | null, unknown?: string | null, other?: Record<string, string>];
const CORS: Choice = ['anonymous use-credentials', null, 'anonymous', { '': 'anonymous' }];
const REFERRER: Choice = ['no-referrer no-referrer-when-downgrade same-origin origin strict-origin origin-when-cross-origin strict-origin-when-cross-origin unsafe-url'];
const ENCODING = 'application/x-www-form-urlencoded multipart/form-data text/plain';
const LOADING: Choice = ['lazy eager', 'eager', 'eager'];
const PRIORITY: Choice = ['high low auto', 'auto', 'auto'];
const CHOICES: Record<string, Record<string, Choice>> = {
  HTMLElement: {
    dir: ['ltr rtl auto'], enterKeyHint: ['enter done go next previous search send'], inputMode: ['none text tel url email numeric decimal search'],
  },
  HTMLFormElement: { 'encoding:enctype': [ENCODING, ENCODING.split(' ')[0], ENCODING.split(' ')[0]], enctype: [ENCODING, ENCODING.split(' ')[0], ENCODING.split(' ')[0]], method: ['get post dialog', 'get', 'get'], autocomplete: ['on off', 'on', 'on'] },
  HTMLInputElement: {
    type: ['hidden text search tel url email password date month week time datetime-local number range color checkbox radio file submit image reset button', 'text', 'text'],
    formEnctype: [ENCODING, '', ENCODING.split(' ')[0]], formMethod: ['get post dialog', '', 'get'],
  },
  HTMLButtonElement: { type: ['submit reset button', 'submit', 'submit'], formEnctype: [ENCODING, '', ENCODING.split(' ')[0]], formMethod: ['get post dialog', '', 'get'] },
  HTMLImageElement: { crossOrigin: CORS, referrerPolicy: REFERRER, decoding: ['async sync auto', 'auto', 'auto'], loading: LOADING, fetchPriority: PRIORITY },
  HTMLLinkElement: { crossOrigin: CORS, referrerPolicy: REFERRER, fetchPriority: PRIORITY, as: ['fetch audio document embed font image manifest object report script sharedworker style track video worker xslt'] },
  HTMLScriptElement: { crossOrigin: CORS, referrerPolicy: REFERRER, fetchPriority: PRIORITY },
  HTMLMediaElement: { crossOrigin: CORS, loading: LOADING, preload: ['none metadata auto', 'metadata', 'metadata', { '': 'auto' }] },
  HTMLAnchorElement: { referrerPolicy: REFERRER }, HTMLAreaElement: { referrerPolicy: REFERRER },
  HTMLIFrameElement: { referrerPolicy: REFERRER, loading: LOADING },
  HTMLTrackElement: { kind: ['subtitles captions descriptions chapters metadata', 'subtitles', 'metadata'] },
  HTMLTemplateElement: { shadowRootMode: ['open closed'], shadowRootSlotAssignment: ['named manual', 'named', 'named'] },
  HTMLTableCellElement: { scope: ['row col rowgroup colgroup'] },
};
const lower = (text: string) => text.replace(/[A-Z]/g, c => c.toLowerCase());
const choice = (attr: string, name: string, cls: string, [values, missing = '', unknown = '', other = {}]: Choice): PropertyDescriptor => {
  const known = new Map([...values.split(' ').map(v => [v, v] as const), ...Object.entries(other)]);
  return property(attr, name, cls, v => (v === null ? missing : known.get(lower(v)) ?? unknown), missing === null ? v => (v === null || v === undefined ? null : String(v)) : String);
};

// ---- Those with rules of their own
const accessor = (get: (this: any) => any, set?: (this: any, v: any) => void): PropertyDescriptor => ({ get, set, configurable: true, enumerable: true });
const measure = (attr: string, cls: string, read: (this: any) => number) => accessor(read, function (v) { setAttr(this, attr, String(finite(v, attr, cls))); });
const between = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
const inherited = (attr: string, yes: string[], no: string[], fallback: boolean) => function (this: MemoraElement): boolean {
  for (let el: any = this; el && el.nodeType === 1; el = el.parentNode) {
    const v = getAttr(el, attr)?.toLowerCase();
    if (v !== undefined && yes.includes(v)) return true;
    if (v !== undefined && no.includes(v)) return false;
  }
  return fallback;
};
const EDITABLE = ['true', 'false', 'plaintext-only'];
const pictured = (side: 'width' | 'height') => accessor(function () {
  return natural(getAttr(this, side)) ?? (this[side === 'width' ? 'offsetWidth' : 'offsetHeight'] || 0);
}, function (v) { setAttr(this, side, String(v >>> 0 > MAX ? 0 : v >>> 0)); });
// autocomplete: the parts of the attribute the standard knows, in their order; anything else counts as none
const WHO = 'name honorific-prefix given-name additional-name family-name honorific-suffix nickname username new-password current-password one-time-code organization-title organization street-address address-line1 address-line2 address-line3 address-level4 address-level3 address-level2 address-level1 country country-name postal-code cc-name cc-given-name cc-additional-name cc-family-name cc-number cc-exp cc-exp-month cc-exp-year cc-csc cc-type transaction-currency transaction-amount language bday bday-day bday-month bday-year sex url photo'.split(' ');
const REACH = 'tel tel-country-code tel-national tel-area-code tel-local tel-local-prefix tel-local-suffix tel-extension email impp'.split(' ');
const autocomplete = accessor(function () {
  const words = (getAttr(this, 'autocomplete') ?? '').toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
  const text = words.join(' ');
  const key = words.length > 1 && words.at(-1) === 'webauthn' ? (words.pop(), true) : false;
  const field = words.pop();
  if (!field) return '';
  if (field === 'on' || field === 'off') return words.length || key || (this.localName === 'input' && getAttr(this, 'type')?.toLowerCase() === 'hidden') ? '' : field;
  if (field === 'webauthn') return words.length ? '' : field;
  if (!WHO.includes(field) && !REACH.includes(field)) return '';
  if (REACH.includes(field) && /^(home|work|mobile|fax|pager)$/.test(words.at(-1) ?? '')) words.pop();
  if (/^(shipping|billing)$/.test(words.at(-1) ?? '')) words.pop();
  if (words.at(-1)?.startsWith('section-')) words.pop();
  return words.length ? '' : text;
}, function (v) { setAttr(this, 'autocomplete', String(v)); });
const meterValue = (el: any, name: string, fallback: number) => decimal(getAttr(el, name)) ?? fallback;

const OWN: Record<string, Members> = {
  HTMLElement: {
    draggable: accessor(function () {
      const v = getAttr(this, 'draggable')?.toLowerCase();
      return v === 'true' || (v !== 'false' && (this.localName === 'img' ? hasAttr(this, 'src') : this.localName === 'a' && hasAttr(this, 'href')));
    }, function (v) { setAttr(this, 'draggable', String(!!v)); }),
    spellcheck: accessor(inherited('spellcheck', ['true', ''], ['false'], true), function (v) { setAttr(this, 'spellcheck', String(!!v)); }),
    translate: accessor(inherited('translate', ['yes', ''], ['no'], true), function (v) { setAttr(this, 'translate', v ? 'yes' : 'no'); }),
    hidden: accessor(function () { const v = getAttr(this, 'hidden'); return v?.toLowerCase() === 'until-found' ? 'until-found' : v !== null; }, function (v) {
      if (typeof v === 'string' && v.toLowerCase() === 'until-found') setAttr(this, 'hidden', 'until-found');
      else if (v) setAttr(this, 'hidden', ''); else removeAttr(this, 'hidden');
    }),
    contentEditable: accessor(function () { const v = getAttr(this, 'contenteditable')?.toLowerCase(); return v === '' ? 'true' : v !== undefined && EDITABLE.includes(v) ? v : 'inherit'; }, function (v) {
      const text = String(v).toLowerCase();
      if (text === 'inherit') removeAttr(this, 'contenteditable');
      else if (EDITABLE.includes(text)) setAttr(this, 'contenteditable', text);
      else throw new DOMException(`Failed to set the 'contentEditable' property on 'HTMLElement': The value provided ('${v}') is not one of 'true', 'false', 'plaintext-only', or 'inherit'.`, 'SyntaxError');
    }),
  },
  SVGElement: {
    className: accessor(function () { return animatedString(this, 'class'); }),
    href: accessor(function () { return SVG_LINKS.has(this.localName) ? animatedString(this, 'href', 'xlink:href') : undefined; }),
  },
  HTMLBaseElement: {
    href: accessor(function () {
      const v = getAttr(this, 'href');
      try { return new URL(v ?? '', this.ownerDocument?.URL).href; } catch { return v ?? ''; }
    }, function (v) { setAttr(this, 'href', String(v)); }),
  },
  HTMLImageElement: { width: pictured('width'), height: pictured('height') },
  HTMLInputElement: { width: pictured('width'), height: pictured('height'), autocomplete },
  HTMLSelectElement: { autocomplete }, HTMLTextAreaElement: { autocomplete },
  HTMLProgressElement: {
    max: accessor(function () { const n = meterValue(this, 'max', 1); return n > 0 ? n : 1; }, function (v) { const n = finite(v, 'max', 'HTMLProgressElement'); if (n > 0) setAttr(this, 'max', String(n)); }),
    value: measure('value', 'HTMLProgressElement', function () { return between(meterValue(this, 'value', 0), 0, this.max); }),
    position: accessor(function () { return hasAttr(this, 'value') ? this.value / this.max : -1; }),
  },
  HTMLMeterElement: {
    min: measure('min', 'HTMLMeterElement', function () { return meterValue(this, 'min', 0); }),
    max: measure('max', 'HTMLMeterElement', function () { return Math.max(this.min, meterValue(this, 'max', 1)); }),
    value: measure('value', 'HTMLMeterElement', function () { return between(meterValue(this, 'value', 0), this.min, this.max); }),
    low: measure('low', 'HTMLMeterElement', function () { return between(meterValue(this, 'low', this.min), this.min, this.max); }),
    high: measure('high', 'HTMLMeterElement', function () { return between(meterValue(this, 'high', this.max), this.low, this.max); }),
    optimum: measure('optimum', 'HTMLMeterElement', function () { return between(meterValue(this, 'optimum', (this.min + this.max) / 2), this.min, this.max); }),
  },
  HTMLOutputElement: { type: accessor(() => 'output') }, HTMLFieldSetElement: { type: accessor(() => 'fieldset') },
};

function build(cls: string): Members {
  const out: Members = {};
  for (const [kind, entries] of Object.entries(TABLE[cls] ?? {})) {
    for (const entry of entries.split(' ')) {
      const [, name, attr, args] = /^(\w+)(?::([\w-]+))?(?:\((.*)\))?$/.exec(entry)!;
      out[name] = KINDS[kind](attr ?? name.toLowerCase(), name, cls, args ? args.split(',').map(Number) : []);
    }
  }
  for (const [entry, values] of Object.entries(CHOICES[cls] ?? {})) {
    const [name, attr = name.toLowerCase()] = entry.split(':');
    out[name] = choice(attr, name, cls, values);
  }
  return Object.assign(out, OWN[cls]);
}

const built = new Map<string, Members>();
export function reflectedMembers(cls: string): Members {
  let members = built.get(cls);
  if (!members) built.set(cls, (members = build(cls)));
  return members;
}

// Members the engine has on every element (it asks any element for its value), which pages find only on these classes
const TEXT_FIELDS = ['HTMLInputElement', 'HTMLTextAreaElement'];
const CONTROLS = [...TEXT_FIELDS, 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLOutputElement'];
const HOMES: Record<string, string[]> = {
  value: [...TEXT_FIELDS, 'HTMLSelectElement', 'HTMLOptionElement', 'HTMLOutputElement'], checked: ['HTMLInputElement'], defaultChecked: ['HTMLInputElement'],
  indeterminate: ['HTMLInputElement'], files: ['HTMLInputElement'], defaultValue: [...TEXT_FIELDS, 'HTMLOutputElement'], selected: ['HTMLOptionElement'], defaultSelected: ['HTMLOptionElement'],
  index: ['HTMLOptionElement'], text: ['HTMLOptionElement', 'HTMLAnchorElement', 'HTMLScriptElement', 'HTMLTitleElement'], label: ['HTMLOptionElement'],
  options: ['HTMLSelectElement', 'HTMLDataListElement'], selectedOptions: ['HTMLSelectElement'], selectedIndex: ['HTMLSelectElement'],
  form: [...CONTROLS, 'HTMLFieldSetElement', 'HTMLObjectElement', 'HTMLLabelElement', 'HTMLLegendElement', 'HTMLOptionElement'], labels: [...CONTROLS, 'HTMLMeterElement', 'HTMLProgressElement'],
  control: ['HTMLLabelElement'], elements: ['HTMLFormElement', 'HTMLFieldSetElement'], submit: ['HTMLFormElement'], requestSubmit: ['HTMLFormElement'],
  type: ['HTMLSelectElement', 'HTMLTextAreaElement'], async: ['HTMLScriptElement'], sheet: ['HTMLLinkElement', 'HTMLStyleElement'],
  contentDocument: ['HTMLIFrameElement', 'HTMLFrameElement'], contentWindow: ['HTMLIFrameElement', 'HTMLFrameElement'],
  select: TEXT_FIELDS, setSelectionRange: TEXT_FIELDS, selectionStart: TEXT_FIELDS, selectionEnd: TEXT_FIELDS, currentSrc: ['HTMLImageElement', 'HTMLMediaElement'],
  href: ['HTMLAnchorElement', 'HTMLAreaElement'],
  ...Object.fromEntries(['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'username', 'password', 'origin'].map(name => [name, ['HTMLAnchorElement', 'HTMLAreaElement']])),
  ...Object.fromEntries(['isContentEditable', 'innerText', 'outerText', 'offsetWidth', 'offsetHeight', 'offsetTop', 'offsetLeft', 'offsetParent'].map(name => [name, ['HTMLElement']])),
  ...Object.fromEntries('src action rel target alt media integrity dir crossOrigin defer noModule inert open method relList contentEditable disabled readOnly required multiple hidden name placeholder title lang htmlFor httpEquiv'
    .split(' ').map(name => [name, []])),
};
// Those no page finds on Element.prototype
export const CLASS_ONLY = Object.keys(HOMES);
export const homeMembers = (cls: string): string[] => CLASS_ONLY.filter(name => HOMES[name].includes(cls));

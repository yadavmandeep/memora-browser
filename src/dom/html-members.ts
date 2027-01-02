import { MemoraDocument, MemoraElement, MemoraNode, REALM, focusedElement, getAttr, hasAttr, removeAttr, setAttr, setDetailsHook, tokenList } from './node.js';
import { resetForm } from '../engine/activation.js';
import { isModal, modals, topModal } from './modals.js';
import { selectAll } from './selector.js';
import { BODY_EVENTS, GLOBAL_EVENTS, handlerMembers } from './event-handlers.js';
import { POPOVER_MEMBERS, escapePopover, hidePopoversFor, invoke, isPopoverOpen, setPopoverTools } from './popover.js';
import { attachInternals } from './element-internals.js';
import { TABLE_MEMBERS } from './table-members.js';
import { assignTo, assignedNodes, flattenedNodes } from './flat-tree.js';

// Members of single HTML classes (HTMLDialogElement, HTMLMediaElement...). Other elements do not have them, so that
// pages can ask for them ('showModal' in element)

type Members = Record<string, PropertyDescriptor>;
const methods = (fns: Record<string, (this: any, ...args: any[]) => any>): Members =>
  Object.fromEntries(Object.entries(fns).map(([name, value]) => [name, { value, writable: true, configurable: true, enumerable: true }]));
const accessor = (get: (this: any) => any, set?: (this: any, v: any) => void): PropertyDescriptor => ({ get, set, configurable: true, enumerable: true });

// A task of the page an element belongs to. A page without scripts has nobody to tell
const later = (el: MemoraElement, fn: () => void) => { const realm = el[REALM] as any; if (realm?.attached) realm.host.task(fn); };

const plainList = (el: MemoraElement, items: MemoraNode[]) => (el[REALM] as any)?.array(items) ?? items;

// ---- <dialog>

const returnValues = new WeakMap<MemoraElement, string>();
const toggles = new WeakMap<MemoraElement, { from: string }>();
const focusBefore = new WeakMap<MemoraElement, MemoraElement>();

// Set by the DOM layer that knows what can have the focus
let focus: { can(el: MemoraElement): boolean; now(el: MemoraElement): void; clicked(el: MemoraElement): MemoraElement | null } = { can: () => false, now: () => {}, clicked: () => null };
export function setFocusProvider(provider: typeof focus): void { focus = provider; }
// The focus goes to the control of a label a person clicked
export function focusClicked(el: MemoraElement): void { const target = focus.clicked(el); if (target && focus.can(target)) focus.now(target); }

const event = (target: MemoraElement, type: string, init: object = {}) => ({ type, target, bubbles: false, cancelable: false, ...init });

function toggled(el: MemoraElement, oldState: string, newState: string, source: MemoraElement | null = null): void {
  // Several changes in one task are reported once
  const waiting = toggles.get(el);
  if (waiting) toggles.delete(el);
  const entry = { from: waiting?.from ?? oldState };
  toggles.set(el, entry);
  later(el, () => {
    if (toggles.get(el) !== entry) return;
    toggles.delete(el);
    el._emit(event(el, 'toggle', { oldState: entry.from, newState, source }));
  });
}
setPopoverTools({ toggled, emit: (el, type, init) => el._emit(event(el, type, init)), canFocus: el => focus.can(el), focus: el => focus.now(el) });

function openDialog(el: MemoraElement, modal: boolean): void {
  const method = modal ? 'showModal' : 'show';
  const failed = (why: string) => new DOMException(`Failed to execute '${method}' on 'HTMLDialogElement': ${why}`, 'InvalidStateError');
  if (modal && !hasAttr(el, 'open') && isPopoverOpen(el)) throw failed('The dialog is already open as a Popover, and therefore cannot be opened as a modal dialog.');
  if (hasAttr(el, 'open')) {
    if (isModal(el) === modal) return;
    throw failed(modal ? 'The dialog is already open as a non-modal dialog, and therefore cannot be opened as a modal dialog.' : 'The dialog is already open as a modal dialog, and therefore cannot be opened as a non-modal dialog.');
  }
  if (modal && !el.isConnected) throw failed('The element is not in a Document.');
  if (!el._emit(event(el, 'beforetoggle', { cancelable: true, oldState: 'closed', newState: 'open' })) || hasAttr(el, 'open')) return;
  hidePopoversFor(el);
  toggled(el, 'closed', 'open');
  setAttr(el, 'open', '');
  const doc = el.ownerDocument;
  if (!doc) return;
  if (modal) modals.set(doc, [...(modals.get(doc) ?? []).filter(d => d !== el), el]);
  const active = focusedElement(doc);
  if (active) focusBefore.set(el, active);
  if (!el.isConnected) return;
  const inside = selectAll('*', el);
  focus.now(inside.find(e => hasAttr(e, 'autofocus') && focus.can(e)) ?? (hasAttr(el, 'autofocus') ? el : inside.find(focus.can) ?? el));
}

export function closeDialog(el: MemoraElement, result?: string): void {
  if (!hasAttr(el, 'open')) return;
  el._emit(event(el, 'beforetoggle', { oldState: 'open', newState: 'closed' }));
  if (!hasAttr(el, 'open')) return;
  toggled(el, 'open', 'closed');
  const doc = el.ownerDocument;
  const wasModal = isModal(el);
  removeAttr(el, 'open');
  if (doc && wasModal) modals.set(doc, modals.get(doc)!.filter(d => d !== el));
  if (result !== undefined) returnValues.set(el, String(result));
  const before = focusBefore.get(el);
  focusBefore.delete(el);
  const active = doc && focusedElement(doc);
  if (before?.isConnected && (wasModal || el.contains(active as any))) {
    if (focus.can(before)) focus.now(before); else (active as any)?.blur?.();
  }
  later(el, () => { el._emit(event(el, 'close')); });
}

// What Escape does; false when no popover and no modal dialog is open
export function cancelTopModal(doc: MemoraDocument): boolean {
  if (escapePopover(doc)) return true;
  const el = topModal(doc);
  if (!el) return false;
  if (closedBy(el) !== 'none') requestClose(el);
  return true;
}
function requestClose(el: MemoraElement, result?: string): void {
  if (hasAttr(el, 'open') && el._emit(event(el, 'cancel', { cancelable: true }))) closeDialog(el, result);
}

// A click on a button that names a popover or a dialog
export function runInvoker(el: MemoraElement): void {
  invoke(el, (to, what, value) => {
    const open = hasAttr(to, 'open');
    if (what === 'show-modal') { if (!open && !isPopoverOpen(to)) openDialog(to, true); } else if (open) (what === 'close' ? closeDialog : requestClose)(to, value);
  });
}

// Whether the user can close it: with Escape (closerequest), also with a click beside it (any), or not at all
function closedBy(el: MemoraElement): string {
  const own = getAttr(el, 'closedby')?.toLowerCase();
  return own === 'any' || own === 'closerequest' || own === 'none' ? own : isModal(el) ? 'closerequest' : 'none';
}

const dialog: Members = {
  closedBy: accessor(function () { return closedBy(this); }, function (v) { setAttr(this, 'closedby', String(v)); }),
  returnValue: accessor(function () { return returnValues.get(this) ?? ''; }, function (v) { returnValues.set(this, String(v)); }),
  ...methods({
    show() { openDialog(this, false); },
    showModal() { openDialog(this, true); },
    close(result?: string) { closeDialog(this, result); },
    requestClose(result?: string) { requestClose(this, result); },
  }),
};

// ---- <details>

export function toggleDetails(el: MemoraElement, open = !hasAttr(el, 'open')): void {
  if (open === hasAttr(el, 'open')) return;
  if (open) setAttr(el, 'open', ''); else removeAttr(el, 'open');
}

// Of those with the same name in a tree only one is open: opening one closes the others, and one that joins an open one closes
const group = (el: MemoraElement): MemoraElement[] => {
  const name = getAttr(el, 'name');
  if (!name) return [];
  let root: MemoraNode = el;
  while (root.parentNode) root = root.parentNode;
  return selectAll('details[name][open]', root as MemoraElement).filter(e => e !== el && getAttr(e, 'name') === name);
};
const joins = (el: MemoraElement): void => { if (hasAttr(el, 'open') && group(el).length) removeAttr(el, 'open'); };
const detailsHook: NonNullable<Parameters<typeof setDetailsHook>[0]> = {
  arrived: null,
  written(el, attr, was) {
    if (attr === 'name') {
      // Looked for in what is inserted once there is one
      detailsHook.arrived ??= node => {
        if (node.nodeType !== 1) return;
        if ((node as MemoraElement).localName === 'details') joins(node as MemoraElement);
        if (node._kids.length) for (const inner of selectAll('details[name][open]', node as MemoraElement)) joins(inner);
      };
      joins(el);
      return;
    }
    const open = hasAttr(el, 'open');
    if (open === (was !== null)) return;
    toggled(el, open ? 'closed' : 'open', open ? 'open' : 'closed');
    if (open && el.parentNode) for (const other of group(el)) removeAttr(other, 'open');
  },
};
// Called by the DOM layer once all modules are loaded: this file and node.ts import each other
export function installDetails(): void { setDetailsHook(detailsHook); }

// The one that opens and closes its <details>
export const isDetailsSummary = (el: MemoraElement): boolean => el.localName === 'summary' && el.parentNode?.localName === 'details' && el.parentNode.children.find((c: MemoraElement) => c.localName === 'summary') === el;

// A fragment of the address inside of a closed one opens it
export function revealTarget(el: MemoraElement): void {
  for (let p: MemoraNode | null = el.parentNode; p; p = p.parentNode) {
    const details = p as MemoraElement;
    if (details.localName === 'details' && !details._ns && !hasAttr(details, 'open')) setAttr(details, 'open', '');
  }
}

// ---- <audio> and <video>. Orbis plays nothing: a media element stays without data, and play() fails as in a browser
// that supports none of the formats

const media = new WeakMap<MemoraElement, { playing?: boolean; volume: number; muted?: boolean; rate: number; defaultRate: number; time: number; error: object | null }>();
const state = (el: MemoraElement) => {
  let s = media.get(el);
  if (!s) media.set(el, (s = { volume: 1, rate: 1, defaultRate: 1, time: 0, error: null }));
  return s;
};
const hasSource = (el: MemoraElement) => hasAttr(el, 'src') || el._kids.some(k => (k as MemoraElement).localName === 'source');
const adopt = (el: MemoraElement, value: any) => el[REALM]?.adopt(value) ?? value;
const noRanges = (el: MemoraElement) => adopt(el, {
  length: 0,
  start() { throw new DOMException("Failed to execute 'start' on 'TimeRanges': The index provided (0) is greater than or equal to the maximum bound (0).", 'IndexSizeError'); },
  end() { throw new DOMException("Failed to execute 'end' on 'TimeRanges': The index provided (0) is greater than or equal to the maximum bound (0).", 'IndexSizeError'); },
});
const finite = (name: string, v: any): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new TypeError(`Failed to set the '${name}' property on 'HTMLMediaElement': The provided double value is non-finite.`);
  return n;
};

// A <track default> is on from the start, the others are off until the page or a person turns them on
const trackMode = (el: MemoraElement): string => (hasAttr(el, 'default') ? 'showing' : 'disabled');
const trackElements = (media: MemoraElement) => (): [MemoraElement, string][] => media._kids.filter((k): k is MemoraElement => (k as MemoraElement).localName === 'track').map(k => [k, trackMode(k)]);
const webParts = (el: MemoraElement) => (el[REALM] as any)?.webParts;

// Nothing is drawn, so a canvas has no drawing context: null is what browsers answer when they cannot give one
const canvas: Members = methods({
  getContext(type: string) {
    if (!arguments.length) throw new TypeError("Failed to execute 'getContext' on 'HTMLCanvasElement': 1 argument required, but only 0 present.");
    String(type);
    return null;
  },
  toDataURL() { return 'data:,'; },
  toBlob(callback: (blob: null) => void) {
    if (typeof callback !== 'function') throw new TypeError("Failed to execute 'toBlob' on 'HTMLCanvasElement': parameter 1 is not of type 'Function'.");
    later(this, () => callback(null));
  },
});

export const MEDIA_CONSTANTS = { NETWORK_EMPTY: 0, NETWORK_IDLE: 1, NETWORK_LOADING: 2, NETWORK_NO_SOURCE: 3, HAVE_NOTHING: 0, HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: 4 };
const mediaMembers: Members = {
  ...Object.fromEntries(Object.entries(MEDIA_CONSTANTS).map(([name, value]) => [name, { value, enumerable: true }])),
  paused: accessor(function () { return !state(this).playing; }), ended: accessor(() => false), seeking: accessor(() => false), duration: accessor(() => NaN), readyState: accessor(() => 0),
  networkState: accessor(function () { return hasSource(this) ? 3 : 0; }),
  error: accessor(function () { return state(this).error; }),
  volume: accessor(function () { return state(this).volume; }, function (v) {
    const n = finite('volume', v);
    if (n < 0 || n > 1) throw new DOMException(`Failed to set the 'volume' property on 'HTMLMediaElement': The volume provided (${n}) is outside the range [0, 1].`, 'IndexSizeError');
    if (n === state(this).volume) return;
    state(this).volume = n;
    later(this, () => { this._emit(event(this, 'volumechange')); });
  }),
  muted: accessor(function () { return state(this).muted ?? hasAttr(this, 'muted'); }, function (v) {
    if (!!v === this.muted) return;
    state(this).muted = !!v;
    later(this, () => { this._emit(event(this, 'volumechange')); });
  }),
  playbackRate: accessor(function () { return state(this).rate; }, function (v) { state(this).rate = finite('playbackRate', v); }),
  defaultPlaybackRate: accessor(function () { return state(this).defaultRate; }, function (v) { state(this).defaultRate = finite('defaultPlaybackRate', v); }),
  currentTime: accessor(function () { return state(this).time; }, function (v) { state(this).time = finite('currentTime', v); }),
  buffered: accessor(function () { return noRanges(this); }), seekable: accessor(function () { return noRanges(this); }), played: accessor(function () { return noRanges(this); }),
  textTracks: accessor(function () { return webParts(this)?.textTracks(this, trackElements(this)); }),
  ...methods({
    addTextTrack(kind: string, label = '', language = '') { return webParts(this)?.addTextTrack(this, trackElements(this), String(kind), String(label), String(language)); },
    canPlayType() { return ''; },
    load() { Object.assign(state(this), { error: null, time: 0, playing: false }); },
    pause() {
      if (!state(this).playing) return;
      state(this).playing = false;
      later(this, () => { this._emit(event(this, 'pause')); });
    },
    play() {
      if (!state(this).playing) {
        state(this).playing = true;
        later(this, () => { this._emit(event(this, 'play')); });
      }
      // Without a source a browser waits for one
      if (!hasSource(this)) return adopt(this, new Promise(() => {}));
      const message = 'Failed to load because no supported source was found.';
      if (!state(this).error) later(this, () => { this._emit(event(this, 'error')); });
      state(this).error = adopt(this, { code: 4, message, MEDIA_ERR_ABORTED: 1, MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
      return adopt(this, Promise.reject(new DOMException(message, 'NotSupportedError')));
    },
  }),
};

const handlers = handlerMembers(GLOBAL_EVENTS);
const windowHandlers = handlerMembers(BODY_EVENTS);

export const CLASS_MEMBERS: Record<string, Members> = {
  ...POPOVER_MEMBERS,
  HTMLElement: { ...handlers, ...POPOVER_MEMBERS.HTMLElement, ...methods({ attachInternals() { return attachInternals(this); } }) }, SVGElement: handlers, HTMLBodyElement: windowHandlers, HTMLFrameSetElement: windowHandlers,
  HTMLSlotElement: methods({
    assignedNodes(options?: { flatten?: boolean }) { return plainList(this, options?.flatten ? flattenedNodes(this) : assignedNodes(this)); },
    assignedElements(options?: { flatten?: boolean }) { return plainList(this, (options?.flatten ? flattenedNodes(this) : assignedNodes(this)).filter(n => n.nodeType === 1)); },
    assign(...nodes: any[]) {
      for (const n of nodes) if (!MemoraNode.isNode(n ?? {}) || (n.nodeType !== 1 && n.nodeType !== 3)) throw new TypeError("Failed to execute 'assign' on 'HTMLSlotElement': Failed to convert value to '(Element or Text)'.");
      assignTo(this, nodes);
    },
  }),
  HTMLFormElement: methods({ reset() { resetForm(this); } }),
  HTMLDetailsElement: { open: accessor(function () { return hasAttr(this, 'open'); }, function (v) { toggleDetails(this, !!v); }) },
  HTMLDialogElement: dialog,
  HTMLMediaElement: mediaMembers,
  HTMLTrackElement: {
    ...Object.fromEntries(Object.entries({ NONE: 0, LOADING: 1, LOADED: 2, ERROR: 3 }).map(([name, value]) => [name, { value, enumerable: true }])),
    readyState: accessor(() => 0), track: accessor(function () { return webParts(this)?.trackOf(this, trackMode(this)); }),
  },
  HTMLCanvasElement: canvas,
  ...TABLE_MEMBERS,
};

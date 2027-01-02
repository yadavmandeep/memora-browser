import { MemoraNode, bumpDomVersion, focusedElement, getAttr, hasAttr, removeAttr, setAttr, setPopoverHook, type MemoraDocument, type MemoraElement } from './node.js';
import { flatParent, treeRoot } from './flat-tree.js';
import { isModal, topModal } from './modals.js';
import { selectAll } from './selector.js';

// The Popover API and the buttons that work popovers and dialogs (HTML Standard, "The popover attribute" and "command")

type Kind = 'auto' | 'manual' | 'hint';
interface Showing { kind: Kind; source: MemoraElement | null; before: MemoraElement | null }
// Only popovers that are open have an entry
const showing = new WeakMap<MemoraElement, Showing>();
// The open ones of a document that close each other, the topmost last
const stacks = new WeakMap<MemoraDocument, Record<'auto' | 'hint', MemoraElement[]>>();
const inShow = new WeakSet<MemoraElement>();
const inHide = new WeakSet<MemoraElement>();

interface Tools {
  toggled(el: MemoraElement, oldState: string, newState: string, source?: MemoraElement | null): void;
  emit(el: MemoraElement, type: string, init: object): boolean;
  canFocus(el: MemoraElement): boolean;
  focus(el: MemoraElement): void;
}
let tools: Tools;
export function setPopoverTools(t: Tools): void { tools = t; }

export const isPopoverOpen = (el: MemoraElement): boolean => showing.has(el);
export function popoverKind(el: MemoraElement): Kind | null {
  const own = getAttr(el, 'popover')?.toLowerCase();
  return own === undefined ? null : own === '' || own === 'auto' ? 'auto' : own === 'hint' ? 'hint' : 'manual';
}

const stackOf = (doc: MemoraDocument) => {
  let s = stacks.get(doc);
  if (!s) stacks.set(doc, (s = { auto: [], hint: [] }));
  return s;
};
const listOf = (el: MemoraElement): MemoraElement[] | undefined => {
  const s = el.ownerDocument && stacks.get(el.ownerDocument);
  return s ? (s.auto.includes(el) ? s.auto : s.hint.includes(el) ? s.hint : undefined) : undefined;
};

const failed = (method: string, why: string, name: string, late = false) =>
  new DOMException(`Failed to execute '${method}' on 'HTMLElement': ${why}${late ? ' This might have been the result of the "beforetoggle" event handler changing the state of this popover.' : ''}`, name);

// Whether it can go from one state to the other: false when it is there already
function ready(el: MemoraElement, open: boolean, method: string, late = false, doc?: MemoraDocument | null): boolean {
  if (!popoverKind(el)) throw failed(method, 'Not supported on elements that are not popovers.', 'NotSupportedError', late || method === 'hidePopover');
  if (showing.has(el) === open) return false;
  if (!open) return true;
  if (!el.isConnected || (doc !== undefined && doc !== el.ownerDocument)) throw failed(method, 'Invalid on disconnected popover elements.', 'InvalidStateError', late);
  if (el.localName === 'dialog' && isModal(el)) throw failed(method, 'The dialog is already open as modal, and therefore cannot be opened as a popover.', 'InvalidStateError', late);
  return true;
}

function nearestIn(list: MemoraElement[], from: MemoraNode | null | undefined): number {
  for (let n = from as MemoraElement | null | undefined; n && n.nodeType === 1; n = flatParent(n)) { const i = list.indexOf(n); if (i >= 0) return i; }
  return -1;
}
// The open popover a new one belongs to: it is inside, or was opened from there
function ancestorIn(list: MemoraElement[], el: MemoraElement, source: MemoraElement | null): MemoraElement | null {
  return list[Math.max(nearestIn(list, flatParent(el)), source ? nearestIn(list, source) : -1)] ?? null;
}

function hideStack(list: MemoraElement[], until: MemoraElement | null, refocus: boolean, events: boolean): void {
  for (let pass = 0; pass < 2; pass++) {
    for (let left = list.length; left > 0 && list.length; left--) {
      const last = list[list.length - 1];
      if (last === until || (until && !list.includes(until))) return;
      hide(last, { refocus, events: events && !pass });
    }
  }
}
// Closes what is above `until`; everything that closes by itself without it
function hideAbove(doc: MemoraDocument, until: MemoraElement | null, refocus: boolean, events: boolean): void {
  const s = stacks.get(doc);
  if (!s) return;
  const hints = s.hint.includes(until!);
  hideStack(s.hint, hints ? until : null, refocus, events);
  if (!hints) hideStack(s.auto, s.auto.includes(until!) ? until : null, refocus, events);
}
// A dialog that opens closes the popovers it is not part of
export function hidePopoversFor(dialog: MemoraElement): void {
  const doc = dialog.ownerDocument, s = doc && stacks.get(doc);
  if (!s || !(s.auto.length || s.hint.length)) return;
  hideAbove(doc!, ancestorIn(s.hint, dialog, null) ?? ancestorIn(s.auto, dialog, null), false, true);
}

export function show(el: MemoraElement, source: MemoraElement | null = null, method = 'showPopover'): void {
  if (!ready(el, true, method)) return;
  setPopoverHook(changed);
  const doc = el.ownerDocument!;
  const nested = inShow.has(el);
  inShow.add(el);
  try {
    if (!tools.emit(el, 'beforetoggle', { cancelable: true, oldState: 'closed', newState: 'open', source }) || !ready(el, true, method, true, doc)) return;
    const kind = popoverKind(el)!;
    const s = stackOf(doc);
    let list: MemoraElement[] | null = null;
    if (kind === 'auto') {
      hideStack(s.hint, null, false, !nested);
      hideAbove(doc, ancestorIn(s.auto, el, source), false, !nested);
      list = s.auto;
    } else if (kind === 'hint') {
      const above = ancestorIn(s.hint, el, source);
      hideStack(s.hint, above, false, !nested);
      const under = above ? null : ancestorIn(s.auto, el, source);
      if (under) hideAbove(doc, under, false, !nested);
      list = s.hint;
    }
    if (list && (popoverKind(el) !== kind || !ready(el, true, method, true, doc))) return;
    const first = !!list && !s.auto.length && !s.hint.length;
    const active = focusedElement(doc);
    const state: Showing = { kind, source, before: null };
    list?.push(el);
    showing.set(el, state);
    bumpDomVersion();
    focusInside(el);
    if (first && showing.get(el) === state) state.before = active;
    tools.toggled(el, 'closed', 'open', source);
  } finally { if (!nested) inShow.delete(el); }
}

function focusInside(el: MemoraElement): void {
  if (el.localName === 'dialog') { tools.focus(selectAll('*', el).find(tools.canFocus) ?? el); return; }
  const target = hasAttr(el, 'autofocus') ? el : selectAll('[autofocus]', el).find(tools.canFocus);
  if (target && (target !== el || tools.canFocus(el))) tools.focus(target);
}

export function hide(el: MemoraElement, o: { refocus?: boolean; events?: boolean; source?: MemoraElement | null; method?: string } = {}): void {
  const state = showing.get(el);
  if (!state) { if (o.method) ready(el, false, o.method); return; }
  const doc = el.ownerDocument!;
  const nested = inHide.has(el);
  const events = o.events !== false && !nested;
  const source = o.source ?? null;
  inHide.add(el);
  try {
    if (listOf(el)) hideAbove(doc, el, !!o.refocus, events);
    if (events && showing.get(el) === state) {
      tools.emit(el, 'beforetoggle', { oldState: 'open', newState: 'closed', source });
      if (showing.get(el) === state && listOf(el)?.at(-1) !== el && listOf(el)) hideAbove(doc, el, !!o.refocus, false);
    }
    if (showing.get(el) !== state) return;
    forget(el);
    if (events) tools.toggled(el, 'open', 'closed', source);
    const active = focusedElement(doc);
    if (o.refocus && state.before?.isConnected && active && inside(active, el)) tools.focus(state.before);
  } finally { if (!nested) inHide.delete(el); }
}
const inside = (n: MemoraElement, el: MemoraElement): boolean => { for (let up: MemoraElement | null | undefined = n; up; up = flatParent(up)) if (up === el) return true; return false; };

function forget(el: MemoraElement): void {
  showing.delete(el);
  const list = listOf(el);
  list?.splice(list.indexOf(el), 1);
  bumpDomVersion();
}

// The attribute was written, or the element leaves its document
function changed(node: MemoraNode, gone: boolean): void {
  if (!gone) {
    const state = showing.get(node as MemoraElement);
    if (state && popoverKind(node as MemoraElement) !== state.kind) hide(node as MemoraElement, { refocus: true });
    return;
  }
  const doc = node.ownerDocument;
  if (!doc) return;
  const s = stacks.get(doc);
  if (s) for (const el of [...s.auto, ...s.hint]) if (node === el || node.contains(el)) forget(el);
  if (node.nodeType !== 1) return;
  if (showing.has(node as MemoraElement)) forget(node as MemoraElement);
  else if (node._kids.length) for (const el of selectAll('[popover]', node as MemoraElement)) if (showing.has(el)) forget(el);
}

// ---- What the user does

// Escape closes the topmost one, unless a dialog was opened from inside it
export function escapePopover(doc: MemoraDocument): boolean {
  const s = stacks.get(doc);
  const el = s && (s.hint.at(-1) ?? s.auto.at(-1));
  if (!el) return false;
  const modal = topModal(doc);
  if (modal && inside(modal, el)) return false;
  hide(el, { refocus: true });
  return true;
}

const pressedOn = new WeakMap<MemoraDocument, MemoraElement | null>();
// A press beside the open popovers closes them; one inside, or on the button of one, keeps it and those below
export function lightDismiss(doc: MemoraDocument, target: MemoraElement, released: boolean): void {
  const s = stacks.get(doc);
  if (!s || !(s.auto.length || s.hint.length)) { pressedOn.delete(doc); return; }
  const all = [...s.auto, ...s.hint];
  let at = nearestIn(all, target);
  for (let n: MemoraElement | null | undefined = target; n && n.nodeType === 1; n = flatParent(n)) {
    const i = isInvoker(n) ? all.indexOf((commandTarget(n) ?? invokerTarget(n))!) : -1;
    if (i >= 0) { at = Math.max(at, i); break; }
  }
  const clicked = all[at] ?? null;
  if (!released) { pressedOn.set(doc, clicked); return; }
  const same = pressedOn.has(doc) && pressedOn.get(doc) === clicked;
  pressedOn.delete(doc);
  if (same) hideAbove(doc, clicked, false, true);
}

// ---- Buttons

const isInvoker = (el: MemoraElement): boolean => el.localName === 'button' || (el.localName === 'input' && /^(button|submit|reset|image)$/i.test(getAttr(el, 'type') ?? ''));
// Targets given as elements, valid while the attribute is the empty one they left
const given = new WeakMap<MemoraElement, Map<string, MemoraElement>>();
function targetOf(el: MemoraElement, attr: string): MemoraElement | null {
  const id = getAttr(el, attr);
  if (id === null) return null;
  const own = given.get(el)?.get(attr);
  if (id === '') return own && treeRoot(own) === treeRoot(el) ? own : null;
  return selectAll('[id]', treeRoot(el) as any).find(e => getAttr(e, 'id') === id) ?? null;
}
const invokerTarget = (el: MemoraElement) => { const t = targetOf(el, 'popovertarget'); return t && popoverKind(t) ? t : null; };
const commandTarget = (el: MemoraElement) => (el.localName === 'button' ? targetOf(el, 'commandfor') : null);

const isElement = (v: any): v is MemoraElement => typeof v === 'object' && v !== null && MemoraNode.isNode(v) && v.nodeType === 1;
const target = (name: string, attr: string): PropertyDescriptor => ({
  get(this: MemoraElement) { return targetOf(this, attr); },
  set(this: MemoraElement, v: any) {
    if (v == null) { given.get(this)?.delete(attr); removeAttr(this, attr); return; }
    if (!isElement(v)) throw new TypeError(`Failed to set the '${name}' property on '${this.localName === 'button' ? 'HTMLButtonElement' : 'HTMLInputElement'}': Failed to convert value to 'Element'.`);
    setAttr(this, attr, '');
    let own = given.get(this);
    if (!own) given.set(this, (own = new Map()));
    own.set(attr, v);
  },
  configurable: true, enumerable: true,
});
const ACTIONS = /^(show|hide)$/;
const actionOf = (el: MemoraElement): string => { const v = getAttr(el, 'popovertargetaction')?.toLowerCase() ?? ''; return ACTIONS.test(v) ? v : 'toggle'; };
const COMMANDS = /^(?:(?:toggle|show|hide)-popover|show-modal|close|request-close)$/;
const commandOf = (el: MemoraElement): string => { const v = getAttr(el, 'command') ?? ''; return v.startsWith('--') ? v : COMMANDS.test(v.toLowerCase()) ? v.toLowerCase() : ''; };

// What a click on a button does to the popover or dialog it names. `dialogs`: how to work a dialog
export function invoke(el: MemoraElement, dialogs: (el: MemoraElement, what: string, value?: string) => void): void {
  if (!isInvoker(el)) return;
  const to = commandTarget(el);
  if (to) {
    const command = commandOf(el);
    const dialog = to.localName === 'dialog';
    if (!command || !(command.startsWith('--') || (command.endsWith('-popover') ? popoverKind(to) : dialog))) return;
    if (!tools.emit(to, 'command', { cancelable: true, command, source: el }) || !to.isConnected) return;
    if (command.startsWith('--')) return;
    if (!command.endsWith('-popover')) dialogs(to, command, getAttr(el, 'value') ?? undefined);
    else if (popoverKind(to)) work(to, command.slice(0, command.indexOf('-')), el);
    return;
  }
  const popover = invokerTarget(el);
  if (popover) work(popover, actionOf(el), el);
}
function work(popover: MemoraElement, action: string, source: MemoraElement): void {
  if (showing.has(popover)) { if (action !== 'show') hide(popover, { refocus: true, source }); }
  else if (action !== 'hide' && popover.isConnected && !(popover.localName === 'dialog' && hasAttr(popover, 'open'))) show(popover, source);
}

const method = (value: (this: any, ...args: any[]) => any): PropertyDescriptor => ({ value, writable: true, configurable: true, enumerable: true });
const INVOKER = {
  popoverTargetElement: target('popoverTargetElement', 'popovertarget'),
  popoverTargetAction: {
    get(this: MemoraElement) { return actionOf(this); }, set(this: MemoraElement, v: any) { setAttr(this, 'popovertargetaction', String(v)); },
    configurable: true, enumerable: true,
  },
};
const sourceOf = (o: any): MemoraElement | null => (isElement(o?.source) ? o.source : null);
export const POPOVER_MEMBERS: Record<string, Record<string, PropertyDescriptor>> = {
  HTMLElement: {
    popover: {
      get(this: MemoraElement) { return popoverKind(this); },
      set(this: MemoraElement, v: any) { if (v == null) removeAttr(this, 'popover'); else setAttr(this, 'popover', String(v)); },
      configurable: true, enumerable: true,
    },
    showPopover: method(function (o?: any) { show(this, sourceOf(o)); }),
    hidePopover: method(function () { hide(this, { refocus: true, method: 'hidePopover' }); }),
    togglePopover: method(function (o?: any) {
      const force = typeof o === 'object' && o ? o.force : o;
      if (showing.has(this) && !force) hide(this, { refocus: true, method: 'togglePopover' });
      else if (!showing.has(this) && (force === undefined || force)) show(this, sourceOf(o), 'togglePopover');
      else ready(this, false, 'togglePopover');
      return showing.has(this);
    }),
  },
  HTMLButtonElement: {
    ...INVOKER,
    commandForElement: target('commandForElement', 'commandfor'),
    command: { get(this: MemoraElement) { return commandOf(this); }, set(this: MemoraElement, v: any) { setAttr(this, 'command', String(v)); }, configurable: true, enumerable: true },
  },
  HTMLInputElement: INVOKER,
};

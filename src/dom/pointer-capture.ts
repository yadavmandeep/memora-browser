import type { MemoraDocument, MemoraElement } from './node.js';

// Pointer capture (Pointer Events, "Pointer capture"): while a button is down an element can take all events of the
// mouse, wherever it is. The engine's mouse is pointer 1

const MOUSE = 1;
interface Capture { pending: MemoraElement | null; now: MemoraElement | null }
// Only while a button is down
const pressed = new WeakMap<MemoraDocument, Capture>();

type Tell = (el: MemoraElement, type: 'gotpointercapture' | 'lostpointercapture') => void;

export function pointerDown(doc: MemoraDocument): void { if (!pressed.has(doc)) pressed.set(doc, { pending: null, now: null }); }
export function pointerUp(doc: MemoraDocument, tell: Tell): void {
  const c = pressed.get(doc);
  if (!c) return;
  pressed.delete(doc);
  if (c.now) tell(c.now.isConnected ? c.now : doc as any, 'lostpointercapture');
}
// Who gets the next event of the mouse at `el`
export function captured(doc: MemoraDocument, el: MemoraElement, tell: Tell): MemoraElement {
  const c = pressed.get(doc);
  if (!c) return el;
  if (c.pending && !c.pending.isConnected) c.pending = null;
  if (c.pending !== c.now) {
    const was = c.now;
    c.now = c.pending;
    if (was) tell(was.isConnected ? was : doc as any, 'lostpointercapture');
    if (c.now) tell(c.now, 'gotpointercapture');
  }
  return c.now ?? el;
}

function check(method: string, args: IArguments): number {
  if (!args.length) throw new TypeError(`Failed to execute '${method}' on 'Element': 1 argument required, but only 0 present.`);
  const id = Number(args[0]) | 0;
  if (id !== MOUSE && method !== 'hasPointerCapture') throw new DOMException(`Failed to execute '${method}' on 'Element': No active pointer with the given id is found.`, 'NotFoundError');
  return id;
}
export const CAPTURE = {
  setPointerCapture(this: MemoraElement, _id: number): void {
    check('setPointerCapture', arguments);
    if (!this.isConnected) throw new DOMException("Failed to execute 'setPointerCapture' on 'Element': InvalidStateError", 'InvalidStateError');
    const c = pressed.get(this.ownerDocument!);
    if (c) c.pending = this;
  },
  releasePointerCapture(this: MemoraElement, _id: number): void {
    check('releasePointerCapture', arguments);
    const c = this.ownerDocument && pressed.get(this.ownerDocument);
    if (c && c.pending === this) c.pending = null;
  },
  hasPointerCapture(this: MemoraElement, _id: number): boolean {
    return check('hasPointerCapture', arguments) === MOUSE && !!this.ownerDocument && pressed.get(this.ownerDocument)?.pending === this;
  },
};

import { MemoraDocument, MemoraElement, MemoraNode, MemoraTextNode, focusedElement, getAttr, insertNode, make, removeNode } from './node.js';
import { MemoraRange, selectionOf } from './range.js';

// document.execCommand(): the commands that change the text of the focused field or the selection in contenteditable.
// Formatting (bold, createLink...), undo and the clipboard are not there: those commands are not supported and return false

export interface FieldTools {
  text(el: MemoraElement): string;
  write(el: MemoraElement, value: string): void;
}
let field: FieldTools;

const NOT_TEXT = /^(checkbox|radio|button|submit|reset|image|file|hidden|range|color|date|time|month|week|datetime-local)$/i;
const isField = (el: MemoraElement | null): el is MemoraElement => !!el && (el.localName === 'textarea' || (el.localName === 'input' && !NOT_TEXT.test(getAttr(el, 'type') ?? '')))
  && getAttr(el, 'readonly') === null && getAttr(el, 'disabled') === null;

// The element around a node whose content the user can edit
function hostOf(n: MemoraNode | null): MemoraElement | null {
  const el = n && (n.nodeType === 1 ? n : n.parentNode) as MemoraElement | null;
  if (!el || el.nodeType !== 1 || !(el as any).isContentEditable) return null;
  let top = el;
  while (top.parentNode?.nodeType === 1 && (top.parentNode as any).isContentEditable) top = top.parentNode;
  return top;
}

const told = (el: MemoraElement, inputType: string, data: string | null) => el._emit({ type: 'input', target: el, bubbles: true, composed: true, cancelable: false, data, inputType });

// ---- <input> and <textarea>
type Command = (doc: MemoraDocument, value: string) => boolean;
function editField(el: MemoraElement, name: string, value: string): boolean {
  const own = el as any;
  const before = field.text(el);
  let start = Math.min(own.__selStart ?? before.length, before.length);
  let end = Math.max(start, Math.min(own.__selEnd ?? before.length, before.length));
  let text = '';
  if (name === 'delete' || name === 'forwarddelete') {
    if (start === end) { if (name === 'delete') start = Math.max(0, start - stepBack(before, start)); else end = Math.min(before.length, end + stepOn(before, end)); }
    if (start === end) return true;
  } else if (name === 'inserthtml') { const box = make(el, MemoraElement, 'div'); box.innerHTML = value; text = box.textContent; }
  else text = name === 'inserttext' ? value : '\n';
  if (el.localName === 'input') text = text.replace(/[\r\n]+/g, ' ');
  field.write(el, before.slice(0, start) + text + before.slice(end));
  own.__selStart = own.__selEnd = start + text.length;
  told(el, INPUT_TYPES[name === 'inserthtml' ? 'inserttext' : name], text || null);
  return true;
}
const INPUT_TYPES: Record<string, string> = {
  inserttext: 'insertText', inserthtml: '', delete: 'deleteContentBackward', forwarddelete: 'deleteContentForward', insertlinebreak: 'insertLineBreak', insertparagraph: 'insertParagraph',
};
// Characters outside the basic plane are two units
const stepBack = (text: string, at: number) => (/[\uDC00-\uDFFF]/.test(text[at - 1] ?? '') && at > 1 ? 2 : 1);
const stepOn = (text: string, at: number) => (/[\uD800-\uDBFF]/.test(text[at] ?? '') && at + 1 < text.length ? 2 : 1);

// ---- contenteditable
const BLOCK = /^(p|div|li|h[1-6]|blockquote|pre|td|th|ul|ol|table|tr|section|article)$/;
const isEmptyText = (n: MemoraNode) => n.nodeType === 3 && !(n as MemoraTextNode).data;
const isBreak = (n: MemoraNode | null) => !!n && (n as MemoraElement).localName === 'br';

function blockOf(n: MemoraNode, host: MemoraElement): MemoraElement {
  for (let up: MemoraNode | null = n; up && up !== host; up = up.parentNode) if (up.nodeType === 1 && BLOCK.test((up as MemoraElement).localName)) return up as MemoraElement;
  return host;
}
// The text or element beside the caret, within its block
function beside(range: MemoraRange, host: MemoraElement, back: boolean): MemoraNode | null {
  const block = blockOf(range.startContainer, host);
  let n: MemoraNode | null = range.startContainer;
  const kid = n._kids[back ? range.startOffset - 1 : range.startOffset];
  if (kid) { n = deepest(kid, back); if (!isEmptyText(n)) return n; }
  while (n && n !== block) {
    const next: MemoraNode | null = back ? n.previousSibling : n.nextSibling;
    n = next ? deepest(next, back) : n.parentNode;
    if (next && !isEmptyText(n!)) return n;
  }
  return null;
}
function deepest(n: MemoraNode, last: boolean): MemoraNode { while (n._kids.length) n = last ? n._kids[n._kids.length - 1] : n._kids[0]; return n; }

function editRich(doc: MemoraDocument, host: MemoraElement, name: string, value: string): boolean {
  const selection = selectionOf(doc);
  const range = selection.getRangeAt(0);
  const caret = (n: MemoraNode, at: number) => selection.collapse(n, at);
  // The <br> that keeps an empty block open
  const dropFiller = () => { const block = blockOf(selection.getRangeAt(0).startContainer, host); if (block._kids.length === 1 && isBreak(block._kids[0])) { removeNode(block, block._kids[0]); caret(block, 0); } };
  const insert = (node: MemoraNode) => { const last = node.nodeType === 11 ? node._kids[node._kids.length - 1] : node; selection.getRangeAt(0).insertNode(node); if (last?.parentNode) caret(last.parentNode, last.parentNode._kids.indexOf(last) + 1); };
  const insertText = (text: string) => {
    const at = selection.getRangeAt(0);
    const n = at.startContainer;
    if (n.nodeType === 3) { const offset = at.startOffset; (n as MemoraTextNode).insertData(offset, text); caret(n, offset + text.length); return; }
    const node = doc.createTextNode(text);
    at.insertNode(node);
    caret(node, text.length);
  };
  const newParagraph = () => {
    const at = selection.getRangeAt(0);
    const block = blockOf(at.startContainer, host);
    const rest = make(doc, MemoraRange, doc);
    rest.setStart(at.startContainer, at.startOffset);
    rest.setEnd(block, block._kids.length);
    const content = rest.extractContents();
    const next = block === host ? doc.createElement('div') : (block as any).cloneNode(false) as MemoraElement;
    insertNode(next, content);
    for (const b of [block, next]) if (!b.textContent && !b.querySelector('br, img')) { b.innerHTML = ''; insertNode(b, doc.createElement('br')); }
    if (block === host) insertNode(host, next); else insertNode(block.parentNode!, next, block.nextSibling);
    caret(deepest(next, false).nodeType === 3 ? deepest(next, false) : next, 0);
  };
  switch (name) {
    case 'inserttext': {
      if (!value) return true;
      range.deleteContents();
      dropFiller();
      value.split(/\r\n|\r|\n/).forEach((line, i) => { if (i) newParagraph(); if (line) { dropFiller(); insertText(line); } });
      break;
    }
    case 'inserthtml': {
      range.deleteContents();
      dropFiller();
      const content = (selection.getRangeAt(0) as any).createContextualFragment(value);
      if (content._kids.length) insert(content);
      break;
    }
    case 'insertlinebreak': {
      range.deleteContents();
      insert(doc.createElement('br'));
      // At the end of a block a line only shows with a second one
      const at = selection.getRangeAt(0);
      if (!beside(at, host, false)) at.insertNode(doc.createElement('br'));
      break;
    }
    case 'insertparagraph': range.deleteContents(); newParagraph(); break;
    default: {
      const back = name === 'delete';
      if (!range.collapsed) range.deleteContents();
      else {
        const n = range.startContainer;
        const offset = range.startOffset;
        const text = n.nodeType === 3 ? (n as MemoraTextNode).data : '';
        if (n.nodeType === 3 && (back ? offset > 0 : offset < text.length)) {
          const size = back ? stepBack(text, offset) : stepOn(text, offset);
          (n as MemoraTextNode).deleteData(back ? offset - size : offset, size);
        } else {
          const next = beside(range, host, back);
          // Joining two blocks is not done
          if (!next) return true;
          if (next.nodeType === 3) {
            const other = (next as MemoraTextNode).data;
            const size = back ? stepBack(other, other.length) : stepOn(other, 0);
            (next as MemoraTextNode).deleteData(back ? other.length - size : 0, size);
          } else removeNode(next.parentNode, next);
        }
      }
      const block = blockOf(selection.getRangeAt(0).startContainer, host);
      if (!block.textContent && !block.querySelector('br, img, input, video')) { block.innerHTML = '<br>'; caret(block, 0); }
    }
  }
  const data = name === 'inserttext' ? value : null;
  told(host, INPUT_TYPES[name], data);
  return true;
}

// The place a command would change
function target(doc: MemoraDocument): { field: MemoraElement } | { host: MemoraElement } | null {
  const active = focusedElement(doc);
  if (isField(active)) return { field: active };
  const selection = selectionOf(doc);
  const host = hostOf(selection.anchorNode);
  if (host && hostOf(selection.focusNode) === host) return { host };
  // Focused without a caret: it is at the start
  const own = hostOf(active);
  if (!own) return null;
  selection.collapse(own, 0);
  return { host: own };
}

const edit = (name: string): Command => (doc, value) => {
  const at = target(doc);
  if (!at) return false;
  return 'field' in at ? editField(at.field, name, value) : editRich(doc, at.host, name, value);
};
const COMMANDS: Record<string, Command> = {
  ...Object.fromEntries(Object.keys(INPUT_TYPES).map(name => [name, edit(name)])),
  selectall(doc) {
    const at = target(doc);
    if (at && 'field' in at) { (at.field as any).__selStart = 0; (at.field as any).__selEnd = field.text(at.field).length; } else {
      const root = at ? at.host : doc.body;
      if (root) selectionOf(doc).selectAllChildren(root);
    }
    return true;
  },
  unselect(doc) { selectionOf(doc).removeAllRanges(); return true; },
};
const known = (name: unknown): string | null => { const key = String(name).toLowerCase(); return Object.hasOwn(COMMANDS, key) ? key : null; };

// ---- document.designMode
const designed = new WeakSet<MemoraDocument>();
export const inDesignMode = (doc: MemoraDocument | null): boolean => !!doc && designed.has(doc);

export function installEditing(define: (proto: any, name: string, desc: PropertyDescriptor) => void, tools: FieldTools): void {
  field = tools;
  const proto = MemoraDocument.prototype;
  const command = (name: string, run: (this: MemoraDocument, command: string | null, value: string) => any) => define(proto, name, {
    value(this: MemoraDocument, id?: string, _ui?: boolean, value?: string) {
      if (!arguments.length) throw new TypeError(`Failed to execute '${name}' on 'Document': 1 argument required, but only 0 present.`);
      return run.call(this, known(id), value === undefined || value === null ? '' : String(value));
    },
  });
  const enabled = (doc: MemoraDocument, name: string | null) => {
    if (!name) return false;
    if (name === 'selectall') return true;
    return name === 'unselect' ? !selectionOf(doc).isCollapsed : !!target(doc);
  };
  command('execCommand', function (name, value) { return !!name && enabled(this, name) && COMMANDS[name](this, value); });
  command('queryCommandSupported', name => !!name);
  command('queryCommandEnabled', function (name) { return enabled(this, name); });
  // About formatting, which Orbis does not do
  command('queryCommandState', () => false);
  command('queryCommandIndeterm', () => false);
  command('queryCommandValue', () => '');
  define(proto, 'designMode', {
    get(this: MemoraDocument) { return designed.has(this) ? 'on' : 'off'; },
    set(this: MemoraDocument, v: any) { const mode = String(v).toLowerCase(); if (mode === 'on') designed.add(this); else if (mode === 'off') designed.delete(this); },
  });
}

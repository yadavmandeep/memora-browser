import { MemoraElement, REALM, insertNode, isForeign, makeElement, removeNode } from './node.js';

// Rows and cells of a table as an API (HTML Standard, "Tabular data")

type Members = Record<string, PropertyDescriptor>;
const getter = (get: (this: any) => any, set?: (this: any, v: any) => void): PropertyDescriptor => ({ get, set, configurable: true, enumerable: true });
const method = (value: (this: any, ...args: any[]) => any): PropertyDescriptor => ({ value, writable: true, configurable: true, enumerable: true });

const isA = (node: any, ...names: string[]): node is MemoraElement => !!node && node.nodeType === 1 && !isForeign(node) && names.includes(node.localName);
const kids = (el: MemoraElement, ...names: string[]): MemoraElement[] => el._kids.filter((n): n is MemoraElement => isA(n, ...names));
const create = (el: MemoraElement, name: string): MemoraElement => { const made = makeElement(el, el.namespaceURI, name, null); made._creatorDocument = el.ownerDocument ?? undefined; return made; };
const live = (key: string, compute: (el: MemoraElement) => MemoraElement[]) => getter(function (this: MemoraElement) { return (this[REALM] as any)?.live(this, key, () => compute(this), true) ?? compute(this); });

const rowsOf = (table: MemoraElement): MemoraElement[] => {
  const of = (...names: string[]) => kids(table, ...names).flatMap(s => (s.localName === 'tr' ? [s] : kids(s, 'tr')));
  return [...of('thead'), ...of('tr', 'tbody'), ...of('tfoot')];
};
const outside = (method: string, cls: string, at: number, low: number, high: number) =>
  new DOMException(`Failed to execute '${method}' on '${cls}': The index provided (${at}) is ${at < low ? `less than the minimum bound (${low})` : `greater than the number of ${method.endsWith('Row') ? 'rows' : 'cells'} (${high})`}.`, 'IndexSizeError');

// insertRow() and insertCell(); -1: at the end
function insertAt(owner: MemoraElement, name: string, items: MemoraElement[], at: number, refuse: () => DOMException): MemoraElement {
  if (at < -1 || at > items.length) throw refuse();
  const made = create(owner, name);
  insertNode(owner, made, at === -1 ? null : items[at] ?? null);
  return made;
}
function deleteAt(items: MemoraElement[], at: number, refuse: () => DOMException): void {
  if (at < -1 || at >= items.length) throw refuse();
  const el = items[at === -1 ? items.length - 1 : at];
  if (el) removeNode(el.parentNode, el);
}

// <caption>, <thead> and <tfoot>: at most one is used, each has its place
function part(name: string, place: (table: MemoraElement) => any) {
  const own = (table: MemoraElement) => kids(table, name)[0] ?? null;
  const put = (table: MemoraElement, el: MemoraElement) => { insertNode(table, el, place(table)); return el; };
  return {
    prop: (key: string, cls: string) => getter(function () { return own(this); }, function (v) {
      if (v !== null && v !== undefined && !(typeof v === 'object' && isA(v, ...(name === 'caption' ? ['caption'] : ['thead', 'tfoot', 'tbody'])))) throw new TypeError(`Failed to set the '${key}' property on 'HTMLTableElement': Failed to convert value to '${cls}'.`);
      if (v && v.localName !== name) throw new DOMException(`Failed to set the '${key}' property on 'HTMLTableElement': Not a ${name} element.`, 'HierarchyRequestError');
      const old = own(this);
      if (old) removeNode(this, old);
      if (v) put(this, v);
    }),
    create: method(function () { return own(this) ?? put(this, create(this, name)); }),
    remove: method(function () { const el = own(this); if (el) removeNode(this, el); }),
  };
}
const first = (table: MemoraElement) => table._kids[0] ?? null;
const caption = part('caption', first);
const head = part('thead', table => table._kids.find(n => n.nodeType === 1 && !isA(n, 'caption', 'colgroup')) ?? null);
const foot = part('tfoot', () => null);

export const TABLE_MEMBERS: Record<string, Members> = {
  HTMLTableElement: {
    caption: caption.prop('caption', 'HTMLTableCaptionElement'), createCaption: caption.create, deleteCaption: caption.remove,
    tHead: head.prop('tHead', 'HTMLTableSectionElement'), createTHead: head.create, deleteTHead: head.remove,
    tFoot: foot.prop('tFoot', 'HTMLTableSectionElement'), createTFoot: foot.create, deleteTFoot: foot.remove,
    tBodies: live('tBodies', table => kids(table, 'tbody')),
    rows: live('rows', rowsOf),
    createTBody: method(function () { const made = create(this, 'tbody'); const last = kids(this, 'tbody').at(-1); insertNode(this, made, last ? last.nextSibling : null); return made; }),
    insertRow: method(function (index: any = -1) {
      const at = index | 0;
      const rows = rowsOf(this);
      if (at < -1 || at > rows.length) throw outside('insertRow', 'HTMLTableElement', at, -1, rows.length);
      if (at !== -1 && at < rows.length) { const made = create(this, 'tr'); insertNode(rows[at].parentNode!, made, rows[at]); return made; }
      const made = create(this, 'tr');
      const parent = rows.at(-1)?.parentNode ?? kids(this, 'tbody').at(-1) ?? insertNode(this, create(this, 'tbody'), null);
      insertNode(parent as MemoraElement, made, null);
      return made;
    }),
    deleteRow: method(function (index: any) { const at = index | 0; const rows = rowsOf(this); deleteAt(rows, at, () => outside('deleteRow', 'HTMLTableElement', at, -1, rows.length)); }),
  },
  HTMLTableSectionElement: {
    rows: live('rows', section => kids(section, 'tr')),
    insertRow: method(function (index: any = -1) { const at = index | 0; const rows = kids(this, 'tr'); return insertAt(this, 'tr', rows, at, () => outside('insertRow', 'HTMLTableSectionElement', at, -1, rows.length)); }),
    deleteRow: method(function (index: any) { const at = index | 0; const rows = kids(this, 'tr'); deleteAt(rows, at, () => outside('deleteRow', 'HTMLTableSectionElement', at, -1, rows.length)); }),
  },
  HTMLTableRowElement: {
    rowIndex: getter(function () { const up = this.parentNode; const table = isA(up, 'table') ? up : isA(up, 'thead', 'tbody', 'tfoot') && isA(up.parentNode, 'table') ? up.parentNode : null; return table ? rowsOf(table).indexOf(this) : -1; }),
    sectionRowIndex: getter(function () { const up = this.parentNode; return isA(up, 'thead', 'tbody', 'tfoot') ? kids(up, 'tr').indexOf(this) : isA(up, 'table') ? rowsOf(up).indexOf(this) : -1; }),
    cells: live('cells', row => kids(row, 'td', 'th')),
    insertCell: method(function (index: any = -1) { const at = index | 0; const cells = kids(this, 'td', 'th'); return insertAt(this, 'td', cells, at, () => outside('insertCell', 'HTMLTableRowElement', at, -1, cells.length)); }),
    deleteCell: method(function (index: any) { const at = index | 0; const cells = kids(this, 'td', 'th'); deleteAt(cells, at, () => outside('deleteCell', 'HTMLTableRowElement', at, -1, cells.length)); }),
  },
  HTMLTableCellElement: { cellIndex: getter(function () { return isA(this.parentNode, 'tr') ? kids(this.parentNode, 'td', 'th').indexOf(this) : -1; }) },
};

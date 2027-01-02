import { MemoraElement, MemoraNode, REALM, getAttr, hasAttr, removeAttr, setAttr } from './node.js';
import { isVisibleFrom } from './event-path.js';

// ARIA as properties (WAI-ARIA, "ARIAMixin"): of elements they stand for attributes, of ElementInternals they are
// defaults the component gives itself

type Define = (proto: any, name: string, desc: PropertyDescriptor) => void;

const TEXTS = ('Atomic AutoComplete BrailleLabel BrailleRoleDescription Busy Checked ColCount ColIndex ColIndexText ColSpan Current Description Disabled Expanded HasPopup Hidden Invalid '
  + 'KeyShortcuts Label Level Live Modal MultiLine MultiSelectable Orientation Placeholder PosInSet Pressed ReadOnly Relevant Required RoleDescription RowCount RowIndex RowIndexText RowSpan '
  + 'Selected SetSize Sort ValueMax ValueMin ValueNow ValueText').split(' ');
const LISTS = 'Controls DescribedBy Details ErrorMessage FlowTo LabelledBy Owns'.split(' ');
const attrOf = (name: string) => `aria-${name.toLowerCase()}`;

const refs = new WeakMap<object, Map<string, { nodes: Array<WeakRef<MemoraElement>>; shown?: MemoraElement[] }>>();
const refsOf = (owner: object) => { let own = refs.get(owner); if (!own) refs.set(owner, (own = new Map())); return own; };
const checked = (value: any, property: string): MemoraElement => {
  if (!MemoraNode.isNode(value ?? {}) || value.nodeType !== 1) throw new TypeError(`Failed to set the '${property}' property on 'Element': Failed to convert value to 'Element'.`);
  return value;
};
const shownOf = (nodes: Array<WeakRef<MemoraElement>>, from: MemoraElement) => nodes.map(r => r.deref()).filter((e): e is MemoraElement => !!e && isVisibleFrom(e, from));
const byId = (el: MemoraElement, id: string): MemoraElement | null => (id ? (el.getRootNode() as any).getElementById?.(id) ?? null : null);

// `target`: the element the properties are about. `attributes`: they stand for attributes
function references(define: Define, proto: any, target: (self: any) => MemoraElement, attributes: boolean): void {
  // What was set as an object counts until the attribute is written as text
  const explicit = (self: any, attr: string) => (attributes && getAttr(self, attr) !== '' ? undefined : refs.get(self)?.get(attr));
  const write = (self: any, attr: string, nodes: MemoraElement[] | null) => {
    if (nodes === null) { refs.get(self)?.delete(attr); if (attributes) removeAttr(self, attr); return; }
    if (attributes) setAttr(self, attr, '');
    refsOf(self).set(attr, { nodes: nodes.map(n => new WeakRef(n)) });
  };
  define(proto, 'ariaActiveDescendantElement', {
    get(this: any) {
      const set = explicit(this, 'aria-activedescendant');
      if (set) return shownOf(set.nodes, target(this))[0] ?? null;
      return attributes ? byId(this, getAttr(this, 'aria-activedescendant') ?? '') : null;
    },
    set(this: any, v: any) { write(this, 'aria-activedescendant', v === null || v === undefined ? null : [checked(v, 'ariaActiveDescendantElement')]); },
  });
  for (const name of LISTS) {
    const attr = attrOf(name);
    const property = `aria${name}Elements`;
    define(proto, property, {
      get(this: any) {
        const el = target(this);
        const set = explicit(this, attr);
        if (!set && (!attributes || !hasAttr(this, attr))) return null;
        const now = set ? shownOf(set.nodes, el) : [...new Set(getAttr(this, attr)!.split(/[ \t\n\f\r]+/).map(id => byId(el, id)).filter((e): e is MemoraElement => !!e))];
        // The same list as long as it holds the same
        const key = set ? attr : `${attr} ids`;
        let entry = refsOf(this).get(key);
        if (!entry) refsOf(this).set(key, (entry = { nodes: [] }));
        if (!entry.shown || entry.shown.length !== now.length || now.some((n, i) => n !== entry!.shown![i])) entry.shown = Object.freeze((el[REALM] as any)?.array?.(now) ?? now) as MemoraElement[];
        return entry.shown;
      },
      set(this: any, v: any) {
        if (v === null || v === undefined) { write(this, attr, null); return; }
        if (typeof v !== 'object' || typeof v[Symbol.iterator] !== 'function') throw new TypeError(`Failed to set the '${property}' property on 'Element': The provided value cannot be converted to a sequence.`);
        write(this, attr, [...v].map(e => checked(e, property)));
      },
    });
  }
}

export function installAria(define: Define): void {
  const el = MemoraElement.prototype;
  for (const [name, attr] of [['role', 'role'], ...TEXTS.map(n => [`aria${n}`, attrOf(n)])]) {
    define(el, name, {
      get(this: MemoraElement) { return getAttr(this, attr); },
      set(this: MemoraElement, v: any) { if (v === null || v === undefined) removeAttr(this, attr); else setAttr(this, attr, String(v)); },
    });
  }
  references(define, el, self => self, true);
}

// Defaults of a component, by the name of the attribute they stand for
const defaults = new WeakMap<MemoraElement, Map<string, string>>();
export const defaultAria = (el: MemoraElement, attr: string): string | null => defaults.get(el)?.get(attr) ?? null;
export function installInternalsAria(proto: any, target: (self: any) => MemoraElement): void {
  const define: Define = (to, name, desc) => Object.defineProperty(to, name, { configurable: true, enumerable: true, ...desc });
  for (const [name, attr] of [['role', 'role'], ...TEXTS.map(n => [`aria${n}`, attrOf(n)])]) {
    define(proto, name, {
      get(this: any) { return defaultAria(target(this), attr); },
      set(this: any, v: any) {
        const el = target(this);
        let own = defaults.get(el);
        if (!own) defaults.set(el, (own = new Map()));
        if (v === null || v === undefined) own.delete(attr); else own.set(attr, String(v));
      },
    });
  }
  references(define, proto, target, false);
}

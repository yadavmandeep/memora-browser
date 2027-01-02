import { MemoraAttr, MemoraDocument, MemoraNode, attrNode, domVersion, isForeign, make, type MemoraElement } from './node.js';
import { NamespaceXPathError, XPathError, compileXPath, isXPathAttr, toXPathBoolean, toXPathNumber, toXPathString, type CompiledXPath, type XPathValue } from './xpath.js';

// document.evaluate(), XPathEvaluator, XPathExpression and XPathResult (DOM Standard) on Orbis' XPath engine

type Resolver = ((prefix: string | null) => string | null) | { lookupNamespaceURI(prefix: string | null): string | null } | null | undefined;

const TYPES = {
  ANY_TYPE: 0, NUMBER_TYPE: 1, STRING_TYPE: 2, BOOLEAN_TYPE: 3, UNORDERED_NODE_ITERATOR_TYPE: 4, ORDERED_NODE_ITERATOR_TYPE: 5,
  UNORDERED_NODE_SNAPSHOT_TYPE: 6, ORDERED_NODE_SNAPSHOT_TYPE: 7, ANY_UNORDERED_NODE_TYPE: 8, FIRST_ORDERED_NODE_TYPE: 9,
};

const wrongType = (what: string) => new TypeError(`Failed to read the '${what}' property from 'XPathResult': The result type is not ${{
  numberValue: 'a number', stringValue: 'a string', booleanValue: 'a boolean', singleNodeValue: 'a single node', snapshotLength: 'a snapshot',
}[what]}.`);

const isNodeOrAttr = (v: any): boolean => v !== null && typeof v === 'object' && (v instanceof MemoraAttr || MemoraNode.isNode(v));

export class PageXPathResult {
  readonly #type: number;
  readonly #value: Exclude<XPathValue, any[]> | MemoraNode[];
  // Runs the expression again
  readonly #again: () => MemoraNode[];
  #version = domVersion();
  #invalid = false;
  #at = 0;

  constructor(type: number, value: Exclude<XPathValue, any[]> | MemoraNode[], again: () => MemoraNode[]) {
    this.#type = type;
    this.#value = value;
    this.#again = again;
  }

  get [Symbol.toStringTag](): string { return 'XPathResult'; }
  get resultType(): number { return this.#type; }
  get numberValue(): number { if (this.#type !== 1) throw wrongType('numberValue'); return this.#value as number; }
  get stringValue(): string { if (this.#type !== 2) throw wrongType('stringValue'); return this.#value as string; }
  get booleanValue(): boolean { if (this.#type !== 3) throw wrongType('booleanValue'); return this.#value as boolean; }
  get singleNodeValue(): MemoraNode | null { if (this.#type < 8) throw wrongType('singleNodeValue'); return (this.#value as MemoraNode[])[0] ?? null; }
  get snapshotLength(): number { if (this.#type !== 6 && this.#type !== 7) throw wrongType('snapshotLength'); return (this.#value as MemoraNode[]).length; }
  // An iterator ends when its document changes. The version covers every document of the process: whether this one changed
  // shows in the nodes the expression finds now
  get invalidIteratorState(): boolean {
    if (this.#type !== 4 && this.#type !== 5) return false;
    if (!this.#invalid && this.#version !== domVersion()) {
      this.#version = domVersion();
      const now = this.#again();
      const then = this.#value as MemoraNode[];
      this.#invalid = now.length !== then.length || now.some((n, i) => n !== then[i] && !(n instanceof MemoraAttr && then[i] instanceof MemoraAttr));
    }
    return this.#invalid;
  }
  iterateNext(): MemoraNode | null {
    if (this.#type !== 4 && this.#type !== 5) throw new TypeError("Failed to execute 'iterateNext' on 'XPathResult': The result type is not an iterator.");
    if (this.invalidIteratorState) throw new DOMException("Failed to execute 'iterateNext' on 'XPathResult': The document has mutated since the result was returned.", 'InvalidStateError');
    return (this.#value as MemoraNode[])[this.#at++] ?? null;
  }
  snapshotItem(index: number): MemoraNode | null {
    if (this.#type !== 6 && this.#type !== 7) throw new TypeError("Failed to execute 'snapshotItem' on 'XPathResult': The result type is not a snapshot.");
    return (this.#value as MemoraNode[])[index >>> 0] ?? null;
  }
}
for (const target of [PageXPathResult, PageXPathResult.prototype]) {
  for (const [name, value] of Object.entries(TYPES)) Object.defineProperty(target, name, { value, enumerable: true });
}

function compile(expression: string, resolver: Resolver, where: string): CompiledXPath {
  const failed = (text: string, name: string) => new DOMException(`Failed to execute ${where}: The string '${expression}' ${text}`, name);
  const lookup = (prefix: string): string | null => {
    const uri = typeof resolver === 'function' ? resolver(prefix) : resolver?.lookupNamespaceURI?.(prefix);
    return uri ? String(uri) : null;
  };
  try {
    return compileXPath(expression, { namespaceOf: lookup, isForeign: (el: MemoraElement) => ((el.ownerDocument as MemoraDocument | null)?._xml ? !!el.namespaceURI : isForeign(el)), isExact: (el: MemoraElement) => !!(el.ownerDocument as MemoraDocument | null)?._xml || isForeign(el) });
  } catch (err) {
    if (err instanceof NamespaceXPathError) throw failed('contains unresolvable namespaces.', 'NamespaceError');
    if (err instanceof XPathError) throw failed('is not a valid XPath expression.', 'SyntaxError');
    throw err;
  }
}

function evaluate(owner: any, compiled: CompiledXPath, context: any, type: number, where: string): PageXPathResult {
  const isAttr = context instanceof MemoraAttr;
  if (!isNodeOrAttr(context)) throw new TypeError(`Failed to execute ${where}: The context node is not of type 'Node'.`);
  type = Number(type) & 0xffff;
  // Browsers take a type they do not know as ANY_TYPE
  if (type > 9) type = 0;
  const start = isAttr ? { attr: true as const, name: context.name, value: context.value, owner: context.ownerElement } : context;
  const nodesOf = (v: XPathValue): MemoraNode[] => (v as any[]).map(n => (isXPathAttr(n) ? attrNode(n.owner, n.name) as any : n));
  let value: XPathValue;
  try { value = compiled(start); } catch (err) {
    if (err instanceof XPathError) throw new DOMException(`Failed to execute ${where}: Type conversion failed while evaluating the expression.`, 'SyntaxError');
    throw err;
  }
  if (type === 0) type = Array.isArray(value) ? 4 : typeof value === 'number' ? 1 : typeof value === 'string' ? 2 : 3;
  if (type > 3 && !Array.isArray(value)) throw new TypeError(`Failed to execute ${where}: The result is not a node set, and therefore cannot be converted to the desired type.`);
  const result = type === 1 ? toXPathNumber(value) : type === 2 ? toXPathString(value) : type === 3 ? toXPathBoolean(value) : nodesOf(value);
  return make(owner, PageXPathResult, type, result, () => nodesOf(compiled(start)));
}

export class PageXPathExpression {
  readonly #compiled: CompiledXPath;
  constructor(compiled: CompiledXPath) { this.#compiled = compiled; }
  evaluate(contextNode: any, type = 0, _result?: unknown): PageXPathResult {
    return evaluate(this, this.#compiled, contextNode, type, "'evaluate' on 'XPathExpression'");
  }
}

export class PageXPathEvaluator {
  evaluate(expression: string, contextNode: any, resolver?: Resolver, type = 0, _result?: unknown): PageXPathResult {
    return evaluateXPathFor(this, 'XPathEvaluator', expression, contextNode, resolver, type);
  }
  createExpression(expression: string, resolver?: Resolver): PageXPathExpression {
    return make(this as any, PageXPathExpression, compile(String(expression), resolver, "'createExpression' on 'XPathEvaluator'"));
  }
  createNSResolver(node: any): any { return node; }
}

function evaluateXPathFor(owner: any, name: string, expression: string, contextNode: any, resolver: Resolver, type: number): PageXPathResult {
  const where = `'evaluate' on '${name}'`;
  if (contextNode === undefined) throw new TypeError(`Failed to execute ${where}: 2 arguments required, but only 1 present.`);
  if (!isNodeOrAttr(contextNode)) throw new TypeError(`Failed to execute ${where}: parameter 2 is not of type 'Node'.`);
  return evaluate(owner, compile(String(expression), resolver, where), contextNode, type, where);
}



export function installXPathMembers(method: (proto: any, name: string, value: (this: any, ...args: any[]) => any) => void): void {
  const doc = MemoraDocument.prototype;
  method(doc, 'evaluate', function (expression: string, contextNode: any, resolver?: Resolver, type = 0, _result?: unknown) {
    return evaluateXPathFor(this, 'Document', expression, contextNode, resolver, type);
  });
  method(doc, 'createExpression', function (expression: string, resolver?: Resolver) {
    return make(this, PageXPathExpression, compile(String(expression), resolver, "'createExpression' on 'Document'"));
  });
  method(doc, 'createNSResolver', function (node: any) { return node; });
}

// Names of elements and attributes, and their namespaces (DOM Standard, "Namespaces")
export const HTML_NS = 'http://www.w3.org/1999/xhtml';
export const SVG_NS = 'http://www.w3.org/2000/svg';
export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
export const XML_NS = 'http://www.w3.org/XML/1998/namespace';
export const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

export const isElementName = (name: string): boolean => /^(?:[A-Za-z][^\0\t\n\f\r />]*|[:_\u0080-\u{10ffff}][A-Za-z0-9\-.:_\u0080-\u{10ffff}]*)$/u.test(name);
export const isAttributeName = (name: string): boolean => name.length > 0 && !/[\0\t\n\f\r />=]/.test(name);
export const isPrefix = (name: string): boolean => name.length > 0 && !/[\0\t\n\f\r />]/.test(name);
export const isDoctypeName = (name: string): boolean => !/[\0\t\n\f\r >]/.test(name);
// XML's Name, for processing instructions
export const isXmlName = (name: string): boolean => /^[:A-Z_a-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02ff\u0370-\u037d\u037f-\u1fff\u200c\u200d\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd\u{10000}-\u{effff}][-.0-9:A-Z_a-z\u00b7\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u037d\u037f-\u1fff\u200c\u200d\u203f\u2040\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd\u{10000}-\u{effff}]*$/u.test(name);

export interface QualifiedName { ns: string | null; prefix: string | null; local: string; name: string }

// Splits and checks a name given to createElementNS(), setAttributeNS() and createDocument()
export function qualify(namespace: unknown, qualified: unknown, element: boolean): QualifiedName {
  const ns = namespace === null || namespace === undefined || namespace === '' ? null : String(namespace);
  const name = String(qualified);
  const colon = name.indexOf(':');
  const prefix = colon < 0 ? null : name.slice(0, colon);
  const local = colon < 0 ? name : name.slice(colon + 1);
  if ((prefix !== null && !isPrefix(prefix)) || !(element ? isElementName(local) : isAttributeName(local))) {
    throw new DOMException(`'${name}' is not a valid name.`, 'InvalidCharacterError');
  }
  const xmlns = prefix === 'xmlns' || name === 'xmlns';
  if ((prefix !== null && ns === null) || (prefix === 'xml' && ns !== XML_NS) || xmlns !== (ns === XMLNS_NS)) {
    throw new DOMException(`The namespace URI provided ('${ns ?? ''}') is not valid for the qualified name provided ('${name}').`, 'NamespaceError');
  }
  return { ns, prefix, local, name };
}

// Names of custom elements: with a hyphen, except for a few of SVG and MathML
export const RESERVED_NAMES = new Set(['annotation-xml', 'color-profile', 'font-face', 'font-face-src', 'font-face-uri', 'font-face-format', 'font-face-name', 'missing-glyph']);
export const isCustomName = (name: string): boolean => name.includes('-') && /^[a-z][^A-Z\t\n\f\r />\0]*$/.test(name) && !RESERVED_NAMES.has(name);

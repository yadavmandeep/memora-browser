import * as parse5 from 'parse5';
import { MemoraNode, MemoraElement, MemoraTextNode, MemoraCommentNode, MemoraDocument, setFragmentParser, insertNode, make, setAttr, type ObjectRealm } from './node.js';
import './selector.js';

// `realm`: the page the document belongs to (none for documents the engine only reads)
export function parseHTML(html: string, realm?: ObjectRealm): MemoraDocument {
  const doc = realm ? realm.build(MemoraDocument, []) : new MemoraDocument();
  const parsed = parse5.parse(html);
  convertChildren(parsed.childNodes, doc);
  return doc;
}

export function parseFragmentInto(html: string, container: MemoraElement): void {
  const parsed = parse5.parseFragment(html);
  convertChildren(parsed.childNodes, container);
}

function convertChildren(sourceNodes: any[], targetParent: MemoraNode): void {
  if (!sourceNodes) return;

  for (const src of sourceNodes) {
    if (src.nodeName === '#text') {
      const textNode = make(targetParent, MemoraTextNode, src.value || '');
      insertNode(targetParent, textNode);
    } else if (src.nodeName === '#comment') {
      const commentNode = make(targetParent, MemoraCommentNode, src.data || '');
      insertNode(targetParent, commentNode);
    } else if (src.nodeName === '#documentType') {
      // ignore doctype in inner tree
    } else {
      // Element
      const elem = make(targetParent, MemoraElement, src.tagName || src.nodeName);
      if (src.attrs && Array.isArray(src.attrs)) {
        for (const attr of src.attrs) {
          setAttr(elem, attr.name, attr.value);
        }
      }
      insertNode(targetParent, elem);

      // <template> markup lives in its content fragment
      if (src.content && elem.localName === 'template') convertChildren(src.content.childNodes, elem.content);
      if (src.childNodes && src.childNodes.length > 0) {
        convertChildren(src.childNodes, elem);
      }
    }
  }
}

setFragmentParser(parseFragmentInto);


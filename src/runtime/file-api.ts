import { MemoraElement, getAttr } from '../dom/node.js';
import { collectFormData, isCollecting } from '../dom/form-data.js';

// FormData for page JS: `new FormData(formElement[, submitter])` reads the form's entries, files included
// (Node's FormData rejects a form argument).
// Made for the first page that asks: Node loads its whole fetch library (5 MB) when FormData is first named
let formData: (new (form?: unknown, submitter?: unknown) => FormData) | undefined;
export const pageFormData = () => (formData ??= class PageFormData extends FormData {
  constructor(form?: unknown, submitter?: unknown) {
    super();
    if (form === undefined || form === null) return;
    if (!(form instanceof MemoraElement) || form.localName !== 'form') {
      throw new TypeError("Failed to construct 'FormData': parameter 1 is not of type 'HTMLFormElement'.");
    }
    const doc = form.ownerDocument;
    if (!doc) return;
    let sub: MemoraElement | undefined;
    if (submitter !== undefined && submitter !== null) {
      if (!(submitter instanceof MemoraElement)) throw new TypeError("Failed to construct 'FormData': parameter 2 is not of type 'HTMLElement'.");
      const type = (getAttr(submitter, 'type') ?? '').toLowerCase();
      if (!(submitter.localName === 'button' && type !== 'reset' && type !== 'button') && !(submitter.localName === 'input' && (type === 'submit' || type === 'image'))) throw new TypeError("Failed to construct 'FormData': The specified element is not a submit button.");
      if ((submitter as any).form !== form) throw new DOMException("Failed to construct 'FormData': The specified element is not owned by this form element.", 'NotFoundError');
      sub = submitter;
    }
    if (isCollecting(form)) throw new DOMException("Failed to construct 'FormData': The form is constructing entry list.", 'InvalidStateError');
    for (const [name, value] of collectFormData(form, doc, sub)) {
      if (typeof value === 'string') this.append(name, value);
      else this.append(name, value, value.name);
    }
  }
});

// Minimal DataTransfer: enough for `dt.items.add(file); input.files = dt.files` (Playwright's
// buffer-payload setInputFiles path and app code that builds file lists).
export class PageDataTransfer {
  private readonly list: File[] = [];
  public dropEffect = 'none';
  public effectAllowed = 'all';
  private readonly data = new Map<string, string>();

  public readonly items = {
    add: (data: File | string, type?: string): void => {
      if (typeof data === 'string') this.data.set(String(type || 'text/plain'), data);
      else this.list.push(data);
    },
    remove: (i: number): void => { this.list.splice(i, 1); },
    clear: (): void => { this.list.length = 0; this.data.clear(); },
  };

  public get files(): File[] & { item(i: number): File | null } {
    const list = [...this.list] as File[] & { item(i: number): File | null };
    Object.defineProperty(list, 'item', { value: (i: number) => list[i] ?? null, enumerable: false });
    return list;
  }

  public get types(): string[] {
    return [...this.data.keys(), ...(this.list.length ? ['Files'] : [])];
  }

  public setData(type: string, value: string): void { this.data.set(type, String(value)); }
  public getData(type: string): string { return this.data.get(type) ?? ''; }
  public clearData(type?: string): void { if (type) this.data.delete(type); else this.data.clear(); }
}

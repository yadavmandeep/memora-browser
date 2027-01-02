// Session history of a tab. The page and each of its frames have entries of their own; steps, counted over the whole tab,
// put them in one order, so that going back undoes the last navigation wherever it happened (HTML Standard, "session history")

export interface HistoryEntry {
  url: string;
  // history.state, as a copy of the host
  state: any;
  // Entries of one document share this object: moving between them loads nothing
  document: object;
  step: number;
  scroll: 'auto' | 'manual';
  // The empty document a tab or frame starts with: the first navigation takes its place
  initial?: boolean;
}

export class SessionHistory {
  public entries: HistoryEntry[];
  private index = 0;
  // `owner`: who loads the documents (a MemoraPage)
  // `before`: the frame had another page, its entries stay
  constructor(public readonly owner: unknown, public readonly tab: TabHistory = new TabHistory(), before?: SessionHistory) {
    this.entries = before ? before.entries : [entry('about:blank', tab.step, { initial: true })];
    if (before) this.index = before.index;
    tab.members.add(this);
  }

  public get current(): HistoryEntry { return this.entries[this.index]; }
  // With `document`: another place in the same document
  public push(url: string, state: any = null, document?: object): void {
    const now = this.current;
    if (now.initial && !document) { this.replace(url); return; }
    this.tab.cut();
    this.entries.push(entry(url, ++this.tab.step, document ? { state, document, scroll: now.scroll } : { state }));
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
    this.index = this.entries.length - 1;
  }
  public replace(url: string, state: any = null, document?: object): void {
    const now = this.current;
    this.entries[this.index] = entry(url, now.step, document ? { state, document, scroll: now.scroll } : { state });
  }
  // The document was filled with other markup: what the address leads to stays
  public refill(url: string): void {
    const now = this.current;
    Object.assign(now, { state: null, document: {}, url: now.initial ? url : now.url });
  }
  public select(to: HistoryEntry): void { this.index = this.entries.indexOf(to); }
  // The entry shown at a step
  public at(step: number): HistoryEntry | undefined { return this.entries.filter(e => e.step <= step).at(-1); }
  public cut(step: number): void {
    const now = this.current;
    this.entries = this.entries.filter(e => e.step <= step);
    // A frame added after that step keeps what it shows
    if (!this.entries.length) this.entries = [{ ...now, step }];
    this.index = Math.min(this.index, this.entries.length - 1);
  }
  public leave(): void { this.tab.members.delete(this); }
}

// As in Chrome
const MAX_ENTRIES = 50;
const entry = (url: string, step: number, more: Partial<HistoryEntry> = {}): HistoryEntry => ({ url, step, state: null, document: {}, scroll: 'auto', ...more });

export interface HistoryMove { history: SessionHistory; entry: HistoryEntry }

export class TabHistory {
  public step = 0;
  public readonly members = new Set<SessionHistory>();

  private steps(): number[] {
    return [...new Set([...this.members].flatMap(m => m.entries.map(e => e.step)))].sort((a, b) => a - b);
  }
  public get length(): number { return this.steps().length; }
  public cut(): void { for (const m of this.members) m.cut(this.step); }

  private target(delta: number): number | undefined {
    const steps = this.steps();
    const here = steps.filter(s => s <= this.step).length - 1;
    return delta ? steps[here + delta] : undefined;
  }
  public can(delta: number): boolean { return this.target(delta) !== undefined; }
  // Goes there: what each page has to show then. Null when there is no such entry
  public move(delta: number): HistoryMove[] | null {
    const step = this.target(delta);
    if (step === undefined) return null;
    this.step = step;
    const moves: HistoryMove[] = [];
    for (const history of this.members) {
      const to = history.at(step);
      if (to && to !== history.current) moves.push({ history, entry: to });
    }
    return moves;
  }
}

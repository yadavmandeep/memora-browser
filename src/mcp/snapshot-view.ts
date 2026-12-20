// Full and delta page views for the agent. Action ids are stable across snapshots of one document
// (distiller/refs.ts), so a delta can say "@7 changed" and the agent's earlier ids stay valid. A delta is
// only computed against the last view of the same document rendered with the same options; anything
// else (navigation, other options, an engine without document keys) gets a full view.
import { formatActionLine } from '../distiller/semantic-tree.js';
import type { InteractiveElement, SemanticPageSnapshot, SnapshotOptions } from '../types/index.js';

export type SnapshotMode = 'full' | 'delta';

export interface ViewOptions {
  mode?: SnapshotMode;
  interactiveOnly?: boolean;
  maxDepth?: number;
  selector?: string;
  compact?: boolean;
  exclude?: string[];
}

interface Baseline {
  documentKey: string;
  url: string;
  scope: string;
  actions: Map<string, string>;
  order: string[];
  content: string[];
}

export interface RenderedView {
  text: string;
  delta: boolean;
  tokens: number;
  fullTokens: number;
}

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

// Snapshot options of a view (what the engine is asked for)
export function snapshotOptionsFor(v: ViewOptions, base: SnapshotOptions = {}): SnapshotOptions {
  return {
    ...base,
    ...(v.selector ? { focusSelector: v.selector } : {}),
    ...(v.exclude?.length ? { excludeSelectors: v.exclude } : {}),
    ...(v.interactiveOnly ? { interactiveOnly: true } : {}),
    ...(v.maxDepth !== undefined ? { maxDepth: v.maxDepth } : {}),
    ...(v.compact ? { compact: true } : {}),
  };
}

// Reads and validates the snapshot arguments shared by memora_browse / memora_snapshot / memora_act
export function parseViewOptions(args: any, defaultMode: SnapshotMode): ViewOptions {
  const mode = args.mode ?? args.snapshot ?? defaultMode;
  if (mode !== 'full' && mode !== 'delta') throw new Error('"mode" must be "full" or "delta"');
  if (args.maxDepth !== undefined && !(Number.isInteger(args.maxDepth) && args.maxDepth >= 0)) throw new Error('"maxDepth" must be a whole number >= 0');
  const selector = args.selector ?? args.focus;
  return {
    mode,
    ...(args.interactiveOnly ? { interactiveOnly: true } : {}),
    ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
    ...(selector ? { selector: String(selector) } : {}),
    ...(args.compact ? { compact: true } : {}),
    ...(Array.isArray(args.exclude) && args.exclude.length ? { exclude: args.exclude.map(String) } : {}),
  };
}

function contentLines(markdown: string): string[] {
  return markdown.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
}

// Lines of `b` not matched in `a` (and vice versa), keeping order and counting repeats
function lineDiff(a: string[], b: string[]): { added: string[]; removed: string[] } {
  const count = (xs: string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) || 0) + 1);
    return m;
  };
  const left = count(a);
  const right = count(b);
  const take = (xs: string[], other: Map<string, number>) => {
    const out: string[] = [];
    for (const x of xs) {
      const n = other.get(x) || 0;
      if (n > 0) other.set(x, n - 1);
      else out.push(x);
    }
    return out;
  };
  return { added: take(b, left), removed: take(a, right) };
}

export class SnapshotView {
  private last: Baseline | null = null;

  public reset(): void {
    this.last = null;
  }

  private scopeOf(v: ViewOptions): string {
    return JSON.stringify([v.interactiveOnly || false, v.maxDepth ?? null, v.selector || null, v.compact || false, v.exclude || []]);
  }

  // Remembers a snapshot as the baseline for the next delta (views rendered elsewhere, e.g. reload)
  public record(snapshot: SemanticPageSnapshot, v: ViewOptions = {}, snapshotOpts: SnapshotOptions = {}): void {
    const opts = { ...snapshotOpts, ...snapshotOptionsFor(v) };
    if (!snapshot.documentKey) {
      this.last = null;
      return;
    }
    const actions = new Map<string, string>();
    const order: string[] = [];
    for (const a of snapshot.actions as InteractiveElement[]) {
      actions.set(a.actionId, formatActionLine(a, opts));
      order.push(a.actionId);
    }
    this.last = {
      documentKey: snapshot.documentKey,
      url: snapshot.url,
      scope: this.scopeOf(v),
      actions,
      order,
      content: v.interactiveOnly ? [] : contentLines(snapshot.markdown || ''),
    };
  }

  // `full` is the text the full view would show (used when no delta is possible, and to report savings)
  public render(snapshot: SemanticPageSnapshot, v: ViewOptions, snapshotOpts: SnapshotOptions, full: string): RenderedView {
    const prev = this.last;
    const fullTokens = estimateTokens(full);
    const canDelta = v.mode === 'delta' && !!prev && !!snapshot.documentKey && prev.documentKey === snapshot.documentKey
      && prev.url === snapshot.url && prev.scope === this.scopeOf(v);
    if (!canDelta) {
      this.record(snapshot, v, snapshotOpts);
      return { text: full, delta: false, tokens: fullTokens, fullTokens };
    }
    const opts = { ...snapshotOpts, ...snapshotOptionsFor(v) };
    const added: string[] = [];
    const changed: string[] = [];
    const seen = new Set<string>();
    let unchanged = 0;
    for (const a of snapshot.actions as InteractiveElement[]) {
      seen.add(a.actionId);
      const line = formatActionLine(a, opts);
      const before = prev!.actions.get(a.actionId);
      if (before === undefined) added.push(`+ ${line}`);
      else if (before !== line) changed.push(`~ ${line}`);
      else unchanged++;
    }
    const removed = prev!.order.filter((id) => !seen.has(id)).map((id) => `- ${prev!.actions.get(id)}`);
    const content = v.interactiveOnly ? { added: [], removed: [] } : lineDiff(prev!.content, contentLines(snapshot.markdown || ''));
    this.record(snapshot, v, snapshotOpts);

    const lines: string[] = [];
    if (!added.length && !changed.length && !removed.length && !content.added.length && !content.removed.length) {
      lines.push(`=== DELTA: no changes since the last snapshot (${unchanged} actions unchanged; earlier @ids still valid) ===`);
    } else {
      lines.push(`=== DELTA since the last snapshot: actions +${added.length} -${removed.length} ~${changed.length} (${unchanged} unchanged; earlier @ids still valid) ===`);
      lines.push(...added, ...changed, ...removed);
      if (content.added.length || content.removed.length) {
        lines.push(`--- Content: +${content.added.length} -${content.removed.length} lines ---`);
        lines.push(...content.added.map((l) => `+ ${l}`), ...content.removed.map((l) => `- ${l}`));
      }
    }
    const text = lines.join('\n');
    return { text, delta: true, tokens: estimateTokens(text), fullTokens };
  }
}

export function viewFooter(r: RenderedView): string {
  if (!r.delta) return `[snapshot: full | ~${r.tokens} tokens]`;
  const saved = Math.max(0, r.fullTokens - r.tokens);
  const pct = r.fullTokens ? Math.round((saved / r.fullTokens) * 100) : 0;
  return `[snapshot: delta | ~${r.tokens} tokens; full view ~${r.fullTokens} tokens, saved ~${saved} (${pct}%)]`;
}

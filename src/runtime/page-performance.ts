// window.performance. Node has one timeline per process, holding the marks of every page and of the host application,
// so each page records its own. The clock is the host's.
export class PagePerformanceEntry {
  constructor(public readonly name: string, public readonly entryType: string, public readonly startTime: number, public readonly duration: number, public readonly detail: unknown) {}
  toJSON() { return { ...this }; }
}

interface MeasureOptions { start?: string | number; end?: string | number; duration?: number; detail?: unknown }

export class PagePerformance extends EventTarget {
  private entries: PagePerformanceEntry[] = [];

  get timeOrigin(): number { return performance.timeOrigin; }
  now(): number { return performance.now(); }

  private add(entry: PagePerformanceEntry): PagePerformanceEntry {
    // In order of start time, as getEntries() returns them
    let at = this.entries.length;
    while (at > 0 && this.entries[at - 1].startTime > entry.startTime) at--;
    this.entries.splice(at, 0, entry);
    return entry;
  }

  private timeOf(mark: string | number): number {
    if (typeof mark === 'number') return mark;
    let found: PagePerformanceEntry | undefined;
    for (const e of this.entries) if (e.entryType === 'mark' && e.name === String(mark)) found = e;
    if (!found) throw new DOMException(`Failed to execute 'measure' on 'Performance': The mark '${mark}' does not exist.`, 'SyntaxError');
    return found.startTime;
  }

  mark(name: string, options?: { startTime?: number; detail?: unknown }): PagePerformanceEntry {
    const start = options?.startTime ?? this.now();
    if (start < 0) throw new TypeError(`Failed to execute 'mark' on 'Performance': '${name}' cannot have a negative start time.`);
    return this.add(new PagePerformanceEntry(String(name), 'mark', start, 0, options?.detail ?? null));
  }

  measure(name: string, startOrOptions?: string | number | MeasureOptions, endMark?: string): PagePerformanceEntry {
    const o: MeasureOptions = startOrOptions !== null && typeof startOrOptions === 'object' ? startOrOptions : { start: startOrOptions ?? undefined, end: endMark };
    const given = { start: o.start === undefined ? undefined : this.timeOf(o.start), end: o.end === undefined ? undefined : this.timeOf(o.end) };
    const end = given.end ?? (given.start !== undefined && o.duration !== undefined ? given.start + o.duration : this.now());
    const start = given.start ?? (o.duration !== undefined ? end - o.duration : 0);
    return this.add(new PagePerformanceEntry(String(name), 'measure', start, end - start, o.detail ?? null));
  }

  private clear(type: string, name?: string): void {
    this.entries = this.entries.filter(e => e.entryType !== type || (name !== undefined && e.name !== String(name)));
  }
  clearMarks(name?: string): void { this.clear('mark', name); }
  clearMeasures(name?: string): void { this.clear('measure', name); }
  // Resource timings are not recorded
  clearResourceTimings(): void {}
  setResourceTimingBufferSize(_size: number): void {}

  getEntries(): PagePerformanceEntry[] { return [...this.entries]; }
  getEntriesByType(type: string): PagePerformanceEntry[] { return this.entries.filter(e => e.entryType === type); }
  getEntriesByName(name: string, type?: string): PagePerformanceEntry[] { return this.entries.filter(e => e.name === name && (type === undefined || e.entryType === type)); }
  toJSON() { return { timeOrigin: this.timeOrigin }; }
}

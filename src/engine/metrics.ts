import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import { ORBIS_VERSION } from '../version.js';
import type { OrbisBrowser } from './browser.js';

// What a server tells its operator, and the memory limit. Counters are per process

export const counters = {
  pagesOpened: 0,
  navigations: 0,
  navigationsFailed: 0,
  // Page code that ran into its time limit
  scriptsTerminated: 0,
  // Pages or sessions not opened because of the memory limit
  refusedForMemory: 0,
  // Idle pages closed because of it
  closedForMemory: 0,
};

export class MemoryLimitError extends Error {
  readonly code = 'ERR_MEMORY_LIMIT';
  constructor(limitMb: number) { super(`The process uses more memory than its limit of ${limitMb} MB: no new pages until some are closed.`); }
}

let gc: (() => void) | null | undefined;
export function collectGarbage(): void {
  if (gc === undefined) {
    gc = (globalThis as any).gc ?? null;
    if (!gc) try {
      v8.setFlagsFromString('--expose_gc');
      gc = vm.runInNewContext('gc');
    } catch { /* not available */ }
  }
  gc?.();
}

const CHECK_MS = 1000;
const COLLECT_EVERY_MS = 10_000;
const IDLE_MS = 60_000;

// Over the limit no page is opened, and a page nobody used for a minute is closed each second. It cannot stop a single
// script that fills the memory within its time limit
export class MemoryLimit {
  private timer?: ReturnType<typeof setInterval>;
  private collected = 0;
  // `browsers`: where idle pages may be closed
  constructor(public readonly maxMb: number, private readonly browsers: () => OrbisBrowser[]) {}

  public get exceeded(): boolean { return process.memoryUsage.rss() > this.maxMb * 1024 * 1024; }

  // Throws when there is no room for another page
  public assertRoom(): void {
    if (!this.exceeded) return;
    this.collect();
    if (!this.exceeded) return;
    counters.refusedForMemory++;
    throw new MemoryLimitError(this.maxMb);
  }

  private collect(): void {
    if (Date.now() - this.collected < COLLECT_EVERY_MS) return;
    this.collected = Date.now();
    collectGarbage();
  }

  public start(): void {
    this.timer ??= setInterval(() => {
      if (!this.exceeded) return;
      this.collect();
      if (this.exceeded && this.browsers().some(b => b.closeIdlestPage(IDLE_MS))) counters.closedForMemory++;
    }, CHECK_MS).unref();
  }
  public stop(): void { clearInterval(this.timer); this.timer = undefined; }
}

let delay: IntervalHistogram | undefined;
export function startMetrics(): void {
  if (delay) return;
  delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
}

export interface ServerState { pages: number; contexts: number; sessions: number; memoryLimit?: MemoryLimit }

// Prometheus text format
export function renderMetrics(state: ServerState): string {
  const mem = process.memoryUsage();
  const out: string[] = [];
  const add = (name: string, type: 'gauge' | 'counter', help: string, value: number, labels = '') => { out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name}${labels} ${value}`); };
  add('orbis_info', 'gauge', 'Version of the server.', 1, `{version="${ORBIS_VERSION}"}`);
  add('orbis_uptime_seconds', 'gauge', 'Seconds since the process started.', Math.round(process.uptime()));
  if (process.env.ORBIS_SUPERVISED_RESTARTS) add('orbis_restarts_total', 'counter', 'Restarts after a crash (--supervise).', Number(process.env.ORBIS_SUPERVISED_RESTARTS));
  add('orbis_pages', 'gauge', 'Open pages.', state.pages);
  add('orbis_contexts', 'gauge', 'Browser contexts.', state.contexts);
  add('orbis_sessions', 'gauge', 'HTTP or WebDriver sessions.', state.sessions);
  add('orbis_pages_opened_total', 'counter', 'Pages opened.', counters.pagesOpened);
  add('orbis_navigations_total', 'counter', 'Navigations started.', counters.navigations);
  add('orbis_navigations_failed_total', 'counter', 'Navigations that ended with an error.', counters.navigationsFailed);
  add('orbis_scripts_terminated_total', 'counter', 'Page scripts stopped at their time limit.', counters.scriptsTerminated);
  add('orbis_memory_resident_bytes', 'gauge', 'Resident memory of the process.', mem.rss);
  add('orbis_memory_heap_used_bytes', 'gauge', 'Used JavaScript heap.', mem.heapUsed);
  add('orbis_memory_limit_bytes', 'gauge', 'Memory limit (0: none).', (state.memoryLimit?.maxMb ?? 0) * 1024 * 1024);
  add('orbis_memory_refused_total', 'counter', 'Pages and sessions refused because of the memory limit.', counters.refusedForMemory);
  add('orbis_memory_closed_pages_total', 'counter', 'Idle pages closed because of the memory limit.', counters.closedForMemory);
  if (delay) {
    add('orbis_event_loop_delay_max_seconds', 'gauge', 'Longest event loop delay since the last scrape.', delay.max / 1e9);
    delay.reset();
  }
  return `${out.join('\n')}\n`;
}

export function health(state: ServerState): { status: number; body: Record<string, unknown> } {
  const full = !!state.memoryLimit?.exceeded;
  return { status: full ? 503 : 200, body: { status: full ? 'memory limit reached' : 'ok', version: ORBIS_VERSION, pages: state.pages, sessions: state.sessions, uptimeSec: Math.round(process.uptime()) } };
}

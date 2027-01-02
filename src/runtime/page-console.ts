type Kind = 'log' | 'warn' | 'error' | 'info';

// The console of a page (Console Standard). What a method shows becomes one entry of the page's log; groups indent
// nothing, their labels are ordinary entries
export function createPageConsole(log: (type: Kind, args: any[]) => void): object {
  const counts = new Map<string, number>();
  const timers = new Map<string, number>();
  const label = (args: any[]) => (args[0] === undefined ? 'default' : String(args[0]));
  const took = (name: string) => `${name}: ${(performance.now() - timers.get(name)!).toFixed(3)} ms`;
  const methods: Record<string, (...args: any[]) => void> = {
    log: (...args) => log('log', args),
    warn: (...args) => log('warn', args),
    error: (...args) => log('error', args),
    info: (...args) => log('info', args),
    debug: (...args) => log('log', args),
    assert: (...args) => {
      if (args[0]) return;
      const said = args.slice(1);
      log('error', typeof said[0] === 'string' ? [`Assertion failed: ${said[0]}`, ...said.slice(1)] : ['Assertion failed', ...said]);
    },
    // Keeps the log: it belongs to whoever drives the page
    clear: () => {},
    table: (...args) => { if (args.length) log('log', args.slice(0, 1)); },
    trace: (...args) => log('log', ['Trace', ...args]),
    dir: (...args) => log('log', args.slice(0, 1)),
    dirxml: (...args) => log('log', args),
    count: (...args) => { const name = label(args); const n = (counts.get(name) ?? 0) + 1; counts.set(name, n); log('log', [`${name}: ${n}`]); },
    countReset: (...args) => { const name = label(args); if (!counts.delete(name)) log('warn', [`Count for '${name}' does not exist`]); },
    group: (...args) => { if (args.length) log('log', args); },
    groupCollapsed: (...args) => { if (args.length) log('log', args); },
    groupEnd: () => {},
    time: (...args) => { const name = label(args); if (timers.has(name)) log('warn', [`Timer '${name}' already exists`]); else timers.set(name, performance.now()); },
    timeLog: (...args) => { const name = label(args); if (timers.has(name)) log('log', [took(name), ...args.slice(1)]); else log('warn', [`Timer '${name}' does not exist`]); },
    timeEnd: (...args) => { const name = label(args); if (timers.has(name)) { log('log', [took(name)]); timers.delete(name); } else log('warn', [`Timer '${name}' does not exist`]); },
    timeStamp: () => {},
  };
  return Object.defineProperty(methods, Symbol.toStringTag, { value: 'console', configurable: true });
}

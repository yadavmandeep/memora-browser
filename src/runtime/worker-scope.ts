import vm from 'node:vm';
import { MemoraDocument } from '../dom/node.js';
import { installCommonGlobals } from './common-globals.js';
import { V8Sandbox, type SandboxOptions } from './v8-sandbox.js';
import type { WorkerKind } from './page-host.js';

// What a window has and a worker's global object has not
const WINDOW_ONLY = [
  'window', 'document', 'parent', 'top', 'history', 'screen', 'localStorage', 'sessionStorage', 'Storage', 'alert', 'confirm', 'prompt', 'print', 'open',
  'scroll', 'scrollTo', 'scrollBy', 'scrollX', 'scrollY', 'pageXOffset', 'pageYOffset', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight',
  'devicePixelRatio', 'visualViewport', 'matchMedia', 'MediaQueryList', 'MutationObserver', 'DataTransfer', 'chrome', 'SharedWorker', 'ontouchstart',
  'TextTrack', 'TextTrackList', 'TextTrackCue', 'TextTrackCueList', 'VTTCue',
];
const SCOPE_CLASS: Record<WorkerKind, string> = { worker: 'DedicatedWorkerGlobalScope', shared: 'SharedWorkerGlobalScope', service: 'ServiceWorkerGlobalScope' };
const SCOPE = new vm.Script(`(name, absent) => {
  const g = globalThis;
  for (const n of absent) delete g[n];
  const scope = (name, Base) => {
    const C = { [name]: class extends Base { constructor() { throw new TypeError('Illegal constructor'); } static [Symbol.hasInstance](o) { return o === g; } } }[name];
    Object.defineProperty(g, name, { value: C, writable: true, configurable: true });
    return C;
  };
  scope(name, scope('WorkerGlobalScope', Object));
}`, { filename: 'orbis-worker-scope.js' });

// JS context of a worker: a page's, without what belongs to a document
export function createWorkerSandbox(url: string, kind: WorkerKind, stealth: boolean, options: SandboxOptions): V8Sandbox {
  const sandbox = new V8Sandbox(new MemoraDocument(), url, stealth, { ...options, kind });
  installCommonGlobals(sandbox);
  // Service workers have no synchronous APIs and start no workers
  sandbox.runEngineScript(SCOPE)(SCOPE_CLASS[kind], kind === 'service' ? [...WINDOW_ONLY, 'XMLHttpRequest', 'Worker'] : WINDOW_ONLY);
  return sandbox;
}

export interface FlightAction {
  type: string;
  target?: string;
  value?: string;
  success: boolean;
  error?: string;
}

export interface FlightDiffSummary {
  addedNodes: number;
  removedNodes: number;
  urlChanged: boolean;
  titleChanged: boolean;
}

export interface FlightConsoleEntry {
  type: string;
  text: string;
  timestamp?: number;
}

// Self-contained HTML+CSS copy of the page at a failure: scripts and inline handlers stripped,
// linked stylesheets inlined, <base href> set so images/fonts resolve when opened.
export interface FlightDomSnapshot {
  html: string;
  url: string;
  capturedAt: string;
  bytes: number;
  truncated: boolean;
  inlinedStylesheets: number;
}

// Outcome of retrying a failed action in real Chrome (diagnosis: engine gap vs real page/test bug)
export interface FlightRetry {
  engine: 'chrome';
  success: boolean;
  error?: string;
  durationMs: number;
}

export interface FlightStep {
  index: number;
  timestamp: number;
  elapsedMs: number;
  url: string;
  title: string;
  action?: FlightAction;
  actionMapText?: string;
  markdownPreview?: string;
  diffSummary?: FlightDiffSummary;
  consoleLogs?: FlightConsoleEntry[];
  domSnapshot?: FlightDomSnapshot;
  retry?: FlightRetry;
}

export interface FlightSession {
  id: string;
  name?: string;
  startedAt: string;
  endedAt?: string;
  totalDurationMs?: number;
  initialUrl: string;
  steps: FlightStep[];
}

import fs from 'node:fs';
import path from 'node:path';
import { FlightSession, FlightStep, FlightAction, FlightDiffSummary, FlightDomSnapshot, FlightRetry } from './types.js';
import { generateReplayHtml } from './html-template.js';

export class FlightRecorder {
  private currentSession: FlightSession | null = null;
  private traceDir: string;
  private stepStartTime: number = 0;
  // Applied to everything written to disk (the engine's fillSecret values)
  public redact: ((text: string) => string) | null = null;

  constructor(options: { traceDir?: string } = {}) {
    this.traceDir = options.traceDir || path.join(process.cwd(), '.orbis', 'traces');
  }

  public startSession(initialUrl: string = 'about:blank', name?: string): FlightSession {
    const id = `flight-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    this.currentSession = {
      id,
      name,
      startedAt: new Date().toISOString(),
      initialUrl,
      steps: []
    };
    this.stepStartTime = Date.now();
    return this.currentSession;
  }

  public recordStep(details: {
    url: string;
    title: string;
    action?: FlightAction;
    actionMapText?: string;
    markdownPreview?: string;
    diffSummary?: FlightDiffSummary;
    consoleLogs?: Array<{ type: string; text: string }>;
    domSnapshot?: FlightDomSnapshot;
    retry?: FlightRetry;
  }): FlightStep {
    if (!this.currentSession) {
      this.startSession(details.url);
    }

    const now = Date.now();
    const elapsedMs = Math.max(0, now - this.stepStartTime);
    this.stepStartTime = now;

    const step: FlightStep = {
      index: this.currentSession!.steps.length,
      timestamp: now,
      elapsedMs,
      url: details.url,
      title: details.title,
      action: details.action,
      actionMapText: details.actionMapText,
      markdownPreview: details.markdownPreview,
      diffSummary: details.diffSummary,
      consoleLogs: details.consoleLogs,
      domSnapshot: details.domSnapshot,
      retry: details.retry
    };

    this.currentSession!.steps.push(step);
    return step;
  }

  // A failed action: recorded with success=false and its error, plus the page snapshot taken at the
  // failure. Saved right away so the evidence survives a crash of the agent or the process.
  public recordFailure(details: {
    url: string;
    title: string;
    action: Omit<FlightAction, 'success' | 'error'>;
    error: string;
    domSnapshot?: FlightDomSnapshot;
    retry?: FlightRetry;
    actionMapText?: string;
    consoleLogs?: Array<{ type: string; text: string }>;
  }): FlightStep {
    const step = this.recordStep({
      url: details.url,
      title: details.title,
      action: { ...details.action, success: false, error: details.error },
      actionMapText: details.actionMapText,
      consoleLogs: details.consoleLogs,
      domSnapshot: details.domSnapshot,
      retry: details.retry,
    });
    try { this.save(); } catch { /* tracing must never turn a page error into a disk error */ }
    return step;
  }

  public endSession(): FlightSession {
    if (!this.currentSession) {
      throw new Error('No active flight recording session to end');
    }

    this.currentSession.endedAt = new Date().toISOString();
    const start = new Date(this.currentSession.startedAt).getTime();
    this.currentSession.totalDurationMs = Date.now() - start;

    // Auto-save JSON and HTML replay file
    this.save();

    const session = this.currentSession;
    this.currentSession = null;
    return session;
  }

  public get active(): boolean {
    return this.currentSession !== null;
  }

  public get session(): FlightSession | null {
    return this.currentSession;
  }

  public save(customPath?: string): { jsonPath: string; htmlPath: string } {
    if (!this.currentSession) {
      throw new Error('No session to save');
    }

    if (!fs.existsSync(this.traceDir)) {
      fs.mkdirSync(this.traceDir, { recursive: true });
    }

    const baseName = customPath || path.join(this.traceDir, `${this.currentSession.id}`);
    const jsonPath = baseName.endsWith('.json') ? baseName : `${baseName}.json`;
    const htmlPath = baseName.endsWith('.html') ? baseName : `${baseName}.html`;

    const clean = this.redact ?? ((t: string) => t);
    fs.writeFileSync(jsonPath, clean(JSON.stringify(this.currentSession, null, 2)), 'utf8');
    fs.writeFileSync(htmlPath, clean(generateReplayHtml(this.currentSession)), 'utf8');

    return { jsonPath, htmlPath };
  }
}

// Frame sources for the live view and video recorder. Chrome pushes frames through CDP
// Page.startScreencast (only when something changed); the native engine has no compositor, so it is
// sampled with engine.screenshot().
import { cdpFor, type CdpSessionLike, type PageLike } from './chrome-page.js';

export interface Frame {
  data: Buffer;              // JPEG
  timestamp: number;         // ms since epoch
  width?: number;            // CSS pixels of the captured viewport, when known
  height?: number;
}

export type FrameListener = (f: Frame) => void;

export interface FrameSource {
  readonly kind: 'screencast' | 'screenshot';
  start(onFrame: FrameListener): Promise<void>;
  stop(): Promise<void>;
  // Input forwarding (Chrome only)
  input?: CdpSessionLike;
}

export class ScreencastSource implements FrameSource {
  readonly kind = 'screencast' as const;
  input?: CdpSessionLike;
  private listener: ((e: any) => void) | null = null;
  constructor(private readonly page: PageLike, private readonly opts: { quality?: number; maxWidth?: number; maxHeight?: number; everyNthFrame?: number } = {}) {}

  async start(onFrame: FrameListener): Promise<void> {
    const cdp = await cdpFor(this.page);
    this.input = cdp;
    this.listener = (e: any) => {
      // Ack first: Chrome sends the next frame only after the previous one is acknowledged
      cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
      const ts = typeof e.metadata?.timestamp === 'number' ? Math.round(e.metadata.timestamp * 1000) : Date.now();
      onFrame({ data: Buffer.from(e.data, 'base64'), timestamp: ts, width: e.metadata?.deviceWidth, height: e.metadata?.deviceHeight });
    };
    cdp.on('Page.screencastFrame', this.listener);
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.opts.quality ?? 70,
      ...(this.opts.maxWidth ? { maxWidth: this.opts.maxWidth } : {}),
      ...(this.opts.maxHeight ? { maxHeight: this.opts.maxHeight } : {}),
      everyNthFrame: this.opts.everyNthFrame ?? 1,
    });
  }

  async stop(): Promise<void> {
    const cdp = this.input;
    if (!cdp) return;
    this.input = undefined;
    await cdp.send('Page.stopScreencast').catch(() => {});
    if (this.listener) cdp.off?.('Page.screencastFrame', this.listener);
    await cdp.detach?.().catch(() => {});
  }
}

export interface ScreenshotEngine {
  screenshot(opts?: { format?: 'png' | 'jpeg'; quality?: number }): Promise<Buffer>;
  getEmulation?(): { viewport: { width: number; height: number } };
}

export class ScreenshotPollingSource implements FrameSource {
  readonly kind = 'screenshot' as const;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private readonly engine: ScreenshotEngine, private readonly opts: { intervalMs?: number; quality?: number } = {}) {}

  async start(onFrame: FrameListener): Promise<void> {
    this.running = true;
    let last: Buffer | null = null;
    const tick = async () => {
      if (!this.running) return;
      try {
        const data = await this.engine.screenshot({ format: 'jpeg', quality: this.opts.quality ?? 70 });
        // Skip identical frames, like the screencast does
        if (!last || !last.equals(data)) {
          last = data;
          const vp = this.engine.getEmulation?.().viewport;
          onFrame({ data, timestamp: Date.now(), width: vp?.width, height: vp?.height });
        }
      } catch { /* page navigating or closed: try again next tick */ }
      if (this.running) this.timer = setTimeout(tick, this.opts.intervalMs ?? 1000);
    };
    await tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

// Fans one source out to the live view and the recorder; starts it on first subscriber
export class FrameHub {
  private listeners = new Set<FrameListener>();
  private started = false;
  latest: Frame | null = null;
  constructor(readonly source: FrameSource) {}

  async subscribe(l: FrameListener): Promise<() => Promise<void>> {
    this.listeners.add(l);
    if (this.latest) l(this.latest);
    if (!this.started) {
      this.started = true;
      await this.source.start((f) => {
        this.latest = f;
        for (const x of this.listeners) { try { x(f); } catch { /* one bad consumer must not stop the others */ } }
      });
    }
    return async () => {
      this.listeners.delete(l);
      if (!this.listeners.size) await this.stop();
    };
  }

  get active(): boolean { return this.started; }

  async stop(): Promise<void> {
    this.listeners.clear();
    if (this.started) { this.started = false; await this.source.stop(); }
  }
}

// Chrome-only Phase 3 features (screencast, input forwarding, WebAuthn) need the active Playwright page.
// ChromeEngine does not expose one yet (docs/PHASE3_INTEGRATION.md, hook "getActivePage"), so this
// duck-types the accessor and lets callers pass their own provider.

// The minimal parts of Playwright's Page / CDPSession used here, so this file does not import playwright
export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, listener: (params: any) => void): unknown;
  off?(event: string, listener: (params: any) => void): unknown;
  detach?(): Promise<void>;
}
export interface PageLike {
  context(): { newCDPSession(page: any): Promise<CdpSessionLike> };
  url(): string;
  isClosed?(): boolean;
}

export type PageProvider = (engine: unknown) => PageLike | null | undefined | Promise<PageLike | null | undefined>;

export const defaultPageProvider: PageProvider = (engine: any) =>
  typeof engine?.getActivePage === 'function' ? engine.getActivePage() : null;

export async function activePage(engine: unknown, provider: PageProvider = defaultPageProvider): Promise<PageLike> {
  const page = await provider(engine);
  if (!page || typeof page.context !== 'function') {
    throw new Error('This needs the Chrome engine (start Orbis with --engine chrome); the current engine has no Chrome page');
  }
  return page;
}

export async function cdpFor(page: PageLike): Promise<CdpSessionLike> {
  return page.context().newCDPSession(page);
}

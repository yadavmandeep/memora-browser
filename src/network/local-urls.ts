// Top-level navigations to local files and browser-internal pages. An agent that can open file: URLs
// can read anything on the machine, so both engines refuse them unless NetworkOptions.allowFileUrls is set.
const LOCAL_SCHEMES = new Set(['file', 'chrome', 'chrome-extension', 'chrome-untrusted', 'view-source', 'devtools', 'edge', 'filesystem']);

export function localSchemeOf(url: string): string | null {
  const scheme = /^\s*([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  return scheme && LOCAL_SCHEMES.has(scheme) ? scheme : null;
}

export function assertNavigableUrl(url: string, allowFileUrls: boolean | undefined): void {
  if (allowFileUrls) return;
  const scheme = localSchemeOf(url);
  if (scheme) throw new Error(`Refusing to open ${scheme}: URLs (local files and browser-internal pages). Start Orbis with --allow-file-urls to allow it.`);
}

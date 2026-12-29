// Pure helpers for the Chrome engine's agent surface (emulation, downloads, waits, PDF)
import path from 'node:path';
import type { EmulationOptions } from './agent-api.js';
import { deviceTable } from './native-emulation.js';

// A device name expands into its descriptor fields; fields given explicitly in the same call win
export function expandDevice(opts: EmulationOptions): EmulationOptions {
  if (!opts.device) return opts;
  const devices = deviceTable();
  const d = devices[opts.device]
    ?? Object.entries(devices).find(([name]) => name.toLowerCase() === opts.device!.toLowerCase())?.[1];
  if (!d) {
    const needle = opts.device.toLowerCase().split(/\s+/)[0];
    const near = Object.keys(devices).filter((n) => n.toLowerCase().includes(needle) && !n.endsWith('landscape'));
    throw new Error(`Unknown device "${opts.device}".${near.length ? ` Similar: ${near.join(', ')}` : ''}`);
  }
  const { device: _ignored, ...rest } = opts;
  return {
    viewport: { ...d.viewport },
    deviceScaleFactor: d.deviceScaleFactor,
    isMobile: d.isMobile,
    hasTouch: d.hasTouch,
    userAgent: d.userAgent,
    ...stripUndefined(rest),
  };
}

export function stripUndefined<T extends object>(o: T): Partial<T> {
  const out: any = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

// url wait matcher: "/regex/flags", a glob with *, or a plain substring
export function urlMatcher(spec: string): (href: string) => boolean {
  // "/regex/flags"; a path such as "/api/data" has no valid flags and is matched as a substring
  const re = /^\/(.+)\/([dgimsuvy]*)$/s.exec(spec);
  if (re) {
    let rx: RegExp | null = null;
    try { rx = new RegExp(re[1], re[2]); } catch { /* not a regex after all */ }
    if (rx) return (u) => rx!.test(u);
  }
  if (spec.includes('*')) {
    const rx = new RegExp('^' + spec.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return (u) => rx.test(u);
  }
  return (u) => u.includes(spec);
}

// RFC 6266: filename* (RFC 5987 encoded) is preferred over filename
export function filenameFromDisposition(header: string | undefined): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]+)/i.exec(header);
  if (plain) return (plain[2] !== undefined ? plain[2].replace(/\\(.)/g, '$1') : plain[1]).trim();
  return null;
}

export function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return last || u.hostname || 'download';
  } catch {
    return 'download';
  }
}

// Names come from servers and pages: keep them inside the target directory and legal on every OS
export function safeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const clean = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return clean || 'download';
}

export function hostSlug(url: string): string {
  try {
    const h = new URL(url).hostname;
    if (h) return h.replace(/[^a-z0-9.-]/gi, '_');
  } catch { /* about:blank, data: ... */ }
  return 'page';
}

// Paper sizes in inches for CDP Page.printToPDF (page.pdf() resolves these names itself)
const PAPER: Record<string, [number, number]> = {
  letter: [8.5, 11], legal: [8.5, 14], tabloid: [11, 17], ledger: [17, 11],
  a0: [33.1, 46.8], a1: [23.4, 33.1], a2: [16.54, 23.4], a3: [11.7, 16.54], a4: [8.27, 11.7], a5: [5.83, 8.27], a6: [4.13, 5.83],
};
export function paperSize(format?: string): { paperWidth: number; paperHeight: number } {
  const p = PAPER[(format || 'letter').toLowerCase()];
  if (!p) throw new Error(`Unknown paper format "${format}" (known: ${Object.keys(PAPER).join(', ')})`);
  return { paperWidth: p[0], paperHeight: p[1] };
}

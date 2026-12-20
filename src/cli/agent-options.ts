import type { Command } from 'commander';
import type { EmulationOptions } from '../engine/agent-api.js';

// Chrome connection / profile, emulation and PII-masking flags of the MCP server
export function addAgentBrowserOptions(cmd: Command): Command {
  return cmd
    .option('--cdp-url <url>', 'Chrome engine: attach to a running Chrome over CDP (e.g. http://127.0.0.1:9222 from chrome --remote-debugging-port=9222) instead of launching one')
    .option('--chrome-profile <dir>', 'Chrome engine: use this user-data directory (persistent cookies, logins, extensions)')
    .option('--headed', 'Chrome engine: show the browser window')
    .option('--device <name>', 'Emulate a device (Playwright device name, e.g. "iPhone 15", "Pixel 7")')
    .option('--viewport <WxH>', 'Viewport size in CSS pixels, e.g. 1440x900')
    .option('--locale <locale>', 'Emulated locale (BCP 47, e.g. de-DE)')
    .option('--timezone <tz>', 'Emulated timezone (IANA, e.g. Asia/Kolkata)')
    .option('--geolocation <lat,lng>', 'Emulated geolocation "latitude,longitude[,accuracy]"')
    .option('--color-scheme <scheme>', 'Emulated prefers-color-scheme: light, dark or no-preference')
    .option('--declutter [mode]', 'Hide cookie/consent banners and blocking overlays on every page as it loads. "hide" (default) only hides them; "reject" first uses the consent platform\'s reject-all. Never accepts')
    .option('--mask-pii', 'MCP: replace emails, phone numbers, card numbers, keys and tokens in page output with [PII:TYPE:N] placeholders (restored when the agent types them back)');
}

export interface AgentBrowserOptions {
  engine: 'auto' | 'native' | 'chrome';
  chrome?: { cdpUrl?: string; userDataDir?: string; headless?: boolean };
  emulation?: EmulationOptions;
  maskPII: boolean;
  declutter?: { mode: 'hide' | 'reject' } | null;
}

// Parsed commander options -> engine choice, Chrome options, emulation and masking. Pure; throws on bad input.
export function parseAgentBrowserOptions(opts: any): AgentBrowserOptions {
  let engine = (opts.engine || 'auto') as string;
  if (engine !== 'auto' && engine !== 'native' && engine !== 'chrome') throw new Error(`Invalid --engine "${engine}": use auto, native or chrome`);

  const chrome: NonNullable<AgentBrowserOptions['chrome']> = {};
  if (opts.cdpUrl !== undefined) {
    let u: URL;
    try {
      u = new URL(String(opts.cdpUrl));
    } catch {
      throw new Error(`Invalid --cdp-url "${opts.cdpUrl}": expected a URL like http://127.0.0.1:9222 or ws://127.0.0.1:9222/devtools/browser/<id>`);
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) throw new Error(`Invalid --cdp-url "${opts.cdpUrl}": use an http(s):// or ws(s):// URL`);
    chrome.cdpUrl = String(opts.cdpUrl);
  }
  if (opts.chromeProfile !== undefined) {
    if (!String(opts.chromeProfile).trim()) throw new Error('--chrome-profile needs a directory');
    chrome.userDataDir = String(opts.chromeProfile);
  }
  if (opts.headed) chrome.headless = false;
  if (chrome.cdpUrl && chrome.userDataDir) throw new Error('--cdp-url attaches to a Chrome that already has its profile; drop --chrome-profile');
  const wantsChrome = Object.keys(chrome).length > 0;
  if (wantsChrome) {
    const flag = chrome.cdpUrl ? '--cdp-url' : chrome.userDataDir ? '--chrome-profile' : '--headed';
    if (engine === 'native') throw new Error(`${flag} needs the Chrome engine; drop --engine native`);
    engine = 'chrome';
  }

  const emulation: EmulationOptions = {};
  if (opts.device !== undefined) emulation.device = String(opts.device);
  if (opts.viewport !== undefined) {
    const m = /^\s*(\d+)\s*[xX×]\s*(\d+)\s*$/.exec(String(opts.viewport));
    if (!m || +m[1] <= 0 || +m[2] <= 0) throw new Error(`Invalid --viewport "${opts.viewport}": expected WIDTHxHEIGHT, e.g. 1440x900`);
    emulation.viewport = { width: +m[1], height: +m[2] };
  }
  if (opts.locale !== undefined) emulation.locale = String(opts.locale);
  if (opts.timezone !== undefined) {
    const tz = String(opts.timezone);
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      throw new Error(`Invalid --timezone "${tz}": expected an IANA timezone, e.g. Europe/Berlin`);
    }
    emulation.timezoneId = tz;
  }
  if (opts.geolocation !== undefined) {
    const parts = String(opts.geolocation).split(',').map((p) => p.trim());
    const [lat, lng, acc] = parts.map(Number);
    const bad = parts.length < 2 || parts.length > 3 || parts.some((p) => p === '' || !Number.isFinite(Number(p)))
      || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (acc !== undefined && acc < 0);
    if (bad) throw new Error(`Invalid --geolocation "${opts.geolocation}": expected "latitude,longitude[,accuracy]", e.g. 28.61,77.21`);
    emulation.geolocation = { latitude: lat, longitude: lng, ...(acc !== undefined ? { accuracy: acc } : {}) };
  }
  if (opts.colorScheme !== undefined) {
    if (!['light', 'dark', 'no-preference'].includes(opts.colorScheme)) throw new Error(`Invalid --color-scheme "${opts.colorScheme}": use light, dark or no-preference`);
    emulation.colorScheme = opts.colorScheme;
  }

  return {
    engine: engine as AgentBrowserOptions['engine'],
    ...(wantsChrome ? { chrome } : {}),
    ...(Object.keys(emulation).length ? { emulation } : {}),
    maskPII: !!opts.maskPii,
    ...(opts.declutter !== undefined && opts.declutter !== false ? { declutter: { mode: parseDeclutter(opts.declutter) } } : {}),
  };
}

function parseDeclutter(v: unknown): 'hide' | 'reject' {
  if (v === true || v === 'hide') return 'hide';
  if (v === 'reject') return 'reject';
  throw new Error(`Invalid --declutter "${v}": use hide or reject`);
}

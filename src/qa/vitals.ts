// Web Vitals measured in the page (Chrome engine): a lab measurement of this one load in this browser,
// not field data from real users. Thresholds are Google's published "good" / "poor" boundaries.

export interface VitalResult {
  name: string;
  value: number | null;   // ms, or unitless for CLS
  unit: 'ms' | '';
  rating: 'good' | 'needs improvement' | 'poor' | 'n/a';
  note?: string;
}

export const THRESHOLDS: Record<string, [number, number]> = {
  LCP: [2500, 4000],
  INP: [200, 500],
  CLS: [0.1, 0.25],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
};

export function rate(name: string, value: number | null): VitalResult['rating'] {
  if (value === null || !THRESHOLDS[name]) return 'n/a';
  const [good, poor] = THRESHOLDS[name];
  return value <= good ? 'good' : value <= poor ? 'needs improvement' : 'poor';
}

// Reads buffered performance entries; waits `settleMs` so late LCP / layout-shift entries arrive.
// CLS uses the session-window definition (gaps under 1 s, windows up to 5 s, largest window wins).
// INP is the slowest interaction seen (an approximation of the 98th percentile for few interactions).
export function vitalsScript(settleMs: number): string {
  return `(async () => {
  await new Promise((r) => setTimeout(r, ${Math.max(0, Math.min(10000, Math.floor(settleMs)))}));
  const take = (type, opts = {}) => new Promise((resolve) => {
    const list = [];
    try {
      const po = new PerformanceObserver((l) => list.push(...l.getEntries()));
      po.observe({ type, buffered: true, ...opts });
      setTimeout(() => { try { list.push(...po.takeRecords()); po.disconnect(); } catch {} resolve(list); }, 50);
    } catch { resolve(list); }
  });
  const nav = performance.getEntriesByType('navigation')[0];
  const paints = performance.getEntriesByType('paint');
  const fcp = paints.find((p) => p.name === 'first-contentful-paint');
  const lcpEntries = await take('largest-contentful-paint');
  const shifts = (await take('layout-shift')).filter((e) => !e.hadRecentInput);
  let cls = 0, win = 0, winStart = 0, prev = 0;
  for (const s of shifts) {
    if (win && (s.startTime - prev > 1000 || s.startTime - winStart > 5000)) { cls = Math.max(cls, win); win = 0; }
    if (!win) winStart = s.startTime;
    win += s.value; prev = s.startTime;
  }
  cls = Math.max(cls, win);
  const events = (await take('event', { durationThreshold: 16 })).filter((e) => e.interactionId);
  const byInteraction = new Map();
  for (const e of events) byInteraction.set(e.interactionId, Math.max(byInteraction.get(e.interactionId) || 0, e.duration));
  const lcp = lcpEntries[lcpEntries.length - 1];
  const lcpEl = lcp && lcp.element ? lcp.element.tagName.toLowerCase() + (lcp.element.id ? '#' + lcp.element.id : '') : null;
  return {
    url: location.href,
    ttfb: nav ? Math.max(0, nav.responseStart - nav.startTime) : null,
    fcp: fcp ? fcp.startTime : null,
    lcp: lcp ? lcp.startTime : null,
    lcpElement: lcpEl,
    cls: Math.round(cls * 10000) / 10000,
    shiftCount: shifts.length,
    inp: byInteraction.size ? Math.max(...byInteraction.values()) : null,
    interactions: byInteraction.size,
    domContentLoaded: nav ? nav.domContentLoadedEventEnd - nav.startTime : null,
    load: nav && nav.loadEventEnd ? nav.loadEventEnd - nav.startTime : null,
    transferKb: nav ? Math.round(nav.transferSize / 1024) : null,
  };
})()`;
}

export function formatVitals(m: any): string {
  const rows: VitalResult[] = [
    { name: 'LCP', value: m.lcp, unit: 'ms', rating: rate('LCP', m.lcp), note: m.lcpElement ? `largest element: <${m.lcpElement}>` : m.lcp === null ? 'no LCP entry (the page painted no large content yet)' : undefined },
    { name: 'CLS', value: m.cls, unit: '', rating: rate('CLS', m.cls), note: `${m.shiftCount} layout shift(s) without recent input` },
    { name: 'INP', value: m.inp, unit: 'ms', rating: rate('INP', m.inp), note: m.interactions ? `slowest of ${m.interactions} interaction(s)` : 'no interactions yet: click or type on the page first, then measure again' },
    { name: 'FCP', value: m.fcp, unit: 'ms', rating: rate('FCP', m.fcp) },
    { name: 'TTFB', value: m.ttfb, unit: 'ms', rating: rate('TTFB', m.ttfb) },
  ];
  const fmt = (r: VitalResult) => r.value === null ? 'n/a' : r.unit === 'ms' ? `${Math.round(r.value)} ms` : String(r.value);
  return [
    `Web Vitals for ${m.url}`,
    ...rows.map((r) => `  ${r.name.padEnd(5)} ${fmt(r).padStart(9)}  ${r.rating}${r.note ? `  (${r.note})` : ''}`),
    `  DOMContentLoaded ${m.domContentLoaded === null ? 'n/a' : Math.round(m.domContentLoaded) + ' ms'}, load ${m.load === null ? 'n/a' : Math.round(m.load) + ' ms'}, document transfer ${m.transferKb ?? 'n/a'} KB`,
    'Lab measurement of this load in this browser (no throttling), not field data from real users. Thresholds: LCP ≤2.5 s, INP ≤200 ms, CLS ≤0.1 good.',
  ].join('\n');
}

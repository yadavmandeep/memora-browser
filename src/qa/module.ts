import fs from 'node:fs';
import path from 'node:path';
import type { ToolModule, ToolContext } from '../mcp/tool-module.js';
import { resolveOutputDir } from '../engine/output-paths.js';
import { auditHtml, contrastScript, A11yFinding } from './a11y.js';
import { vitalsScript, formatVitals } from './vitals.js';
import { decodePNG, encodePNG } from './png.js';
import { diffImages } from './visual.js';

// QA tools: accessibility audit, Web Vitals and screenshot pixel-diff, as one MCP tool module (so every
// call goes through the server's firewall, audit log and output handling).

const NAME_RE = /^[A-Za-z0-9_-]{1,60}$/;

function isChrome(ctx: ToolContext): boolean {
  return typeof (ctx.engine as any).getActivePage === 'function';
}

function visualDir(): string {
  return resolveOutputDir(undefined, 'visual');
}

function baselineName(args: any): string {
  const name = String(args?.name ?? '');
  if (!NAME_RE.test(name)) throw new Error('"name" is required: 1-60 letters, digits, "-" or "_"');
  return name;
}

async function screenshot(ctx: ToolContext, args: any): Promise<Buffer> {
  const engine = ctx.engine as any;
  if (typeof engine.screenshot !== 'function') throw new Error('Screenshots are not supported by this engine.');
  return engine.screenshot({ format: 'png', ...(args.fullPage ? { fullPage: true } : {}), ...(args.actionId ? { target: String(args.actionId) } : {}) });
}

function formatA11y(url: string, findings: A11yFinding[], checked: Record<string, number>, contrast: any, contrastNote: string): string {
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const f of findings) counts[f.impact]++;
  const lines = [
    `Accessibility audit of ${url}`,
    `${findings.length + (contrast?.failures?.length || 0)} issue(s): critical ${counts.critical}, serious ${counts.serious + (contrast?.failures?.length || 0)}, moderate ${counts.moderate}, minor ${counts.minor}`,
    `Rules checked: ${Object.keys(checked).sort().join(', ')}${contrast ? ', color-contrast' : ''}`,
    '',
  ];
  for (const f of findings) lines.push(`[${f.impact}] ${f.rule} (WCAG ${f.wcag}): ${f.message}\n    ${f.element}  at ${f.path}`);
  if (contrast) {
    for (const c of contrast.failures) {
      lines.push(`[serious] color-contrast (WCAG 1.4.3): ratio ${c.ratio}:1, needs ${c.need}:1${c.large ? ' (large text)' : ''}: "${c.text}" (${c.color} on ${c.background})\n    ${c.element}  at ${c.path}`);
    }
    lines.push(`Contrast: ${contrast.checked} text element(s) measured, ${contrast.unknown} over images or gradients not measured.`);
  } else {
    lines.push(`Contrast: ${contrastNote}`);
  }
  lines.push('', 'Automated checks find only part of the barriers people meet. Also test with a keyboard and a screen reader.');
  return lines.join('\n');
}

export function buildQAModule(): ToolModule {
  return {
    name: 'qa',
    tools: [
      {
        name: 'memora_a11y',
        description: 'Accessibility audit of the current page: missing alt text, unlabelled form fields, nameless buttons and links, missing page language and title, heading order, invalid ARIA roles and references, focusable content inside aria-hidden, positive tabindex, zoom-blocking viewport, duplicate ids, and (Chrome engine) text colour contrast. Each issue has its WCAG criterion, impact and element.',
        inputSchema: {
          type: 'object',
          properties: {
            contrast: { type: 'boolean', description: 'Measure text colour contrast (Chrome engine only; default true)' },
            maxFindings: { type: 'number', description: 'Most issues to list (default 100)' },
          },
        },
      },
      {
        name: 'memora_vitals',
        description: 'Web Vitals of the current page load (Chrome engine): LCP, CLS, INP (after you interact), FCP and TTFB, each rated good / needs improvement / poor, plus load timings. A lab measurement of this load, not field data.',
        inputSchema: {
          type: 'object',
          properties: {
            settleMs: { type: 'number', description: 'Wait this long before reading, so late paints and layout shifts count (default 1000, max 10000)' },
          },
        },
      },
      {
        name: 'memora_visual',
        description: 'Visual regression check. "baseline" saves a screenshot of the page (or element) as the named baseline; "compare" takes a new screenshot and reports how many pixels changed and where, saving <name>.current.png and a <name>.diff.png (changes in red) in the output folder\'s visual/ directory; "list" and "delete" manage baselines.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['baseline', 'compare', 'list', 'delete'] },
            name: { type: 'string', description: 'Baseline name (letters, digits, - and _)' },
            fullPage: { type: 'boolean', description: 'Whole page instead of the viewport' },
            actionId: { type: 'string', description: 'Only this element (@ref or CSS selector)' },
            threshold: { type: 'number', description: 'Colour distance 0..1 above which a pixel counts as changed (default 0.1)' },
            maxDiffPercent: { type: 'number', description: 'compare passes when at most this percentage of pixels changed (default 0)' },
          },
          required: ['action'],
        },
      },
    ],

    classify(tool, args) {
      if (tool === 'memora_visual' && (args?.action === 'baseline' || args?.action === 'delete')) return { capability: 'session' };
      return { capability: 'read' };
    },

    returnsPageContent(tool) {
      // Element markup, text excerpts and URLs come from the page
      return tool === 'memora_a11y' || tool === 'memora_vitals';
    },

    async call(tool, args, ctx) {
      args = args || {};
      const url = await ctx.currentUrl().catch(() => '') || 'the current page';
      switch (tool) {
        case 'memora_a11y': {
          const html = await ctx.engine.html();
          const max = Math.max(1, Math.min(500, Number(args.maxFindings) || 100));
          const { findings, checked } = auditHtml(html, { maxFindings: max });
          let contrast: any = null;
          let note = 'not measured (needs the Chrome engine: computed colours).';
          if (args.contrast === false) note = 'not measured (contrast: false).';
          else if (isChrome(ctx)) {
            try {
              contrast = await ctx.engine.evaluate(contrastScript);
              if (!contrast || !Array.isArray(contrast.failures)) { note = 'measurement failed.'; contrast = null; }
            } catch (e: any) {
              note = `measurement failed: ${e?.message || e}`;
            }
          }
          return formatA11y(url, findings, checked, contrast, note);
        }
        case 'memora_vitals': {
          if (!isChrome(ctx)) {
            return 'Web Vitals need the Chrome engine: the native engine does not paint, so there is no LCP, CLS, FCP or INP to measure. Switch with memora_engine (action "use", engine "chrome") or start Orbis with --engine chrome, then load the page again.';
          }
          const m = await ctx.engine.evaluate(vitalsScript(Number.isFinite(Number(args.settleMs)) ? Number(args.settleMs) : 1000));
          if (!m || typeof m !== 'object' || m.error) throw new Error(`Could not read performance entries: ${m?.error || 'no result'}`);
          return formatVitals(m);
        }
        case 'memora_visual': {
          const dir = visualDir();
          if (args.action === 'list') {
            const names = fs.readdirSync(dir).filter((f) => f.endsWith('.png') && !/\.(current|diff)\.png$/.test(f)).map((f) => f.slice(0, -4)).sort();
            return names.length ? `Baselines in ${dir}:\n${names.map((n) => `  ${n}`).join('\n')}` : `No baselines in ${dir}`;
          }
          const name = baselineName(args);
          const file = path.join(dir, `${name}.png`);
          if (args.action === 'delete') {
            let removed = 0;
            for (const f of [file, path.join(dir, `${name}.current.png`), path.join(dir, `${name}.diff.png`)]) {
              if (fs.existsSync(f)) { fs.unlinkSync(f); removed++; }
            }
            return removed ? `Deleted baseline "${name}"` : `No baseline named "${name}"`;
          }
          if (args.action === 'baseline') {
            const png = await screenshot(ctx, args);
            const img = decodePNG(png);
            fs.writeFileSync(file, png);
            return `Saved baseline "${name}" (${img.width}x${img.height}) of ${url} to ${file}`;
          }
          if (args.action === 'compare') {
            if (!fs.existsSync(file)) throw new Error(`No baseline named "${name}": save one first with action "baseline"`);
            const threshold = args.threshold === undefined ? 0.1 : Number(args.threshold);
            if (!(threshold >= 0 && threshold <= 1)) throw new Error('"threshold" must be between 0 and 1');
            const allowed = args.maxDiffPercent === undefined ? 0 : Number(args.maxDiffPercent);
            if (!(allowed >= 0 && allowed <= 100)) throw new Error('"maxDiffPercent" must be between 0 and 100');
            const base = decodePNG(fs.readFileSync(file));
            const png = await screenshot(ctx, args);
            const cur = decodePNG(png);
            const currentFile = path.join(dir, `${name}.current.png`);
            fs.writeFileSync(currentFile, png);
            const r = diffImages(base, cur, threshold);
            if (!r.sameSize) {
              return `FAIL "${name}": size changed from ${base.width}x${base.height} to ${cur.width}x${cur.height} (page height or viewport differs). Current screenshot: ${currentFile}`;
            }
            const diffFile = path.join(dir, `${name}.diff.png`);
            fs.writeFileSync(diffFile, encodePNG(r.diff!));
            const pass = r.percent <= allowed;
            return [
              `${pass ? 'PASS' : 'FAIL'} "${name}": ${r.changed} of ${r.total} pixels changed (${r.percent}%, allowed ${allowed}%) at threshold ${threshold}`,
              r.box ? `Changed area: x ${r.box.x}, y ${r.box.y}, ${r.box.width}x${r.box.height} px` : 'No changed pixels.',
              `Current: ${currentFile}`,
              `Diff (changes in red): ${diffFile}`,
            ].join('\n');
          }
          throw new Error('"action" must be baseline, compare, list or delete');
        }
        default:
          throw new Error(`Unknown QA tool ${tool}`);
      }
    },
  };
}

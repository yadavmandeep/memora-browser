import type { ToolModule } from '../mcp/tool-module.js';
import { DeclutterConfig, DeclutterMode, DeclutterReport, declutterCall, declutterInitScript } from './script.js';

// memora_declutter, and (with `auto`) the init script that declutters every page as it loads.

export function parseDeclutterMode(v: unknown): DeclutterMode {
  if (v === true || v === undefined || v === 'hide') return 'hide';
  if (v === 'reject') return 'reject';
  throw new Error(`Invalid declutter mode "${v}": use hide or reject`);
}

function describe(r: DeclutterReport): string {
  if (!r.hidden.length && !r.rejected.length) return 'Nothing to declutter: no consent banner or blocking overlay found.';
  const lines = [`Hid ${r.hidden.length} element(s):`];
  for (const h of r.hidden) lines.push(`  ${h.reason}: <${h.tag}${h.id ? ` id="${h.id}"` : ''}${h.className ? ` class="${h.className}"` : ''}>`);
  if (r.rejected.length) lines.push(`Rejected all optional cookies through the platform's own API: ${r.rejected.join(', ')}`);
  if (r.scrollUnlocked) lines.push('Page scrolling, locked by the popup, was restored.');
  lines.push(r.rejected.length ? 'Nothing was accepted.' : 'Nothing was accepted or rejected: the banners are only hidden, so no consent choice was recorded.');
  return lines.join('\n');
}

export function buildDeclutterModule(auto?: DeclutterConfig | null): ToolModule {
  return {
    name: 'declutter',
    tools: [{
      name: 'memora_declutter',
      description: 'Hide cookie/consent banners and overlays that block the page (newsletter popups, interstitials, full-width notice bars), and restore scrolling they locked. Never accepts cookies: mode "hide" only hides banners; mode "reject" first uses the consent platform\'s own reject-all where it has one. Navigation bars, headers and login dialogs are left alone. Returns what was hidden; take a new snapshot afterwards.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['hide', 'reject'], description: 'hide (default) or reject' },
          structural: { type: 'boolean', description: 'Also hide overlays found by layout, not only known consent platforms (default true)' },
        },
      },
    }],
    initScripts: auto ? [declutterInitScript(auto)] : [],

    // Hiding page elements (and, in reject mode, calling the page's consent API) is an interaction
    classify: () => ({ capability: 'interact' }),
    changesPage: () => true,
    // Ids and class names in the report come from the page
    returnsPageContent: () => true,

    async call(_tool, args, ctx) {
      const mode = parseDeclutterMode(args?.mode);
      const r = await ctx.engine.evaluate(declutterCall({ mode, structural: args?.structural !== false })) as DeclutterReport;
      if (!r || !Array.isArray(r.hidden)) throw new Error('Declutter did not run on this page');
      let earlier = '';
      if (auto) {
        const log = await ctx.engine.evaluate('JSON.stringify(window.__orbisDeclutterLog || [])').catch(() => '[]');
        let n = 0;
        try { n = (JSON.parse(String(log)) as DeclutterReport[]).reduce((s, x) => s + x.hidden.length, 0); } catch { /* none */ }
        if (n) earlier = `\n(Auto-declutter had already hidden ${n} element(s) on this page as it loaded.)`;
      }
      return describe(r) + earlier;
    },
  };
}

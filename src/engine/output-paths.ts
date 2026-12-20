// Where agent-requested files (downloads, PDFs) may be written. Paths come from the agent, and the
// agent's instructions can come from a hostile page, so a write must stay inside the output root and
// never replace an existing file.
import * as fs from 'node:fs';
import * as path from 'node:path';

// Default <cwd>/.orbis; ORBIS_OUTPUT_DIR moves it (the person running Orbis decides, not the agent)
export function outputRoot(): string {
  return path.resolve(process.env.ORBIS_OUTPUT_DIR || path.join(process.cwd(), '.orbis'));
}

function realOrSelf(p: string): string {
  // Resolve symlinks of the deepest existing ancestor so a link inside the root can't point outside it
  let cur = p;
  const rest: string[] = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  let real = cur;
  try { real = fs.realpathSync.native(cur); } catch { /* keep as is */ }
  return path.join(real, ...rest);
}

function isInside(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Resolves an agent-supplied directory (relative paths are relative to the output root). Throws when it
// escapes the root.
export function resolveOutputDir(dir: string | undefined, defaultSub: string): string {
  const root = outputRoot();
  const target = dir ? path.resolve(root, dir) : path.join(root, defaultSub);
  const realRoot = realOrSelf(root);
  if (!isInside(realOrSelf(target), realRoot)) {
    throw new Error(`Refusing to write outside the output folder ${root} (got ${dir}). Set ORBIS_OUTPUT_DIR to change it.`);
  }
  fs.mkdirSync(target, { recursive: true });
  return target;
}

// Resolves an agent-supplied file path inside the output root, forcing the extension and picking a
// free name (" (1)", " (2)", ...) instead of overwriting.
export function resolveOutputFile(file: string | undefined, defaultSub: string, defaultName: string, ext: string): string {
  const wanted = file || path.join(defaultSub, defaultName);
  const dir = resolveOutputDir(path.dirname(wanted) === '.' ? defaultSub : path.dirname(wanted), defaultSub);
  let base = path.basename(wanted);
  if (path.extname(base).toLowerCase() !== ext) base += ext;
  return freePath(dir, base);
}

export function freePath(dir: string, filename: string): string {
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i === 0 ? filename : `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

// Writes without ever replacing an existing file (another process may create the name in between)
export function writeNew(file: string, data: Uint8Array): string {
  for (let target = file; ;) {
    try {
      fs.writeFileSync(target, data, { flag: 'wx' });
      return target;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      target = freePath(path.dirname(file), path.basename(file));
    }
  }
}

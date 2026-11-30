import fs from 'node:fs/promises';
import path from 'node:path';

// What setInputFiles accepts: a local path, an in-memory payload (Playwright shape), or a list of them
export interface FilePayload {
  name: string;
  mimeType?: string;
  buffer: Uint8Array | ArrayBuffer | string;
  lastModified?: number;
}
export type InputFiles = string | FilePayload | Array<string | FilePayload>;

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain', '.csv': 'text/csv', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.xml': 'application/xml',
  '.md': 'text/markdown', '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeTypeFor(fileName: string): string {
  return MIME_BY_EXT[path.extname(fileName).toLowerCase()] || 'application/octet-stream';
}

// Reads paths from disk and wraps payloads: WHATWG File objects, as page JS and FormData expect
export async function toFiles(files: InputFiles): Promise<File[]> {
  const list = Array.isArray(files) ? files : [files];
  const out: File[] = [];
  for (const f of list) {
    if (typeof f === 'string') {
      const abs = path.resolve(f);
      const [data, stat] = await Promise.all([fs.readFile(abs), fs.stat(abs)]);
      out.push(new File([data], path.basename(abs), { type: mimeTypeFor(abs), lastModified: stat.mtimeMs }));
    } else if (f && typeof f === 'object' && typeof f.name === 'string') {
      const buf = typeof f.buffer === 'string' ? Buffer.from(f.buffer, 'base64') : f.buffer;
      out.push(new File([buf as any], f.name, { type: f.mimeType || mimeTypeFor(f.name), lastModified: f.lastModified ?? Date.now() }));
    } else {
      throw new Error('setInputFiles: each file must be a path or { name, mimeType, buffer }');
    }
  }
  return out;
}

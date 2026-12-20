import { RGBAImage } from './png.js';

// Pixel comparison for visual regression checks. A pixel differs when its colour distance (weighted
// RGB, alpha blended over white, 0..1) is above `threshold`. The diff image shows changed pixels in
// red over a faded copy of the current screenshot.

export interface DiffResult {
  sameSize: boolean;
  width: number;
  height: number;
  changed: number;
  total: number;
  percent: number;
  box: { x: number; y: number; width: number; height: number } | null;
  diff: RGBAImage | null;
}

const MAX_DIST = Math.sqrt(0.299 * 255 ** 2 + 0.587 * 255 ** 2 + 0.114 * 255 ** 2);

function over(c: number, a: number): number {
  return 255 + ((c - 255) * a) / 255;
}

export function diffImages(base: RGBAImage, cur: RGBAImage, threshold = 0.1): DiffResult {
  if (base.width !== cur.width || base.height !== cur.height) {
    return { sameSize: false, width: cur.width, height: cur.height, changed: 0, total: cur.width * cur.height, percent: 100, box: null, diff: null };
  }
  const { width, height } = cur;
  const out = Buffer.alloc(width * height * 4);
  let changed = 0;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const r1 = over(base.data[o], base.data[o + 3]), g1 = over(base.data[o + 1], base.data[o + 3]), b1 = over(base.data[o + 2], base.data[o + 3]);
      const r2 = over(cur.data[o], cur.data[o + 3]), g2 = over(cur.data[o + 1], cur.data[o + 3]), b2 = over(cur.data[o + 2], cur.data[o + 3]);
      const d = Math.sqrt(0.299 * (r1 - r2) ** 2 + 0.587 * (g1 - g2) ** 2 + 0.114 * (b1 - b2) ** 2) / MAX_DIST;
      if (d > threshold) {
        changed++;
        out[o] = 255; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 255;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      } else {
        const grey = Math.round(255 - (255 - (0.299 * r2 + 0.587 * g2 + 0.114 * b2)) * 0.25);
        out[o] = out[o + 1] = out[o + 2] = grey; out[o + 3] = 255;
      }
    }
  }
  const total = width * height;
  return {
    sameSize: true, width, height, changed, total,
    percent: total ? Math.round((changed / total) * 1e6) / 1e4 : 0,
    box: maxX >= 0 ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
    diff: { width, height, data: out },
  };
}

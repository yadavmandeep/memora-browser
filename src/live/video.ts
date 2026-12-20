// Session video: every frame from the hub is saved as a JPEG with its timestamp; on stop the frames are
// encoded to MP4 with ffmpeg when it is on PATH, otherwise (or if encoding fails) a self-contained HTML
// replay is written. All files go under the output root (<root>/video/<recording>/).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { freePath, resolveOutputDir, writeNew } from '../engine/output-paths.js';
import type { Frame, FrameHub } from './frames.js';

export interface RecordingResult {
  dir: string;
  frames: number;
  durationMs: number;
  video?: string;         // MP4, when ffmpeg was available
  replay?: string;        // HTML replay, when it was not
  encoder: 'ffmpeg' | 'html';
  ffmpegError?: string;
}

export function findFfmpeg(): string | null {
  const bin = process.env.ORBIS_FFMPEG || 'ffmpeg';
  try {
    const r = spawnSync(bin, ['-version'], { windowsHide: true, timeout: 10000 });
    return r.status === 0 ? bin : null;
  } catch { return null; }
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

export class VideoRecorder {
  private frames: Array<{ file: string; t: number }> = [];
  private unsubscribe: (() => Promise<void>) | null = null;
  private started = 0;
  dir = '';

  constructor(private readonly hub: FrameHub, private readonly opts: { name?: string; ffmpeg?: string | null | false } = {}) {}

  get recording(): boolean { return !!this.unsubscribe; }
  get frameCount(): number { return this.frames.length; }

  async start(): Promise<string> {
    if (this.unsubscribe) return this.dir;
    const base = resolveOutputDir(undefined, 'video');
    const name = (this.opts.name || `recording-${stamp()}`).replace(/[^A-Za-z0-9._-]/g, '_');
    this.dir = freePath(base, name);
    fs.mkdirSync(this.dir, { recursive: true });
    this.frames = [];
    this.started = Date.now();
    this.unsubscribe = await this.hub.subscribe((f) => this.save(f));
    return this.dir;
  }

  private save(f: Frame): void {
    const file = writeNew(path.join(this.dir, `frame-${String(this.frames.length).padStart(6, '0')}.jpg`), f.data);
    this.frames.push({ file, t: f.timestamp });
  }

  async stop(): Promise<RecordingResult> {
    if (!this.unsubscribe) throw new Error('Not recording');
    await this.unsubscribe();
    this.unsubscribe = null;
    const end = Date.now();
    // Hold the last frame until the moment recording stopped
    const durationMs = this.frames.length ? Math.max(0, end - this.frames[0].t) : 0;
    const result: RecordingResult = { dir: this.dir, frames: this.frames.length, durationMs, encoder: 'html' };
    if (!this.frames.length) return result;

    const ffmpeg = this.opts.ffmpeg === false ? null : this.opts.ffmpeg ?? findFfmpeg();
    if (ffmpeg) {
      try {
        result.video = await this.encode(ffmpeg, end);
        result.encoder = 'ffmpeg';
        return result;
      } catch (e: any) {
        result.ffmpegError = String(e?.message || e).slice(-500);
      }
    }
    result.replay = this.writeReplay(end);
    return result;
  }

  private encode(ffmpeg: string, end: number): Promise<string> {
    // ffconcat with per-frame durations keeps real timing (frames arrive only when the page changes)
    const lines = ['ffconcat version 1.0'];
    this.frames.forEach((f, i) => {
      const next = i + 1 < this.frames.length ? this.frames[i + 1].t : end;
      lines.push(`file '${path.basename(f.file)}'`, `duration ${Math.max(0.001, (next - f.t) / 1000).toFixed(3)}`);
    });
    lines.push(`file '${path.basename(this.frames[this.frames.length - 1].file)}'`);
    const list = writeNew(path.join(this.dir, 'frames.ffconcat'), Buffer.from(lines.join('\n') + '\n'));
    const out = freePath(this.dir, 'video.mp4');
    return new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-n', '-f', 'concat', '-safe', '0', '-i', list,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-fps_mode', 'vfr', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-movflags', '+faststart', out],
      { windowsHide: true, cwd: this.dir });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 && fs.existsSync(out) ? resolve(out) : reject(new Error(err || `ffmpeg exited ${code}`))));
    });
  }

  private writeReplay(end: number): string {
    const frames = this.frames.map((f) => ({ t: f.t - this.frames[0].t, src: `data:image/jpeg;base64,${fs.readFileSync(f.file).toString('base64')}` }));
    const total = end - this.frames[0].t;
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Orbis recording</title>
<style>body{margin:0;background:#111;color:#ddd;font:13px system-ui,sans-serif}img{display:block;max-width:100vw;max-height:calc(100vh - 40px);margin:0 auto}
.bar{display:flex;gap:8px;align-items:center;padding:6px 10px}input[type=range]{flex:1}</style></head><body>
<div class="bar"><button id="play">Pause</button><input id="seek" type="range" min="0" max="${total}" value="0"><span id="time"></span></div>
<img id="v" alt="recording">
<script>
const F = ${JSON.stringify(frames)}; const total = ${total};
const img = document.getElementById('v'), seek = document.getElementById('seek'), time = document.getElementById('time'), btn = document.getElementById('play');
let pos = 0, playing = true, last = performance.now();
function show(t) { let i = 0; while (i + 1 < F.length && F[i + 1].t <= t) i++; if (img.dataset.i !== String(i)) { img.src = F[i].src; img.dataset.i = i; } seek.value = t; time.textContent = (t / 1000).toFixed(1) + ' / ' + (total / 1000).toFixed(1) + ' s'; }
function loop(now) { if (playing) { pos += now - last; if (pos >= total) { pos = total; playing = false; btn.textContent = 'Play'; } show(pos); } last = now; requestAnimationFrame(loop); }
btn.onclick = () => { if (!playing && pos >= total) pos = 0; playing = !playing; btn.textContent = playing ? 'Pause' : 'Play'; };
seek.oninput = () => { pos = Number(seek.value); show(pos); };
show(0); requestAnimationFrame(loop);
</script></body></html>`;
    return writeNew(freePath(this.dir, 'replay.html'), Buffer.from(html, 'utf8'));
  }
}

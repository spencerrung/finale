import type { Finale } from './lib/wasm';
import type { FireworksSim } from '../wasm/pkg/finale_wasm';
import { f32View } from './lib/memory';
import { Hud } from './lib/hud';
import { runWhenVisible } from './lib/lifecycle';
import { createRenderer, create2dRenderer, type Renderer } from './renderer';

const MAX_PARTICLES = 30_000;
const MAX_PARTICLES_2D = 5_000;
const WATER_FRAC = 0.78;
const DPR_CAP = 1.5;

// burst kinds (must match wasm/src/fireworks.rs)
const PEONY = 0;
const RING = 1;
const WILLOW = 2;
const PALM = 3;
const CROSSETTE = 4;
const STROBE = 5;
const SHAPE = 6;

const RANDOM_KINDS = [PEONY, PEONY, PEONY, RING, WILLOW, PALM, CROSSETTE, STROBE];
const PALETTE_COUNT = 5;

// ---- shape sampling: glyphs and outlines -> normalized [-1,1] point sets ----

function sampleText(text: string): Float32Array {
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 280;
  const ctx = c.getContext('2d')!;
  const font = (px: number) => `700 ${px}px "Space Grotesk", system-ui, sans-serif`;
  ctx.font = font(190);
  const measured = ctx.measureText(text).width;
  if (measured > 560) ctx.font = font(Math.floor((190 * 560) / measured));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  ctx.fillText(text, c.width / 2, c.height / 2);
  const img = ctx.getImageData(0, 0, c.width, c.height).data;

  const pts: number[] = [];
  for (let step = 6; step <= 12; step += 2) {
    pts.length = 0;
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (let y = 0; y < c.height; y += step) {
      for (let x = 0; x < c.width; x += step) {
        if (img[(y * c.width + x) * 4 + 3] > 128) {
          pts.push(x, y);
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (pts.length / 2 <= 520) {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const half = Math.max(maxX - minX, maxY - minY) / 2 || 1;
      const out = new Float32Array(pts.length);
      for (let i = 0; i < pts.length; i += 2) {
        out[i] = (pts[i] - cx) / half;
        out[i + 1] = (pts[i + 1] - cy) / half;
      }
      return out;
    }
  }
  return new Float32Array(0);
}

/** Old Glory as a point cloud with per-star colors and a cloth ripple. */
function sampleFlag(): { points: Float32Array; colors: Float32Array } {
  const RED = [1.0, 0.29, 0.31];
  const WHITE = [0.96, 0.97, 1.0];
  const BLUE = [0.25, 0.44, 0.98];
  const pts: number[] = [];
  const cols: number[] = [];
  const STRIPES = 13;
  const W = 2.0;
  const H = 1.06;
  const COLUMNS = 34;
  const wave = (x: number) => Math.sin(x * 2.6) * 0.055;

  for (let row = 0; row < STRIPES; row++) {
    const y = -H / 2 + (row + 0.5) * (H / STRIPES);
    const stripe = row % 2 === 0 ? RED : WHITE;
    for (let ci = 0; ci < COLUMNS; ci++) {
      const x = -1 + (ci + 0.5) * (W / COLUMNS);
      const inCanton = row < 7 && x < -0.2;
      pts.push(x, y + wave(x));
      cols.push(...(inCanton ? BLUE : stripe));
    }
  }
  // white stars across the canton
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 5; sx++) {
      const x = -0.93 + sx * 0.165;
      const y = -H / 2 + 0.075 + sy * 0.135;
      pts.push(x, y + wave(x));
      cols.push(...WHITE);
    }
  }
  return { points: new Float32Array(pts), colors: new Float32Array(cols) };
}

function sampleStarOutline(): Float32Array {
  const pts: number[] = [];
  const outer = 1.0;
  const inner = 0.42;
  const verts: [number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    verts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  for (let i = 0; i < 10; i++) {
    const [x0, y0] = verts[i];
    const [x1, y1] = verts[(i + 1) % 10];
    for (let t = 0; t < 14; t++) {
      const f = t / 14;
      pts.push(x0 + (x1 - x0) * f, y0 + (y1 - y0) * f);
    }
  }
  return new Float32Array(pts);
}

// ---- the show ----

export async function setupShow(finale: Finale, root: HTMLElement): Promise<void> {
  const canvas = root.querySelector<HTMLCanvasElement>('canvas')!;
  const dpr = Math.min(devicePixelRatio || 1, DPR_CAP);
  let w = Math.max(1, Math.round(root.clientWidth * dpr));
  let h = Math.max(1, Math.round(root.clientHeight * dpr));
  canvas.width = w;
  canvas.height = h;

  let renderer: Renderer | null = null;
  let usingGl = true;
  try {
    renderer = createRenderer(canvas, MAX_PARTICLES, WATER_FRAC);
  } catch {
    renderer = null;
  }
  if (!renderer) {
    renderer = create2dRenderer(canvas);
    usingGl = false;
  }
  const maxParticles = usingGl ? MAX_PARTICLES : MAX_PARTICLES_2D;

  const sim: FireworksSim = new finale.FireworksSim(maxParticles, w, h, WATER_FRAC, 0x9e3779b9);

  // glyph shapes need webfonts; sample once they're ready
  await document.fonts.ready;
  const shapeStar = sim.add_shape(sampleStarOutline());
  const shapeUsa = sim.add_shape(sampleText('USA'));
  const shapeYear = sim.add_shape(sampleText('2026'));
  const shape250 = sim.add_shape(sampleText('250th'));
  const flag = sampleFlag();
  const shapeFlag = sim.add_colored_shape(flag.points, flag.colors);
  const shapeShells: { shape: number; palette: number; size: number }[] = [
    { shape: shapeStar, palette: 1, size: 1.15 },
    { shape: shapeUsa, palette: 2, size: 1.3 },
    { shape: shapeFlag, palette: 0, size: 1.5 },
    { shape: shape250, palette: 3, size: 1.35 },
    { shape: shapeYear, palette: 3, size: 1.3 },
  ];

  // debug/console escape hatch: finale.launch(x01, y01, kind, palette, size, shape)
  (window as unknown as Record<string, unknown>).finale = {
    launch: (x: number, y: number, kind: number, palette: number, size: number, shape = 0) =>
      sim.launch(x * w, y * h, kind, palette, size, shape),
    shapes: { star: shapeStar, usa: shapeUsa, year: shapeYear, flag: shapeFlag, s250: shape250 },
  };

  new ResizeObserver(() => {
    const nw = Math.max(1, Math.round(root.clientWidth * dpr));
    const nh = Math.max(1, Math.round(root.clientHeight * dpr));
    if (nw === w && nh === h) return;
    w = nw;
    h = nh;
    canvas.width = w;
    canvas.height = h;
    sim.resize(w, h);
    renderer.resize(w, h);
  }).observe(root);

  const hud = new Hud(root, ['fps', 'sim', 'sparks', 'engine']);
  hud.set('engine', usingGl ? 'wasm + webgl2' : 'wasm + canvas2d');

  const rand = (a: number, b: number) => a + Math.random() * (b - a);
  const skyX = () => rand(0.10, 0.90) * w;
  const skyY = () => rand(0.14, 0.42) * h;

  const launchRandom = (big = false) => {
    const kind = RANDOM_KINDS[(Math.random() * RANDOM_KINDS.length) | 0];
    const palette = (Math.random() * PALETTE_COUNT) | 0;
    sim.launch(skyX(), skyY(), kind, palette, rand(0.8, 1.15) * (big ? 1.3 : 1), 0);
  };

  // pointer: launch a shell that bursts where you click/tap
  root.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('button, .hud')) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * w;
    const y = ((e.clientY - rect.top) / rect.height) * h;
    if (y > h * (WATER_FRAC - 0.03)) return; // not into the lake
    const kind = RANDOM_KINDS[(Math.random() * RANDOM_KINDS.length) | 0];
    sim.launch(x, y, kind, (Math.random() * PALETTE_COUNT) | 0, rand(0.9, 1.25), 0);
  });

  // ---- schedule ----
  let time = 0;
  let nextShell = 0.6;
  let nextShape = 9; // first shaped shell arrives early
  let shapeIdx = 0;
  let finaleUntil = -100; // far past, so the debounce guard never eats early clicks
  let nextFinaleShell = 0;
  let quietUntil = -100; // while a shaped shell flies + reads, the barrage eases off

  const launchShape = (x01: number, shape: number, palette: number, size: number, quiet = 4.4) => {
    // burst below the page copy so the word isn't hidden behind it
    sim.launch(x01 * w, rand(0.32, 0.38) * h, SHAPE, palette, size, shape);
    quietUntil = Math.max(quietUntil, time + quiet); // flight (~2.1s) + read time
  };

  const finaleBtn = root.querySelector<HTMLButtonElement>('[data-finale]');
  finaleBtn?.addEventListener('click', () => {
    if (time < finaleUntil + 2) return;
    finaleUntil = time + 22.5;
    nextFinaleShell = 0;
    finaleBtn.classList.add('running');
    // The 250th-anniversary sequence: barrage -> USA -> twin stars -> the
    // flag -> 250th -> closing mega-barrage. Quiet windows let each read.
    setTimeout(() => launchShape(0.5, shapeUsa, 2, 1.4), 2200);
    setTimeout(() => {
      launchShape(0.3, shapeStar, 1, 1.0, 2.8);
      launchShape(0.7, shapeStar, 1, 1.0, 2.8);
    }, 7200);
    setTimeout(() => launchShape(0.5, shapeFlag, 0, 1.55), 10400);
    setTimeout(() => launchShape(0.5, shape250, 3, 1.5), 15400);
    setTimeout(() => finaleBtn.classList.remove('running'), 22500);
  });

  runWhenVisible(root, (dt) => {
    time += dt;

    const quiet = time < quietUntil;
    if (time < finaleUntil) {
      if (time >= nextFinaleShell) {
        if (quiet) {
          // small side-stage shells keep the sky alive without drowning the word
          const x = (Math.random() < 0.5 ? rand(0.05, 0.2) : rand(0.8, 0.95)) * w;
          sim.launch(x, rand(0.25, 0.42) * h, PEONY, (Math.random() * PALETTE_COUNT) | 0, 0.65, 0);
          nextFinaleShell = time + rand(0.3, 0.5);
        } else if (finaleUntil - time < 2.8) {
          // closing mega-barrage: everything at once
          launchRandom(true);
          launchRandom(true);
          if (Math.random() < 0.5) launchRandom();
          nextFinaleShell = time + rand(0.07, 0.13);
        } else {
          launchRandom(true);
          if (Math.random() < 0.35) launchRandom();
          nextFinaleShell = time + rand(0.10, 0.2);
        }
      }
    } else if (time >= nextShell) {
      if (!quiet) {
        launchRandom();
        if (Math.random() < 0.25) launchRandom();
      }
      nextShell = time + rand(0.45, 1.5);
    }

    if (time >= nextShape && time > finaleUntil) {
      const s = shapeShells[shapeIdx % shapeShells.length];
      shapeIdx += 1;
      launchShape(rand(0.35, 0.65), s.shape, s.palette, s.size);
      nextShape = time + rand(12, 18);
    }

    const t0 = performance.now();
    sim.step(dt);
    const simMs = performance.now() - t0;

    renderer.frame(f32View(sim.data_ptr(), maxParticles * 6), sim.count(), time);

    hud.frame(dt, simMs);
    hud.set('sparks', sim.count().toLocaleString());
  });
}

// Patches of coloured dots that wander behind the ring's name, drawn the way the ring picture is:
// the same lattice, dot sizes and spectrum as scene.js (makeGrid, eachDot, spectrum).
import { SynoScene, type SceneHandle } from './scene.js';

// The picture's dot spacing: its canvas is 78% of the window, 170 dots wide, never finer than 6.5px (scene.js, mount).
const pitchFor = (windowWidth: number): number => Math.max(6.5, (windowWidth * 0.78) / 170);
const FRAME_MS = 40;
const PATCHES = 10;

// A fixed sequence, so the patches start from the same places on every launch.
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// One steady number per lattice cell: which cells stay dark, and when each one swells.
function cellNoise(i: number, j: number): number {
  const n = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

export function mountDrift(canvas: HTMLCanvasElement): SceneHandle {
  const ctx = canvas.getContext('2d');
  const next = sequence(7);
  // Each patch loops on its own slow path and carries its own colour.
  const patches = Array.from({ length: PATCHES }, (_, n) => ({
    x: next(), y: next(), swingX: 0.18 + 0.3 * next(), swingY: 0.15 + 0.3 * next(),
    speedX: 0.05 + 0.08 * next(), speedY: 0.04 + 0.08 * next(), phaseX: 6.28 * next(), phaseY: 6.28 * next(),
    // Colours are dealt out evenly along the spectrum, so neighbours differ.
    size: 0.07 + 0.08 * next(), hue: ((n * 7) % PATCHES) / (PATCHES - 1),
  }));
  // The spectrum without its white end, so every patch has a colour.
  const tones = Array.from({ length: 65 }, (_, i) => {
    const [r, g, b] = SynoScene.spectrum(0.24 + 0.72 * (i / 64));
    return `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
  });
  let raf = 0, playing = false, clock = 0, last = 0, width = 0, height = 0, ratio = 1;

  function fit(): boolean {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return false;
    ratio = Math.min(2, globalThis.devicePixelRatio || 1);
    if (w !== width || h !== height || canvas.width !== Math.round(w * ratio)) {
      width = w;
      height = h;
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
    }
    return true;
  }

  function paint(): void {
    if (!ctx || !fit()) return;
    const dx = pitchFor(globalThis.innerWidth || width), dy = dx * 0.866, rMax = dx * 0.47;
    const at = patches.map((p) => ({
      x: (p.x + p.swingX * Math.sin(clock * p.speedX + p.phaseX)) * width,
      y: (p.y + p.swingY * Math.sin(clock * p.speedY + p.phaseY)) * height,
      reach: 1 / (p.size * width) ** 2,
      hue: p.hue,
    }));
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    for (let j = 0, y = 0; y < height + dy; j += 1, y = j * dy) {
      for (let i = 0, x = (j & 1) * 0.5 * dx; x < width + dx; i += 1, x = (i + (j & 1) * 0.5) * dx) {
        const grain = cellNoise(i, j);
        if (grain < 0.3) continue; // some cells never light, which keeps the patches ragged
        let light = 0, hue = 0;
        for (const p of at) {
          const weight = Math.exp(-((x - p.x) ** 2 + (y - p.y) ** 2) * p.reach);
          light += weight;
          hue += weight * p.hue;
        }
        if (light < 0.1) continue;
        // Each dot swells and shrinks on its own beat.
        const b = Math.min(1, light) * (0.45 + 0.55 * Math.sin(clock * (0.5 + grain) + grain * 40) ** 2);
        if (b < 0.035) continue;
        ctx.globalAlpha = 0.38 + 0.62 * b;
        ctx.fillStyle = tones[Math.round(Math.min(1, Math.max(0, hue / light + 0.12 * Math.sin(clock * 0.07 + x * 0.004))) * 64)] ?? '#ffffff';
        ctx.beginPath();
        ctx.arc(x, y, rMax * (0.14 + 0.86 * b ** 0.62), 0, 6.2832);
        ctx.fill();
      }
    }
  }

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    if (document.hidden || now - last < FRAME_MS) return;
    clock += Math.min(0.12, (now - last) / 1000);
    last = now;
    paint();
  }

  const sizer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => playing || paint());
  sizer?.observe(canvas);
  // Start a little way in, so the first frame already has the patches spread out.
  clock = 20;
  paint();
  return {
    play() {
      if (playing) return;
      playing = true;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    },
    pause() {
      playing = false;
      cancelAnimationFrame(raf);
    },
    destroy() {
      playing = false;
      cancelAnimationFrame(raf);
      sizer?.disconnect();
    },
  };
}

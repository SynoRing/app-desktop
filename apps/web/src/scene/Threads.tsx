import { useEffect, useRef } from 'react';
import rows from './traces.json';

// Each thread: stroke width, stroke opacity, path. Drawn from synolabs.org's art/gesture-traces.svg.
const THREADS = rows as Array<[number, number, string]>;
const STEPS = 24;
const PHASES = Array.from({ length: STEPS - 1 }, (_, i) => {
  const t = (2 * Math.PI * (i + 1)) / STEPS;
  return [Math.sin(t), Math.cos(t) - 1, Math.sin(2 * t), Math.cos(2 * t) - 1] as const;
});

// Bend the control points in place: the ends stay anchored and neighbouring threads follow with a small lag.
function motion(rest: string, depth: number): string {
  const controls = rest.split(' ').map((pair) => {
    const [head = '', tail = '0'] = pair.split(',');
    const x = Number(head.replace(/^[MCS]/, '')) / 1920;
    const anchor = Math.sin(Math.PI * x);
    const swell = (22 + 8 * depth) * anchor * Math.exp(-(((x - 0.46) / 0.22) ** 2));
    const ripple = 10 * anchor * Math.exp(-(((x - 0.71) / 0.19) ** 2));
    const bend = 11 * (x - 0.46) - 1.65 * (depth - 0.5);
    const echo = 16 * (x - 0.71) + 1.2 * (depth - 0.5);
    return { head, y: Number(tail), a: swell * Math.cos(bend), b: swell * Math.sin(bend), c: ripple * Math.cos(echo), d: ripple * Math.sin(echo) };
  });
  const poses = PHASES.map((p) => controls.map((k) => `${k.head},${(k.y + k.a * p[0] + k.b * p[1] + k.c * p[2] + k.d * p[3]).toFixed(1)}`).join(' '));
  return [rest, ...poses, rest].join(';');
}

/** The thin wave lines behind the home page. */
export function Threads({ playing }: { playing: boolean }) {
  const svg = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (playing) svg.current?.unpauseAnimations();
    else svg.current?.pauseAnimations();
  }, [playing]);
  return (
    <div className="threads" aria-hidden="true">
      <svg ref={svg} viewBox="0 0 1920 910" preserveAspectRatio="none">
        <defs>
          <linearGradient id="trace-ink" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="150">
            <stop offset="0" stopColor="#A7B1BA" stopOpacity="0" />
            <stop offset="1" stopColor="#A7B1BA" />
          </linearGradient>
        </defs>
        <g stroke="url(#trace-ink)" opacity="0.84" fill="none" strokeLinecap="round">
          {THREADS.map(([width, opacity, d], i) => (
            <path key={i} strokeWidth={width} strokeOpacity={opacity} d={d}>
              <animate attributeName="d" dur="10s" repeatCount="indefinite" values={motion(d, i / (THREADS.length - 1))} />
            </path>
          ))}
        </g>
      </svg>
    </div>
  );
}

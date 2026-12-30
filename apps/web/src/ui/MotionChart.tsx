import { useEffect, useRef, useState } from 'react';
import { recentMotion } from '../dev';
import { t } from '../i18n';

// How much of the past a chart shows, and how often it is redrawn.
export const SECONDS = 2.5;
export const REDRAW_MS = 66;
const MAX_POINTS = 300;
// The scale steps a chart moves through as the signal grows or settles.
export const ACCEL_STEPS = [0.5, 1, 1.5, 2, 4, 8, 16];
export const GYRO_STEPS = [30, 60, 125, 250, 500, 1000, 2000];

/** A stretch of the past to shade, in samples before the newest one: `from` is the older end. */
export interface Band {
  from: number;
  to: number;
}

/** The outline of the stretches that are still on a chart `span` samples wide and `height` high. */
export function shadePath(bands: Band[], span: number, x: (ago: number) => number, height: number): string {
  let shaded = '';
  for (const band of bands) {
    if (band.to >= span - 1) continue;
    // At least a hair wide, so a stretch that has only just begun already shows.
    const left = x(band.from);
    shaded += `M${left.toFixed(1)} 0H${Math.max(left + 2, x(band.to)).toFixed(1)}V${height}H${left.toFixed(1)}Z`;
  }
  return shaded;
}

interface Props {
  title: string;
  /** Where this sensor's three values start in a sample: 0 for acceleration, 3 for rotation. */
  offset: number;
  digits: number;
  steps: number[];
  odrHz: number;
  /** Asked at every redraw for the stretches to shade behind the lines. */
  bands?: () => Band[];
}

/** One sensor's three axes over the last seconds. */
export function MotionChart({ title, offset, digits, steps, odrHz, bands }: Props) {
  const lines = useRef<Array<SVGPolylineElement | null>>([null, null, null]);
  const values = useRef<Array<HTMLSpanElement | null>>([null, null, null]);
  const shade = useRef<SVGPathElement | null>(null);
  const [range, setRange] = useState(steps[2] ?? 1);
  // The scale the lines are drawn with. It outlives a change of rate, as the label beside the chart does.
  const drawn = useRef(steps[2] ?? 1);

  useEffect(() => {
    let frame = 0, last = 0, scale = drawn.current;
    const draw = (now: number): void => {
      frame = requestAnimationFrame(draw);
      if (now - last < REDRAW_MS) return;
      last = now;
      const span = Math.max(2, Math.round(odrHz * SECONDS));
      const data = recentMotion(span);
      const count = data.length / 6;
      let peak = 0;
      for (let i = 0; i < count; i += 1) for (let k = 0; k < 3; k += 1) peak = Math.max(peak, Math.abs(data[i * 6 + offset + k] ?? 0));
      // Grow as soon as the signal needs it; shrink only once it is well inside the next step down.
      const needed = steps.find((step) => step >= peak * 1.1) ?? steps[steps.length - 1] ?? scale;
      const relaxed = steps.find((step) => step >= peak * 1.8) ?? steps[steps.length - 1] ?? scale;
      const wanted = needed > scale ? needed : relaxed < scale ? relaxed : scale;
      if (wanted !== scale) {
        scale = wanted;
        drawn.current = wanted;
        setRange(wanted);
      }
      // The newest sample sits at the right edge; a short history leaves the left side empty.
      const x = (ago: number): number => 600 * (1 - Math.max(0, Math.min(span - 1, ago)) / (span - 1));
      const stride = Math.max(1, Math.ceil(count / MAX_POINTS));
      for (let k = 0; k < 3; k += 1) {
        let points = '';
        for (let i = (count - 1) % stride; i < count; i += stride) {
          const v = data[i * 6 + offset + k] ?? 0;
          points += `${x(count - 1 - i).toFixed(1)},${(75 - Math.max(-1, Math.min(1, v / scale)) * 68).toFixed(1)} `;
        }
        lines.current[k]?.setAttribute('points', points);
        const text = values.current[k];
        if (text) text.textContent = count ? (data[(count - 1) * 6 + offset + k] ?? 0).toFixed(digits) : '—';
      }
      shade.current?.setAttribute('d', shadePath(bands?.() ?? [], span, x, 150));
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [offset, digits, steps, odrHz, bands]);

  return (
    <section className="panel chart">
      <div className="legend">
        <h2>{title}</h2>
        <span><i className="x" />X <b ref={(el) => { values.current[0] = el; }}>—</b></span>
        <span><i className="y" />Y <b ref={(el) => { values.current[1] = el; }}>—</b></span>
        <span><i className="z" />Z <b ref={(el) => { values.current[2] = el; }}>—</b></span>
      </div>
      <div className="plot">
        <div className="axis" aria-hidden="true"><span>+{range}</span><span>0</span><span>−{range}</span></div>
        <svg viewBox="0 0 600 150" preserveAspectRatio="none" role="img" aria-label={t('{title}波形', { title })}>
          <path ref={shade} fill="#6EA3FF2E" stroke="#6EA3FF" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <path d="M0 1H600M0 149H600" fill="none" stroke="#FFFFFF1F" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <path d="M0 75H600" fill="none" stroke="#FFFFFF2B" strokeWidth="1" strokeDasharray="2 6" vectorEffect="non-scaling-stroke" />
          <polyline ref={(el) => { lines.current[1] = el; }} fill="none" stroke="#8F8F96" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          <polyline ref={(el) => { lines.current[2] = el; }} fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" strokeDasharray="0.1 5" vectorEffect="non-scaling-stroke" />
          <polyline ref={(el) => { lines.current[0] = el; }} fill="none" stroke="#FFFFFF" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
    </section>
  );
}

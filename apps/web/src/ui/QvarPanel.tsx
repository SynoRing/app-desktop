import { useEffect, useRef, useState } from 'react';
import { recentQvar } from '../dev';
import { QVAR_VIEW, load, save } from '../persist';
import { QVAR_LIMIT_MV, QVAR_STEPS, mainsVisible, qvarView, type QvarMode } from '../qvar';
import { useRing } from '../store';
import { REDRAW_MS, SECONDS, shadePath, type Band } from './MotionChart';
import { t } from '../i18n';

const HEIGHT = 170;
const MIDDLE = HEIGHT / 2;
const REACH = 80;
// The filters run over this much signal before the part that is drawn.
const RUN_UP_S = 3;
// The numbers change four times a second: fast enough to follow, slow enough to read.
const NUMBERS_MS = 250;

const MODES: Array<{ mode: QvarMode; label: string; note: string }> = [
  { mode: 'raw', label: t('原始'), note: t('原始：电极上的电位原样画出来，包含直流偏置和工频。') },
  { mode: 'level', label: t('去基线'), note: t('去基线：减掉缓慢漂移的直流偏置，波形回到 0 附近。') },
  { mode: 'clean', label: t('去基线 + 去 50 Hz'), note: t('去基线 + 去 50 Hz：再滤掉市电干扰，只留手上的动作。') },
];

const signed = (value: number | null, digits = 1): string =>
  value === null ? '—' : `${value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`;

interface Props {
  odrHz: number;
  /** Asked at every redraw for the stretches to shade behind the line. */
  bands?: () => Band[];
}

/** The Qvar electrode's potential over the last seconds, on the same time axis as the motion charts. */
export function QvarPanel({ odrHz, bands }: Props) {
  const online = useRing((state) => state.link === 'online');
  const has = useRing((state) => state.info?.capabilities.qvar ?? false);
  const [mode, setMode] = useState<QvarMode>(() => {
    const saved = load<QvarMode>(QVAR_VIEW, 'level');
    return MODES.some((entry) => entry.mode === saved) ? saved : 'level';
  });
  const [range, setRange] = useState(50);
  // The scale the line is drawn with. It outlives a change of mode or rate, as the label beside the chart does.
  const drawn = useRef(50);
  const [clipped, setClipped] = useState(false);
  const line = useRef<SVGPolylineElement | null>(null);
  const shade = useRef<SVGPathElement | null>(null);
  const numbers = useRef<Array<HTMLElement | null>>([null, null, null, null]);
  const hum = mainsVisible(odrHz);
  const shown: QvarMode = mode === 'clean' && !hum ? 'level' : mode;

  useEffect(() => {
    let frame = 0, last = 0, told = 0, scale = drawn.current;
    // Unknown at first, so that the first frame settles the warning whatever it showed before.
    let wasClipped: boolean | null = null;
    const draw = (now: number): void => {
      frame = requestAnimationFrame(draw);
      if (now - last < REDRAW_MS) return;
      last = now;
      const span = Math.max(2, Math.round(odrHz * SECONDS));
      const view = qvarView(recentQvar(span + Math.round(odrHz * RUN_UP_S)), odrHz, shown, span);
      const count = view.shown.length;
      let peak = 0;
      for (let i = 0; i < count; i += 1) peak = Math.max(peak, Math.abs(view.shown[i] ?? 0));
      // Grow as soon as the signal needs it; shrink only once it is well inside the next step down.
      const top = QVAR_STEPS[QVAR_STEPS.length - 1] ?? scale;
      const needed = QVAR_STEPS.find((step) => step >= peak * 1.1) ?? top;
      const relaxed = QVAR_STEPS.find((step) => step >= peak * 1.8) ?? top;
      const wanted = needed > scale ? needed : relaxed < scale ? relaxed : scale;
      if (wanted !== scale) {
        scale = wanted;
        drawn.current = wanted;
        setRange(wanted);
      }
      if (view.clipped !== wasClipped) {
        wasClipped = view.clipped;
        setClipped(view.clipped);
      }
      // Every sample is drawn: thinning them would turn the mains hum into a pattern that is not there.
      const x = (ago: number): number => 600 * (1 - Math.max(0, Math.min(span - 1, ago)) / (span - 1));
      let points = '';
      for (let i = 0; i < count; i += 1) {
        const v = view.shown[i] ?? 0;
        points += `${x(count - 1 - i).toFixed(1)},${(MIDDLE - Math.max(-1, Math.min(1, v / scale)) * REACH).toFixed(1)} `;
      }
      line.current?.setAttribute('points', points);
      shade.current?.setAttribute('d', shadePath(bands?.() ?? [], span, x, HEIGHT));
      if (now - told >= NUMBERS_MS) {
        told = now;
        const texts = [signed(view.current), signed(view.peakToPeak), signed(view.mains), signed(view.baseline)];
        texts.forEach((text, i) => {
          const el = numbers.current[i];
          if (el) el.textContent = text;
        });
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [odrHz, shown, bands]);

  if (online && !has) {
    return (
      <section className="panel chart qvar" aria-label={t('Qvar 电位，不可用')}>
        <h2>{t('Qvar 电位（mV）')}</h2>
        <p className="note">{t('这枚戒指不提供 Qvar 数据。需要固件 0.2.0 以上，并且板上接了 Qvar 电极。')}</p>
      </section>
    );
  }

  const pick = (next: QvarMode): void => {
    setMode(next);
    save(QVAR_VIEW, next);
  };
  const edge = MIDDLE - (QVAR_LIMIT_MV / range) * REACH;

  return (
    <section className="panel chart qvar" aria-label={t('Qvar 电位')}>
      <div className="legend">
        <h2>{t('Qvar 电位（mV）')}</h2>
        {clipped && <span className="bad">{t('已到顶')}</span>}
        {[t('当前'), t('峰峰值'), t('50 Hz 幅度'), t('基线')].map((label, i) => (
          <span key={label}>{label} <b ref={(el) => { numbers.current[i] = el; }}>—</b></span>
        ))}
      </div>
      <div className="views">
        <div className="segments" role="group" aria-label={t('显示方式')}>
          {MODES.map((entry) => (
            <button key={entry.mode} className="segment" aria-pressed={shown === entry.mode} disabled={entry.mode === 'clean' && !hum} onClick={() => pick(entry.mode)}>{entry.label}</button>
          ))}
        </div>
        <span className="note">{MODES.find((entry) => entry.mode === shown)?.note}</span>
      </div>
      <div className="plot">
        <div className="axis" aria-hidden="true"><span>+{range}</span><span>0</span><span>−{range}</span></div>
        <svg viewBox={`0 0 600 ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={t('Qvar 电位波形')}>
          <path ref={shade} fill="#6EA3FF2E" stroke="#6EA3FF" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <path d={`M0 1H600M0 ${HEIGHT - 1}H600`} fill="none" stroke="#FFFFFF1F" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <path d={`M0 ${MIDDLE}H600`} fill="none" stroke="#FFFFFF2B" strokeWidth="1" strokeDasharray="2 6" vectorEffect="non-scaling-stroke" />
          {clipped && shown === 'raw' && (
            <path d={`M0 ${edge.toFixed(1)}H600M0 ${(HEIGHT - edge).toFixed(1)}H600`} fill="none" stroke="#FF6B47" strokeWidth="1" strokeDasharray="6 6" vectorEffect="non-scaling-stroke" />
          )}
          <polyline ref={line} fill="none" stroke="#FFFFFF" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      {clipped && <p className="note bad">{t('读数到了量程上限（±420 mV）。电极可能悬空，或者碰到了带电的东西。')}</p>}
      {!hum && <p className="note">{t('现在是 {odrHz} Hz 采样，50 Hz 的市电干扰会混进慢波动里，滤不掉。看 Qvar 建议用 240 Hz。', { odrHz })}</p>}
      <p className="note">{t('纵轴按波形大小自动换挡（现在 ±{range} mV），时间轴和上面的图对齐。显示方式只影响这张图，录制保存的始终是原始值。', { range })}</p>
    </section>
  );
}

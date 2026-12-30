import type { PointerEvent } from 'react';
import { useDev } from '../dev';
import { simulatedRing, useRing } from '../store';
import { t } from '../i18n';

/** The touch strip as the ring reports it: where the finger is, and each electrode's reading as a bar. */
export function TouchPanel() {
  const touch = useDev((state) => state.touch);
  const electrodes = useRing((state) => state.info?.touch.electrodes);
  const demo = useRing((state) => state.demo) || simulatedRing() !== null;
  const bars = Array.from({ length: touch?.sensors.length || electrodes || 6 }, (_, i) => touch?.sensors[i] ?? 0);
  // In demo mode the pointer stands in for a finger on the strip.
  const finger = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    simulatedRing()?.emitTouch(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)));
  };
  return (
    <section className="panel touch">
      <div className="what">
        <h2>{t('触摸条')}</h2>
        <b>{touch?.active && touch.position !== null ? touch.position.toFixed(2) : t('未触摸')}</b>
        <p className="note">{t('位置从 0（最左）到 1（最右）。{a}', { a: demo ? t('把鼠标移到右边的条上，可以模拟手指。') : '' })}</p>
      </div>
      <div className="bars" aria-hidden="true" onPointerMove={finger} onPointerLeave={() => simulatedRing()?.emitTouch(null)}>
        {bars.map((value, i) => (
          <i key={i} className={value > 0 ? 'on' : ''} style={{ height: 6 + Math.min(1, value / 255) * 74 }}>
            <small>{value}</small>
          </i>
        ))}
      </div>
    </section>
  );
}

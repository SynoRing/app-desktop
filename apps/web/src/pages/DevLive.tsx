import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { recentMotion, startStream, stopStream, useDev, watchTouch, type StreamProfile } from '../dev';
import { simulatedRing, useRing } from '../store';
import { Offline } from '../ui/Offline';

// How much of the past a chart shows, and how often it is redrawn.
const SECONDS = 2.5;
const REDRAW_MS = 66;
const MAX_POINTS = 300;
// The scale steps a chart moves through as the signal grows or settles.
const ACCEL_STEPS = [0.5, 1, 1.5, 2, 4, 8, 16];
const GYRO_STEPS = [30, 60, 125, 250, 500, 1000, 2000];
const RATES = [120, 240, 480];

/** One sensor's three axes over the last seconds. `offset` is where its values start in a sample. */
function Chart({ title, offset, digits, steps, odrHz }: { title: string; offset: number; digits: number; steps: number[]; odrHz: number }) {
  const lines = useRef<Array<SVGPolylineElement | null>>([null, null, null]);
  const values = useRef<Array<HTMLSpanElement | null>>([null, null, null]);
  const [range, setRange] = useState(steps[2] ?? 1);

  useEffect(() => {
    let frame = 0, last = 0, scale = steps[2] ?? 1;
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
        setRange(wanted);
      }
      const stride = Math.max(1, Math.ceil(count / MAX_POINTS));
      for (let k = 0; k < 3; k += 1) {
        let points = '';
        for (let i = (count - 1) % stride; i < count; i += stride) {
          const v = data[i * 6 + offset + k] ?? 0;
          // The newest sample sits at the right edge; a short history leaves the left side empty.
          points += `${(600 * (1 - (count - 1 - i) / (span - 1))).toFixed(1)},${(75 - Math.max(-1, Math.min(1, v / scale)) * 68).toFixed(1)} `;
        }
        lines.current[k]?.setAttribute('points', points);
        const text = values.current[k];
        if (text) text.textContent = count ? (data[(count - 1) * 6 + offset + k] ?? 0).toFixed(digits) : '—';
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [offset, digits, steps, odrHz]);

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
        <svg viewBox="0 0 600 150" preserveAspectRatio="none" role="img" aria-label={`${title}波形`}>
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

/** Developer page: the ring's motion and touch as they arrive. */
export function DevLive() {
  const ring = useRing();
  const dev = useDev();
  const [profile, setProfile] = useState<StreamProfile>('realtime');
  const [odrHz, setOdrHz] = useState(240);
  const online = ring.link === 'online';
  const running = dev.stream !== null;
  const mine = dev.stream === 'live';
  const config = ring.status?.imuConfig;
  const offered = ring.info?.capabilities.odrHz ?? [];
  const rates = offered.length ? RATES.filter((rate) => offered.includes(rate)) : RATES;

  // Touch frames come for as long as this page is open; the stream it started ends with it.
  useEffect(() => {
    if (!online) return;
    void watchTouch(true);
    return () => {
      void watchTouch(false);
      if (useDev.getState().stream === 'live') void stopStream();
    };
  }, [online]);

  const toggle = (): void => void (mine ? stopStream() : startStream('live', profile, odrHz));
  const touch = dev.touch;
  const electrodes = touch?.sensors.length || ring.info?.touch.electrodes || 6;
  const bars = Array.from({ length: electrodes }, (_, i) => touch?.sensors[i] ?? 0);
  // In demo mode the pointer stands in for a finger on the strip.
  const finger = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    simulatedRing()?.emitTouch(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)));
  };
  const shownRate = running && config ? config.odrHz : odrHz;

  return (
    <main className="page">
      <div className="dev">
        <div className="head">
          <h1>实时数据</h1>
          <div className="choices" role="group" aria-label="模式">
            {([['实时', 'realtime'], ['录制', 'record']] as const).map(([label, value]) => (
              <button key={value} className="choice" aria-pressed={profile === value} disabled={!online || running} onClick={() => setProfile(value)}>{label}</button>
            ))}
          </div>
          <div className="choices" role="group" aria-label="采样率">
            {rates.map((rate) => (
              <button key={rate} className="choice" aria-pressed={odrHz === rate} disabled={!online || running} onClick={() => setOdrHz(rate)}>{rate} Hz</button>
            ))}
          </div>
          <button className="pill solid" aria-busy={dev.switching} disabled={!online || dev.stream === 'record'} onClick={toggle}>{mine ? '停止' : '开始'}</button>
        </div>

        {!online && <Offline what="连接后才能看实时数据。" />}
        {dev.stream === 'record' && <p className="note">正在录制，下面显示的就是录制中的数据。到“录制”页停止。</p>}

        <section className="stats" aria-label="数据流状态">
          <div><small>状态</small><b>{dev.switching ? '切换中' : running ? '传输中' : '已停止'}</b></div>
          <div><small>采样率</small><b>{shownRate} Hz</b></div>
          <div><small>每包样本数</small><b>{running && config ? config.batchSize : profile === 'record' ? 12 : 2}</b></div>
          <div><small>已收样本 / 丢包</small><b>{dev.samples.toLocaleString('en-US')} / {dev.lostPackets}</b></div>
        </section>

        <Chart title="加速度（g）" offset={0} digits={3} steps={ACCEL_STEPS} odrHz={shownRate} />
        <Chart title="角速度（°/s）" offset={3} digits={1} steps={GYRO_STEPS} odrHz={shownRate} />

        <section className="panel touch">
          <div className="what">
            <h2>触摸条</h2>
            <b>{touch?.active && touch.position !== null ? touch.position.toFixed(2) : '未触摸'}</b>
            <p className="note">位置从 0（最左）到 1（最右）。{ring.demo || simulatedRing() ? '把鼠标移到右边的条上，可以模拟手指。' : ''}</p>
          </div>
          <div className="bars" aria-hidden="true" onPointerMove={finger} onPointerLeave={() => simulatedRing()?.emitTouch(null)}>
            {bars.map((value, i) => (
              <i key={i} className={value > 0 ? 'on' : ''} style={{ height: 6 + Math.min(1, value / 255) * 74 }} />
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}

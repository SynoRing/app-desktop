import { useEffect, useState } from 'react';
import { startStream, stopStream, useDev, watchTouch, type StreamProfile } from '../dev';
import { useRing } from '../store';
import { ACCEL_STEPS, GYRO_STEPS, MotionChart } from '../ui/MotionChart';
import { Offline } from '../ui/Offline';
import { QvarPanel } from '../ui/QvarPanel';
import { TouchPanel } from '../ui/TouchPanel';
import { t } from '../i18n';

const RATES = [120, 240, 480];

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
  const shownRate = running && config ? config.odrHz : odrHz;

  return (
    <main className="page">
      <div className="dev">
        <div className="head">
          <h1>{t('实时数据')}</h1>
          <div className="segments" role="group" aria-label={t('模式')}>
            {([[t('实时'), 'realtime'], [t('录制'), 'record']] as const).map(([label, value]) => (
              <button key={value} className="segment" aria-pressed={profile === value} disabled={!online || running} onClick={() => setProfile(value)}>{label}</button>
            ))}
          </div>
          <div className="segments" role="group" aria-label={t('采样率')}>
            {rates.map((rate) => (
              <button key={rate} className="segment" aria-pressed={odrHz === rate} disabled={!online || running} onClick={() => setOdrHz(rate)}>{rate} Hz</button>
            ))}
          </div>
          <button className="btn solid" aria-busy={dev.switching} disabled={!online || dev.stream === 'record'} onClick={toggle}>{mine ? t('停止') : t('开始')}</button>
        </div>

        {!online && <Offline what={t('连接后才能看实时数据。')} />}
        {dev.stream === 'record' && <p className="note">{t('正在录制，下面显示的就是录制中的数据。到“录制”页停止。')}</p>}

        <section className="stats" aria-label={t('数据流状态')}>
          <div><small>{t('状态')}</small><b>{dev.switching ? t('切换中') : running ? t('传输中') : t('已停止')}</b></div>
          <div><small>{t('采样率')}</small><b>{shownRate} Hz</b></div>
          <div><small>{t('每包样本数')}</small><b>{running && config ? config.batchSize : profile === 'record' ? 12 : 2}</b></div>
          <div><small>{t('已收样本 / 丢包')}</small><b>{dev.samples.toLocaleString('en-US')} / {dev.lostPackets}</b></div>
        </section>

        <MotionChart title={t('加速度（g）')} offset={0} digits={3} steps={ACCEL_STEPS} odrHz={shownRate} />
        <MotionChart title={t('角速度（°/s）')} offset={3} digits={1} steps={GYRO_STEPS} odrHz={shownRate} />
        <QvarPanel odrHz={shownRate} />
        <TouchPanel />
      </div>
    </main>
  );
}

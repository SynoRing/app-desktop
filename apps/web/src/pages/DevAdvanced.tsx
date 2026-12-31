import { StreamProfile, type CustomProfile, type LinkParams, type TouchConfig } from '@synolabs/ringsdk';
import { useEffect, useState, type CSSProperties } from 'react';
import { useDev } from '../dev';
import { act, notify, rebootAs, useRing } from '../store';
import { Offline } from '../ui/Offline';
import { t } from '../i18n';

// The firmware's own touch settings (ringsdk/ringsdk/types.py:158-162).
const TOUCH_DEFAULTS = { enterThreshold: 180, holdThreshold: 140, noiseFloor: 50, releaseMs: 40 };
// What the custom link leaves at the SDK's defaults (ringsdk/ringsdk/types.py:37-42).
const LINK_REST = { onTxFull: 0, bufferMs: 0, motionGateDps: 0 };
const OFF_REASON: Record<string, string> = { STANDBY: t('待机'), SHIP: t('运输模式'), REBOOT_SOFT: t('软重启'), REBOOT_HARD: t('硬重启') };
const WAKE_REASON: Record<string, string> = { POWER_ON: t('上电'), TOUCH: t('触摸'), MOTION: t('运动'), CHARGER: t('充电器'), RESET: t('复位'), UNKNOWN: t('未知') };
const LEVEL = [t('调试'), t('信息'), t('警告'), t('错误')];

function Slider({ id, label, min, max, value, text, disabled, onChange }: { id: string; label: string; min: number; max: number; value: number; text: string | number; disabled: boolean; onChange: (value: number) => void }) {
  return (
    <div className="slider">
      <div><label htmlFor={id}>{label}</label><span>{text}</span></div>
      <input id={id} type="range" min={min} max={max} value={value} disabled={disabled} style={{ '--at': `${((value - min) / (max - min)) * 100}%` } as CSSProperties} onChange={(event) => onChange(Number(event.target.value))} />
    </div>
  );
}

/** Developer page: touch tuning, link parameters, what the ring says about itself, its log, and reboots. */
export function DevAdvanced() {
  const ring = useRing();
  const dev = useDev();
  const online = ring.link === 'online';
  const status = ring.status;
  const info = ring.info;
  const [touch, setTouch] = useState(TOUCH_DEFAULTS);
  const [touchDone, setTouchDone] = useState(false);
  const [link, setLink] = useState({ ci: 12, latency: 0, batch: 2, phy: 2 });
  const [granted, setGranted] = useState<LinkParams | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Start from what the ring has now, once per connection.
  const serial = online ? info?.serial : undefined;
  useEffect(() => {
    const now = useRing.getState().status;
    if (!serial || !now) return;
    if (now.touchConfig) {
      const { enterThreshold, holdThreshold, noiseFloor, releaseMs } = now.touchConfig;
      setTouch({ enterThreshold, holdThreshold, noiseFloor, releaseMs });
    }
    setLink({
      ci: Math.max(6, Math.min(80, Math.round(now.link.connIntervalMs / 1.25))),
      latency: Math.min(30, now.link.latency),
      batch: now.imuConfig.batchSize,
      phy: now.link.phy === 1 ? 1 : 2,
    });
    setTouchDone(false);
    setGranted(null);
  }, [serial]);

  const touchBad = !(touch.noiseFloor < touch.holdThreshold && touch.holdThreshold < touch.enterThreshold);
  const noTouch = online && !status?.touchConfig;
  // The link must not go quiet for longer than its timeout allows (the same check as RingSession.setProfile).
  const linkBad = link.ci * (link.latency + 1) * 2500 >= 6_000_000;
  const noCustom = online && !info?.capabilities.profiles.includes(StreamProfile.CUSTOM);
  const intervalMs = link.ci * 1.25;

  const work = async (key: string, run: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(key);
    try {
      await run();
    } finally {
      setBusy(null);
    }
  };
  const applyTouch = (): Promise<void> => work('touch', async () => {
    const current = status?.touchConfig;
    if (!current) return;
    const config: TouchConfig = { ...touch, sensitivity: current.sensitivity };
    // setTouchConfig reads the settings back and fails when they differ.
    const ok = await act((live) => live.setTouchConfig(config));
    setTouchDone(ok);
    if (ok) notify(t('触摸参数已写入，并从戒指读回核对一致'), true);
  });
  const applyLink = (): Promise<void> => work('link', async () => {
    const custom: CustomProfile = { batchSize: link.batch, ciMin: link.ci, ciMax: link.ci, latency: link.latency, phy: link.phy, ...LINK_REST };
    let result: LinkParams | null = null;
    const ok = await act(async (live) => {
      result = await live.setProfile(custom);
    });
    setGranted(ok ? result : null);
    if (ok) notify(t('连接参数已写入'), true);
  });
  const reboot = (hard: boolean): Promise<void> => work(hard ? 'hard' : 'soft', async () => {
    const kind = await rebootAs(hard);
    if (kind) notify(hard && kind === 'soft' ? t('戒指靠电池供电，已改为软重启，并重新连上') : t('戒指已{a}重启，并重新连上', { a: kind === 'hard' ? t('硬') : t('软') }), true);
  });

  const changeTouch = (change: Partial<typeof touch>): void => {
    setTouch({ ...touch, ...change });
    setTouchDone(false);
  };
  const changeLink = (change: Partial<typeof link>): void => {
    setLink({ ...link, ...change });
    setGranted(null);
  };
  const streaming = dev.stream !== null;

  return (
    <main className="page">
      <div className="dev advanced">
        <h1>{t('高级')}</h1>
        {!online && <Offline what={t('连接后才能修改这些参数。')} />}

        <div className="cols">
          <div>
            <section className="panel form">
              <div className="title">
                <h2>{t('触摸参数')}</h2>
                <p className="note">{t('噪声底要小于保持阈值，保持阈值要小于进入阈值。')}</p>
              </div>
              <Slider id="adv-enter" label={t('进入阈值')} min={0} max={255} value={touch.enterThreshold} text={touch.enterThreshold} disabled={!online || noTouch} onChange={(v) => changeTouch({ enterThreshold: v })} />
              <Slider id="adv-hold" label={t('保持阈值')} min={0} max={255} value={touch.holdThreshold} text={touch.holdThreshold} disabled={!online || noTouch} onChange={(v) => changeTouch({ holdThreshold: v })} />
              <Slider id="adv-noise" label={t('噪声底')} min={0} max={255} value={touch.noiseFloor} text={touch.noiseFloor} disabled={!online || noTouch} onChange={(v) => changeTouch({ noiseFloor: v })} />
              <Slider id="adv-release" label={t('松开判定时间')} min={0} max={250} value={touch.releaseMs} text={`${touch.releaseMs} ms`} disabled={!online || noTouch} onChange={(v) => changeTouch({ releaseMs: v })} />
              <p role="status" className={touchBad ? 'note bad' : touchDone ? 'note ok' : 'note'}>
                {noTouch ? t('这枚戒指的固件不支持调节触摸参数。') : touchBad ? t('顺序不对：需要 噪声底 < 保持阈值 < 进入阈值。') : touchDone ? t('已写入，并从戒指读回核对一致。') : t('修改后点“写入戒指”。')}
              </p>
              <div className="buttons">
                <button className="btn solid" aria-busy={busy === 'touch'} disabled={!online || noTouch || touchBad} onClick={() => void applyTouch()}>{t('写入戒指')}</button>
                <button className="btn ghost" disabled={!online || noTouch} onClick={() => changeTouch(TOUCH_DEFAULTS)}>{t('恢复默认')}</button>
              </div>
            </section>

            <section className="panel form">
              <div className="title">
                <h2>{t('自定义连接')}</h2>
                <p className="note">{t('戒指按这里的要求向电脑申请，实际结果由电脑决定，写入后会显示出来。')}</p>
              </div>
              <Slider id="adv-ci" label={t('连接间隔')} min={6} max={80} value={link.ci} text={`${intervalMs} ms`} disabled={!online || noCustom} onChange={(v) => changeLink({ ci: v })} />
              <Slider id="adv-latency" label={t('可跳过的连接次数')} min={0} max={30} value={link.latency} text={link.latency} disabled={!online || noCustom} onChange={(v) => changeLink({ latency: v })} />
              <Slider id="adv-batch" label={t('每包样本数')} min={1} max={12} value={link.batch} text={link.batch} disabled={!online || noCustom} onChange={(v) => changeLink({ batch: v })} />
              <div className="between">
                <span>{t('无线速率')}</span>
                <div className="segments" role="group" aria-label={t('无线速率')}>
                  {[1, 2].map((phy) => (
                    <button key={phy} className="segment" aria-pressed={link.phy === phy} disabled={!online || noCustom} onClick={() => changeLink({ phy })}>{phy}M</button>
                  ))}
                </div>
              </div>
              <p role="status" className={linkBad ? 'note bad' : granted ? 'note ok' : 'note'}>
                {noCustom ? t('这枚戒指不提供自定义连接。')
                  : streaming ? t('数据流正在运行，先停掉再修改连接。')
                  : linkBad ? t('间隔和可跳过次数的乘积太大，连接会超时断开。')
                  : granted ? t('已写入。电脑实际给出的连接间隔是 {connIntervalMs} ms，可跳过 {latency} 次，速率 {phy}M。', { connIntervalMs: granted.connIntervalMs, latency: granted.latency, phy: granted.phy })
                  : t('最慢每 {toFixed} ms 通信一次。', { toFixed: (intervalMs * (link.latency + 1)).toFixed(1) })}
              </p>
              <div className="buttons">
                <button className="btn solid" aria-busy={busy === 'link'} disabled={!online || noCustom || linkBad || streaming} onClick={() => void applyLink()}>{t('写入戒指')}</button>
              </div>
            </section>
          </div>

          <div>
            <section className="panel">
              <h2>{t('设备信息')}</h2>
              <dl>
                <dt>{t('序列号')}</dt><dd>{info?.serial ?? '—'}</dd>
                <dt>{t('硬件版本')}</dt><dd>{info?.hwRevision ?? '—'}</dd>
                <dt>{t('固件版本')}</dt><dd>{info?.fwVersion ?? '—'}</dd>
                <dt>{t('协议版本')}</dt><dd>{info?.protocol ?? '—'}</dd>
                <dt>{t('本次启动标识')}</dt><dd>{info?.bootId ?? status?.bootId ?? (online ? t('未报告') : '—')}</dd>
                <dt>{t('唤醒原因')}</dt><dd>{status ? (WAKE_REASON[status.power.wakeReason] ?? status.power.wakeReason) : '—'}</dd>
                <dt>{t('上次关闭原因')}</dt><dd>{status ? (status.power.lastOffReason ? (OFF_REASON[status.power.lastOffReason] ?? status.power.lastOffReason) : t('无记录')) : '—'}</dd>
                <dt>{t('当前连接')}</dt><dd>{status ? t('{connIntervalMs} ms · 可跳过 {latency} 次 · {phy}M', { connIntervalMs: status.link.connIntervalMs, latency: status.link.latency, phy: status.link.phy }) : '—'}</dd>
              </dl>
            </section>

            <section className="panel">
              <h2>{t('戒指日志')}</h2>
              {dev.logs.length === 0 ? (
                <p className="note">{t('连接期间戒指发来的日志会显示在这里，最新的在最上面。')}</p>
              ) : (
                <div className="logs">
                  {dev.logs.map((log, i) => (
                    <div key={`${log.tMs}-${i}`}>
                      <span>{(log.tMs / 1000).toFixed(1)} s</span>
                      <span className={log.level >= 2 ? 'bad' : ''}>{LEVEL[log.level] ?? log.level}</span>
                      <span>{log.text}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="panel">
              <h2>{t('重启')}</h2>
              <p className="note">{t('戒指靠电池供电时做不了硬重启，会自动改成软重启。重启后应用会等它重新连上。')}</p>
              <div className="buttons">
                <button className="btn ghost" aria-busy={busy === 'soft'} disabled={!online} onClick={() => void reboot(false)}>{t('软重启')}</button>
                <button className="btn ghost" aria-busy={busy === 'hard'} disabled={!online} onClick={() => void reboot(true)}>{t('硬重启')}</button>
              </div>
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}

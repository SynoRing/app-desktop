import { useEffect, useState } from 'react';
import { desktop } from '../ble/desktop';
import { cancelInstall, cancellable, closeInstall, installWaits, keepWaiting, secondsLeft, useInstall } from '../firmware/install';
import { GIVE_UP_AFTER } from '../firmware/catalogue';
import { t } from '../i18n';
import { Icon } from './Icon';

const DOTS = 32;
// The site's five-stop spectrum.
const STOPS: Array<[number, number, number, number]> = [[0, 255, 107, 71], [0.26, 255, 156, 203], [0.52, 106, 160, 255], [0.76, 127, 224, 245], [1, 125, 234, 187]];

function spectrum(at: number): string {
  let i = 1;
  while (i < STOPS.length - 1 && at > STOPS[i]![0]) i++;
  const a = STOPS[i - 1]!;
  const b = STOPS[i]!;
  const k = (at - a[0]) / (b[0] - a[0]);
  return `rgb(${[1, 2, 3].map((c) => Math.round(a[c]! + (b[c]! - a[c]!) * k)).join(',')})`;
}

/** The steps of an update in a row, filled up to the one it is at. */
export function Steps({ titles, at }: { titles: string[]; at: number }) {
  return (
    <ol className="steps" aria-label={t('升级步骤')}>
      {titles.map((title, i) => (
        <li key={title} className={i < at ? 'done' : i === at ? 'now' : ''} aria-current={i === at ? 'step' : undefined}>{title}</li>
      ))}
    </ol>
  );
}

/** The version on the ring and the one that is to replace it. */
export function Versions({ from, to }: { from: string; to: string }) {
  return <div className="fw-versions numeral"><b>{from}</b><Icon name="arrow" /><b>{to}</b></div>;
}

/** Which step an update is at, counting the step before the transfer as the first. */
export function stepOf(phase: ReturnType<typeof useInstall.getState>['phase']): number {
  return phase === 'reboot' ? 2 : phase === 'verify' ? 3 : phase === 'done' ? 4 : 1;
}

const STAGE = { upload: t('传输到戒指'), reboot: t('戒指重启'), verify: t('核对新固件') };

/** An update that is running, has finished or has failed: how far it is, and what the person can do. */
export function InstallProgress({ onRetry, onDone }: { onRetry: () => void; onDone: () => void }) {
  const state = useInstall();
  const [, tick] = useState(0);
  // The time left is worked out from the clock, so it has to be looked at again now and then.
  useEffect(() => {
    if (state.phase !== 'upload') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [state.phase]);

  if (state.phase === 'failed' && state.failure) {
    const { stage, kind, detail, gaveUp } = state.failure;
    const tried = kind === 'rolled-back' || kind === 'unconfirmed';
    return (
      <div className="fw-run">
        <div className="fw-fault bad" role="alert">
          <h2>
            {kind === 'rolled-back'
              ? t('新固件没有通过核对，戒指回到了 {from}', { from: state.from })
              : kind === 'unconfirmed'
                ? t('新固件还没有确认自己运行正常')
                : kind === 'no-service'
                  ? t('这个连接用不了戒指的固件更新服务')
                  : t('更新没有完成')}
          </h2>
          <span className="note">{STAGE[stage]}</span>
          <p>
            {kind === 'rolled-back'
              ? t('新固件没有留下来，戒指已经自己换回原来的版本，可以照常使用。')
              : kind === 'unconfirmed'
                ? t('戒指现在运行的是新固件，但它一直没有确认自己运行正常；下次重启时，戒指会换回原来的版本。')
                : kind === 'no-service'
                  ? desktop
                    ? t('戒指还在用原来的固件。断开后重新连接这枚戒指，再试一次。')
                    : t('戒指还在用原来的固件。在浏览器里，要到「连接戒指」把这枚戒指重新选一次，浏览器才允许应用使用它的固件更新服务。')
                  : stage === 'upload'
                    ? t('固件没有传完，戒指还在用原来的固件。再试一次会从断开的地方接着传。')
                    : stage === 'reboot'
                      ? t('戒指重启后没有再连上。触摸一下戒指，或把它放上充电座唤醒它；连上后，「我的戒指」里的固件版本会说明有没有换过去。')
                      : t('没能确认戒指运行的是新固件。「我的戒指」里的固件版本会说明有没有换过去。')}
            {tried && state.source === 'release' && (gaveUp ? t('已经连续 {n} 次这样，这个版本不会再提示。', { n: GIVE_UP_AFTER }) : t('可以再试一次；连续 {n} 次这样，就不再提示这个版本。', { n: GIVE_UP_AFTER }))}
          </p>
          {detail && <p className="fine">{detail}</p>}
        </div>
        <div className="buttons">
          <button className="btn solid" onClick={onRetry}>{t('再试一次')}</button>
          <button className="btn ghost" onClick={closeInstall}>{t('关闭')}</button>
        </div>
      </div>
    );
  }

  const done = state.phase === 'done';
  const lit = Math.round((state.percent / 100) * DOTS);
  const left = secondsLeft(state);
  const message =
    state.phase === 'upload'
      ? t('正在把新固件传到戒指。')
      : state.phase === 'reboot'
        ? t('传输完成，戒指正在重启到新固件…')
        : state.phase === 'verify'
          ? t('戒指已经重新连上，正在核对它运行的是不是新固件…')
          : state.alreadyCurrent
            ? t('戒指已经在运行固件 {to}，没有再传一次。', { to: state.to })
            : t('更新完成。戒指现在运行 {to}。', { to: state.to });
  const sub =
    state.phase === 'upload'
      ? (left === null ? '' : t('剩余约 {n} 秒。', { n: left })) + t('请让戒指留在电脑旁边，不要关闭应用。')
      : state.phase === 'reboot'
        ? t('重启要几秒钟，这段时间戒指不能使用。')
        : state.phase === 'verify'
          ? t('核对通过后，新固件才算装好。')
          : '';
  return (
    <div className="fw-run">
      <Versions from={state.from} to={state.to} />
      <div className="fw-bar" role="progressbar" aria-label={t('传输到戒指')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.percent}>
        <div className="fw-dots" aria-hidden="true">
          {Array.from({ length: DOTS }, (_, i) => <i key={i} style={i < lit ? { background: spectrum(i / (DOTS - 1)) } : undefined} />)}
        </div>
        <span>{state.percent}%</span>
      </div>
      <div className="fw-say" role="status">
        <p>{message}</p>
        {sub && <p className="note">{sub}</p>}
      </div>
      {state.waiting && (
        <div className="fw-fault" role="alert">
          <h2>{t('连接断了，正在等戒指回来')}</h2>
          <span className="note">{t('{stage} · {percent}%', { stage: STAGE.upload, percent: state.percent })}</span>
          <p>{t('把戒指拿近一点。重新连上后从 {percent}% 接着传，不用从头再来。', { percent: state.percent })}</p>
        </div>
      )}
      {state.late && (
        <div className="fw-fault warn" role="alert">
          <h2>{t('戒指重启后还没有出现')}</h2>
          <span className="note">{STAGE.reboot}</span>
          <p>{t('已经等了 {n} 秒。触摸一下戒指，或把它放上充电座唤醒它。连上后应用会接着核对。', { n: Math.round(installWaits.lateMs / 1000) })}</p>
          <div className="buttons"><button className="btn ghost small" onClick={keepWaiting}>{t('继续等')}</button></div>
        </div>
      )}
      <div className="buttons">
        {cancellable(state) && <button className="btn ghost" onClick={cancelInstall}>{t('取消更新')}</button>}
        {done && <button className="btn solid" onClick={() => { closeInstall(); onDone(); }}>{t('完成')}</button>}
      </div>
    </div>
  );
}

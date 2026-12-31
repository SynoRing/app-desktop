import { useEffect, useRef, useState } from 'react';
import { checkFirmware, offerFor, useFirmware } from '../firmware/catalogue';
import { installing, useInstall } from '../firmware/install';
import { go, href } from '../route';
import type { PowerPolicy } from '@synolabs/ringsdk';
import { connectSaved, describe, forget, notify, reboot, rename, select, setFinish, setPolicy, setSensitivity, ship, sleep, statusLine, useRing, type SavedRing } from '../store';
import { FINISHES, finishOf } from '../finish';
import { calm } from '../motion';
import { TITLEBAR } from '../shell';
import { Icon } from '../ui/Icon';
import { Switch } from '../ui/Switch';
import { t } from '../i18n';
import { whenText } from './Update';

// Header heights (open, collapsed), side padding, ring top, ring sizes (selected, others, collapsed), spacing.
const H0 = 452 + TITLEBAR, H1 = 84 + TITLEBAR, PAD = 48, TOP = 92 + TITLEBAR, SS = 188, SO = 124, S1 = 48, GAP = 232;
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp = (x: number): number => Math.max(0, Math.min(1, x));
// A ring that answers at once would make the waiting state a flicker, so it is shown at least this long.
const MIN_WAIT_MS = 320;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

// Wire value 3 is the lowest hardware gain, 0 the highest.
const SENSITIVITY: Array<[string, number]> = [[t('低'), 3], [t('较低'), 2], [t('较高'), 1], [t('高'), 0]];
const IDLE: Array<[string, number]> = [[t('5 分钟'), 300], [t('10 分钟'), 600], [t('30 分钟'), 1800], [t('1 小时'), 3600]];

/**
 * The rings and their settings are one page: a row of rings on top, and scrolling down shrinks the selected
 * ring into a bar and brings up its settings.
 */
/** The ring's firmware, whether there is a newer one, and the way to it. */
function FirmwareRow({ ring }: { ring: SavedRing }) {
  const firmware = useFirmware();
  const install = useInstall();
  const offer = offerFor(ring, firmware);
  const about = <span className="note">{t('硬件 {hwRevision} · 序列号 {serial}', { hwRevision: ring.hwRevision, serial: ring.serial })}</span>;

  if (install.serial === ring.serial && installing(install)) {
    return (
      <div className="row">
        <div className="what">
          <span>{t('固件 {from} → {to}', { from: install.from, to: install.to })}</span>
          <span className="note" role="status">{t('正在更新 {percent}%', { percent: install.percent })}</span>
        </div>
        <a className="btn ghost small" href={href(install.source === 'file' ? 'update-file' : 'update')}>{t('查看')}</a>
      </div>
    );
  }
  if (offer) {
    const standing = offer.needsApp
      ? t('要先更新应用，才能装这一版固件。')
      : offer.state === 'ready'
        ? t('已经下载到这台电脑，可以安装。')
        : offer.state === 'downloading'
          ? t('正在下载到这台电脑… {percent}%', { percent: offer.percent })
          : offer.state === 'waiting'
            ? t('还没有下载。')
            : t('下载没有成功，可以再试一次。');
    return (
      <div className="row">
        <div className="what">
          <span>{t('固件 {fwVersion} · 有新版本 {version}', { fwVersion: ring.fwVersion, version: offer.version })}</span>
          <span className={offer.state === 'ready' && !offer.needsApp ? 'note ok' : offer.state === 'failed' || offer.state === 'bad' ? 'note warn' : 'note'} role="status">{standing}</span>
          {about}
        </div>
        <a className={offer.state === 'ready' && !offer.needsApp ? 'btn solid small' : 'btn ghost small'} href={href('update')}>{offer.state === 'ready' && !offer.needsApp ? t('更新') : t('查看')}</a>
      </div>
    );
  }
  // Only the desktop app looks for firmware by itself, and only for real rings.
  const checks = firmware.canCheck && !ring.simulated;
  return (
    <div className="row">
      <div className="what">
        <span>{checks && firmware.checkedAt !== null && !firmware.failed ? t('固件 {fwVersion} · 已是最新', { fwVersion: ring.fwVersion }) : t('固件 {fwVersion}', { fwVersion: ring.fwVersion })}</span>
        {checks && firmware.failed && <span className="note warn" role="status">{t('检查更新没有成功：{detail}。会自动再试。', { detail: firmware.failed })}</span>}
        {checks && !firmware.failed && firmware.checkedAt !== null && <span className="note">{t('上次检查：{when}', { when: whenText(firmware.checkedAt) })}</span>}
        {about}
      </div>
      <div className="buttons">
        {checks && <button className="btn ghost small" aria-busy={firmware.checking} onClick={() => void checkFirmware(true)}>{firmware.failed ? t('再试一次') : t('检查更新')}</button>}
        <a className="btn ghost small" href={href('update')}>{t('固件更新')}</a>
      </div>
    </div>
  );
}

export function Rings() {
  const state = useRing();
  const { rings } = state;
  const index = Math.max(0, rings.findIndex((ring) => ring.serial === state.selected));
  const ring: SavedRing | undefined = rings[index];
  const [p, setP] = useState(0);
  const [moving, setMoving] = useState(false);
  const [name, setName] = useState(ring?.name ?? '');
  const [warn, setWarn] = useState(false);
  const [confirmShip, setConfirmShip] = useState(false);
  // The one control waiting for the ring's answer, and the values the page showed when it was pressed. Only that
  // control shows a waiting state, and nothing moves to its new value before the wait is over.
  const [held, setHeld] = useState<{ key: string; policy: PowerPolicy; sensitivity: number | null } | null>(null);
  const pending = held?.key ?? null;
  const scroller = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    setName(ring?.name ?? '');
    setWarn(false);
    setConfirmShip(false);
  }, [ring?.serial, ring?.name]);
  useEffect(() => () => clearTimeout(timer.current), []);

  if (!ring) {
    return (
      <main className="page">
        <div className="connect">
          <div className="intro">
            <h1>{t('我的戒指')}</h1>
            <p className="lead">{t('还没有连接过戒指。')}</p>
            <a className="btn solid next" href={href('connect')}>{t('连接戒指')}</a>
          </div>
        </div>
      </main>
    );
  }

  const online = state.active === ring.serial && state.link === 'online';
  const line = statusLine(ring, state);
  const bytes = byteLength(name);
  const nameOk = bytes >= 1 && bytes <= 26;
  const sensitivity = online ? (state.status?.touchConfig?.sensitivity ?? null) : ring.sensitivity;
  const sideOpacity = clamp(1 - p * 2.5);
  const sideTop = TOP + (SS - SO) / 2 - p * 40;
  const fade = clamp(1 - p * 3);

  const pick = (serial: string): void => {
    if (serial === ring.serial) {
      // The selected ring toggles between the selector and its settings.
      scroller.current?.scrollTo({ top: p > 0.5 ? 0 : H0 - H1, behavior: calm() ? 'auto' : 'smooth' });
      return;
    }
    clearTimeout(timer.current);
    setMoving(!calm());
    select(serial);
    timer.current = setTimeout(() => setMoving(false), 400);
  };
  /**
   * Send one change to the ring. The control named by `key` waits until the ring has answered; only then does
   * the page show the new value, with a message in the corner saying how it went.
   */
  const run = async (key: string, work: () => Promise<boolean>, done: string): Promise<boolean> => {
    if (pending) return false;
    setHeld({ key, policy: ring.policy, sensitivity });
    try {
      const [ok] = await Promise.all([work(), wait(MIN_WAIT_MS)]);
      if (ok) notify(done, true);
      return ok;
    } catch (error) {
      notify(describe(error));
      return false;
    } finally {
      setHeld(null);
    }
  };
  const connect = (): Promise<boolean> => run('connect', () => connectSaved(ring.serial).then(() => true), t('已连接 {name}', { name: ring.name }));
  const commitName = (): void => {
    if (!online || !nameOk || name === ring.name) return;
    void run('name', () => rename(name), t('名称已改为 {name}', { name })).then((ok) => ok || setName(ring.name));
  };
  const toggle = (key: 'wakeOnTouch' | 'wakeOnMotion' | 'lowBatteryStandby', label: string): void => {
    const next = !ring.policy[key];
    void run(key, () => setPolicy({ [key]: next }), t('已{a}{label}', { a: next ? t('开启') : t('关闭'), label }));
  };
  const toggleWake = (key: 'wakeOnTouch' | 'wakeOnMotion'): void => {
    const other = key === 'wakeOnTouch' ? 'wakeOnMotion' : 'wakeOnTouch';
    if (ring.policy[key] && !ring.policy[other]) {
      setWarn(true);
      return;
    }
    setWarn(false);
    toggle(key, key === 'wakeOnTouch' ? t('触摸唤醒') : t('抬手唤醒'));
  };
  const locked = !online;
  const policy = held?.policy ?? ring.policy;
  const shownSensitivity = held ? held.sensitivity : sensitivity;

  return (
    <div className="rings" ref={scroller} onScroll={(event) => setP(clamp(event.currentTarget.scrollTop / (H0 - H1)))}>
      <div className="pin">
        <header style={{ height: lerp(H0, H1, p), borderBottomColor: p > 0.98 ? 'var(--hairline)' : 'transparent' }}>
          <div className="glow" aria-hidden="true" style={{ opacity: 0.34 * fade }} />
          <h1 style={{ opacity: fade }}>{t('我的戒指')}</h1>

          {rings.map((item, i) => {
            const on = i === index;
            const size = on ? lerp(SS, S1, p) : SO;
            const live = state.active === item.serial && state.link === 'online';
            return (
              <button
                key={item.serial}
                className={`ring${moving ? ' moving' : ''}`}
                aria-label={on ? t('{name}，当前选中，点按在选择器和设置之间切换', { name: item.name }) : t('选择 {name}', { name: item.name })}
                onClick={() => pick(item.serial)}
                style={{
                  width: size,
                  height: size,
                  left: on ? `calc(${50 * (1 - p)}% + ${lerp(-SS / 2, PAD, p)}px)` : `calc(50% + ${(i - index) * GAP - SO / 2}px)`,
                  top: on ? lerp(TOP, TITLEBAR + (H1 - TITLEBAR - S1) / 2, p) : sideTop,
                  opacity: on ? 1 : sideOpacity,
                  pointerEvents: on || sideOpacity > 0.5 ? 'auto' : 'none',
                }}
              >
                <img src={finishOf(item.finish).photo} alt="" style={{ opacity: live ? 1 : 0.5 }} />
                <span className="label" style={{ opacity: fade }}>
                  <strong style={{ fontSize: on ? 20 : 16 }}>{item.name}</strong>
                  <small>{statusLine(item, state).text}</small>
                </span>
              </button>
            );
          })}

          <a
            className={`add${moving ? ' moving' : ''}`}
            href={href('connect')}
            aria-label={t('添加戒指')}
            style={{ left: `calc(50% + ${(rings.length - index) * GAP - SO / 2}px)`, top: sideTop, opacity: sideOpacity, pointerEvents: sideOpacity > 0.5 ? 'auto' : 'none' }}
          >
            <Icon name="plus" />
            <span>{t('添加戒指')}</span>
          </a>

          <div className="scrollhint" style={{ opacity: fade }}>
            <span>{t('向下滚动，设置这枚戒指')}</span>
            <Icon name="down" />
          </div>

          <div className="bar" aria-hidden={p < 0.6} style={{ opacity: clamp((p - 0.6) / 0.4) }}>
            <strong>{ring.name}</strong>
            <span>{line.text}</span>
          </div>
        </header>
      </div>

      <div aria-hidden="true" style={{ height: H0 }} />

      <div className="body" style={{ opacity: 0.4 + 0.6 * p, transform: `translateY(${(1 - p) * 24}px)` }}>
        <div>
          {!online && (
            <div className="offline">
              <span>{t('这枚戒指没有连接。下面是上次读到的设置，连接后才能修改。')}</span>
              <button className="btn solid" disabled={pending === 'connect' || state.link === 'connecting'} onClick={() => void connect()}>
                {pending === 'connect' || state.link === 'connecting' ? t('正在连接…') : t('连接')}
              </button>
            </div>
          )}

          <section className="group">
            <h2>{t('戒指')}</h2>
            <div className="row">
              <label className="what" htmlFor="ring-name">
                <span>{t('名称')}</span>
                <span className={nameOk ? 'note' : 'note bad'}>
                  {pending === 'name' ? t('正在写入戒指…') : nameOk ? t('{bytes} / 26 字节，一个汉字占 3 字节', { bytes }) : t('{bytes} / 26 字节，名称要在 1 到 26 字节之间', { bytes })}
                </span>
              </label>
              <input
                id="ring-name"
                type="text"
                value={name}
                disabled={locked}
                readOnly={pending === 'name'}
                onChange={(event) => setName(event.target.value)}
                onBlur={commitName}
                onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
              />
            </div>
            <div className="row">
              <div className="what"><span>{t('颜色')}</span><span className="note">{t('戒指不会报告自己的颜色，选和它一样的那个。')}</span></div>
              <div className="finishes" role="radiogroup" aria-label={t('颜色')}>
                {FINISHES.map((one) => (
                  <button key={one.id} role="radio" aria-checked={finishOf(ring.finish) === one} aria-label={one.name} title={one.name} onClick={() => setFinish(ring.serial, one.id)}>
                    <i style={{ background: one.metal }} />
                  </button>
                ))}
              </div>
            </div>
            <div className="row">
              <div className="what">
                <span>{t('触摸灵敏度')}</span>
                <span className="note">{sensitivity === null ? t('这枚戒指的固件不支持调节。') : t('修改时手指请离开戒指，传感器会重新校准。')}</span>
              </div>
              <div className="segments" role="group" aria-label={t('触摸灵敏度')}>
                {SENSITIVITY.map(([label, value]) => (
                  <button key={value} className="segment" aria-pressed={shownSensitivity === value} aria-busy={pending === `touch:${value}`} disabled={locked || sensitivity === null} onClick={() => sensitivity !== value && void run(`touch:${value}`, () => setSensitivity(value), t('触摸灵敏度已改为「{label}」', { label }))}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row">
              <div className="what">
                <span>{t('触摸校准')}</span>
                <span className="note">{sensitivity === null ? t('这枚戒指的固件不支持调节。') : t('跟着提示滑几下手指，自动调好灵敏度和判定阈值。')}</span>
              </div>
              <button className="btn ghost small" disabled={locked || sensitivity === null} onClick={() => go('calibrate')}>
                {t('开始校准')}
              </button>
            </div>
          </section>

          <section className="group">
            <h2>{t('休眠与唤醒')}</h2>
            <div className="row">
              <div className="what">
                <span>{t('自动休眠')}</span>
                <span className="note">{t('没有操作这么久之后，戒指进入休眠。')}</span>
              </div>
              <div className="segments" role="group" aria-label={t('自动休眠')}>
                {IDLE.map(([label, value]) => (
                  <button key={value} className="segment" aria-pressed={policy.idleTimeoutS === value} aria-busy={pending === `idle:${value}`} disabled={locked} onClick={() => ring.policy.idleTimeoutS !== value && void run(`idle:${value}`, () => setPolicy({ idleTimeoutS: value }), t('自动休眠已改为 {label}', { label }))}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row">
              <div className="what"><span>{t('触摸唤醒')}</span><span className="note">{t('休眠后，触摸戒指把它唤醒。')}</span></div>
              <Switch label={t('触摸唤醒')} on={policy.wakeOnTouch} busy={pending === 'wakeOnTouch'} disabled={locked} onToggle={() => toggleWake('wakeOnTouch')} />
            </div>
            <div className="row">
              <div className="what"><span>{t('抬手唤醒')}</span><span className="note">{t('休眠后，戒指检测到运动就唤醒。')}</span></div>
              <Switch label={t('抬手唤醒')} on={policy.wakeOnMotion} busy={pending === 'wakeOnMotion'} disabled={locked} onToggle={() => toggleWake('wakeOnMotion')} />
            </div>
            <div className="row">
              <div className="what"><span>{t('低电量自动休眠')}</span><span className="note">{t('电量过低时，戒指自动进入休眠。')}</span></div>
              <Switch label={t('低电量自动休眠')} on={policy.lowBatteryStandby} busy={pending === 'lowBatteryStandby'} disabled={locked} onToggle={() => toggle('lowBatteryStandby', t('低电量自动休眠'))} />
            </div>
            {warn && <p className="note bad" role="status" style={{ marginTop: 14 }}>{t('至少保留一种唤醒方式，否则戒指休眠后无法再被唤醒。')}</p>}
            <p className="note" style={{ marginTop: 14 }}>{t('戒指不会报告这一组设置，这里显示的是本应用上次写入的值；没写过时按出厂默认显示。')}</p>
          </section>

          <section className="group">
            <h2>{t('固件与电源')}</h2>
            <FirmwareRow ring={ring} />
            <div className="row">
              <div className="what">
                <span>{t('电源')}</span>
                <span className={confirmShip ? 'note bad' : 'note'}>
                  {confirmShip ? t('进入运输模式后，只有接上充电器才能再唤醒。确定吗？') : t('运输模式下，只有接上充电器才能再唤醒。')}
                </span>
              </div>
              <div className="buttons">
                {confirmShip ? (
                  <>
                    <button className="btn danger small" aria-busy={pending === 'ship'} disabled={locked} onClick={() => void run('ship', ship, t('戒指已进入运输模式')).then(() => setConfirmShip(false))}>{t('确定进入')}</button>
                    <button className="btn ghost small" onClick={() => setConfirmShip(false)}>{t('取消')}</button>
                  </>
                ) : (
                  <>
                    <button className="btn ghost small" aria-busy={pending === 'sleep'} disabled={locked} onClick={() => void run('sleep', sleep, t('戒指已进入休眠'))}>{t('休眠')}</button>
                    <button className="btn ghost small" aria-busy={pending === 'reboot'} disabled={locked} onClick={() => void run('reboot', reboot, t('戒指已重启'))}>{t('重启')}</button>
                    <button className="btn danger small" disabled={locked} onClick={() => setConfirmShip(true)}>{t('运输模式')}</button>
                  </>
                )}
              </div>
            </div>
            <div className="row last">
              <button className="textlink danger" onClick={() => void forget(ring.serial).then(() => useRing.getState().rings.length === 0 && go('connect'))}>{t('忘记这枚戒指')}</button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

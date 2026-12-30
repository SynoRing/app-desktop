import { useEffect, useRef, useState } from 'react';
import { setDeveloper, useDev } from '../dev';
import { go, href } from '../route';
import type { PowerPolicy } from '@synoring/core';
import { connectSaved, describe, forget, notify, reboot, rename, select, setPolicy, setSensitivity, ship, sleep, statusLine, useRing, type SavedRing } from '../store';
import { mark } from '../ui/Logo';

// Header heights (open, collapsed), side padding, ring top, ring sizes (selected, others, collapsed), spacing.
const H0 = 440, H1 = 84, PAD = 48, TOP = 96, SS = 168, SO = 120, S1 = 48, GAP = 220;
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp = (x: number): number => Math.max(0, Math.min(1, x));
const calm = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;
// A ring that answers at once would make the waiting state a flicker, so it is shown at least this long.
const MIN_WAIT_MS = 320;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

// Wire value 3 is the lowest hardware gain, 0 the highest.
const SENSITIVITY: Array<[string, number]> = [['低', 3], ['较低', 2], ['较高', 1], ['高', 0]];
const IDLE: Array<[string, number]> = [['5 分钟', 300], ['10 分钟', 600], ['30 分钟', 1800], ['1 小时', 3600]];

function Switch({ label, on, busy, disabled, onToggle }: { label: string; on: boolean; busy: boolean; disabled: boolean; onToggle: () => void }) {
  return (
    <button className="switch" role="switch" aria-checked={on} aria-busy={busy} aria-label={label} disabled={disabled} onClick={onToggle}>
      <span />
    </button>
  );
}

/**
 * The rings and their settings are one page: a row of rings on top, and scrolling down shrinks the selected
 * ring into a bar and brings up its settings.
 */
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
  const developer = useDev((dev) => dev.enabled);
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
            <div>
              <h1>我的戒指</h1>
              <p>还没有连接过戒指。</p>
            </div>
            <a className="pill solid" style={{ alignSelf: 'flex-start' }} href={href('connect')}>连接戒指</a>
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
  const connect = (): Promise<boolean> => run('connect', () => connectSaved(ring.serial).then(() => true), `已连接 ${ring.name}`);
  const commitName = (): void => {
    if (!online || !nameOk || name === ring.name) return;
    void run('name', () => rename(name), `名称已改为 ${name}`).then((ok) => ok || setName(ring.name));
  };
  const toggle = (key: 'wakeOnTouch' | 'wakeOnMotion' | 'lowBatteryStandby', label: string): void => {
    const next = !ring.policy[key];
    void run(key, () => setPolicy({ [key]: next }), `已${next ? '开启' : '关闭'}${label}`);
  };
  const toggleWake = (key: 'wakeOnTouch' | 'wakeOnMotion'): void => {
    const other = key === 'wakeOnTouch' ? 'wakeOnMotion' : 'wakeOnTouch';
    if (ring.policy[key] && !ring.policy[other]) {
      setWarn(true);
      return;
    }
    setWarn(false);
    toggle(key, key === 'wakeOnTouch' ? '触摸唤醒' : '抬手唤醒');
  };
  const locked = !online;
  const policy = held?.policy ?? ring.policy;
  const shownSensitivity = held ? held.sensitivity : sensitivity;

  return (
    <div className="rings" ref={scroller} onScroll={(event) => setP(clamp(event.currentTarget.scrollTop / (H0 - H1)))}>
      <div className="pin">
        <header style={{ height: lerp(H0, H1, p), borderBottomColor: p > 0.98 ? 'var(--line)' : 'transparent' }}>
          <h1 style={{ opacity: fade }}>我的戒指</h1>

          {rings.map((item, i) => {
            const on = i === index;
            const size = on ? lerp(SS, S1, p) : SO;
            const live = state.active === item.serial && state.link === 'online';
            return (
              <button
                key={item.serial}
                className={`ring${moving ? ' moving' : ''}`}
                aria-label={on ? `${item.name}，当前选中，点按在选择器和设置之间切换` : `选择 ${item.name}`}
                onClick={() => pick(item.serial)}
                style={{
                  width: size,
                  height: size,
                  left: on ? `calc(${50 * (1 - p)}% + ${lerp(-SS / 2, PAD, p)}px)` : `calc(50% + ${(i - index) * GAP - SO / 2}px)`,
                  top: on ? lerp(TOP, (H1 - S1) / 2, p) : sideTop,
                  opacity: on ? 1 : sideOpacity,
                  pointerEvents: on || sideOpacity > 0.5 ? 'auto' : 'none',
                }}
              >
                <img src={mark} alt="" style={{ opacity: live ? 1 : 0.45 }} />
                <span className="label" style={{ opacity: fade }}>
                  <strong style={{ fontSize: on ? 22 : 16 }}>{item.name}</strong>
                  <small>{statusLine(item, state).text}</small>
                </span>
              </button>
            );
          })}

          <a
            className={`add${moving ? ' moving' : ''}`}
            href={href('connect')}
            aria-label="添加戒指"
            style={{ left: `calc(50% + ${(rings.length - index) * GAP - SO / 2}px)`, top: sideTop, opacity: sideOpacity, pointerEvents: sideOpacity > 0.5 ? 'auto' : 'none' }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
            <span>添加戒指</span>
          </a>

          <div className="scrollhint" style={{ opacity: fade }}>
            <span>向下滚动，设置这枚戒指</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>

          <div className="bar" aria-hidden={p < 0.6} style={{ opacity: clamp((p - 0.6) / 0.4) }}>
            <strong>{ring.name}</strong>
            <span>{ring.model}</span>
            <span>{line.text}</span>
          </div>
        </header>
      </div>

      <div aria-hidden="true" style={{ height: H0 }} />

      <div className="body" style={{ opacity: 0.4 + 0.6 * p, transform: `translateY(${(1 - p) * 24}px)` }}>
        <div>
          {!online && (
            <div className="offline-card">
              <span>这枚戒指没有连接。下面是上次读到的设置，连接后才能修改。</span>
              <button className="pill solid" disabled={pending === 'connect' || state.link === 'connecting'} onClick={() => void connect()}>
                {pending === 'connect' || state.link === 'connecting' ? '正在连接…' : '连接'}
              </button>
            </div>
          )}

          <section className="group">
            <h2>戒指</h2>
            <div className="row">
              <label className="what" htmlFor="ring-name">
                <span>名称</span>
                <span className={nameOk ? 'note' : 'note bad'}>
                  {pending === 'name' ? '正在写入戒指…' : nameOk ? `${bytes} / 26 字节，一个汉字占 3 字节` : `${bytes} / 26 字节，名称要在 1 到 26 字节之间`}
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
              <div className="what">
                <span>触摸灵敏度</span>
                <span className="note">{sensitivity === null ? '这枚戒指的固件不支持调节。' : '修改时手指请离开戒指，传感器会重新校准。'}</span>
              </div>
              <div className="choices" role="group" aria-label="触摸灵敏度">
                {SENSITIVITY.map(([label, value]) => (
                  <button key={value} className="choice" aria-pressed={shownSensitivity === value} aria-busy={pending === `touch:${value}`} disabled={locked || sensitivity === null} onClick={() => sensitivity !== value && void run(`touch:${value}`, () => setSensitivity(value), `触摸灵敏度已改为「${label}」`)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row">
              <div className="what">
                <span>触摸校准</span>
                <span className="note">{sensitivity === null ? '这枚戒指的固件不支持调节。' : '跟着提示滑几下手指，自动调好灵敏度和判定阈值。'}</span>
              </div>
              <button className="pill ghost small" disabled={locked || sensitivity === null} onClick={() => go('calibrate')}>
                开始校准
              </button>
            </div>
          </section>

          <section className="group">
            <h2>休眠与唤醒</h2>
            <div className="row">
              <div className="what">
                <span>自动休眠</span>
                <span className="note">没有操作这么久之后，戒指进入休眠。</span>
              </div>
              <div className="choices" role="group" aria-label="自动休眠">
                {IDLE.map(([label, value]) => (
                  <button key={value} className="choice" aria-pressed={policy.idleTimeoutS === value} aria-busy={pending === `idle:${value}`} disabled={locked} onClick={() => ring.policy.idleTimeoutS !== value && void run(`idle:${value}`, () => setPolicy({ idleTimeoutS: value }), `自动休眠已改为 ${label}`)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row">
              <div className="what"><span>触摸唤醒</span><span className="note">休眠后，触摸戒指把它唤醒。</span></div>
              <Switch label="触摸唤醒" on={policy.wakeOnTouch} busy={pending === 'wakeOnTouch'} disabled={locked} onToggle={() => toggleWake('wakeOnTouch')} />
            </div>
            <div className="row">
              <div className="what"><span>抬手唤醒</span><span className="note">休眠后，戒指检测到运动就唤醒。</span></div>
              <Switch label="抬手唤醒" on={policy.wakeOnMotion} busy={pending === 'wakeOnMotion'} disabled={locked} onToggle={() => toggleWake('wakeOnMotion')} />
            </div>
            <div className="row">
              <div className="what"><span>低电量自动休眠</span><span className="note">电量过低时，戒指自动进入休眠。</span></div>
              <Switch label="低电量自动休眠" on={policy.lowBatteryStandby} busy={pending === 'lowBatteryStandby'} disabled={locked} onToggle={() => toggle('lowBatteryStandby', '低电量自动休眠')} />
            </div>
            {warn && <p className="note bad" role="status" style={{ marginTop: 14 }}>至少保留一种唤醒方式，否则戒指休眠后无法再被唤醒。</p>}
            <p className="note" style={{ marginTop: 14 }}>戒指不会报告这一组设置，这里显示的是本应用上次写入的值；没写过时按出厂默认显示。</p>
          </section>

          <section className="group">
            <h2>固件与电源</h2>
            <div className="row">
              <div className="what">
                <span>固件 {ring.fwVersion}</span>
                <span className="note">硬件 {ring.hwRevision} · 序列号 {ring.serial}</span>
              </div>
              <a className="pill ghost small" href={href('update')}>从文件升级</a>
            </div>
            <div className="row">
              <div className="what">
                <span>电源</span>
                <span className={confirmShip ? 'note bad' : 'note'}>
                  {confirmShip ? '进入运输模式后，只有接上充电器才能再唤醒。确定吗？' : '运输模式下，只有接上充电器才能再唤醒。'}
                </span>
              </div>
              <div className="choices">
                {confirmShip ? (
                  <>
                    <button className="pill danger small" aria-busy={pending === 'ship'} disabled={locked} onClick={() => void run('ship', ship, '戒指已进入运输模式').then(() => setConfirmShip(false))}>确定进入</button>
                    <button className="pill ghost small" onClick={() => setConfirmShip(false)}>取消</button>
                  </>
                ) : (
                  <>
                    <button className="pill ghost small" aria-busy={pending === 'sleep'} disabled={locked} onClick={() => void run('sleep', sleep, '戒指已进入休眠')}>休眠</button>
                    <button className="pill ghost small" aria-busy={pending === 'reboot'} disabled={locked} onClick={() => void run('reboot', reboot, '戒指已重启')}>重启</button>
                    <button className="pill danger small" disabled={locked} onClick={() => setConfirmShip(true)}>运输模式</button>
                  </>
                )}
              </div>
            </div>
            <div style={{ padding: '20px 0' }}>
              <button className="textlink" onClick={() => void forget(ring.serial).then(() => useRing.getState().rings.length === 0 && go('connect'))}>忘记这枚戒指</button>
            </div>
          </section>

          <section className="group">
            <h2>应用</h2>
            <div className="row">
              <div className="what"><span>开发者模式</span><span className="note">打开后，菜单里多出实时数据、录制和高级三个页面。</span></div>
              <Switch label="开发者模式" on={developer} busy={false} disabled={false} onToggle={() => setDeveloper(!developer)} />
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

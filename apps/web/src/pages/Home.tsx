import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useReducedMotion } from '../motion';
import { href } from '../route';
import type { SceneName } from '../scene/scene.js';
import { offerFor, useFirmware } from '../firmware/catalogue';
import { Drift } from '../scene/Drift';
import { SceneCanvas } from '../scene/SceneCanvas';
import { Threads } from '../scene/Threads';
import { connectSaved, describe, notify, sleep, statusLine, useRing } from '../store';
import { FirmwareLine } from '../ui/FirmwareLine';
import { Icon } from '../ui/Icon';
import { Logo } from '../ui/Logo';
import { Nav } from '../ui/Nav';
import { t } from '../i18n';

const REST_AFTER_MS = 3200;

function idleText(seconds: number): string {
  if (seconds === 0) return t('关闭');
  return seconds % 3600 === 0 ? t('{n} 小时', { n: seconds / 3600 }) : t('{n} 分钟', { n: Math.round(seconds / 60) });
}

/** How many letters wide a name is; Chinese, Japanese and Korean characters take about two. */
const widthOf = (name: string): number => [...name].reduce((sum, char) => sum + (char > '\u2e80' ? 1.9 : 1), 0);

/**
 * Full screen and as quiet as it can be: how full the ring is, large, over a picture of the ring.
 * Buttons come in with the pointer; a click on the empty page opens the menu, and the text steps aside for it.
 */
export function Home() {
  const state = useRing();
  const ring = state.rings.find((saved) => saved.serial === (state.active ?? state.selected)) ?? state.rings[0];
  const offer = offerFor(ring, useFirmware());
  const reduced = useReducedMotion();
  const [awake, setAwake] = useState(false);
  const [details, setDetails] = useState(false);
  const [nav, setNav] = useState<'' | 'click' | 'hover'>('');
  const [playing, setPlaying] = useState(!reduced);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => setPlaying(!reduced), [reduced]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setNav('');
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      clearTimeout(timer.current);
    };
  }, []);

  if (!ring) return null;
  const live = state.active === ring.serial && state.link !== 'offline';
  const battery = live ? state.status?.battery : undefined;
  // The protocol has no wear detection: a connected ring that is not on power is drawn as worn.
  const scene: SceneName = !live ? 'resting' : battery?.charging || battery?.vinPresent || battery?.chargeDone ? 'charging' : 'worn';
  const line = statusLine(ring, state);
  const percent = (live ? battery?.percent : ring.batteryPct) ?? null;
  const charging = Boolean(battery?.charging || battery?.vinPresent);
  // The level is the page's large number, so the line below it need not repeat it.
  const large = live && percent !== null;
  const status = !large || state.link !== 'online' ? line.text : battery?.chargeDone ? t('已充满') : charging ? t('充电中') : t('已连接');

  // Buttons and hints come in with the pointer and go again once it has been still for a while.
  const rest = (): void => {
    if (root.current?.querySelector('a:hover, button:hover, section:hover, nav:hover, :focus-visible')) {
      timer.current = setTimeout(rest, REST_AFTER_MS);
      return;
    }
    setAwake(false);
  };
  const wake = (): void => {
    clearTimeout(timer.current);
    timer.current = setTimeout(rest, REST_AFTER_MS);
    setAwake(true);
  };
  const leave = (): void => {
    clearTimeout(timer.current);
    setAwake(false);
  };
  const reconnect = async (): Promise<void> => {
    setBusy(true);
    try {
      await connectSaved(ring.serial);
    } catch (error) {
      notify(describe(error));
    } finally {
      setBusy(false);
    }
  };

  const shown = awake || details || nav !== '';
  return (
    <div
      ref={root}
      className={`home${shown ? ' awake' : ''}${nav ? ' nav-open' : ''}`}
      onMouseEnter={wake}
      onMouseMove={wake}
      onMouseLeave={leave}
      onFocus={wake}
    >
      <Threads playing={playing} />
      <SceneCanvas scene={scene} playing={playing} />
      <div className="catch" aria-hidden="true" onClick={() => setNav('click')} />

      <header>
        <Logo />
      </header>

      <main>
        <div className="said">
          {/* The picture is veiled behind the words, and dots in the picture's own style drift there instead. */}
          <div className="nameplate">
            <Drift playing={playing} />
            <h1 className={large ? undefined : 'alone'} style={{ '--long': widthOf(ring.name) } as CSSProperties}>{ring.name}</h1>
            {large && <p className="level numeral" role="img" aria-label={t('电量 {percent}%{a}', { percent, a: '' })}>{percent}<small>%</small></p>}
            <p className="status" role="status">{status}</p>
            <FirmwareLine ring={ring} />
          </div>

          <div className="actions reveal">
            {live ? (
              <a className="btn solid" href={href('rings')}>{t('戒指设置')}</a>
            ) : (
              <button className="btn solid" onClick={reconnect} disabled={busy || state.link === 'connecting'}>
                {busy || state.link === 'connecting' ? t('正在连接…') : t('连接')}
              </button>
            )}
            <button className="btn ghost" onClick={() => setDetails(!details)} aria-expanded={details}>
              <span>{details ? t('收起') : t('详细信息')}</span>
              <Icon name="down" />
            </button>
          </div>

          {details && (
            <section className="details" aria-label={t('详细信息')}>
              <div className="line">
                <span>{live ? t('充电') : t('上次读到的电量')}</span>
                <span>{!live ? (percent === null ? t('未知') : `${percent}%`) : battery?.chargeDone ? t('已充满') : charging ? t('充电中') : t('未在充电')}</span>
              </div>
              <div className="line">
                <span>{t('固件')}</span>
                <span>{ring.fwVersion}</span>
                <a className="link" href={href('update')}>{offer ? t('更新到 {version}', { version: offer.version }) : t('固件更新')}</a>
              </div>
              <div className="line">
                <span>{t('自动休眠')}</span>
                <span>{idleText(ring.policy.idleTimeoutS)}</span>
                {live ? <button className="link" onClick={() => void sleep()}>{t('现在休眠')}</button> : <a className="link" href={href('rings')}>{t('修改')}</a>}
              </div>
            </section>
          )}
        </div>
      </main>

      <button className={`hint reveal${details || nav ? ' gone' : ''}`} onClick={() => setNav('click')}>{t('点击空白处打开菜单')}</button>
      <button className="playpause reveal" onClick={() => setPlaying(!playing)} aria-label={playing ? t('暂停背景动效') : t('播放背景动效')}>
        {playing ? <i /> : <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1 0 9 5 1 10Z" fill="#FFFFFF" /></svg>}
      </button>

      <div className="edge" aria-hidden="true" onMouseEnter={() => nav || setNav('hover')}>
        <span className="reveal" />
      </div>
      {nav && <div className="scrim" aria-hidden="true" onClick={() => setNav('')} />}
      <Nav current="home" className="drawer" onClose={() => setNav('')} onMouseLeave={() => nav === 'hover' && setNav('')} />
    </div>
  );
}

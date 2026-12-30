import { useEffect, useRef, useState } from 'react';
import { href } from '../route';
import type { SceneName } from '../scene/scene.js';
import { offerFor, useFirmware } from '../firmware/catalogue';
import { Drift } from '../scene/Drift';
import { SceneCanvas } from '../scene/SceneCanvas';
import { Threads } from '../scene/Threads';
import { connectSaved, describe, notify, sleep, statusLine, useRing } from '../store';
import { FirmwarePill } from '../ui/FirmwarePill';
import { Logo } from '../ui/Logo';
import { Nav } from '../ui/Nav';
import { t } from '../i18n';

const REST_AFTER_MS = 3200;

function idleText(seconds: number): string {
  if (seconds === 0) return t('关闭');
  return seconds % 3600 === 0 ? t('{n} 小时', { n: seconds / 3600 }) : t('{n} 分钟', { n: Math.round(seconds / 60) });
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const update = (): void => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

/**
 * Full screen and as quiet as it can be: the ring's name and one line of status over a picture of the ring.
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
        <div className="lead">
          {/* The picture is veiled behind the name, and dots in the picture's own style drift there instead. */}
          <div className="nameplate">
            <Drift playing={playing} />
            <h1>{ring.name}</h1>
            <p className="status">
              <span className={line.on ? 'dot on' : 'dot'} />
              <span>{line.text}</span>
            </p>
            <FirmwarePill ring={ring} />
          </div>

          <div className="actions reveal">
            {live ? (
              <a className="pill solid" href={href('rings')}>{t('戒指设置')}</a>
            ) : (
              <button className="pill solid" onClick={reconnect} disabled={busy || state.link === 'connecting'}>
                {busy || state.link === 'connecting' ? t('正在连接…') : t('连接')}
              </button>
            )}
            <button className="pill ghost" onClick={() => setDetails(!details)} aria-expanded={details}>
              <span>{details ? t('收起') : t('详细信息')}</span>
              <svg className={details ? 'chevron up' : 'chevron'} viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 6.5 8 10.5 12 6.5" />
              </svg>
            </button>
          </div>

          {details && (
            <section className="details" aria-label={t('详细信息')}>
              <div className="cols">
                <div>
                  <small>{t('充电')}</small>
                  <b>{!live ? t('未知') : battery?.chargeDone ? t('已充满') : battery?.charging || battery?.vinPresent ? t('充电中') : t('未在充电')}</b>
                  <span>{percent === null ? t('电量未知') : t('电量 {percent}%{a}', { percent, a: live ? '' : t('（上次读到）') })}</span>
                </div>
                <div>
                  <small>{t('固件')}</small>
                  <b>{ring.fwVersion}</b>
                  <a href={href('update')}>{offer ? t('更新到 {version}', { version: offer.version }) : t('固件更新')}</a>
                </div>
                <div>
                  <small>{t('自动休眠')}</small>
                  <b>{idleText(ring.policy.idleTimeoutS)}</b>
                  <a href={href('rings')}>{t('修改')}</a>
                </div>
              </div>
              <div className="foot">
                <span className="grow">{t('{model} · 序列号尾号 {serial}', { model: ring.model, serial: ring.serial.slice(-4) })}</span>
                {live ? <button onClick={() => void sleep()}>{t('让戒指休眠')}</button> : <span>{t('戒指没有连接时，这里是上次读到的数据')}</span>}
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

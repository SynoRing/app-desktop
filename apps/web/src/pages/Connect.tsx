import { useEffect, useRef, useState } from 'react';
import { desktop, type NearbyDevice } from '../ble/desktop';
import { bluetoothAvailable, requestRing, WebBluetoothTransport } from '@synolabs/ringsdk/web-bluetooth';
import { href } from '../route';
import { attach, DEMO_RINGS, describe, pauseSeeking, seek, setDemo, simulated, useRing } from '../store';
import { mark } from '../ui/Logo';
import { t } from '../i18n';

interface Found {
  id: string;
  name: string;
  rssi?: number;
}
type Phase = { at: 'idle' } | { at: 'connecting'; id: string } | { at: 'done'; id: string } | { at: 'failed'; id: string; why: string };

const STEPS = [
  [t('唤醒'), t('触摸戒指，或把它放上充电座。')],
  [t('选择'), t('在右侧选你的戒指。出厂名字以 SynoRing 开头。')],
  [t('握手'), t('读取戒指的身份和状态，并核对协议版本。')],
] as const;

// The platform's scan goes quiet after a minute (measured: no more reports after 60 s), so the page runs it in
// short rounds, each starting from nothing. A ring is listed the moment a round reports it.
const ROUND_MS = 5000;
// A ring stays listed this long after it was last reported, so that one quiet round does not make it blink away.
const KEEP_MS = 12_000;
// How long to wait for a picked ring that the running round has not seen yet.
const PICK_MS = 15_000;
// A round that ends at once means the scan cannot run at all (Bluetooth off), so it is not repeated.
const TOO_SHORT_MS = 2000;

/** Find a ring and open a session on it. Connecting a new ring releases the one before. */
export function Connect() {
  const state = useRing();
  const [phase, setPhase] = useState<Phase>({ at: 'idle' });
  const [nearby, setNearby] = useState<NearbyDevice[]>([]);
  const [scanning, setScanning] = useState(false);
  const alive = useRef(true);
  // The id the shell's list knows the picked device by; the page's own id for it differs.
  const picked = useRef<string | null>(null);
  // The running scan round and when it began; a round that is no longer the current one stops by itself.
  const round = useRef(0);
  const roundStart = useRef(0);
  const connected = useRef(false);
  // Every ring reported lately, and when it was last reported.
  const seen = useRef(new Map<string, { device: NearbyDevice; at: number }>());
  const hasBluetooth = bluetoothAvailable();

  const open = async (id: string, transport: () => Promise<Parameters<typeof attach>[0]>): Promise<void> => {
    setPhase({ at: 'connecting', id });
    try {
      await attach(await transport());
      connected.current = true;
      if (alive.current) setPhase({ at: 'done', id });
    } catch (error) {
      if (alive.current) setPhase({ at: 'failed', id, why: describe(error) });
    }
  };

  const relist = (): void => {
    const now = Date.now();
    for (const [id, entry] of seen.current) if (now - entry.at > KEEP_MS) seen.current.delete(id);
    setNearby([...seen.current.values()].map((entry) => entry.device));
  };

  // The desktop shell lists what the scan finds, as it finds it; the request stays pending until one is picked.
  const scan = (): void => {
    const bridge = desktop;
    if (!bridge) return;
    const mine = ++round.current;
    roundStart.current = Date.now();
    picked.current = null;
    connected.current = false;
    setScanning(true);
    relist();
    let opened = false;
    // A round ends by itself, unless a ring was picked: then it waits for that ring, but not for ever.
    const end = (): void => {
      if (mine !== round.current) return;
      if (!picked.current) bridge.cancel();
      else timer = setTimeout(() => mine === round.current && bridge.cancel(), PICK_MS);
    };
    let timer = setTimeout(end, ROUND_MS);
    requestRing()
      .then((device) => {
        opened = true;
        return open(picked.current ?? device.id, async () => new WebBluetoothTransport(device, picked.current ?? device.id));
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        if (mine !== round.current) return;
        if (picked.current && !opened) setPhase({ at: 'failed', id: picked.current, why: t('没有找到这枚戒指。靠近一点，或先触摸唤醒它。') });
        // Until a ring is connected, the next round follows: the list keeps refreshing, also after a failed try.
        if (!connected.current && Date.now() - roundStart.current > TOO_SHORT_MS) bridge.gesture('synoScan');
        else setScanning(false);
      });
  };

  // This page runs its own scan, so the background search for the remembered ring waits until it closes.
  useEffect(() => {
    pauseSeeking();
    return () => seek(3000);
  }, []);

  useEffect(() => {
    alive.current = true;
    if (!desktop || state.demo) return;
    const off = desktop.onDevices((devices) => {
      for (const device of devices) seen.current.set(device.id, { device, at: Date.now() });
      relist();
    });
    // Starting a scan counts as asking for a device, which the platform only allows after a click.
    (window as unknown as { synoScan?: () => void }).synoScan = scan;
    desktop.gesture('synoScan');
    return () => {
      alive.current = false;
      round.current += 1;
      off();
      desktop?.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.demo]);

  const found: Found[] = state.demo ? DEMO_RINGS.map((ring) => ({ id: ring.serial, name: ring.name, rssi: ring.rssi })) : nearby;
  const pick = (device: Found): void => {
    if (phase.at === 'connecting') return;
    if (state.demo) void open(device.id, async () => simulated(device.id));
    else {
      picked.current = device.id;
      setPhase({ at: 'connecting', id: device.id });
      desktop?.pick(device.id);
    }
  };
  const choose = (): void => void open('browser', async () => new WebBluetoothTransport(await requestRing()));

  const reached = phase.at === 'idle' ? 1 : phase.at === 'done' ? 3 : 2;
  const note = (device: Found): { text: string; tone: string } => {
    const mine = phase.at !== 'idle' && phase.id === device.id;
    const saved = state.rings.find((ring) => ring.deviceId === device.id || ring.serial === device.id);
    if (mine && phase.at === 'connecting') return { text: t('正在连接，核对协议版本…'), tone: '' };
    if (mine && phase.at === 'done') return { text: t('已连接 · 固件 {fwVersion} · 协议 {protocol}', { fwVersion: state.info?.fwVersion, protocol: state.info?.protocol }), tone: 'ok' };
    if (mine && phase.at === 'failed') return { text: phase.why, tone: 'bad' };
    return { text: saved ? t('上次连接过 · {name}', { name: saved.name }) : t('新戒指'), tone: '' };
  };

  return (
    <main className="page">
      <div className="connect">
        <div className="intro">
          <div>
            <h1>{t('连接戒指')}</h1>
            <p>{t('同一时间只连接一枚戒指。连上新的一枚，之前那枚会自动断开。')}</p>
          </div>
          <ol className="steps">
            {STEPS.map(([title, text], i) => (
              <li key={title} className={`${i < reached ? 'done' : ''} ${i <= reached ? 'reached' : ''}`}>
                <div className="rail" aria-hidden="true"><i /><b /></div>
                <div className="body"><strong>{title}</strong><span>{text}</span></div>
              </li>
            ))}
          </ol>
        </div>

        <div className="found">
          <header>
            <h2>{state.demo ? t('演示用的模拟戒指') : t('附近的戒指')}</h2>
            {scanning && !state.demo && <div className="scan"><i /><span>{t('正在扫描')}</span></div>}
          </header>

          {found.map((device) => {
            const mine = phase.at !== 'idle' && phase.id === device.id;
            const tone = note(device);
            return (
              <button key={device.id} className={`device ${mine ? (phase.at === 'done' ? 'ok' : phase.at === 'failed' ? 'failed' : 'busy') : ''}`} onClick={() => pick(device)}>
                <img src={mark} alt="" />
                <span className="who">
                  <strong>{device.name}</strong>
                  <span className={`note ${tone.tone}`}>{tone.text}</span>
                </span>
                {device.rssi !== undefined && <span className="rssi">{device.rssi} dBm</span>}
              </button>
            );
          })}

          {!state.demo && !desktop && (
            <div className="empty">
              <span className="note">{t('浏览器不能自己扫描。点下面的按钮，在系统弹出的列表里选你的戒指。')}</span>
              <button className="pill solid" onClick={choose} disabled={phase.at === 'connecting'}>
                {phase.at === 'connecting' ? t('正在连接…') : t('选择戒指')}
              </button>
              {phase.at === 'failed' && <span className="note bad" role="alert">{phase.why}</span>}
              {phase.at === 'done' && <span className="note ok">{t('已连接 · 固件 {fwVersion} · 协议 {protocol}', { fwVersion: state.info?.fwVersion, protocol: state.info?.protocol })}</span>}
            </div>
          )}
          {!state.demo && desktop && found.length === 0 && (
            <div className="empty">
              <span className="note">{scanning ? t('还没有发现戒指。触摸一下戒指把它唤醒。') : t('扫描已停止。')}</span>
              {!scanning && <button className="pill ghost" onClick={scan}>{t('重新扫描')}</button>}
            </div>
          )}

          {phase.at === 'done' && <a className="pill solid" style={{ alignSelf: 'flex-start', marginTop: 8 }} href={href('home')}>{t('进入首页')}</a>}

          <div className="help">
            <strong>{t('找不到戒指？')}</strong>
            <div>{t('休眠中的戒指要先触摸一下才会醒；运输模式下要接上充电器。')}</div>
            {hasBluetooth ? (
              <button className="textlink" style={{ alignSelf: 'flex-start' }} onClick={() => { setPhase({ at: 'idle' }); setDemo(!state.demo); }}>
                {state.demo ? t('退出演示模式，连接真实戒指') : t('手边没有戒指？用演示模式看看')}
              </button>
            ) : (
              <div>{t('这个环境没有蓝牙接口，所以现在是演示模式：连接的是应用内置的模拟戒指。')}</div>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

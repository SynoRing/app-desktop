// One connected ring at a time, plus what the app remembers about every ring it has met.
import {
  RingCommandError,
  RingDisconnected,
  ProtocolMismatch,
  RingNotFound,
  RingSession,
  RingTimeoutError,
  formatProtocolVersion,
  type DeviceInfo,
  type DeviceStatus,
  type PowerPolicy,
  type Transport,
} from '@synolabs/ringsdk';
import { SimulatedRing, type SimulatedRingOptions } from '@synolabs/ringsdk/sim';
import { create } from 'zustand';
import { desktop } from './ble/desktop';
import { EarlyFirmwareLink } from './ble/early';
import { WebBluetoothTransport, bluetoothAvailable, rememberedRing, requestRing, type BluetoothDeviceLike } from '@synolabs/ringsdk/web-bluetooth';
import type { Finish } from './finish';
import { load, RINGS, save, WANTED } from './persist';
import { t } from './i18n';

/** The firmware's own defaults (ringsdk/ringsdk/types.py:158-162), assumed until this app writes a policy. */
export const DEFAULT_POLICY: PowerPolicy = { idleTimeoutS: 600, wakeOnTouch: true, wakeOnMotion: true, lowBatteryStandby: true };

// Between two looks for the remembered ring.
const RETRY_MS = 3000;
// A ring told to sleep takes a moment to stop advertising; looking again at once would catch it on its way down.
const SETTLE_MS = 5000;
// How long one scan waits for a known ring before it is ended and started again.
const SCAN_MS = 20_000;
// A browser may never answer a connect to a ring that is not there.
const BROWSER_TRY_MS = 10_000;
/** How long the waits below last, milliseconds. Tests shorten them. */
export const waits = {
  /**
   * From the start of a connection to the end of the handshake. The platform's connect has no end of its own:
   * asked for a ring that stopped advertising a moment ago, it waits until the ring comes back.
   */
  openMs: 15_000,
};

/** Set while firmware is being put on the ring (src/firmware/install.ts): streams and calibration wait until it is done. */
export const hold = { firmware: false };

export interface SavedRing {
  serial: string;
  name: string;
  model: string;
  hwRevision: string;
  fwVersion: string;
  /** The platform's handle for the device: a Web Bluetooth id, the desktop shell's device id, or a simulated address. */
  deviceId: string;
  batteryPct: number | null;
  /** The ring does not report its power policy, so this is what the app last wrote, or the firmware default. */
  policy: PowerPolicy;
  sensitivity: number | null;
  /** The app sent this ring to sleep and has not seen it since: 'STANDBY', 'SHIP' or null. */
  asleep: string | null;
  simulated: boolean;
  /** The metal the person says it is; the ring itself does not know. */
  finish?: Finish;
  /** At its last connection the ring ran the firmware from before the public protocol (src/ble/early.ts). */
  early?: boolean;
}

/** A short message for the person: what just worked, or what went wrong. */
export interface Notice {
  text: string;
  ok: boolean;
}

export type Link = 'offline' | 'connecting' | 'online' | 'reconnecting';

export interface RingState {
  rings: SavedRing[];
  /** Serial of the ring the pages are about. */
  selected: string | null;
  link: Link;
  /** Serial of the ring the link belongs to, while there is one. */
  active: string | null;
  /** While a link is being opened: the platform's handle of the device it goes to (SavedRing.deviceId). */
  opening: string | null;
  info: DeviceInfo | null;
  status: DeviceStatus | null;
  /** Shown in the corner for a moment. */
  notice: Notice | null;
  /** Demo mode talks to a simulated ring instead of Bluetooth. */
  demo: boolean;
  /** Serial of the ring the app reconnects by itself: the last one connected, asleep or not. Kept between launches. */
  wanted: string | null;
  /** The app is looking for the wanted ring in the background. */
  seeking: boolean;
}

export const useRing = create<RingState>(() => {
  const rings = load<SavedRing[]>(RINGS, []);
  const wanted = load<string | null>(WANTED, null);
  const known = rings.some((ring) => ring.serial === wanted);
  return {
    rings,
    selected: known ? wanted : (rings[0]?.serial ?? null),
    link: 'offline',
    active: null,
    opening: null,
    info: null,
    status: null,
    notice: null,
    demo: !bluetoothAvailable(),
    wanted: known ? wanted : null,
    seeking: false,
  };
});

const set = useRing.setState;
const get = useRing.getState;

let session: RingSession | null = null;
let transport: Transport | null = null;
// What the session talks through: `transport`, with the description of a ring on early firmware brought into today's form.
let through: EarlyFirmwareLink | null = null;
let listeners: Array<() => void> = [];
const watchers = new Set<(session: RingSession) => void>();

/** Be told of every new session before it opens, to listen to what the ring sends on it. */
export function onSession(watcher: (session: RingSession) => void): void {
  watchers.add(watcher);
}

/** The simulated ring behind the live session, when demo mode is what is connected. */
export function simulatedRing(): SimulatedRing | null {
  return session && transport instanceof SimulatedRing ? transport : null;
}

/** The live session, for pages that need more than the store mirrors. */
export function currentSession(): RingSession | null {
  return session;
}

function remember(serial: string, change: Partial<SavedRing>): void {
  const rings = get().rings.map((ring) => (ring.serial === serial ? { ...ring, ...change } : ring));
  set({ rings });
  save(RINGS, rings);
}

/** Show a message in the corner: a success when `ok`, otherwise a failure. */
export function notify(text: string, ok = false): void {
  set({ notice: { text, ok } });
}

function want(serial: string | null): void {
  set({ wanted: serial });
  save(WANTED, serial);
}

// RingNotFound errors this app raised itself, with a message that is ready to show.
const told = new WeakSet<Error>();
function notFound(message: string): RingNotFound {
  const error = new RingNotFound(message);
  told.add(error);
  return error;
}

/** Say what went wrong in the person's terms. */
export function describe(error: unknown): string {
  if (error instanceof ProtocolMismatch) {
    return t('无法连接：戒指的协议是 {device}，本应用支持 {supported}。请先升级{a}。', { device: error.device, supported: error.supported, a: error.upgrade === 'firmware' ? t('它的固件') : t('本应用') });
  }
  if (error instanceof RingNotFound) {
    // The SDK's own messages are English and written for developers; the app's are already in the person's language.
    if (told.has(error)) return error.message;
    return error.message === 'No ring was selected.' ? t('没有选中戒指。') : t('没有找到戒指。靠近一点，或先触摸唤醒它。');
  }
  if (error instanceof RingTimeoutError) {
    console.warn(`[ring] ${error.message}`);
    if (error.stage === 'write') return t('戒指没有及时回应，请再试一次。（指令没有送到戒指：蓝牙链路没有确认）');
    if (error.stage === 'reply') return t('戒指没有及时回应，请再试一次。（指令送到了，但没有收到戒指的应答）');
    return t('戒指没有及时回应，请再试一次。');
  }
  if (error instanceof RingDisconnected) return t('连接断开了，这次操作没有完成。');
  if (error instanceof RingCommandError) return t('戒指拒绝了这次操作（{a}）。', { a: error.detail || error.status });
  if (error instanceof DOMException && error.name === 'SecurityError') return t('需要先点一下页面，浏览器才允许使用蓝牙。');
  return error instanceof Error ? error.message : String(error);
}

async function release(): Promise<void> {
  const old = session;
  session = null;
  transport = null;
  through = null;
  for (const off of listeners) off();
  listeners = [];
  if (old) await old.close().catch(() => {});
  set({ link: 'offline', active: null, opening: null, info: null, status: null });
}

function mirror(info: DeviceInfo, status: DeviceStatus, transport: Transport): void {
  const known = get().rings.find((ring) => ring.serial === info.serial);
  const reported = through?.reported ?? null;
  const ring: SavedRing = {
    serial: info.serial,
    name: info.name,
    model: info.model,
    hwRevision: info.hwRevision,
    fwVersion: info.fwVersion,
    deviceId: transport.address,
    batteryPct: status.battery.percent,
    policy: known?.policy ?? DEFAULT_POLICY,
    sensitivity: status.touchConfig?.sensitivity ?? known?.sensitivity ?? null,
    asleep: null,
    simulated: transport instanceof SimulatedRing,
    ...(known?.finish ? { finish: known.finish } : {}),
    early: reported !== null,
  };
  const rings = known ? get().rings.map((old) => (old.serial === ring.serial ? ring : old)) : [...get().rings, ring];
  // The pages show the protocol the ring itself reported; the session works with what early firmware is presented as.
  const shown = reported === null ? info : { ...info, protocol: formatProtocolVersion(reported) };
  set({ rings, selected: ring.serial, active: ring.serial, opening: null, info: shown, status, link: 'online', seeking: false });
  save(RINGS, rings);
  want(ring.serial);
}

async function open(link: Transport): Promise<void> {
  await release();
  set({ link: 'connecting', opening: link.address, notice: null });
  const early = new EarlyFirmwareLink(link);
  const next = new RingSession(early);
  session = next;
  transport = link;
  through = early;
  for (const watcher of watchers) watcher(next);
  listeners = [
    next.on('status', (status) => {
      if (session !== next) return;
      set({ status });
      if (next.info) remember(next.info.serial, { batteryPct: status.battery.percent, sensitivity: status.touchConfig?.sensitivity ?? null });
    }),
    next.on('connection', (event) => {
      if (session !== next) return;
      if (event.type === 'reconnecting') set({ link: 'reconnecting' });
      else if (event.type === 'connected' && next.info && next.status) mirror(next.info, next.status, link);
      else if (event.type === 'failed') {
        notify(describe(event.error));
        void release().then(() => seek(RETRY_MS));
      } else if (event.type === 'disconnected' && (event.reason === 'STANDBY' || event.reason === 'SHIP')) {
        // The ring stays the wanted one: the app goes on looking and picks it up when it wakes.
        if (next.info) remember(next.info.serial, { asleep: event.reason });
        void release().then(() => seek(SETTLE_MS));
      }
    }),
  ];
  try {
    // Releasing the session hangs up, which also ends a connect the platform is still waiting on.
    await within(next.open(), waits.openMs, t('连接戒指超时了。靠近一点，或先触摸唤醒它。'));
  } catch (error) {
    if (session === next) await release();
    throw error;
  }
  if (session === next && next.info && next.status) mirror(next.info, next.status, link);
}

/** Open a session on this transport. Whatever was connected before is released first. */
export async function attach(transport: Transport): Promise<void> {
  pauseSeeking();
  await open(transport);
}

/** The simulated rings demo mode can find. The last one speaks an old protocol, to show that failure. */
export const DEMO_RINGS: Array<SimulatedRingOptions & { name: string; serial: string }> = [
  // Firmware with protocol 0.1.1, which sets each electrode by itself, and a strip put together unevenly: the readings fall off towards
  // the right end, and the last electrode sits so far from the shell that a sweep cannot reach it.
  {
    name: 'SynoRing_7A90',
    serial: 'SIM0000000007A90',
    fwVersion: '0.2.0',
    qvar: true,
    touch: { signal: 150, shares: [1, 0.97, 0.92, 0.84, 0.7, 0.4], noise: 3, drift: [6, 0, 9, 3, 0, 5], settleMs: 900, config: { sensitivity: 2 } },
  },
  // A faint strip on firmware with protocol 0.1.0, which has neither recalibrate_touch nor per-electrode settings.
  {
    name: 'SynoRing_3C12',
    serial: 'SIM0000000003C12',
    batteryPct: 41,
    fwVersion: '0.1.0',
    protoVersion: 100,
    touch: { signal: 70, shares: [0.9, 1, 1, 0.95, 1, 0.85], noise: 2, settleMs: 900 },
  },
  { name: 'SynoRing_01F4', serial: 'SIM00000000001F4', protoVersion: 1 },
];

// Firmware "installed" on a demo ring since the page was opened: a demo ring is made anew for every connection.
const demoFirmware = new Map<string, Pick<SimulatedRingOptions, 'fwVersion' | 'protoVersion'>>();

/** From now on this demo ring reports this firmware (src/firmware/install.ts). */
export function setDemoFirmware(serial: string, fwVersion: string, protoVersion: number): void {
  demoFirmware.set(serial, { fwVersion, protoVersion });
}

export function simulated(serial: string): Transport {
  const saved = get().rings.find((ring) => ring.serial === serial);
  const options: SimulatedRingOptions = DEMO_RINGS.find((ring) => ring.serial === serial) ?? { serial };
  // Away for a moment when it restarts, as a ring is, so that a firmware update shows its restart.
  return new SimulatedRing({ ...options, ...demoFirmware.get(serial), name: saved?.name ?? options.name, responseDelayMs: 120, rebootMs: 2500 });
}

/** Connect a ring found over Bluetooth. Needs a click, because the platform asks which device. */
export async function connectNearby(): Promise<void> {
  await attach(new WebBluetoothTransport(await requestRing()));
}

// ---- reaching a ring the app already knows ----

// Each ask for a device supersedes the one before; only the newest may clear the shell's preference.
let asks = 0;

/**
 * Ask the platform for one known ring. The desktop shell scans and answers by itself once it sees the device;
 * a browser can only show its chooser, which needs a click.
 */
async function ask(deviceId: string): Promise<BluetoothDeviceLike> {
  const bridge = desktop;
  if (!bridge) return requestRing();
  const mine = ++asks;
  bridge.prefer(deviceId);
  // The shell's scan has no end of its own that the page can see, so the page ends it.
  const timer = setTimeout(() => mine === asks && bridge.cancel(), SCAN_MS);
  try {
    return await new Promise<BluetoothDeviceLike>((resolve, reject) => {
      // Asking for a device is only allowed from a user gesture; the shell supplies one.
      (globalThis as { synoAsk?: () => void }).synoAsk = () => void requestRing().then(resolve, reject);
      bridge.gesture('synoAsk');
    });
  } finally {
    clearTimeout(timer);
    if (mine === asks) bridge.prefer(null);
  }
}

/** Find a known ring and wrap it for a session. Waits while the desktop shell scans; fails when it gives up. */
async function find(ring: SavedRing): Promise<Transport> {
  if (ring.simulated) return simulated(ring.serial);
  const known = await rememberedRing(ring.deviceId);
  return new WebBluetoothTransport(known ?? (await ask(ring.deviceId)), ring.deviceId);
}

/** Whether the app can look for this ring without the person doing anything. */
function reachable(ring: SavedRing): boolean {
  // A simulated ring that was put to sleep stays asleep until it is "touched" with the connect button.
  if (ring.simulated) return !ring.asleep;
  if (desktop) return true;
  // A browser can only do it where it lists the devices it was allowed before.
  return bluetoothAvailable() && typeof navigator.bluetooth.getDevices === 'function';
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function within<T>(work: Promise<T>, ms: number, why = t('戒指没有回应。')): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(notFound(why)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// Identifies the running search; a newer search or a pause makes older ones stop.
let search = 0;

/** Stop looking for the wanted ring, because the person is connecting something by hand. */
export function pauseSeeking(): void {
  search += 1;
  if (!get().seeking) return;
  set({ seeking: false });
  desktop?.cancel();
}

/**
 * Look for the wanted ring until it is connected: at launch, and after it went to sleep or was lost.
 * A sleeping ring does not advertise, so this simply keeps looking until a touch wakes it.
 */
export function seek(delayMs = 0): void {
  const run = ++search;
  const ring = get().rings.find((saved) => saved.serial === get().wanted);
  if (!ring || session || !reachable(ring)) {
    set({ seeking: false });
    return;
  }
  set({ seeking: true });
  void (async () => {
    if (delayMs) await pause(delayMs);
    while (run === search && !session) {
      try {
        const transport = await find(ring);
        if (run !== search || session) return;
        await (desktop || ring.simulated ? open(transport) : within(open(transport), BROWSER_TRY_MS));
        return;
      } catch (error) {
        if (run !== search) return;
        if (error instanceof ProtocolMismatch) notify(describe(error));
        // A browser gets one try: without the shell it cannot wait for the ring to appear.
        if (error instanceof ProtocolMismatch || (!desktop && !ring.simulated)) {
          await release();
          set({ seeking: false });
          return;
        }
      }
      await pause(RETRY_MS);
    }
  })();
}

/** Reconnect a ring the app already knows, on the person's request. */
export async function connectSaved(serial: string): Promise<void> {
  const ring = get().rings.find((saved) => saved.serial === serial);
  if (!ring) throw notFound(t('这枚戒指已经不在列表里了。'));
  pauseSeeking();
  set({ selected: serial });
  want(serial);
  try {
    await open(await find(ring));
  } catch (error) {
    seek(RETRY_MS);
    throw error;
  }
}

/** Drop the link and stop reconnecting by itself. */
export async function disconnect(): Promise<void> {
  pauseSeeking();
  want(null);
  await release();
}

/** Run something on the connected ring, turning a failure into a notice. Returns whether it worked. */
export async function act(run: (session: RingSession) => Promise<unknown>): Promise<boolean> {
  const live = session;
  if (!live || !live.isConnected) {
    notify(t('戒指没有连接。'));
    return false;
  }
  try {
    await run(live);
    return true;
  } catch (error) {
    notify(describe(error));
    return false;
  }
}

export async function rename(name: string): Promise<boolean> {
  const ok = await act((live) => live.setName(name));
  const serial = session?.info?.serial;
  if (ok && serial) {
    remember(serial, { name });
    set({ info: session?.info ?? null });
  }
  return ok;
}

export async function setPolicy(change: Partial<PowerPolicy>): Promise<boolean> {
  const serial = get().active;
  const ring = get().rings.find((saved) => saved.serial === serial);
  if (!ring) return false;
  const policy = { ...ring.policy, ...change };
  const ok = await act((live) => live.setPowerPolicy(policy));
  if (ok) remember(ring.serial, { policy });
  return ok;
}

export async function setSensitivity(sensitivity: number): Promise<boolean> {
  return act(async (live) => {
    const current = live.status?.touchConfig;
    if (!current) throw new Error(t('这枚戒指的固件不支持调节触摸灵敏度。'));
    // Electrodes calibrated to a chip setting of their own move along with the strip (the ring keeps their
    // offsets). One that would leave the scale of 0..3 stops at its end instead, or the ring would refuse the change.
    const offsets = current.electrodeSensitivityOffset?.map((offset) => Math.max(-sensitivity, Math.min(3 - sensitivity, offset)));
    const applied = await live.setTouchConfig({ ...current, sensitivity, ...(offsets?.length ? { electrodeSensitivityOffset: offsets } : {}) });
    if (live.info) remember(live.info.serial, { sensitivity: applied.sensitivity });
    set({ status: await live.refreshStatus() });
  });
}

export async function sleep(): Promise<boolean> {
  return act((live) => live.standby({ confirm: true }));
}

export async function ship(): Promise<boolean> {
  return act((live) => live.ship({ confirm: true }));
}

export async function reboot(): Promise<boolean> {
  return act((live) => live.reboot({ confirm: true }));
}

/** Reboot and say which kind happened: a hard reset the ring cannot do on battery becomes a soft one. Null on failure. */
export async function rebootAs(hard: boolean): Promise<'soft' | 'hard' | null> {
  let kind: 'soft' | 'hard' | null = null;
  await act(async (live) => {
    kind = await live.reboot({ confirm: true, hard });
  });
  return kind;
}

export async function forget(serial: string): Promise<void> {
  if (get().wanted === serial) {
    pauseSeeking();
    want(null);
  }
  if (get().active === serial) await release();
  const rings = get().rings.filter((ring) => ring.serial !== serial);
  set({ rings, selected: get().selected === serial ? (rings[0]?.serial ?? null) : get().selected });
  save(RINGS, rings);
}

export function setFinish(serial: string, finish: Finish): void {
  remember(serial, { finish });
}

export function select(serial: string): void {
  set({ selected: serial });
}

export function setDemo(demo: boolean): void {
  set({ demo });
}

export function dismiss(): void {
  set({ notice: null });
}

/** One line for where a ring stands, as the home page and the lists word it. */
export function statusLine(ring: SavedRing, state: Pick<RingState, 'active' | 'link' | 'status'> & Partial<Pick<RingState, 'wanted' | 'seeking' | 'opening'>>): { text: string; on: boolean } {
  if (state.active !== ring.serial || state.link === 'offline') {
    // Only the ring the link is being opened to: the others are not connecting to anything.
    if (state.active === null && state.link === 'connecting' && state.opening === ring.deviceId) return { text: t('正在连接…'), on: false };
    if (ring.asleep === 'STANDBY') return { text: t('已休眠 · 触摸戒指即可唤醒'), on: false };
    if (ring.asleep === 'SHIP') return { text: t('运输模式 · 接上充电器才会唤醒'), on: false };
    if (state.seeking && state.wanted === ring.serial) return { text: t('未连接 · 戒指出现后会自动连上'), on: false };
    return { text: t('未连接'), on: false };
  }
  if (state.link === 'connecting') return { text: t('正在连接…'), on: false };
  if (state.link === 'reconnecting') return { text: t('连接断开，正在重连…'), on: false };
  const battery = state.status?.battery;
  const percent = battery?.percent == null ? '' : ` ${battery.percent}%`;
  if (battery?.chargeDone) return { text: t('已充满{a}', { a: percent ? ' ·' + percent : '' }), on: true };
  if (battery?.charging || battery?.vinPresent) return { text: t('充电中{a}', { a: percent ? ' ·' + percent : '' }), on: true };
  return { text: percent ? t('已连接 · 电量{percent}', { percent }) : t('已连接'), on: true };
}

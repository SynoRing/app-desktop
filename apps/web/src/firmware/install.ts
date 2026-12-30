// One firmware update from start to end: what has to hold before it may begin, how far it is, and how it ended.
// It lives here and not in a page, so it goes on when the person looks at another page meanwhile.
//
// The update itself is the SDK's updateFirmware (@synolabs/ringsdk/firmware): it uploads the image to the ring's
// spare slot, has it started on trial, restarts the ring and waits until the ring is back and has confirmed it.
// Around that, this keeps the page's three steps, goes on with an upload the link cut off, and works out what
// to say when it fails.
import { FirmwareUpdateError, PROTO_VERSION, Unsupported, type FirmwareUpdateStage } from '@synolabs/ringsdk';
import { compareFirmwareVersions, readFirmwareImage, readImageSlots, updateFirmware } from '@synolabs/ringsdk/firmware';
import { create } from 'zustand';
import { useCalibration } from '../calibration/run';
import { useDev } from '../dev';
import { t } from '../i18n';
import { connectSaved, currentSession, disconnect, hold, notify, setDemoFirmware, simulatedRing, useRing, type RingState, type SavedRing } from '../store';
import { GIVE_UP_AFTER, imageOf, noteFailure, noteUpdated, offerFor } from './catalogue';

/** The steps the page shows. The SDK's stages up to the restart all belong to the first. */
export type TransferStage = 'upload' | 'reboot' | 'verify';

/** Below this the ring may run dry in the middle of an update, unless it is on its charger. */
export const MIN_BATTERY_PCT = 30;
/** How long the waits below last, milliseconds. Tests shorten them. */
export const installWaits = {
  /** A restart takes a few seconds. After this long without the ring the page says what to try. */
  lateMs: 60_000,
  /** How long the ring may take to come back and confirm the new firmware before the update counts as failed. */
  confirmMs: 300_000,
  /** How long the ring may take to answer one request of the update service. */
  requestMs: 10_000,
};
/** How often an upload the link cut off is taken up again before the update gives up. */
const RESUMES = 5;

export interface InstallState {
  /** The ring being updated, or the one updated last. */
  serial: string | null;
  phase: 'idle' | TransferStage | 'done' | 'failed';
  /** Where the image came from: the release list, or a file the person chose. */
  source: 'release' | 'file';
  from: string;
  to: string;
  /** How much of the image is on the ring, 0 to 100. */
  percent: number;
  /** The link is down in the middle of the upload; it goes on when the ring is back. */
  waiting: boolean;
  /** The ring has been away after its restart for longer than a restart takes. */
  late: boolean;
  startedAt: number;
  failure: {
    stage: TransferStage;
    /**
     * `rolled-back`: the ring runs its previous firmware again; the new one did not start, or did not keep.
     * `unconfirmed`: the new firmware runs but has not confirmed itself, so the next restart brings the previous one back.
     * `no-service`: this connection does not reach the ring's update service.
     */
    kind: 'rolled-back' | 'unconfirmed' | 'no-service' | 'other';
    /** The SDK's own words. */
    detail: string;
    /** The version failed its first start often enough that it is no longer brought up for this ring. */
    gaveUp: boolean;
  } | null;
  /** Nothing was sent: the ring was already running this firmware. */
  alreadyCurrent: boolean;
}

const IDLE: InstallState = { serial: null, phase: 'idle', source: 'release', from: '', to: '', percent: 0, waiting: false, late: false, startedAt: 0, failure: null, alreadyCurrent: false };

export const useInstall = create<InstallState>(() => IDLE);
const set = useInstall.setState;
const get = useInstall.getState;

/** Whether an update is under way: from the first byte until the ring is back or has failed. */
export function installing(state: InstallState = get()): boolean {
  return state.phase === 'upload' || state.phase === 'reboot' || state.phase === 'verify';
}

/** Seconds the upload still takes at the pace it has had, or null while there is nothing to go by. */
export function secondsLeft(state: InstallState, now = Date.now()): number | null {
  if (state.phase !== 'upload' || state.waiting || state.percent < 3) return null;
  return Math.max(1, Math.round((((now - state.startedAt) / state.percent) * (100 - state.percent)) / 1000));
}

export interface Battery {
  /** Enough charge, or on the charger. */
  ok: boolean;
  percent: number | null;
  powered: boolean;
}

/** How the ring's battery stands for an update. Without a connection nothing is known. */
export function batteryFor(ring: SavedRing, state: Pick<RingState, 'active' | 'link' | 'status'> = useRing.getState()): Battery {
  const battery = state.active === ring.serial && state.link === 'online' ? state.status?.battery : undefined;
  const powered = Boolean(battery?.charging || battery?.vinPresent || battery?.chargeDone);
  const percent = battery?.percent ?? null;
  return { ok: powered || (percent !== null && percent >= MIN_BATTERY_PCT), percent, powered };
}

export interface Check {
  text: string;
  ok: boolean;
}

/** What has to hold before an update may start, each with how it stands. */
export function checksFor(ring: SavedRing, state: Pick<RingState, 'active' | 'link' | 'status'> = useRing.getState()): Check[] {
  const live = state.active === ring.serial && state.link === 'online';
  const battery = batteryFor(ring, state);
  const calibrating = ['rest', 'sweep', 'adjust', 'writing'].includes(useCalibration.getState().phase);
  const busy = useDev.getState().stream !== null || calibrating;
  const charge = battery.powered
    ? battery.percent === null
      ? t('正在充电')
      : t('正在充电 · 电量 {percent}%', { percent: battery.percent })
    : battery.percent === null
      ? t('电量未知')
      : battery.ok
        ? t('电量 {percent}%', { percent: battery.percent })
        : t('电量 {percent}%，到 {min}% 或放上充电座才能更新', { percent: battery.percent, min: MIN_BATTERY_PCT });
  return [
    { ok: live, text: live ? t('戒指已连接') : t('戒指没有连接') },
    { ok: live && battery.ok, text: live ? charge : t('电量未知') },
    { ok: !busy, text: busy ? t('正在录制、看实时数据或校准，先停下来') : t('没有在录制或校准') },
  ];
}

// The SDK's stages before the ring restarts: until then the ring keeps what it had, whatever happens.
const BEFORE_RESTART: FirmwareUpdateStage[] = ['prepare', 'upload', 'verify', 'activate'];

/** Whether an update's work is still going on, which it may be for a moment after it was cancelled. */
let working = false;
let cancelled = false;
let stage: FirmwareUpdateStage = 'prepare';
// Read through a function, because the stage moves on from inside the SDK's progress reports.
const reached = (): FirmwareUpdateStage => stage;
let lateTimer: ReturnType<typeof setTimeout> | undefined;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const linkUp = (serial: string): boolean => useRing.getState().active === serial && useRing.getState().link === 'online';

function waitForReturn(): void {
  clearTimeout(lateTimer);
  lateTimer = setTimeout(() => get().phase === 'reboot' && set({ late: true }), installWaits.lateMs);
}

/**
 * Put this image on the ring. Resolves to whether the ring ended up running it; the store says how far it is
 * meanwhile and why it failed. `expectedHash` is the hash the release gives for the image, when it is from one.
 */
export async function install(serial: string, image: Uint8Array, to: string, source: InstallState['source'], expectedHash?: string): Promise<boolean> {
  if (installing()) return false;
  if (working) {
    notify(t('上一次更新还在收尾，过几秒再试。'));
    return false;
  }
  const ring = useRing.getState().rings.find((saved) => saved.serial === serial);
  if (!ring) return false;
  const unmet = checksFor(ring).find((check) => !check.ok);
  if (unmet) {
    notify(unmet.text);
    return false;
  }
  let hash: string;
  try {
    hash = readFirmwareImage(image).hash;
  } catch {
    notify(t('这不是一个完好的固件文件。'));
    return false;
  }

  working = true;
  cancelled = false;
  stage = 'prepare';
  hold.firmware = true;
  set({ ...IDLE, serial, phase: 'upload', source, from: ring.fwVersion, to, startedAt: Date.now() });
  // Whether the link went down while the image was on its way, which is the one failure an upload goes on after.
  let lost = false;
  // The page's step follows from the SDK's stage and from the link: the ring is "restarting" until it is back.
  const follow = (): void => {
    const up = linkUp(serial);
    const { phase, waiting } = get();
    if (phase !== 'upload' && phase !== 'reboot' && phase !== 'verify') return;
    if (BEFORE_RESTART.includes(stage)) {
      if (!up) lost = true;
      if (waiting === up) set({ waiting: !up });
      return;
    }
    if (phase === 'upload') {
      set({ phase: 'reboot', percent: 100, waiting: false });
      waitForReturn();
    }
    if (stage !== 'confirm') return;
    if (up && get().phase === 'reboot') {
      clearTimeout(lateTimer);
      set({ phase: 'verify', late: false });
    } else if (!up && get().phase === 'verify') {
      set({ phase: 'reboot' });
      waitForReturn();
    }
  };
  const unwatch = useRing.subscribe(follow);
  try {
    for (let attempt = 0; ; attempt++) {
      const session = currentSession();
      stage = 'prepare';
      lost = false;
      try {
        if (!session?.isConnected) throw new FirmwareUpdateError('prepare', 'The ring is not connected.');
        const result = await updateFirmware(session, image, {
          expectedHash,
          confirmTimeoutMs: installWaits.confirmMs,
          requestTimeoutMs: installWaits.requestMs,
          onProgress: (progress) => {
            if (cancelled) return;
            stage = progress.stage;
            if (progress.stage === 'upload' && progress.totalBytes > 0) set({ percent: Math.min(99, Math.floor((progress.sentBytes / progress.totalBytes) * 100)) });
            follow();
          },
        });
        if (cancelled) return false;
        finish(serial, to, result.alreadyCurrent);
        return true;
      } catch (error) {
        if (cancelled) return false;
        const early = BEFORE_RESTART.includes(reached());
        if (early && lost && attempt < RESUMES && !(error instanceof Unsupported)) {
          // The ring keeps the part it has; the same file goes on from there once the ring is back.
          set({ waiting: true });
          while (!cancelled && !linkUp(serial)) await pause(250);
          if (cancelled) return false;
          set({ waiting: false });
          continue;
        }
        const up = linkUp(serial);
        let kind: NonNullable<InstallState['failure']>['kind'] = error instanceof Unsupported ? 'no-service' : 'other';
        if (reached() === 'confirm' && up && session) {
          // What the ring runs now says more than the error's wording does.
          try {
            const active = (await readImageSlots(session, { timeoutMs: installWaits.requestMs })).find((slot) => slot.active);
            if (active && active.hash === hash && active.confirmed) {
              finish(serial, to, false);
              return true;
            }
            if (active) kind = active.hash === hash ? 'unconfirmed' : 'rolled-back';
          } catch {
            // The slots cannot be read; the error's own words have to do.
          }
        }
        const tried = kind === 'rolled-back' || kind === 'unconfirmed';
        const count = tried && source === 'release' ? noteFailure(serial, to) : 0;
        set({
          phase: 'failed',
          waiting: false,
          late: false,
          failure: { stage: early ? 'upload' : reached() === 'confirm' && up ? 'verify' : 'reboot', kind, detail: error instanceof Error ? error.message : String(error), gaveUp: count >= GIVE_UP_AFTER },
        });
        return false;
      }
    }
  } finally {
    unwatch();
    clearTimeout(lateTimer);
    hold.firmware = false;
    working = false;
  }
}

function finish(serial: string, to: string, alreadyCurrent: boolean): void {
  // What the ring reports now: a build's version can carry a suffix its image header does not.
  const version = currentSession()?.info?.fwVersion ?? to;
  const ring = simulatedRing();
  // A demo ring is made anew for every connection; this keeps it on what it was just given. Firmware from 0.2.0
  // on speaks the protocol this SDK is built for, older firmware 0.1.0, which shows at its next connection.
  if (ring && ring.serial === serial) setDemoFirmware(serial, ring.fwVersion, compareFirmwareVersions(ring.fwVersion, '0.2.0') >= 0 ? PROTO_VERSION : 100);
  set({ phase: 'done', percent: 100, waiting: false, late: false, to: version, alreadyCurrent });
  noteUpdated(serial, version);
  notify(alreadyCurrent ? t('戒指已经在运行固件 {to}。', { to: version }) : t('固件已更新到 {to}。', { to: version }), true);
}

/** Install the firmware the release list offers this ring. */
export async function installOffered(serial: string): Promise<boolean> {
  const ring = useRing.getState().rings.find((saved) => saved.serial === serial);
  const offer = offerFor(ring);
  if (!ring || !offer?.file || offer.state !== 'ready' || installing()) return false;
  const image = await imageOf(ring, offer);
  if (!image) {
    notify(t('下载好的固件不在了，会重新下载。'));
    return false;
  }
  return install(serial, image, offer.version, 'release', offer.file.imageHash);
}

/** Whether the update can still be called off: only while the image is on its way, before the ring is told to start it. */
export function cancellable(state: InstallState = get()): boolean {
  return state.phase === 'upload' && (stage === 'prepare' || stage === 'upload');
}

/**
 * Stop an upload. The SDK's update has no stop of its own, so the link is hung up under it and opened again;
 * the ring keeps the firmware it had.
 */
export function cancelInstall(): void {
  const serial = get().serial;
  if (!serial || !cancellable()) return;
  cancelled = true;
  set(IDLE);
  notify(t('已取消更新，戒指还在用原来的固件。'), true);
  void disconnect()
    .then(() => connectSaved(serial))
    .catch(() => undefined);
}

/** The ring is late coming back: give it another while before saying so again. */
export function keepWaiting(): void {
  if (get().phase !== 'reboot') return;
  set({ late: false });
  waitForReturn();
}

/** Put the finished or failed update away. */
export function closeInstall(): void {
  if (!installing()) set(IDLE);
}

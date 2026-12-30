// Developer mode: the ring's raw streams (motion, touch, log) and recordings of them.
import { DEFAULT_IMU_CONFIG, StreamProfile as LinkProfile, type ImuBatch, type LogMessage, type RingSession, type TouchFrame } from '@synolabs/ringsdk';
import { create } from 'zustand';
import { DEVELOPER, load, save } from './persist';
import { saveRecording, type RecordingData, type RecordingMark, type RecordingMeta } from './recordings';
import { currentSession, describe, hold, notify, onSession, useRing } from './store';
import { t } from './i18n';

export type StreamProfile = 'realtime' | 'record';

export interface DevState {
  /** Developer mode: whether the developer pages are in the menu. On unless switched off. */
  enabled: boolean;
  /** Which page runs the motion stream, if any. */
  stream: 'live' | 'record' | null;
  /** A start or stop is on its way to the ring. */
  switching: boolean;
  /** Samples received since the stream started. */
  samples: number;
  /** Packets missing since the stream started, counted from gaps in their sequence numbers. */
  lostPackets: number;
  touch: TouchFrame | null;
  /** Newest first. */
  logs: LogMessage[];
  /** When the running recording started (milliseconds since 1970), or null. */
  recordingSince: number | null;
  /** Marked stretches in the running recording, counting one that is still open. */
  marks: number;
  /** A marked stretch was started and not ended yet. */
  markOpen: boolean;
}

export const useDev = create<DevState>(() => ({
  enabled: load<boolean>(DEVELOPER, true),
  stream: null,
  switching: false,
  samples: 0,
  lostPackets: 0,
  touch: null,
  logs: [],
  recordingSince: null,
  marks: 0,
  markOpen: false,
}));

const set = useDev.setState;
const get = useDev.getState;

export function setDeveloper(enabled: boolean): void {
  set({ enabled });
  save(DEVELOPER, enabled);
}

// ---- the last few seconds of motion, for the charts ----

const TRACE = 2048;
const traceValues = new Float32Array(TRACE * 6);
// The Qvar electrode's potential for the same samples, millivolts; only filled on rings that have one.
const traceQvar = new Float32Array(TRACE);
let qvarSeen = false;
let traceHead = 0;
let traceSize = 0;

/**
 * The newest `count` samples, oldest first, six values each: acceleration x, y, z in g, then rotation x, y, z
 * in degrees per second.
 */
export function recentMotion(count: number): Float32Array {
  const n = Math.min(count, traceSize);
  const out = new Float32Array(n * 6);
  for (let i = 0; i < n; i += 1) {
    const from = ((traceHead - n + i + TRACE) % TRACE) * 6;
    for (let k = 0; k < 6; k += 1) out[i * 6 + k] = traceValues[from + k] ?? 0;
  }
  return out;
}

/** The newest `count` Qvar readings, oldest first, in millivolts. Empty when the ring sends none. */
export function recentQvar(count: number): Float32Array {
  const n = qvarSeen ? Math.min(count, traceSize) : 0;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = traceQvar[(traceHead - n + i + TRACE) % TRACE] ?? 0;
  return out;
}

// ---- counting and recording ----

let samples = 0;
let lostPackets = 0;
let lastSeq: number | null = null;
let published = 0;

/** A marked stretch while it is being recorded. Its ends are noted on the host's clock first. */
interface LiveMark {
  id: number;
  /** performance.now() at each key press; the end is null while the stretch is open. */
  startMs: number;
  endMs: number | null;
  /** The same moments on the ring's clock, once that can be worked out. */
  startUs: number | null;
  endUs: number | null;
  /** How many samples had arrived at each press, for the charts. */
  startCount: number;
  endCount: number | null;
}

interface Recorder {
  label: string;
  startedAt: number;
  odrHz: number;
  times: number[];
  values: number[];
  /** One Qvar reading per sample, millivolts; stays empty on a ring without the electrode. */
  qvar: number[];
  marks: LiveMark[];
}
let recorder: Recorder | null = null;

// How far the host's clock is ahead of the ring's, microseconds, as each of the last packets put it: its arrival
// minus the time of its newest sample. Every packet is late by its trip over the air, so the smallest is closest.
const LEADS = 128;
let leads: number[] = [];

/** A moment on the host's clock (performance.now()) as microseconds on the ring's clock; null before any packet. */
function onRingClock(hostMs: number): number | null {
  return leads.length ? Math.round(hostMs * 1000 - Math.min(...leads)) : null;
}

function settleMarks(): void {
  for (const mark of recorder?.marks ?? []) {
    mark.startUs ??= onRingClock(mark.startMs);
    if (mark.endMs !== null) mark.endUs ??= onRingClock(mark.endMs);
  }
}

/**
 * Start a marked stretch in the running recording, or end the one that is open. The stretch is placed by the
 * moment of the call, not by the samples that have arrived so far, which trail it by their trip over the air.
 * Returns whether a stretch is open now; null when nothing is being recorded.
 */
export function toggleMark(): boolean | null {
  if (!recorder) return null;
  const now = performance.now();
  const open = recorder.marks.find((mark) => mark.endMs === null);
  if (open) {
    open.endMs = now;
    open.endCount = samples;
  } else {
    recorder.marks.push({ id: recorder.marks.length + 1, startMs: now, endMs: null, startUs: null, endUs: null, startCount: samples, endCount: null });
  }
  settleMarks();
  set({ marks: recorder.marks.length, markOpen: !open });
  return !open;
}

/** The marked stretches of the running recording as the charts want them: in samples before the newest one. */
export function recentMarks(): Array<{ from: number; to: number }> {
  return (recorder?.marks ?? []).map((mark) => ({ from: samples - mark.startCount, to: mark.endCount === null ? 0 : samples - mark.endCount }));
}

/** How many packets went missing between two sequence numbers that arrived one after the other. */
export function packetsMissing(previous: number, next: number): number {
  const gap = ((next - previous) >>> 0) - 1;
  // A number that goes backwards is a restarted counter, not billions of lost packets.
  return gap > 0 && gap < 0x8000_0000 ? gap : 0;
}

function onMotion(batch: ImuBatch): void {
  if (lastSeq !== null && !batch.streamBoundary) lostPackets += packetsMissing(lastSeq, batch.seq);
  lastSeq = batch.seq;
  const newest = batch.samples[batch.samples.length - 1];
  if (newest) {
    leads.push(batch.arrivalMs * 1000 - newest.tDevUs);
    if (leads.length > LEADS) leads.shift();
    settleMarks();
  }
  for (const sample of batch.samples) {
    const at = traceHead * 6;
    traceValues.set(sample.accelG, at);
    traceValues.set(sample.gyroDps, at + 3);
    if (sample.qvarMv !== null) {
      traceQvar[traceHead] = sample.qvarMv;
      qvarSeen = true;
    }
    traceHead = (traceHead + 1) % TRACE;
    if (traceSize < TRACE) traceSize += 1;
    if (recorder) {
      recorder.times.push(sample.tDevUs);
      recorder.values.push(...sample.accelG, ...sample.gyroDps);
      if (sample.qvarMv !== null) recorder.qvar.push(sample.qvarMv);
    }
  }
  samples += batch.samples.length;
  // Packets come a hundred times a second; the pages only need the counts a few times a second.
  const now = Date.now();
  if (now - published > 120) {
    published = now;
    set({ samples, lostPackets });
  }
}

function resetCounts(): void {
  samples = 0;
  lostPackets = 0;
  lastSeq = null;
  leads = [];
  traceHead = 0;
  traceSize = 0;
  qvarSeen = false;
  set({ samples: 0, lostPackets: 0 });
}

onSession((session: RingSession) => {
  session.on('imu', onMotion);
  session.on('touch', (touch) => set({ touch }));
  session.on('log', (log) => set({ logs: [log, ...get().logs].slice(0, 200) }));
});

// When the link is gone for good the stream is gone with it; what was recorded so far is kept.
useRing.subscribe((state, before) => {
  if (state.link !== 'offline' || before.link === 'offline') return;
  if (recorder) void finishRecording();
  set({ stream: null, switching: false, touch: null });
});

function online(): RingSession | null {
  if (hold.firmware) {
    notify(t('戒指正在更新固件，更新完再试。'));
    return null;
  }
  const session = currentSession();
  if (session?.isConnected) return session;
  notify(t('戒指没有连接。'));
  return null;
}

/** Start the motion stream for one of the two pages. Resolves to whether it is running. */
export async function startStream(owner: 'live' | 'record', profile: StreamProfile, odrHz: number): Promise<boolean> {
  const session = online();
  if (!session || get().switching) return false;
  set({ switching: true });
  try {
    if (get().stream) await session.stopImuStream(false);
    resetCounts();
    // Record packs twelve samples into a packet, realtime two (ringsdk/ringsdk/ring.py:65-84).
    await session.startImuStream(profile, { ...DEFAULT_IMU_CONFIG, odrHz, batchSize: profile === 'record' ? 12 : 2 });
    set({ stream: owner });
    return true;
  } catch (error) {
    set({ stream: null });
    notify(describe(error));
    return false;
  } finally {
    set({ switching: false });
  }
}

export async function stopStream(): Promise<void> {
  if (!get().stream || get().switching) return;
  set({ switching: true });
  try {
    await currentSession()?.stopImuStream();
  } catch (error) {
    notify(describe(error));
  } finally {
    set({ stream: null, switching: false, samples, lostPackets });
  }
  // The session takes the link to idle, except while touch frames are still wanted: then it leaves the link as
  // the stream had it (@synolabs/ringsdk, RingSession.stopImuStream), and settleTouch puts it back afterwards.
}

// The first protocol version whose firmware keeps the idle link fast enough for touch frames. Protocol 0.1.1 and
// that idle link came with the same firmware, 0.2.0 (SynoRing/ring-firmware 04a3e7e and a8d71fe); the ring
// reports no capability for it.
const FAST_IDLE_PROTO = 101;

// How many open pages want touch frames, and what the ring was last told, per session.
let touchWatchers = 0;
let touchOn: RingSession | null = null;
// The session whose link was taken off idle for the frames, to be put back when they stop.
let touchRaised: RingSession | null = null;
let touchQueue: Promise<void> = Promise.resolve();

/**
 * Bring the ring in line with whether any page wants touch frames.
 *
 * On firmware 0.1.0 the frames need a faster link than the idle one: untouched, the strip is reported 20 times a
 * second, and that idle link, one connection event every 360 to 400 ms, carried 6 or 7 frames an event when it
 * was measured on a ringv4 board. The backlog grows until the ring's Bluetooth buffers are full, and then
 * commands are not answered in time either. So on those rings the link goes to the realtime profile before the
 * frames are asked for. From firmware 0.2.0 the idle link has an event every 30 to 45 ms and the ring sends one
 * frame for each, the newest (ring-firmware src/stream_profile.c, IDLE_SETTINGS): plenty for the pages here, so
 * the link is left alone. Either way the link goes back to idle once neither frames nor a stream want it.
 */
async function settleTouch(): Promise<void> {
  const session = currentSession();
  if (!session?.isConnected) {
    touchOn = null;
    return;
  }
  const want = touchWatchers > 0;
  if (want === (touchOn === session)) return;
  try {
    if (want) {
      const slowIdle = (session.info?.protoVersion ?? 0) < FAST_IDLE_PROTO;
      // A running stream has set the link its own way, and that is fast enough.
      if (slowIdle && !get().stream) {
        await session.setProfile('realtime');
        touchRaised = session;
      }
      await session.enableNotifications('touch');
      touchOn = session;
    } else {
      touchOn = null;
      await session.disableNotifications('touch');
      const raised = touchRaised === session;
      touchRaised = null;
      // A stream that stopped while the frames were wanted has left the link as it was.
      if (!get().stream && (raised || session.status?.profile !== LinkProfile.IDLE)) await session.setProfile('idle');
    }
  } catch (error) {
    // The pages work without the touch strip.
    console.warn(`[dev] touch frames ${want ? 'on' : 'off'}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * A page starts or stops wanting touch frames; each `true` is matched by one `false`. Touch needs no start
 * command (ringsdk/ringsdk/ring.py:461-463). Changes are applied one after the other, so that one page closing
 * while another opens cannot leave the ring sending frames over the idle link.
 */
export function watchTouch(on: boolean): Promise<void> {
  touchWatchers = Math.max(0, touchWatchers + (on ? 1 : -1));
  if (!on && touchWatchers === 0) set({ touch: null });
  touchQueue = touchQueue.then(settleTouch);
  return touchQueue;
}

export async function startRecording(label: string, odrHz: number): Promise<boolean> {
  if (recorder || !(await startStream('record', 'record', odrHz))) return false;
  recorder = { label: label.trim() || t('未命名'), startedAt: Date.now(), odrHz, times: [], values: [], qvar: [], marks: [] };
  set({ recordingSince: recorder.startedAt, marks: 0, markOpen: false });
  return true;
}

async function finishRecording(): Promise<RecordingMeta | null> {
  const taken = recorder;
  recorder = null;
  set({ recordingSince: null, marks: 0, markOpen: false });
  if (!taken || taken.times.length === 0) return null;
  // A stretch still open when the recording stops ends with it, one sample period after the last sample.
  const end = (taken.times[taken.times.length - 1] ?? 0) + Math.round(1e6 / taken.odrHz);
  const marks: RecordingMark[] = taken.marks.flatMap((mark) => (mark.startUs === null ? [] : [{ id: mark.id, startUs: mark.startUs, endUs: mark.endUs ?? end }]));
  const ring = useRing.getState();
  const saved = ring.rings.find((entry) => entry.serial === (ring.active ?? ring.selected));
  const meta: RecordingMeta = {
    id: `${taken.startedAt}-${Math.random().toString(36).slice(2, 8)}`,
    label: taken.label,
    startedAt: taken.startedAt,
    // By the ring's own clock, which is what the samples are stamped with.
    durationMs: ((taken.times[taken.times.length - 1] ?? 0) - (taken.times[0] ?? 0)) / 1000 + 1000 / taken.odrHz,
    odrHz: taken.odrHz,
    accelFsG: DEFAULT_IMU_CONFIG.accelFsG,
    gyroFsDps: DEFAULT_IMU_CONFIG.gyroFsDps,
    samples: taken.times.length,
    lostPackets,
    marks,
    qvar: taken.qvar.length === taken.times.length,
    ringName: saved?.name ?? '',
    serial: saved?.serial ?? '',
  };
  const data: RecordingData = { tDevUs: Float64Array.from(taken.times), values: Float32Array.from(taken.values) };
  // Kept as the ring sent it, whatever the chart was showing.
  if (taken.qvar.length === taken.times.length) data.qvarMv = Float32Array.from(taken.qvar);
  await saveRecording(meta, data);
  return meta;
}

/** Stop the stream and keep what was recorded. Null when nothing arrived. */
export async function stopRecording(): Promise<RecordingMeta | null> {
  await stopStream();
  try {
    return await finishRecording();
  } catch (error) {
    notify(t('录制没能保存：{describe}', { describe: describe(error) }));
    return null;
  }
}

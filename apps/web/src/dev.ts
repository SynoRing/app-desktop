// Developer mode: the ring's raw streams (motion, touch, log) and recordings of them.
import { DEFAULT_IMU_CONFIG, type ImuBatch, type LogMessage, type RingSession, type TouchFrame } from '@synoring/core';
import { create } from 'zustand';
import { DEVELOPER, load, save } from './persist';
import { saveRecording, type RecordingMeta } from './recordings';
import { currentSession, describe, notify, onSession, useRing } from './store';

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

// ---- counting and recording ----

let samples = 0;
let lostPackets = 0;
let lastSeq: number | null = null;
let published = 0;

interface Recorder {
  label: string;
  startedAt: number;
  odrHz: number;
  times: number[];
  values: number[];
}
let recorder: Recorder | null = null;

/** How many packets went missing between two sequence numbers that arrived one after the other. */
export function packetsMissing(previous: number, next: number): number {
  const gap = ((next - previous) >>> 0) - 1;
  // A number that goes backwards is a restarted counter, not billions of lost packets.
  return gap > 0 && gap < 0x8000_0000 ? gap : 0;
}

function onMotion(batch: ImuBatch): void {
  if (lastSeq !== null && !batch.streamBoundary) lostPackets += packetsMissing(lastSeq, batch.seq);
  lastSeq = batch.seq;
  for (const sample of batch.samples) {
    const at = traceHead * 6;
    traceValues.set(sample.accelG, at);
    traceValues.set(sample.gyroDps, at + 3);
    traceHead = (traceHead + 1) % TRACE;
    if (traceSize < TRACE) traceSize += 1;
    if (recorder) {
      recorder.times.push(sample.tDevUs);
      recorder.values.push(...sample.accelG, ...sample.gyroDps);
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
  traceHead = 0;
  traceSize = 0;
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
  const session = currentSession();
  if (session?.isConnected) return session;
  notify('戒指没有连接。');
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
}

/** Ask the ring for touch frames, or stop asking. Touch needs no start command (ringsdk/ringsdk/ring.py:461-463). */
export async function watchTouch(on: boolean): Promise<void> {
  const session = currentSession();
  if (!session?.isConnected) return;
  try {
    if (on) await session.enableNotifications('touch');
    else await session.disableNotifications('touch');
  } catch {
    // The page works without the touch strip.
  }
  if (!on) set({ touch: null });
}

export async function startRecording(label: string, odrHz: number): Promise<boolean> {
  if (recorder || !(await startStream('record', 'record', odrHz))) return false;
  recorder = { label: label.trim() || '未命名', startedAt: Date.now(), odrHz, times: [], values: [] };
  set({ recordingSince: recorder.startedAt });
  return true;
}

async function finishRecording(): Promise<RecordingMeta | null> {
  const taken = recorder;
  recorder = null;
  set({ recordingSince: null });
  if (!taken || taken.times.length === 0) return null;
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
    ringName: saved?.name ?? '',
    serial: saved?.serial ?? '',
  };
  await saveRecording(meta, { tDevUs: Float64Array.from(taken.times), values: Float32Array.from(taken.values) });
  return meta;
}

/** Stop the stream and keep what was recorded. Null when nothing arrived. */
export async function stopRecording(): Promise<RecordingMeta | null> {
  await stopStream();
  try {
    return await finishRecording();
  } catch (error) {
    notify(`录制没能保存：${describe(error)}`);
    return null;
  }
}

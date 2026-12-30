// How the Qvar channel is prepared for the eye. The ring sends the electrode's potential as it is: an offset
// that drifts, mains hum on top (the firmware switches on no filter, ringv1/src/imu.c:40-45), and somewhere in
// it whatever the hand does. Nothing here touches what is recorded.

/** The chip's 16-bit reading at 78 counts to the millivolt (ringv1/include/imu_fifo.h:23, ringv1.proto:29-31). */
export const QVAR_LIMIT_MV = 32767 / 78;
export const MAINS_HZ = 50;
/** The scale steps the chart moves through. */
export const QVAR_STEPS = [5, 10, 20, 50, 100, 200, 420];

export type QvarMode = 'raw' | 'level' | 'clean';

// Slower than this counts as the offset drifting, not as something happening on the hand.
const BASELINE_HZ = 0.3;
const NOTCH_Q = 6;

/** The slowly moving offset under the signal: a one-pole low-pass, started on the first value. */
export function baselineOf(values: Float32Array, odrHz: number): Float32Array {
  const out = new Float32Array(values.length);
  const k = 1 - Math.exp((-2 * Math.PI * BASELINE_HZ) / odrHz);
  let level = values[0] ?? 0;
  for (let i = 0; i < values.length; i += 1) {
    level += k * ((values[i] ?? 0) - level);
    out[i] = level;
  }
  return out;
}

/** Whether mains hum can be told from the signal at this rate: it has to lie below half the sample rate. */
export function mainsVisible(odrHz: number): boolean {
  return odrHz > MAINS_HZ * 2.2;
}

/** A narrow notch at the mains frequency (a second-order section; Bristow-Johnson's audio cookbook form). */
export function withoutMains(values: Float32Array, odrHz: number): Float32Array {
  if (!mainsVisible(odrHz)) return values;
  const w = (2 * Math.PI * MAINS_HZ) / odrHz;
  const alpha = Math.sin(w) / (2 * NOTCH_Q);
  const a0 = 1 + alpha;
  const b0 = 1 / a0, b1 = (-2 * Math.cos(w)) / a0, a1 = b1, a2 = (1 - alpha) / a0;
  const out = new Float32Array(values.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < values.length; i += 1) {
    const x = values[i] ?? 0;
    const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    out[i] = y;
  }
  return out;
}

/**
 * How strong the mains hum is, as the amplitude in millivolts of the 50 Hz part of the newest 0.4 s (twenty
 * whole periods). Null when the rate is too low to see it, or there is not that much signal yet.
 */
export function mainsAmplitude(values: Float32Array, odrHz: number): number | null {
  const n = Math.round(odrHz * 0.4);
  if (!mainsVisible(odrHz) || values.length < n) return null;
  const from = values.length - n;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += values[from + i] ?? 0;
  mean /= n;
  let re = 0, im = 0;
  for (let i = 0; i < n; i += 1) {
    const v = (values[from + i] ?? 0) - mean;
    const at = (2 * Math.PI * MAINS_HZ * i) / odrHz;
    re += v * Math.cos(at);
    im += v * Math.sin(at);
  }
  return (2 * Math.hypot(re, im)) / n;
}

export interface QvarView {
  /** The newest `span` values as the chosen mode shows them, oldest first; fewer while little has arrived. */
  shown: Float32Array;
  /** The newest value as shown; null with no data. */
  current: number | null;
  peakToPeak: number | null;
  /** The offset under the newest value, millivolts. */
  baseline: number | null;
  mains: number | null;
  /** A raw value among those shown sits at the end of the chip's range. */
  clipped: boolean;
}

/**
 * Prepare the chart. `raw` should reach back further than `span` where it can: the filters need a second or
 * two of run-up, which then stays off the chart.
 */
export function qvarView(raw: Float32Array, odrHz: number, mode: QvarMode, span: number): QvarView {
  const from = Math.max(0, raw.length - span);
  if (raw.length === 0) return { shown: raw, current: null, peakToPeak: null, baseline: null, mains: null, clipped: false };
  const baseline = baselineOf(raw, odrHz);
  let values = raw;
  if (mode !== 'raw') {
    values = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) values[i] = (raw[i] ?? 0) - (baseline[i] ?? 0);
    if (mode === 'clean') values = withoutMains(values, odrHz);
  }
  const shown = values.subarray(from);
  let low = Infinity, high = -Infinity, clipped = false;
  for (let i = from; i < raw.length; i += 1) {
    const v = values[i] ?? 0;
    low = Math.min(low, v);
    high = Math.max(high, v);
    if (Math.abs(raw[i] ?? 0) >= QVAR_LIMIT_MV - 0.5) clipped = true;
  }
  return {
    shown,
    current: shown[shown.length - 1] ?? null,
    peakToPeak: high - low,
    baseline: baseline[baseline.length - 1] ?? null,
    mains: mainsAmplitude(raw, odrHz),
    clipped,
  };
}

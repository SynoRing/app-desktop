// The arithmetic of touch calibration, apart from any ring: what the six readings say while the strip is free,
// what a sweep of the finger looks like, and which gain and thresholds follow. Readings are the firmware's
// difference counts, 0 to 255 per electrode, left to right (ringsdk/docs/data-models.md:34).
import type { TouchConfig } from '@synoring/core';

export interface Reading {
  /** The ring's own clock, milliseconds. */
  tMs: number;
  sensors: number[];
}

/** Counts stop at 255 (ringv1/src/touch.c:47); a reading this high has probably lost its top. */
export const CLIPPED = 250;
// Counts per unit of capacitance at gain settings 0 to 3, relative to setting 3:
// 0.1, 0.2, 0.3, 0.4 pF per 50 counts (ringv1/proto/ringv1.proto, TouchConfig.sensitivity).
export const GAIN = [4, 2, 4 / 3, 1];
// The strongest reading a gain may give: measured, and when only worked out from another gain.
export const MAX_MEASURED = 240;
const MAX_PREDICTED = 220;
// What the ring accepts as an electrode's own gain, percent (ringv1/proto/ringv1.proto:201-204).
const GAIN_PCT_MIN = 25;
export const GAIN_PCT_MAX = 400;
// Where the thresholds sit relative to the weakest reading of a sweep. The firmware's defaults are
// 180 / 140 / 50 against a full scale of 255 (ringv1/include/touch_tracker.h:13), which is these shares.
const ENTER_SHARE = 180 / 255;
const HOLD_SHARE = 140 / 255;
const FLOOR_SHARE = 50 / 255;
/**
 * The touch chip's own threshold, in counts (ringv1/src/touch.c:61-63, 280-291). The ring waits for the chip's
 * interrupt only while its enter threshold is at or above this; below, it has to poll the strip (ringv1/src/main.c:87-98).
 */
export const CHIP_THRESHOLD = 128;
// How close to the weakest reading of a sweep the enter threshold may be pushed to reach the chip's threshold.
const ENTER_SHARE_MAX = 0.8;

const peak = (reading: Reading): number => Math.max(0, ...reading.sensors);
const strongest = (reading: Reading): number => reading.sensors.indexOf(peak(reading));

/** The highest reading seen while nothing touches the strip. */
export function restNoise(readings: Reading[]): number {
  return readings.reduce((max, reading) => Math.max(max, peak(reading)), 0);
}

/**
 * Whether the strip looks free: readings low and steady. A baseline that has drifted reads steady but not low,
 * so `steadyOnly` accepts that too.
 */
export function isQuiet(readings: Reading[], steadyOnly = false): boolean {
  if (readings.length < 3) return false;
  const peaks = readings.map(peak);
  const high = Math.max(...peaks);
  const low = Math.min(...peaks);
  return high - low <= (steadyOnly ? 6 : 15) && (steadyOnly || high < 60);
}

/** The reading above which the strip counts as touched, given its idle noise. */
export function contactLevel(noise: number): number {
  return Math.max(3 * noise + 6, 16);
}

/** Where along the strip the finger is, 0 to 1, from one reading; null when nothing is above `level`. */
export function fingerAt(reading: Reading, level: number): number | null {
  const top = peak(reading);
  if (top < level) return null;
  const floor = level / 2;
  let sum = 0;
  let moment = 0;
  reading.sensors.forEach((value, i) => {
    const weight = Math.max(0, value - floor);
    sum += weight;
    moment += i * weight;
  });
  return sum > 0 ? moment / sum / (reading.sensors.length - 1) : null;
}

/** Follows the readings and hands back each touch, start to lift, once it has ended. */
export class Contacts {
  private run: Reading[] = [];
  private lowSince: number | null = null;

  constructor(
    private readonly level: number,
    private readonly endGapMs = 150,
  ) {}

  get touching(): boolean {
    return this.run.length > 0;
  }

  /** The readings of the touch in progress. */
  get current(): readonly Reading[] {
    return this.run;
  }

  feed(reading: Reading): Reading[] | null {
    const top = peak(reading);
    if (!this.touching) {
      if (top >= this.level) {
        this.run = [reading];
        this.lowSince = null;
      }
      return null;
    }
    // Falling a little under the level mid-sweep is not a lift.
    if (top >= this.level * 0.6) {
      this.lowSince = null;
      this.run.push(reading);
      return null;
    }
    this.lowSince ??= reading.tMs;
    if (reading.tMs - this.lowSince < this.endGapMs) return null;
    const done = this.run;
    this.run = [];
    this.lowSince = null;
    return done;
  }
}

export interface Sweep {
  durationMs: number;
  frames: number;
  /** Per electrode: it was the strongest one at some moment, clearly above the contact level. */
  covered: boolean[];
  /** Per electrode: its highest reading. */
  peaks: number[];
  /** The weakest moment of the sweep: the strongest electrode's reading at its lowest, ends trimmed. */
  valley: number;
  /** The highest reading of any electrode. */
  max: number;
}

export function sweepOf(run: readonly Reading[], level: number): Sweep {
  const electrodes = run[0]?.sensors.length ?? 6;
  const covered = Array.from({ length: electrodes }, () => false);
  const peaks = Array.from({ length: electrodes }, () => 0);
  for (const reading of run) {
    if (peak(reading) >= level) covered[strongest(reading)] = true;
    reading.sensors.forEach((value, i) => {
      if (value > peaks[i]!) peaks[i] = value;
    });
  }
  // The finger arrives and leaves through weak readings; the thresholds must fit what lies between.
  const trim = Math.floor(run.length * 0.15);
  const core = run.slice(trim, run.length - trim).map(peak).sort((a, b) => a - b);
  const valley = core.length ? core[Math.floor(core.length * 0.1)]! : 0;
  return {
    durationMs: run.length ? run[run.length - 1]!.tMs - run[0]!.tMs : 0,
    frames: run.length,
    covered,
    peaks,
    valley,
    max: Math.max(0, ...peaks),
  };
}

export type SweepFault = 'tap' | 'fast' | 'partial';

/**
 * Why a touch cannot serve as a sweep, or null when it can. Electrodes marked in `skip` do not have to be passed:
 * the person has agreed that they cannot be read.
 */
export function sweepFault(sweep: Sweep, minMs = 400, skip: readonly boolean[] = []): SweepFault | null {
  const wanted = sweep.covered.map((_, i) => i).filter((i) => !skip[i]);
  const passed = (i: number | undefined): boolean => i !== undefined && sweep.covered[i]!;
  if (sweep.durationMs < minMs || sweep.frames < 8) {
    // Reaching both ends in no time is a sweep done too fast; anything else that short is a tap.
    return passed(wanted[0]) && passed(wanted[wanted.length - 1]) ? 'fast' : 'tap';
  }
  if (wanted.every(passed)) return null;
  return sweep.durationMs < minMs * 2 ? 'fast' : 'partial';
}

/** Whether a touch lasted long enough to be a try at a sweep, whatever it passed. */
export function sweepTry(sweep: Sweep, minMs = 400): boolean {
  return sweep.durationMs >= minMs && sweep.frames >= 8;
}

/**
 * The electrodes that none of the given tries passed, when they are few enough to be the strip's doing rather
 * than the finger's: an electrode far from the shell reads so faintly that its neighbour always reads stronger.
 * Null when there is nothing of the kind to ask about.
 */
export function unreachable(tries: readonly Sweep[], skip: readonly boolean[] = [], atMost = 2): boolean[] | null {
  if (tries.length === 0) return null;
  const missing = tries[0]!.covered.map((_, i) => !skip[i] && tries.every((sweep) => !sweep.covered[i]));
  const count = missing.filter(Boolean).length;
  return count >= 1 && count <= atMost ? missing : null;
}

/** Readings as the ring's tracker sees them: each electrode times its gain, in percent (ringv1/src/touch_tracker.c:30-38). */
export function scaled(readings: readonly Reading[], gains: readonly number[] | null): Reading[] {
  if (!gains) return [...readings];
  return readings.map((reading) => ({ tMs: reading.tMs, sensors: reading.sensors.map((value, i) => Math.trunc((value * (gains[i] ?? 100)) / 100)) }));
}

/** What one round of sweeps at one gain found. */
export interface Measurement {
  noise: number;
  /** The weakest reading a finger on the strip gives: between two electrodes, or on the weakest electrode. */
  valley: number;
  max: number;
  /** The weakest electrode's highest reading. */
  weakest: number;
  /** Each electrode's highest reading, left to right. */
  peaks: number[];
}

/** An electrode this much weaker than the strongest one is worth telling the person about. */
export const UNEVEN_BELOW = 0.75;

/**
 * How much each electrode's reading would have to be multiplied to match the strongest one. Assembly leaves some
 * electrodes further from the shell than others, and those read weaker under the same finger.
 */
export function electrodeWeights(peaks: number[]): number[] {
  const top = Math.max(1, ...peaks);
  return peaks.map((value) => top / Math.max(1, value));
}

/** `ignore` marks electrodes that are left out: the thresholds do not have to reach down to them. */
export function measure(sweeps: Sweep[], noise: number, ignore: readonly boolean[] = []): Measurement {
  const electrodes = sweeps[0]?.peaks.length ?? 0;
  const best = Array.from({ length: electrodes }, (_, i) => Math.max(...sweeps.map((sweep) => sweep.peaks[i]!)));
  const counted = best.filter((_, i) => !ignore[i]);
  return {
    noise,
    // An electrode at the end of the strip is passed while the finger arrives or leaves, which the sweep's own
    // valley leaves out. The thresholds still have to sit below the best that electrode can read.
    valley: Math.min(...sweeps.map((sweep) => sweep.valley), ...counted),
    max: Math.max(...sweeps.map((sweep) => sweep.max)),
    weakest: Math.min(...counted),
    peaks: best,
  };
}

/**
 * Which chip setting each electrode should get, as an offset from the strip's setting `level` (0 or negative:
 * more gain). An electrode clearly weaker than the strongest one moves to the setting that is worked out to
 * bring it closest to the strongest, without getting near the 255 cap. The steps are coarse (1.33, 1.5 and 2
 * times), so what is left over is for the electrode's own gain; and since the reading at another setting is
 * only worked out, the result has to be measured before it is trusted. An electrode that shows no sign of a
 * finger at all is left alone.
 */
export function electrodeLevels(peaks: readonly number[], level: number, noise: number): number[] {
  const top = Math.max(1, ...peaks);
  return peaks.map((value) => {
    if (value <= 2 * noise + 4 || value >= top * UNEVEN_BELOW) return 0;
    let best = level;
    let error = Math.abs(Math.log(value / top));
    for (let chip = level - 1; chip >= 0; chip -= 1) {
      const predicted = (value * GAIN[chip]!) / GAIN[level]!;
      if (predicted > MAX_PREDICTED) break;
      const off = Math.abs(Math.log(predicted / top));
      if (off < error) {
        best = chip;
        error = off;
      }
    }
    return best - level;
  });
}

/**
 * The gain, in percent, that brings each electrode's strongest reading up to the strongest electrode's. An
 * electrode on which a finger does not reach the contact level is left at 100: multiplying it would mostly
 * multiply its noise.
 */
export function electrodeGains(peaks: readonly number[], noise: number, cap = GAIN_PCT_MAX): number[] {
  const top = Math.max(1, ...peaks);
  const level = contactLevel(noise);
  return peaks.map((value) => (value < level ? 100 : Math.max(GAIN_PCT_MIN, Math.min(cap, Math.round((100 * top) / value)))));
}

/** What a round recorded: the strip at rest, then each sweep, reading by reading. */
export interface Capture {
  idle: Reading[];
  runs: Reading[][];
}

/**
 * What the ring's tracker would make of a capture with the given electrode gains: the measurement its thresholds
 * have to fit, and the electrodes it would still never see as the one under the finger.
 */
export function levelled(capture: Capture, gains: readonly number[] | null): { measurement: Measurement; leftOut: boolean[] } {
  const noise = restNoise(scaled(capture.idle, gains));
  const level = contactLevel(noise);
  const sweeps = capture.runs.map((run) => sweepOf(scaled(run, gains), level));
  const leftOut = (sweeps[0]?.covered ?? []).map((_, i) => sweeps.every((sweep) => !sweep.covered[i]));
  return { measurement: measure(sweeps, noise, leftOut), leftOut };
}

/**
 * The gain to use, given what has been measured so far: the highest one whose strongest reading stays clear of
 * the 255 cap. A gain not measured yet is judged by scaling the nearest measurement that was not clipped, and
 * has to be measured before it is trusted, which is what `measured: false` asks for.
 */
export function pickGain(measured: ReadonlyMap<number, Measurement>): { gain: number; measured: boolean } {
  const clear = [...measured].filter(([, m]) => m.max < CLIPPED);
  for (let gain = 0; gain < GAIN.length; gain += 1) {
    const known = measured.get(gain);
    if (known) {
      if (known.max <= MAX_MEASURED) return { gain, measured: true };
      continue;
    }
    // With every measurement clipped there is nothing to scale from: go straight to the lowest gain, below.
    if (clear.length === 0) continue;
    const [from, basis] = clear.reduce((a, b) => (Math.abs(a[0] - gain) <= Math.abs(b[0] - gain) ? a : b));
    if ((basis.max * GAIN[gain]!) / GAIN[from]! <= MAX_PREDICTED) return { gain, measured: false };
  }
  // Even the lowest gain clips: it is still the best there is.
  return { gain: GAIN.length - 1, measured: measured.has(GAIN.length - 1) };
}

/**
 * Thresholds for a measured gain, or null when a finger does not stand out from the noise enough to set any.
 * The release time is not something a sweep can tell, so it is kept.
 */
export function thresholdsFor(m: Measurement, gain: number, releaseMs: number): TouchConfig | null {
  let enterThreshold = Math.min(255, Math.round(m.valley * ENTER_SHARE));
  if (enterThreshold < CHIP_THRESHOLD && CHIP_THRESHOLD <= m.valley * ENTER_SHARE_MAX) enterThreshold = CHIP_THRESHOLD;
  const holdThreshold = Math.round(m.valley * HOLD_SHARE);
  const noiseFloor = Math.max(Math.round(m.valley * FLOOR_SHARE), 2 * m.noise + 4);
  if (enterThreshold < 3 * m.noise + 10 || noiseFloor + 3 > holdThreshold || holdThreshold + 3 > enterThreshold) return null;
  return { enterThreshold, holdThreshold, noiseFloor, releaseMs, sensitivity: gain };
}

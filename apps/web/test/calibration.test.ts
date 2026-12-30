import { SimulatedRing, type SimulatedRingOptions } from '@synoring/core/sim';
import type { TouchConfig } from '@synoring/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Contacts,
  contactLevel,
  electrodeGains,
  electrodeLevels,
  electrodeWeights,
  isQuiet,
  levelled,
  measure,
  pickGain,
  sweepFault,
  sweepOf,
  thresholdsFor,
  unreachable,
  type Measurement,
  type Reading,
} from '../src/calibration/analyze';
import { answerSkip, cancelCalibration, revertCalibration, startCalibration, timing, useCalibration } from '../src/calibration/run';
import { startStream, stopStream } from '../src/dev';
import { TOUCH_RESTORE, load } from '../src/persist';
import { attach, currentSession, disconnect, setSensitivity, useRing } from '../src/store';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const m = (noise: number, valley: number, max: number): Measurement => ({ noise, valley, max, weakest: valley, peaks: [max, max, max, max, max, valley] });

/** Readings of a finger crossing an even strip in `frames` steps, `peak` counts under the finger. */
function crossing(peak: number, frames: number, stepMs = 50, from = 0, to = 1): Reading[] {
  return Array.from({ length: frames }, (_, k) => {
    const at = from + ((to - from) * k) / (frames - 1);
    return { tMs: k * stepMs, sensors: [0, 1, 2, 3, 4, 5].map((i) => Math.round(peak * Math.exp(-(((i / 5 - at) / 0.3) ** 2)))) };
  });
}

describe('reading a sweep', () => {
  it('finds every electrode and the weakest moment', () => {
    const sweep = sweepOf(crossing(200, 21), contactLevel(2));
    expect(sweep.covered).toEqual([true, true, true, true, true, true]);
    expect(sweep.max).toBe(200);
    // Between two electrodes the strongest one reads less than under the finger.
    expect(sweep.valley).toBeGreaterThan(160);
    expect(sweep.valley).toBeLessThan(200);
    expect(sweepFault(sweep)).toBeNull();
  });
  it('tells a tap, a rushed sweep and a half sweep apart', () => {
    const level = contactLevel(2);
    expect(sweepFault(sweepOf(crossing(200, 5, 50, 0.4, 0.4), level))).toBe('tap');
    expect(sweepFault(sweepOf(crossing(200, 6, 30), level))).toBe('fast');
    expect(sweepFault(sweepOf(crossing(200, 21, 50, 0, 0.5), level))).toBe('partial');
  });
  it('splits readings into touches', () => {
    const contacts = new Contacts(contactLevel(2), 150);
    const idle = (tMs: number): Reading => ({ tMs, sensors: [1, 0, 2, 0, 1, 0] });
    const stream = [idle(0), ...crossing(200, 21).map((r) => ({ ...r, tMs: r.tMs + 50 })), idle(1100), idle(1150), idle(1200), idle(1300)];
    const ended = stream.map((reading) => contacts.feed(reading)).filter(Boolean);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toHaveLength(21);
  });
  it('knows a free strip from a touched one', () => {
    const steady = (value: number): Reading[] => Array.from({ length: 6 }, (_, k) => ({ tMs: k * 50, sensors: [value, 0, 0, 0, 0, 0] }));
    expect(isQuiet(steady(4))).toBe(true);
    expect(isQuiet(steady(120))).toBe(false);
    // A baseline that drifted reads high but steady.
    expect(isQuiet(steady(120), true)).toBe(true);
    expect(isQuiet(crossing(200, 8), true)).toBe(false);
  });
});

describe('an uneven strip', () => {
  it('reports each electrode and the weight that would level it', () => {
    const level = contactLevel(2);
    const uneven = crossing(200, 41).map((reading) => ({ ...reading, sensors: reading.sensors.map((value, i) => Math.round(value * [1, 1, 0.9, 0.8, 0.6, 0.5][i]!)) }));
    const found = measure([sweepOf(uneven, level)], 2);
    expect(found.peaks).toEqual([200, 200, 180, 160, 120, 100]);
    expect(found.weakest).toBe(100);
    // The thresholds follow the weak end, not the strong one.
    expect(found.valley).toBeLessThanOrEqual(100);
    expect(electrodeWeights(found.peaks).map((weight) => Number(weight.toFixed(2)))).toEqual([1, 1, 1.11, 1.25, 1.67, 2]);
  });
});

describe('evening out the electrodes', () => {
  const shaped = (shares: number[], peak = 200, frames = 41): Reading[] =>
    crossing(peak, frames).map((reading) => ({ ...reading, sensors: reading.sensors.map((value, i) => Math.round(value * shares[i]!)) }));
  const idle: Reading[] = Array.from({ length: 6 }, (_, k) => ({ tMs: k * 50, sensors: [2, 1, 0, 2, 1, 2] }));

  it('gives a clearly weaker electrode the chip setting that brings it closest to the strongest', () => {
    // At setting 2 one step up is 1.5 times: 140 becomes 210, 80 becomes 120; two steps up would pass the cap.
    expect(electrodeLevels([200, 194, 184, 168, 140, 80], 2, 3)).toEqual([0, 0, 0, 0, -1, -1]);
    // At setting 3, 60 counts are 80, 120 and 240 further up: 120 is the closest that stays clear of the cap.
    expect(electrodeLevels([150, 150, 150, 150, 150, 60], 3, 3)).toEqual([0, 0, 0, 0, 0, -2]);
  });
  it('leaves alone what is only a little weaker, has no finger on it at all, or has no setting left', () => {
    expect(electrodeLevels([175, 202, 189, 201, 182, 163], 2, 3)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(electrodeLevels([200, 200, 200, 200, 200, 8], 2, 3)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(electrodeLevels([200, 200, 200, 200, 200, 80], 0, 3)).toEqual([0, 0, 0, 0, 0, 0]);
  });
  it('works out the gain that lifts each electrode to the strongest', () => {
    expect(electrodeGains([200, 200, 180, 160, 120, 100], 2)).toEqual([100, 100, 111, 125, 167, 200]);
    // No further than the ring accepts, or than asked.
    expect(electrodeGains([200, 200, 200, 200, 200, 30], 2)[5]).toBe(400);
    expect(electrodeGains([200, 200, 200, 200, 200, 30], 2, 150)[5]).toBe(150);
    // Below the contact level there is nothing but noise to multiply.
    expect(electrodeGains([200, 200, 200, 200, 200, 9], 2)[5]).toBe(100);
  });
  it('sees which electrodes a sweep cannot reach, and that a gain brings one back', () => {
    // The right end reads 40 %: its neighbour, at 64 % of 0.7, is always stronger.
    const run = shaped([1, 0.97, 0.92, 0.84, 0.7, 0.4]);
    const sweep = sweepOf(run, contactLevel(2));
    expect(sweep.covered).toEqual([true, true, true, true, true, false]);
    expect(sweepFault(sweep)).toBe('partial');
    expect(sweepFault(sweep, 400, [false, false, false, false, false, true])).toBeNull();
    const raw = levelled({ idle, runs: [run] }, null);
    expect(raw.leftOut).toEqual([false, false, false, false, false, true]);
    const gains = electrodeGains(raw.measurement.peaks, raw.measurement.noise);
    const evened = levelled({ idle, runs: [run] }, gains);
    expect(evened.leftOut).toEqual([false, false, false, false, false, false]);
    expect(Math.min(...evened.measurement.peaks)).toBeGreaterThan(195);
    // With the electrodes alike the thresholds no longer have to stoop to the weak end.
    expect(evened.measurement.valley).toBeGreaterThan(raw.measurement.valley);
  });
  it('asks only about one or two electrodes that every try missed', () => {
    const level = contactLevel(2);
    const missLast = sweepOf(shaped([1, 1, 1, 1, 1, 0.3]), level);
    const whole = sweepOf(shaped([1, 1, 1, 1, 1, 1]), level);
    const half = sweepOf(crossing(200, 41, 50, 0, 0.5), level);
    expect(unreachable([missLast, missLast, missLast])).toEqual([false, false, false, false, false, true]);
    // Reached once: then it can be reached.
    expect(unreachable([missLast, whole, missLast])).toBeNull();
    // Half the strip missing is a finger that stopped short.
    expect(unreachable([half, half, half])).toBeNull();
    // Already agreed to skip: nothing new to ask.
    expect(unreachable([missLast, missLast, missLast], [false, false, false, false, false, true])).toBeNull();
  });
});

describe('choosing the gain', () => {
  it('keeps a gain that reads well', () => {
    expect(pickGain(new Map([[1, m(3, 170, 215)]]))).toEqual({ gain: 1, measured: true });
  });
  it('goes to the lowest gain when the reading is clipped, then back up as far as the numbers allow', () => {
    const measured = new Map([[1, m(3, 255, 255)]]);
    expect(pickGain(measured)).toEqual({ gain: 3, measured: false });
    measured.set(3, m(3, 120, 150));
    // 150 counts at the lowest gain are 200 one step up and 300 two steps up.
    expect(pickGain(measured)).toEqual({ gain: 2, measured: false });
    measured.set(2, m(3, 160, 200));
    expect(pickGain(measured)).toEqual({ gain: 2, measured: true });
  });
  it('raises the gain for a faint strip', () => {
    const measured = new Map([[3, m(2, 55, 70)]]);
    expect(pickGain(measured)).toEqual({ gain: 1, measured: false });
    measured.set(1, m(2, 110, 140));
    expect(pickGain(measured)).toEqual({ gain: 1, measured: true });
  });
  it('steps down when the predicted gain turns out too strong', () => {
    const measured = new Map([[3, m(2, 80, 105)], [1, m(2, 200, 252)]]);
    expect(pickGain(measured)).toEqual({ gain: 2, measured: false });
  });
  it('settles for the lowest gain when even that clips', () => {
    expect(pickGain(new Map([[3, m(2, 255, 255)]]))).toEqual({ gain: 3, measured: true });
  });
});

describe('choosing the thresholds', () => {
  it('keeps the proportions of the firmware defaults', () => {
    // A full-scale reading gives back the defaults themselves: 180 / 140 / 50.
    expect(thresholdsFor(m(2, 255, 255), 3, 40)).toEqual({ enterThreshold: 180, holdThreshold: 140, noiseFloor: 50, releaseMs: 40, sensitivity: 3 });
  });
  it('lifts the enter threshold to the chip threshold when there is room', () => {
    expect(thresholdsFor(m(2, 170, 220), 2, 40)).toMatchObject({ enterThreshold: 128, holdThreshold: 93, noiseFloor: 33 });
    // Not when that would sit too close to the weakest reading.
    expect(thresholdsFor(m(2, 140, 220), 2, 40)).toMatchObject({ enterThreshold: 99 });
  });
  it('keeps the noise floor above the noise', () => {
    expect(thresholdsFor(m(12, 120, 200), 2, 40)).toMatchObject({ noiseFloor: 28 });
  });
  it('gives up when a finger does not stand out from the noise', () => {
    expect(thresholdsFor(m(20, 60, 80), 0, 40)).toBeNull();
  });
});

describe('a whole calibration', () => {
  const saved = { ...timing };
  let moving = false;

  /** Sweeps a finger along the strip whenever the calibration asks for one. */
  async function finger(ring: SimulatedRing, pressure = 1): Promise<void> {
    moving = true;
    let forward = true;
    while (moving) {
      if (useCalibration.getState().phase !== 'sweep') {
        await wait(20);
        continue;
      }
      await wait(60);
      for (let k = 0; k <= 30 && moving; k += 1) {
        ring.touchAt(forward ? k / 30 : 1 - k / 30, pressure);
        await wait(20);
      }
      ring.touchAt(null);
      forward = !forward;
      await wait(250);
    }
  }

  async function finished(): Promise<void> {
    for (let i = 0; i < 1000; i += 1) {
      const { phase } = useCalibration.getState();
      if (phase === 'done' || phase === 'failed') return;
      await wait(20);
    }
    throw new Error(`calibration still at ${useCalibration.getState().phase}`);
  }

  async function connected(options: SimulatedRingOptions): Promise<SimulatedRing> {
    const ring = new SimulatedRing(options);
    await attach(ring);
    return ring;
  }

  /** What the ring itself makes of a finger at each place along the strip. */
  async function felt(ring: SimulatedRing, places: number[]): Promise<Array<number | null>> {
    const session = currentSession()!;
    await session.enableNotifications('touch');
    const out: Array<number | null> = [];
    for (const place of places) {
      ring.touchAt(place);
      out.push(await new Promise((resolve) => {
        const off = session.on('touch', (frame) => {
          off();
          resolve(frame.active ? frame.position : null);
        });
      }));
    }
    ring.touchAt(null);
    await session.disableNotifications('touch');
    return out;
  }

  beforeEach(async () => {
    Object.assign(timing, { quietMs: 220, noiseMs: 260, showMs: 0, hintAfterMs: 400, sweepTimeoutMs: 1500, liftTimeoutMs: 1500, driftAfterMs: 700, sweepMinMs: 300 });
    await disconnect();
    useRing.setState({ rings: [], selected: null, notice: null });
  });

  afterEach(async () => {
    moving = false;
    await cancelCalibration();
    await stopStream();
    Object.assign(timing, saved);
  });

  it('lowers the gain of a strip that reads too strongly and fits the thresholds', async () => {
    const ring = await connected({ fwVersion: '2.2.8', touch: { signal: 150, shares: [0.86, 1, 0.94, 1, 0.9, 0.8], noise: 3, drift: [6, 0, 9, 3, 0, 5], config: { sensitivity: 1 } } });
    const before = { ...ring.touchConfig };
    // Before: between two electrodes the default thresholds lose the finger at the strip's weak end.
    expect((await felt(ring, [0.9]))[0]).not.toBeNull();
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(state.phase).toBe('done');
    expect(state.baseline).toBe('command');
    expect(state.before).toEqual(before);
    // Clipped at the gain it had, measured at the lowest, then one step up: 150 counts become 200.
    expect(state.rounds.map((round) => round.gain)).toEqual([1, 3, 2]);
    expect(state.after!.sensitivity).toBe(2);
    expect(ring.touchConfig).toEqual(state.after);
    expect(useRing.getState().status!.touchConfig).toEqual(state.after);
    const { enterThreshold, holdThreshold, noiseFloor } = state.after!;
    expect(noiseFloor).toBeLessThan(holdThreshold);
    expect(holdThreshold).toBeLessThan(enterThreshold);
    expect(enterThreshold).toBeLessThan(state.rounds[2]!.valley);
    expect(noiseFloor).toBeGreaterThan(2 * state.rounds[2]!.noise);
    expect(load(TOUCH_RESTORE, null)).toBeNull();
    moving = false;
    await wait(400);
    // After: the ring follows the finger everywhere, in order.
    const places = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
    const positions = await felt(ring, places);
    expect(positions.every((position) => position !== null)).toBe(true);
    positions.forEach((position, i) => {
      // The firmware's centroid cannot reach the very ends of the strip: there the neighbours are all on one side.
      expect(Math.abs(position! - places[i]!)).toBeLessThan(i === 0 || i === places.length - 1 ? 0.12 : 0.06);
      if (i > 0) expect(position!).toBeGreaterThan(positions[i - 1]!);
    });
  }, 30_000);

  it('raises the gain of a faint strip, on firmware without the recalibrate command', async () => {
    const ring = await connected({ fwVersion: '2.2.6', touch: { signal: 70, shares: [0.9, 1, 1, 0.95, 1, 0.85], noise: 2 } });
    // Before: the default thresholds never see this finger.
    expect(await felt(ring, [0.2, 0.5])).toEqual([null, null]);
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(state.baseline).toBe('toggle');
    expect(state.rounds.map((round) => round.gain)).toEqual([3, 1]);
    expect(state.after!.sensitivity).toBe(1);
    expect(ring.touchConfig).toEqual(state.after);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.3, 0.5, 0.9, 1])).every((position) => position !== null)).toBe(true);
  }, 30_000);

  it('fits the thresholds to the weak end of a strip assembled unevenly', async () => {
    // One end sits further from the shell: the same finger reads less than half as strongly there.
    const ring = await connected({ fwVersion: '2.2.8', touch: { signal: 200, shares: [1, 1, 0.9, 0.8, 0.6, 0.45], noise: 2 } });
    expect((await felt(ring, [1]))[0]).toBeNull();
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    const round = state.rounds[state.rounds.length - 1]!;
    expect(round.peaks[5]).toBeLessThan(round.peaks[0]! / 2);
    expect(state.after!.enterThreshold).toBeLessThan(round.peaks[5]!);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.2, 0.5, 0.8, 0.9, 1])).every((position) => position !== null)).toBe(true);
  }, 30_000);

  /** Answers the question about unreachable electrodes whenever it comes up, and keeps what was asked. */
  function answering(replies: boolean[]): Array<{ missing: boolean[]; best: number[] }> {
    const asked: Array<{ missing: boolean[]; best: number[] }> = [];
    void (async () => {
      while (moving) {
        const { ask } = useCalibration.getState();
        if (ask) {
          asked.push(ask);
          answerSkip(replies[asked.length - 1] ?? true);
        }
        await wait(20);
      }
    })();
    return asked;
  }

  // The readings fall off towards the right end; the last electrode cannot be reached by a sweep.
  const SLOPED = { signal: 150, shares: [1, 0.97, 0.92, 0.84, 0.7, 0.4], noise: 3, drift: [6, 0, 9, 3, 0, 5], config: { sensitivity: 2 } };

  it('evens out a strip assembled unevenly, electrode by electrode, on firmware 2.2.9', async () => {
    const ring = await connected({ fwVersion: '2.2.9-sdk', touch: SLOPED });
    void finger(ring);
    const asked = answering([true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    // Three sweeps missed the last electrode before the question came; it was asked once.
    expect(asked.map((ask) => ask.missing)).toEqual([[false, false, false, false, false, true]]);
    expect(state.skipped).toEqual([false, false, false, false, false, true]);
    const after = state.after!;
    expect(after.sensitivity).toBe(2);
    // The two weakest electrodes got one chip step more; the round after measured what that gave.
    expect(after.electrodeSensitivityOffset).toEqual([0, 0, 0, 0, -1, -1]);
    expect(state.rounds.map((round) => round.offsets)).toEqual([[0, 0, 0, 0, 0, 0], [0, 0, 0, 0, -1, -1]]);
    // Their own gains do the rest: every electrode ends within a few counts of the strongest.
    expect(after.electrodeGainPct![5]).toBeGreaterThan(150);
    expect(Math.max(...state.evened) - Math.min(...state.evened)).toBeLessThan(8);
    expect(state.leftOut).toEqual([false, false, false, false, false, false]);
    expect(ring.touchConfig).toEqual(after);
    expect(load(TOUCH_RESTORE, null)).toBeNull();
    moving = false;
    await wait(400);
    // The ring now follows the finger to the weak end too, in order.
    const places = [0, 0.2, 0.4, 0.6, 0.8, 0.9, 1];
    const positions = await felt(ring, places);
    expect(positions.every((position) => position !== null)).toBe(true);
    positions.forEach((position, i) => {
      expect(Math.abs(position! - places[i]!)).toBeLessThan(i === 0 || i === places.length - 1 ? 0.12 : 0.06);
      if (i > 0) expect(position!).toBeGreaterThan(positions[i - 1]!);
    });
  }, 40_000);

  it('goes on without an end electrode that gives no reading, once the person agrees', async () => {
    const ring = await connected({ fwVersion: '2.2.9-sdk', touch: { signal: 200, shares: [1, 1, 1, 1, 1, 0.03], noise: 2 } });
    void finger(ring);
    // The first time the answer is "try again": nothing is skipped, and the question comes back.
    const asked = answering([false, true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(asked).toHaveLength(2);
    expect(asked[1]!.best[5]).toBeLessThan(contactLevel(2));
    expect(state.leftOut).toEqual([false, false, false, false, false, true]);
    // Nothing to multiply there: its settings stay as they were.
    expect(state.after!.electrodeSensitivityOffset).toEqual([0, 0, 0, 0, 0, 0]);
    expect(state.after!.electrodeGainPct![5]).toBe(100);
    // The thresholds fit the five that work.
    expect(state.after!.enterThreshold).toBeGreaterThan(100);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.2, 0.4, 0.6, 0.8])).every((position) => position !== null)).toBe(true);
  }, 40_000);

  it('older firmware can skip an electrode but not lift it', async () => {
    const ring = await connected({ fwVersion: '2.2.8', touch: { ...SLOPED, config: { sensitivity: 2 } } });
    void finger(ring);
    const asked = answering([true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(asked).toHaveLength(1);
    expect(state.leftOut).toEqual([false, false, false, false, false, true]);
    expect(state.after!.electrodeGainPct).toBeNull();
    expect(ring.touchConfig).toEqual(state.after);
  }, 40_000);

  it('starts from an even strip and, when cancelled, puts an earlier electrode calibration back', async () => {
    const earlier = { sensitivity: 2, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 0], electrodeGainPct: [150, 100, 100, 100, 100, 120] };
    const ring = await connected({ fwVersion: '2.2.9', touch: { signal: 150, noise: 2, config: earlier } });
    const before = ring.touchConfig;
    void startCalibration();
    for (let i = 0; i < 500 && ring.touchConfig.electrodeSensitivityOffset![0] !== 0; i += 1) await wait(20);
    expect(ring.touchConfig.electrodeSensitivityOffset).toEqual([0, 0, 0, 0, 0, 0]);
    // The ring has the settings before its answer reaches the app, which is when the run notes how the baseline was taken.
    for (let i = 0; i < 100 && useCalibration.getState().baseline === null; i += 1) await wait(20);
    expect(useCalibration.getState().baseline).toBe('gain');
    await cancelCalibration();
    expect(ring.touchConfig).toEqual(before);
    expect(load(TOUCH_RESTORE, null)).toBeNull();
  }, 30_000);

  it('moving the whole strip keeps electrodes on the scale', async () => {
    const ring = await connected({ fwVersion: '2.2.9', touch: { config: { sensitivity: 1, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 1] } } });
    // 0 - 1 would leave the scale: that electrode stops at the top setting, the others keep their distance.
    expect(await setSensitivity(0)).toBe(true);
    expect(ring.touchConfig).toMatchObject({ sensitivity: 0, electrodeSensitivityOffset: [0, 0, 0, 0, 0, 1] });
    expect(await setSensitivity(3)).toBe(true);
    expect(ring.touchConfig).toMatchObject({ sensitivity: 3, electrodeSensitivityOffset: [0, 0, 0, 0, 0, 0] });
  });

  it('leaves a strip that already reads well at its gain', async () => {
    const ring = await connected({ fwVersion: '2.2.8', touch: { signal: 210, noise: 2 } });
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.rounds.map((round) => round.gain)).toEqual([3]);
    expect(state.after!.sensitivity).toBe(3);
    // 210 counts leave room for the chip's own threshold.
    expect(state.after!.enterThreshold).toBeGreaterThanOrEqual(128);
  }, 30_000);

  it('cancelling puts the old settings back', async () => {
    const ring = await connected({ fwVersion: '2.2.8', touch: { signal: 150, noise: 3, config: { sensitivity: 1 } } });
    const before = { ...ring.touchConfig };
    void finger(ring);
    void startCalibration();
    for (let i = 0; i < 500 && ring.touchConfig.sensitivity === before.sensitivity; i += 1) await wait(20);
    expect(ring.touchConfig.sensitivity).not.toBe(before.sensitivity);
    expect(load<{ config: TouchConfig } | null>(TOUCH_RESTORE, null)?.config).toEqual(before);
    moving = false;
    ring.touchAt(null);
    await cancelCalibration();
    expect(ring.touchConfig).toEqual(before);
    expect(useCalibration.getState().phase).toBe('idle');
    expect(load(TOUCH_RESTORE, null)).toBeNull();
  }, 30_000);

  it('after a lost link, the old settings come back at the next connection', async () => {
    const ring = await connected({ fwVersion: '2.2.8', touch: { signal: 150, noise: 3, config: { sensitivity: 1 } } });
    const before = { ...ring.touchConfig };
    void finger(ring);
    void startCalibration();
    for (let i = 0; i < 500 && ring.touchConfig.sensitivity === before.sensitivity; i += 1) await wait(20);
    moving = false;
    ring.touchAt(null);
    ring.dropLink();
    await wait(50);
    expect(useCalibration.getState()).toMatchObject({ phase: 'failed', failure: 'disconnected', restored: false });
    for (let i = 0; i < 500 && useRing.getState().link !== 'online'; i += 1) await wait(20);
    for (let i = 0; i < 200 && load(TOUCH_RESTORE, null) !== null; i += 1) await wait(20);
    expect(ring.touchConfig).toEqual(before);
    expect(load(TOUCH_RESTORE, null)).toBeNull();
  }, 30_000);

  it('going back after a finished calibration restores the old settings', async () => {
    const ring = await connected({ fwVersion: '2.2.8', touch: { signal: 150, noise: 3, config: { sensitivity: 1 } } });
    const before = { ...ring.touchConfig };
    void finger(ring);
    void startCalibration();
    await finished();
    moving = false;
    ring.touchAt(null);
    expect(ring.touchConfig).not.toEqual(before);
    expect(await revertCalibration()).toBe(true);
    expect(ring.touchConfig).toEqual(before);
  }, 30_000);

  it('stops when the strip is never free', async () => {
    const ring = await connected({ fwVersion: '2.2.8' });
    const before = { ...ring.touchConfig };
    await currentSession()!.enableNotifications('touch');
    let on = true;
    // A finger that keeps moving: never low, never steady.
    void (async () => {
      for (let k = 0; on; k += 1) {
        ring.touchAt(0.3 + 0.4 * (k % 2));
        await wait(40);
      }
    })();
    void startCalibration();
    await finished();
    on = false;
    ring.touchAt(null);
    expect(useCalibration.getState()).toMatchObject({ phase: 'failed', failure: 'still', restored: true });
    expect(ring.touchConfig).toEqual(before);
  }, 30_000);

  it('stops when nobody touches the strip', async () => {
    await connected({ fwVersion: '2.2.8', touch: { config: { sensitivity: 0 } } });
    void startCalibration();
    await finished();
    expect(useCalibration.getState()).toMatchObject({ phase: 'failed', failure: 'untouched', restored: true });
  }, 30_000);

  it('does not start while the motion stream runs', async () => {
    const ring = await connected({ fwVersion: '2.2.8' });
    expect(await startStream('live', 'realtime', 240)).toBe(true);
    await startCalibration();
    expect(useCalibration.getState()).toMatchObject({ phase: 'failed', failure: 'streaming' });
    expect(ring.touchConfig.sensitivity).toBe(3);
  });
});

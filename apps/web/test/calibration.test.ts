import { SimulatedRing, type SimulatedRingOptions } from '@synolabs/ringsdk/sim';
import type { TouchConfig } from '@synolabs/ringsdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  contactLevel,
  Contacts,
  electrodeGains,
  electrodeWeights,
  flooded,
  isQuiet,
  levelled,
  measure,
  sweepFault,
  sweepOf,
  thresholdsFor,
  type Measurement,
  type Reading,
  unreachable,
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

  it('counts every electrode at the cap as under the finger', () => {
    const run: Reading[] = Array.from({ length: 12 }, (_, k) => ({ tMs: k * 50, sensors: k < 6 ? [255, 255, 120, 30, 0, 0] : [40, 130, 255, 255, 255, 90] }));
    expect(sweepOf(run, contactLevel(2)).covered).toEqual([true, true, true, true, true, false]);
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

describe('a finger that floods the strip', () => {
  const at = (...sensors: number[]) => ({ tMs: 0, sensors });
  it('is three electrodes at the cap at once, for more than a moment', () => {
    const three = at(255, 255, 252, 90, 20, 3);
    expect(flooded([[three, three, three]])).toBe(true);
    // Two at the cap is what a finger between two electrodes gives at a high gain.
    const two = at(255, 255, 180, 90, 20, 3);
    expect(flooded([[two, two, two, two]])).toBe(false);
    // A single reading does not make a flood.
    expect(flooded([[three, two, two]])).toBe(false);
    // An electrode the person chose to go without does not count.
    expect(flooded([[three, three, three]], [false, false, true, false, false, false])).toBe(false);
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

  /** Sweeps a finger along the strip whenever the calibration asks for one, resting `dwellMs` at each end. */
  async function finger(ring: SimulatedRing, pressure: number | (() => number) = 1, dwellMs = 0): Promise<void> {
    moving = true;
    let forward = true;
    while (moving) {
      if (useCalibration.getState().phase !== 'sweep') {
        await wait(20);
        continue;
      }
      await wait(60);
      for (let k = 0; k <= 30 && moving; k += 1) {
        ring.touchAt(forward ? k / 30 : 1 - k / 30, typeof pressure === 'number' ? pressure : pressure());
        await wait(k === 0 || k === 30 ? 20 + dwellMs : 20);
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
    Object.assign(timing, { quietMs: 220, noiseMs: 260, showMs: 0, hintAfterMs: 400, sweepTimeoutMs: 1500, lostAfterMs: 1200, liftTimeoutMs: 1500, driftAfterMs: 700, sweepMinMs: 300 });
    await disconnect();
    useRing.setState({ rings: [], selected: null, notice: null });
  });

  afterEach(async () => {
    moving = false;
    await cancelCalibration();
    await stopStream();
    Object.assign(timing, saved);
  });

  it('older firmware takes the strip a step down when the finger floods it, and fits the thresholds', async () => {
    const ring = await connected({ protoVersion: 100, touch: { signal: 150, shares: [0.86, 1, 0.94, 1, 0.9, 0.8], noise: 3, drift: [6, 0, 9, 3, 0, 5], config: { sensitivity: 1 } } });
    const before = { ...ring.touchConfig };
    // Before: between two electrodes the default thresholds lose the finger at the strip's weak end.
    expect((await felt(ring, [0.9]))[0]).not.toBeNull();
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(state.phase).toBe('done');
    // The strip starts at the highest gain whatever it had: the change of gain is the baseline.
    expect(state.baseline).toBe('gain');
    expect(state.before).toEqual(before);
    // At the highest gain 150 counts are 600 and every electrode under the finger is at the cap. One step down
    // the finger can be placed again, and nothing lower is tried.
    expect(state.rounds.map((round) => round.gain)).toEqual([0, 1]);
    expect(state.after!.sensitivity).toBe(1);
    expect(ring.touchConfig).toEqual(state.after);
    expect(useRing.getState().status!.touchConfig).toEqual(state.after);
    const { enterThreshold, holdThreshold, noiseFloor } = state.after!;
    expect(noiseFloor).toBeLessThan(holdThreshold);
    expect(holdThreshold).toBeLessThan(enterThreshold);
    expect(enterThreshold).toBeLessThan(state.rounds[1]!.valley);
    expect(noiseFloor).toBeGreaterThan(2 * state.rounds[1]!.noise);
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

  it('keeps the highest gain when it follows the finger, on firmware without the recalibrate command', async () => {
    const ring = await connected({ protoVersion: 100, touch: { signal: 70, shares: [0.9, 1, 1, 0.95, 1, 0.85], noise: 2, config: { sensitivity: 0 } } });
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(state.baseline).toBe('toggle');
    // Single electrodes reach the cap as the finger passes, but it can be followed: no lower gain is tried.
    expect(state.rounds.map((round) => round.gain)).toEqual([0]);
    expect(state.clipped).toBe(true);
    expect(state.after!.sensitivity).toBe(0);
    expect(ring.touchConfig).toEqual(state.after);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.3, 0.5, 0.9, 1])).every((position) => position !== null)).toBe(true);
  }, 30_000);

  it('fits the thresholds to the weak end of a strip assembled unevenly', async () => {
    // One end sits further from the shell: the same finger reads less than half as strongly there.
    const ring = await connected({ protoVersion: 100, touch: { signal: 200, shares: [1, 1, 0.9, 0.8, 0.6, 0.45], noise: 2 } });
    expect((await felt(ring, [1]))[0]).toBeNull();
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    const round = state.rounds[state.rounds.length - 1]!;
    expect(round.peaks[5]).toBeLessThan(round.peaks[0]!);
    expect(state.after!.enterThreshold).toBeLessThan(round.peaks[5]!);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.2, 0.5, 0.8, 0.9, 1])).every((position) => position !== null)).toBe(true);
  }, 30_000);

  /** Answers the question about unreachable electrodes whenever it comes up, and keeps what was asked. */
  function answering(replies: boolean[]): Array<{ missing: boolean[]; best: number[]; raised: boolean }> {
    const asked: Array<{ missing: boolean[]; best: number[]; raised: boolean }> = [];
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

  it('evens out a strip assembled unevenly, electrode by electrode, on a ring with protocol 0.1.1', async () => {
    const ring = await connected({ touch: SLOPED });
    void finger(ring);
    const asked = answering([true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    // At the highest gain no sweep reaches the last electrode: next to neighbours at the cap it always reads
    // weaker. That is not a question for the person, since turning those down brings it out.
    expect(asked).toEqual([]);
    expect(state.skipped).toEqual([false, false, false, false, false, false]);
    const after = state.after!;
    // The strip stays at the highest gain. The electrodes close to the shell go down step by step until they
    // leave the cap; the furthest one keeps all the gain there is.
    expect(after.sensitivity).toBe(0);
    expect(state.rounds.map((round) => round.offsets)).toEqual([[0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 0], [2, 2, 2, 2, 1, 0]]);
    expect(after.electrodeSensitivityOffset).toEqual([2, 2, 2, 2, 1, 0]);
    expect(state.clipped).toBe(false);
    // Their own gains do the rest: every electrode ends within a few counts of the strongest.
    expect(Math.max(...after.electrodeGainPct!)).toBeLessThan(160);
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
    const ring = await connected({ touch: { signal: 200, shares: [1, 1, 1, 1, 1, 0.03], noise: 2 } });
    void finger(ring);
    // The first time the answer is "try again": nothing is skipped, and the question comes back.
    const asked = answering([false, true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    // The question only came once the electrodes at the cap had been turned down and no longer hid it: it kept
    // the highest gain all along and still read some 24 counts, far behind its neighbour.
    expect(state.rounds.map((round) => round.offsets)).toEqual([[0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 0], [2, 2, 2, 2, 2, 0], [3, 3, 3, 3, 3, 0]]);
    expect(asked).toHaveLength(2);
    expect(asked.map((ask) => ask.raised)).toEqual([false, false]);
    expect(asked[1]!.best[5]).toBeLessThan(40);
    expect(state.leftOut).toEqual([false, false, false, false, false, true]);
    // Nothing to bring out there: its own settings end as they were.
    expect(state.after!.electrodeSensitivityOffset).toEqual([3, 3, 3, 3, 3, 0]);
    expect(state.after!.electrodeGainPct![5]).toBe(100);
    // The thresholds fit the five that work.
    expect(state.after!.enterThreshold).toBeGreaterThan(100);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.2, 0.4, 0.6, 0.8])).every((position) => position !== null)).toBe(true);
  }, 40_000);

  it('older firmware can skip an electrode but not lift it', async () => {
    const ring = await connected({ protoVersion: 100, touch: { ...SLOPED, config: { sensitivity: 2 } } });
    void finger(ring);
    const asked = answering([true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    // Not asked while the finger flooded the strip at the highest gain: only a step down, where it still was
    // the one electrode that could not be made out.
    expect(state.rounds.map((round) => round.gain)).toEqual([0, 1]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.raised).toBe(true);
    expect(state.after!.sensitivity).toBe(1);
    expect(state.leftOut).toEqual([false, false, false, false, false, true]);
    // A ring without per-electrode tuning reports the lists empty.
    expect(state.after!.electrodeGainPct).toEqual([]);
    expect(ring.touchConfig).toEqual(state.after);
  }, 40_000);

  // What a ring does whose electrodes sit deep: the highest gain floods, and a step down next to nothing is left.
  const DEEP = { signal: 150, noise: 2 };
  const faintBelowTop = (ring: SimulatedRing, pressure: number) => () => (ring.touchConfig.sensitivity === 0 ? 1 : pressure);

  it('goes back to the gain that followed the finger when a lower one feels nothing', async () => {
    const ring = await connected({ protoVersion: 100, touch: DEEP });
    // 300 counts times 0.03: under what counts as a touch.
    void finger(ring, faintBelowTop(ring, 0.03));
    void startCalibration();
    const started = Date.now();
    await finished();
    const state = useCalibration.getState();
    // Not waited out until the sweep times out, and not a failure: the lower gain is given up.
    expect(state.failure).toBeNull();
    expect(state.phase).toBe('done');
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(state.rounds.map((round) => round.gain)).toEqual([0]);
    expect(state.after!.sensitivity).toBe(0);
    expect(state.held).toEqual([true, true, true, true, true, true]);
    expect(state.clipped).toBe(true);
    expect(ring.touchConfig).toEqual(state.after);
    expect(load(TOUCH_RESTORE, null)).toBeNull();
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.4, 0.8, 1])).every((position) => position !== null)).toBe(true);
  }, 40_000);

  it('goes back as well when the lower gain follows the finger but leaves it too faint for thresholds', async () => {
    // A tenth of the pressure: 30 counts in the middle of the strip, 15 at its ends.
    const ring = await connected({ protoVersion: 100, touch: { ...DEEP, shares: [0.5, 0.6, 1, 1, 0.6, 0.5] } });
    void finger(ring, faintBelowTop(ring, 0.1));
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    // The lower gain was measured, and that is all: the run does not end as "too weak" over it.
    expect(state.failure).toBeNull();
    expect(state.rounds.map((round) => round.gain)).toEqual([0, 1]);
    expect(state.after!.sensitivity).toBe(0);
    expect(state.held.some(Boolean)).toBe(true);
    expect(ring.touchConfig).toEqual(state.after);
  }, 40_000);

  // A finger that is felt less far along the strip, and a far end at a twentieth of the near end.
  const FAR_END = { signal: 200, shares: [1, 1, 1, 0.5, 0.1, 0.05], noise: 1, reach: 0.15, config: { sensitivity: 0 } };

  it('older firmware stays at the highest gain when single electrodes reach the cap', async () => {
    const ring = await connected({ protoVersion: 100, touch: FAR_END });
    void finger(ring, 1, 80);
    const asked = answering([true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(asked).toEqual([]);
    // Protocol 0.1.0 has no recalibrate command either.
    expect(state.baseline).toBe('toggle');
    // The near electrodes are at the cap one or two at a time: the finger can be followed, so that is it.
    expect(state.rounds.map((round) => round.gain)).toEqual([0]);
    expect(state.after!.sensitivity).toBe(0);
    expect(state.held).toEqual([false, false, false, false, false, false]);
    expect(state.clipped).toBe(true);
    expect(state.leftOut).toEqual([false, false, false, false, false, false]);
    // The thresholds sit under the far end's 40 counts.
    expect(state.after!.enterThreshold).toBeLessThan(state.rounds[0]!.peaks[5]!);
    expect(ring.touchConfig).toEqual(state.after);
    moving = false;
    await wait(400);
    expect((await felt(ring, [0, 0.4, 0.8, 1])).every((position) => position !== null)).toBe(true);
  }, 60_000);

  it('a ring with protocol 0.1.1 turns down the electrodes at the cap and leaves the far ones all the gain', async () => {
    const ring = await connected({ touch: FAR_END });
    void finger(ring, 1, 80);
    const asked = answering([true]);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    expect(state.failure).toBeNull();
    expect(asked).toEqual([]);
    const after = state.after!;
    // The strip stays at the highest gain. The three near electrodes go down to where they read 200, each by
    // itself; the two far ones keep the highest gain and get the ring's own gain on top.
    expect(after.sensitivity).toBe(0);
    expect(after.electrodeSensitivityOffset!.slice(0, 3)).toEqual([3, 3, 3]);
    expect(after.electrodeSensitivityOffset!.slice(4)).toEqual([0, 0]);
    expect(after.electrodeGainPct![5]).toBeGreaterThan(300);
    expect(after.electrodeGainPct![4]).toBeGreaterThan(200);
    expect(state.leftOut).toEqual([false, false, false, false, false, false]);
    expect(state.clipped).toBe(false);
    expect(ring.touchConfig).toEqual(after);
    moving = false;
    await wait(400);
    const positions = await felt(ring, [0, 0.4, 0.8, 1]);
    expect(positions.every((position) => position !== null)).toBe(true);
    expect(positions[3]!).toBeGreaterThan(0.85);
  }, 60_000);

  it('starts from an even strip and, when cancelled, puts an earlier electrode calibration back', async () => {
    const earlier = { sensitivity: 2, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 0], electrodeGainPct: [150, 100, 100, 100, 100, 120] };
    const ring = await connected({ touch: { signal: 150, noise: 2, config: earlier } });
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
    const ring = await connected({ touch: { config: { sensitivity: 1, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 1] } } });
    // 0 - 1 would leave the scale: that electrode stops at the top setting, the others keep their distance.
    expect(await setSensitivity(0)).toBe(true);
    expect(ring.touchConfig).toMatchObject({ sensitivity: 0, electrodeSensitivityOffset: [0, 0, 0, 0, 0, 1] });
    expect(await setSensitivity(3)).toBe(true);
    expect(ring.touchConfig).toMatchObject({ sensitivity: 3, electrodeSensitivityOffset: [0, 0, 0, 0, 0, 0] });
  });

  it('older firmware stops going down as soon as the finger no longer floods the strip', async () => {
    const ring = await connected({ protoVersion: 100, touch: { signal: 210, noise: 2 } });
    void finger(ring);
    void startCalibration();
    await finished();
    const state = useCalibration.getState();
    // 840 and 420 counts flood the strip. At 280 the electrodes still reach the cap, two at a time, and the
    // finger can be placed: the lowest gain is not tried.
    expect(state.rounds.map((round) => round.gain)).toEqual([0, 1, 2]);
    expect(state.after!.sensitivity).toBe(2);
    expect(state.held).toEqual([false, false, false, false, false, false]);
    expect(state.after!.enterThreshold).toBeGreaterThanOrEqual(128);
  }, 30_000);

  it('cancelling puts the old settings back', async () => {
    const ring = await connected({ protoVersion: 100, touch: { signal: 150, noise: 3, config: { sensitivity: 1 } } });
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
    const ring = await connected({ protoVersion: 100, touch: { signal: 150, noise: 3, config: { sensitivity: 1 } } });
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
    const ring = await connected({ protoVersion: 100, touch: { signal: 150, noise: 3, config: { sensitivity: 2 } } });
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
    const ring = await connected({ protoVersion: 100 });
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
    await connected({ protoVersion: 100, touch: { config: { sensitivity: 0 } } });
    void startCalibration();
    await finished();
    expect(useCalibration.getState()).toMatchObject({ phase: 'failed', failure: 'untouched', restored: true });
  }, 30_000);

  it('does not start while the motion stream runs', async () => {
    const ring = await connected({ protoVersion: 100 });
    expect(await startStream('live', 'realtime', 240)).toBe(true);
    await startCalibration();
    expect(useCalibration.getState()).toMatchObject({ phase: 'failed', failure: 'streaming' });
    expect(ring.touchConfig.sensitivity).toBe(3);
  });
});

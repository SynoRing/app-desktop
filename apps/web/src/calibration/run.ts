// Touch calibration, step by step, against the connected ring: take a baseline, read the idle noise, have the
// person sweep a finger along the strip, choose the gain, check it with another sweep if it changed, even out the
// electrodes where the firmware can (2.2.9), then write thresholds that fit what was measured. An electrode that
// several sweeps in a row fail to reach is put to the person: skip it, or try again. The arithmetic is in ./analyze.
import { AckStatus, RingCommandError, RingTimeoutError, type RingSession, type TouchConfig, type TouchFrame } from '@synoring/core';
import { create } from 'zustand';
import { useDev } from '../dev';
import { TOUCH_RESTORE, load, save } from '../persist';
import { currentSession, describe, notify, useRing } from '../store';
import {
  CLIPPED,
  Contacts,
  GAIN_PCT_MAX,
  MAX_MEASURED,
  contactLevel,
  electrodeGains,
  electrodeLevels,
  fingerAt,
  isQuiet,
  levelled,
  measure,
  pickGain,
  restNoise,
  sweepFault,
  sweepOf,
  sweepTry,
  thresholdsFor,
  unreachable,
  type Capture,
  type Measurement,
  type Reading,
  type Sweep,
} from './analyze';

export type Phase = 'idle' | 'rest' | 'sweep' | 'adjust' | 'writing' | 'done' | 'failed';
/** Guidance while a step waits for the person: lift the finger, nothing felt, too fast, not end to end. */
export type Hint = 'lift' | 'none' | 'slower' | 'partial' | null;
export type Failure = 'still' | 'untouched' | 'timeout' | 'weak' | 'silent' | 'disconnected' | 'streaming' | 'unsupported' | 'error';
/** How the baseline was taken: the ring's own command, a change of gain, or going to another gain and back. */
export type Baseline = 'command' | 'gain' | 'toggle';

export interface CalibrationState {
  phase: Phase;
  hint: Hint;
  /** Live: the six readings, where the finger is (0 to 1), and the electrodes the sweep in progress has passed. */
  sensors: number[];
  finger: number | null;
  covered: boolean[];
  /** Sweeps done and wanted in this round. */
  sweep: number;
  sweeps: number;
  round: number;
  /** While the gain is being changed: which way, or that single electrodes are being set. */
  adjusting: 'lower' | 'raise' | 'electrodes' | null;
  /**
   * Set while the person is asked about electrodes that sweep after sweep did not reach: which ones, each
   * electrode's best reading in those sweeps, and the reading that counts as a touch.
   */
  ask: { missing: boolean[]; best: number[]; level: number } | null;
  /** Electrodes the person agreed to go on without. */
  skipped: boolean[];
  gain: number | null;
  before: TouchConfig | null;
  after: TouchConfig | null;
  /** What each round measured, in order, and each electrode's chip setting in that round relative to `gain`. */
  rounds: Array<Measurement & { gain: number; offsets: number[] }>;
  /** Once done: each electrode's strongest raw reading, the same as the ring's tracker sees it, and whether it is left out. */
  peaks: number[];
  evened: number[];
  leftOut: boolean[];
  baseline: Baseline | null;
  /** The result still reaches the 255 cap at the lowest gain. */
  clipped: boolean;
  failure: Failure | null;
  failureText: string;
  /** For an unexpected failure: what was being done, and the error as the ring layer worded it. */
  failureStep: Step | null;
  failureDetail: string;
  /** After a failure: whether the settings from before are back on the ring. */
  restored: boolean | null;
}

const BLANK = [false, false, false, false, false, false];
const INITIAL: CalibrationState = {
  phase: 'idle',
  hint: null,
  sensors: [0, 0, 0, 0, 0, 0],
  finger: null,
  covered: BLANK,
  sweep: 0,
  sweeps: 2,
  round: 0,
  adjusting: null,
  ask: null,
  skipped: BLANK,
  peaks: [],
  evened: [],
  leftOut: BLANK,
  gain: null,
  before: null,
  after: null,
  rounds: [],
  baseline: null,
  clipped: false,
  failure: null,
  failureText: '',
  failureStep: null,
  failureDetail: '',
  restored: null,
};

export const useCalibration = create<CalibrationState>(() => INITIAL);
const set = useCalibration.setState;
const get = useCalibration.getState;

/** How long each wait lasts, milliseconds. Tests shorten them. */
export const timing = {
  /** A window of readings that has to look free before the strip counts as free. */
  quietMs: 600,
  /** How long the idle noise is read. */
  noiseMs: 1200,
  /** Give up asking for the finger to be lifted. */
  liftTimeoutMs: 20_000,
  /** Readings that stay high but steady this long are a drifted baseline, not a finger. */
  driftAfterMs: 8000,
  /** Say that nothing is felt. */
  hintAfterMs: 8000,
  /** Give up waiting for a sweep. */
  sweepTimeoutMs: 40_000,
  /** A touch shorter than this is not a sweep. */
  sweepMinMs: 400,
  /** Readings under the contact level this long end a touch. */
  endGapMs: 150,
  /** A step that would flash by is shown at least this long. */
  showMs: 1200,
};

/** Sweeps in a row that miss the same electrodes before the person is asked about them. */
const ASK_AFTER = 3;

/** What a run is doing at the moment, so that a failure can say where it happened. */
export type Step = 'notify' | 'profile' | 'free' | 'baseline' | 'noise' | 'sweep' | 'gain' | 'electrodes' | 'write';
let step: Step = 'notify';
function at(next: Step): void {
  step = next;
  console.debug(`[calibration] ${next}`);
}

/** The run in progress stopped being the current one. */
class Stopped extends Error {}
class Failed extends Error {
  constructor(readonly why: Failure) {
    super(why);
  }
}

// Each start and each stop takes a new number; a run notices at its next step that it is no longer current.
let run = 0;
let detach: Array<() => void> = [];
let sink: ((reading: Reading) => void) | null = null;
let level = contactLevel(0);
let live: { session: RingSession; serial: string; before: TouchConfig } | null = null;

let answer: ((skip: boolean) => void) | null = null;

const ZERO = [0, 0, 0, 0, 0, 0];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const alike = (a: number[] | null | undefined, b: number[] | null | undefined): boolean => (!a || !b ? !a === !b : a.every((value, i) => value === b[i]));
const same = (a: TouchConfig | null | undefined, b: TouchConfig): boolean =>
  !!a &&
  a.enterThreshold === b.enterThreshold &&
  a.holdThreshold === b.holdThreshold &&
  a.noiseFloor === b.noiseFloor &&
  a.releaseMs === b.releaseMs &&
  a.sensitivity === b.sensitivity &&
  alike(a.electrodeSensitivityOffset, b.electrodeSensitivityOffset) &&
  alike(a.electrodeGainPct, b.electrodeGainPct);
/** Each electrode's chip setting. A change of any of them restarts the chip (ringv1/src/touch.c same_chip_sensitivity). */
const chip = (config: TouchConfig): number[] => ZERO.map((_, i) => config.sensitivity + (config.electrodeSensitivityOffset?.[i] ?? 0));
const sameChip = (a: TouchConfig | null | undefined, b: TouchConfig): boolean => !!a && alike(chip(a), chip(b));
const running = (phase: Phase): boolean => phase === 'rest' || phase === 'sweep' || phase === 'adjust' || phase === 'writing';

function current(token: number): void {
  if (token !== run) throw new Stopped();
}

function intake(frame: TouchFrame): void {
  const reading: Reading = { tMs: frame.tDevUs / 1000, sensors: frame.sensors };
  sink?.(reading);
  // Once calibrated, the dot shows what the ring itself makes of the touch; before that, what the readings say.
  const finger = get().phase === 'done' ? (frame.active ? frame.position : null) : fingerAt(reading, level);
  set({ sensors: frame.sensors, finger });
}

async function collect(token: number, ms: number): Promise<Reading[]> {
  const got: Reading[] = [];
  sink = (reading) => got.push(reading);
  await sleep(ms);
  sink = null;
  current(token);
  return got;
}

/**
 * Run a touch command, again if need be. The ring answers BUSY while a touch change or a power change is under
 * way (ringsdk/docs/api-reference.md:72). An answer can also fail to arrive in time, for one while the host is
 * changing the link's timing (ringv1/src/stream_profile.c:108-111); these commands set a state, so sending one
 * a second time does no harm.
 */
async function patient<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      const busy = error instanceof RingCommandError && error.status === AckStatus.BUSY;
      if (!(busy || error instanceof RingTimeoutError) || attempt >= 3) throw error;
      console.debug(`[calibration] ${step} again: ${error instanceof Error ? error.message : error}`);
      await sleep(busy ? 500 : 1000);
    }
  }
}

/** Wait until nothing touches the strip. */
async function free(token: number): Promise<void> {
  const started = Date.now();
  let silent = 0;
  at('free');
  for (;;) {
    const readings = await collect(token, timing.quietMs);
    const waited = Date.now() - started;
    if (readings.length < 3) {
      silent += 1;
      if (silent >= 4) throw new Failed('silent');
      continue;
    }
    if (isQuiet(readings)) return;
    const peaks = readings.map((reading) => Math.max(...reading.sensors));
    console.debug(`[calibration] strip not free: strongest reading ${Math.min(...peaks)} to ${Math.max(...peaks)}, last ${readings[readings.length - 1]!.sensors.join(' ')}`);
    if (waited > timing.driftAfterMs && isQuiet(readings, true)) return;
    if (waited > timing.liftTimeoutMs) throw new Failed('still');
    set({ hint: 'lift' });
  }
}

/**
 * Have the chip take a new baseline. Firmware 2.2.8 has a command for it; before that, the chip only does so
 * when its gain changes (ringv1/src/touch.c:308-317), so the gain goes to its neighbour and back.
 */
async function takeBaseline(token: number, session: RingSession, working: TouchConfig): Promise<Baseline> {
  at('baseline');
  // The ring still has electrode settings from an earlier calibration: going back to an even strip restarts the
  // chip, and that is a baseline.
  if (!sameChip(session.status?.touchConfig, working)) {
    await patient(() => session.setTouchConfig(working));
    return 'gain';
  }
  try {
    await patient(() => session.recalibrateTouch());
    return 'command';
  } catch (error) {
    if (!(error instanceof RingCommandError && error.status === AckStatus.UNSUPPORTED)) throw error;
  }
  current(token);
  const other = working.sensitivity === 3 ? 2 : working.sensitivity + 1;
  await patient(() => session.setTouchConfig({ ...working, sensitivity: other }));
  await patient(() => session.setTouchConfig(working));
  return 'toggle';
}

/** With the strip free, take a baseline if one is due, then read the idle noise. */
async function rest(token: number, session: RingSession, working: TouchConfig, fresh: boolean): Promise<Reading[]> {
  set({ phase: 'rest', hint: null, covered: BLANK, adjusting: null });
  const shown = Date.now();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await free(token);
    set({ hint: null });
    if (!fresh) {
      const how = await takeBaseline(token, session, working);
      current(token);
      if (!get().baseline) set({ baseline: how });
    } else if (!get().baseline) {
      set({ baseline: 'gain' });
    }
    at('noise');
    const readings = await collect(token, timing.noiseMs);
    if (readings.length < 3) throw new Failed('silent');
    if (isQuiet(readings)) {
      await sleep(Math.max(0, timing.showMs - (Date.now() - shown)));
      current(token);
      return readings;
    }
    // Something came down on the strip while it was being read: the baseline may hold it now.
    fresh = false;
    set({ hint: 'lift' });
  }
  throw new Failed('still');
}

/**
 * Wait for `want` sweeps of the finger from one end of the strip to the other. A clipped one ends the wait early.
 * When sweep after sweep misses the same one or two electrodes, the person is asked whether to go on without them.
 */
function sweeps(token: number, noise: number, want: number): Promise<{ found: Sweep[]; runs: Reading[][] }> {
  level = contactLevel(noise);
  let contacts = new Contacts(level, timing.endGapMs);
  const found: Sweep[] = [];
  const runs: Reading[][] = [];
  // Touches long enough to be sweeps that did not pass every electrode, newest last.
  let tries: Array<{ sweep: Sweep; run: Reading[] }> = [];
  let lastEvent = Date.now();
  let touched = false;
  at('sweep');
  set({ phase: 'sweep', hint: null, sweep: 0, sweeps: want, covered: BLANK, ask: null });
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => {
      clearInterval(watch);
      sink = null;
      answer = null;
      settle();
    };
    const take = (sweep: Sweep, run: Reading[]): void => {
      found.push(sweep);
      runs.push(run);
      set({ sweep: found.length, hint: null, covered: BLANK });
      if (found.length >= want || sweep.max >= CLIPPED) finish(() => resolve({ found, runs }));
    };
    const watch = setInterval(() => {
      if (token !== run) return finish(() => reject(new Stopped()));
      // The clock does not run while the question is up.
      if (get().ask) lastEvent = Date.now();
      const waited = Date.now() - lastEvent;
      if (waited > timing.sweepTimeoutMs) return finish(() => reject(new Failed(touched ? 'timeout' : 'untouched')));
      if (waited > timing.hintAfterMs && !contacts.touching && get().hint === null) set({ hint: 'none' });
    }, 100);
    sink = (reading) => {
      if (get().ask) return;
      const ended = contacts.feed(reading);
      if (contacts.touching) {
        touched = true;
        lastEvent = Date.now();
        set({ covered: sweepOf(contacts.current, level).covered, hint: get().hint === 'none' ? null : get().hint });
        return;
      }
      if (!ended) return;
      lastEvent = Date.now();
      const sweep = sweepOf(ended, level);
      const fault = sweepFault(sweep, timing.sweepMinMs, get().skipped);
      if (!fault) return take(sweep, ended);
      // A tap is just not a sweep; the other two tell the person what to change.
      set({ covered: BLANK, hint: fault === 'tap' ? get().hint : fault === 'fast' ? 'slower' : 'partial' });
      if (!sweepTry(sweep, timing.sweepMinMs)) return;
      tries = [...tries, { sweep, run: ended }].slice(-ASK_AFTER);
      const missing = tries.length >= ASK_AFTER ? unreachable(tries.map((one) => one.sweep), get().skipped) : null;
      if (!missing) return;
      const asked = tries;
      tries = [];
      answer = (skip) => {
        answer = null;
        contacts = new Contacts(level, timing.endGapMs);
        lastEvent = Date.now();
        if (!skip) return set({ ask: null, hint: null, covered: BLANK });
        const skipped = get().skipped.map((was, i) => was || missing[i]!);
        set({ ask: null, hint: null, covered: BLANK, skipped });
        // The sweeps that led to the question were whole ones apart from these electrodes: they count now.
        for (const one of asked) {
          if (found.length < want && !sweepFault(one.sweep, timing.sweepMinMs, skipped)) take(one.sweep, one.run);
        }
      };
      console.debug(`[calibration] asking about electrodes ${missing.map((miss, i) => (miss ? i + 1 : '')).join('')}`);
      set({
        hint: null,
        covered: BLANK,
        ask: { missing, best: missing.map((_, i) => Math.max(...asked.map((one) => one.sweep.peaks[i]!))), level },
      });
    };
  });
}

/** The person's answer to the question about electrodes that could not be reached. */
export function answerSkip(skip: boolean): void {
  answer?.(skip);
}

/** Change the strip's gain, or single electrodes' chip settings. The chip restarts and takes a new baseline, so the strip has to be free first. */
async function adjust(token: number, session: RingSession, working: TouchConfig, next: TouchConfig): Promise<TouchConfig> {
  const whole = next.sensitivity !== working.sensitivity;
  set({ phase: 'adjust', adjusting: !whole ? 'electrodes' : next.sensitivity > working.sensitivity ? 'lower' : 'raise', hint: null, covered: BLANK });
  const shown = Date.now();
  await free(token);
  set({ hint: null });
  at(whole ? 'gain' : 'electrodes');
  await patient(() => session.setTouchConfig(next));
  await sleep(Math.max(0, timing.showMs - (Date.now() - shown)));
  current(token);
  set({ gain: next.sensitivity });
  return next;
}

/** Put the settings from before the calibration back. False leaves them noted for the next connection. */
async function putBack(session: RingSession, before: TouchConfig): Promise<boolean> {
  try {
    if (!session.isConnected) return false;
    if (!same(session.status?.touchConfig, before)) {
      if (!sameChip(session.status?.touchConfig, before)) {
        // A gain change takes a baseline: give the finger a moment to leave, but do not wait for ever.
        for (let i = 0; i < 5; i += 1) {
          const got: Reading[] = [];
          sink = (reading) => got.push(reading);
          await sleep(timing.quietMs);
          sink = null;
          if (isQuiet(got) || got.length < 3) break;
        }
      }
      await patient(() => session.setTouchConfig(before));
    }
    save(TOUCH_RESTORE, null);
    return true;
  } catch {
    return false;
  }
}

/** Stop listening and let the ring go back to its slow idle link. */
async function leave(): Promise<void> {
  const session = live?.session;
  for (const off of detach) off();
  detach = [];
  sink = null;
  live = null;
  if (!session) return;
  try {
    // Also when the link is down: the session would turn touch back on by itself at the next connection.
    await session.disableNotifications('touch');
    if (session.isConnected && !useDev.getState().stream) await session.setProfile('idle');
  } catch {
    // The link went away; there is nothing left to tidy.
  }
}

function fail(failure: Failure, failureText = '', restored: boolean | null = null): void {
  set({ phase: 'failed', failure, failureText, restored, hint: null, adjusting: null, ask: null });
}

/** Run the whole calibration. Progress, the result and any failure show up in useCalibration. */
export async function startCalibration(): Promise<void> {
  if (running(get().phase)) return;
  await leave();
  const session = currentSession();
  const before = session?.status?.touchConfig ?? null;
  set({ ...INITIAL });
  if (!session?.isConnected || !session.info) return fail('disconnected');
  if (!before) return fail('unsupported');
  // A stream sets the link and the motion gate its own way; the two would get in each other's way.
  if (useDev.getState().stream) return fail('streaming');

  const token = (run += 1);
  const serial = session.info.serial;
  live = { session, serial, before };
  set({ phase: 'rest', before, gain: before.sensitivity });
  // Firmware 2.2.9 sets each electrode by itself. The run starts from an even strip, so that what it measures
  // is the strip and not an earlier calibration; the ring's own gains do not touch the readings it sends.
  const lists = !!before.electrodeGainPct;
  let working: TouchConfig = lists ? { ...before, electrodeSensitivityOffset: ZERO } : before;
  const measured = new Map<number, Measurement>();
  const captures = new Map<number, Capture>();
  const round = async (fresh: boolean, want: number): Promise<{ result: Measurement; capture: Capture }> => {
    if (get().rounds.length >= 9) throw new Failed('timeout');
    set({ round: get().rounds.length });
    const idle = await rest(token, session, working, fresh);
    const noise = restNoise(idle);
    const got = await sweeps(token, noise, want);
    const result = measure(got.found, noise, get().skipped);
    set({ rounds: [...get().rounds, { gain: working.sensitivity, offsets: working.electrodeSensitivityOffset ?? ZERO, ...result }] });
    return { result, capture: { idle, runs: got.runs } };
  };
  try {
    detach.push(session.on('touch', intake));
    at('notify');
    await session.enableNotifications('touch');
    at('profile');
    // The idle link delivers readings in bursts a third of a second apart; this one keeps them current.
    // It only makes the picture smoother, so a ring that will not switch does not stop the calibration.
    await patient(() => session.setProfile('realtime')).catch((error: unknown) => {
      console.warn(`[calibration] stays on the idle link: ${error instanceof Error ? error.message : error}`);
    });
    current(token);
    // From here the ring's settings may change. If this run is cut off, they are put back at the next connection.
    save(TOUCH_RESTORE, { serial, config: before });

    // First the whole strip: the highest gain at which the strongest electrode stays clear of the cap.
    let fresh = false;
    let chosen: number | null = null;
    for (let tries = 0; chosen === null; tries += 1) {
      if (tries >= 6) throw new Failed('timeout');
      let taken: { result: Measurement; capture: Capture };
      try {
        // The first round gets a sweep each way; a round that only checks a new gain gets one.
        taken = await round(fresh, tries === 0 ? 2 : 1);
      } catch (error) {
        // Nothing felt at all: with gain to spare, the finger may simply be too faint at this one.
        const higher = working.sensitivity - 1;
        if (!(error instanceof Failed && error.why === 'untouched') || higher < 0 || measured.has(higher)) throw error;
        working = await adjust(token, session, working, { ...working, sensitivity: higher });
        fresh = true;
        continue;
      }
      measured.set(working.sensitivity, taken.result);
      captures.set(working.sensitivity, taken.capture);
      const pick = pickGain(measured);
      if (pick.measured) chosen = pick.gain;
      else {
        working = await adjust(token, session, working, { ...working, sensitivity: pick.gain });
        fresh = true;
      }
    }

    // Then electrode by electrode. One that reads clearly weaker gets a chip setting of its own, and a sweep each
    // way shows what that really gives; one that then gets near the cap goes a step back.
    let capture = captures.get(chosen)!;
    let offsets = ZERO;
    if (lists) {
      const even = measured.get(chosen)!;
      let plan = electrodeLevels(even.peaks, chosen, even.noise);
      for (let tries = 0; tries < 3 && plan.some((offset) => offset !== 0); tries += 1) {
        working = await adjust(token, session, working, { ...working, sensitivity: chosen, electrodeSensitivityOffset: plan });
        const taken = await round(true, 2);
        const over = plan.map((offset, i) => offset < 0 && taken.result.peaks[i]! > MAX_MEASURED);
        if (!over.some(Boolean)) {
          capture = taken.capture;
          offsets = plan;
          break;
        }
        plan = plan.map((offset, i) => (over[i] ? offset + 1 : offset));
      }
    }

    // Last, the gain the ring applies to each electrode itself, and thresholds that fit the evened readings.
    // A gain multiplies an electrode's noise too; if no thresholds fit, the gains are held lower.
    const raw = levelled(capture, null);
    let gains: number[] | null = null;
    let fitted = raw;
    let target = lists ? null : thresholdsFor(raw.measurement, chosen, before.releaseMs);
    for (const cap of lists ? [GAIN_PCT_MAX, 300, 200, 150, 100] : []) {
      gains = electrodeGains(raw.measurement.peaks, raw.measurement.noise, cap);
      // An electrode that even its gain does not bring out is left as it is.
      const lost = levelled(capture, gains).leftOut;
      gains = gains.map((gain, i) => (lost[i] ? 100 : gain));
      fitted = levelled(capture, gains);
      target = thresholdsFor(fitted.measurement, chosen, before.releaseMs);
      if (target) break;
    }
    if (!target) throw new Failed('weak');
    if (lists) target = { ...target, electrodeSensitivityOffset: offsets, electrodeGainPct: gains };
    set({ phase: 'writing', hint: null, adjusting: null });
    // Going back to chip settings measured earlier restarts the chip once more.
    if (!sameChip(working, target)) await free(token);
    at('write');
    const after = await patient(() => session.setTouchConfig(target));
    save(TOUCH_RESTORE, null);
    current(token);
    set({
      phase: 'done',
      after,
      gain: after.sensitivity,
      peaks: raw.measurement.peaks,
      evened: fitted.measurement.peaks,
      leftOut: fitted.leftOut,
      clipped: raw.measurement.max >= CLIPPED,
      hint: null,
    });
  } catch (error) {
    if (error instanceof Stopped) return;
    if (token !== run) return;
    run += 1;
    sink = null;
    const offline = !session.isConnected;
    const failedAt = step;
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[calibration] failed at ${failedAt}: ${detail}`);
    const restored = offline ? false : await putBack(session, before);
    await leave();
    if (error instanceof Failed) fail(error.why, '', restored);
    else {
      fail(offline ? 'disconnected' : 'error', offline ? '' : describe(error), restored);
      set({ failureStep: failedAt, failureDetail: detail });
    }
  }
}

/** Stop a calibration in progress and put the ring's settings back. */
export async function cancelCalibration(): Promise<void> {
  const state = get();
  const held = live;
  run += 1;
  sink = null;
  if (running(state.phase) && held) {
    const restored = await putBack(held.session, held.before);
    if (!restored) notify('没能把触摸设置恢复原样，下次连上这枚戒指时会自动恢复。');
  }
  await leave();
  set({ ...INITIAL });
}

/** After a finished calibration: go back to the settings from before it. */
export async function revertCalibration(): Promise<boolean> {
  const { before } = get();
  const session = live?.session ?? currentSession();
  if (!before || !session) return false;
  run += 1;
  const restored = await putBack(session, before);
  if (restored) notify('已恢复校准前的触摸设置', true);
  else notify('没能恢复触摸设置。');
  if (restored) {
    await leave();
    set({ ...INITIAL });
  }
  return restored;
}

// The link dropping ends a run: nothing can be measured or written, and the old settings wait for the next connection.
// A ring coming online gets back the settings a cut-off calibration left noted for it.
useRing.subscribe((state, previous) => {
  if (state.link !== 'online' && running(get().phase)) {
    run += 1;
    sink = null;
    // Whether the ring still holds the old settings is not known here; the note for the next connection decides.
    fail('disconnected', '', load(TOUCH_RESTORE, null) === null ? null : false);
    void leave();
  }
  if (state.link === 'online' && previous.link !== 'online') void restorePending();
});

async function restorePending(): Promise<void> {
  const pending = load<{ serial: string; config: TouchConfig } | null>(TOUCH_RESTORE, null);
  const session = currentSession();
  if (!pending || !session?.isConnected || session.info?.serial !== pending.serial || running(get().phase)) return;
  try {
    if (!same(session.status?.touchConfig, pending.config)) {
      await patient(() => session.setTouchConfig(pending.config));
      notify('上次的触摸校准没有做完，已恢复校准前的设置', true);
    }
    save(TOUCH_RESTORE, null);
  } catch {
    // Still noted; the next connection tries again.
  }
}

// Touch calibration, step by step, against the connected ring: put the strip at the highest gain, take a
// baseline, read the idle noise, have the person sweep a finger along the strip, then weigh the electrodes one by
// one where the firmware can (protocol 0.1.1) and write thresholds that fit what was measured. The ring's build needs the
// high gain, so a gain that follows the finger is never traded for a lower one: there only an electrode at the
// cap is turned down, by itself; before that the whole strip goes a step down only when a finger floods it, and
// comes back when the step loses the finger. An electrode that cannot be made out at the highest gain is put to
// the person: skip it, or try again. The arithmetic is in ./analyze.
import { AckStatus, RingCommandError, RingTimeoutError, type RingSession, type TouchConfig, type TouchFrame } from '@synolabs/ringsdk';
import { create } from 'zustand';
import { useDev } from '../dev';
import { TOUCH_RESTORE, load, save } from '../persist';
import { currentSession, describe, hold, notify, useRing } from '../store';
import { t } from '../i18n';
import {
  CLIPPED,
  Contacts,
  GAIN_PCT_MAX,
  flooded,
  contactLevel,
  electrodeGains,
  fingerAt,
  isQuiet,
  levelled,
  measure,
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
export type Failure = 'still' | 'untouched' | 'timeout' | 'weak' | 'silent' | 'disconnected' | 'streaming' | 'updating' | 'unsupported' | 'error';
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
  /** While the gain is being changed: down a step because the finger floods the strip, or single electrodes only. */
  adjusting: 'lower' | 'electrodes' | null;
  /**
   * Set while the person is asked about electrodes that sweep after sweep did not reach, at the highest gain
   * there is: which ones, each electrode's best reading in those sweeps, the reading that counts as a touch,
   * and whether the gain was raised in this run to get there.
   */
  ask: { missing: boolean[]; best: number[]; level: number; raised: boolean } | null;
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
  /** Electrodes for whose sake the strip kept a higher gain than its strongest readings would call for. */
  held: boolean[];
  baseline: Baseline | null;
  /** The result still reaches the 255 cap. */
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
  held: BLANK,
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
  /** At a gain below one that worked: this long without a whole sweep, and the gain is taken as too low. */
  lostAfterMs: 8000,
  /** A touch shorter than this is not a sweep. */
  sweepMinMs: 400,
  /** Readings under the contact level this long end a touch. */
  endGapMs: 150,
  /** A step that would flash by is shown at least this long. */
  showMs: 1200,
};

/** Sweeps in a row that miss the same electrodes before that is taken as the strip's doing; two for an electrode that gave trouble before. */
const ASK_AFTER = 3;
const AGAIN_AFTER = 2;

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
type List = readonly number[] | null | undefined;
// A ring without per-electrode tuning reports its lists empty; a request may leave them out.
const filled = (list: List): list is readonly number[] => !!list && list.length > 0;
const alike = (a: List, b: List): boolean => (!filled(a) || !filled(b) ? filled(a) === filled(b) : a.every((value, i) => value === b[i]));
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
 * Have the chip take a new baseline. Protocol 0.1.1 has a command for it; before that, the chip only does so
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

interface Wanted {
  want: number;
  /** Electrodes that an earlier round already could not reach. */
  troubled: readonly boolean[];
  /**
   * Called when try after try misses the same electrodes, with those tries' readings: the electrodes to put to
   * the person, or null to go on without them and without asking.
   */
  judge: (missing: boolean[], runs: Reading[][]) => { about: boolean[]; raised: boolean } | null;
  /** A sweep that already shows what the round is for ends it, however many were wanted. */
  settles: (run: Reading[]) => boolean;
  /**
   * A higher gain already gave whole sweeps. The round is then given up as `lost` when this gain does not: the
   * person is not kept sliding over a strip that no longer feels the finger.
   */
  fallback: boolean;
}

interface Swept {
  found: Sweep[];
  runs: Reading[][];
  missed: boolean[];
  /** The round was given up: at this gain the finger could not be followed along the strip. */
  lost: boolean;
  /** Each electrode's strongest reading in the round. */
  strongest: number[];
}

/**
 * Wait for `want` sweeps of the finger from one end of the strip to the other, or one that settles the round.
 * When sweep after sweep misses the same one or two electrodes, `judge` says whether the round goes on without
 * them (they come back as `missed`) or the person is asked.
 */
function sweeps(token: number, noise: number, { want, troubled, judge, settles, fallback }: Wanted): Promise<Swept> {
  level = contactLevel(noise);
  let contacts = new Contacts(level, timing.endGapMs);
  const found: Sweep[] = [];
  const runs: Reading[][] = [];
  type Try = { sweep: Sweep; run: Reading[] };
  // Touches long enough to be sweeps that did not pass every electrode, newest last.
  let tries: Try[] = [];
  // Electrodes this round goes on without, unasked.
  let missed = BLANK;
  let settled = false;
  let lastEvent = Date.now();
  let since = Date.now();
  let touched = false;
  const strongest = [...ZERO];
  at('sweep');
  set({ phase: 'sweep', hint: null, sweep: 0, sweeps: want, covered: BLANK, ask: null });
  return new Promise((resolve, reject) => {
    const excused = (): boolean[] => get().skipped.map((skip, i) => skip || missed[i]!);
    const finish = (settle: () => void): void => {
      settled = true;
      clearInterval(watch);
      sink = null;
      answer = null;
      settle();
    };
    const take = (sweep: Sweep, run: Reading[]): void => {
      if (settled) return;
      found.push(sweep);
      runs.push(run);
      set({ sweep: found.length, hint: null, covered: BLANK });
      if (found.length >= want || settles(run)) finish(() => resolve({ found, runs, missed, lost: false, strongest }));
    };
    const giveUp = (why: string): void => {
      console.debug(`[calibration] gain too low: ${why}; strongest readings ${strongest.join(' ')}`);
      finish(() => resolve({ found, runs, missed, lost: true, strongest }));
    };
    // Go on without `gone`: the tries that led here were whole sweeps apart from those electrodes, and count now.
    const pass = (gone: boolean[], asked: Try[]): void => {
      missed = missed.map((was, i) => was || gone[i]!);
      set({ hint: null, covered: BLANK });
      for (const one of asked) {
        if (found.length < want && !sweepFault(one.sweep, timing.sweepMinMs, excused())) take(one.sweep, one.run);
      }
    };
    const watch = setInterval(() => {
      if (token !== run) return finish(() => reject(new Stopped()));
      // The clock does not run while the question is up.
      if (get().ask) lastEvent = since = Date.now();
      // A finger still on the strip gets twice the time before the round is given up under it.
      const sliding = Date.now() - since;
      if (fallback && found.length === 0 && sliding > timing.lostAfterMs * (contacts.touching ? 2 : 1)) {
        return giveUp(`no whole sweep in ${sliding} ms`);
      }
      const waited = Date.now() - lastEvent;
      if (waited > timing.sweepTimeoutMs) return finish(() => reject(new Failed(touched ? 'timeout' : 'untouched')));
      if (waited > timing.hintAfterMs && !contacts.touching && get().hint === null) set({ hint: 'none' });
    }, 100);
    sink = (reading) => {
      if (get().ask) return;
      reading.sensors.forEach((value, i) => {
        if (value > (strongest[i] ?? 0)) strongest[i] = value;
      });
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
      const fault = sweepFault(sweep, timing.sweepMinMs, excused());
      if (!fault) return take(sweep, ended);
      // A tap is just not a sweep; the other two tell the person what to change.
      set({ covered: BLANK, hint: fault === 'tap' ? get().hint : fault === 'fast' ? 'slower' : 'partial' });
      if (!sweepTry(sweep, timing.sweepMinMs)) return;
      tries = [...tries, { sweep, run: ended }].slice(-ASK_AFTER);
      if (fallback && found.length === 0) {
        const gone = (one: Try): number => one.sweep.covered.filter((hit, i) => !hit && !excused()[i]).length;
        // A slide that leaves out one or two electrodes is still the strip following the finger: the clock starts
        // again. Slide after slide that leaves out more, with a gain that read the whole strip to go back to, is
        // this gain's doing.
        if (gone(tries[tries.length - 1]!) <= 2) since = Date.now();
        else if (tries.length >= AGAIN_AFTER && tries.slice(-AGAIN_AFTER).every((one) => gone(one) > 2)) {
          return giveUp(`${AGAIN_AFTER} slides in a row missed more than two electrodes`);
        }
      }
      const missedBy = (count: number): boolean[] | null =>
        tries.length >= count ? unreachable(tries.slice(-count).map((one) => one.sweep), excused()) : null;
      const again = missedBy(AGAIN_AFTER);
      const missing = again?.every((miss, i) => !miss || troubled[i]) ? again : missedBy(ASK_AFTER);
      if (!missing) return;
      const asked = tries;
      tries = [];
      const verdict = judge(missing, asked.map((one) => one.run));
      if (!verdict) return pass(missing, asked);
      const { about } = verdict;
      answer = (skip) => {
        answer = null;
        contacts = new Contacts(level, timing.endGapMs);
        lastEvent = since = Date.now();
        set({ ask: null, hint: null, covered: BLANK });
        if (!skip) return;
        set({ skipped: get().skipped.map((was, i) => was || about[i]!) });
        pass(missing.map((miss, i) => miss && !about[i]), asked);
      };
      console.debug(`[calibration] asking about electrodes ${about.map((miss, i) => (miss ? i + 1 : '')).join('')}`);
      set({
        hint: null,
        covered: BLANK,
        ask: { missing: about, best: about.map((_, i) => Math.max(...asked.map((one) => one.sweep.peaks[i]!))), level, raised: verdict.raised },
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
  set({ phase: 'adjust', adjusting: whole ? 'lower' : 'electrodes', hint: null, covered: BLANK });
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
  if (hold.firmware) return fail('updating');

  const token = (run += 1);
  const serial = session.info.serial;
  live = { session, serial, before };
  set({ phase: 'rest', before, gain: before.sensitivity });
  // A ring with protocol 0.1.1 sets each electrode by itself. The run starts from an even strip, so that what it measures
  // is the strip and not an earlier calibration; the ring's own gains do not touch the readings it sends.
  const lists = filled(before.electrodeGainPct);
  let working: TouchConfig = lists ? { ...before, electrodeSensitivityOffset: ZERO } : before;
  const captures = new Map<number, Capture>();
  // What the run has learnt of each electrode at each chip setting it was tried at: its strongest reading, and
  // whether a finger on it could be made out there.
  const seen: Array<Map<number, { peak: number; read: boolean }>> = ZERO.map(() => new Map());
  let troubled = BLANK;
  const readAbove = (i: number, chipLevel: number): boolean => [...seen[i]!].some(([at, was]) => at < chipLevel && was.read);
  // The electrodes the ring could not make out in a capture. Its own gains count where it has them: an electrode
  // that never out-reads its neighbour does once it is multiplied.
  const unreadIn = (capture: Capture): boolean[] => {
    const raw = levelled(capture, null);
    return lists ? levelled(capture, electrodeGains(raw.measurement.peaks, raw.measurement.noise)).leftOut : raw.leftOut;
  };
  // Electrodes whose chip setting is no longer lowered: a lower one lost the finger there.
  let pinned = BLANK;
  /** Electrodes that reach the cap somewhere in these readings. */
  const atCap = (runs: Reading[][]): boolean[] =>
    ZERO.map((_, i) => !get().skipped[i] && runs.some((one) => one.some((reading) => reading.sensors[i]! >= CLIPPED)));
  // Null when the round was given up: the gain is too low for the finger to be followed.
  const round = async (fresh: boolean, want: number, fallback = false): Promise<{ result: Measurement; capture: Capture; unread: boolean[] } | null> => {
    if (get().rounds.length >= 9) throw new Failed('timeout');
    set({ round: get().rounds.length });
    const idle = await rest(token, session, working, fresh);
    const noise = restNoise(idle);
    const levels = chip(working);
    const got = await sweeps(token, noise, {
      want,
      troubled,
      fallback,
      // An electrode at the cap that gets a lower setting of its own: the next round measures it anyway.
      settles: (run) => lists && atCap([run]).some((hit, i) => hit && levels[i]! < 3 && !pinned[i]),
      judge: (missing, runs) => {
        // Not a question for the person while the run can still do something about it: next to electrodes at the
        // cap a weaker one is hidden until those are turned down, and one that a higher gain read goes back to it.
        const lowering = lists ? atCap(runs).some((hit, i) => hit && levels[i]! < 3 && !pinned[i]) : levels[0]! < 3 && flooded(runs, get().skipped);
        if (lowering) return null;
        const unread = unreadIn({ idle, runs });
        const about = missing.map((miss, i) => miss && unread[i]! && !readAbove(i, levels[i]!));
        // `raised`: the electrode was already tried at a higher gain than this one.
        return about.some(Boolean) ? { about, raised: about.some((miss, i) => miss && [...seen[i]!.keys()].some((at) => at < levels[i]!)) } : null;
      },
    });
    if (got.lost) {
      levels.forEach((at, i) => {
        const had = seen[i]!.get(at);
        seen[i]!.set(at, { peak: Math.max(had?.peak ?? 0, got.strongest[i] ?? 0), read: !!had?.read });
      });
      return null;
    }
    troubled = troubled.map((was, i) => was || got.missed[i]!);
    const capture = { idle, runs: got.runs };
    const skipped = get().skipped;
    const result = measure(got.found, noise, skipped.map((skip, i) => skip || got.missed[i]!));
    const unread = unreadIn(capture);
    levels.forEach((at, i) => {
      const had = seen[i]!.get(at);
      seen[i]!.set(at, { peak: Math.max(had?.peak ?? 0, result.peaks[i]!), read: !!had?.read || !unread[i] });
    });
    set({ rounds: [...get().rounds, { gain: working.sensitivity, offsets: filled(working.electrodeSensitivityOffset) ? [...working.electrodeSensitivityOffset] : ZERO, ...result }] });
    return { result, capture, unread: unread.map((miss, i) => miss && !skipped[i]) };
  };
  /** Electrodes a finger cannot be made out on at this gain, though a higher gain read them. */
  const lostAt = (gain: number): boolean[] =>
    seen.map((had, i) => !get().skipped[i] && had.get(gain)?.read === false && readAbove(i, gain));
  try {
    detach.push(session.on('touch', intake));
    at('profile');
    // Before the readings are asked for: the idle link cannot carry them as fast as the ring makes them, and
    // once they back up the ring answers commands late (see settleTouch in ../dev). A ring that will not
    // switch does not stop the calibration; the commands below are patient.
    await patient(() => session.setProfile('realtime')).catch((error: unknown) => {
      console.warn(`[calibration] stays on the idle link: ${error instanceof Error ? error.message : error}`);
    });
    current(token);
    at('notify');
    await session.enableNotifications('touch');
    current(token);
    // From here the ring's settings may change. If this run is cut off, they are put back at the next connection.
    save(TOUCH_RESTORE, { serial, config: before });

    // The ring's build puts the electrodes well under the shell, so the strip is read at the highest gain, and a
    // gain at which the finger can be followed along the strip is kept: nothing lower is tried for the strip.
    working = { ...working, sensitivity: 0 };
    set({ gain: 0 });
    const first = await round(false, 2);
    if (!first) throw new Failed('timeout');
    captures.set(0, first.capture);
    let strip = 0;
    let held = BLANK;
    let capture = first.capture;
    let offsets = ZERO;
    if (lists) {
      // Electrode by electrode: one that sits close to the shell and reads at the cap gets a lower chip setting
      // of its own, a step at a time, and a sweep each way shows what that gives. The ones further away keep
      // all the gain there is. A step that costs an electrode its finger is taken back, for good.
      let last = first;
      for (let tries = 0; tries < 5; tries += 1) {
        const capped = atCap(last.capture.runs);
        const back = last.unread.map((miss, i) => miss && offsets[i]! > 0);
        pinned = pinned.map((was, i) => was || back[i]!);
        const plan = offsets.map((offset, i) => (back[i] ? offset - 1 : capped[i] && !pinned[i] && offset < 3 ? offset + 1 : offset));
        if (alike(plan, offsets)) break;
        working = await adjust(token, session, working, { ...working, electrodeSensitivityOffset: plan });
        const taken = await round(true, 2, true);
        if (!taken) {
          // The finger could not be followed any more: the settings before this step stay.
          held = plan.map((offset, i) => offset > offsets[i]!);
          break;
        }
        held = held.map((was, i) => was || back[i]!);
        last = taken;
        capture = taken.capture;
        offsets = plan;
      }
    } else {
      // Older firmware has one setting for the whole strip. It goes down only when the finger floods the strip
      // (three electrodes at the cap at once, so the finger cannot be placed), one step at a time, and a step
      // that loses the finger, or a single electrode, is taken back.
      while (strip < 3 && flooded(captures.get(strip)!.runs, get().skipped)) {
        const lower = strip + 1;
        working = await adjust(token, session, working, { ...working, sensitivity: lower });
        const taken = await round(true, 1, true);
        const lost = lostAt(lower);
        // Nor is a step taken that leaves the finger too faint for thresholds to fit.
        const fits = taken && thresholdsFor(levelled(taken.capture, null).measurement, lower, before.releaseMs);
        if (!fits || lost.some(Boolean)) {
          held = lost.some(Boolean) ? lost : get().skipped.map((skip) => !skip);
          break;
        }
        captures.set(lower, taken.capture);
        strip = lower;
      }
      capture = captures.get(strip)!;
    }

    // Last, the gain the ring applies to each electrode itself, and thresholds that fit the evened readings.
    // A gain multiplies an electrode's noise too; if no thresholds fit, the gains are held lower.
    const raw = levelled(capture, null);
    let gains: number[] | null = null;
    let fitted = raw;
    let target = lists ? null : thresholdsFor(raw.measurement, strip, before.releaseMs);
    for (const cap of lists ? [GAIN_PCT_MAX, 300, 200, 150, 100] : []) {
      gains = electrodeGains(raw.measurement.peaks, raw.measurement.noise, cap);
      // An electrode that even its gain does not bring out is left as it is.
      const lost = levelled(capture, gains).leftOut;
      gains = gains.map((gain, i) => (lost[i] ? 100 : gain));
      fitted = levelled(capture, gains);
      target = thresholdsFor(fitted.measurement, strip, before.releaseMs);
      if (target) break;
    }
    if (!target) throw new Failed('weak');
    // An electrode that is left out gets no chip setting of its own: there is nothing on it to bring out.
    if (lists && gains) target = { ...target, electrodeSensitivityOffset: offsets.map((offset, i) => (fitted.leftOut[i] ? 0 : offset)), electrodeGainPct: gains };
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
      held,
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
    if (!restored) notify(t('没能把触摸设置恢复原样，下次连上这枚戒指时会自动恢复。'));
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
  if (restored) notify(t('已恢复校准前的触摸设置'), true);
  else notify(t('没能恢复触摸设置。'));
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
      notify(t('上次的触摸校准没有做完，已恢复校准前的设置'), true);
    }
    save(TOUCH_RESTORE, null);
  } catch {
    // Still noted; the next connection tries again.
  }
}

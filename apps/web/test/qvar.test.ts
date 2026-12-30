import { describe, expect, it } from 'vitest';
import { QVAR_LIMIT_MV, baselineOf, mainsAmplitude, mainsVisible, qvarView, withoutMains } from '../src/qvar';

const RATE = 240;
/** `seconds` of signal at `rate`: an offset, mains hum of `hum` mV, and a 12 mV bump of a fifth of a second at 6 s. */
function signal(seconds: number, { offset = -38, hum = 5, rate = RATE } = {}): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => {
    const sec = i / rate;
    const bump = sec >= 6 && sec < 6.2 ? 12 * Math.sin((Math.PI * (sec - 6)) / 0.2) : 0;
    return offset + hum * Math.sin(2 * Math.PI * 50 * sec) + bump;
  });
}
const peak = (values: Float32Array): number => values.reduce((top, v) => Math.max(top, Math.abs(v)), 0);

describe('the baseline', () => {
  it('follows the offset and not the hum', () => {
    const base = baselineOf(signal(5), RATE);
    expect(base[base.length - 1]).toBeCloseTo(-38, 0);
  });
  it('starts on the first value, so there is no swing in from zero', () => {
    expect(baselineOf(Float32Array.from([200, 200, 200]), RATE)[0]).toBeCloseTo(200, 3);
  });
});

describe('mains hum', () => {
  it('is measured as its amplitude', () => {
    expect(mainsAmplitude(signal(2), RATE)).toBeCloseTo(5, 1);
    expect(mainsAmplitude(signal(2, { hum: 0 }), RATE)).toBeCloseTo(0, 1);
  });
  it('is taken out by the notch once it has settled', () => {
    const flat = signal(4, { offset: 0 });
    expect(peak(withoutMains(flat, RATE).subarray(2 * RATE))).toBeLessThan(0.25);
  });
  it('cannot be seen, measured or removed at a rate that does not reach it', () => {
    expect(mainsVisible(60)).toBe(false);
    expect(mainsVisible(120)).toBe(true);
    const slow = signal(2, { rate: 60 });
    expect(mainsAmplitude(slow, 60)).toBeNull();
    expect(withoutMains(slow, 60)).toBe(slow);
  });
});

describe('what the chart shows', () => {
  const raw = signal(8);
  const span = Math.round(RATE * 2.5);

  it('is the signal itself in raw mode', () => {
    const view = qvarView(raw, RATE, 'raw', span);
    expect(view.shown).toHaveLength(span);
    expect(view.current).toBeCloseTo(raw[raw.length - 1]!, 4);
    expect(view.baseline).toBeCloseTo(-38, 0);
    expect(view.mains).toBeCloseTo(5, 1);
    expect(view.clipped).toBe(false);
  });
  it('sits around zero with the baseline removed', () => {
    const view = qvarView(raw, RATE, 'level', span);
    // The bump, the hum riding on it, and the little the baseline moved under the bump.
    expect(peak(view.shown)).toBeGreaterThan(12);
    expect(peak(view.shown)).toBeLessThan(18);
  });
  it('keeps the bump and loses the hum in the cleanest mode', () => {
    const view = qvarView(raw, RATE, 'clean', span);
    expect(peak(view.shown)).toBeGreaterThan(9);
    expect(peak(view.shown)).toBeLessThan(14);
    // Away from the bump the line is nearly flat.
    expect(peak(view.shown.subarray(span - RATE / 2))).toBeLessThan(1.5);
  });
  it('says when a reading sits at the end of the range', () => {
    const top = Float32Array.from(raw);
    top[top.length - 10] = QVAR_LIMIT_MV;
    expect(qvarView(top, RATE, 'level', span).clipped).toBe(true);
    // One that has scrolled off the chart no longer counts.
    const old = Float32Array.from(raw);
    old[10] = -QVAR_LIMIT_MV;
    expect(qvarView(old, RATE, 'raw', span).clipped).toBe(false);
  });
  it('has nothing to say before any data', () => {
    expect(qvarView(new Float32Array(0), RATE, 'level', span)).toMatchObject({ current: null, peakToPeak: null, mains: null, clipped: false });
  });
});

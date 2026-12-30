// Rings on the firmware from before the public protocol: versions 2.2.7 to 2.2.10, which report protocol number 2.
//
// Their messages are the public protocol's, field for field, with one exception: in the ring's capabilities, field 10
// says "has a Qvar electrode" where the public protocol has "computes orientation", and the public protocol moved
// Qvar to field 12. The firmware knows nothing of orientation, the public protocol's only other addition.
//
// The SDK refuses a ring whose protocol number is below 100, so this stands between the two: it rewrites the ring's
// description as it is read, and passes everything else through untouched.
import type { NotifyChannel, Packet, ReadChannel, SmpChannel, Transport } from '@synolabs/ringsdk';

/** The protocol number those firmware versions report. */
export const EARLY_PROTO = 2;

// The model name early firmware reports for every board, and the public firmware's name for the same rings
// (SynoRing/ring-firmware, src/devinfo.c).
const EARLY_MODEL = 'RingV1';
const MODEL = 'SynoRing';

/**
 * How a ring on early firmware is looked up in a list of released firmware. The public firmware is what follows the
 * early one on the same hardware, under another model name and with version numbers that start again at 0: so the
 * ring is asked for under the public name and as older than every release. The hardware revision is left as it is,
 * and a release is offered only for the boards it lists.
 */
export function asReleased(ring: { model: string; hwRevision: string }): { model: string; hwRevision: string; fwVersion: string } {
  return { model: ring.model === EARLY_MODEL ? MODEL : ring.model, hwRevision: ring.hwRevision, fwVersion: '0.0.0' };
}

// What an early firmware is presented as. Protocol 0.1.1 stands for per-electrode touch settings and an idle link
// that is fast enough for touch frames (src/dev.ts, FAST_IDLE_PROTO); of the early versions only 2.2.10 has both.
const AS_0_1_0 = 100;
const AS_0_1_1 = 101;
const FIRST_WITH_0_1_1: [number, number, number] = [2, 2, 10];

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;
const FIXED32 = 5;

// DeviceInfo
const PROTO_VERSION = 1;
const FW_VERSION = 5;
const CAPS = 8;
// Capabilities
const EARLY_QVAR = 10;
const QVAR = 12;

interface Field {
  number: number;
  type: number;
  /** A varint's value. */
  value: number;
  /** The whole field as it stands in the message, tag included. */
  raw: Uint8Array;
  /** What a length-delimited field holds. */
  body: Uint8Array;
}

function readVarint(data: Uint8Array, at: number): [value: number, next: number] {
  let value = 0;
  let scale = 1;
  for (let i = at; i < data.length; i++) {
    const byte = data[i]!;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, i + 1];
    scale *= 128;
  }
  throw new RangeError('The message ends inside a number.');
}

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 128) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return bytes;
}

function fields(data: Uint8Array): Field[] {
  const found: Field[] = [];
  let at = 0;
  while (at < data.length) {
    const [tag, afterTag] = readVarint(data, at);
    const number = Math.floor(tag / 8);
    const type = tag % 8;
    let end: number;
    let value = 0;
    let body = data.subarray(0, 0);
    if (type === VARINT) [value, end] = readVarint(data, afterTag);
    else if (type === FIXED64) end = afterTag + 8;
    else if (type === FIXED32) end = afterTag + 4;
    else if (type === BYTES) {
      const [length, start] = readVarint(data, afterTag);
      end = start + length;
      body = data.subarray(start, end);
    } else throw new RangeError(`Wire type ${type} is not one this protocol uses.`);
    if (end > data.length) throw new RangeError('The message ends inside a field.');
    found.push({ number, type, value, raw: data.subarray(at, end), body });
    at = end;
  }
  return found;
}

function join(parts: Array<Uint8Array | number[]>): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function sameOrLater(version: string, first: [number, number, number]): boolean {
  const numbers = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!numbers) return false;
  for (let i = 0; i < 3; i++) {
    const have = Number(numbers[i + 1]);
    if (have !== first[i]) return have > first[i]!;
  }
  return true;
}

/**
 * A ring's description as the public protocol would give it, or null when the ring does not report the early
 * protocol and its description is to be used as it is.
 */
export function fromEarlyInfo(info: Uint8Array): Uint8Array | null {
  const all = fields(info);
  if (all.find((field) => field.number === PROTO_VERSION && field.type === VARINT)?.value !== EARLY_PROTO) return null;
  const fwVersion = all.find((field) => field.number === FW_VERSION && field.type === BYTES);
  const presented = fwVersion && sameOrLater(new TextDecoder().decode(fwVersion.body), FIRST_WITH_0_1_1) ? AS_0_1_1 : AS_0_1_0;
  return join(
    all.map((field) => {
      if (field.number === PROTO_VERSION && field.type === VARINT) return [...varint(PROTO_VERSION * 8 + VARINT), ...varint(presented)];
      if (field.number !== CAPS || field.type !== BYTES) return field.raw;
      const caps = join(
        fields(field.body).map((cap) => (cap.number === EARLY_QVAR && cap.type === VARINT ? [...varint(QVAR * 8 + VARINT), ...varint(cap.value)] : cap.raw)),
      );
      return [...varint(CAPS * 8 + BYTES), ...varint(caps.length), ...caps];
    }),
  );
}

/** A link to a ring that may run early firmware: the ring's description is brought to the public protocol's form. */
export class EarlyFirmwareLink implements Transport {
  /** The protocol number the ring itself reported the last time it was read, when that was the early one. */
  reported: number | null = null;
  readonly smp?: () => Promise<SmpChannel>;

  constructor(private readonly inner: Transport) {
    // The firmware update service is the same on early firmware; it is offered only where the link itself has it.
    if (inner.smp) this.smp = () => inner.smp!();
  }

  get address(): string {
    return this.inner.address;
  }
  get onPacket(): ((packet: Packet) => void) | null {
    return this.inner.onPacket;
  }
  set onPacket(handler: ((packet: Packet) => void) | null) {
    this.inner.onPacket = handler;
  }
  get onDisconnect(): (() => void) | null {
    return this.inner.onDisconnect;
  }
  set onDisconnect(handler: (() => void) | null) {
    this.inner.onDisconnect = handler;
  }

  connect(): Promise<void> {
    return this.inner.connect();
  }
  disconnect(): Promise<void> {
    return this.inner.disconnect();
  }
  write(data: Uint8Array): Promise<void> {
    return this.inner.write(data);
  }
  subscribe(channel: NotifyChannel): Promise<void> {
    return this.inner.subscribe(channel);
  }
  unsubscribe(channel: NotifyChannel): Promise<void> {
    return this.inner.unsubscribe(channel);
  }

  async read(channel: ReadChannel): Promise<Uint8Array> {
    const data = await this.inner.read(channel);
    if (channel !== 'info') return data;
    let translated: Uint8Array | null = null;
    try {
      translated = fromEarlyInfo(data);
    } catch {
      // Not a message this can take apart: the SDK gets it as it came and says what is wrong with it.
    }
    this.reported = translated ? EARLY_PROTO : null;
    return translated ?? data;
  }
}

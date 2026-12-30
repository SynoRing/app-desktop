// A ring that exists only in memory, speaking the real wire format. Used by the
// unit tests and by the app's demo mode.
//
// What it copies from the firmware is the protocol: message shapes, the Ack for
// every command, ProfileApplied before the Ack of a profile change, and how touch
// counts become a contact and a position (ringv1/src/touch_tracker.c). Timing,
// link parameters, sensor capabilities, waveforms and how strongly a finger
// reads on the strip are stand-ins, not measurements.
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { RingDisconnected, RingNotFound } from '../errors';
import * as pb from '../gen/ringv1_pb';
import type { NotifyChannel, Packet, ReadChannel, Transport } from '../transport';
import type { TouchConfig } from '../types';

export interface SimulatedRingOptions {
  name?: string;
  serial?: string;
  address?: string;
  fwVersion?: string;
  hwRevision?: string;
  protoVersion?: number;
  batteryPct?: number;
  charging?: boolean;
  /** Delay before replies and after power commands, milliseconds. */
  responseDelayMs?: number;
  /** The touch strip. Everything left out reads like an ideal strip: strong, even, silent, no drift. */
  touch?: {
    /** Counts a firm finger gives on the electrode under it, at the lowest gain. */
    signal?: number;
    /** Each electrode's share of that signal, left to right. */
    shares?: number[];
    /** Random counts added to every reading, 0 up to this. */
    noise?: number;
    /** Counts each idle electrode reads until the next baseline is taken. */
    drift?: number[];
    /** How long the chip is away while it takes a baseline, milliseconds. */
    settleMs?: number;
    /** Settings the ring starts with, over the SDK's defaults. */
    config?: Partial<{
      enterThreshold: number;
      holdThreshold: number;
      noiseFloor: number;
      releaseMs: number;
      sensitivity: number;
      electrodeSensitivityOffset: number[];
      electrodeGainPct: number[];
    }>;
  };
}

// Counts per unit of capacitance at each gain setting, relative to the lowest gain:
// 0.1, 0.2, 0.3, 0.4 pF per 50 counts (ringv1.proto, TouchConfig.sensitivity).
const GAIN = [4, 2, 4 / 3, 1];
// How far a finger's reading spreads along the strip, as a fraction of its length: about one and a half
// electrodes to either side. A stand-in.
const FINGER_WIDTH = 0.3;
// Idle readings go out about 20 times a second (ringv1/docs/touch-validation-20260910.md); contacts faster.
const IDLE_FRAME_MS = 50;
const ACTIVE_FRAME_MS = 20;
// recalibrate_touch arrived in firmware 2.2.8 (ringsdk/docs/api-reference.md:67).
const RECALIBRATE_SINCE = [2, 2, 8];
// Per-electrode chip settings and gains arrived in firmware 2.2.9 (ringv1/proto/ringv1.proto:194-204).
const ELECTRODES_SINCE = [2, 2, 9];

// 1.25 ms units. IDLE is the 397.5 ms / latency 4 link described in
// ringsdk/ringsdk/ring.py:491-494; the others are placeholders.
const LINKS: Record<number, { ci: number; latency: number }> = {
  [pb.StreamProfile.PROFILE_IDLE]: { ci: 318, latency: 4 },
  [pb.StreamProfile.PROFILE_REALTIME]: { ci: 12, latency: 0 },
  [pb.StreamProfile.PROFILE_RECORD]: { ci: 24, latency: 0 },
  [pb.StreamProfile.PROFILE_TRANSFER]: { ci: 12, latency: 0 },
};

let bootCounter = 0;

export class SimulatedRing implements Transport {
  address: string;
  onPacket: ((packet: Packet) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  /** Test control: accept commands but never answer them. */
  silent = false;
  /** Test control: nothing answers a connection attempt (asleep or out of range). */
  unreachable = false;
  /** Test control: reject the next command with this AckStatus value, once. */
  failNext: number | null = null;
  /** Every command received, oldest first. */
  readonly received: pb.Command[] = [];

  name: string;
  serial: string;
  fwVersion: string;
  hwRevision: string;
  protoVersion: number;
  batteryPct: number;
  charging: boolean;

  private readonly responseDelayMs: number;
  private connected = false;
  private readonly subscribed = new Set<NotifyChannel>();
  private bootId = 0n;
  private bootedAtMs = 0;
  private streaming = false;
  private streamTimer: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  private phase = 0;
  private imu = { odrHz: 240, accelFsG: 4, gyroFsDps: 2000, batchSize: 2 };
  private profile: pb.StreamProfile = pb.StreamProfile.PROFILE_IDLE;
  private link = { ci: 318, latency: 4, phy: 2 };
  // Defaults from ringsdk/ringsdk/types.py:141-144 and 158-162.
  private touch = {
    enterThreshold: 180,
    holdThreshold: 140,
    noiseFloor: 50,
    releaseMs: 40,
    sensitivity: 3,
    electrodeSensitivityOffset: [0, 0, 0, 0, 0, 0],
    electrodeGainPct: [100, 100, 100, 100, 100, 100],
  };
  private policy = { idleTimeoutS: 600, wakeOnTouch: true, wakeOnMotion: true, lowBatteryStandby: true };
  private lastOff: pb.PowerAction | null = null;
  private readonly strip: { signal: number; shares: number[]; noise: number; settleMs: number };
  private readonly initialDrift: number[];
  private drift: number[];
  private finger: { position: number; pressure: number } | null = null;
  private tracker = { active: false, releasing: false, releaseAt: 0, position: -1 };
  private touchTimer: ReturnType<typeof setTimeout> | null = null;
  private settling = false;
  private seed = 1;

  constructor(options: SimulatedRingOptions = {}) {
    this.name = options.name ?? 'RingV1-7A90';
    this.serial = options.serial ?? 'SIM0000000007A90';
    this.address = options.address ?? `sim:${this.serial}`;
    this.fwVersion = options.fwVersion ?? '2.2.7';
    this.hwRevision = options.hwRevision ?? 'v3-bga';
    this.protoVersion = options.protoVersion ?? pb.ProtocolVersion.PROTO_VERSION;
    this.batteryPct = options.batteryPct ?? 78;
    this.charging = options.charging ?? false;
    this.responseDelayMs = options.responseDelayMs ?? 0;
    const strip = options.touch ?? {};
    this.strip = {
      signal: strip.signal ?? 220,
      shares: strip.shares ?? [1, 1, 1, 1, 1, 1],
      noise: strip.noise ?? 0,
      settleMs: strip.settleMs ?? 0,
    };
    this.initialDrift = strip.drift ?? [0, 0, 0, 0, 0, 0];
    this.drift = [...this.initialDrift];
    this.touch = { ...this.touch, ...strip.config };
    this.boot();
  }

  /** The touch settings the ring holds, as its status reports them, for assertions. */
  get touchConfig(): TouchConfig {
    const { electrodeSensitivityOffset, electrodeGainPct, ...scalars } = this.touch;
    const lists = this.since(ELECTRODES_SINCE);
    return {
      ...scalars,
      electrodeSensitivityOffset: lists ? [...electrodeSensitivityOffset] : null,
      electrodeGainPct: lists ? [...electrodeGainPct] : null,
    };
  }

  /** Counts per unit of capacitance on electrode i with the current settings, relative to the lowest gain. */
  private chipGain(i: number): number {
    return GAIN[this.touch.sensitivity + this.touch.electrodeSensitivityOffset[i]!] ?? 1;
  }

  /** The persisted power policy, for assertions. */
  get powerPolicy(): Readonly<typeof this.policy> {
    return this.policy;
  }

  private boot(): void {
    bootCounter += 1;
    this.bootId = BigInt(Date.now()) * 1000n + BigInt(bootCounter);
    this.bootedAtMs = performance.now();
    this.streaming = false;
    this.profile = pb.StreamProfile.PROFILE_IDLE;
    this.link = { ...LINKS[pb.StreamProfile.PROFILE_IDLE]!, phy: 2 };
    this.seq = 0;
  }

  async connect(): Promise<void> {
    if (this.unreachable) throw new RingNotFound(`Ring not found (${this.name}); move it closer or wake it.`);
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.stopTimer();
    this.stopTouch();
    this.connected = false;
    this.subscribed.clear();
    // With no central the firmware stops streaming and falls back to IDLE.
    this.streaming = false;
    this.profile = pb.StreamProfile.PROFILE_IDLE;
    this.link = { ...LINKS[pb.StreamProfile.PROFILE_IDLE]!, phy: 2 };
  }

  /** Test control: the link drops as if the ring went out of range. */
  dropLink(): void {
    if (!this.connected) return;
    void this.disconnect();
    this.onDisconnect?.();
  }

  /** Test control: the ring becomes reachable again after standby or ship mode. */
  wake(): void {
    if (!this.unreachable) return;
    this.unreachable = false;
    this.boot();
  }

  async read(channel: ReadChannel): Promise<Uint8Array> {
    if (!this.connected) throw new RingDisconnected('Ring is disconnected; wait for reconnection.');
    return channel === 'info' ? this.infoBytes() : this.statusBytes();
  }

  async subscribe(channel: NotifyChannel): Promise<void> {
    if (!this.connected) throw new RingDisconnected('Ring is disconnected.');
    this.subscribed.add(channel);
    if (channel === 'touch' && !this.touchTimer) this.scheduleTouch();
  }

  async unsubscribe(channel: NotifyChannel): Promise<void> {
    this.subscribed.delete(channel);
    if (channel === 'touch') this.stopTouch();
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.connected) throw new RingDisconnected('Ring is disconnected; command was not sent.');
    const command = fromBinary(pb.CommandSchema, data);
    this.received.push(command);
    if (this.silent) return;
    setTimeout(() => this.handle(command), this.responseDelayMs);
  }

  /**
   * Put a finger on the strip at `position` (0 left to 1 right), or lift it with null. `pressure` scales how
   * strongly it reads. While touch is subscribed, frames follow by themselves: the six readings, and the contact
   * and position the firmware's tracker makes of them with the current settings.
   */
  touchAt(position: number | null, pressure = 1): void {
    this.finger = position === null ? null : { position, pressure };
  }

  /** touchAt, plus one frame at once. A lift is reported right away, without the release grace. */
  emitTouch(position: number | null): void {
    this.touchAt(position);
    if (position === null) this.tracker = { active: false, releasing: false, releaseAt: 0, position: -1 };
    this.touchFrame();
  }

  private readings(): number[] {
    if (this.settling) return [0, 0, 0, 0, 0, 0];
    return this.strip.shares.map((share, i) => {
      const finger = this.finger;
      const reach = finger ? Math.exp(-(((i / 5 - finger.position) / FINGER_WIDTH) ** 2)) : 0;
      const signal = finger ? this.strip.signal * finger.pressure * share * this.chipGain(i) * reach : 0;
      this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
      const noise = (this.seed / 2 ** 32) * this.strip.noise;
      // Difference counts cap at 255 (ringv1/src/touch.c:47).
      return Math.max(0, Math.min(255, Math.round(signal + this.drift[i]! + noise)));
    });
  }

  /** The firmware's tracker: touch_tracker_update_config in ringv1/src/touch_tracker.c. */
  private track(raw: number[], nowMs: number): void {
    const c = this.touch;
    const t = this.tracker;
    // The tracker works on scaled counts; the frame carries the raw ones (touch_tracker.c:30-38).
    const s = raw.map((value, i) => Math.trunc((value * c.electrodeGainPct[i]!) / 100));
    let peak = 0;
    let strongest = 0;
    s.forEach((value, i) => {
      if (value > peak) {
        peak = value;
        strongest = i;
      }
    });
    if (peak < (t.active ? c.holdThreshold : c.enterThreshold)) {
      if (t.active && !t.releasing) {
        t.releasing = true;
        t.releaseAt = nowMs;
      }
      if (t.releasing && nowMs - t.releaseAt >= c.releaseMs) {
        t.active = false;
        t.releasing = false;
      }
      if (!t.active) t.position = -1;
      return;
    }
    let left = strongest;
    let right = strongest;
    while (left > 0 && s[left - 1]! > c.noiseFloor) left -= 1;
    while (right < 5 && s[right + 1]! > c.noiseFloor) right += 1;
    let sum = 0;
    let moment = 0;
    for (let i = left; i <= right; i += 1) {
      const weight = s[i]! - c.noiseFloor;
      sum += weight;
      moment += i * weight;
    }
    t.position = Math.floor((moment * 200 + Math.floor(sum / 2)) / sum);
    t.active = true;
    t.releasing = false;
  }

  private touchFrame(): void {
    const sensors = this.readings();
    this.track(sensors, performance.now());
    this.notify(
      'touch',
      toBinary(
        pb.TouchFrameSchema,
        create(pb.TouchFrameSchema, {
          active: this.tracker.active,
          position: this.tracker.position,
          sensors,
          tDevUs: this.nowUs(),
          bootId: this.bootId,
        }),
      ),
    );
  }

  private scheduleTouch(): void {
    this.touchTimer = setTimeout(
      () => {
        this.touchFrame();
        if (this.touchTimer) this.scheduleTouch();
      },
      this.tracker.active ? ACTIVE_FRAME_MS : IDLE_FRAME_MS,
    );
  }

  private stopTouch(): void {
    if (this.touchTimer) clearTimeout(this.touchTimer);
    this.touchTimer = null;
    this.tracker = { active: false, releasing: false, releaseAt: 0, position: -1 };
  }

  /**
   * The chip restarts and takes whatever it reads now as zero, a finger included (ringsdk/ringsdk/ring.py:584-586).
   * Until it is back the strip reports no contact.
   */
  private rebaseline(done: () => void): void {
    const finger = this.finger;
    this.drift = this.strip.shares.map((share, i) =>
      finger ? -this.strip.signal * finger.pressure * share * this.chipGain(i) * Math.exp(-(((i / 5 - finger.position) / FINGER_WIDTH) ** 2)) : 0,
    );
    this.tracker = { active: false, releasing: false, releaseAt: 0, position: -1 };
    this.settling = true;
    setTimeout(() => {
      this.settling = false;
      done();
    }, this.strip.settleMs);
  }

  /** Whether the firmware is at least `version`. */
  private since(version: number[]): boolean {
    const have = this.fwVersion.split(/[.-]/).map(Number);
    for (let i = 0; i < 3; i += 1) {
      if ((have[i] ?? 0) !== version[i]) return (have[i] ?? 0) > version[i]!;
    }
    return true;
  }

  private nowUs(): bigint {
    return BigInt(Math.round((performance.now() - this.bootedAtMs) * 1000));
  }

  private notify(channel: NotifyChannel, data: Uint8Array): void {
    if (!this.connected || !this.subscribed.has(channel)) return;
    this.onPacket?.({ channel, data, arrivalMs: performance.now() });
  }

  private event(event: pb.Event['event']): void {
    this.notify('event', toBinary(pb.EventSchema, create(pb.EventSchema, { event })));
  }

  private ack(reqId: number, status: pb.AckStatus = pb.AckStatus.ACK_OK, detail = ''): void {
    this.event({ case: 'ack', value: create(pb.AckSchema, { reqId, status, detail }) });
  }

  private infoBytes(): Uint8Array {
    return toBinary(
      pb.DeviceInfoSchema,
      create(pb.DeviceInfoSchema, {
        protoVersion: this.protoVersion,
        serial: this.serial,
        model: 'Syno Ring R1',
        hwRevision: this.hwRevision,
        fwVersion: this.fwVersion,
        name: this.name,
        imu: { model: 'SIM-IMU', id: 1, present: true },
        touch: { model: 'SIM-TOUCH', id: 1, present: true, electrodes: 6 },
        caps: {
          odrHz: [120, 240, 480],
          accelFsG: [2, 4, 8, 16],
          gyroFsDps: [250, 500, 1000, 2000],
          batchMin: 1,
          batchMax: 12,
          profiles: [
            pb.StreamProfile.PROFILE_IDLE,
            pb.StreamProfile.PROFILE_REALTIME,
            pb.StreamProfile.PROFILE_RECORD,
            pb.StreamProfile.PROFILE_TRANSFER,
            pb.StreamProfile.PROFILE_CUSTOM,
          ],
          ota: true,
        },
        bootId: this.bootId,
      }),
    );
  }

  private statusBytes(): Uint8Array {
    return toBinary(
      pb.DeviceStatusSchema,
      create(pb.DeviceStatusSchema, {
        batteryPct: this.batteryPct,
        charging: this.charging,
        vinPresent: this.charging,
        fwVersion: this.fwVersion,
        uptimeMs: BigInt(Math.round(performance.now() - this.bootedAtMs)),
        streaming: this.streaming,
        ...this.imu,
        profile: this.profile,
        connIntervalUs: this.link.ci * 1250,
        connLatency: this.link.latency,
        phy: this.link.phy,
        power: {
          wakeReason: this.lastOff === null ? pb.WakeReason.WAKE_POWER_ON : pb.WakeReason.WAKE_RESET,
          lastOffReason: this.lastOff ?? pb.PowerAction.POWER_STANDBY,
          hasLastOff: this.lastOff !== null,
        },
        touchConfig: {
          ...this.touch,
          electrodeSensitivityOffset: this.touchConfig.electrodeSensitivityOffset ?? [],
          electrodeGainPct: this.touchConfig.electrodeGainPct ?? [],
        },
        bootId: this.bootId,
      }),
    );
  }

  private handle(command: pb.Command): void {
    if (!this.connected) return;
    const req = command.reqId;
    const c = command.cmd;
    if (this.failNext !== null) {
      this.ack(req, this.failNext as pb.AckStatus, 'injected failure');
      this.failNext = null;
      return;
    }
    switch (c.case) {
      case 'startStream':
        this.streaming = true;
        this.startTimer();
        this.ack(req);
        break;
      case 'stopStream':
        this.streaming = false;
        this.stopTimer();
        this.ack(req);
        break;
      case 'getDeviceStatus':
        this.ack(req);
        break;
      case 'setImuConfig': {
        const v = c.value;
        if (![120, 240, 480].includes(v.odrHz) || v.batchSize < 1 || v.batchSize > 12) {
          this.ack(req, pb.AckStatus.ACK_ERR_RANGE, 'imu config out of range');
          return;
        }
        this.imu = { odrHz: v.odrHz, accelFsG: v.accelFsG, gyroFsDps: v.gyroFsDps, batchSize: v.batchSize };
        if (this.streaming) this.startTimer();
        this.ack(req);
        break;
      }
      case 'setStreamProfile': {
        const v = c.value;
        this.profile = v.profile;
        this.link =
          v.profile === pb.StreamProfile.PROFILE_CUSTOM && v.custom
            ? { ci: v.custom.ciMax, latency: v.custom.latency, phy: v.custom.phy }
            : { ...(LINKS[v.profile] ?? LINKS[pb.StreamProfile.PROFILE_IDLE]!), phy: 2 };
        this.event({
          case: 'profileApplied',
          value: create(pb.ProfileAppliedSchema, {
            reqId: req,
            profile: v.profile,
            ciActual: this.link.ci,
            latencyActual: this.link.latency,
            phyActual: this.link.phy,
          }),
        });
        this.ack(req);
        break;
      }
      case 'setDeviceName':
        this.name = c.value.name;
        this.ack(req);
        break;
      case 'getDeviceTime': {
        const now = this.nowUs();
        this.event({
          case: 'timeReply',
          value: create(pb.TimeReplySchema, { reqId: req, tDevUs: now, tDevTxUs: now, bootId: this.bootId }),
        });
        this.ack(req);
        break;
      }
      case 'setPowerPolicy': {
        const v = c.value;
        if (!v.wakeOnTouch && !v.wakeOnMotion) {
          this.ack(req, pb.AckStatus.ACK_ERR_INVALID, 'no wake source');
          return;
        }
        this.policy = {
          idleTimeoutS: v.idleTimeoutS,
          wakeOnTouch: v.wakeOnTouch,
          wakeOnMotion: v.wakeOnMotion,
          lowBatteryStandby: v.lowBatteryStandby,
        };
        this.ack(req);
        break;
      }
      case 'setTouchConfig': {
        const v = c.value;
        // ringv1/src/touch_tracker.c:3-18 and ringv1/src/main.c:248-290.
        if (!(v.noiseFloor < v.holdThreshold && v.holdThreshold < v.enterThreshold && v.enterThreshold <= 255 && v.releaseMs <= 250 && v.sensitivity <= 3)) {
          this.ack(req, pb.AckStatus.ACK_ERR_RANGE, 'require floor < hold < enter <= 255');
          return;
        }
        // Firmware before 2.2.9 does not know the lists and skips them. Later, an empty list keeps what is set.
        const lists = this.since(ELECTRODES_SINCE);
        const offsets = lists && v.electrodeSensitivityOffset.length ? [...v.electrodeSensitivityOffset] : this.touch.electrodeSensitivityOffset;
        const gains = lists && v.electrodeGainPct.length ? [...v.electrodeGainPct] : this.touch.electrodeGainPct;
        const levels = offsets.map((offset) => v.sensitivity + offset);
        if (
          offsets.length !== 6 ||
          gains.length !== 6 ||
          offsets.some((offset) => offset < -3 || offset > 3) ||
          levels.some((level) => level < 0 || level > 3) ||
          gains.some((gain) => gain < 25 || gain > 400)
        ) {
          this.ack(req, pb.AckStatus.ACK_ERR_RANGE, 'electrodes: 6 values, level 0..3, gain 25..400');
          return;
        }
        // A new chip setting on any electrode restarts the chip, which takes a new baseline; thresholds and
        // the gains the ring applies itself do not (ringv1/src/touch.c same_chip_sensitivity).
        const restart = levels.some((level, i) => level !== this.touch.sensitivity + this.touch.electrodeSensitivityOffset[i]!);
        this.touch = {
          enterThreshold: v.enterThreshold,
          holdThreshold: v.holdThreshold,
          noiseFloor: v.noiseFloor,
          releaseMs: v.releaseMs,
          sensitivity: v.sensitivity,
          electrodeSensitivityOffset: offsets,
          electrodeGainPct: gains,
        };
        if (restart) this.rebaseline(() => this.ack(req));
        else this.ack(req);
        break;
      }
      case 'recalibrateTouch':
        if (!this.since(RECALIBRATE_SINCE)) this.ack(req, pb.AckStatus.ACK_ERR_UNSUPPORTED);
        else this.rebaseline(() => this.ack(req));
        break;
      case 'power': {
        const action = c.value.action;
        if (action === pb.PowerAction.POWER_SHIP && !this.charging) {
          this.ack(req, pb.AckStatus.ACK_ERR_UNSUPPORTED, 'ship needs a charger');
          return;
        }
        this.ack(req);
        setTimeout(() => {
          this.lastOff = action;
          const sleeps = action === pb.PowerAction.POWER_STANDBY || action === pb.PowerAction.POWER_SHIP;
          if (sleeps) this.unreachable = true;
          else this.boot();
          this.dropLink();
        }, this.responseDelayMs);
        break;
      }
      default:
        this.ack(req, pb.AckStatus.ACK_ERR_UNSUPPORTED, 'unknown command');
    }
    if (c.case !== 'power') this.notify('status', this.statusBytes());
  }

  private startTimer(): void {
    this.stopTimer();
    let first = true;
    const periodMs = Math.max(4, (1000 * this.imu.batchSize) / this.imu.odrHz);
    this.streamTimer = setInterval(() => {
      // A slow wobble around 1 g on Z and a few dps of rotation, in raw LSBs.
      const accelLsb = 1 / ({ 2: 0.000061, 4: 0.000122, 8: 0.000244, 16: 0.000488 }[this.imu.accelFsG] ?? 0.000122);
      const samples = Array.from({ length: this.imu.batchSize }, () => {
        this.phase += 0.05;
        return {
          ax: Math.round(Math.sin(this.phase) * 0.05 * accelLsb),
          ay: Math.round(Math.cos(this.phase * 0.7) * 0.05 * accelLsb),
          az: Math.round(accelLsb),
          gx: Math.round(Math.sin(this.phase * 1.3) * 200),
          gy: Math.round(Math.cos(this.phase) * 120),
          gz: Math.round(Math.sin(this.phase * 0.4) * 40),
        };
      });
      this.seq += 1;
      this.notify(
        'imu',
        toBinary(
          pb.ImuBatchSchema,
          create(pb.ImuBatchSchema, {
            odrHz: this.imu.odrHz,
            seq: this.seq,
            samples,
            tDevUs: this.nowUs(),
            streamBoundary: first,
            bootId: this.bootId,
          }),
        ),
      );
      first = false;
    }, periodMs);
  }

  private stopTimer(): void {
    if (this.streamTimer !== null) clearInterval(this.streamTimer);
    this.streamTimer = null;
  }
}

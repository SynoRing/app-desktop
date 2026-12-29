// A ring that exists only in memory, speaking the real wire format. Used by the
// unit tests and by the app's demo mode.
//
// What it copies from the firmware is the protocol: message shapes, the Ack for
// every command, ProfileApplied before the Ack of a profile change. Timing, link
// parameters, sensor capabilities and waveforms are stand-ins, not measurements.
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { RingDisconnected, RingNotFound } from '../errors';
import * as pb from '../gen/ringv1_pb';
import type { NotifyChannel, Packet, ReadChannel, Transport } from '../transport';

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
}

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
  private touch = { enterThreshold: 180, holdThreshold: 140, noiseFloor: 50, releaseMs: 40, sensitivity: 3 };
  private policy = { idleTimeoutS: 600, wakeOnTouch: true, wakeOnMotion: true, lowBatteryStandby: true };
  private lastOff: pb.PowerAction | null = null;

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
    this.boot();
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
  }

  async unsubscribe(channel: NotifyChannel): Promise<void> {
    this.subscribed.delete(channel);
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.connected) throw new RingDisconnected('Ring is disconnected; command was not sent.');
    const command = fromBinary(pb.CommandSchema, data);
    this.received.push(command);
    if (this.silent) return;
    setTimeout(() => this.handle(command), this.responseDelayMs);
  }

  /** Emit one touch frame. `position` is 0..1 along the strip, or null for a release. */
  emitTouch(position: number | null): void {
    const active = position !== null;
    const sensors = [0, 0, 0, 0, 0, 0].map((_, i) =>
      active ? Math.max(0, Math.round(200 - Math.abs(i / 5 - position) * 600)) : 0,
    );
    this.notify(
      'touch',
      toBinary(
        pb.TouchFrameSchema,
        create(pb.TouchFrameSchema, {
          active,
          position: active ? Math.round(position * 1000) : -1,
          sensors,
          tDevUs: this.nowUs(),
          bootId: this.bootId,
        }),
      ),
    );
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
        touchConfig: this.touch,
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
        this.touch = {
          enterThreshold: v.enterThreshold,
          holdThreshold: v.holdThreshold,
          noiseFloor: v.noiseFloor,
          releaseMs: v.releaseMs,
          sensitivity: v.sensitivity,
        };
        this.ack(req);
        break;
      }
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

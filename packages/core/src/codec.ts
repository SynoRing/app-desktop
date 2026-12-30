// The only place protobuf messages become public models, and back.
// Mirrors ringsdk/ringsdk/codec.py.
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { RingError } from './errors';
import * as pb from './gen/ringv1_pb';
import { TOUCH_ELECTRODES } from './types';
import type {
  Battery,
  CommandBody,
  DeviceInfo,
  DeviceStatus,
  ImuBatch,
  ImuConfig,
  ImuSample,
  RingEvent,
  SensorInfo,
  StreamProfile,
  TouchFrame,
} from './types';

export const PROTO_VERSION: number = pb.ProtocolVersion.PROTO_VERSION;

const bootIdHex = (id: bigint): string | null => (id ? id.toString(16).padStart(16, '0') : null);

const sensor = (s: pb.SensorInfo | undefined): SensorInfo => ({
  model: s?.model ?? '',
  id: s?.id ?? 0,
  present: s?.present ?? false,
  electrodes: s?.electrodes ?? 0,
});

export function decodeInfo(data: Uint8Array, address = ''): DeviceInfo {
  const p = fromBinary(pb.DeviceInfoSchema, data);
  const c = p.caps;
  return {
    serial: p.serial,
    model: p.model,
    hwRevision: p.hwRevision,
    fwVersion: p.fwVersion,
    protoVersion: p.protoVersion,
    address,
    name: p.name,
    imu: sensor(p.imu),
    touch: sensor(p.touch),
    capabilities: {
      odrHz: [...(c?.odrHz ?? [])],
      accelFsG: [...(c?.accelFsG ?? [])],
      gyroFsDps: [...(c?.gyroFsDps ?? [])],
      batchSize: [c?.batchMin ?? 0, c?.batchMax ?? 0],
      profiles: (c?.profiles ?? []).map((v) => v as number as StreamProfile),
      ota: c?.ota ?? false,
      power: {
        hardResetOnBattery: c?.hardResetOnBattery ?? false,
        shipOnBattery: c?.shipOnBattery ?? false,
      },
      qvar: c?.qvar ?? false,
    },
    bootId: bootIdHex(p.bootId),
  };
}

/**
 * Firmware before 2.2.7 always sent a placeholder 100. From 2.2.7 on, 0 means
 * "no estimate" and an empty cell reports 1. (ringsdk/ringsdk/codec.py:64-73)
 */
function batteryPercent(fwVersion: string, batteryPct: number): number | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(fwVersion);
  if (!m) return null;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const atLeast227 = major > 2 || (major === 2 && (minor > 2 || (minor === 2 && patch >= 7)));
  if (!atLeast227) return null;
  return Math.min(batteryPct, 100) || null;
}

const stripPrefix = (name: string | undefined, prefix: string): string | null =>
  name === undefined ? null : name.startsWith(prefix) ? name.slice(prefix.length) : name;

export function decodeStatus(data: Uint8Array): DeviceStatus {
  const p = fromBinary(pb.DeviceStatusSchema, data);
  const m = p.supplyMonitor;
  const battery: Battery = {
    percent: batteryPercent(p.fwVersion, p.batteryPct),
    charging: p.charging,
    vinPresent: p.vinPresent,
    chargeDone: p.chargeDone,
    low: m && (m.low || m.supplyValid || m.pmicValid) ? m.low : null,
    supplyMv: m?.supplyValid ? m.supplyMv : null,
    pmicUvlo: m?.pmicValid ? m.pmicUvlo : null,
    warningSources: m?.warningSources ?? 0,
  };
  const power = p.power;
  const t = p.touchConfig;
  return {
    battery,
    uptimeMs: Number(p.uptimeMs),
    streaming: p.streaming,
    imuConfig: { odrHz: p.odrHz, accelFsG: p.accelFsG, gyroFsDps: p.gyroFsDps, batchSize: p.batchSize },
    profile: p.profile as number as StreamProfile,
    link: { connIntervalMs: p.connIntervalUs / 1000, latency: p.connLatency, phy: p.phy },
    power: {
      wakeReason: stripPrefix(pb.WakeReason[power?.wakeReason ?? 0], 'WAKE_') ?? 'UNKNOWN',
      lastOffReason: power?.hasLastOff ? stripPrefix(pb.PowerAction[power.lastOffReason], 'POWER_') : null,
    },
    drops: p.drops,
    touchConfig: t
      ? {
          enterThreshold: t.enterThreshold,
          holdThreshold: t.holdThreshold,
          noiseFloor: t.noiseFloor,
          releaseMs: t.releaseMs,
          sensitivity: t.sensitivity,
          // Firmware 2.2.9 always sends both lists (ringv1/src/main.c:175-180); before that there are none.
          electrodeSensitivityOffset: t.electrodeSensitivityOffset.length === TOUCH_ELECTRODES ? [...t.electrodeSensitivityOffset] : null,
          electrodeGainPct: t.electrodeGainPct.length === TOUCH_ELECTRODES ? [...t.electrodeGainPct] : null,
        }
      : null,
    bootId: bootIdHex(p.bootId),
  };
}

// LSB weights per full-scale setting (ringsdk/ringsdk/codec.py:122-123).
const ACCEL_G_PER_LSB: Record<number, number> = { 2: 0.000061, 4: 0.000122, 8: 0.000244, 16: 0.000488 };
const GYRO_DPS_PER_LSB: Record<number, number> = { 250: 0.00875, 500: 0.0175, 1000: 0.035, 2000: 0.07 };

// Python's round(): ties go to the even integer. Keeps sample timestamps identical to the SDK's.
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

export function decodeImu(data: Uint8Array, config: ImuConfig, arrivalMs: number, forceBoundary = false): ImuBatch {
  const p = fromBinary(pb.ImuBatchSchema, data);
  const accel = ACCEL_G_PER_LSB[config.accelFsG];
  const gyro = GYRO_DPS_PER_LSB[config.gyroFsDps];
  if (accel === undefined || gyro === undefined) {
    throw new RingError(`No scale for accel ±${config.accelFsG} g / gyro ±${config.gyroFsDps} dps`);
  }
  const tDevUs = Number(p.tDevUs);
  // Zero means the nominal spacing (ringv1.proto, ImuBatch.sample_period_us).
  const periodUs = p.samplePeriodUs || 1e6 / p.odrHz;
  const samples: ImuSample[] = p.samples.map((s, i) => ({
    tDevUs: tDevUs + roundHalfEven(i * periodUs),
    accelG: [s.ax * accel, s.ay * accel, s.az * accel],
    gyroDps: [s.gx * gyro, s.gy * gyro, s.gz * gyro],
  }));
  return {
    tDevUs,
    seq: p.seq,
    odrHz: p.odrHz,
    streamBoundary: p.streamBoundary || forceBoundary,
    samples,
    bootId: bootIdHex(p.bootId),
    arrivalMs,
  };
}

export function decodeTouch(data: Uint8Array, arrivalMs: number): TouchFrame {
  const p = fromBinary(pb.TouchFrameSchema, data);
  return {
    tDevUs: Number(p.tDevUs),
    active: p.active,
    // Wire position is 0..1000, -1 for no touch (ringv1.proto, TouchFrame.position).
    position: p.active && p.position >= 0 ? p.position / 1000 : null,
    sensors: [...p.sensors],
    bootId: bootIdHex(p.bootId),
    arrivalMs,
  };
}

export function decodeEvent(data: Uint8Array): RingEvent {
  const e = fromBinary(pb.EventSchema, data).event;
  switch (e.case) {
    case 'ack':
      return { kind: 'ack', reqId: e.value.reqId, status: e.value.status, detail: e.value.detail };
    case 'log':
      return { kind: 'log', log: { level: e.value.level, tMs: Number(e.value.tMs), text: e.value.text } };
    case 'profileApplied':
      return {
        kind: 'profileApplied',
        reqId: e.value.reqId,
        profile: e.value.profile as number as StreamProfile,
        // ci_actual is in 1.25 ms units (ringsdk/ringsdk/ring.py:608).
        link: { connIntervalMs: e.value.ciActual * 1.25, latency: e.value.latencyActual, phy: e.value.phyActual },
      };
    case 'timeReply':
      return {
        kind: 'timeReply',
        reqId: e.value.reqId,
        tDevUs: Number(e.value.tDevUs),
        tDevTxUs: Number(e.value.tDevTxUs),
        bootId: bootIdHex(e.value.bootId),
      };
    default:
      return { kind: 'unknown' };
  }
}

function commandCase(body: CommandBody): pb.Command['cmd'] {
  switch (body.kind) {
    case 'startStream':
      return { case: 'startStream', value: create(pb.StartStreamSchema) };
    case 'stopStream':
      return { case: 'stopStream', value: create(pb.StopStreamSchema) };
    case 'getDeviceStatus':
      return { case: 'getDeviceStatus', value: create(pb.GetDeviceStatusSchema) };
    case 'getDeviceTime':
      return { case: 'getDeviceTime', value: create(pb.GetDeviceTimeSchema) };
    case 'setImuConfig':
      return { case: 'setImuConfig', value: create(pb.SetImuConfigSchema, body.config) };
    case 'setStreamProfile':
      return {
        case: 'setStreamProfile',
        value: create(pb.SetStreamProfileSchema, {
          profile: body.profile as number as pb.StreamProfile,
          ...(body.custom ? { custom: body.custom } : {}),
        }),
      };
    case 'setDeviceName':
      return { case: 'setDeviceName', value: create(pb.SetDeviceNameSchema, { name: body.name }) };
    case 'power':
      return {
        case: 'power',
        value: create(pb.PowerCommandSchema, { action: body.action as number as pb.PowerAction }),
      };
    case 'setPowerPolicy':
      return { case: 'setPowerPolicy', value: create(pb.SetPowerPolicySchema, body.policy) };
    case 'setTouchConfig':
      return {
        case: 'setTouchConfig',
        value: create(pb.TouchConfigSchema, {
          enterThreshold: body.config.enterThreshold,
          holdThreshold: body.config.holdThreshold,
          noiseFloor: body.config.noiseFloor,
          releaseMs: body.config.releaseMs,
          sensitivity: body.config.sensitivity,
          // An empty list tells the ring to keep what it has (ringv1/src/main.c:251-272).
          electrodeSensitivityOffset: body.config.electrodeSensitivityOffset ?? [],
          electrodeGainPct: body.config.electrodeGainPct ?? [],
        }),
      };
    case 'recalibrateTouch':
      return { case: 'recalibrateTouch', value: create(pb.RecalibrateTouchSchema, {}) };
  }
}

export function encodeCommand(reqId: number, body: CommandBody): Uint8Array {
  return toBinary(pb.CommandSchema, create(pb.CommandSchema, { reqId, cmd: commandCase(body) }));
}

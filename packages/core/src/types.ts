// Public data models in physical units. Mirrors ringsdk/ringsdk/types.py; nothing
// outside codec.ts should touch generated protobuf types.

export enum StreamProfile {
  IDLE = 0,
  REALTIME = 1,
  RECORD = 2,
  TRANSFER = 3,
  CUSTOM = 4,
}

export enum PowerAction {
  STANDBY = 0,
  SHIP = 1,
  REBOOT_SOFT = 2,
  REBOOT_HARD = 3,
}

/** Wire AckStatus values (ringv1.proto). */
export enum AckStatus {
  OK = 0,
  INVALID = 1,
  UNSUPPORTED = 2,
  BUSY = 3,
  RANGE = 4,
}

export interface ImuConfig {
  odrHz: number;
  accelFsG: number;
  gyroFsDps: number;
  batchSize: number;
}

/** Defaults from ringsdk/ringsdk/types.py:22-25. */
export const DEFAULT_IMU_CONFIG: ImuConfig = { odrHz: 240, accelFsG: 4, gyroFsDps: 2000, batchSize: 2 };

/** Connection intervals are in 1.25 ms units. */
export interface CustomProfile {
  batchSize: number;
  ciMin: number;
  ciMax: number;
  latency: number;
  phy: number;
  onTxFull: number;
  bufferMs: number;
  motionGateDps: number;
}

export interface SensorInfo {
  model: string;
  id: number;
  present: boolean;
  electrodes: number;
}

export interface Capabilities {
  odrHz: number[];
  accelFsG: number[];
  gyroFsDps: number[];
  /** Inclusive [min, max]. */
  batchSize: [number, number];
  profiles: StreamProfile[];
  ota: boolean;
  power: { hardResetOnBattery: boolean; shipOnBattery: boolean };
  /** Firmware 2.2.8+: a Qvar electrode is wired (ringv1.proto, Capabilities.qvar). */
  qvar: boolean;
}

export interface DeviceInfo {
  serial: string;
  model: string;
  hwRevision: string;
  fwVersion: string;
  protoVersion: number;
  /** Platform device identifier; not a MAC address on every platform. */
  address: string;
  name: string;
  imu: SensorInfo;
  touch: SensorInfo;
  capabilities: Capabilities;
  /** 16 hex digits, or null on firmware that does not report one. */
  bootId: string | null;
}

/**
 * `percent` is the firmware's estimate from cell voltage, or null where it has
 * none (firmware before 2.2.7, board v2, or no PMIC reading yet). `supplyMv` is
 * the regulated MCU supply, not the cell voltage.
 */
export interface Battery {
  percent: number | null;
  charging: boolean;
  vinPresent: boolean;
  chargeDone: boolean;
  low: boolean | null;
  supplyMv: number | null;
  pmicUvlo: boolean | null;
  warningSources: number;
}

export interface LinkParams {
  connIntervalMs: number;
  latency: number;
  phy: number;
}

export interface PowerState {
  /** POWER_ON, TOUCH, MOTION, CHARGER, RESET or UNKNOWN. */
  wakeReason: string;
  /** STANDBY, SHIP, REBOOT_SOFT or REBOOT_HARD; null when the ring has none recorded. */
  lastOffReason: string | null;
}

export interface PowerPolicy {
  idleTimeoutS: number;
  wakeOnTouch: boolean;
  wakeOnMotion: boolean;
  lowBatteryStandby: boolean;
}

/** How many electrodes the touch strip has; per-electrode lists have this many entries. */
export const TOUCH_ELECTRODES = 6;

/**
 * sensitivity: 0..3, where 3 is the lowest hardware gain.
 *
 * The two lists tune each electrode by itself, left to right like TouchFrame.sensors, and need firmware 2.2.9
 * (ringv1/proto/ringv1.proto:194-204, ringsdk/docs/touch-tuning.md "逐电极调整").
 * electrodeSensitivityOffset is added to `sensitivity` for that electrode's chip setting; every sum has to stay
 * within 0..3, and a change of any sum restarts the chip like a change of `sensitivity`.
 * electrodeGainPct, 25..400 with 100 for no change, is what the ring multiplies that electrode's count by before
 * it applies the thresholds and works out the position; TouchFrame.sensors stay as the chip read them.
 * Read back, the lists are null on firmware without them. In a request, leaving a list out keeps the ring's values.
 */
export interface TouchConfig {
  enterThreshold: number;
  holdThreshold: number;
  noiseFloor: number;
  releaseMs: number;
  sensitivity: number;
  electrodeSensitivityOffset?: number[] | null;
  electrodeGainPct?: number[] | null;
}

export interface DeviceStatus {
  battery: Battery;
  uptimeMs: number;
  streaming: boolean;
  imuConfig: ImuConfig;
  profile: StreamProfile;
  link: LinkParams;
  power: PowerState;
  drops: number;
  /** Null on firmware before 2.2.3. */
  touchConfig: TouchConfig | null;
  bootId: string | null;
}

export interface ImuSample {
  /** Device time axis, microseconds since boot. */
  tDevUs: number;
  accelG: [number, number, number];
  gyroDps: [number, number, number];
}

export interface ImuBatch {
  tDevUs: number;
  seq: number;
  odrHz: number;
  streamBoundary: boolean;
  samples: ImuSample[];
  bootId: string | null;
  /** Host monotonic clock when the notification arrived, milliseconds. */
  arrivalMs: number;
}

export interface TouchFrame {
  tDevUs: number;
  active: boolean;
  /** 0..1 along the strip, or null when nothing is touching. */
  position: number | null;
  /** Raw difference counts, physical left to right. */
  sensors: number[];
  bootId: string | null;
  arrivalMs: number;
}

export interface LogMessage {
  /** 0 debug, 1 info, 2 warning, 3 error. */
  level: number;
  tMs: number;
  text: string;
}

export interface RingAdvertisement {
  name: string;
  address: string;
  rssiDbm: number | null;
}

/** Exponential reconnect delays. */
export interface ReconnectPolicy {
  initialBackoffMs: number;
  maxBackoffMs: number;
  /** Null retries forever. */
  maxAttempts: number | null;
}

/** Defaults from ringsdk/ringsdk/types.py:336-338. */
export const DEFAULT_RECONNECT: ReconnectPolicy = { initialBackoffMs: 500, maxBackoffMs: 10_000, maxAttempts: null };

export type ConnectionEvent =
  | { type: 'connected'; serial: string }
  | { type: 'disconnected'; reason: string }
  | { type: 'reconnecting'; attempt: number }
  | { type: 'failed'; error: Error };

export type CommandBody =
  | { kind: 'startStream' }
  | { kind: 'stopStream' }
  | { kind: 'getDeviceStatus' }
  | { kind: 'getDeviceTime' }
  | { kind: 'setImuConfig'; config: ImuConfig }
  | { kind: 'setStreamProfile'; profile: StreamProfile; custom?: CustomProfile }
  | { kind: 'setDeviceName'; name: string }
  | { kind: 'power'; action: PowerAction }
  | { kind: 'setPowerPolicy'; policy: PowerPolicy }
  | { kind: 'setTouchConfig'; config: TouchConfig }
  | { kind: 'recalibrateTouch' };

export type RingEvent =
  | { kind: 'ack'; reqId: number; status: number; detail: string }
  | { kind: 'log'; log: LogMessage }
  | { kind: 'profileApplied'; reqId: number; profile: StreamProfile; link: LinkParams }
  | { kind: 'timeReply'; reqId: number; tDevUs: number; tDevTxUs: number; bootId: string | null }
  | { kind: 'unknown' };

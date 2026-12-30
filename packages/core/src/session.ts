// One ring, one session: handshake, commands with acknowledgement, status and
// reconnection. Mirrors ringsdk/ringsdk/ring.py and power.py.
import { PROTO_VERSION, decodeEvent, decodeImu, decodeInfo, decodeStatus, decodeTouch, encodeCommand } from './codec';
import {
  RingCommandError,
  RingDisconnected,
  RingError,
  RingIdentityChanged,
  RingProtocolMismatch,
  RingTimeoutError,
} from './errors';
import type { NotifyChannel, Packet, Transport } from './transport';
import {
  AckStatus,
  DEFAULT_IMU_CONFIG,
  DEFAULT_RECONNECT,
  PowerAction,
  StreamProfile,
  type CommandBody,
  type ConnectionEvent,
  type CustomProfile,
  type DeviceInfo,
  type DeviceStatus,
  type ImuBatch,
  type ImuConfig,
  type LinkParams,
  type LogMessage,
  type PowerPolicy,
  type ReconnectPolicy,
  type RingEvent,
  TOUCH_ELECTRODES,
  type TouchConfig,
  type TouchFrame,
} from './types';

export interface SessionEvents {
  connection: ConnectionEvent;
  status: DeviceStatus;
  imu: ImuBatch;
  touch: TouchFrame;
  log: LogMessage;
}

export interface SessionOptions {
  /** Null disables automatic reconnection. */
  reconnect?: ReconnectPolicy | null;
  /** Receives problems that are survivable, such as an undecodable packet. */
  onWarning?: (message: string) => void;
}

type ReplyKind = 'ack' | 'timeReply' | 'profileApplied';
type ReplyEvent = Extract<RingEvent, { reqId: number }>;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A waiter may be failed before anyone awaits it; that must not surface as an unhandled rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const PROFILE_NAMES = { idle: StreamProfile.IDLE, realtime: StreamProfile.REALTIME, record: StreamProfile.RECORD } as const;
export type NamedProfile = keyof typeof PROFILE_NAMES;

// Rejects control characters and separators other than a plain space, like Python's str.isprintable().
const NOT_PRINTABLE = /[\p{C}\p{Zl}\p{Zp}]|[^\S ]/u;

export class RingSession {
  info: DeviceInfo | null = null;
  status: DeviceStatus | null = null;
  /** Packets that could not be decoded since the session opened. */
  decodeErrors = 0;

  private readonly listeners = new Map<keyof SessionEvents, Set<(value: never) => void>>();
  private readonly pending = new Map<string, Deferred<{ event: ReplyEvent; arrivalMs: number }>>();
  private readonly wanted = new Set<NotifyChannel>();
  private reconnect: ReconnectPolicy | null;
  private readonly onWarning: (message: string) => void;
  private reqId = 0;
  private ready = false;
  private opened = false;
  private closing = false;
  private reconnecting = false;
  private generation = 0;
  private disconnectReason: string | null = null;
  private forceBoundary = false;
  private stream: { profile: NamedProfile; config: ImuConfig } | null = null;

  constructor(
    readonly transport: Transport,
    options: SessionOptions = {},
  ) {
    this.reconnect = options.reconnect === undefined ? DEFAULT_RECONNECT : options.reconnect;
    this.onWarning = options.onWarning ?? (() => {});
  }

  get isConnected(): boolean {
    return this.ready;
  }

  /** Subscribe to decoded data. Returns the function that removes the listener. */
  on<K extends keyof SessionEvents>(name: K, listener: (value: SessionEvents[K]) => void): () => void {
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, (set = new Set()));
    set.add(listener as (value: never) => void);
    return () => set.delete(listener as (value: never) => void);
  }

  private emit<K extends keyof SessionEvents>(name: K, value: SessionEvents[K]): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) {
      try {
        (listener as (value: SessionEvents[K]) => void)(value);
      } catch (error) {
        this.onWarning(`${name} listener failed: ${String(error)}`);
      }
    }
  }

  /** Connect and complete the handshake. On failure the link is released. */
  async open(): Promise<void> {
    if (this.opened) throw new RingError('Session was already opened; create a new one.');
    this.opened = true;
    this.transport.onPacket = (packet) => this.handlePacket(packet);
    this.transport.onDisconnect = () => this.handleLost();
    try {
      await this.handshake();
    } catch (error) {
      await this.close();
      throw error;
    }
    this.emit('connection', { type: 'connected', serial: this.info!.serial });
  }

  /** Stop streaming, fail waiting commands and release the link. */
  async close(): Promise<void> {
    if (this.closing) return;
    if (this.stream && this.ready) {
      try {
        await this.stopImuStream();
      } catch {
        // Best effort: the link may already be gone.
      }
    }
    this.closing = true;
    const wasReady = this.ready;
    this.ready = false;
    this.failPending(new RingDisconnected('Ring session closed.'));
    try {
      await this.transport.disconnect();
    } finally {
      this.transport.onPacket = null;
      this.transport.onDisconnect = null;
    }
    if (wasReady) this.emit('connection', { type: 'disconnected', reason: 'CLOSED' });
  }

  // Order from ringsdk/ringsdk/ring.py:198-227: INFO, version check, STATUS, then notifications.
  private async handshake(expectedSerial?: string): Promise<void> {
    await this.transport.connect();
    const info = decodeInfo(await this.transport.read('info'), this.transport.address);
    if (info.protoVersion !== PROTO_VERSION) throw new RingProtocolMismatch(PROTO_VERSION, info.protoVersion);
    if (expectedSerial !== undefined && info.serial !== expectedSerial) {
      throw new RingIdentityChanged(`Expected serial ${expectedSerial}, got ${info.serial}; reconnect stopped.`);
    }
    this.info = info;
    this.status = decodeStatus(await this.transport.read('status'));
    await this.transport.subscribe('event');
    await this.transport.subscribe('status');
    for (const channel of this.wanted) await this.transport.subscribe(channel);
    this.ready = true;
    this.generation += 1;
  }

  private failPending(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private handlePacket(packet: Packet): void {
    try {
      switch (packet.channel) {
        case 'event': {
          const event = decodeEvent(packet.data);
          if (event.kind === 'log') this.emit('log', event.log);
          else if (event.kind !== 'unknown') {
            this.pending.get(`${event.kind}:${event.reqId}`)?.resolve({ event, arrivalMs: packet.arrivalMs });
          }
          return;
        }
        case 'status':
          this.status = decodeStatus(packet.data);
          this.emit('status', this.status);
          return;
        case 'imu': {
          if (!this.status) return;
          const batch = decodeImu(packet.data, this.status.imuConfig, packet.arrivalMs, this.forceBoundary);
          this.forceBoundary = false;
          this.emit('imu', batch);
          return;
        }
        case 'touch':
          this.emit('touch', decodeTouch(packet.data, packet.arrivalMs));
          return;
      }
    } catch (error) {
      this.decodeErrors += 1;
      this.onWarning(`Could not decode ${packet.channel} packet: ${String(error)}`);
    }
  }

  private handleLost(): void {
    if (this.closing) return;
    this.ready = false;
    const reason = this.disconnectReason ?? 'LINK_LOST';
    this.failPending(new RingDisconnected(`Disconnected (${reason}); command was not retried.`));
    if (this.reconnecting) return; // The running loop sees its attempt fail and retries.
    this.emit('connection', { type: 'disconnected', reason });
    if (this.disconnectReason || !this.reconnect || !this.info) return;
    void this.reconnectLoop(this.info.serial);
  }

  // Backoff from ringsdk/ringsdk/ring.py:293-340.
  private async reconnectLoop(serial: string): Promise<void> {
    this.reconnecting = true;
    try {
      for (let attempt = 1; !this.closing; attempt += 1) {
        const policy = this.reconnect;
        if (!policy) return;
        if (policy.maxAttempts !== null && attempt > policy.maxAttempts) {
          this.emit('connection', {
            type: 'failed',
            error: new RingDisconnected('Reconnect attempts exhausted; scan and connect again.'),
          });
          return;
        }
        this.emit('connection', { type: 'reconnecting', attempt });
        await sleep(Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** Math.min(attempt - 1, 20)));
        if (this.closing) return;
        try {
          await this.transport.disconnect();
          await this.handshake(serial);
          this.forceBoundary = true;
          await this.restoreStream();
          this.emit('connection', { type: 'connected', serial });
          return;
        } catch (error) {
          this.ready = false;
          if (error instanceof RingIdentityChanged || error instanceof RingProtocolMismatch) {
            await this.transport.disconnect().catch(() => {});
            this.emit('connection', { type: 'failed', error });
            return;
          }
          this.onWarning(`Reconnect ${attempt} failed: ${String(error)}`);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }

  private async restoreStream(): Promise<void> {
    if (!this.stream) return;
    await this.setProfile(this.stream.profile);
    await this.setImuConfig(this.stream.config);
    await this.command({ kind: 'startStream' });
  }

  /**
   * How long a command round trip may take on the current link. With peripheral
   * latency the ring listens only every (latency + 1) connection events, so the
   * IDLE profile needs seconds. (ringsdk/ringsdk/ring.py:488-499)
   */
  linkTimeoutMs(minimumMs = 0): number {
    const link = this.status?.link;
    if (!link || link.connIntervalMs <= 0) return minimumMs;
    return Math.max(minimumMs, (link.latency + 3) * link.connIntervalMs + 500);
  }

  private async command(
    body: CommandBody,
    options: { reply?: Exclude<ReplyKind, 'ack'>; timeoutMs?: number } = {},
  ): Promise<{ event: ReplyEvent; sentMs: number; arrivalMs: number } | null> {
    const timeoutMs = this.linkTimeoutMs(options.timeoutMs ?? 2000);
    if (!this.ready) throw new RingDisconnected('Ring is not ready; wait for the connection before issuing commands.');
    // Zero is reserved for unsolicited events (ringv1.proto, ProfileApplied.req_id).
    this.reqId = ((this.reqId + 1) >>> 0) || 1;
    const req = this.reqId;
    const kinds: ReplyKind[] = options.reply ? ['ack', options.reply] : ['ack'];
    const waiters = kinds.map(() => deferred<{ event: ReplyEvent; arrivalMs: number }>());
    kinds.forEach((kind, i) => this.pending.set(`${kind}:${req}`, waiters[i]!));
    const sentMs = performance.now();
    const remaining = (): number => timeoutMs - (performance.now() - sentMs);
    const timedOut = (): Error =>
      new RingTimeoutError(`${body.kind} req_id=${req} timed out after ${timeoutMs} ms; check the Bluetooth link.`);
    try {
      await withTimeout(this.transport.write(encodeCommand(req, body)), timeoutMs, timedOut);
      const ack = await withTimeout(waiters[0]!.promise, remaining(), timedOut);
      if (ack.event.kind === 'ack' && ack.event.status !== AckStatus.OK) {
        throw new RingCommandError(ack.event.status, ack.event.detail);
      }
      if (!options.reply) return null;
      const reply = await withTimeout(waiters[1]!.promise, remaining(), timedOut);
      return { event: reply.event, sentMs, arrivalMs: reply.arrivalMs };
    } finally {
      for (const kind of kinds) this.pending.delete(`${kind}:${req}`);
    }
  }

  /** Read the current status from the ring. */
  async refreshStatus(): Promise<DeviceStatus> {
    this.status = decodeStatus(await this.transport.read('status'));
    this.emit('status', this.status);
    return this.status;
  }

  /** Turn touch or IMU notifications on. Re-applied after a reconnect. */
  async enableNotifications(channel: 'imu' | 'touch'): Promise<void> {
    this.wanted.add(channel);
    if (this.ready) await this.transport.subscribe(channel);
  }

  async disableNotifications(channel: 'imu' | 'touch'): Promise<void> {
    this.wanted.delete(channel);
    if (this.ready) await this.transport.unsubscribe(channel);
  }

  /** Validate against the ring's capabilities, then apply. (ringsdk/ringsdk/ring.py:536-555) */
  async setImuConfig(config: ImuConfig = DEFAULT_IMU_CONFIG): Promise<void> {
    const caps = this.requireInfo().capabilities;
    if (
      !caps.odrHz.includes(config.odrHz) ||
      !caps.accelFsG.includes(config.accelFsG) ||
      !caps.gyroFsDps.includes(config.gyroFsDps) ||
      config.batchSize < caps.batchSize[0] ||
      config.batchSize > caps.batchSize[1]
    ) {
      throw new RangeError('IMU configuration is outside what this ring supports');
    }
    await this.command({ kind: 'setImuConfig', config });
    if (this.status) {
      this.status = { ...this.status, imuConfig: { ...config } };
      this.emit('status', this.status);
    }
    if (this.stream) this.stream.config = { ...config };
  }

  /**
   * Apply touch thresholds and gain, then read them back. Changing sensitivity, or any electrode's own chip
   * setting, recalibrates the sensor, so fingers must be off the strip until this resolves.
   * A per-electrode list left out keeps what the ring has; giving one needs firmware 2.2.9.
   * (ringsdk/ringsdk/ring.py set_touch_config, ringsdk/docs/touch-tuning.md "逐电极调整")
   */
  async setTouchConfig(config: TouchConfig): Promise<TouchConfig> {
    const values = [config.enterThreshold, config.holdThreshold, config.noiseFloor, config.releaseMs, config.sensitivity];
    if (
      !values.every(Number.isInteger) ||
      !(0 <= config.noiseFloor && config.noiseFloor < config.holdThreshold) ||
      !(config.holdThreshold < config.enterThreshold && config.enterThreshold <= 255) ||
      !(0 <= config.releaseMs && config.releaseMs <= 250) ||
      !(0 <= config.sensitivity && config.sensitivity <= 3)
    ) {
      throw new RangeError(
        'Require 0 <= noiseFloor < holdThreshold < enterThreshold <= 255; releaseMs 0..250; sensitivity 0..3',
      );
    }
    const offsets = config.electrodeSensitivityOffset ?? null;
    const gains = config.electrodeGainPct ?? null;
    const whole = (list: number[]): boolean => list.length === TOUCH_ELECTRODES && list.every(Number.isInteger);
    if (offsets && !(whole(offsets) && offsets.every((offset) => 0 <= config.sensitivity + offset && config.sensitivity + offset <= 3))) {
      throw new RangeError('Require six electrode offsets, each keeping sensitivity + offset within 0..3');
    }
    if (gains && !(whole(gains) && gains.every((gain) => 25 <= gain && gain <= 400))) {
      throw new RangeError('Require six electrode gains, each 25..400');
    }
    // Older firmware would drop the lists and still say OK (unknown fields are skipped), so stop here instead.
    const known = this.status?.touchConfig;
    if ((offsets || gains) && known && !known.electrodeGainPct) {
      throw new RingCommandError(AckStatus.UNSUPPORTED, 'Per-electrode touch tuning needs firmware 2.2.9');
    }
    await this.command({ kind: 'setTouchConfig', config }, { timeoutMs: 8000 });
    const applied = (await this.refreshStatus()).touchConfig;
    const alike = (want: number[] | null, got: number[] | null | undefined): boolean =>
      !want || (!!got && want.every((value, i) => value === got[i]));
    if (
      !applied ||
      applied.enterThreshold !== config.enterThreshold ||
      applied.holdThreshold !== config.holdThreshold ||
      applied.noiseFloor !== config.noiseFloor ||
      applied.releaseMs !== config.releaseMs ||
      applied.sensitivity !== config.sensitivity ||
      !alike(offsets, applied.electrodeSensitivityOffset) ||
      !alike(gains, applied.electrodeGainPct)
    ) {
      throw new RingCommandError(AckStatus.INVALID, 'Touch configuration readback differs; check firmware support');
    }
    return applied;
  }

  /**
   * Have the ring take a new touch baseline with its current settings. Needs
   * firmware 2.2.8; older firmware rejects the command with AckStatus.UNSUPPORTED.
   * Nothing may touch the strip until this resolves (1 to 2 s): whatever rests
   * on it becomes the new zero. Thresholds and gain stay as they are.
   * (ringsdk/ringsdk/ring.py:580-597)
   */
  async recalibrateTouch(): Promise<TouchConfig | null> {
    await this.command({ kind: 'recalibrateTouch' }, { timeoutMs: 8000 });
    return (await this.refreshStatus()).touchConfig;
  }

  /** Switch stream profile and return the link parameters the host actually negotiated. */
  async setProfile(profile: NamedProfile | CustomProfile): Promise<LinkParams> {
    let body: CommandBody;
    let target: StreamProfile;
    if (typeof profile === 'string') {
      target = PROFILE_NAMES[profile];
      body = { kind: 'setStreamProfile', profile: target };
    } else {
      const c = profile;
      // Limits from ringsdk/ringsdk/ring.py:584-594.
      if (
        !(1 <= c.batchSize && c.batchSize <= 12) ||
        !(6 <= c.ciMin && c.ciMin <= c.ciMax && c.ciMax <= 3200) ||
        !(0 <= c.latency && c.latency <= 499) ||
        c.ciMax * (c.latency + 1) * 2500 >= 6_000_000 ||
        (c.phy !== 1 && c.phy !== 2) ||
        (c.onTxFull !== 0 && c.onTxFull !== 1) ||
        !(0 <= c.bufferMs && c.bufferMs <= 1000) ||
        !(0 <= c.motionGateDps && c.motionGateDps <= 100)
      ) {
        throw new RangeError('Invalid custom profile');
      }
      target = StreamProfile.CUSTOM;
      body = { kind: 'setStreamProfile', profile: target, custom: c };
    }
    if (!this.requireInfo().capabilities.profiles.includes(target)) {
      throw new RangeError('This ring does not offer that profile');
    }
    const result = await this.command(body, { reply: 'profileApplied' });
    const event = result!.event;
    if (event.kind !== 'profileApplied') throw new RingError('Unexpected reply to setStreamProfile');
    if (this.status) {
      this.status = { ...this.status, profile: target, link: event.link };
      this.emit('status', this.status);
    }
    return event.link;
  }

  /**
   * Start the IMU stream: notifications, profile, sensor settings, then start.
   * Record batches 12 samples per packet, realtime 2. (ringsdk/ringsdk/ring.py:65-84)
   */
  async startImuStream(profile: 'realtime' | 'record' = 'realtime', config?: ImuConfig): Promise<void> {
    if (this.stream) throw new RingError('The IMU stream is already running.');
    const imuConfig = config ?? { ...DEFAULT_IMU_CONFIG, batchSize: profile === 'record' ? 12 : 2 };
    await this.enableNotifications('imu');
    try {
      await this.setProfile(profile);
      await this.setImuConfig(imuConfig);
      await this.command({ kind: 'startStream' });
      this.stream = { profile, config: imuConfig };
    } catch (error) {
      await this.disableNotifications('imu').catch(() => {});
      throw error;
    }
  }

  /**
   * Stop the IMU stream. With `idle` (default) the ring also returns to the slow
   * IDLE link unless touch is still being watched; the next command then takes
   * seconds, so pass false when restarting soon. (ringsdk/ringsdk/ring.py:93-109)
   */
  async stopImuStream(idle = true): Promise<void> {
    if (!this.stream) return;
    this.stream = null;
    if (!this.ready) return;
    await this.command({ kind: 'stopStream' });
    if (idle) {
      await this.disableNotifications('imu');
      if (!this.wanted.has('touch')) await this.setProfile('idle');
    }
  }

  /** Persist a new advertised name: 1 to 26 bytes of printable UTF-8. (ringsdk/ringsdk/ring.py:627-636) */
  async setName(name: string): Promise<void> {
    const bytes = new TextEncoder().encode(name).length;
    if (bytes < 1 || bytes > 26 || NOT_PRINTABLE.test(name)) {
      throw new RangeError('Device name must be 1 to 26 bytes of printable UTF-8');
    }
    await this.command({ kind: 'setDeviceName', name });
    if (this.info) this.info = { ...this.info, name };
  }

  /** Persist the automatic sleep and wake policy. (ringsdk/ringsdk/power.py:61-69) */
  async setPowerPolicy(policy: PowerPolicy): Promise<void> {
    if (!Number.isInteger(policy.idleTimeoutS) || policy.idleTimeoutS < 0 || policy.idleTimeoutS > 604_800) {
      throw new RangeError('idleTimeoutS must be 0..604800');
    }
    if (!policy.wakeOnTouch && !policy.wakeOnMotion) {
      throw new RangeError('At least one wake source is required, or the ring could never be woken');
    }
    await this.command({ kind: 'setPowerPolicy', policy });
  }

  /** Put the ring to sleep. It acknowledges, then drops the link; touch or motion wakes it. */
  async standby(): Promise<void> {
    await this.command({ kind: 'power', action: PowerAction.STANDBY });
    this.disconnectReason = 'STANDBY';
  }

  /** Ship mode: only connecting a charger wakes the ring again, so it needs explicit confirmation. */
  async ship(options: { confirm: true }): Promise<void> {
    if (options?.confirm !== true) throw new RingError('ship requires { confirm: true }; only a charger can wake the ring');
    await this.command({ kind: 'power', action: PowerAction.SHIP });
    this.disconnectReason = 'SHIP';
  }

  /**
   * Reboot and wait for the same ring to come back. A hard reset that the ring
   * cannot do on battery falls back to a soft one; the returned value says which
   * happened. (ringsdk/ringsdk/power.py:30-59)
   */
  async reboot(options: { hard?: boolean; timeoutMs?: number } = {}): Promise<'soft' | 'hard'> {
    const previous = this.reconnect;
    this.reconnect = previous ?? DEFAULT_RECONNECT;
    try {
      let hard = options.hard ?? false;
      const generation = this.generation;
      if (hard && !this.requireInfo().capabilities.power.hardResetOnBattery) {
        if (!(await this.refreshStatus()).battery.vinPresent) hard = false;
      }
      try {
        await this.command({ kind: 'power', action: hard ? PowerAction.REBOOT_HARD : PowerAction.REBOOT_SOFT });
      } catch (error) {
        if (!hard || !(error instanceof RingCommandError) || error.status !== AckStatus.UNSUPPORTED) throw error;
        hard = false;
        await this.command({ kind: 'power', action: PowerAction.REBOOT_SOFT });
      }
      const deadline = performance.now() + (options.timeoutMs ?? 60_000);
      while (this.generation === generation || !this.ready) {
        if (this.closing) throw new RingDisconnected('Ring session closed.');
        if (performance.now() >= deadline) {
          throw new RingTimeoutError('Reboot did not reconnect in time; scan for the ring again.');
        }
        await sleep(100);
      }
      return hard ? 'hard' : 'soft';
    } finally {
      this.reconnect = previous;
    }
  }

  private requireInfo(): DeviceInfo {
    if (!this.info) throw new RingDisconnected('Ring is not connected yet.');
    return this.info;
  }
}

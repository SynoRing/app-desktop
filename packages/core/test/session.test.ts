// RingSession against the simulated ring: handshake, commands, validation,
// streaming, power and reconnection.
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AckStatus,
  PowerAction,
  RingCommandError,
  RingDisconnected,
  RingError,
  RingNotFound,
  RingProtocolMismatch,
  RingSession,
  RingTimeoutError,
  StreamProfile,
  type ImuBatch,
  type ReconnectPolicy,
  type SessionOptions,
  type TouchFrame,
} from '../src/index';
import { SimulatedRing, type SimulatedRingOptions } from '../src/sim/simulated-ring';

const FAST: ReconnectPolicy = { initialBackoffMs: 5, maxBackoffMs: 20, maxAttempts: null };
const TOUCH = { enterThreshold: 200, holdThreshold: 150, noiseFloor: 30, releaseMs: 60, sensitivity: 2 };

const sessions: RingSession[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) await session.close();
});

function make(ringOptions: SimulatedRingOptions = {}, options: SessionOptions = { reconnect: FAST }) {
  const ring = new SimulatedRing(ringOptions);
  const session = new RingSession(ring, options);
  sessions.push(session);
  const events: string[] = [];
  session.on('connection', (e) => {
    if (e.type === 'connected') events.push('connected');
    else if (e.type === 'disconnected') events.push(`disconnected:${e.reason}`);
    else if (e.type === 'reconnecting') events.push(`reconnecting:${e.attempt}`);
    else events.push(`failed:${e.error.name}`);
  });
  return { ring, session, events };
}

async function opened(ringOptions?: SimulatedRingOptions, options?: SessionOptions) {
  const made = make(ringOptions, options);
  await made.session.open();
  return made;
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const cases = (ring: SimulatedRing): (string | undefined)[] => ring.received.map((c) => c.cmd.case);

describe('handshake', () => {
  it('reads identity and status, then reports connected', async () => {
    const { session, events } = await opened({ serial: 'ABC123', name: 'RingV1-Test', batteryPct: 64 });
    expect(session.isConnected).toBe(true);
    expect(session.info).toMatchObject({ serial: 'ABC123', name: 'RingV1-Test', protoVersion: 2, address: 'sim:ABC123' });
    expect(session.status?.battery.percent).toBe(64);
    expect(session.status?.profile).toBe(StreamProfile.IDLE);
    expect(events).toEqual(['connected']);
  });

  it('refuses a ring that speaks another protocol version', async () => {
    const { session, events } = make({ protoVersion: 1 });
    const error = await session.open().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RingProtocolMismatch);
    expect(error).toMatchObject({ app: 2, device: 1 });
    expect(session.isConnected).toBe(false);
    expect(events).toEqual([]);
  });

  it('reports a ring that does not answer', async () => {
    const { ring, session } = make();
    ring.unreachable = true;
    await expect(session.open()).rejects.toBeInstanceOf(RingNotFound);
  });

  it('cannot be opened twice', async () => {
    const { session } = await opened();
    await expect(session.open()).rejects.toBeInstanceOf(RingError);
  });
});

describe('commands', () => {
  it('resolve on acknowledgement and number requests from 1', async () => {
    const { ring, session } = await opened();
    await session.setName('左手');
    await session.setName('右手');
    expect(ring.name).toBe('右手');
    expect(session.info?.name).toBe('右手');
    expect(ring.received.map((c) => c.reqId)).toEqual([1, 2]);
  });

  it('surface the status and detail of a rejection', async () => {
    const { session } = await opened(); // On battery: the simulated ring refuses ship mode.
    const error = await session.ship({ confirm: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RingCommandError);
    expect(error).toMatchObject({ status: AckStatus.UNSUPPORTED, detail: 'ship needs a charger' });
  });

  it('wait the latency-aware time on the idle link, then time out', async () => {
    const { ring, session } = await opened();
    // IDLE: 397.5 ms interval, latency 4 -> (4 + 3) * 397.5 + 500.
    expect(session.linkTimeoutMs(2000)).toBe(3282.5);
    vi.useFakeTimers();
    ring.silent = true;
    let settled = false;
    const result = session.setName('x').then(
      () => 'resolved',
      (e: unknown) => e,
    );
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(3200);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBeInstanceOf(RingTimeoutError);
  });

  it('are refused while the ring is not connected', async () => {
    const { session } = make();
    await expect(session.setName('x')).rejects.toBeInstanceOf(RingDisconnected);
  });

  it('pushed status updates reach listeners', async () => {
    const { ring, session } = await opened();
    const seen: boolean[] = [];
    session.on('status', (s) => seen.push(s.streaming));
    await session.setName('abc');
    await waitFor(() => seen.length > 0, 'a status notification');
    expect(ring.received).toHaveLength(1);
  });
});

describe('validation happens before anything is sent', () => {
  it('IMU configuration outside the ring capabilities', async () => {
    const { ring, session } = await opened();
    await expect(session.setImuConfig({ odrHz: 999, accelFsG: 4, gyroFsDps: 2000, batchSize: 2 })).rejects.toThrow(RangeError);
    await expect(session.setImuConfig({ odrHz: 240, accelFsG: 4, gyroFsDps: 2000, batchSize: 13 })).rejects.toThrow(RangeError);
    expect(ring.received).toHaveLength(0);
  });

  it('touch thresholds must be ordered', async () => {
    const { ring, session } = await opened();
    await expect(session.setTouchConfig({ ...TOUCH, holdThreshold: 200 })).rejects.toThrow(RangeError);
    await expect(session.setTouchConfig({ ...TOUCH, sensitivity: 4 })).rejects.toThrow(RangeError);
    await expect(session.setTouchConfig({ ...TOUCH, releaseMs: 251 })).rejects.toThrow(RangeError);
    await expect(session.setTouchConfig({ ...TOUCH, noiseFloor: 1.5 })).rejects.toThrow(RangeError);
    expect(ring.received).toHaveLength(0);
  });

  it('power policy needs a wake source and a sane timeout', async () => {
    const { ring, session } = await opened();
    const policy = { idleTimeoutS: 600, wakeOnTouch: true, wakeOnMotion: true, lowBatteryStandby: true };
    await expect(session.setPowerPolicy({ ...policy, wakeOnTouch: false, wakeOnMotion: false })).rejects.toThrow(RangeError);
    await expect(session.setPowerPolicy({ ...policy, idleTimeoutS: 604_801 })).rejects.toThrow(RangeError);
    expect(ring.received).toHaveLength(0);
    await session.setPowerPolicy({ ...policy, idleTimeoutS: 1800, wakeOnMotion: false });
    expect(ring.powerPolicy).toEqual({ ...policy, idleTimeoutS: 1800, wakeOnMotion: false });
  });

  it('device name is 1 to 26 bytes of printable UTF-8', async () => {
    const { ring, session } = await opened();
    await expect(session.setName('')).rejects.toThrow(RangeError);
    await expect(session.setName('a'.repeat(27))).rejects.toThrow(RangeError);
    await expect(session.setName('戒'.repeat(9))).rejects.toThrow(RangeError); // 27 bytes
    await expect(session.setName('tab\there')).rejects.toThrow(RangeError);
    expect(ring.received).toHaveLength(0);
    await session.setName('戒'.repeat(8)); // 24 bytes
    await session.setName('My Ring 2');
    expect(ring.name).toBe('My Ring 2');
  });

  it('custom profile limits', async () => {
    const { ring, session } = await opened();
    const custom = { batchSize: 2, ciMin: 6, ciMax: 12, latency: 0, phy: 2, onTxFull: 0, bufferMs: 0, motionGateDps: 0 };
    await expect(session.setProfile({ ...custom, ciMin: 5 })).rejects.toThrow(RangeError);
    await expect(session.setProfile({ ...custom, phy: 3 })).rejects.toThrow(RangeError);
    // Supervision budget: ciMax * (latency + 1) * 2500 must stay under 6 000 000.
    await expect(session.setProfile({ ...custom, ciMax: 800, latency: 2 })).rejects.toThrow(RangeError);
    expect(ring.received).toHaveLength(0);
    expect(await session.setProfile({ ...custom, ciMax: 40, latency: 1, phy: 1 })).toEqual({
      connIntervalMs: 50,
      latency: 1,
      phy: 1,
    });
    expect(session.status?.profile).toBe(StreamProfile.CUSTOM);
  });

  it('ship mode needs explicit confirmation', async () => {
    const { ring, session } = await opened({ charging: true });
    await expect(session.ship({} as { confirm: true })).rejects.toBeInstanceOf(RingError);
    expect(ring.received).toHaveLength(0);
  });
});

describe('settings', () => {
  it('touch configuration is applied and read back', async () => {
    const { session } = await opened();
    // The default simulated firmware is older than 2.2.9: no per-electrode lists.
    const applied = { ...TOUCH, electrodeSensitivityOffset: null, electrodeGainPct: null };
    expect(await session.setTouchConfig(TOUCH)).toEqual(applied);
    expect(session.status?.touchConfig).toEqual(applied);
  });

  it('profile change returns the negotiated link and updates status', async () => {
    const { session } = await opened();
    expect(await session.setProfile('realtime')).toEqual({ connIntervalMs: 15, latency: 0, phy: 2 });
    expect(session.status?.profile).toBe(StreamProfile.REALTIME);
    expect(session.linkTimeoutMs(2000)).toBe(2000);
  });
});

describe('IMU stream', () => {
  it('starts in the SDK order and delivers scaled samples', async () => {
    const { ring, session } = await opened();
    const batches: ImuBatch[] = [];
    session.on('imu', (b) => batches.push(b));
    await session.startImuStream('realtime');
    expect(cases(ring)).toEqual(['setStreamProfile', 'setImuConfig', 'startStream']);
    await waitFor(() => batches.length >= 2, 'two IMU batches');
    expect(batches[0]!.streamBoundary).toBe(true);
    expect(batches[1]!.streamBoundary).toBe(false);
    expect(batches[0]!.samples).toHaveLength(2);
    expect(batches[0]!.samples[0]!.accelG[2]).toBeCloseTo(1, 3);
    expect(batches[1]!.seq).toBe(batches[0]!.seq + 1);

    await session.stopImuStream();
    expect(cases(ring).slice(3)).toEqual(['stopStream', 'setStreamProfile']);
    const last = ring.received.at(-1)!.cmd;
    expect(last.case === 'setStreamProfile' && last.value.profile).toBe(StreamProfile.IDLE);
    const count = batches.length;
    await pause(30);
    expect(batches.length).toBe(count);
  });

  it('record profile batches 12 samples', async () => {
    const { ring, session } = await opened();
    await session.startImuStream('record');
    const config = ring.received[1]!.cmd;
    expect(config.case === 'setImuConfig' && config.value.batchSize).toBe(12);
  });

  it('stays on the fast link while touch is still watched', async () => {
    const { ring, session } = await opened();
    await session.enableNotifications('touch');
    await session.startImuStream();
    await session.stopImuStream();
    expect(cases(ring).at(-1)).toBe('stopStream');
  });

  it('cannot be started twice', async () => {
    const { session } = await opened();
    await session.startImuStream();
    await expect(session.startImuStream()).rejects.toBeInstanceOf(RingError);
  });
});

describe('touch', () => {
  it('frames arrive once notifications are enabled', async () => {
    const { ring, session } = await opened();
    const frames: TouchFrame[] = [];
    session.on('touch', (f) => frames.push(f));
    ring.emitTouch(0.5);
    expect(frames).toHaveLength(0);
    await session.enableNotifications('touch');
    ring.emitTouch(0.437);
    ring.emitTouch(null);
    expect(frames.map((f) => f.active)).toEqual([true, false]);
    // The position is worked out from the six readings, as the firmware does, so it lands near the finger.
    expect(frames[0]!.position).toBeCloseTo(0.437, 1);
    expect(frames[1]!.position).toBeNull();
    expect(frames[0]!.sensors).toHaveLength(6);
  });
});

describe('robustness', () => {
  it('an undecodable packet is counted and does not end the session', async () => {
    const warnings: string[] = [];
    const { ring, session } = await opened({}, { reconnect: FAST, onWarning: (m) => warnings.push(m) });
    ring.onPacket?.({ channel: 'status', data: new Uint8Array([0xff, 0xff, 0xff]), arrivalMs: 0 });
    expect(session.decodeErrors).toBe(1);
    expect(warnings).toHaveLength(1);
    await session.setName('still works');
  });

  it('a failing listener does not stop the others', async () => {
    const { ring, session } = await opened();
    await session.enableNotifications('touch');
    let reached = false;
    session.on('touch', () => {
      throw new Error('listener bug');
    });
    session.on('touch', () => (reached = true));
    ring.emitTouch(0.1);
    expect(reached).toBe(true);
  });
});

describe('reconnection', () => {
  it('fails the waiting command, then reconnects to the same ring', async () => {
    const { ring, session, events } = await opened();
    ring.silent = true;
    const waiting = session.setName('lost').catch((e: unknown) => e);
    await pause(5);
    ring.dropLink();
    expect(await waiting).toBeInstanceOf(RingDisconnected);
    ring.silent = false;
    await waitFor(() => events.at(-1) === 'connected' && events.length > 1, 'reconnection');
    expect(events).toEqual(['connected', 'disconnected:LINK_LOST', 'reconnecting:1', 'connected']);
    await session.setName('back');
    expect(ring.name).toBe('back');
  });

  it('restores a running stream and its notifications', async () => {
    const { ring, session, events } = await opened();
    const batches: ImuBatch[] = [];
    session.on('imu', (b) => batches.push(b));
    await session.startImuStream('record');
    await waitFor(() => batches.length >= 1, 'a batch before the drop');
    ring.received.length = 0;
    ring.dropLink();
    await waitFor(() => events.at(-1) === 'connected' && events.length > 1, 'reconnection');
    expect(cases(ring)).toEqual(['setStreamProfile', 'setImuConfig', 'startStream']);
    const before = batches.length;
    await waitFor(() => batches.length > before, 'a batch after the drop');
    expect(batches[before]!.streamBoundary).toBe(true);
    expect(batches[before]!.samples).toHaveLength(12);
  });

  it('backs off exponentially up to the cap and gives up after maxAttempts', async () => {
    const { ring, session, events } = await opened({}, {
      reconnect: { initialBackoffMs: 100, maxBackoffMs: 300, maxAttempts: 4 },
    });
    vi.useFakeTimers();
    const start = Date.now();
    const at: number[] = [];
    session.on('connection', (e) => {
      if (e.type !== 'connected') at.push(Date.now() - start);
    });
    ring.dropLink();
    ring.unreachable = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(events).toEqual([
      'connected',
      'disconnected:LINK_LOST',
      'reconnecting:1',
      'reconnecting:2',
      'reconnecting:3',
      'reconnecting:4',
      'failed:RingDisconnected',
    ]);
    // Waits of 100, 200, 300 (capped from 400) and 300 ms.
    expect(at.slice(1)).toEqual([0, 100, 300, 600, 900]);
  });

  it('keeps trying until the ring answers again', async () => {
    const { ring, events } = await opened();
    ring.dropLink();
    ring.unreachable = true;
    await waitFor(() => events.includes('reconnecting:3'), 'three attempts');
    ring.unreachable = false;
    await waitFor(() => events.at(-1) === 'connected', 'reconnection');
  });

  it('stops for good when a different ring answers', async () => {
    const { ring, session, events } = await opened({ serial: 'MINE' });
    ring.dropLink();
    ring.serial = 'OTHER';
    await waitFor(() => events.some((e) => e.startsWith('failed')), 'the failure');
    await pause(60);
    expect(events).toEqual(['connected', 'disconnected:LINK_LOST', 'reconnecting:1', 'failed:RingIdentityChanged']);
    expect(session.isConnected).toBe(false);
  });

  it('does not reconnect when disabled', async () => {
    const { ring, events } = await opened({}, { reconnect: null });
    ring.dropLink();
    await pause(40);
    expect(events).toEqual(['connected', 'disconnected:LINK_LOST']);
  });
});

describe('power', () => {
  it('standby is a deliberate disconnect: no reconnection', async () => {
    const { ring, session, events } = await opened();
    await session.standby();
    await waitFor(() => events.length > 1, 'the disconnect');
    await pause(60);
    expect(events).toEqual(['connected', 'disconnected:STANDBY']);
    const sent = ring.received.at(-1)!.cmd;
    expect(sent.case === 'power' && sent.value.action).toBe(PowerAction.STANDBY);
  });

  it('ship mode on a charger disconnects with its own reason', async () => {
    const { session, events } = await opened({ charging: true });
    await session.ship({ confirm: true });
    await waitFor(() => events.length > 1, 'the disconnect');
    expect(events).toEqual(['connected', 'disconnected:SHIP']);
  });

  it('soft reboot waits for the same ring in a new boot', async () => {
    const { session, events } = await opened();
    const boot = session.info?.bootId;
    expect(await session.reboot()).toBe('soft');
    expect(session.isConnected).toBe(true);
    expect(session.info?.bootId).not.toBe(boot);
    expect(session.status?.power.lastOffReason).toBe('REBOOT_SOFT');
    expect(events).toEqual(['connected', 'disconnected:LINK_LOST', 'reconnecting:1', 'connected']);
  });

  it('hard reboot on battery falls back to soft when the ring cannot do it', async () => {
    const { ring, session } = await opened();
    expect(await session.reboot({ hard: true })).toBe('soft');
    const sent = ring.received.at(-1)!.cmd;
    expect(sent.case === 'power' && sent.value.action).toBe(PowerAction.REBOOT_SOFT);
  });

  it('hard reboot on a charger is sent as hard, and retried soft if refused', async () => {
    const charging = await opened({ charging: true });
    expect(await charging.session.reboot({ hard: true })).toBe('hard');

    const refused = await opened({ charging: true });
    refused.ring.failNext = AckStatus.UNSUPPORTED;
    expect(await refused.session.reboot({ hard: true })).toBe('soft');
    expect(refused.ring.received.map((c) => c.cmd.case === 'power' && c.cmd.value.action)).toEqual([
      PowerAction.REBOOT_HARD,
      PowerAction.REBOOT_SOFT,
    ]);
  });

  it('reboot reconnects even when automatic reconnection is off', async () => {
    const { session } = await opened({}, { reconnect: null });
    expect(await session.reboot()).toBe('soft');
    expect(session.isConnected).toBe(true);
  });
});

describe('close', () => {
  it('stops the stream, reports CLOSED and refuses further commands', async () => {
    const { ring, session, events } = await opened();
    await session.startImuStream();
    await session.close();
    expect(cases(ring)).toContain('stopStream');
    expect(events).toEqual(['connected', 'disconnected:CLOSED']);
    await expect(session.setName('x')).rejects.toBeInstanceOf(RingDisconnected);
    ring.dropLink();
    await pause(30);
    expect(events).toHaveLength(2);
  });
});

describe('the touch strip', () => {
  const frame = async (session: RingSession): Promise<TouchFrame> =>
    new Promise((resolve) => {
      const off = session.on('touch', (f) => {
        off();
        resolve(f);
      });
    });

  it('reports idle readings by itself once touch is subscribed', async () => {
    const { session } = await opened({ touch: { drift: [4, 0, 7, 0, 0, 2] } });
    await session.enableNotifications('touch');
    const idle = await frame(session);
    expect(idle).toMatchObject({ active: false, position: null, sensors: [4, 0, 7, 0, 0, 2] });
  });

  it('reads stronger at a higher gain and stops at 255', async () => {
    const { ring, session } = await opened({ touch: { signal: 100 } });
    await session.enableNotifications('touch');
    ring.touchAt(0.4);
    expect((await frame(session)).sensors[2]).toBe(100);
    // A new gain makes the chip take a new baseline, so the finger comes off first.
    ring.touchAt(null);
    await session.setTouchConfig({ enterThreshold: 180, holdThreshold: 140, noiseFloor: 50, releaseMs: 40, sensitivity: 1 });
    ring.touchAt(0.4);
    expect((await frame(session)).sensors[2]).toBe(200);
    ring.touchAt(null);
    await session.setTouchConfig({ enterThreshold: 180, holdThreshold: 140, noiseFloor: 50, releaseMs: 40, sensitivity: 0 });
    ring.touchAt(0.4);
    expect((await frame(session)).sensors[2]).toBe(255);
  });

  it('counts as a contact only above the enter threshold', async () => {
    const { ring, session } = await opened({ touch: { signal: 100 } });
    await session.enableNotifications('touch');
    ring.touchAt(0.6);
    expect((await frame(session)).active).toBe(false);
    await session.setTouchConfig({ enterThreshold: 70, holdThreshold: 55, noiseFloor: 20, releaseMs: 40, sensitivity: 3 });
    const touching = await frame(session);
    expect(touching.active).toBe(true);
    expect(touching.position).toBeCloseTo(0.6, 2);
  });

  it('takes a new baseline on request, with firmware that knows the command', async () => {
    const { ring, session } = await opened({ fwVersion: '2.2.8-sdk', touch: { drift: [9, 9, 9, 9, 9, 9] } });
    await session.enableNotifications('touch');
    expect((await frame(session)).sensors).toEqual([9, 9, 9, 9, 9, 9]);
    const config = await session.recalibrateTouch();
    expect(config).toEqual(ring.touchConfig);
    expect((await frame(session)).sensors).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('older firmware refuses to recalibrate', async () => {
    const { session } = await opened({ fwVersion: '2.2.7' });
    await expect(session.recalibrateTouch()).rejects.toMatchObject({ status: AckStatus.UNSUPPORTED });
  });

  it('a finger left on the strip during a baseline becomes the new zero', async () => {
    const { ring, session } = await opened({ fwVersion: '2.2.8', touch: { signal: 120 } });
    await session.enableNotifications('touch');
    ring.touchAt(0.2);
    await session.recalibrateTouch();
    expect((await frame(session)).sensors[1]).toBe(0);
  });

  describe('electrode by electrode, firmware 2.2.9', () => {
    const BASE = { enterThreshold: 180, holdThreshold: 140, noiseFloor: 50, releaseMs: 40, sensitivity: 3 };
    // The left end sits further from the shell and reads 45 % of the rest.
    const WEAK_END = { fwVersion: '2.2.9-sdk', touch: { signal: 200, shares: [0.45, 1, 1, 1, 1, 1] } };

    it('status carries both lists, and older firmware carries none', async () => {
      const { session } = await opened({ fwVersion: '2.2.9-sdk' });
      expect(session.status?.touchConfig).toMatchObject({ electrodeSensitivityOffset: [0, 0, 0, 0, 0, 0], electrodeGainPct: [100, 100, 100, 100, 100, 100] });
      const old = await opened({ fwVersion: '2.2.8' });
      expect(old.session.status?.touchConfig).toMatchObject({ electrodeSensitivityOffset: null, electrodeGainPct: null });
    });

    it('a gain lets a weak electrode start a touch while the frame keeps the raw counts', async () => {
      const { ring, session } = await opened(WEAK_END);
      await session.enableNotifications('touch');
      ring.touchAt(0);
      const faint = await frame(session);
      expect(faint.sensors[0]).toBe(90);
      expect(faint.active).toBe(false);
      await session.setTouchConfig({ ...BASE, electrodeGainPct: [222, 100, 100, 100, 100, 100] });
      const seen = await frame(session);
      expect(seen.sensors[0]).toBe(90);
      expect(seen.active).toBe(true);
    });

    it('an offset changes that electrode alone and takes a new baseline', async () => {
      const { ring, session } = await opened({ ...WEAK_END, touch: { ...WEAK_END.touch, drift: [5, 5, 5, 5, 5, 5] } });
      await session.enableNotifications('touch');
      await session.setTouchConfig({ ...BASE, electrodeSensitivityOffset: [-2, 0, 0, 0, 0, 0] });
      expect((await frame(session)).sensors).toEqual([0, 0, 0, 0, 0, 0]);
      ring.touchAt(0);
      // Chip setting 1 reads twice what setting 3 does: 90 becomes 180.
      expect((await frame(session)).sensors[0]).toBe(180);
      ring.touchAt(0.2);
      expect((await frame(session)).sensors[1]).toBe(200);
    });

    it('a list left out keeps what the ring has', async () => {
      const { ring, session } = await opened(WEAK_END);
      await session.setTouchConfig({ ...BASE, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 0], electrodeGainPct: [150, 100, 100, 100, 100, 100] });
      const applied = await session.setTouchConfig({ ...BASE, enterThreshold: 170 });
      expect(applied).toMatchObject({ enterThreshold: 170, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 0], electrodeGainPct: [150, 100, 100, 100, 100, 100] });
      expect(ring.touchConfig).toEqual(applied);
    });

    it('the ring refuses a move of the whole strip that pushes an electrode off the scale', async () => {
      const { ring, session } = await opened(WEAK_END);
      await session.setTouchConfig({ ...BASE, electrodeSensitivityOffset: [-1, 0, 0, 0, 0, 0] });
      // Offsets stay when only `sensitivity` is sent: 0 - 1 is below the scale.
      await expect(session.setTouchConfig({ ...BASE, sensitivity: 0 })).rejects.toMatchObject({ status: AckStatus.RANGE });
      expect(ring.touchConfig.sensitivity).toBe(3);
    });

    it('lists out of range never leave the app', async () => {
      const { ring, session } = await opened(WEAK_END);
      const sent = ring.received.length;
      await expect(session.setTouchConfig({ ...BASE, electrodeGainPct: [24, 100, 100, 100, 100, 100] })).rejects.toBeInstanceOf(RangeError);
      await expect(session.setTouchConfig({ ...BASE, electrodeGainPct: [100, 100, 100] })).rejects.toBeInstanceOf(RangeError);
      await expect(session.setTouchConfig({ ...BASE, electrodeSensitivityOffset: [1, 0, 0, 0, 0, 0] })).rejects.toBeInstanceOf(RangeError);
      expect(ring.received.length).toBe(sent);
    });

    it('older firmware is not sent lists it would silently drop', async () => {
      const { ring, session } = await opened({ fwVersion: '2.2.8' });
      const sent = ring.received.length;
      await expect(session.setTouchConfig({ ...BASE, electrodeGainPct: [200, 100, 100, 100, 100, 100] })).rejects.toMatchObject({ status: AckStatus.UNSUPPORTED });
      expect(ring.received.length).toBe(sent);
    });
  });
});

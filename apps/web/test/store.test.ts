import { SimulatedRing } from '@synolabs/ringsdk/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attach, DEFAULT_POLICY, disconnect, forget, rename, seek, setPolicy, setSensitivity, simulated, sleep, statusLine, useRing, waits } from '../src/store';

const SERIAL = 'SIM0000000007A90';

beforeEach(async () => {
  await disconnect();
  useRing.setState({ rings: [], selected: null, notice: null });
});

/** A ring the platform knows but that is not there: the connect never comes back, as Web Bluetooth's does not. */
class Absent extends SimulatedRing {
  hungUp = false;
  override connect(): Promise<void> {
    return new Promise(() => {});
  }
  override async disconnect(): Promise<void> {
    this.hungUp = true;
  }
}

describe('a ring that does not answer', () => {
  const saved = waits.openMs;
  afterEach(() => {
    waits.openMs = saved;
  });

  it('gives up the connection after a while instead of waiting for ever', async () => {
    waits.openMs = 150;
    const ring = new Absent();
    await expect(attach(ring)).rejects.toThrow('超时');
    expect(useRing.getState()).toMatchObject({ link: 'offline', active: null, opening: null });
    // The platform's pending connect is ended too.
    expect(ring.hungUp).toBe(true);
  });

  it('shows only the ring being connected as connecting', async () => {
    waits.openMs = 300;
    await attach(new SimulatedRing());
    await attach(new SimulatedRing({ serial: 'SIM0000000003C12', name: 'SynoRing_3C12' }));
    await disconnect();
    const [first, second] = useRing.getState().rings;
    const pending = attach(new Absent({ serial: second!.serial }));
    const failed = expect(pending).rejects.toThrow();
    await expect.poll(() => useRing.getState().link).toBe('connecting');
    const state = useRing.getState();
    expect(statusLine(second!, state).text).toBe('正在连接…');
    expect(statusLine(first!, state).text).toBe('未连接');
    await failed;
    expect(statusLine(second!, useRing.getState()).text).toBe('未连接');
  });
});

describe('connecting', () => {
  it('remembers a ring once the handshake is done', async () => {
    await attach(new SimulatedRing());
    const state = useRing.getState();
    expect(state.link).toBe('online');
    expect(state.active).toBe(SERIAL);
    expect(state.rings).toHaveLength(1);
    expect(state.rings[0]).toMatchObject({ serial: SERIAL, name: 'SynoRing_7A90', fwVersion: '0.0.0-sim', batteryPct: 78, policy: DEFAULT_POLICY, simulated: true });
    expect(statusLine(state.rings[0]!, state)).toEqual({ text: '已连接 · 电量 78%', on: true });
  });

  it('reports a charging ring as charging', async () => {
    await attach(new SimulatedRing({ charging: true }));
    const state = useRing.getState();
    expect(statusLine(state.rings[0]!, state).text).toBe('充电中 · 78%');
  });

  it('refuses a ring that speaks another protocol and stays offline', async () => {
    await expect(attach(new SimulatedRing({ protoVersion: 1 }))).rejects.toThrow(/Protocol mismatch/);
    expect(useRing.getState()).toMatchObject({ link: 'offline', active: null, rings: [] });
  });

  it('releases the first ring when a second one connects', async () => {
    await attach(new SimulatedRing());
    await attach(new SimulatedRing({ serial: 'SIM0000000003C12', name: 'SynoRing_3C12' }));
    const state = useRing.getState();
    expect(state.active).toBe('SIM0000000003C12');
    expect(state.rings.map((ring) => ring.serial)).toEqual([SERIAL, 'SIM0000000003C12']);
    expect(statusLine(state.rings[0]!, state).text).toBe('未连接');
  });
});

describe('settings', () => {
  it('renames the ring and keeps the new name for the next connection', async () => {
    await attach(new SimulatedRing());
    expect(await rename('左手')).toBe(true);
    expect(useRing.getState().rings[0]!.name).toBe('左手');
    await disconnect();
    await attach(simulated(SERIAL));
    expect(useRing.getState().info?.name).toBe('左手');
  });

  it('turns a name the ring cannot hold into a notice', async () => {
    await attach(new SimulatedRing());
    expect(await rename('一二三四五六七八九十')).toBe(false);
    expect(useRing.getState().notice).toMatchObject({ ok: false });
    expect(useRing.getState().rings[0]!.name).toBe('SynoRing_7A90');
  });

  it('writes the power policy to the ring and remembers it', async () => {
    const ring = new SimulatedRing();
    await attach(ring);
    expect(await setPolicy({ idleTimeoutS: 1800, wakeOnMotion: false })).toBe(true);
    expect(ring.powerPolicy).toMatchObject({ idleTimeoutS: 1800, wakeOnMotion: false, wakeOnTouch: true });
    expect(useRing.getState().rings[0]!.policy.idleTimeoutS).toBe(1800);
  });

  it('will not switch off the last way to wake the ring', async () => {
    const ring = new SimulatedRing();
    await attach(ring);
    expect(await setPolicy({ wakeOnTouch: false, wakeOnMotion: false })).toBe(false);
    expect(ring.powerPolicy.wakeOnTouch).toBe(true);
    expect(useRing.getState().rings[0]!.policy).toEqual(DEFAULT_POLICY);
  });

  it('changes the touch sensitivity', async () => {
    await attach(new SimulatedRing());
    expect(await setSensitivity(1)).toBe(true);
    expect(useRing.getState().status?.touchConfig?.sensitivity).toBe(1);
    expect(useRing.getState().rings[0]!.sensitivity).toBe(1);
  });
});

describe('power', () => {
  it('marks a ring it sent to sleep as asleep, not merely disconnected', async () => {
    await attach(new SimulatedRing());
    expect(await sleep()).toBe(true);
    await expect.poll(() => useRing.getState().link).toBe('offline');
    const state = useRing.getState();
    expect(state.rings[0]!.asleep).toBe('STANDBY');
    expect(statusLine(state.rings[0]!, state).text).toBe('已休眠 · 触摸戒指即可唤醒');
  });

  it('forgets a ring and drops its link', async () => {
    await attach(new SimulatedRing());
    await forget(SERIAL);
    expect(useRing.getState()).toMatchObject({ rings: [], selected: null, link: 'offline', wanted: null });
  });
});

describe('coming back to a ring', () => {
  // What a new launch starts from: the ring is remembered and wanted, and nothing is connected.
  async function relaunch(): Promise<void> {
    const { rings } = useRing.getState();
    await disconnect();
    useRing.setState({ rings, wanted: SERIAL });
  }

  it('makes the connected ring the one to come back to', async () => {
    await attach(new SimulatedRing());
    expect(useRing.getState().wanted).toBe(SERIAL);
  });

  it('reconnects the remembered ring by itself', async () => {
    await attach(new SimulatedRing());
    await relaunch();
    seek();
    expect(useRing.getState().seeking).toBe(true);
    await expect.poll(() => useRing.getState().link).toBe('online');
    expect(useRing.getState()).toMatchObject({ active: SERIAL, seeking: false });
  });

  it('keeps a sleeping ring as the one to come back to', async () => {
    await attach(new SimulatedRing());
    await sleep();
    await expect.poll(() => useRing.getState().link).toBe('offline');
    expect(useRing.getState().wanted).toBe(SERIAL);
    expect(useRing.getState().rings).toHaveLength(1);
  });

  it('does not wake a sleeping demo ring by itself', async () => {
    await attach(new SimulatedRing());
    await sleep();
    await expect.poll(() => useRing.getState().link).toBe('offline');
    seek();
    expect(useRing.getState().seeking).toBe(false);
    expect(useRing.getState().link).toBe('offline');
  });

  it('does nothing when no ring is remembered', () => {
    seek();
    expect(useRing.getState().seeking).toBe(false);
  });
});

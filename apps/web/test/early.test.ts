import { ProtocolMismatch, RingSession } from '@synolabs/ringsdk';
import { SimulatedRing } from '@synolabs/ringsdk/sim';
import { beforeEach, describe, expect, it } from 'vitest';
import { EarlyFirmwareLink, fromEarlyInfo } from '../src/ble/early';
import { hex, parseFirmwareManifest, readFirmwareImage, sha256 } from '@synolabs/ringsdk/firmware';
import { demoImage, offerFor, useFirmware } from '../src/firmware/catalogue';
import { installOffered, useInstall } from '../src/firmware/install';
import { attach, disconnect, useRing, type SavedRing } from '../src/store';

type FirmwareState = ReturnType<typeof useFirmware.getState>;

const SERIAL = 'A1B2C3D4E5F6EB4E';

// The pieces of a protobuf message, written out by hand so that the test does not lean on the code it checks.
const varint = (value: number): number[] => (value < 128 ? [value] : [(value % 128) | 0x80, ...varint(Math.floor(value / 128))]);
const number = (field: number, value: number): number[] => [...varint(field * 8), ...varint(value)];
const bytes = (field: number, body: number[]): number[] => [...varint(field * 8 + 2), ...varint(body.length), ...body];
const text = (field: number, value: string): number[] => bytes(field, [...new TextEncoder().encode(value)]);
const packed = (field: number, values: number[]): number[] => bytes(field, values.flatMap(varint));

/** What firmware 2.2.x sends as its description: the messages DeviceInfo and Capabilities as that firmware has them. */
function earlyInfo(change: { proto?: number; fwVersion?: string; qvar?: boolean; hwRevision?: string } = {}): Uint8Array {
  return new Uint8Array([
    ...number(1, change.proto ?? 2),
    ...text(2, SERIAL),
    ...text(3, 'RingV1'),
    ...text(4, change.hwRevision ?? 'v4'),
    ...text(5, change.fwVersion ?? '2.2.10-sdk'),
    ...bytes(6, [...text(1, 'LSM6DSV16BX'), ...number(2, 0x71), ...number(3, 1)]),
    ...bytes(7, [...text(1, 'CY8CMBR3108'), ...number(2, 1), ...number(3, 1), ...number(4, 6)]),
    ...bytes(8, [
      ...packed(1, [15, 30, 60, 120, 240]),
      ...packed(2, [2, 4, 8, 16]),
      ...packed(3, [250, 500, 1000, 2000]),
      ...number(4, 1),
      ...number(5, 12),
      ...packed(6, [0, 1, 2, 3, 4]),
      ...number(7, 1),
      ...number(8, 1),
      ...number(9, 1),
      // Field 10 is Qvar on this firmware; the public protocol reads field 10 as orientation.
      ...(change.qvar === false ? [] : number(10, 1)),
    ]),
    ...text(9, 'SynoRing_EB4E'),
    ...number(10, 987_654_321),
  ]);
}

/** A ring that describes itself as early firmware does, and otherwise behaves as the simulated ring. */
class EarlyRing extends SimulatedRing {
  constructor(private readonly described: Uint8Array) {
    super({ serial: SERIAL });
  }
  override async read(channel: 'info' | 'status'): Promise<Uint8Array> {
    const answer = await super.read(channel);
    return channel === 'info' ? this.described : answer;
  }
}

async function opened(described: Uint8Array): Promise<{ session: RingSession; link: EarlyFirmwareLink }> {
  const link = new EarlyFirmwareLink(new EarlyRing(described));
  const session = new RingSession(link, { reconnect: null });
  await session.open();
  return { session, link };
}

beforeEach(async () => {
  await disconnect();
  useRing.setState({ rings: [], selected: null, notice: null });
});

describe('a ring on firmware from before the public protocol', () => {
  it('is refused by the SDK as it stands', async () => {
    const session = new RingSession(new EarlyRing(earlyInfo()), { reconnect: null });
    await expect(session.open()).rejects.toBeInstanceOf(ProtocolMismatch);
  });

  it('connects through the early-firmware link, with its Qvar electrode read as Qvar and not as orientation', async () => {
    const { session, link } = await opened(earlyInfo());
    expect(session.info).toMatchObject({ serial: SERIAL, model: 'RingV1', hwRevision: 'v4', fwVersion: '2.2.10-sdk', name: 'SynoRing_EB4E', protoVersion: 101 });
    expect(session.info?.capabilities).toMatchObject({ qvar: true, orientation: false, odrHz: [15, 30, 60, 120, 240], batchSize: [1, 12], ota: true, power: { hardResetOnBattery: true, shipOnBattery: true } });
    expect(session.info?.touch).toMatchObject({ model: 'CY8CMBR3108', electrodes: 6 });
    expect(link.reported).toBe(2);
    // The ring answers commands as before.
    await session.setName('SynoRing_TEST');
    await session.close();
  });

  it('is taken for protocol 0.1.1 only from 2.2.10 on, the first with its idle link and per-electrode settings together', async () => {
    for (const [fwVersion, protoVersion] of [['2.2.7-sdk', 100], ['2.2.9-sdk', 100], ['2.2.10-sdk', 101], ['2.3.0', 101], ['odd', 100]] as const) {
      const { session } = await opened(earlyInfo({ fwVersion }));
      expect([fwVersion, session.info?.protoVersion]).toEqual([fwVersion, protoVersion]);
      await session.close();
    }
  });

  it('has no Qvar when its firmware reports none', async () => {
    const { session } = await opened(earlyInfo({ qvar: false }));
    expect(session.info?.capabilities).toMatchObject({ qvar: false, orientation: false });
    await session.close();
  });

  it('shows the protocol it reported itself', async () => {
    await attach(new EarlyRing(earlyInfo()));
    const state = useRing.getState();
    expect(state).toMatchObject({ link: 'online', active: SERIAL });
    expect(state.info).toMatchObject({ protocol: '0.0.2', fwVersion: '2.2.10-sdk' });
    expect(state.rings[0]).toMatchObject({ serial: SERIAL, model: 'RingV1', fwVersion: '2.2.10-sdk' });
  });
});

describe('every other ring', () => {
  it('is left as it is when it speaks the public protocol', async () => {
    const ring = new SimulatedRing({ qvar: true });
    await ring.connect();
    expect(fromEarlyInfo(await ring.read('info'))).toBeNull();

    const link = new EarlyFirmwareLink(new SimulatedRing({ qvar: true }));
    const session = new RingSession(link, { reconnect: null });
    await session.open();
    expect(session.info?.capabilities).toMatchObject({ qvar: true, orientation: true });
    expect(link.reported).toBeNull();
    await session.close();

    await attach(new SimulatedRing());
    expect(useRing.getState().info?.protocol).toBe('0.1.1');
  });

  it('is still refused when its protocol is older than the early one', async () => {
    expect(fromEarlyInfo(earlyInfo({ proto: 1 }))).toBeNull();
    const session = new RingSession(new EarlyFirmwareLink(new EarlyRing(earlyInfo({ proto: 1 }))), { reconnect: null });
    await expect(session.open()).rejects.toBeInstanceOf(ProtocolMismatch);
  });

  it('keeps the firmware update service where the link has one, and gains none where it has not', () => {
    const ring = new SimulatedRing();
    expect(typeof new EarlyFirmwareLink(ring).smp).toBe('function');
    const without = Object.assign(Object.create(null) as object, { address: 'x', onPacket: null, onDisconnect: null }) as unknown as SimulatedRing;
    expect(new EarlyFirmwareLink(without).smp).toBeUndefined();
  });
});

describe('released firmware for a ring on early firmware', () => {
  const policy = { idleTimeoutS: 600, wakeOnTouch: true, wakeOnMotion: true, lowBatteryStandby: true };
  const saved = (change: Partial<SavedRing>): SavedRing => ({
    serial: SERIAL, name: 'SynoRing_EB4E', model: 'RingV1', hwRevision: 'v4', fwVersion: '2.2.10-sdk', deviceId: 'dev-1', batteryPct: 80,
    policy, sensitivity: 2, asleep: null, simulated: false, early: true, ...change,
  });
  /** The release list as the app keeps it, with one image for the v4 board. */
  function released(version: string): FirmwareState {
    const image = demoImage(version, 2000);
    const ota = { file: `synoring-ringv4-${version}.bin`, url: `https://github.com/SynoRing/ring-firmware/releases/download/v${version}/synoring-ringv4-${version}.bin`, size: image.length, sha256: hex(sha256(image)), image_hash: readFirmwareImage(image).hash };
    const manifest = parseFirmwareManifest({
      schema: 1, version, tag: `v${version}`, prerelease: false, date: '2026-12-30T09:03:43Z', commit: 'abc', protocol: { version: '0.1.1', wire: 101 },
      notes: `https://github.com/SynoRing/ring-firmware/releases/tag/v${version}`, images: [{ board: 'ringv4', model: 'SynoRing', hw_revisions: ['v4'], ota, full: {}, dfu_zip: {} }],
    });
    return { ...useFirmware.getState(), release: { manifest, notes: [] }, files: { [ota.file]: { phase: 'ready', percent: 100, detail: null } } };
  }

  it('is offered although the early version number is the higher one and the model name another', () => {
    expect(offerFor(saved({}), released('0.2.0'))).toMatchObject({ version: '0.2.0', from: '2.2.10-sdk', state: 'ready', early: true, needsApp: false });
  });

  it('is not offered to the boards the release does not list', () => {
    expect(offerFor(saved({ hwRevision: 'v3-bga' }), released('0.2.0'))).toBeNull();
    expect(offerFor(saved({ hwRevision: 'v2' }), released('0.2.0'))).toBeNull();
  });

  it('is not offered on the strength of the model name alone', () => {
    expect(offerFor(saved({ early: false }), released('0.2.0'))).toBeNull();
  });

  it('moves the ring to the public firmware, after which it is a ring like any other', async () => {
    /** Early firmware until the update; then the ring describes itself as the firmware it was given does. */
    class Updatable extends SimulatedRing {
      private readonly before = earlyInfo({ hwRevision: 'sim' });
      constructor() {
        super({ serial: SERIAL, fwVersion: '2.2.10-sdk', rebootMs: 200 });
      }
      override async read(channel: 'info' | 'status'): Promise<Uint8Array> {
        const answer = await super.read(channel);
        return channel === 'info' && this.fwVersion === '2.2.10-sdk' ? this.before : answer;
      }
    }
    const ring = new Updatable();
    await attach(ring);
    const mine = (): SavedRing => useRing.getState().rings.find((one) => one.serial === SERIAL)!;
    expect(mine()).toMatchObject({ early: true, model: 'RingV1', fwVersion: '2.2.10-sdk' });
    expect(offerFor(mine())).toMatchObject({ version: '0.2.0', early: true, state: 'ready' });

    expect(await installOffered(SERIAL)).toBe(true);
    expect(useInstall.getState()).toMatchObject({ phase: 'done', from: '2.2.10-sdk', to: '0.2.0' });
    expect(mine()).toMatchObject({ early: false, model: 'SynoRing', fwVersion: '0.2.0' });
    expect(useRing.getState().info?.protocol).toBe('0.1.1');
    expect(offerFor(mine())).toBeNull();
    useInstall.setState({ serial: null, phase: 'idle', failure: null });
  });
});

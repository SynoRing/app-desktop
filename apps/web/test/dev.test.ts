import { SimulatedRing } from '@synoring/core/sim';
import { beforeEach, describe, expect, it } from 'vitest';
import { packetsMissing, recentMotion, startRecording, startStream, stopRecording, stopStream, useDev, watchTouch } from '../src/dev';
import { csvName, listRecordings, loadRecording, removeRecording, toCsv, type RecordingMeta } from '../src/recordings';
import { attach, disconnect, useRing } from '../src/store';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  await disconnect();
  useRing.setState({ rings: [], selected: null, notice: null });
});

describe('packetsMissing', () => {
  it('counts the packets between two sequence numbers', () => {
    expect(packetsMissing(7, 8)).toBe(0);
    expect(packetsMissing(7, 11)).toBe(3);
  });
  it('follows the counter across its wrap', () => {
    expect(packetsMissing(0xffff_ffff, 1)).toBe(1);
  });
  it('does not read a restarted counter as lost packets', () => {
    expect(packetsMissing(500, 1)).toBe(0);
  });
});

describe('the motion stream', () => {
  it('collects samples while it runs and stops on request', async () => {
    await attach(new SimulatedRing());
    expect(await startStream('live', 'realtime', 240)).toBe(true);
    expect(useDev.getState().stream).toBe('live');
    await expect.poll(() => useDev.getState().samples).toBeGreaterThan(20);
    expect(useRing.getState().status?.imuConfig).toMatchObject({ odrHz: 240, batchSize: 2 });
    // The simulated ring rests flat: about 1 g on the third axis.
    const motion = recentMotion(4);
    expect(motion).toHaveLength(24);
    expect(motion[2]).toBeCloseTo(1, 1);
    expect(useDev.getState().lostPackets).toBe(0);
    await stopStream();
    expect(useDev.getState().stream).toBeNull();
    expect(useRing.getState().status?.streaming).toBe(false);
  });

  it('refuses to start without a ring', async () => {
    expect(await startStream('live', 'realtime', 240)).toBe(false);
    expect(useRing.getState().notice).toMatchObject({ ok: false });
  });

  it('ends with the link', async () => {
    await attach(new SimulatedRing());
    await startStream('live', 'realtime', 240);
    await disconnect();
    expect(useDev.getState().stream).toBeNull();
  });
});

describe('touch', () => {
  it('shows what the strip reports', async () => {
    const ring = new SimulatedRing();
    await attach(ring);
    await watchTouch(true);
    ring.emitTouch(0.4);
    expect(useDev.getState().touch).toMatchObject({ active: true, position: 0.4 });
    expect(useDev.getState().touch!.sensors[2]).toBe(220);
    ring.emitTouch(null);
    expect(useDev.getState().touch).toMatchObject({ active: false, position: null });
  });
});

describe('recordings', () => {
  it('keeps what a recording captured and exports it', async () => {
    await attach(new SimulatedRing());
    expect(await startRecording('  画圈  ', 480)).toBe(true);
    expect(useDev.getState().recordingSince).not.toBeNull();
    await wait(300);
    const meta = await stopRecording();
    expect(meta).toMatchObject({ label: '画圈', odrHz: 480, lostPackets: 0, ringName: 'RingV1-7A90' });
    expect(meta!.samples).toBeGreaterThan(24);
    // Twelve samples to a packet in the record profile.
    expect(meta!.samples % 12).toBe(0);
    expect(useDev.getState()).toMatchObject({ stream: null, recordingSince: null });

    expect((await listRecordings()).map((row) => row.id)).toContain(meta!.id);
    const data = await loadRecording(meta!.id);
    expect(data!.tDevUs).toHaveLength(meta!.samples);
    expect(data!.values).toHaveLength(meta!.samples * 6);

    const lines = toCsv(meta!, data!).trimEnd().split('\n');
    const header = lines.findIndex((line) => line.startsWith('t_dev_us,'));
    expect(lines[header]).toBe('t_dev_us,accel_x_g,accel_y_g,accel_z_g,gyro_x_dps,gyro_y_dps,gyro_z_dps');
    expect(lines.slice(0, header).every((line) => line.startsWith('#'))).toBe(true);
    expect(lines.length - header - 1).toBe(meta!.samples);
    expect(lines[header + 1]!.split(',')).toHaveLength(7);

    await removeRecording(meta!.id);
    expect((await listRecordings()).map((row) => row.id)).not.toContain(meta!.id);
  });

  it('saves what it has when the ring goes away mid-recording', async () => {
    await attach(new SimulatedRing());
    await startRecording('断开', 240);
    await wait(250);
    await disconnect();
    await expect.poll(async () => (await listRecordings()).some((row) => row.label === '断开')).toBe(true);
    expect(useDev.getState().recordingSince).toBeNull();
  });

  it('names the export after the label and the start time', () => {
    const meta = { label: '敲击 桌面/1', startedAt: new Date(2026, 11, 29, 9, 5, 7).getTime() } as RecordingMeta;
    expect(csvName(meta)).toBe('敲击_桌面_1-20261229-090507.csv');
  });
});

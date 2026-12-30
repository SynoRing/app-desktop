import { SimulatedRing } from '@synolabs/ringsdk/sim';
import { beforeEach, describe, expect, it } from 'vitest';
import { packetsMissing, recentMarks, recentMotion, recentQvar, startRecording, startStream, stopRecording, stopStream, toggleMark, useDev, watchTouch } from '../src/dev';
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

describe('Qvar', () => {
  it('is charted and recorded from a ring that has the electrode', async () => {
    await attach(new SimulatedRing({ qvar: true }));
    expect(recentQvar(100)).toHaveLength(0);
    await startRecording('捏合', 240);
    toggleMark();
    await wait(300);
    const recent = recentQvar(24);
    expect(recent).toHaveLength(24);
    // The simulated electrode rests near -38 mV.
    expect(recent.reduce((sum, v) => sum + v, 0) / 24).toBeLessThan(-10);
    const meta = await stopRecording();
    expect(meta!.qvar).toBe(true);
    const data = await loadRecording(meta!.id);
    expect(data!.qvarMv).toHaveLength(meta!.samples);

    const lines = toCsv(meta!, data!).trimEnd().split('\n');
    const header = lines.findIndex((line) => line.startsWith('t_dev_us,'));
    expect(lines[header]).toBe('t_dev_us,accel_x_g,accel_y_g,accel_z_g,gyro_x_dps,gyro_y_dps,gyro_z_dps,qvar_mv,mark_id');
    expect(lines.slice(0, header).some((line) => line.startsWith('# qvar_mv:'))).toBe(true);
    const row = lines[header + 1]!.split(',');
    expect(row).toHaveLength(9);
    expect(Number(row[7])).toBeCloseTo(data!.qvarMv![0]!, 3);
    // The mark stays the last column.
    expect(row[8]).toBe('1');
  });

  it('is left out for a ring without it', async () => {
    await attach(new SimulatedRing());
    await startRecording('无', 240);
    await wait(150);
    expect(recentQvar(24)).toHaveLength(0);
    const meta = await stopRecording();
    expect(meta!.qvar).toBe(false);
    expect((await loadRecording(meta!.id))!.qvarMv).toBeUndefined();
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
    await watchTouch(false);
  });

  it('takes the link off idle before the frames start, and back after the last page closes, on firmware 0.1.0', async () => {
    const ring = new SimulatedRing({ protoVersion: 100 });
    await attach(ring);
    const profiles = (): unknown[] =>
      ring.received.filter((c) => c.cmd.case === 'setStreamProfile').map((c) => (c.cmd.value as { profile: number }).profile);
    const before = profiles().length;
    // Two pages at once, as when one opens while the other closes.
    await Promise.all([watchTouch(true), watchTouch(true)]);
    expect(profiles().slice(before)).toEqual([1]);
    expect(useRing.getState().status?.link.connIntervalMs).toBeLessThan(50);
    await watchTouch(false);
    expect(profiles().slice(before)).toEqual([1]);
    await watchTouch(false);
    expect(profiles().slice(before)).toEqual([1, 0]);
    ring.emitTouch(0.4);
    expect(useDev.getState().touch).toBeNull();
  });

  it('leaves the link alone on firmware with protocol 0.1.1, whose idle link carries the frames', async () => {
    const ring = new SimulatedRing();
    await attach(ring);
    const sent = ring.received.length;
    await watchTouch(true);
    ring.emitTouch(0.4);
    expect(useDev.getState().touch).toMatchObject({ active: true, position: 0.4 });
    expect(useRing.getState().status?.link).toMatchObject({ connIntervalMs: 45, latency: 30 });
    await watchTouch(false);
    expect(ring.received.slice(sent).map((c) => c.cmd.case)).toEqual([]);
  });

  it('leaves the link to a running stream', async () => {
    const ring = new SimulatedRing();
    await attach(ring);
    await startStream('live', 'record', 240);
    const sent = ring.received.length;
    await watchTouch(true);
    await watchTouch(false);
    expect(ring.received.slice(sent).map((c) => c.cmd.case)).toEqual([]);
    await stopStream();
  });
});

describe('recordings', () => {
  it('keeps what a recording captured and exports it', async () => {
    await attach(new SimulatedRing());
    expect(await startRecording('  画圈  ', 480)).toBe(true);
    expect(useDev.getState().recordingSince).not.toBeNull();
    await wait(300);
    const meta = await stopRecording();
    expect(meta).toMatchObject({ label: '画圈', odrHz: 480, lostPackets: 0, ringName: 'SynoRing_7A90' });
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
    expect(lines[header]).toBe('t_dev_us,accel_x_g,accel_y_g,accel_z_g,gyro_x_dps,gyro_y_dps,gyro_z_dps,mark_id');
    expect(lines.slice(0, header).every((line) => line.startsWith('#'))).toBe(true);
    expect(lines.length - header - 1).toBe(meta!.samples);
    expect(lines[header + 1]!.split(',')).toHaveLength(8);
    // Nothing was marked.
    expect(meta!.marks).toEqual([]);
    expect(lines.slice(header + 1).every((line) => line.endsWith(',0'))).toBe(true);

    await removeRecording(meta!.id);
    expect((await listRecordings()).map((row) => row.id)).not.toContain(meta!.id);
  });

  it('marks stretches of a recording, start and end in turn, and exports them', async () => {
    await attach(new SimulatedRing());
    // Nothing to mark while nothing is recorded.
    expect(toggleMark()).toBeNull();
    await startRecording('标记', 240);
    await wait(250);
    expect(toggleMark()).toBe(true);
    expect(useDev.getState()).toMatchObject({ marks: 1, markOpen: true });
    // For the chart: an open stretch reaches to the newest sample.
    expect(recentMarks()).toEqual([{ from: 0, to: 0 }]);
    await wait(250);
    expect(toggleMark()).toBe(false);
    expect(useDev.getState()).toMatchObject({ marks: 1, markOpen: false });
    expect(recentMarks()[0]!.from).toBeGreaterThan(30);
    await wait(150);
    // The second stretch is still open when the recording stops, and ends with it.
    expect(toggleMark()).toBe(true);
    await wait(150);
    const meta = await stopRecording();
    expect(useDev.getState()).toMatchObject({ marks: 0, markOpen: false });
    const marks = meta!.marks!;
    expect(marks.map((mark) => mark.id)).toEqual([1, 2]);
    // A quarter of a second on the ring's clock, give or take the timers.
    expect((marks[0]!.endUs - marks[0]!.startUs) / 1000).toBeGreaterThan(200);
    expect((marks[0]!.endUs - marks[0]!.startUs) / 1000).toBeLessThan(400);
    expect(marks[1]!.startUs).toBeGreaterThan(marks[0]!.endUs);

    const data = await loadRecording(meta!.id);
    expect(marks[0]!.startUs).toBeGreaterThan(data!.tDevUs[0]!);
    expect(marks[1]!.endUs).toBeGreaterThan(data!.tDevUs[data!.tDevUs.length - 1]!);
    const lines = toCsv(meta!, data!).trimEnd().split('\n');
    expect(lines.filter((line) => line.startsWith('# mark '))).toEqual([
      `# mark 1: mark_start_us=${marks[0]!.startUs}, mark_end_us=${marks[0]!.endUs}`,
      `# mark 2: mark_start_us=${marks[1]!.startUs}, mark_end_us=${marks[1]!.endUs}`,
    ]);
    const ids = lines.slice(lines.findIndex((line) => line.startsWith('t_dev_us,')) + 1).map((line) => Number(line.split(',')[7]));
    // Unmarked, the first stretch, unmarked, then the second one to the end.
    expect(ids.filter((id, i) => i === 0 || id !== ids[i - 1])).toEqual([0, 1, 0, 2]);
    // 240 samples a second for a quarter of a second.
    expect(ids.filter((id) => id === 1).length).toBeGreaterThan(48);
    expect(ids.filter((id) => id === 1).length).toBeLessThan(96);
    await removeRecording(meta!.id);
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

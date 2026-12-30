import { SimulatedRing } from '@synolabs/ringsdk/sim';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FirmwareBridge, FirmwareFileRef } from '../src/ble/desktop';
import { checkFirmware, demoImage, noteLines, offerFor, outside, setAutoDownload, skipVersion, useFirmware } from '../src/firmware/catalogue';
import { batteryFor, cancelInstall, checksFor, install, installOffered, installWaits, useInstall } from '../src/firmware/install';
import { answerLater, answerSkip, consider, resetPrompts, usePrompt } from '../src/firmware/prompt';
import { RingBusy } from '@synolabs/ringsdk';
import { hex, readFirmwareImage, readImageSlots, sha256 } from '@synolabs/ringsdk/firmware';
import { attach, currentSession, disconnect, useRing, type SavedRing } from '../src/store';

const REAL: SavedRing = {
  serial: 'A1B2C3D4E5F60001', name: 'SynoRing_0001', model: 'SynoRing', hwRevision: 'ringv4-b', fwVersion: '0.2.0-dev', deviceId: 'dev-1',
  batteryPct: 80, policy: { idleTimeoutS: 600, wakeOnTouch: true, wakeOnMotion: true, lowBatteryStandby: true }, sensitivity: 2, asleep: null, simulated: false,
};
const SIM = 'SIM0000000003C12';

/** A release with one image for ringv4-b, and a shell that serves it. */
function shell(image: Uint8Array, change: { wire?: number; version?: string; served?: Uint8Array | null } = {}) {
  const version = change.version ?? '0.2.0';
  const ota = { file: `synoring-ringv4-${version}.bin`, url: `https://github.com/SynoRing/ring-firmware/releases/download/v${version}/synoring-ringv4-${version}.bin`, size: image.length, sha256: hex(sha256(image)), image_hash: readFirmwareImage(image).hash };
  const manifest = {
    schema: 1, version, tag: `v${version}`, prerelease: false, date: '2027-01-05T10:00:00Z', commit: 'abc', protocol: { version: '0.1.1', wire: change.wire ?? 101 },
    notes: `https://github.com/SynoRing/ring-firmware/releases/tag/v${version}`,
    images: [{ board: 'ringv4', model: 'SynoRing', hw_revisions: ['ringv4-b'], ota, full: {}, dfu_zip: {} }],
  };
  const kept = new Map<string, Uint8Array>();
  const calls = { check: 0, download: 0 };
  let answer: 'ok' | 'offline' | 'none' = 'ok';
  let bad = false;
  const bridge: FirmwareBridge = {
    async check() {
      calls.check += 1;
      if (answer === 'offline') return { ok: false, detail: 'getaddrinfo ENOTFOUND github.com' };
      return { ok: true, manifest: answer === 'none' ? null : manifest, notes: answer === 'none' ? null : "## What's Changed\n* Per-electrode touch tuning by @someone in https://example.org/1\n* **Faster** idle link\n\n**Full Changelog**: https://example.org" };
    },
    has: async (file: FirmwareFileRef) => kept.has(file.file),
    async download(file: FirmwareFileRef) {
      calls.download += 1;
      if (bad) return { ok: false, bad: true, detail: 'The file is not the one the release describes.' };
      kept.set(file.file, change.served === undefined ? image : (change.served ?? image));
      return { ok: true };
    },
    onProgress: () => () => undefined,
    read: async (file: FirmwareFileRef) => kept.get(file.file) ?? null,
  };
  return { bridge, kept, calls, answers: (next: typeof answer) => (answer = next), spoils: (next: boolean) => (bad = next) };
}

const until = async (done: () => boolean, ms = 8000): Promise<void> => {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const fresh = { canCheck: true, checking: false, checkedAt: null, failed: null, release: null, files: {}, autoDownload: true, promptOnConnect: true, skipped: {}, failures: {}, updated: {} };
const savedWaits = { ...installWaits };

beforeEach(async () => {
  await disconnect();
  useRing.setState({ rings: [], selected: null, notice: null });
  useFirmware.setState(fresh);
  useInstall.setState({ serial: null, phase: 'idle', failure: null });
  resetPrompts();
  outside.bridge = null;
});
afterEach(() => {
  Object.assign(installWaits, savedWaits);
});

describe('release notes', () => {
  it('keeps the list items and drops what GitHub adds around them', () => {
    expect(noteLines("## What's Changed\n* Per-electrode touch tuning by @someone in https://example.org/1\n- **Faster** [idle link](https://example.org)\n\n**Full Changelog**: x")).toEqual(['Per-electrode touch tuning', 'Faster idle link']);
    expect(noteLines(null)).toEqual([]);
  });
});

describe('what is offered to a ring', () => {
  const image = demoImage('0.2.0', 4000);

  it('finds the release, fetches the file for a known ring and offers it', async () => {
    const out = shell(image);
    outside.bridge = out.bridge;
    useRing.setState({ rings: [REAL] });
    expect(offerFor(REAL)).toBeNull();
    await checkFirmware();
    expect(out.calls).toEqual({ check: 1, download: 1 });
    expect(offerFor(REAL)).toMatchObject({ version: '0.2.0', from: '0.2.0-dev', state: 'ready', needsApp: false, quiet: false, notes: ['Per-electrode touch tuning', 'Faster idle link'] });
    expect(useFirmware.getState().checkedAt).not.toBeNull();
    // Known already: the next look does not fetch it again.
    await checkFirmware();
    expect(out.calls.download).toBe(1);
  });

  it('offers nothing to a ring that runs the release, a newer build, or other hardware', async () => {
    outside.bridge = shell(image).bridge;
    await checkFirmware();
    expect(offerFor({ ...REAL, fwVersion: '0.2.0' })).toBeNull();
    expect(offerFor({ ...REAL, fwVersion: '0.3.0-dev' })).toBeNull();
    expect(offerFor({ ...REAL, hwRevision: 'ringv5' })).toBeNull();
  });

  it('waits for the person when it is not to download by itself', async () => {
    const out = shell(image);
    outside.bridge = out.bridge;
    useRing.setState({ rings: [REAL] });
    setAutoDownload(false);
    await checkFirmware();
    expect(offerFor(REAL)?.state).toBe('waiting');
    await checkFirmware(true);
    expect(offerFor(REAL)?.state).toBe('ready');
  });

  it('says so when the file is not what the release describes, and when the list cannot be read', async () => {
    const out = shell(image);
    outside.bridge = out.bridge;
    useRing.setState({ rings: [REAL] });
    out.spoils(true);
    await checkFirmware();
    expect(offerFor(REAL)?.state).toBe('bad');
    out.answers('offline');
    await checkFirmware();
    expect(useFirmware.getState().failed).toContain('ENOTFOUND');
    // What was known stays known.
    expect(offerFor(REAL)?.version).toBe('0.2.0');
  });

  it('asks for the app to be updated first when the firmware speaks a protocol it does not', async () => {
    const out = shell(image, { wire: 200, version: '0.3.0' });
    outside.bridge = out.bridge;
    useRing.setState({ rings: [REAL] });
    await checkFirmware();
    expect(offerFor(REAL)).toMatchObject({ version: '0.3.0', needsApp: true, file: null });
    expect(out.calls.download).toBe(0);
  });

  it('knows of no release when none was published', async () => {
    const out = shell(image);
    out.answers('none');
    outside.bridge = out.bridge;
    useRing.setState({ rings: [REAL] });
    await checkFirmware();
    expect(useFirmware.getState()).toMatchObject({ release: null, failed: null });
    expect(offerFor(REAL)).toBeNull();
  });

  it('offers the demo firmware to a simulated ring on older firmware', () => {
    expect(offerFor({ ...REAL, simulated: true, hwRevision: 'sim', fwVersion: '0.1.0' })).toMatchObject({ version: '0.2.0', state: 'ready' });
    expect(offerFor({ ...REAL, simulated: true, hwRevision: 'sim', fwVersion: '0.2.0' })).toBeNull();
  });
});

describe('updating a ring', () => {
  const ring = (options: ConstructorParameters<typeof SimulatedRing>[0] = {}) => new SimulatedRing({ serial: SIM, fwVersion: '0.1.0', protoVersion: 100, batteryPct: 80, responseDelayMs: 0, ...options });
  const saved = (): SavedRing => useRing.getState().rings.find((one) => one.serial === SIM)!;

  it('installs the offered firmware and ends on the new version', async () => {
    const sim = ring({ rebootMs: 60 });
    await attach(sim);
    const phases: string[] = [];
    const stop = useInstall.subscribe((state) => phases.at(-1) !== state.phase && phases.push(state.phase));
    expect(await installOffered(SIM)).toBe(true);
    stop();
    expect(phases).toEqual(['upload', 'reboot', 'verify', 'done']);
    expect(useInstall.getState()).toMatchObject({ phase: 'done', from: '0.1.0', to: '0.2.0', percent: 100 });
    expect(saved().fwVersion).toBe('0.2.0');
    expect(useFirmware.getState().updated[SIM]).toBe('0.2.0');
    expect(offerFor(saved())).toBeNull();
    expect(sim.firmware.slots.map((slot) => slot.version)).toEqual(['0.2.0', '0.1.0']);
  });

  it('is not disturbed by the update page reading the slots when the update is started', async () => {
    // The page reads the slots as it opens (src/pages/Update.tsx, useSlots). With SDK 0.2.0, that read ended the
    // notifications of the update that had started meanwhile, which then failed with "requests of 20 bytes".
    const sim = ring({ rebootMs: 60, responseDelayMs: 15 });
    await attach(sim);
    const session = currentSession()!;
    const page = readImageSlots(session);
    const done = installOffered(SIM);
    expect((await page).map((slot) => slot.version)).toEqual(['0.1.0']);
    // While it runs, the slots are not to be had, which the page takes as "not known".
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(readImageSlots(session)).rejects.toBeInstanceOf(RingBusy);
    expect(await done).toBe(true);
    expect(useInstall.getState()).toMatchObject({ phase: 'done', to: '0.2.0', failure: null });
    expect(saved().fwVersion).toBe('0.2.0');
  });

  it('goes on with the upload after the link dropped in the middle', async () => {
    installWaits.requestMs = 300;
    const sim = ring();
    await attach(sim);
    const image = demoImage('0.2.0', 60_000);
    const dropped = useInstall.subscribe((state) => {
      if (state.phase === 'upload' && state.percent >= 40 && state.percent < 90 && !state.waiting) {
        dropped();
        sim.dropLink();
      }
    });
    let waited = false;
    const watching = useInstall.subscribe((state) => (waited ||= state.waiting));
    expect(await install(SIM, image, '0.2.0', 'file')).toBe(true);
    watching();
    // The page showed that it was waiting for the ring, and the update still went through.
    expect(waited).toBe(true);
    expect(saved().fwVersion).toBe('0.2.0');
    // The part the ring already held was not sent again.
    expect(sim.firmware.writes.reduce((sum, length) => sum + length, 0)).toBeLessThan(image.length * 1.5);
  });

  it('reports a new firmware that did not start, and stops bringing it up after the second time', async () => {
    const sim = ring();
    await attach(sim);
    sim.firmware.newImageFails = true;
    expect(await installOffered(SIM)).toBe(false);
    expect(useInstall.getState()).toMatchObject({ phase: 'failed', failure: { stage: 'verify', kind: 'rolled-back', gaveUp: false } });
    expect(saved().fwVersion).toBe('0.1.0');
    expect(offerFor(saved())).toMatchObject({ failures: 1, quiet: false });
    sim.firmware.newImageFails = true;
    expect(await installOffered(SIM)).toBe(false);
    expect(useInstall.getState().failure).toMatchObject({ kind: 'rolled-back', gaveUp: true });
    expect(offerFor(saved())).toMatchObject({ failures: 2, quiet: true });
  });

  it('reports a new firmware that runs but never confirms itself', async () => {
    installWaits.confirmMs = 700;
    const sim = ring();
    await attach(sim);
    sim.firmware.newImageStaysUnconfirmed = true;
    expect(await installOffered(SIM)).toBe(false);
    expect(useInstall.getState().failure).toMatchObject({ stage: 'verify', kind: 'unconfirmed' });
  });

  it('says that the ring is late when it stays away after its restart', async () => {
    installWaits.lateMs = 80;
    await attach(ring({ rebootMs: 500 }));
    const done = installOffered(SIM);
    await until(() => useInstall.getState().late);
    expect(useInstall.getState().phase).toBe('reboot');
    expect(await done).toBe(true);
    expect(useInstall.getState()).toMatchObject({ phase: 'done', late: false });
  });

  it('can be called off while the image is on its way, and leaves the ring as it was', async () => {
    installWaits.requestMs = 300;
    const sim = ring({ responseDelayMs: 5 });
    await attach(sim);
    useRing.setState({ rings: useRing.getState().rings.map((one) => ({ ...one, simulated: false })) });
    const run = install(SIM, demoImage('0.2.0', 200_000), '0.2.0', 'file');
    await until(() => useInstall.getState().percent >= 10);
    cancelInstall();
    expect(useInstall.getState().phase).toBe('idle');
    expect(await run).toBe(false);
    expect(sim.fwVersion).toBe('0.1.0');
    expect(sim.firmware.slots[0]).toMatchObject({ version: '0.1.0', confirmed: true });
    await disconnect();
  });

  it('does not start on a low battery, without a connection, or with a file that is not an image', async () => {
    await attach(ring({ batteryPct: 12 }));
    expect(batteryFor(saved())).toMatchObject({ ok: false, percent: 12 });
    expect(checksFor(saved()).map((check) => check.ok)).toEqual([true, false, true]);
    expect(await installOffered(SIM)).toBe(false);
    expect(useInstall.getState().phase).toBe('idle');
    await disconnect();
    await attach(ring({ batteryPct: 12, charging: true }));
    expect(batteryFor(saved()).ok).toBe(true);
    expect(await install(SIM, new Uint8Array(500), '9.9.9', 'file')).toBe(false);
    await disconnect();
    expect(checksFor(saved())[0]!.ok).toBe(false);
  });
});

describe('asking when a ring connects', () => {
  const ring = () => new SimulatedRing({ serial: SIM, fwVersion: '0.1.0', protoVersion: 100, batteryPct: 80, responseDelayMs: 0 });

  it('asks once for a ring and a version, and not again after "later"', async () => {
    await attach(ring());
    consider();
    expect(usePrompt.getState().serial).toBe(SIM);
    answerLater();
    consider();
    expect(usePrompt.getState().serial).toBeNull();
  });

  it('does not ask about a version the person skipped, or when asked not to', async () => {
    await attach(ring());
    consider();
    answerSkip();
    expect(useFirmware.getState().skipped[SIM]).toBe('0.2.0');
    resetPrompts();
    consider();
    expect(usePrompt.getState().serial).toBeNull();
    useFirmware.setState({ skipped: {}, promptOnConnect: false });
    consider();
    expect(usePrompt.getState().serial).toBeNull();
  });

  it('keeps a skipped version available on the firmware page', async () => {
    await attach(ring());
    skipVersion(SIM, '0.2.0');
    expect(offerFor(useRing.getState().rings[0])).toMatchObject({ version: '0.2.0', quiet: true, state: 'ready' });
  });
});

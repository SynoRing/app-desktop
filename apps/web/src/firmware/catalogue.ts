// Which firmware there is for the rings this app knows, and whether it is on this computer yet.
//
// The desktop shell looks at the ring firmware's releases and keeps the files (apps/desktop/firmware.mjs); this
// decides what to ask it for and what to tell the person. A page in a browser cannot read the release files
// (GitHub serves them without the header a page needs to read another site's file), so there the app only
// installs firmware from a file the person chooses.
//
// Reading the release's manifest, deciding whether it is for a ring, and checking a file against it are the
// SDK's (@synolabs/ringsdk/firmware).
import { MAX_PROTO_VERSION, MIN_PROTO_VERSION } from '@synolabs/ringsdk';
import { checkFirmwareDownload, firmwareOffer, hex, parseFirmwareManifest, readFirmwareImage, sha256, type FirmwareManifest, type FirmwareManifestImage } from '@synolabs/ringsdk/firmware';
import { create } from 'zustand';
import { desktop, type FirmwareBridge } from '../ble/desktop';
import { asReleased } from '../ble/early';
import { t } from '../i18n';
import { FIRMWARE, load, save } from '../persist';
import { useRing, type SavedRing } from '../store';

/** An update image as a release lists it: where it is, its length and checksum, and the hash the ring reports for it. */
export type OtaFile = FirmwareManifestImage['ota'];

/** A firmware release: its manifest, and what its notes say changed, one line each (empty when they list nothing). */
export interface FirmwareRelease {
  manifest: FirmwareManifest;
  notes: string[];
}

/**
 * The lines of a release's notes that name a change: its list items, without the markup and without the
 * "by @someone in <link>" GitHub adds to the notes it writes itself.
 */
export function noteLines(body: string | null, atMost = 6): string[] {
  if (!body) return [];
  const lines: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const item = /^\s*[-*]\s+(.+)$/.exec(raw)?.[1];
    if (!item || /full changelog/i.test(item)) continue;
    const plain = item
      .replace(/\s+by @[\w-]+( in \S+)?\s*$/, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`]/g, '')
      .trim();
    if (plain) lines.push(plain.length > 140 ? `${plain.slice(0, 139)}…` : plain);
    if (lines.length === atMost) break;
  }
  return lines;
}

// A moment after launch, so the first connection to the ring is not competing with it.
const FIRST_CHECK_MS = 5_000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
// A ring that connects is a reason to look again, unless the last look is this recent.
const FRESH_FOR_MS = 60 * 60 * 1000;
/** A version whose first start failed this many times on a ring is no longer brought up for it. */
export const GIVE_UP_AFTER = 2;

/** What reaches outside the page. Tests put their own in. */
export const outside: { bridge: FirmwareBridge | null } = { bridge: desktop?.firmware ?? null };

/** How one of the release's files stands on this computer. `bad`: what arrived was not what the release describes. */
export interface FileState {
  phase: 'downloading' | 'ready' | 'failed' | 'bad';
  percent: number;
  detail: string | null;
}

export interface FirmwareState {
  /** Whether this copy of the app can look for firmware by itself. */
  canCheck: boolean;
  checking: boolean;
  /** When the release list was last read, milliseconds since 1970. */
  checkedAt: number | null;
  /** Why the last look failed. */
  failed: string | null;
  /** The newest release, or null when none was found yet. */
  release: FirmwareRelease | null;
  files: Record<string, FileState>;
  /** Fetch a newer firmware as soon as it is seen. Off: only when the person asks. */
  autoDownload: boolean;
  /** Ask about a firmware that is ready when its ring connects. */
  promptOnConnect: boolean;
  /** Serial → the version the person chose to pass on for that ring. */
  skipped: Record<string, string>;
  /** "serial version" → how often that version did not survive its first start on that ring. */
  failures: Record<string, number>;
  /** Serial → the version installed since the app was started. */
  updated: Record<string, string>;
}

interface Kept {
  release: FirmwareRelease | null;
  checkedAt: number | null;
  autoDownload: boolean;
  promptOnConnect: boolean;
  skipped: Record<string, string>;
  failures: Record<string, number>;
}

function kept(): Kept {
  const from = load<Partial<Kept>>(FIRMWARE, {});
  // Written by an older copy of the app, the release may not have today's shape.
  const release = from.release && Array.isArray(from.release.manifest?.images) && Array.isArray(from.release.notes) ? from.release : null;
  return {
    release,
    checkedAt: typeof from.checkedAt === 'number' ? from.checkedAt : null,
    autoDownload: from.autoDownload !== false,
    promptOnConnect: from.promptOnConnect !== false,
    skipped: from.skipped ?? {},
    failures: from.failures ?? {},
  };
}

export const useFirmware = create<FirmwareState>(() => ({
  canCheck: outside.bridge !== null,
  checking: false,
  failed: null,
  files: {},
  updated: {},
  ...kept(),
}));

const set = useFirmware.setState;
const get = useFirmware.getState;

function keep(): void {
  const { release, checkedAt, autoDownload, promptOnConnect, skipped, failures } = get();
  save(FIRMWARE, { release, checkedAt, autoDownload, promptOnConnect, skipped, failures } satisfies Kept);
}

// ---- the firmware the simulated rings are offered ----

/**
 * A well-formed MCUboot image carrying this version over an empty body: header, body, and the SHA-256 record
 * the ring reports for it (the layout is in the SDK's firmware/image.js). It is not signed, which a simulated
 * ring does not mind.
 */
export function demoImage(version: string, bodyBytes = 270_000): Uint8Array {
  const [major = 0, minor = 0, revision = 0] = version.split('-')[0]!.split('.').map(Number);
  const HEADER = 32;
  const data = new Uint8Array(HEADER + bodyBytes + 40);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x96f3b83d, true);
  view.setUint16(8, HEADER, true);
  view.setUint32(12, bodyBytes, true);
  view.setUint8(20, major);
  view.setUint8(21, minor);
  view.setUint16(22, revision, true);
  // The record list: its mark and length, then one record, the SHA-256 of everything before it.
  const records = HEADER + bodyBytes;
  view.setUint16(records, 0x6907, true);
  view.setUint16(records + 2, 40, true);
  view.setUint16(records + 4, 0x10, true);
  view.setUint16(records + 6, 32, true);
  data.set(sha256(data.subarray(0, records)), records + 8);
  return data;
}

let demo: { release: FirmwareRelease; image: Uint8Array } | null = null;

/** What the simulated rings are offered: a 0.2.0 with the changes the real 0.2.0 brought over 0.1.0. */
function demoFirmware(): { release: FirmwareRelease; image: Uint8Array } {
  if (demo) return demo;
  const image = demoImage('0.2.0');
  const ota: OtaFile = { file: 'synoring-sim-0.2.0.bin', url: '', size: image.length, sha256: hex(sha256(image)), imageHash: readFirmwareImage(image).hash };
  const manifest: FirmwareManifest = {
    schema: 1,
    version: '0.2.0',
    tag: 'v0.2.0',
    prerelease: false,
    date: '',
    protocol: { version: '0.1.1', wire: 101 },
    notes: '',
    images: [{ board: 'sim', model: 'SynoRing', hwRevisions: ['sim'], ota }],
  };
  const notes = [t('触摸条可以给每个触点单独校准'), t('待机时触摸条的反应更快'), t('蓝牙发射功率提高到 +4 dBm'), t('新增 Qvar 电位数据（开发者）')];
  demo = { release: { manifest, notes }, image };
  return demo;
}

// ---- what there is for one ring ----

export interface Offer {
  /** The newer version, and the one the ring runs now. */
  version: string;
  from: string;
  notes: string[];
  /** The release page, or '' when there is none. */
  notesUrl: string;
  /** The update image. Null when the app has to be updated first (`needsApp`): there is nothing to fetch until then. */
  file: OtaFile | null;
  /** `ready`: on this computer and checked. `waiting`: not fetched. `failed`, `bad`: fetching it went wrong. */
  state: 'ready' | 'downloading' | 'waiting' | 'failed' | 'bad';
  percent: number;
  detail: string | null;
  /** This firmware speaks a protocol the app does not: the app has to be updated first, or it could not reach the ring afterwards. */
  needsApp: boolean;
  /** The person passed on this version, or it failed its first start too often: no longer brought up by itself. */
  quiet: boolean;
  /** How often it failed its first start on this ring. */
  failures: number;
  /** The ring runs the firmware from before the public protocol, whose version numbers are another series. */
  early: boolean;
}

/** The firmware this ring could be updated to, or null when it runs the newest there is for it. */
export function offerFor(ring: SavedRing | undefined, state: FirmwareState = get()): Offer | null {
  if (!ring) return null;
  const release = ring.simulated ? demoFirmware().release : state.release;
  if (!release) return null;
  const early = ring.early === true;
  const verdict = firmwareOffer(release.manifest, early ? asReleased(ring) : ring, [MIN_PROTO_VERSION, MAX_PROTO_VERSION]);
  if (verdict.state === 'current' || verdict.state === 'unsupported-ring') return null;
  const file = verdict.state === 'available' ? verdict.image.ota : null;
  const here: FileState | undefined = ring.simulated ? { phase: 'ready', percent: 100, detail: null } : file ? state.files[file.file] : undefined;
  const failures = state.failures[`${ring.serial} ${verdict.version}`] ?? 0;
  return {
    version: verdict.version,
    from: ring.fwVersion,
    notes: release.notes,
    notesUrl: /^https:\/\//.test(release.manifest.notes) ? release.manifest.notes : '',
    file,
    state: here?.phase ?? 'waiting',
    percent: here?.percent ?? 0,
    detail: here?.detail ?? null,
    needsApp: file === null,
    quiet: state.skipped[ring.serial] === verdict.version || failures >= GIVE_UP_AFTER,
    failures,
    early,
  };
}

/** The image an offer stands for, or null when it is not on this computer (any longer) or is not what the release lists. */
export async function imageOf(ring: SavedRing, offer: Offer): Promise<Uint8Array | null> {
  if (!offer.file) return null;
  if (ring.simulated) return demoFirmware().image;
  const kept = (await outside.bridge?.read(offer.file)) ?? null;
  if (!kept) {
    forget(offer.file.file);
    return null;
  }
  const bytes = new Uint8Array(kept);
  try {
    // The shell checked it as it read it; this is the page not taking even that on trust.
    checkFirmwareDownload(bytes, offer.file);
  } catch {
    forget(offer.file.file);
    return null;
  }
  return bytes;
}

// ---- looking and fetching ----

function file(name: string, change: Partial<FileState>): void {
  const before = get().files[name] ?? { phase: 'downloading', percent: 0, detail: null };
  set({ files: { ...get().files, [name]: { ...before, ...change } } });
}

function forget(name: string): void {
  const { [name]: _gone, ...files } = get().files;
  set({ files });
}

async function download(wanted: OtaFile): Promise<void> {
  const bridge = outside.bridge;
  if (!bridge) return;
  file(wanted.file, { phase: 'downloading', percent: 0, detail: null });
  try {
    const answer = await bridge.download(wanted);
    if (answer.ok) file(wanted.file, { phase: 'ready', percent: 100 });
    else file(wanted.file, { phase: answer.bad ? 'bad' : 'failed', detail: answer.detail });
  } catch (error) {
    file(wanted.file, { phase: 'failed', detail: error instanceof Error ? error.message : String(error) });
  }
}

/** The files the known rings could use, each once. A firmware the app could not talk to is not fetched. */
function wanted(): OtaFile[] {
  const files = new Map<string, OtaFile>();
  for (const ring of useRing.getState().rings) {
    const offer = ring.simulated ? null : offerFor(ring);
    if (offer?.file) files.set(offer.file.file, offer.file);
  }
  return [...files.values()];
}

let fetching: Promise<void> | null = null;

/**
 * See which of the wanted files are here already and fetch the others: all of them when `asked`, otherwise only
 * if the app is set to download by itself.
 */
export function fetchFirmware(asked = false): Promise<void> {
  fetching ??= (async () => {
    const bridge = outside.bridge;
    if (!bridge) return;
    for (const one of wanted()) {
      const phase = get().files[one.file]?.phase;
      if (phase === 'ready' || phase === 'downloading') continue;
      if (await bridge.has(one)) file(one.file, { phase: 'ready', percent: 100, detail: null });
      else if (asked || get().autoDownload) await download(one);
    }
  })().finally(() => {
    fetching = null;
  });
  return fetching;
}

/** Read the release list again, then fetch what it brings. `asked`: the person pressed the button. */
export async function checkFirmware(asked = false): Promise<void> {
  const bridge = outside.bridge;
  if (!bridge || get().checking) return;
  set({ checking: true });
  let failed: string | null = null;
  try {
    const answer = await bridge.check();
    if (!answer.ok) failed = answer.detail;
    else if (answer.manifest === null) set({ release: null, files: {} });
    else {
      // Throws when it is not a manifest this SDK reads.
      const manifest = parseFirmwareManifest(answer.manifest);
      // A file's state belongs to the release it was listed in.
      set({ release: { manifest, notes: noteLines(answer.notes) }, files: manifest.version === get().release?.manifest.version ? get().files : {} });
    }
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error);
  }
  set({ checking: false, failed, checkedAt: failed ? get().checkedAt : Date.now() });
  keep();
  if (!failed) await fetchFirmware(asked);
}

// ---- the person's choices, and what happened ----

export function setAutoDownload(on: boolean): void {
  set({ autoDownload: on });
  keep();
  if (on) void fetchFirmware();
}

export function setPromptOnConnect(on: boolean): void {
  set({ promptOnConnect: on });
  keep();
}

/** Do not bring this version up for this ring again. A newer one will be. */
export function skipVersion(serial: string, version: string): void {
  set({ skipped: { ...get().skipped, [serial]: version } });
  keep();
}

/** This version did not survive its first start on this ring. Returns how often that has happened now. */
export function noteFailure(serial: string, version: string): number {
  const key = `${serial} ${version}`;
  const count = (get().failures[key] ?? 0) + 1;
  set({ failures: { ...get().failures, [key]: count } });
  keep();
  return count;
}

/** This ring now runs this version. */
export function noteUpdated(serial: string, version: string): void {
  const { [`${serial} ${version}`]: _gone, ...failures } = get().failures;
  set({ updated: { ...get().updated, [serial]: version }, failures });
  keep();
}

let watching = false;

/** Start looking for firmware: now and then, and when a ring connects. Does nothing in a browser. */
export function watchFirmware(): void {
  const bridge = outside.bridge;
  if (!bridge || watching) return;
  watching = true;
  bridge.onProgress(({ file: name, received, size }) => {
    if (get().files[name]?.phase === 'downloading') file(name, { percent: size > 0 ? Math.min(99, Math.floor((received / size) * 100)) : 0 });
  });
  setTimeout(() => void checkFirmware(), FIRST_CHECK_MS);
  setInterval(() => void checkFirmware(), CHECK_EVERY_MS);
  // A ring met for the first time, or one whose firmware changed, may want a file nobody has fetched yet.
  useRing.subscribe((now, before) => {
    if (now.link !== 'online' || (before.link === 'online' && now.active === before.active)) return;
    if (Date.now() - (get().checkedAt ?? 0) > FRESH_FOR_MS) void checkFirmware();
    else void fetchFirmware();
  });
}

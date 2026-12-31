// What the Electron shell adds to the page (apps/desktop/preload.cjs). Absent in a browser.
export interface NearbyDevice {
  id: string;
  name: string;
}

/** How the desktop app's own update stands (apps/desktop/update.mjs). */
export interface UpdateState {
  /**
   * 'off': a copy run from the sources, which updates nothing. 'current': checked, nothing newer.
   * 'ready': a newer version is downloaded and goes in when the app is next closed.
   */
  phase: 'off' | 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'failed';
  /** The version that is running. */
  current: string;
  /** The newer version, once one is found. */
  version: string | null;
  /** Download progress, 0 to 100. */
  percent: number | null;
  /** Why the last check failed. */
  detail: string | null;
}

/** A firmware image as a release lists it (src/firmware/manifest.ts, FirmwareFile). */
export interface FirmwareFileRef {
  file: string;
  url: string;
  size: number;
  sha256: string;
}

/** What the shell does about ring firmware: it reads the release list and keeps the files (apps/desktop/firmware.mjs). */
export interface FirmwareBridge {
  /**
   * Read the newest release's manifest and its notes. `manifest` is null when nothing has been released yet.
   * What comes back is from the network and is checked by the page (src/firmware/manifest.ts).
   */
  check(): Promise<{ ok: true; manifest: unknown; notes: string | null } | { ok: false; detail: string }>;
  /** Whether this file is on the computer, whole and with the checksum the release gives. */
  has(file: FirmwareFileRef): Promise<boolean>;
  /** Fetch the file and check it. `bad` when what arrived is not what the release describes; it is deleted then. */
  download(file: FirmwareFileRef): Promise<{ ok: true } | { ok: false; bad: boolean; detail: string }>;
  /** Progress of the downloads. Returns the unsubscriber. */
  onProgress(listener: (progress: { file: string; received: number; size: number }) => void): () => void;
  /** The file's bytes, checked once more, or null when it is not there any longer. */
  read(file: FirmwareFileRef): Promise<Uint8Array | null>;
}

export interface DesktopBridge {
  /** The system the app runs on, as Node names it: 'darwin' on the Mac, 'win32' on Windows. */
  platform: string;
  /** Devices seen so far by the scan that `navigator.bluetooth.requestDevice` started. Returns the unsubscriber. */
  onDevices(listener: (devices: NearbyDevice[]) => void): () => void;
  /** Answer the pending request with this device. */
  pick(id: string): void;
  /** End the pending request without a device. */
  cancel(): void;
  /** Answer the next request with this device as soon as it is seen, without showing a list. */
  prefer(id: string | null): void;
  /** Call a function on `window` as if the user had clicked, which starting a scan requires. */
  gesture(name: string): void;
  /** Absent in a shell from before the app could update itself. */
  update?: {
    state(): Promise<UpdateState | null>;
    /** Returns the unsubscriber. */
    onState(listener: (state: UpdateState) => void): () => void;
    check(): void;
    /** Close the app, put the downloaded version in place and start it again. */
    install(): void;
  };
  /** Absent in a shell from before the app looked for ring firmware. */
  firmware?: FirmwareBridge;
}

export const desktop: DesktopBridge | null = (globalThis as { synoDesktop?: DesktopBridge }).synoDesktop ?? null;

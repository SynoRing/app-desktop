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

export interface DesktopBridge {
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
}

export const desktop: DesktopBridge | null = (globalThis as { synoDesktop?: DesktopBridge }).synoDesktop ?? null;

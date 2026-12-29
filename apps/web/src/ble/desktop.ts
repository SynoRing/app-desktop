// What the Electron shell adds to the page (apps/desktop/preload.cjs). Absent in a browser.
export interface NearbyDevice {
  id: string;
  name: string;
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
}

export const desktop: DesktopBridge | null = (globalThis as { synoDesktop?: DesktopBridge }).synoDesktop ?? null;

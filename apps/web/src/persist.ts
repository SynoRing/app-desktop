// What the app keeps between launches. Falls back to memory where there is no localStorage.
/** The rings this app has met. */
export const RINGS = 'synoring.rings.v1';
/** Serial of the ring to reconnect by itself: the last one connected. */
export const WANTED = 'synoring.wanted.v1';

/** Touch settings to put back on a ring whose calibration was cut short: { serial, config }. */
export const TOUCH_RESTORE = 'synoring.touch-restore.v1';

/** How the Qvar chart shows its signal: 'raw', 'level' or 'clean'. */
export const QVAR_VIEW = 'synoring.qvar-view.v1';

/** The language chosen in the settings: 'en', 'zh', or 'system' to follow the system. English until one is chosen. */
export const LANGUAGE = 'synoring.language.v1';

/** Whether the developer pages are shown. */
export const DEVELOPER = 'synoring.developer.v1';

/** Ring firmware: the newest release seen, when it was looked for, the two switches, and versions passed on (src/firmware/catalogue.ts). */
export const FIRMWARE = 'synoring.firmware.v1';

const memory = new Map<string, string>();

function storage(): Pick<Storage, 'getItem' | 'setItem'> {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Storage can be blocked; memory still serves this session.
  }
  return {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => void memory.set(key, value),
  };
}

export function load<T>(key: string, fallback: T): T {
  try {
    const text = storage().getItem(key);
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown): void {
  try {
    storage().setItem(key, JSON.stringify(value));
  } catch {
    // A full or blocked store only costs the memory of past rings.
  }
}

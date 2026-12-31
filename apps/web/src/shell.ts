import { desktop } from './ble/desktop';

/**
 * On the Mac the window has no title bar of its own: the page reaches up to its edge and keeps this much clear
 * for the window buttons (apps/desktop/main.mjs, titleBarStyle). The styles use the same number (--titlebar).
 */
export const TITLEBAR = desktop?.platform === 'darwin' ? 28 : 0;

if (TITLEBAR) document.documentElement.dataset.shell = 'mac';

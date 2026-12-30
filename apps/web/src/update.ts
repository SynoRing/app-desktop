// The desktop app's own updates, as the shell reports them (apps/desktop/update.mjs). In a browser there is no
// shell and nothing to update: the page is as new as the server it came from.
import { create } from 'zustand';
import { desktop, type UpdateState } from './ble/desktop';
import { t } from './i18n';
import { notify } from './store';

export const useUpdate = create<UpdateState | null>(() => null);

function take(state: UpdateState | null): void {
  const before = useUpdate.getState();
  useUpdate.setState(state, true);
  // Said once, when the download is done; after that the settings page and the dot in the menu carry it.
  if (state?.phase === 'ready' && before?.phase !== 'ready') notify(t('新版本 {version} 已下载，重启应用后生效。', { version: state.version ?? '' }), true);
}

/** Start following the shell's update state. Does nothing in a browser. */
export function watchUpdates(): void {
  const bridge = desktop?.update;
  if (!bridge) return;
  bridge.onState(take);
  void bridge.state().then(take);
}

export const checkForUpdate = (): void => desktop?.update?.check();
export const installUpdate = (): void => desktop?.update?.install();

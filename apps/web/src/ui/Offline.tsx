import { useState } from 'react';
import { href } from '../route';
import { connectSaved, describe, notify, useRing } from '../store';
import { t } from '../i18n';

/** Shown at the top of a page that needs a connected ring when there is none. */
export function Offline({ what }: { what: string }) {
  const state = useRing();
  const [busy, setBusy] = useState(false);
  const serial = state.wanted ?? state.selected;
  const connect = async (): Promise<void> => {
    if (!serial) return;
    setBusy(true);
    try {
      await connectSaved(serial);
    } catch (error) {
      notify(describe(error));
    } finally {
      setBusy(false);
    }
  };
  const connecting = busy || state.link === 'connecting';
  return (
    <div className="offline-card">
      <span>{t('戒指没有连接。{what}', { what })}</span>
      {serial ? (
        <button className="pill solid" disabled={connecting} onClick={() => void connect()}>{connecting ? t('正在连接…') : t('连接')}</button>
      ) : (
        <a className="pill solid" href={href('connect')}>{t('连接戒指')}</a>
      )}
    </div>
  );
}

import { Calibrate } from './pages/Calibrate';
import { Connect } from './pages/Connect';
import { DevAdvanced } from './pages/DevAdvanced';
import { DevLive } from './pages/DevLive';
import { DevRecord } from './pages/DevRecord';
import { Home } from './pages/Home';
import { Rings } from './pages/Rings';
import { Settings } from './pages/Settings';
import { Update } from './pages/Update';
import { UpdateFile } from './pages/UpdateFile';
import { useEffect } from 'react';
import { t } from './i18n';
import { go, useRoute } from './route';
import { dismiss, useRing } from './store';
import { FirmwarePrompt } from './ui/FirmwarePrompt';
import { Icon } from './ui/Icon';
import { Shell } from './ui/Shell';

// A success only needs a glance; a failure stays long enough to read.
const SHOW_OK_MS = 2600;
const SHOW_BAD_MS = 7000;
const PAGES = {
  connect: <Connect />,
  rings: <Rings />,
  update: <Update />,
  'update-file': <UpdateFile />,
  settings: <Settings />,
  live: <DevLive />,
  record: <DevRecord />,
  advanced: <DevAdvanced />,
};

export function App() {
  const route = useRoute();
  const notice = useRing((state) => state.notice);
  const known = useRing((state) => state.rings.length > 0);
  // With no ring yet there is nothing to show at home, so the app goes to the connect page.
  const page = route === 'home' && !known ? 'connect' : route;
  useEffect(() => {
    if (page !== route) go(page);
  }, [page, route]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(dismiss, notice.ok ? SHOW_OK_MS : SHOW_BAD_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  return (
    <>
      <div className="titlebar" aria-hidden="true" />
      {page === 'home' ? (
        <Home />
      ) : page === 'calibrate' ? (
        <Calibrate />
      ) : (
        <Shell current={page}>{PAGES[page]}</Shell>
      )}
      <FirmwarePrompt />
      {notice && (
        <div className={notice.ok ? 'notice ok' : 'notice bad'} role={notice.ok ? 'status' : 'alert'}>
          <span>{notice.text}</span>
          <button onClick={dismiss} aria-label={t('关闭提示')}><Icon name="close" /></button>
        </div>
      )}
    </>
  );
}

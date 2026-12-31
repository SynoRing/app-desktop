import { desktop } from '../ble/desktop';
import { setDeveloper, useDev } from '../dev';
import { setAutoDownload, setPromptOnConnect, useFirmware } from '../firmware/catalogue';
import { installing, useInstall } from '../firmware/install';
import { chooseLang, langChoice, LANGS, t } from '../i18n';
import { Switch } from '../ui/Switch';
import { checkForUpdate, installUpdate, useUpdate } from '../update';

/** What belongs to the app and not to one ring: its language, the developer pages, and its own version. */
export function Settings() {
  const developer = useDev((dev) => dev.enabled);
  // A reload or a restart would cut a running stream or recording short.
  const streaming = useDev((dev) => dev.stream !== null || dev.switching);
  // The same goes for a ring in the middle of a firmware update.
  const updatingRing = useInstall((install) => installing(install));
  const busy = streaming || updatingRing;
  const firmware = useFirmware();
  const update = useUpdate();
  const choice = langChoice();
  const version = update?.current ?? __APP_VERSION__;

  const standing = !update
    ? null
    : update.phase === 'off'
      ? t('这一份是从源码运行的，不会自己更新。')
      : update.phase === 'checking'
        ? t('正在检查更新…')
        : update.phase === 'current'
          ? t('已经是最新版本。')
          : update.phase === 'downloading'
            ? t('正在下载 {version}… {percent}%', { version: update.version, percent: update.percent ?? 0 })
            : update.phase === 'ready'
              ? updatingRing
                ? t('{version} 已下载。戒指正在更新固件，更新完可以重启应用；不重启的话，下次关闭应用时也会装上。', { version: update.version })
                : busy
                ? t('{version} 已下载。实时数据或录制正在进行，停止后可以重启更新；不重启的话，下次关闭应用时也会装上。', { version: update.version })
                : t('{version} 已下载，重启应用后生效；不重启的话，下次关闭应用时也会装上。', { version: update.version })
              : update.phase === 'failed'
                ? t('检查更新没有成功：{detail}', { detail: update.detail })
                : t('应用会自己检查更新，有新版本时在后台下载。');

  return (
    <main className="page">
      <div className="settings">
        <h1>{t('设置')}</h1>

        <section className="group">
          <h2>{t('语言')}</h2>
          <div className="row">
            <div className="what">
              <span>{t('界面语言')}</span>
              <span className="note">{updatingRing ? t('戒指正在更新固件，更新完才能切换语言。') : busy ? t('实时数据或录制正在进行，停止后才能切换语言。') : t('切换语言会重新载入应用，已连接的戒指会断开几秒再自己连回来。')}</span>
            </div>
            <div className="segments" role="group" aria-label={t('界面语言')}>
              <button className="segment" aria-pressed={choice === 'system'} disabled={busy} onClick={() => chooseLang('system')}>{t('跟随系统')}</button>
              {LANGS.map((one) => (
                <button key={one.id} className="segment" lang={one.id} aria-pressed={choice === one.id} disabled={busy} onClick={() => chooseLang(one.id)}>{one.name}</button>
              ))}
            </div>
          </div>
        </section>

        <section className="group">
          <h2>{t('戒指固件')}</h2>
          {firmware.canCheck ? (
            <>
              <div className="row">
                <div className="what"><span>{t('自动下载新固件')}</span><span className="note">{t('发现新固件就在后台下载到这台电脑。关掉后，只在你点「下载」时才下载。')}</span></div>
                <Switch label={t('自动下载新固件')} on={firmware.autoDownload} busy={false} disabled={false} onToggle={() => setAutoDownload(!firmware.autoDownload)} />
              </div>
              <div className="row">
                <div className="what"><span>{t('连上戒指时提醒我')}</span><span className="note">{t('有固件可以安装时弹出提示。关掉后只在首页和「我的戒指」里显示。')}</span></div>
                <Switch label={t('连上戒指时提醒我')} on={firmware.promptOnConnect} busy={false} disabled={false} onToggle={() => setPromptOnConnect(!firmware.promptOnConnect)} />
              </div>
            </>
          ) : (
            <div className="row">
              <div className="what"><span>{t('自动更新固件')}</span><span className="note">{t('只有桌面版应用会自己联网检查并下载新固件。在浏览器里可以从文件安装。')}</span></div>
            </div>
          )}
        </section>

        <section className="group">
          <h2>{t('开发者')}</h2>
          <div className="row">
            <div className="what"><span>{t('开发者模式')}</span><span className="note">{t('打开后，菜单里多出实时数据、录制和高级三个页面。')}</span></div>
            <Switch label={t('开发者模式')} on={developer} busy={false} disabled={false} onToggle={() => setDeveloper(!developer)} />
          </div>
        </section>

        <section className="group">
          <h2>{t('关于')}</h2>
          <div className="row">
            <div className="what">
              <span>{t('Syno Ring 版本 {version}', { version })}</span>
              <span className={update?.phase === 'failed' ? 'note bad' : 'note'} role="status">{desktop ? standing : t('在浏览器里打开的这一份随网页更新，不用另外安装。')}</span>
            </div>
            {update?.phase === 'ready' ? (
              <button className="btn solid small" disabled={busy} onClick={installUpdate}>{t('重启并更新')}</button>
            ) : update && update.phase !== 'off' ? (
              <button className="btn ghost small" aria-busy={update.phase === 'checking'} disabled={update.phase === 'downloading'} onClick={checkForUpdate}>{t('检查更新')}</button>
            ) : null}
          </div>
        </section>
      </div>
    </main>
  );
}

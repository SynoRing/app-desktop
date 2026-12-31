import type { ImageSlot } from '@synolabs/ringsdk/firmware';
import { readImageSlots } from '@synolabs/ringsdk/firmware';
import { useEffect, useState } from 'react';
import { checkFirmware, fetchFirmware, offerFor, useFirmware, type Offer } from '../firmware/catalogue';
import { checksFor, installing, installOffered, useInstall } from '../firmware/install';
import { currentLang, t } from '../i18n';
import { href } from '../route';
import { currentSession, useRing, type SavedRing } from '../store';
import { Icon } from '../ui/Icon';
import { InstallProgress, stepOf, Steps, Versions } from '../ui/InstallProgress';

const STEPS = [t('下载到电脑'), t('传输到戒指'), t('戒指重启'), t('核对新固件')];

/** "Today 14:02", or the date when it was another day. */
export function whenText(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(currentLang(), { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === new Date().toDateString()) return t('今天 {time}', { time });
  return `${date.toLocaleDateString(currentLang(), { month: 'short', day: 'numeric' })} ${time}`;
}

/** A firmware that is on this computer and can go on the ring: what it brings, what has to hold, and the button. */
function Ready({ ring, offer }: { ring: SavedRing; offer: Offer }) {
  const rings = useRing();
  const checks = checksFor(ring, rings);
  const [starting, setStarting] = useState(false);
  const start = async (): Promise<void> => {
    setStarting(true);
    await installOffered(ring.serial);
    setStarting(false);
  };
  return (
    <>
      <Versions from={offer.from} to={offer.version} />
      <p className="note">{t('{size} KB · 已经下载到这台电脑，校验通过', { size: Math.round((offer.file?.size ?? 0) / 1024) })}</p>
      {offer.early && <p className="note">{t('这枚戒指用的是早期固件，它的版本号是另一套数字；{version} 是接替它的正式固件。', { version: offer.version })}</p>}
      {(offer.notes.length > 0 || offer.notesUrl) && (
        <div className="fw-what">
          <h2 className="caption">{t('这一版更新了什么')}</h2>
          {offer.notes.length > 0 && (
            <ul className="fw-notes">
              {offer.notes.map((note) => <li key={note}>{note}</li>)}
            </ul>
          )}
          {offer.notesUrl && <a className="link" href={offer.notesUrl} target="_blank" rel="noreferrer">{t('在发布页看完整说明')}</a>}
        </div>
      )}
      <ul className="fw-checks">
        {checks.map((check) => <li key={check.text} className={check.ok ? undefined : 'no'}><Icon name={check.ok ? 'tick' : 'close'} />{check.text}</li>)}
      </ul>
      {offer.quiet && <p className="note">{offer.failures > 0 ? t('这个版本在这枚戒指上没能通过核对，所以不再提示；在这里仍然可以再装一次。') : t('你跳过了这个版本，所以不再提示；在这里仍然可以安装。')}</p>}
      <p className="note">{t('更新期间戒指会重启一次，暂时不能使用；请让它留在电脑旁边，最好放在充电座上。')}</p>
      <div className="buttons">
        <button className="btn solid" aria-busy={starting} disabled={checks.some((check) => !check.ok)} onClick={() => void start()}>{t('立即更新')}</button>
        <a className="btn ghost" href={href('rings')}>{t('稍后')}</a>
      </div>
    </>
  );
}

/** A firmware that is not on this computer yet, or could not be fetched. */
function Fetching({ offer }: { offer: Offer }) {
  const size = Math.round((offer.file?.size ?? 0) / 1024);
  return (
    <>
      <Versions from={offer.from} to={offer.version} />
      {offer.state === 'downloading' && <p className="note" role="status">{t('正在下载到这台电脑… {percent}%', { percent: offer.percent })}</p>}
      {offer.state === 'waiting' && (
        <>
          <p className="note">{t('{size} KB · 还没有下载', { size })}</p>
          <div className="buttons"><button className="btn solid" onClick={() => void fetchFirmware(true)}>{t('下载')}</button></div>
        </>
      )}
      {offer.state === 'failed' && (
        <>
          <p className="note bad" role="alert">{t('下载没有成功：{detail}', { detail: offer.detail ?? '' })}</p>
          <div className="buttons"><button className="btn solid" onClick={() => void fetchFirmware(true)}>{t('再试一次')}</button></div>
        </>
      )}
      {offer.state === 'bad' && (
        <div className="fw-fault bad" role="alert">
          <h2>{t('下载的固件校验不对')}</h2>
          <span className="note">{STEPS[0]}</span>
          <p>{t('文件和发布页上记的不一样，已经删掉，没有往戒指里写任何东西。')}</p>
          <div className="buttons"><button className="btn ghost small" onClick={() => void fetchFirmware(true)}>{t('重新下载')}</button></div>
        </div>
      )}
    </>
  );
}

/** Nothing newer for this ring: say how that is known, and offer to look again. */
function Current({ ring }: { ring: SavedRing }) {
  const firmware = useFirmware();
  const now = <p className="fw-now numeral">{ring.fwVersion}</p>;
  if (ring.simulated) return <>{now}<h2>{t('已经是最新固件')}</h2></>;
  if (!firmware.canCheck) {
    return (
      <>
        {now}
        <h2>{t('在浏览器里不能自动查找新固件')}</h2>
        <p className="note">{t('桌面版应用会自己联网检查并下载新固件。在这里可以从文件安装。')}</p>
        <div className="buttons"><a className="btn ghost" href={href('update-file')}>{t('从文件安装固件')}</a></div>
      </>
    );
  }
  return (
    <>
      {now}
      <h2>{firmware.checkedAt === null ? t('还没有检查过新固件') : t('已经是最新固件')}</h2>
      {firmware.failed ? (
        <p className="note bad" role="alert">{t('检查更新没有成功：{detail}。会自动再试。', { detail: firmware.failed })}</p>
      ) : (
        firmware.checkedAt !== null && <p className="note">{t('没有比 {fwVersion} 更新的固件。上次检查：{when}', { fwVersion: ring.fwVersion, when: whenText(firmware.checkedAt) })}</p>
      )}
      <div className="buttons">
        <button className="btn ghost" aria-busy={firmware.checking} onClick={() => void checkFirmware(true)}>{firmware.failed ? t('再试一次') : t('检查更新')}</button>
      </div>
    </>
  );
}

/**
 * The ring's two image slots, read over the update service while the ring is connected and nothing is being
 * written to it. Null while they are not known: no connection, or a connection that does not reach the service.
 */
function useSlots(serial: string | undefined, live: boolean, idle: boolean): ImageSlot[] | null {
  const [slots, setSlots] = useState<ImageSlot[] | null>(null);
  useEffect(() => {
    setSlots(null);
    const session = currentSession();
    if (!serial || !live || !idle || !session) return;
    let current = true;
    readImageSlots(session).then(
      (read) => current && setSlots(read),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [serial, live, idle]);
  return slots;
}

/** What the ring holds: the running firmware and, when it can be read, what is in the spare slot. */
export function Slots({ ring }: { ring: SavedRing | undefined }) {
  const state = useRing();
  const install = useInstall();
  const live = ring !== undefined && state.active === ring.serial && state.link === 'online';
  const slots = useSlots(ring?.serial, live, !installing(install));
  const spare = slots?.find((slot) => !slot.active);
  const running = slots?.find((slot) => slot.active);
  return (
    <>
      <div className="slot">
        <div><span>{ring?.fwVersion ?? '—'}</span><span className="note">{t('运行中')}</span></div>
        <span className="note">
          {!ring ? t('连接戒指后显示') : running ? (running.confirmed ? t('已确认 · 硬件 {hwRevision}', { hwRevision: ring.hwRevision }) : t('试运行中，还没有确认 · 硬件 {hwRevision}', { hwRevision: ring.hwRevision })) : t('硬件 {hwRevision}', { hwRevision: ring.hwRevision })}
        </span>
      </div>
      {slots && (
        <div className="slot">
          <div><span>{spare ? spare.version : '—'}</span><span className="note">{t('备用')}</span></div>
          <span className="note">{spare ? (spare.pending ? t('下次重启时换上') : t('留在备用位置的另一版固件')) : t('新固件会先写到这里，重启后换过来')}</span>
        </div>
      )}
    </>
  );
}

/**
 * Firmware for the ring from the release list: the app has looked for it and fetched it in the background, and
 * here it is put on the ring. Installing from a file is the page next door (UpdateFile.tsx).
 */
export function Update() {
  const state = useRing();
  const firmware = useFirmware();
  const install = useInstall();
  const ring = state.rings.find((saved) => saved.serial === (state.active ?? state.selected));
  const offer = offerFor(ring, firmware);
  // An update this page started for this ring is shown until it is put away, whatever the ring has become since.
  const running = ring !== undefined && install.serial === ring.serial && install.source === 'release' && install.phase !== 'idle';
  const at = running ? stepOf(install.phase) : offer?.state === 'ready' && !offer.needsApp ? 1 : 0;

  // Opening the page is a reason to see whether the file is here, in case nothing has looked yet.
  useEffect(() => void fetchFirmware(), []);

  return (
    <main className="page">
      <div className="update">
        <div>
          <a className="back" href={href('rings')}>
            <Icon name="back" />
            {t('我的戒指')}
          </a>
          <h1>{t('固件更新')}</h1>
          <p className="note">{ring ? t('{name} · {model} · 当前固件 {fwVersion}', { name: ring.name, model: ring.model, fwVersion: ring.fwVersion }) : t('还没有连接过戒指')}</p>
        </div>

        {/* The steps only mean something once there is a firmware to put on. */}
        {(running || offer) && <Steps titles={STEPS} at={at} />}

        <div className="cols">
          <section className="main">
            {!ring ? (
              <>
                <h2>{t('还没有连接过戒指')}</h2>
                <div className="buttons"><a className="btn solid" href={href('connect')}>{t('连接戒指')}</a></div>
              </>
            ) : running ? (
              <InstallProgress onRetry={() => void installOffered(ring.serial)} onDone={() => undefined} />
            ) : !offer ? (
              <Current ring={ring} />
            ) : offer.needsApp ? (
              <>
                <h2>{t('新固件 {version} 需要先更新应用', { version: offer.version })}</h2>
                <p className="note">{t('这一版固件用了新的通信协议，现在的应用还不认识它。先更新应用，再更新戒指；顺序反了的话，更新完戒指应用就连不上它了。')}</p>
                <div className="buttons"><a className="btn solid" href={href('settings')}>{t('更新应用')}</a></div>
              </>
            ) : offer.state === 'ready' ? (
              <Ready ring={ring} offer={offer} />
            ) : (
              <Fetching offer={offer} />
            )}
          </section>

          <aside>
            <h2 className="caption">{t('戒指里的固件')}</h2>
            <div className="slots"><Slots ring={ring} /></div>
            <p className="note">{t('新固件第一次启动算试运行，它自己确认运行正常后才会留下。没有确认的话，戒指下次重启会回到原来的版本，所以更新失败不会让戒指用不了。')}</p>
            <div className="fw-file">
              <h2 className="caption">{t('手里有固件文件？')}</h2>
              {installing(install) ? <span className="note">{t('更新完成后可以从文件安装。')}</span> : <a className="link" href={href('update-file')}>{t('从文件安装固件')}</a>}
              <p className="note">{t('选一个已签名的 .bin 文件装到戒指上，不联网也可以，也能装回旧版本。')}</p>
            </div>
          </aside>
        </div>
      </div>
    </main>
  );
}

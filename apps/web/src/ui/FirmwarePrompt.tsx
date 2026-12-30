import { offerFor, useFirmware } from '../firmware/catalogue';
import { batteryFor, MIN_BATTERY_PCT } from '../firmware/install';
import { answerLater, answerNow, answerSkip, usePrompt } from '../firmware/prompt';
import { go } from '../route';
import { useRing } from '../store';
import { t } from '../i18n';

/** The question asked when a ring connects and there is firmware for it (src/firmware/prompt.ts). */
export function FirmwarePrompt() {
  const serial = usePrompt((prompt) => prompt.serial);
  const firmware = useFirmware();
  const rings = useRing();
  const ring = rings.rings.find((saved) => saved.serial === serial);
  const offer = offerFor(ring, firmware);
  if (!ring || !offer) return null;
  const battery = batteryFor(ring, rings);

  const head = <span className="note">{ring.name}</span>;
  if (offer.needsApp) {
    return (
      <div className="fw-ask" role="alertdialog" aria-modal="true" aria-labelledby="fw-ask-title">
        <div className="fw-ask-card">
          {head}
          <h2 id="fw-ask-title">{t('新固件 {version} 需要先更新应用', { version: offer.version })}</h2>
          <p>{t('这一版固件用了新的通信协议，现在的应用还不认识它。先更新应用，再更新戒指；顺序反了的话，更新完戒指应用就连不上它了。')}</p>
          <div className="buttons">
            <button className="pill solid" onClick={() => { answerLater(); go('settings'); }}>{t('更新应用')}</button>
            <button className="pill ghost" onClick={answerLater}>{t('稍后')}</button>
          </div>
        </div>
      </div>
    );
  }
  if (!battery.ok) {
    return (
      <div className="fw-ask" role="alertdialog" aria-modal="true" aria-labelledby="fw-ask-title">
        <div className="fw-ask-card">
          {head}
          <h2 id="fw-ask-title">{t('新固件 {version} 已经下载好，先充一会儿电', { version: offer.version })}</h2>
          <p>
            {battery.percent === null ? t('现在读不到戒指的电量，') : t('戒指电量只有 {percent}%，', { percent: battery.percent })}
            {t('更新途中没电会失败。把戒指放上充电座，就可以开始更新；电量到 {min}% 也可以。', { min: MIN_BATTERY_PCT })}
          </p>
          <div className="buttons">
            <button className="pill solid" onClick={answerLater}>{t('知道了')}</button>
            <button className="pill ghost" onClick={answerSkip}>{t('跳过这个版本')}</button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="fw-ask" role="alertdialog" aria-modal="true" aria-labelledby="fw-ask-title">
      <div className="fw-ask-card">
        {head}
        <h2 id="fw-ask-title">{t('新固件 {version} 可以安装了', { version: offer.version })}</h2>
        <p>{t('已经下载到这台电脑。戒指现在是 {from}。', { from: offer.from })}</p>
        {offer.early && <p>{t('这枚戒指用的是早期固件，它的版本号是另一套数字；{version} 是接替它的正式固件。', { version: offer.version })}</p>}
        {offer.notes.length > 0 && (
          <ul className="fw-notes">
            {offer.notes.slice(0, 3).map((note) => <li key={note}>{note}</li>)}
          </ul>
        )}
        <p>
          {t('更新期间戒指会重启一次，暂时不能使用。')}
          {battery.powered ? t('戒指正在充电，可以开始。') : t('电量 {percent}%，够用。', { percent: battery.percent ?? 0 })}
        </p>
        <div className="buttons">
          <button className="pill solid" onClick={answerNow}>{t('立即更新')}</button>
          <button className="pill ghost" onClick={answerLater}>{t('稍后')}</button>
          <button className="linkish" onClick={answerSkip}>{t('跳过这个版本')}</button>
        </div>
      </div>
    </div>
  );
}

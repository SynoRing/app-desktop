import { offerFor, useFirmware } from '../firmware/catalogue';
import { batteryFor, installing, useInstall } from '../firmware/install';
import { href } from '../route';
import { useRing, type SavedRing } from '../store';
import { t } from '../i18n';

/**
 * One line under the ring's status on the home page when there is something about its firmware to know: an
 * update that can be installed, one that is running, or one that has just gone in. Looking for firmware and
 * fetching it stay out of sight.
 */
export function FirmwareLine({ ring }: { ring: SavedRing }) {
  const firmware = useFirmware();
  const install = useInstall();
  const rings = useRing();

  if (install.serial === ring.serial && installing(install)) {
    return (
      <a className="fwline" href={href('update')}>
        <span className="dot" aria-hidden="true" />
        <span>{t('正在更新固件 {percent}%', { percent: install.percent })}</span>
        <span className="link">{t('查看')}</span>
      </a>
    );
  }
  if (firmware.updated[ring.serial] === ring.fwVersion) {
    return (
      <p className="fwline" role="status">
        <span className="dot" aria-hidden="true" />
        <span>{t('固件已更新到 {version}', { version: ring.fwVersion })}</span>
      </p>
    );
  }
  const offer = offerFor(ring, firmware);
  if (!offer || offer.quiet) return null;
  if (offer.needsApp) {
    return (
      <a className="fwline warn" href={href('update')}>
        <span className="dot" aria-hidden="true" />
        <span>{t('新固件 {version} 需要先更新应用', { version: offer.version })}</span>
        <span className="link">{t('查看')}</span>
      </a>
    );
  }
  if (offer.state !== 'ready') return null;
  const live = rings.active === ring.serial && rings.link === 'online';
  const battery = batteryFor(ring, rings);
  if (!live) {
    return (
      <a className="fwline quiet" href={href('update')}>
        <span className="dot" aria-hidden="true" />
        <span>{t('新固件 {version} 已下载', { version: offer.version })}</span>
        <span className="link">{t('连上戒指后安装')}</span>
      </a>
    );
  }
  if (!battery.ok) {
    return (
      <a className="fwline warn" href={href('update')}>
        <span className="dot" aria-hidden="true" />
        <span>{t('新固件 {version} 已下载', { version: offer.version })}</span>
        <span className="link">{battery.percent === null ? t('充电后安装') : t('电量 {percent}%，充电后安装', { percent: battery.percent })}</span>
      </a>
    );
  }
  return (
    <a className="fwline" href={href('update')}>
      <span className="dot" aria-hidden="true" />
      <span>{t('新固件 {version} 可以安装', { version: offer.version })}</span>
      <span className="link">{t('查看')}</span>
    </a>
  );
}

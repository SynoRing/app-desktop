import type { MouseEventHandler } from 'react';
import { useDev } from '../dev';
import { offerFor, useFirmware } from '../firmware/catalogue';
import { href, type Route } from '../route';
import { statusLine, useRing } from '../store';
import { useUpdate } from '../update';
import { Icon } from './Icon';
import { Logo } from './Logo';
import { t } from '../i18n';

/**
 * The one navigation column. Pages show it as a fixed sidebar and the home page as a drawer; both get the
 * same width, spacing and entries, and the drawer adds only a close button.
 */
export function Nav({ current, className, onClose, onMouseLeave }: { current: Route; className: string; onClose?: () => void; onMouseLeave?: MouseEventHandler }) {
  const page = (...routes: Route[]) => (routes.includes(current) ? 'page' : undefined);
  const developer = useDev((state) => state.enabled);
  const updateReady = useUpdate((state) => state?.phase === 'ready');
  const firmware = useFirmware();
  const firmwareReady = useRing((state) => state.rings).some((ring) => {
    const offer = offerFor(ring, firmware);
    return offer !== null && offer.state === 'ready' && !offer.quiet && !offer.needsApp;
  });
  return (
    <nav className={`nav ${className}`} aria-label={t('主导航')} onMouseLeave={onMouseLeave}>
      <div className="top">
        <a href={href('home')} aria-label={t('首页')} onClick={onClose}>
          <Logo />
        </a>
        {onClose && <button className="close" onClick={onClose} aria-label={t('收起菜单')}><Icon name="close" /></button>}
      </div>
      <div className="navlinks">
        <a href={href('home')} aria-current={page('home')} onClick={onClose}><Icon name="home" />{t('首页')}</a>
        <a href={href('rings')} aria-current={page('rings', 'update', 'update-file')}>
          <Icon name="ring" />
          {t('我的戒指')}
          {firmwareReady && <i className="badge" role="img" aria-label={t('有新固件可以安装')} />}
        </a>
        <a href={href('connect')} aria-current={page('connect')}><Icon name="connect" />{t('连接戒指')}</a>
        <a href={href('settings')} aria-current={page('settings')}>
          <Icon name="settings" />
          {t('设置')}
          {updateReady && <i className="badge" role="img" aria-label={t('有新版本可以安装')} />}
        </a>
      </div>
      {developer && (
        <div className="navlinks">
          <div className="navgroup">{t('开发者')}</div>
          <a href={href('live')} aria-current={page('live')}><Icon name="live" />{t('实时数据')}</a>
          <a href={href('record')} aria-current={page('record')}><Icon name="record" />{t('录制')}</a>
          <a href={href('advanced')} aria-current={page('advanced')}><Icon name="code" />{t('高级')}</a>
        </div>
      )}
      <NavFoot />
    </nav>
  );
}

function NavFoot() {
  const state = useRing();
  const ring = state.rings.find((saved) => saved.serial === (state.active ?? state.selected));
  const line = ring ? statusLine(ring, state) : null;
  const percent = line?.on && state.status?.battery.percent != null ? `${state.status.battery.percent}%` : '';
  return (
    <div className="navfoot">
      <span className={line?.on ? 'dot on' : 'dot'} />
      <span className="grow">{ring ? ring.name : t('未连接')}</span>
      <span>{percent}</span>
    </div>
  );
}

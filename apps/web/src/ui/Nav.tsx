import type { MouseEventHandler } from 'react';
import { useDev } from '../dev';
import { href, type Route } from '../route';
import { statusLine, useRing } from '../store';
import { Logo } from './Logo';

/**
 * The one navigation column. Pages show it as a fixed sidebar and the home page as a drawer; both get the
 * same width, spacing and entries, and the drawer adds only a close button.
 */
export function Nav({ current, className, onClose, onMouseLeave }: { current: Route; className: string; onClose?: () => void; onMouseLeave?: MouseEventHandler }) {
  const page = (...routes: Route[]) => (routes.includes(current) ? 'page' : undefined);
  const developer = useDev((state) => state.enabled);
  return (
    <nav className={`nav ${className}`} aria-label="主导航" onMouseLeave={onMouseLeave}>
      <div className="top">
        <a href={href('home')} aria-label="首页" onClick={onClose}>
          <Logo />
        </a>
        {onClose && <button className="close" onClick={onClose} aria-label="收起菜单" />}
      </div>
      <div className="navlinks">
        <a href={href('home')} aria-current={page('home')} onClick={onClose}>首页</a>
        <a href={href('rings')} aria-current={page('rings', 'update')}>我的戒指</a>
        <a href={href('connect')} aria-current={page('connect')}>连接戒指</a>
      </div>
      {developer && (
        <div className="navlinks">
          <div className="navgroup">开发者</div>
          <a href={href('live')} aria-current={page('live')}>实时数据</a>
          <a href={href('record')} aria-current={page('record')}>录制</a>
          <a href={href('advanced')} aria-current={page('advanced')}>高级</a>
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
      <span className="grow">{ring ? ring.name : '未连接'}</span>
      <span>{percent}</span>
    </div>
  );
}

import type { ReactNode } from 'react';
import type { Route } from '../route';
import { Nav } from './Nav';

/** Every page but the home page: the navigation as a fixed sidebar and the page beside it. */
export function Shell({ current, children }: { current: Route; children: ReactNode }) {
  return (
    <div className="shell">
      <Nav current={current} className="sidebar" />
      {children}
    </div>
  );
}

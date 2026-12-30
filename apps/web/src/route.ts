// The pages, addressed by the URL hash so the same build works from a server and from a file.
import { useSyncExternalStore } from 'react';

export type Route = 'home' | 'connect' | 'rings' | 'update' | 'update-file' | 'settings' | 'live' | 'record' | 'advanced' | 'calibrate';
const ROUTES: Route[] = ['home', 'connect', 'rings', 'update', 'update-file', 'settings', 'live', 'record', 'advanced', 'calibrate'];

function read(): Route {
  const name = location.hash.replace(/^#\/?/, '');
  return (ROUTES as string[]).includes(name) ? (name as Route) : 'home';
}

function subscribe(listener: () => void): () => void {
  addEventListener('hashchange', listener);
  return () => removeEventListener('hashchange', listener);
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, read);
}

export function href(route: Route): string {
  return route === 'home' ? '#/' : `#/${route}`;
}

export function go(route: Route): void {
  location.hash = href(route);
}

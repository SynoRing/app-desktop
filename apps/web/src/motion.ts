import { useEffect, useState } from 'react';

const QUERY = '(prefers-reduced-motion: reduce)';

/** Whether the system asks for less movement, right now. */
export const calm = (): boolean => matchMedia(QUERY).matches;

/** The same, for a component that has to follow a change. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(calm);
  useEffect(() => {
    const query = matchMedia(QUERY);
    const update = (): void => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

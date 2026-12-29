import { useEffect, useRef } from 'react';
import { mountDrift } from './drift-dots';
import type { SceneHandle } from './scene.js';

/** Coloured dots drifting behind the ring's name, in the style of the ring picture. */
export function Drift({ playing }: { playing: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<SceneHandle | null>(null);

  useEffect(() => {
    if (!canvas.current) return;
    const mounted = mountDrift(canvas.current);
    handle.current = mounted;
    return () => {
      handle.current = null;
      mounted.destroy();
    };
  }, []);

  useEffect(() => {
    if (playing) handle.current?.play();
    else handle.current?.pause();
  }, [playing]);

  return <canvas ref={canvas} aria-hidden="true" />;
}

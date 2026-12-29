import { useEffect, useRef, useState } from 'react';
import { SynoScene, type SceneName } from './scene.js';

/**
 * The dot-matrix picture of the ring: on a hand, lying on a table, or on its charging dock.
 * When the scene changes, the old picture dissolves and the new one forms; the frame changes width in between.
 */
export function SceneCanvas({ scene, playing }: { scene: SceneName; playing: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<ReturnType<typeof SynoScene.mount> | null>(null);
  // The scene on screen, which lags behind `scene` while the old picture dissolves.
  const [shown, setShown] = useState(scene);

  useEffect(() => {
    if (!canvas.current) return;
    const mounted = SynoScene.mount(canvas.current, scene);
    handle.current = mounted;
    return () => {
      handle.current = null;
      mounted.destroy();
    };
    // Mounted once; later scenes arrive through show().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    handle.current?.show(scene, () => setShown(scene));
  }, [scene]);

  useEffect(() => {
    if (playing) handle.current?.play();
    else handle.current?.pause();
  }, [playing]);

  return (
    <div className={`art ${shown === 'worn' ? 'wide' : 'narrow'}`} aria-hidden="true">
      <canvas ref={canvas} />
    </div>
  );
}

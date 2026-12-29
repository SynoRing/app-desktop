export type SceneName = 'worn' | 'resting' | 'charging';

export interface SceneHandle {
  play(): void;
  pause(): void;
  destroy(): void;
}

export const SynoScene: {
  /** Draw a scene on the canvas. It paints one still frame at once and animates after play(). */
  mount(canvas: HTMLCanvasElement, name: SceneName): SceneHandle & {
    /** Dissolve to another scene. `switched` runs at the moment the old picture is gone. */
    show(name: SceneName, switched: () => void): void;
  };
  /** The picture's colours: red, green and blue (0 to 255) for a place from 0 (white) to 1 (orange) along the spectrum. */
  spectrum(u: number): [number, number, number];
};

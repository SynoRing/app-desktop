import gold from './assets/rings/gold.webp';
import platinum from './assets/rings/platinum.webp';
import roseGold from './assets/rings/rose-gold.webp';
import spaceGray from './assets/rings/space-gray.webp';
import { t } from './i18n';

/**
 * The four metals the ring comes in. A ring does not say which one it is, so the person picks it and the app
 * remembers it (SavedRing.finish); until then a ring is shown in space gray.
 */
export type Finish = 'space-gray' | 'platinum' | 'rose-gold' | 'gold';

export const FINISHES: ReadonlyArray<{ id: Finish; name: string; photo: string; metal: string }> = [
  { id: 'space-gray', name: t('深空灰'), photo: spaceGray, metal: 'linear-gradient(135deg, #93989d, #32373b 52%, #636b70)' },
  { id: 'platinum', name: t('铂金色'), photo: platinum, metal: 'linear-gradient(135deg, #ffffff, #d4d8d9 52%, #a9afb1)' },
  { id: 'rose-gold', name: t('玫瑰金'), photo: roseGold, metal: 'linear-gradient(135deg, #f9dfd3, #d9a48d 52%, #a86f59)' },
  { id: 'gold', name: t('金色'), photo: gold, metal: 'linear-gradient(135deg, #ffefbd, #d8b661 52%, #9d7930)' },
];

export const finishOf = (id: Finish | undefined): (typeof FINISHES)[number] => FINISHES.find((one) => one.id === id) ?? FINISHES[0]!;

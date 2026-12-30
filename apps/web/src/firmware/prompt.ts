// The question the app asks when a ring connects and there is firmware for it. Asked once for a ring and a
// version each time the app runs, and never in the middle of something else.
import { create } from 'zustand';
import { useCalibration } from '../calibration/run';
import { useDev } from '../dev';
import { go } from '../route';
import { useRing } from '../store';
import { offerFor, skipVersion, useFirmware, type Offer } from './catalogue';
import { installing, installOffered } from './install';

/** Serial of the ring the question is open for. */
export const usePrompt = create<{ serial: string | null }>(() => ({ serial: null }));

// Ring and version already asked about, or put off, since the app was started.
const asked = new Set<string>();

function offerToAskAbout(serial: string): Offer | null {
  const ring = useRing.getState().rings.find((saved) => saved.serial === serial);
  const offer = offerFor(ring);
  // A firmware the app cannot talk to is worth a word before it is even fetched: the app has to go first.
  if (!offer || offer.quiet || !(offer.needsApp || offer.state === 'ready')) return null;
  return offer;
}

function elsewhere(): boolean {
  const calibrating = !['idle', 'done', 'failed'].includes(useCalibration.getState().phase);
  const page = typeof location === 'undefined' ? '' : location.hash;
  return installing() || calibrating || useDev.getState().stream !== null || /^#\/(calibrate|update)/.test(page);
}

/** Ask about the connected ring if there is something to ask and this is a moment for it. */
export function consider(): void {
  const { active, link } = useRing.getState();
  if (!active || link !== 'online' || usePrompt.getState().serial || !useFirmware.getState().promptOnConnect) return;
  const offer = offerToAskAbout(active);
  if (!offer || asked.has(`${active} ${offer.version}`) || elsewhere()) return;
  asked.add(`${active} ${offer.version}`);
  usePrompt.setState({ serial: active });
}

/** "Later": not again until the app is next started. */
export function answerLater(): void {
  usePrompt.setState({ serial: null });
}

/** "Skip this version": not again for this ring, until there is a newer one. */
export function answerSkip(): void {
  const serial = usePrompt.getState().serial;
  const offer = serial ? offerToAskAbout(serial) : null;
  if (serial && offer) skipVersion(serial, offer.version);
  usePrompt.setState({ serial: null });
}

/** "Update now": open the firmware page and begin. */
export function answerNow(): void {
  const serial = usePrompt.getState().serial;
  usePrompt.setState({ serial: null });
  if (!serial) return;
  go('update');
  void installOffered(serial);
}

/** Forget what was asked in this run. For tests. */
export function resetPrompts(): void {
  asked.clear();
  usePrompt.setState({ serial: null });
}

let watching = false;

/** Start asking: when a ring connects, and when a firmware for the connected ring has just become ready. */
export function watchPrompts(): void {
  if (watching) return;
  watching = true;
  useRing.subscribe((now, before) => {
    if (now.link === 'online' && (before.link !== 'online' || now.active !== before.active)) consider();
    // The ring left: the question was about a ring that is here.
    else if (now.link === 'offline' && usePrompt.getState().serial) usePrompt.setState({ serial: null });
  });
  useFirmware.subscribe((now, before) => now.files !== before.files && consider());
}

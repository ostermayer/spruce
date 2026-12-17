import {
  EpisodeCaptureInput,
  estimateEpisodeCostMicros,
  formatUsdFromMicros,
  hasUsableCredits,
  manualCaptureStep,
  usePineNotesStore,
} from '../engine/notes/notesService';
import { notesCaptureCostConfirmation } from '../engine/utils/confirmationCopy';
import { alertOverPlayer } from './useInlineCover';

/**
 * Shows the estimated cost before the first manual "Capture notes" and remembers the
 * answer. Resolves true when the capture may start.
 */
export async function confirmNotesCaptureCost(
  input: Pick<EpisodeCaptureInput, 'durationSec' | 'transcriptUrl'>
): Promise<boolean> {
  // The wallet and the remembered answer load with Notes; an empty startup wallet must not skip the cost.
  await usePineNotesStore.getState().initializeNotes();
  const { initialized, wallet, preferences, updatePreferences } = usePineNotesStore.getState();
  const step = manualCaptureStep({
    // When the wallet could not load, ask rather than guess that nothing will be charged.
    hasCredits: initialized ? hasUsableCredits(wallet) : true,
    costConfirmed: preferences.manualCaptureCostConfirmed,
  });
  if (step === 'capture') return true;
  const estimate = estimateEpisodeCostMicros(
    input.durationSec ?? 0,
    Boolean(input.transcriptUrl),
    false,
    wallet.pricing
  );
  const copy = notesCaptureCostConfirmation(formatUsdFromMicros(estimate, { showSubCent: true }));
  return new Promise((resolve) => {
    alertOverPlayer(
      copy.title,
      copy.message,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        {
          text: copy.confirmLabel,
          onPress: () => {
            updatePreferences({ manualCaptureCostConfirmed: true }).catch(() => {});
            resolve(true);
          },
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

/**
 * After a top-up, finishes the capture that opened the credits sheet: the episode the
 * listener asked for, even if playback has moved on. Asks about the cost first if needed.
 * Call it once the sheet is off screen (`NotesCreditsModal` `onDismissed`): iOS drops an
 * alert shown while a sheet is still closing.
 */
export function resumeCaptureAfterSheetClosed(
  input: EpisodeCaptureInput,
  capture: (input: EpisodeCaptureInput) => Promise<void>
): void {
  confirmNotesCaptureCost(input)
    .then((confirmed) => (confirmed ? capture(input) : undefined))
    .catch(() => {});
}

/** Typical iOS sheet close animation, for screens that do not wait for `onDismissed`. */
const SHEET_CLOSE_DELAY_MS = 350;

/** `resumeCaptureAfterSheetClosed` after a fixed wait for the sheet to finish closing. */
export function resumeCaptureAfterTopup(
  input: EpisodeCaptureInput,
  capture: (input: EpisodeCaptureInput) => Promise<void>
): void {
  setTimeout(() => resumeCaptureAfterSheetClosed(input, capture), SHEET_CLOSE_DELAY_MS);
}

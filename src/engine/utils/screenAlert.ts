/**
 * A two-button question that settles once, through the dialog's own buttons, Back or an outside
 * tap. Android keeps a shown dialog across a trip to the background, so leaving the screen does
 * not settle it. Android drops an alert shown while the app is away without any callback, so a
 * question is shown only on screen. A dialog that Android dropped later (its activity destroyed
 * while JS lives on) is cancelled by `cancelStrandedQuestions`.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

export interface QuestionCopy {
  title: string;
  message: string;
  cancelLabel: string;
  confirmLabel: string;
}

/** The screen the question is shown on (React Native's AppState and Alert in the app). */
export interface QuestionHost {
  isOnScreen: () => boolean;
  /** Calls `leave` each time the app leaves the screen; returns the unsubscribe. */
  onLeaveScreen: (leave: () => void) => () => void;
  /** Shows the alert; `answer(false)` for Cancel, Back or an outside tap. Returns its release. */
  show: (copy: QuestionCopy, answer: (confirmed: boolean) => void) => () => void;
}

interface OpenQuestion {
  /** The app left the screen while it was open: its dialog may be gone. */
  crossedBackground: boolean;
  cancel: () => void;
}

const openQuestions = new Set<OpenQuestion>();

/** Resolves true on the confirm button; false on anything else, or when it cannot be shown. */
export function askWhileOnScreen(copy: QuestionCopy, host: QuestionHost): Promise<boolean> {
  if (!host.isOnScreen()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let stopWatching = () => {};
    let release = () => {};
    const question: OpenQuestion = { crossedBackground: false, cancel: () => settle(false) };
    const settle = (confirmed: boolean) => {
      if (!openQuestions.delete(question)) return;
      stopWatching();
      release();
      resolve(confirmed);
    };
    openQuestions.add(question);
    stopWatching = host.onLeaveScreen(() => {
      question.crossedBackground = true;
    });
    release = host.show(copy, settle);
    // An answer while it was being shown found the no-op release: take the cover down now.
    if (!openQuestions.has(question)) release();
  });
}

/**
 * Cancels every question still open that was open across a trip to the background. Call it
 * only when a tap shows no dialog is up (a dialog is modal): then Android dropped it, and
 * nothing would ever answer it. True when one was cancelled.
 */
export function cancelStrandedQuestions(): boolean {
  const stranded = [...openQuestions].filter((question) => question.crossedBackground);
  for (const question of stranded) question.cancel();
  return stranded.length > 0;
}

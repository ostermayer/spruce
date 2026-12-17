/**
 * A two-button question that always settles, once. Android drops an alert shown while the app
 * is away without calling any button, and an unsettled question would keep its caller waiting
 * and its cover over the player. So it is shown only on screen, and leaving the screen settles
 * it as cancelled.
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
  /** Calls `leave` when the app leaves the screen; returns the unsubscribe. */
  onLeaveScreen: (leave: () => void) => () => void;
  /** Shows the alert; `answer(false)` for Cancel, Back or an outside tap. Returns its release. */
  show: (copy: QuestionCopy, answer: (confirmed: boolean) => void) => () => void;
}

/** Resolves true on the confirm button; false on anything else, or when it cannot be shown. */
export function askWhileOnScreen(copy: QuestionCopy, host: QuestionHost): Promise<boolean> {
  if (!host.isOnScreen()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let stopWatching = () => {};
    let release = () => {};
    const settle = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      stopWatching();
      release();
      resolve(confirmed);
    };
    // A settle while a hook is being set up finds the no-op one: undo the real one at once.
    stopWatching = host.onLeaveScreen(() => settle(false));
    if (settled) {
      stopWatching();
      return;
    }
    release = host.show(copy, settle);
    if (settled) release();
  });
}

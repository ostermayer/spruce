/**
 * Whether an open transcript scrolls with the audio, as a pure reducer. The highlight does not
 * depend on it: that is `activeRow` alone.
 */

/**
 * - `following`: the current line is kept in view.
 * - `browsing`: the listener scrolled by hand.
 * - `target`: a link or bookmark jump chose a place, which wins over following.
 */
type FollowMode = 'following' | 'browsing' | 'target';

export interface FollowInputs {
  episodeId: string | null;
  /** This episode is the one in the player. */
  isCurrent: boolean;
  /** The Transcript tab is open. */
  isOpen: boolean;
  /** The second a link or bookmark jump points at. */
  targetSec: number | null;
}

export interface FollowState extends FollowInputs {
  mode: FollowMode;
}

export type FollowEvent =
  | { type: 'inputs'; inputs: FollowInputs }
  | { type: 'drag' }
  /** "Back to now", or a Play that started following. */
  | { type: 'follow' };

const startMode = (inputs: FollowInputs): FollowMode => (inputs.targetSec === null ? 'following' : 'target');

export function initialFollowState(inputs: FollowInputs): FollowState {
  return { ...inputs, mode: startMode(inputs) };
}

/** Another episode, a start or end of this one's turn, or the tab opening begins afresh. */
function startsAfresh(state: FollowState, inputs: FollowInputs): boolean {
  return (
    inputs.episodeId !== state.episodeId ||
    inputs.isCurrent !== state.isCurrent ||
    (inputs.isOpen && !state.isOpen)
  );
}

function takeInputs(state: FollowState, inputs: FollowInputs): FollowState {
  const newTarget = inputs.targetSec !== state.targetSec;
  const afresh = startsAfresh(state, inputs);
  if (!newTarget && !afresh && inputs.isOpen === state.isOpen) return state;
  const restart = afresh || (newTarget && inputs.targetSec !== null);
  return { ...inputs, mode: restart ? startMode(inputs) : state.mode };
}

export function reduceFollow(state: FollowState, event: FollowEvent): FollowState {
  switch (event.type) {
    case 'inputs':
      return takeInputs(state, event.inputs);
    case 'drag':
      return state.isOpen && state.mode === 'following' ? { ...state, mode: 'browsing' } : state;
    case 'follow':
      return state.mode === 'following' ? state : { ...state, mode: 'following' };
  }
}

export interface FollowView {
  autoScroll: boolean;
  showBackToNow: boolean;
}

/**
 * A screen reader moves the screen itself, so it gets the button instead of scrolling. `null`
 * is not known yet: nothing moves until it is.
 */
export function followView(
  state: FollowState,
  now: { activeIndex: number; searching: boolean; screenReader: boolean | null }
): FollowView {
  if (!state.isOpen || now.activeIndex < 0 || now.searching || now.screenReader === null) {
    return { autoScroll: false, showBackToNow: false };
  }
  const autoScroll = state.mode === 'following' && !now.screenReader;
  return { autoScroll, showBackToNow: !autoScroll };
}

/**
 * Which Archive shows are open. A small Archive opens every show; a large one starts closed
 * so the list of shows fits on screen. "Collapse All" / "Expand All" set a new default and
 * forget single-show choices. Zero React Native / Expo imports.
 */

/** Archives up to this many episodes open every show by default. */
export const EXPAND_ALL_MAX_EPISODES = 30;

export interface ShowExpansion {
  readonly expandedByDefault: boolean;
  /** Shows the listener opened or closed against the default. */
  readonly flipped: ReadonlySet<string>;
}

export function allShows(expanded: boolean): ShowExpansion {
  return { expandedByDefault: expanded, flipped: new Set() };
}

export function initialShowExpansion(totalEpisodes: number): ShowExpansion {
  return allShows(totalEpisodes <= EXPAND_ALL_MAX_EPISODES);
}

export function isShowExpanded(state: ShowExpansion, key: string): boolean {
  return state.flipped.has(key) ? !state.expandedByDefault : state.expandedByDefault;
}

export function toggleShow(state: ShowExpansion, key: string): ShowExpansion {
  const flipped = new Set(state.flipped);
  if (flipped.has(key)) flipped.delete(key);
  else flipped.add(key);
  return { expandedByDefault: state.expandedByDefault, flipped };
}

export function expandShow(state: ShowExpansion, key: string): ShowExpansion {
  return isShowExpanded(state, key) ? state : toggleShow(state, key);
}

/** "Collapse All" while any listed show is open, else "Expand All". */
export function anyShowExpanded(state: ShowExpansion, keys: readonly string[]): boolean {
  return keys.some((key) => isShowExpanded(state, key));
}

/**
 * Podcast priority levels: Top, High, Medium High, Medium, Normal, Low and Last.
 *
 * A show's level is stored in `settings.priority` as a number from 1 (Top) to 7 (Last).
 * Lower still means higher priority, so peers on older versions sort these values the
 * same way. Older builds stored other numbers (100 by default, 10, 20, 30… from automatic
 * ordering, 25/50/200 from the old picker). Every such number reads as Normal, so stored
 * shows need no migration. Every priority sort goes through `priorityRank` for that reason.
 *
 * ZERO React Native / Expo imports so it compiles and tests under `node --test`.
 */

import type { Podcast, PodcastOverrideSettings } from '../../models/types';

export type PodcastPriorityLevel =
  | 'top'
  | 'high'
  | 'medium_high'
  | 'medium'
  | 'normal'
  | 'low'
  | 'last';

export interface PriorityLevelInfo {
  level: PodcastPriorityLevel;
  label: string;
  value: number;
}

/** Ordered from Top to Last; `value` is what `settings.priority` stores. */
export const PRIORITY_LEVELS: readonly PriorityLevelInfo[] = [
  { level: 'top', label: 'Top', value: 1 },
  { level: 'high', label: 'High', value: 2 },
  { level: 'medium_high', label: 'Medium High', value: 3 },
  { level: 'medium', label: 'Medium', value: 4 },
  { level: 'normal', label: 'Normal', value: 5 },
  { level: 'low', label: 'Low', value: 6 },
  { level: 'last', label: 'Last', value: 7 },
];

/** A step toward Top (raise) or toward Last (lower). */
export type PriorityStep = -1 | 1;
export const RAISE_PRIORITY: PriorityStep = -1;
export const LOWER_PRIORITY: PriorityStep = 1;

const LEVEL_BY_VALUE = new Map(PRIORITY_LEVELS.map((info) => [info.value, info.level]));
const INDEX_BY_LEVEL = new Map(PRIORITY_LEVELS.map((info, index) => [info.level, index]));

export const DEFAULT_PRIORITY_LEVEL: PodcastPriorityLevel = 'normal';
const DEFAULT_INDEX = INDEX_BY_LEVEL.get(DEFAULT_PRIORITY_LEVEL) ?? 0;
/** 5: what new shows store, and what every unknown stored number sorts as. */
export const DEFAULT_PRIORITY_VALUE = PRIORITY_LEVELS[DEFAULT_INDEX].value;

/** Unknown levels (a bad sync payload) count as Normal. */
function levelIndex(level: PodcastPriorityLevel): number {
  return INDEX_BY_LEVEL.get(level) ?? DEFAULT_INDEX;
}

function levelInfo(level: PodcastPriorityLevel): PriorityLevelInfo {
  return PRIORITY_LEVELS[levelIndex(level)];
}

/** The level a stored number means. Anything but 1–7 is Normal (see the file comment). */
export function priorityLevelOf(raw: number | null | undefined): PodcastPriorityLevel {
  if (raw === undefined || raw === null) return DEFAULT_PRIORITY_LEVEL;
  return LEVEL_BY_VALUE.get(raw) ?? DEFAULT_PRIORITY_LEVEL;
}

export function priorityValueOf(level: PodcastPriorityLevel): number {
  return levelInfo(level).value;
}

export function priorityLabelOf(level: PodcastPriorityLevel): string {
  return levelInfo(level).label;
}

type PrioritySource =
  | Pick<PodcastOverrideSettings, 'priority'>
  | { settings: Pick<PodcastOverrideSettings, 'priority'> };

/** Sort key from 1 (Top) to 7 (Last) for a show or its settings; a missing show is Normal. */
export function priorityRank(source: PrioritySource | undefined): number {
  if (!source) return DEFAULT_PRIORITY_VALUE;
  const raw = 'settings' in source ? source.settings?.priority : source.priority;
  return priorityValueOf(priorityLevelOf(raw));
}

/** One level toward Top (`RAISE_PRIORITY`) or Last (`LOWER_PRIORITY`), held at both ends. */
export function stepPriority(
  level: PodcastPriorityLevel,
  step: PriorityStep
): PodcastPriorityLevel {
  const next = Math.min(PRIORITY_LEVELS.length - 1, Math.max(0, levelIndex(level) + step));
  return PRIORITY_LEVELS[next].level;
}

/** Podcasts tab Priority sort: Top first, then title A–Z within a level. */
export function comparePodcastsByPriority(
  a: Pick<Podcast, 'settings' | 'title'>,
  b: Pick<Podcast, 'settings' | 'title'>
): number {
  return priorityRank(a) - priorityRank(b) || a.title.localeCompare(b.title);
}

/** VoiceOver / TalkBack label for a raise or lower button, naming the level it moves to. */
export function priorityStepLabel(
  title: string,
  level: PodcastPriorityLevel,
  step: PriorityStep
): string {
  const verb = step === RAISE_PRIORITY ? 'Raise' : 'Lower';
  const next = stepPriority(level, step);
  if (next === level) return `${verb} ${title}`;
  return `${verb} ${title} to ${priorityLabelOf(next)}`;
}

/** A priority-only edit changes no playback rule, so the player is left alone. */
export function isPriorityOnlyPatch(patch: Partial<PodcastOverrideSettings>): boolean {
  const keys = Object.keys(patch);
  return keys.length > 0 && keys.every((key) => key === 'priority');
}

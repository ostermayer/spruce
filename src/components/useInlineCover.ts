import { useEffect, useSyncExternalStore } from 'react';
import { Alert, AlertButton, AlertOptions } from 'react-native';
import {
  coverInlinePlayer,
  inlineCoverCount,
  subscribeInlineCovers,
} from '../engine/playback/inlineCovers';

const anyCover = () => inlineCoverCount() > 0;

/** True while something the player cannot see covers it (`inlineCovers.ts`). */
export function useInlineCovered(): boolean {
  return useSyncExternalStore(subscribeInlineCovers, anyCover, anyCover);
}

/** Covers the player while `active` (a picker, a sheet over another sheet). */
export function useInlineCover(active: boolean): void {
  useEffect(() => (active ? coverInlinePlayer() : undefined), [active]);
}

/**
 * `Alert.alert` for the player screen: the dialog covers the player until a button closes it,
 * so a YouTube video playing inline pauses under it. Returns the cover's release, for a caller
 * that settles the dialog another way (Android can drop it without a callback).
 */
export function alertOverPlayer(
  title: string,
  message?: string,
  buttons?: AlertButton[],
  options?: AlertOptions
): () => void {
  const release = coverInlinePlayer();
  const shown = buttons && buttons.length > 0 ? buttons : [{ text: 'OK' }];
  Alert.alert(
    title,
    message,
    shown.map((button) => ({
      ...button,
      onPress: (value?: string) => {
        release();
        button.onPress?.(value);
      },
    })),
    {
      ...options,
      onDismiss: () => {
        release();
        options?.onDismiss?.();
      },
    }
  );
  return release;
}

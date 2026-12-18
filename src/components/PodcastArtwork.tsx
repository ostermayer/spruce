import React, { useEffect, useMemo, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { UnscaledText } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { PineLogo } from './PineLogo';
import { PineTheme } from '../theme/theme';
import { usePineStore } from '../store/usePineStore';
import { secureImageUrl } from '../engine/utils/artwork';

// Tracks which URLs have already executed a single `cache: 'reload'` pass for a given
// `artworkCacheEpoch` so refreshing artwork busts iOS NSURLCache ONCE per image without
// permanently disabling image caching during subsequent FlatList scrolling.
const reloadedEpochByUrl = new Map<string, number>();
const MAX_TRACKED_URLS = 500;

function markUrlReloadedForEpoch(url: string, epoch: number): void {
  if (reloadedEpochByUrl.size >= MAX_TRACKED_URLS) {
    reloadedEpochByUrl.clear();
  }
  reloadedEpochByUrl.set(url, epoch);
}

interface PodcastArtworkProps {
  uri?: string;
  fallbackUri?: string;
  title?: string;
  size: number;
  radius?: number;
  theme: PineTheme;
  isImportedMedia?: boolean;
  isVideo?: boolean;
}

/**
 * Always-fresh Podcast & Episode Artwork component:
 *  - Automatically falls back from episode artwork (`uri`) to podcast cover art (`fallbackUri`)
 *    if an episode image fails or 404s.
 *  - Responds to `artworkCacheEpoch` with a single `cache: 'reload'` fetch per URL per epoch
 *    (updating OS image cache without mutating signed S3/CloudFront/Patreon query strings
 *    and keeping normal scrolling fully cached!).
 */
export const PodcastArtwork = React.memo(function PodcastArtwork({
  uri,
  fallbackUri,
  title,
  size,
  radius = 8,
  theme,
  isImportedMedia,
  isVideo,
}: PodcastArtworkProps) {
  const artworkCacheEpoch = usePineStore((s) => s.artworkCacheEpoch);
  const [primaryFailed, setPrimaryFailed] = useState(false);
  const [fallbackFailed, setFallbackFailed] = useState(false);

  // Over https: iOS refuses a plain http picture, also one saved before feeds were read that way.
  const cleanUri = secureImageUrl(uri) || undefined;
  const cleanFallbackUri = secureImageUrl(fallbackUri) || undefined;

  // Reset latched error whenever artwork URLs or global artwork refresh epoch changes
  useEffect(() => {
    setPrimaryFailed(false);
    setFallbackFailed(false);
  }, [cleanUri, cleanFallbackUri, artworkCacheEpoch]);

  const effectiveUri =
    cleanUri && !primaryFailed
      ? cleanUri
      : cleanFallbackUri && cleanFallbackUri !== cleanUri && !fallbackFailed
        ? cleanFallbackUri
        : undefined;

  const shouldBypassCacheOnce = useMemo(() => {
    if (!effectiveUri || artworkCacheEpoch <= 0) return false;
    return reloadedEpochByUrl.get(effectiveUri) !== artworkCacheEpoch;
  }, [effectiveUri, artworkCacheEpoch]);

  const imageSource = useMemo(
    () =>
      effectiveUri
        ? {
            uri: effectiveUri,
            cache: shouldBypassCacheOnce ? ('reload' as const) : ('default' as const),
          }
        : undefined,
    [effectiveUri, shouldBypassCacheOnce]
  );

  const imageStyle = useMemo(
    () => ({ width: size, height: size, borderRadius: radius }),
    [size, radius]
  );

  const initial = (Array.from(title?.trim() ?? '')[0] ?? 'P').toUpperCase();

  return (
    <View
      style={[
        styles.container,
        {
          width: size,
          height: size,
          borderRadius: radius,
          backgroundColor: theme.colors.artworkPlaceholder,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {effectiveUri && imageSource ? (
        <Image
          key={`${effectiveUri}::${artworkCacheEpoch}`}
          source={imageSource}
          style={imageStyle}
          onLoad={() => {
            if (artworkCacheEpoch > 0) {
              markUrlReloadedForEpoch(effectiveUri, artworkCacheEpoch);
            }
          }}
          onError={() => {
            if (effectiveUri === cleanUri) {
              setPrimaryFailed(true);
            } else {
              setFallbackFailed(true);
            }
          }}
          resizeMode="cover"
          resizeMethod="resize"
          fadeDuration={0}
        />
      ) : isImportedMedia ? (
        <View style={styles.fallbackCenter}>
          <Ionicons
            name="folder-open-outline"
            size={Math.round(size * 0.44)}
            color={theme.colors.text}
          />
        </View>
      ) : size >= 80 ? (
        <View style={styles.fallbackCenter}>
          <PineLogo
            size={Math.round(size * 0.68)}
            withBackground={false}
            strokeColor={theme.colors.text}
          />
        </View>
      ) : (
        <View style={styles.fallbackCenter}>
          {/* Part of the artwork, sized to its box like an icon: Text Size leaves it alone, and
              the phone's text size applies as it always did. */}
          <UnscaledText
            style={[
              styles.initialText,
              {
                color: theme.colors.text,
                fontSize: Math.max(14, Math.round(size * 0.42)),
              },
            ]}
          >
            {initial}
          </UnscaledText>
        </View>
      )}

      {isVideo ? (
        <View style={[styles.videoTag, { backgroundColor: 'rgba(20, 20, 22, 0.85)' }]}>
          <Ionicons name="videocam" size={11} color="#FFFFFF" />
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  fallbackCenter: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  initialText: {
    fontWeight: '700',
  },
  videoTag: {
    position: 'absolute',
    right: 3,
    bottom: 3,
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 4,
  },
});

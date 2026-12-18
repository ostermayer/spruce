import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Linking, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { TextArea, useChromeAppFactor } from '../theme/textSizeContext';
import { WebView, WebViewMessageEvent, WebViewProps } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import { InlineVideoSession } from '../engine/playback/inlineYoutube';
import {
  buildYoutubeEmbedHtml,
  INLINE_PLAYER_ORIGIN,
  inlineNavigation,
  inlinePlayerCommand,
  makeInlineNonce,
  parseInlinePlayerMessage,
} from '../engine/playback/inlineYoutubePage';
import { ScrubChapterChannel } from '../engine/playback/chapterMarkers';
import { VideoFrame, videoNoticeRowHeight } from '../engine/playback/playerTabs';
import { PlayerPalette } from '../theme/playerPalette';

// The package types its class as `WebView<P = undefined>`, whose props TypeScript reads as none.
const EmbedWebView = WebView as unknown as new (props: WebViewProps) => WebView<object>;

interface InlineYoutubeStageProps {
  session: InlineVideoSession;
  videoId: string;
  startSec: number;
  /** The player's toast, shown below the video: nothing may cover YouTube's player. */
  notice: string | null;
  /** Optional episode + scrub channel so dragging the scrubber previews chapters below the video. */
  episodeId?: string;
  scrubChapterChannel?: ScrubChapterChannel;
  /** The frame that fits the stage (`videoFrameSize`); null until it is measured. */
  frame: VideoFrame | null;
  palette: PlayerPalette;
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_SCRUB_STATE = Object.freeze({ episodeId: '', title: null as string | null });
const GET_EMPTY_SCRUB_STATE = () => EMPTY_SCRUB_STATE;

/**
 * YouTube's own embedded player inline in the player's Video tab, in place of a feed video's
 * stage: YouTube's controls, branding and ads as YouTube shows them, nothing drawn over it, no
 * picture in picture (YouTube's audio never plays without its player on screen). Below it, the
 * same "Audio Only" chip a feed video has, and under it the player's toasts ("Switched to
 * Video"), which elsewhere sit over the stage. Leaving the tab hands back to the podcast. A link
 * YouTube's player opens (its logo, the title) opens in YouTube, with the podcast at the
 * video's time.
 */
export const InlineYoutubeStage = React.memo(function InlineYoutubeStage({
  session,
  videoId,
  startSec,
  notice,
  episodeId,
  scrubChapterChannel,
  frame,
  palette,
}: InlineYoutubeStageProps) {
  const webViewRef = useRef<WebView<object> | null>(null);
  // One secret per mounted player: a message without it (an ad's frame) is ignored.
  const [nonce] = useState(makeInlineNonce);
  // Built once per video: a new start second while it plays must not reload the player.
  const html = useMemo(() => buildYoutubeEmbedHtml({ videoId, startSec, nonce }), [videoId, nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    session.attach({
      play: () => webViewRef.current?.injectJavaScript(inlinePlayerCommand('play')),
      pause: () => webViewRef.current?.injectJavaScript(inlinePlayerCommand('pause')),
      seekTo: (videoSec) => webViewRef.current?.injectJavaScript(inlinePlayerCommand('seek', videoSec)),
    });
    return () => {
      session.backToAudio('leave').catch(() => {});
      session.attach(null);
    };
  }, [session]);

  // VoiceOver hears the toast, as it would over the stage.
  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  // A web page YouTube's player links to opens outside Spruce, with the podcast at the video's
  // time; the embed page and YouTube's frames load in place; other schemes open nowhere.
  const routeNavigation = (url: string, isTopFrame: boolean | undefined, newWindow = false): boolean => {
    const action = inlineNavigation({ url, isTopFrame, newWindow });
    if (action === 'open_outside') {
      session.backToAudio('handoff').catch(() => {});
      Linking.openURL(url).catch(() => {});
    }
    return action === 'load';
  };

  return (
    <View style={[styles.outer, frame ? { width: frame.width } : null]}>
      <View style={[styles.wrap, frame ? { width: frame.width, height: frame.height } : null]}>
        <EmbedWebView
          ref={webViewRef}
          source={{ html, baseUrl: INLINE_PLAYER_ORIGIN }}
          style={styles.video}
          // Every address reaches `routeNavigation`: the web view's own list would open other
          // schemes outside Spruce itself, without the handback.
          originWhitelist={['*']}
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          allowsPictureInPictureMediaPlayback={false}
          allowsFullscreenVideo
          incognito
          scrollEnabled={false}
          bounces={false}
          setSupportMultipleWindows
          javaScriptCanOpenWindowsAutomatically={false}
          onMessage={(event: WebViewMessageEvent) => session.handle(parseInlinePlayerMessage(event.nativeEvent.data, nonce))}
          onShouldStartLoadWithRequest={(request) =>
            routeNavigation(request.url, (request as { isTopFrame?: boolean }).isTopFrame)
          }
          onOpenWindow={(event) => {
            routeNavigation(event.nativeEvent.targetUrl, true, true);
          }}
          onError={() => session.pageFailed().catch(() => {})}
          onContentProcessDidTerminate={() => session.pageFailed().catch(() => {})}
          onRenderProcessGone={() => session.pageFailed().catch(() => {})}
          accessibilityLabel="YouTube video"
        />
      </View>

      <View style={styles.controlsBar}>
        <TouchableOpacity
          onPress={() => session.backToAudio('user').catch(() => {})}
          style={[
            styles.ctrlChip,
            { backgroundColor: palette.bannerBg, borderColor: palette.accentOnBanner },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Switch to Audio Stream"
        >
          <Ionicons name="headset-outline" size={15} color={palette.accentOnBanner} />
          <Text chrome style={[styles.ctrlLabel, { color: palette.text }]}>Audio Only</Text>
        </TouchableOpacity>
      </View>
      {/* Its height is kept when empty, so a toast or scrub chapter preview never moves the video. */}
      <InlineYoutubeNoticeRow
        notice={notice}
        episodeId={episodeId}
        scrubChapterChannel={scrubChapterChannel}
        palette={palette}
      />
    </View>
  );
});

/**
 * Isolated below-video notice row: subscribes to `scrubChapterChannel` so scrubbing chapters
 * during inline YouTube previews the chapter title below the video without covering the WebView,
 * without re-rendering `InlineYoutubeStage`/`EmbedWebView`, and without duplicating VoiceOver
 * announcements (the scrubber's own value text already speaks the chapter).
 */
const InlineYoutubeNoticeRow = React.memo(function InlineYoutubeNoticeRow({
  notice,
  episodeId,
  scrubChapterChannel,
  palette,
}: {
  notice: string | null;
  episodeId?: string;
  scrubChapterChannel?: ScrubChapterChannel;
  palette: PlayerPalette;
}) {
  const scrubState = useSyncExternalStore(
    scrubChapterChannel ? scrubChapterChannel.subscribe : NOOP_SUBSCRIBE,
    scrubChapterChannel ? scrubChapterChannel.getSnapshot : GET_EMPTY_SCRUB_STATE,
    scrubChapterChannel ? scrubChapterChannel.getSnapshot : GET_EMPTY_SCRUB_STATE
  );
  const scrubTitle =
    episodeId && scrubState.episodeId === episodeId ? scrubState.title : null;
  // The row keeps one height, empty or not (`videoFrameSize` counts on it), grown by the app's
  // part of the toast's and the chapter preview's chrome size: 32 pt at 100%, as before.
  const rowHeight = videoNoticeRowHeight(
    Math.max(useChromeAppFactor('menus'), useChromeAppFactor('chapters'))
  );

  return (
    <View
      style={[styles.noticeRow, { height: rowHeight }]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {scrubTitle ? (
        <View
          style={[
            styles.scrubChapterBox,
            {
              backgroundColor: palette.floatingPillBg,
              borderColor: palette.floatingPillBorder,
            },
          ]}
        >
          <TextArea area="chapters">
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              chrome
              style={[styles.scrubChapterText, { color: palette.text }]}
            >
              {scrubTitle}
            </Text>
          </TextArea>
        </View>
      ) : notice ? (
        <View style={[styles.noticeBox, { backgroundColor: palette.hudBg }]}>
          <Text
            numberOfLines={1}
            chrome
            style={[styles.noticeText, { color: palette.hudText }]}
          >
            {notice}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  outer: {
    width: '100%',
  },
  wrap: {
    width: '100%',
    aspectRatio: 16 / 9,
    // YouTube's embed terms: a player at least 200 x 200 points.
    minHeight: 200,
    backgroundColor: '#000000',
    borderRadius: 10,
    overflow: 'hidden',
  },
  video: {
    flex: 1,
    backgroundColor: '#000000',
  },
  controlsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 10,
  },
  ctrlChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ctrlLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  noticeRow: {
    marginTop: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noticeBox: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 14,
  },
  noticeText: {
    fontSize: 14,
    fontWeight: '600',
  },
  scrubChapterBox: {
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scrubChapterText: {
    fontSize: 12.5,
    fontWeight: '600',
    textAlign: 'center',
  },
});

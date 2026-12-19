import React from "react";
import {
  Linking,
  StyleSheet,
  TouchableOpacity,
  View,
} from "react-native";
import { Text } from "./ScaledText";
import { VideoFrame } from "../engine/playback/playerTabs";
import { PlayerPalette } from "../theme/playerPalette";
import {
  YOUTUBE_NOTICE_AGREE,
  YOUTUBE_NOTICE_DECLINE,
  YOUTUBE_NOTICE_OUTSIDE,
  YOUTUBE_NOTICE_TEXT,
  YOUTUBE_NOTICE_TITLE,
  YOUTUBE_TERMS_LINKS,
} from "../engine/playback/youtubeTerms";

interface YoutubeNoticeCardProps {
  palette: PlayerPalette;
  frame: VideoFrame | null;
  onAgree: () => void;
  onClose: () => void;
  /** On decline: the video in YouTube's own app or site, outside Spruce. */
  onWatchOutside: () => void;
}

/**
 * Before the first YouTube video loads inline: videos play through YouTube, whose terms and
 * Google's privacy policy apply with Spruce's own, as an affirmative choice. Nothing loads from
 * YouTube until Agree; Not Now keeps the podcast, and the video can still open in YouTube.
 */
export function YoutubeNoticeCard({
  palette,
  frame,
  onAgree,
  onClose,
  onWatchOutside,
}: YoutubeNoticeCardProps) {
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.headerBg, borderColor: palette.divider },
        frame ? { width: frame.width, minHeight: frame.height } : null,
      ]}
    >
      <Text accessibilityRole="header" style={[styles.title, { color: palette.text }]}>
        {YOUTUBE_NOTICE_TITLE}
      </Text>
      <Text style={[styles.text, { color: palette.textMuted }]}>{YOUTUBE_NOTICE_TEXT}</Text>
      <View style={styles.links}>
        {YOUTUBE_TERMS_LINKS.map((link) => (
          <Text
            key={link.url}
            accessibilityRole="link"
            accessibilityLabel={`${link.label}, opens in your browser`}
            onPress={() => Linking.openURL(link.url).catch(() => {})}
            style={[styles.link, { color: palette.accent }]}
          >
            {link.label}
          </Text>
        ))}
      </View>
      <View style={styles.buttons}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={YOUTUBE_NOTICE_DECLINE}
          accessibilityHint="Keeps the podcast. Nothing loads from YouTube."
          onPress={onClose}
          style={[styles.secondary, { backgroundColor: palette.bannerBg }]}
        >
          <Text chrome style={[styles.secondaryText, { color: palette.text }]}>
            {YOUTUBE_NOTICE_DECLINE}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={YOUTUBE_NOTICE_AGREE}
          accessibilityHint="Agrees to these terms and plays the video here."
          onPress={onAgree}
          style={[styles.primary, { backgroundColor: palette.accent }]}
        >
          <Text chrome style={[styles.primaryText, { color: palette.accentText }]}>
            {YOUTUBE_NOTICE_AGREE}
          </Text>
        </TouchableOpacity>
      </View>
      <Text
        accessibilityRole="link"
        accessibilityLabel={`${YOUTUBE_NOTICE_OUTSIDE}, opens the YouTube app or site`}
        onPress={onWatchOutside}
        style={[styles.outside, { color: palette.accent }]}
      >
        {YOUTUBE_NOTICE_OUTSIDE}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    width: "100%",
    padding: 16,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
    justifyContent: "center",
  },
  title: {
    fontSize: 17,
    fontWeight: "600",
  },
  text: {
    fontSize: 14,
    lineHeight: 19,
  },
  links: {
    gap: 6,
  },
  link: {
    fontSize: 14,
    fontWeight: "600",
  },
  // Wraps: at large text both choices stay inside the card, Not Now included.
  buttons: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 4,
  },
  secondary: {
    flexShrink: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
  },
  secondaryText: {
    fontSize: 15,
    fontWeight: "600",
  },
  primary: {
    flexShrink: 1,
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 16,
  },
  primaryText: {
    fontSize: 15,
    fontWeight: "600",
  },
  outside: {
    fontSize: 13,
    fontWeight: "500",
    textAlign: "right",
  },
});

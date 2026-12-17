import React from "react";
import {
  Linking,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { VideoFrame } from "../engine/playback/playerTabs";
import {
  YOUTUBE_NOTICE_AGREE,
  YOUTUBE_NOTICE_DECLINE,
  YOUTUBE_NOTICE_OUTSIDE,
  YOUTUBE_NOTICE_TEXT,
  YOUTUBE_NOTICE_TITLE,
  YOUTUBE_TERMS_LINKS,
} from "../engine/playback/youtubeTerms";

interface YoutubeNoticeCardProps {
  accent: string;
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
  accent,
  frame,
  onAgree,
  onClose,
  onWatchOutside,
}: YoutubeNoticeCardProps) {
  return (
    <View
      style={[
        styles.card,
        frame ? { width: frame.width, minHeight: frame.height } : null,
      ]}
    >
      <Text accessibilityRole="header" style={styles.title}>
        {YOUTUBE_NOTICE_TITLE}
      </Text>
      <Text style={styles.text}>{YOUTUBE_NOTICE_TEXT}</Text>
      <View style={styles.links}>
        {YOUTUBE_TERMS_LINKS.map((link) => (
          <Text
            key={link.url}
            accessibilityRole="link"
            accessibilityLabel={`${link.label}, opens in your browser`}
            onPress={() => Linking.openURL(link.url).catch(() => {})}
            style={[styles.link, { color: accent }]}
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
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>{YOUTUBE_NOTICE_DECLINE}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={YOUTUBE_NOTICE_AGREE}
          accessibilityHint="Agrees to these terms and plays the video here."
          onPress={onAgree}
          style={[styles.primary, { backgroundColor: accent }]}
        >
          <Text style={styles.primaryText}>{YOUTUBE_NOTICE_AGREE}</Text>
        </TouchableOpacity>
      </View>
      <Text
        accessibilityRole="link"
        accessibilityLabel={`${YOUTUBE_NOTICE_OUTSIDE}, opens the YouTube app or site`}
        onPress={onWatchOutside}
        style={[styles.outside, { color: accent }]}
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
    backgroundColor: "rgba(255,255,255,0.08)",
    gap: 10,
    justifyContent: "center",
  },
  title: {
    color: "#F5F5F7",
    fontSize: 17,
    fontWeight: "600",
  },
  text: {
    color: "#D1D1D6",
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
  buttons: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 4,
  },
  secondary: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: "rgba(255,255,255,0.12)",
  },
  secondaryText: {
    color: "#F5F5F7",
    fontSize: 15,
    fontWeight: "600",
  },
  primary: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 16,
  },
  primaryText: {
    color: "#111113",
    fontSize: 15,
    fontWeight: "600",
  },
  outside: {
    fontSize: 13,
    fontWeight: "500",
    textAlign: "right",
  },
});

import { Ionicons } from '@expo/vector-icons';

/**
 * Makes every Ionicons glyph decorative. A font icon is a private-use character, so
 * VoiceOver and TalkBack read it as noise, and iOS appends it to the merged label of the
 * button around it. Hidden glyphs drop out of that label (RN skips subviews with
 * `accessibilityElementsHidden`). Icon-only buttons must carry their own accessibilityLabel.
 *
 * Ionicons is a class component, so React 19 still applies its defaultProps; a prop set at
 * the call site overrides this default. Import once, before the first screen renders.
 */
Ionicons.defaultProps = {
  ...Ionicons.defaultProps,
  accessibilityElementsHidden: true,
  importantForAccessibility: 'no-hide-descendants',
};

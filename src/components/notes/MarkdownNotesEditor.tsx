import React from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { PineTheme } from '../../theme/theme';

export interface MarkdownNotesEditorProps {
  markdown: string;
  onChange: (md: string) => void;
  onBlur?: () => void;
  theme: PineTheme;
}

/** Plain Markdown editor using the native system font (never monospace). */
export function MarkdownNotesEditor({
  markdown,
  onChange,
  onBlur,
  theme,
}: MarkdownNotesEditorProps) {
  return (
    <View style={[styles.wrap, { backgroundColor: theme.colors.background }]}>
      <TextInput
        value={markdown}
        onChangeText={onChange}
        onBlur={onBlur}
        multiline
        textAlignVertical="top"
        placeholder="Add your own notes…"
        placeholderTextColor={theme.colors.textTertiary}
        accessibilityLabel="My Notes Markdown editor"
        scrollEnabled
        style={[styles.input, { color: theme.colors.text }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  input: {
    flex: 1,
    fontSize: 16,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 32,
  },
});

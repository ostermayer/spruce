import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../../../store/usePineStore';
import { usePineTheme } from '../../../theme/theme';
import { NotesEditorMode, usePineNotesStore } from '../../../engine/notes/notesService';
import { safeDecodeParam } from '../../../engine/utils/formatters';
import { hapticSelection } from '../../../engine/utils/haptics';
import { horizontalSafePadding } from '../../../components/layoutMath';
import { MarkdownNotesEditor } from '../../../components/notes/MarkdownNotesEditor';
import RichNotesEditor from '../../../components/notes/RichNotesEditor';
import {
  canRoundTripInRichEditor,
  RICH_TEXT_UNSUPPORTED_MESSAGE,
} from '../../../components/notes/richMarkdownCheck';

const AUTOSAVE_DEBOUNCE_MS = 800;

function singleParam(raw: string | string[] | undefined): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  return safeDecodeParam(first);
}

/**
 * My Notes editor modal for any episode (with or without Spruce notes).
 * Supports Rich Text (TipTap DOM component) and Markdown over one shared Markdown string,
 * with debounced autosave + immediate flush on blur, background, Done, and unmount.
 */
export default function EditPersonalNotesScreen() {
  const params = useLocalSearchParams<{
    id?: string | string[];
    podcastTitle?: string | string[];
    episodeTitle?: string | string[];
    feedUrl?: string | string[];
    artworkUrl?: string | string[];
    publishedAt?: string | string[];
    episodeId?: string | string[];
    podcastId?: string | string[];
  }>();
  const episodeKey = singleParam(params.id);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();

  const settings = usePineStore((s) => s.settings);
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const theme = usePineTheme(settings.theme);

  const initialized = usePineNotesStore((s) => s.initialized);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const preferences = usePineNotesStore((s) => s.preferences);
  const storedNote = usePineNotesStore((s) => s.notesByKey[episodeKey]);
  const storedPersonal = usePineNotesStore((s) => s.personalNotes[episodeKey]);
  const savePersonalNote = usePineNotesStore((s) => s.savePersonalNote);

  useEffect(() => {
    if (!initialized) {
      initializeNotes().catch(() => {});
    }
  }, [initialized, initializeNotes]);

  const metadata = useMemo(() => {
    const paramEpId = singleParam(params.episodeId) || storedNote?.episodeId || storedPersonal?.episodeId;
    const paramPodId = singleParam(params.podcastId) || storedNote?.podcastId || storedPersonal?.podcastId;
    const libEp = paramEpId ? episodes.find((e) => e.id === paramEpId) : undefined;
    const libPod =
      (paramPodId ? podcasts.find((p) => p.id === paramPodId) : undefined) ??
      (libEp ? podcasts.find((p) => p.id === libEp.podcastId) : undefined);
    const paramPub = Number(singleParam(params.publishedAt));
    return {
      podcastTitle:
        singleParam(params.podcastTitle) ||
        storedPersonal?.podcastTitle ||
        storedNote?.podcastTitle ||
        libPod?.title ||
        'Unknown show',
      episodeTitle:
        singleParam(params.episodeTitle) ||
        storedPersonal?.episodeTitle ||
        storedNote?.episodeTitle ||
        libEp?.title ||
        'Untitled Episode',
      feedUrl:
        singleParam(params.feedUrl) ||
        storedPersonal?.feedUrl ||
        storedNote?.feedUrl ||
        libPod?.feedUrl ||
        undefined,
      artworkUrl:
        singleParam(params.artworkUrl) ||
        storedPersonal?.artworkUrl ||
        storedNote?.artworkUrl ||
        libEp?.artworkUrl ||
        libPod?.artworkUrl ||
        undefined,
      publishedAt:
        (Number.isFinite(paramPub) && paramPub > 0 ? paramPub : 0) ||
        storedPersonal?.publishedAt ||
        storedNote?.publishedAt ||
        libEp?.pubDate ||
        0,
      episodeId: paramEpId || libEp?.id || undefined,
      podcastId: paramPodId || libPod?.id || undefined,
    };
  }, [params, storedNote, storedPersonal, episodes, podcasts]);

  const initialMarkdown = storedPersonal?.markdown ?? '';
  const initialMode: NotesEditorMode =
    preferences.editorMode === 'rich' && !canRoundTripInRichEditor(initialMarkdown)
      ? 'markdown'
      : preferences.editorMode;

  const [mode, setMode] = useState<NotesEditorMode>(initialMode);
  const [draft, setDraft] = useState(initialMarkdown);
  const [richKey, setRichKey] = useState(0);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');

  const draftRef = useRef(draft);
  const lastSavedRef = useRef(initialMarkdown);
  const metadataRef = useRef(metadata);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    metadataRef.current = metadata;
  }, [metadata]);

  const flushSave = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!episodeKey) return;
    const current = draftRef.current;
    if (current === lastSavedRef.current) return;
    lastSavedRef.current = current;
    setSaveStatus('saving');
    try {
      await savePersonalNote({
        episodeKey,
        markdown: current,
        ...metadataRef.current,
      });
      setSaveStatus('saved');
    } catch {
      lastSavedRef.current = '';
      setSaveStatus('idle');
    }
  }, [episodeKey, savePersonalNote]);

  const handleDraftChange = useCallback(
    (next: string) => {
      draftRef.current = next;
      setDraft(next);
      setSaveStatus('idle');
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        flushSave().catch(() => {});
      }, AUTOSAVE_DEBOUNCE_MS);
    },
    [flushSave]
  );

  // Flush whenever the app backgrounds or becomes inactive so kills never lose typing.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        flushSave().catch(() => {});
      }
    });
    return () => {
      sub.remove();
      flushSave().catch(() => {});
    };
  }, [flushSave]);

  const handleSwitchMode = useCallback(
    (next: NotesEditorMode) => {
      if (next === mode) return;
      if (next === 'rich' && !canRoundTripInRichEditor(draftRef.current)) {
        Alert.alert('Rich Text Unavailable', RICH_TEXT_UNSUPPORTED_MESSAGE);
        return;
      }
      hapticSelection();
      flushSave().catch(() => {});
      if (next === 'rich') setRichKey((k) => k + 1);
      setMode(next);
    },
    [mode, flushSave]
  );

  const handleDone = useCallback(() => {
    flushSave()
      .catch(() => {})
      .finally(() => {
        if (router.canGoBack()) router.back();
        else router.replace('/(tabs)/notes');
      });
  }, [flushSave]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'My Notes',
      headerRight: () => (
        <TouchableOpacity
          onPress={handleDone}
          accessibilityRole="button"
          accessibilityLabel="Done editing notes"
          style={styles.doneBtn}
        >
          <Text style={[styles.doneText, { color: theme.colors.accent }]}>Done</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, handleDone, theme.colors.accent]);

  const handleRichChange = useCallback(
    async (md: string) => {
      handleDraftChange(md);
    },
    [handleDraftChange]
  );

  const handleRichBlur = useCallback(async () => {
    await flushSave();
  }, [flushSave]);

  return (
    <KeyboardAvoidingView
      style={[
        styles.root,
        { backgroundColor: theme.colors.background },
        horizontalSafePadding(insets),
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 92 : 0}
    >
      {/* Top bar: episode title + Rich Text / Markdown mode toggle */}
      <View
        style={[
          styles.subHeader,
          {
            backgroundColor: theme.colors.surfaceElevated,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
        <View style={styles.titleRow}>
          <Text numberOfLines={1} style={[styles.epTitle, { color: theme.colors.text }]}>
            {metadata.episodeTitle}
          </Text>
          {saveStatus !== 'idle' ? (
            <Text style={[styles.statusText, { color: theme.colors.textSecondary }]}>
              {saveStatus === 'saving' ? 'Saving…' : 'Saved'}
            </Text>
          ) : null}
        </View>

        <View
          style={[
            styles.modeSwitch,
            { backgroundColor: theme.colors.surfaceHighlight, borderColor: theme.colors.border },
          ]}
        >
          {(
            [
              { id: 'rich' as const, label: 'Rich Text' },
              { id: 'markdown' as const, label: 'Markdown' },
            ]
          ).map((opt) => {
            const active = mode === opt.id;
            return (
              <TouchableOpacity
                key={opt.id}
                onPress={() => handleSwitchMode(opt.id)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[
                  styles.modeBtn,
                  active && { backgroundColor: theme.colors.surface },
                ]}
              >
                <Text
                  style={[
                    styles.modeLabel,
                    {
                      color: active ? theme.colors.text : theme.colors.textSecondary,
                      fontWeight: active ? '700' : '500',
                    },
                  ]}
                >
                  {opt.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {mode === 'rich' ? (
        <View style={styles.editorFill}>
          <RichNotesEditor
            key={`rich-${episodeKey}-${richKey}`}
            dom={{ style: { flex: 1 }, scrollEnabled: true }}
            initialMarkdown={draft}
            dark={theme.isDark}
            accentColor={theme.colors.accent}
            backgroundColor={theme.colors.background}
            surfaceColor={theme.colors.surfaceElevated}
            textColor={theme.colors.text}
            mutedColor={theme.colors.textTertiary}
            borderColor={theme.colors.separator}
            onChange={handleRichChange}
            onBlur={handleRichBlur}
          />
        </View>
      ) : (
        <MarkdownNotesEditor
          markdown={draft}
          onChange={handleDraftChange}
          onBlur={() => {
            flushSave().catch(() => {});
          }}
          theme={theme}
        />
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  doneBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  doneText: { fontSize: 16, fontWeight: '600' },
  subHeader: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  epTitle: { flex: 1, fontSize: 14, fontWeight: '600' },
  statusText: { fontSize: 12, fontWeight: '500' },
  modeSwitch: {
    flexDirection: 'row',
    borderRadius: 9,
    padding: 2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modeBtn: {
    flex: 1,
    minHeight: 36,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeLabel: { fontSize: 13 },
  editorFill: { flex: 1 },
});

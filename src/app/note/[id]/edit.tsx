import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../../../store/usePineStore';
import { PineTheme, usePineTheme } from '../../../theme/theme';
import {
  NotesEditorMode,
  PersonalNote,
  usePineNotesStore,
} from '../../../engine/notes/notesService';
import { hapticSelection } from '../../../engine/utils/haptics';
import { horizontalSafePadding } from '../../../components/layoutMath';
import { MarkdownNotesEditor } from '../../../components/notes/MarkdownNotesEditor';
import RichNotesEditor from '../../../components/notes/RichNotesEditor';
import {
  canRoundTripInRichEditor,
  RICH_TEXT_UNSUPPORTED_MESSAGE,
} from '../../../components/notes/richMarkdownCheck';

const AUTOSAVE_DEBOUNCE_MS = 800;
const IOS_MODAL_HEADER_HEIGHT = 56;

function singleParam(raw: string | string[] | undefined): string {
  return (Array.isArray(raw) ? raw[0] : raw) ?? '';
}

interface EditorMetadata {
  podcastTitle: string;
  episodeTitle: string;
  feedUrl?: string;
  artworkUrl?: string;
  publishedAt: number;
  episodeId?: string;
  podcastId?: string;
}

/**
 * Hydrated editor form mounted only after `usePineNotesStore.initialized === true` and
 * `personalNotesLoadFailed === false`, so cold starts never overwrite existing notes.
 */
function HydratedPersonalNotesEditor({
  episodeKey,
  initialMarkdown,
  defaultMode,
  metadata,
  theme,
}: {
  episodeKey: string;
  initialMarkdown: string;
  defaultMode: NotesEditorMode;
  metadata: EditorMetadata;
  theme: PineTheme;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  const savePersonalNote = usePineNotesStore((s) => s.savePersonalNote);

  const [mode, setMode] = useState<NotesEditorMode>(() =>
    defaultMode === 'rich' && !canRoundTripInRichEditor(initialMarkdown)
      ? 'markdown'
      : defaultMode
  );
  const [draft, setDraft] = useState(initialMarkdown);
  const [richKey, setRichKey] = useState(0);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  const draftRef = useRef(draft);
  const lastSavedRef = useRef<string | null>(initialMarkdown);
  const metadataRef = useRef(metadata);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const closingRef = useRef(false);

  useEffect(() => {
    metadataRef.current = metadata;
  }, [metadata]);

  const flushSave = useCallback((): Promise<void> => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!episodeKey) return Promise.resolve();
    const run = saveChainRef.current.then(async () => {
      const current = draftRef.current;
      if (current === lastSavedRef.current) return;
      const previous = lastSavedRef.current;
      setSaveStatus('saving');
      try {
        await savePersonalNote({
          episodeKey,
          markdown: current,
          ...metadataRef.current,
        });
        lastSavedRef.current = current;
        setSaveStatus('saved');
      } catch (err) {
        lastSavedRef.current = previous;
        setSaveStatus('error');
        throw err;
      }
    });
    // Keep the chain settled so a single transient error never stalls later retries.
    saveChainRef.current = run.catch(() => {});
    return run;
  }, [episodeKey, savePersonalNote]);

  const flushRef = useRef(flushSave);
  useEffect(() => {
    flushRef.current = flushSave;
  }, [flushSave]);

  const handleDraftChange = useCallback((next: string) => {
    draftRef.current = next;
    setDraft(next);
    setSaveStatus('idle');
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      flushRef.current().catch(() => {});
    }, AUTOSAVE_DEBOUNCE_MS);
  }, []);

  // Flush on background, navigation blur/dismiss, and unmount.
  useEffect(() => {
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        flushRef.current().catch(() => {});
      }
    });
    const navUnsub = navigation.addListener('blur', () => {
      flushRef.current().catch(() => {});
    });
    return () => {
      appSub.remove();
      navUnsub();
      flushRef.current().catch(() => {});
    };
  }, [navigation]);

  const handleSwitchMode = useCallback(
    (next: NotesEditorMode) => {
      if (next === mode) return;
      if (next === 'rich' && !canRoundTripInRichEditor(draftRef.current)) {
        Alert.alert('Rich Text Unavailable', RICH_TEXT_UNSUPPORTED_MESSAGE);
        return;
      }
      hapticSelection();
      Keyboard.dismiss();
      flushRef.current().catch(() => {});
      if (next === 'rich') setRichKey((k) => k + 1);
      setMode(next);
    },
    [mode]
  );

  const navigateOut = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/notes');
  }, []);

  const handleDone = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    Keyboard.dismiss();
    try {
      await flushRef.current();
      navigateOut();
    } catch {
      closingRef.current = false;
      Alert.alert(
        'Could Not Save Notes',
        'Your latest edits could not be saved yet. Keep editing to try again, or discard unsaved changes?',
        [
          { text: 'Keep Editing', style: 'cancel' },
          { text: 'Discard & Close', style: 'destructive', onPress: navigateOut },
        ]
      );
    }
  }, [navigateOut]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'My Notes',
      headerRight: () => (
        <TouchableOpacity
          onPress={() => {
            handleDone().catch(() => {});
          }}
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
    await flushRef.current().catch(() => {});
  }, []);

  return (
    <KeyboardAvoidingView
      style={[
        styles.root,
        { backgroundColor: theme.colors.background },
        horizontalSafePadding(insets),
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + IOS_MODAL_HEADER_HEIGHT : 0}
    >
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
          {saveStatus === 'error' ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => {
                flushRef.current().catch(() => {});
              }}
              hitSlop={8}
            >
              <Text style={[styles.statusText, { color: theme.colors.destructive }]}>
                Not saved · Retry
              </Text>
            </TouchableOpacity>
          ) : saveStatus !== 'idle' ? (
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
                style={[styles.modeBtn, active && { backgroundColor: theme.colors.surface }]}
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
            accentColor={theme.colors.accent}
            accentTextColor={theme.colors.accentText}
            backgroundColor={theme.colors.background}
            surfaceColor={theme.colors.surfaceElevated}
            textColor={theme.colors.text}
            mutedColor={theme.colors.textTertiary}
            borderColor={theme.colors.separator}
            destructiveColor={theme.colors.destructive}
            fontScale={fontScale}
            onChange={handleRichChange}
            onBlur={handleRichBlur}
          />
        </View>
      ) : (
        <MarkdownNotesEditor
          markdown={draft}
          onChange={handleDraftChange}
          onBlur={() => {
            flushRef.current().catch(() => {});
          }}
          theme={theme}
        />
      )}
    </KeyboardAvoidingView>
  );
}

/**
 * My Notes editor modal for any episode (with or without Spruce notes).
 * Waits for notes store hydration before mounting the editor so cold opens never clobber text.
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
  const settings = usePineStore((s) => s.settings);
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const theme = usePineTheme(settings.theme);

  const initialized = usePineNotesStore((s) => s.initialized);
  const personalNotesLoadFailed = usePineNotesStore((s) => s.personalNotesLoadFailed);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const editorMode = usePineNotesStore((s) => s.preferences.editorMode);
  const storedNote = usePineNotesStore((s) => s.notesByKey[episodeKey]);
  const storedPersonal: PersonalNote | undefined = usePineNotesStore(
    (s) => s.personalNotes[episodeKey]
  );

  useEffect(() => {
    if (!initialized) {
      initializeNotes().catch(() => {});
    }
  }, [initialized, initializeNotes]);

  const metadata = useMemo<EditorMetadata>(() => {
    const paramEpId =
      singleParam(params.episodeId) || storedNote?.episodeId || storedPersonal?.episodeId;
    const paramPodId =
      singleParam(params.podcastId) || storedNote?.podcastId || storedPersonal?.podcastId;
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

  if (!initialized) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator color={theme.colors.accent} />
      </View>
    );
  }

  if (personalNotesLoadFailed) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text style={[styles.errorNotice, { color: theme.colors.destructive }]}>
          Could not load your saved notes. Restart Spruce before editing so nothing is overwritten.
        </Text>
      </View>
    );
  }

  return (
    <HydratedPersonalNotesEditor
      key={episodeKey}
      episodeKey={episodeKey}
      initialMarkdown={storedPersonal?.markdown ?? ''}
      defaultMode={editorMode ?? 'rich'}
      metadata={metadata}
      theme={theme}
    />
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  errorNotice: { fontSize: 15, textAlign: 'center', lineHeight: 22 },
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
  statusText: { fontSize: 12, fontWeight: '600' },
  modeSwitch: {
    flexDirection: 'row',
    borderRadius: 9,
    padding: 2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modeBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeLabel: { fontSize: 14 },
  editorFill: { flex: 1 },
});

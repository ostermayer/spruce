import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from '../../../components/ScaledText';
import { useAreaTextScale, useChromeRaise } from '../../../theme/textSizeContext';
import { MIN_FIT_FONT_SCALE } from '../../../components/DowncastUI';
import type { DOMProps } from 'expo/dom';
import {
  type NativeStackNavigationProp,
  router,
  useLocalSearchParams,
  useNavigation,
} from 'expo-router';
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
import RichNotesEditor, {
  type RichNotesEditorHandle,
} from '../../../components/notes/RichNotesEditor';
import {
  canRoundTripInRichEditor,
  RICH_TEXT_UNSUPPORTED_MESSAGE,
} from '../../../components/notes/richMarkdownCheck';

const AUTOSAVE_DEBOUNCE_MS = 800;
const IOS_MODAL_HEADER_HEIGHT = 56;
const RICH_FLUSH_TIMEOUT_MS = 250;
const KEYBOARD_SETTLE_MS = 32;

const RICH_EDITOR_DOM_PROPS: DOMProps = {
  style: { flex: 1 },
  scrollEnabled: false,
  bounces: false,
};

interface RichEditorHostProps {
  editorRef: React.RefObject<RichNotesEditorHandle | null>;
  initialMarkdown: string;
  getLatestMarkdown: () => Promise<string>;
  accentColor: string;
  accentTextColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textColor: string;
  mutedColor: string;
  borderColor: string;
  destructiveColor: string;
  fontScale: number;
  textScale: number;
  onChange: (md: string) => Promise<void>;
  onBlur: () => Promise<void>;
  onFlushComplete: (md: string | null) => Promise<void>;
}

/**
 * Memoized host around the Expo DOM component so `saveStatus` updates in the parent
 * never re-render the WebView wrapper or re-serialize `$$props` across the bridge.
 */
const RichEditorHost = memo(function RichEditorHost({
  editorRef,
  ...props
}: RichEditorHostProps) {
  // Expo SDK 58 `RawWebView` writes `ref.current = new Proxy(...)` only when `ref.current == null`
  // during render, so React does not clear it on unmount. Reset on unmount so a remounted session
  // binds a fresh proxy instead of calling `requestFlush()` against a dead WebView.
  useEffect(() => {
    return () => {
      editorRef.current = null;
    };
  }, [editorRef]);
  return <RichNotesEditor ref={editorRef} dom={RICH_EDITOR_DOM_PROPS} {...props} />;
});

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
  const navigation =
    useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  // All x Notes, uncapped: the editor applies the phone's size and the content cap itself, to
  // the same clamped phone scale, so its body never passes the cap.
  const notesTextScale = useAreaTextScale('notes');
  // While Text Size raises them, the mode labels keep one line and shrink to fit.
  const fitModeLabels = useChromeRaise() > 1;
  const savePersonalNote = usePineNotesStore((s) => s.savePersonalNote);

  const [mode, setMode] = useState<NotesEditorMode>(() =>
    defaultMode === 'rich' && !canRoundTripInRichEditor(initialMarkdown)
      ? 'markdown'
      : defaultMode
  );
  const [draft, setDraft] = useState(initialMarkdown);
  const [richSession, setRichSession] = useState(() => ({
    key: 0,
    initialMarkdown,
  }));
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  const draftRef = useRef(initialMarkdown);
  const modeRef = useRef<NotesEditorMode>(mode);
  const lastSavedRef = useRef<string | null>(initialMarkdown);
  const metadataRef = useRef(metadata);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const closingRef = useRef(false);
  const switchingRef = useRef(false);
  const unmountedRef = useRef(false);
  const dismissingOrBlurredRef = useRef(false);
  const richEditorRef = useRef<RichNotesEditorHandle | null>(null);
  const flushWaitersRef = useRef<(() => void)[]>([]);
  const flushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    metadataRef.current = metadata;
  }, [metadata]);

  const resolveFlushWaiters = useCallback(() => {
    if (flushTimeoutRef.current !== null) {
      clearTimeout(flushTimeoutRef.current);
      flushTimeoutRef.current = null;
    }
    const waiters = flushWaitersRef.current.splice(0);
    for (const resolve of waiters) resolve();
  }, []);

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
      if (!unmountedRef.current) setSaveStatus('saving');
      try {
        await savePersonalNote({
          episodeKey,
          markdown: current,
          ...metadataRef.current,
        });
        lastSavedRef.current = current;
        if (!unmountedRef.current) setSaveStatus('saved');
      } catch (err) {
        lastSavedRef.current = previous;
        if (!unmountedRef.current) setSaveStatus('error');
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

  const scheduleAutosave = useCallback(() => {
    setSaveStatus((prev) => (prev === 'idle' ? prev : 'idle'));
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      flushRef.current().catch(() => {});
    }, AUTOSAVE_DEBOUNCE_MS);
  }, []);

  const handleMarkdownChange = useCallback(
    (next: string) => {
      draftRef.current = next;
      setDraft(next);
      scheduleAutosave();
    },
    [scheduleAutosave]
  );

  const getLatestMarkdown = useCallback(async () => draftRef.current, []);

  const handleRichFlushComplete = useCallback(
    async (md: string | null) => {
      if (typeof md === 'string' && md !== draftRef.current) {
        draftRef.current = md;
      }
      resolveFlushWaiters();
    },
    [resolveFlushWaiters]
  );

  const settleActiveEditor = useCallback(async (): Promise<void> => {
    if (modeRef.current === 'rich') {
      const triggerFlush = richEditorRef.current?.requestFlush;
      if (!triggerFlush) {
        await new Promise<void>((resolve) => setTimeout(resolve, KEYBOARD_SETTLE_MS));
        return;
      }
      await new Promise<void>((resolve) => {
        flushWaitersRef.current.push(resolve);
        if (flushTimeoutRef.current === null) {
          flushTimeoutRef.current = setTimeout(resolveFlushWaiters, RICH_FLUSH_TIMEOUT_MS);
        }
        try {
          triggerFlush();
        } catch {
          resolveFlushWaiters();
        }
      });
      return;
    }

    await new Promise<void>((resolve) => setTimeout(resolve, KEYBOARD_SETTLE_MS));
  }, [resolveFlushWaiters]);

  const flushRichAndSave = useCallback(() => {
    if (closingRef.current) return;
    if (modeRef.current === 'rich' && richEditorRef.current?.requestFlush) {
      settleActiveEditor()
        .catch(() => {})
        .finally(() => {
          flushRef.current().catch(() => {});
        });
      return;
    }
    flushRef.current().catch(() => {});
  }, [settleActiveEditor]);

  const handleSwitchMode = useCallback(
    async (next: NotesEditorMode) => {
      if (next === modeRef.current || switchingRef.current || closingRef.current) return;
      switchingRef.current = true;
      try {
        Keyboard.dismiss();
        await settleActiveEditor();
        if (closingRef.current) return;
        if (next === 'rich' && !canRoundTripInRichEditor(draftRef.current)) {
          Alert.alert('Rich Text Unavailable', RICH_TEXT_UNSUPPORTED_MESSAGE);
          return;
        }
        hapticSelection();
        flushRef.current().catch(() => {});
        if (next === 'rich') {
          richEditorRef.current = null;
          setRichSession((prev) => ({
            key: prev.key + 1,
            initialMarkdown: draftRef.current,
          }));
        } else {
          setDraft(draftRef.current);
        }
        setMode(next);
      } finally {
        switchingRef.current = false;
      }
    },
    [settleActiveEditor]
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
      await settleActiveEditor();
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
  }, [navigateOut, settleActiveEditor]);

  const handleDoneRef = useRef(handleDone);
  useEffect(() => {
    handleDoneRef.current = handleDone;
  }, [handleDone]);

  // Flush pending rich-editor debounce and save on background, blur, swipe-down dismiss,
  // Android hardware Back, and unmount so the last <=300ms of typing are never dropped.
  useEffect(() => {
    unmountedRef.current = false;
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        flushRichAndSave();
      }
    });
    const focusUnsub = navigation.addListener('focus', () => {
      dismissingOrBlurredRef.current = false;
    });
    const blurUnsub = navigation.addListener('blur', () => {
      dismissingOrBlurredRef.current = true;
      flushRichAndSave();
    });
    const transitionStartUnsub = navigation.addListener('transitionStart', (e) => {
      if (e.data.closing) {
        dismissingOrBlurredRef.current = true;
        flushRichAndSave();
      }
    });
    const gestureCancelUnsub = navigation.addListener('gestureCancel', () => {
      dismissingOrBlurredRef.current = false;
    });
    const backSub =
      Platform.OS === 'android'
        ? BackHandler.addEventListener('hardwareBackPress', () => {
            if (!navigation.isFocused() || closingRef.current) return false;
            handleDoneRef.current().catch(() => {});
            return true;
          })
        : null;
    return () => {
      unmountedRef.current = true;
      dismissingOrBlurredRef.current = true;
      appSub.remove();
      focusUnsub();
      blurUnsub();
      transitionStartUnsub();
      gestureCancelUnsub();
      backSub?.remove();
      resolveFlushWaiters();
      flushRef.current().catch(() => {});
    };
  }, [navigation, resolveFlushWaiters, flushRichAndSave]);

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
          <Text chrome style={[styles.doneText, { color: theme.colors.accent }]}>Done</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, handleDone, theme.colors.accent]);

  const handleRichChange = useCallback(
    async (md: string) => {
      draftRef.current = md;
      if (dismissingOrBlurredRef.current || unmountedRef.current) {
        flushRef.current().catch(() => {});
        return;
      }
      scheduleAutosave();
    },
    [scheduleAutosave]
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
          <Text chrome numberOfLines={1} style={[styles.epTitle, { color: theme.colors.text }]}>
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
              <Text chrome style={[styles.statusText, { color: theme.colors.destructive }]}>
                Not saved · Retry
              </Text>
            </TouchableOpacity>
          ) : saveStatus !== 'idle' ? (
            <Text chrome style={[styles.statusText, { color: theme.colors.textSecondary }]}>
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
                onPress={() => {
                  handleSwitchMode(opt.id).catch(() => {});
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.modeBtn, active && { backgroundColor: theme.colors.surface }]}
              >
                <Text
                  chrome
                  numberOfLines={fitModeLabels ? 1 : undefined}
                  adjustsFontSizeToFit={fitModeLabels}
                  minimumFontScale={fitModeLabels ? MIN_FIT_FONT_SCALE : undefined}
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
          <RichEditorHost
            key={`rich-${episodeKey}-${richSession.key}`}
            editorRef={richEditorRef}
            initialMarkdown={richSession.initialMarkdown}
            getLatestMarkdown={getLatestMarkdown}
            accentColor={theme.colors.accent}
            accentTextColor={theme.colors.accentText}
            backgroundColor={theme.colors.background}
            surfaceColor={theme.colors.surfaceElevated}
            textColor={theme.colors.text}
            mutedColor={theme.colors.textTertiary}
            borderColor={theme.colors.separator}
            destructiveColor={theme.colors.destructive}
            fontScale={fontScale}
            textScale={notesTextScale}
            onChange={handleRichChange}
            onBlur={handleRichBlur}
            onFlushComplete={handleRichFlushComplete}
          />
        </View>
      ) : (
        <MarkdownNotesEditor
          markdown={draft}
          onChange={handleMarkdownChange}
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

import React from 'react';
import {
  AppState,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from './ScaledText';
import { useChromeRaise, useContentAppFactor, usePhoneFontScale } from '../theme/textSizeContext';
import { LARGE_TEXT_SCALE } from '../theme/textScale';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle, Line, Path } from 'react-native-svg';
import { PINE_TYPOGRAPHY, PineTheme } from '../theme/theme';
import { switchColors } from '../theme/switchColors';
import { Episode, EpisodeListSize, PlayStatus, Podcast } from '../models/types';
import {
  alreadyMarkedNotice,
  ConfirmationCopy,
  countEpisodesToMark,
  markEpisodesConfirmation,
} from '../engine/utils/confirmationCopy';
import { usePineStore } from '../store/usePineStore';
import { bottomSheetMaxHeight, horizontalSafePadding } from './layoutMath';
import { alertOverPlayer } from './useInlineCover';

const episodeIndexCache = new WeakMap<readonly Episode[], Map<string, Episode>>();
const podcastIndexCache = new WeakMap<readonly Podcast[], Map<string, Podcast>>();

/**
 * O(1) WeakMap-backed lookup for Episode by id, keyed by the immutable Zustand array reference.
 * Prevents repeated O(N) scans inside Zustand selectors across mounted rows and screens.
 */
export function findEpisodeById(
  episodes: readonly Episode[],
  id: string | null | undefined
): Episode | undefined {
  if (!id) return undefined;
  let index = episodeIndexCache.get(episodes);
  if (!index) {
    index = new Map<string, Episode>();
    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      index.set(ep.id, ep);
    }
    episodeIndexCache.set(episodes, index);
  }
  return index.get(id);
}

/**
 * O(1) WeakMap-backed lookup for Podcast by id, keyed by the immutable Zustand array reference.
 */
export function findPodcastById(
  podcasts: readonly Podcast[],
  id: string | null | undefined
): Podcast | undefined {
  if (!id) return undefined;
  let index = podcastIndexCache.get(podcasts);
  if (!index) {
    index = new Map<string, Podcast>();
    for (let i = 0; i < podcasts.length; i++) {
      const pod = podcasts[i];
      index.set(pod.id, pod);
    }
    podcastIndexCache.set(podcasts, index);
  }
  return index.get(id);
}

let sharedAppActive = AppState.currentState === 'active';
const appActiveListeners = new Set<() => void>();
let appActiveSub: ReturnType<typeof AppState.addEventListener> | null = null;

function subscribeAppActive(listener: () => void): () => void {
  appActiveListeners.add(listener);
  if (!appActiveSub) {
    sharedAppActive = AppState.currentState === 'active';
    appActiveSub = AppState.addEventListener('change', (nextState) => {
      const nextActive = nextState === 'active';
      if (nextActive !== sharedAppActive) {
        sharedAppActive = nextActive;
        for (const fn of appActiveListeners) fn();
      }
    });
  }
  return () => {
    appActiveListeners.delete(listener);
    if (appActiveListeners.size === 0 && appActiveSub) {
      appActiveSub.remove();
      appActiveSub = null;
    }
  };
}

function getAppActiveSnapshot(): boolean {
  if (!appActiveSub) {
    sharedAppActive = AppState.currentState === 'active';
  }
  return sharedAppActive;
}

/**
 * Shared `AppState === 'active'` hook backed by a single module-level native listener.
 */
export function useAppActive(): boolean {
  return React.useSyncExternalStore(
    subscribeAppActive,
    getAppActiveSnapshot,
    () => true
  );
}

/**
 * Native Cancel / confirm alert for actions that change or remove user data.
 */
export function confirmAction(copy: ConfirmationCopy, onConfirm: () => void): void {
  alertOverPlayer(copy.title, copy.message, [
    { text: 'Cancel', style: 'cancel' },
    {
      text: copy.confirmLabel,
      style: copy.destructive ? 'destructive' : 'default',
      onPress: onConfirm,
    },
  ]);
}

/**
 * Confirms a bulk Mark Played / Unplayed with the number of episodes that change, or says
 * that none would. Marking played loses resume positions and can trigger auto-delete.
 */
export function confirmMarkEpisodes<T extends Pick<Episode, 'isPlayed' | 'positionMs'>>(
  episodes: readonly T[],
  played: boolean,
  apply: () => Promise<void>,
  isBacklog?: (episode: T) => boolean
): void {
  const live = played ? undefined : usePineStore.getState().liveUnmark();
  const count = countEpisodesToMark(episodes, played, isBacklog, live);
  if (count === 0) {
    const notice = alreadyMarkedNotice(played);
    alertOverPlayer(notice.title, notice.message);
    return;
  }
  confirmAction(markEpisodesConfirmation(count, played), () => {
    apply().catch(() => {});
  });
}

/**
 * Downcast's signature right-aligned numerical pill badge.
 */
export function CountBadge({
  count,
  theme,
  active,
}: {
  count: number;
  theme: PineTheme;
  active?: boolean;
}) {
  if (count <= 0) return null;
  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: active
            ? theme.colors.accent
            : theme.colors.surfaceHighlight,
        },
      ]}
    >
      <Text
        chrome
        style={[
          styles.badgeText,
          { color: active ? theme.colors.accentText : theme.colors.textSecondary },
        ]}
      >
        {count > 999 ? '999+' : String(count)}
      </Text>
    </View>
  );
}

/**
 * Downcast's classic episode play-state indicator:
 *  - unplayed: solid dot
 *  - in_progress: half-filled dot
 *  - played: muted checkmark
 */
export function PlayStatusDot({
  status,
  theme,
  size = 11,
}: {
  status: PlayStatus;
  theme: PineTheme;
  size?: number;
}) {
  if (status === 'played') {
    return (
      <View style={[styles.dotBox, { width: size + 4, height: size + 4 }]}>
        <Ionicons name="checkmark" size={size + 2} color={theme.colors.playedCheck} />
      </View>
    );
  }

  if (status === 'in_progress') {
    return (
      <View style={[styles.dotBox, { width: size + 4, height: size + 4 }]}>
        <Svg width={size} height={size} viewBox="0 0 16 16">
          <Circle
            cx="8"
            cy="8"
            r="6.5"
            fill="none"
            stroke={theme.colors.inProgressDot}
            strokeWidth="2"
          />
          <Path d="M 8 1.5 A 6.5 6.5 0 0 0 8 14.5 Z" fill={theme.colors.inProgressDot} />
        </Svg>
      </View>
    );
  }

  return (
    <View style={[styles.dotBox, { width: size + 4, height: size + 4 }]}>
      <View
        style={{
          width: size - 1,
          height: size - 1,
          borderRadius: size,
          backgroundColor: theme.colors.unplayedDot,
        }}
      />
    </View>
  );
}

/**
 * Exact Downcast bottom-toolbar "(≡)" Episode Actions circular menu icon.
 */
export function EpisodeActionsCircleIcon({
  size = 26,
  color,
}: {
  size?: number;
  color: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 28 28">
      <Circle cx="14" cy="14" r="11.5" fill="none" stroke={color} strokeWidth="1.6" />
      <Line x1="8.5" y1="10" x2="19.5" y2="10" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
      <Line x1="8.5" y1="14" x2="19.5" y2="14" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
      <Line x1="8.5" y1="18" x2="19.5" y2="18" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
    </Svg>
  );
}

// More bars = more description lines, so the icon reads as text density.
const LIST_SIZE_ICONS: Record<EpisodeListSize, keyof typeof Ionicons.glyphMap> = {
  0: 'remove-outline',
  1: 'reorder-two-outline',
  2: 'reorder-three-outline',
  3: 'reorder-four-outline',
};

/**
 * Bottom-toolbar list size cycler icon: one bar for titles only, up to four bars for
 * five description lines. Pair it with `episodeListSizeLabel` on the button.
 */
export function ListSizeIcon({
  sizeLevel,
  size = 26,
  color,
}: {
  sizeLevel: EpisodeListSize;
  size?: number;
  color: string;
}) {
  return <Ionicons name={LIST_SIZE_ICONS[sizeLevel]} size={size} color={color} />;
}

/**
 * Circular download progress ring (used right inside Downcast episode rows).
 */
export function DownloadProgressRing({
  progress,
  size = 24,
  theme,
}: {
  progress: number;
  size?: number;
  theme: PineTheme;
}) {
  const strokeWidth = 2.4;
  const r = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * r;
  const clamped = Math.min(1, Math.max(0.05, progress));
  const dashOffset = circumference * (1 - clamped);

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={theme.colors.border}
          strokeWidth={strokeWidth}
        />
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={theme.colors.downloadActive}
          strokeWidth={strokeWidth}
          strokeDasharray={`${circumference}`}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
      <View
        style={{
          position: 'absolute',
          width: 6,
          height: 6,
          borderRadius: 1,
          backgroundColor: theme.colors.downloadActive,
        }}
      />
    </View>
  );
}

/**
 * Downcast iOS-style Segmented Control bar. A label never gets cut, which looked like loading
 * ("Chapters…"): one that does not fit, as at a large text size, takes another line instead.
 */
export function SegmentedBar<T extends string>({
  options,
  value,
  onChange,
  theme,
  sizeToLabels = false,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (next: T) => void;
  theme: PineTheme;
  /** Segments share the width by the length of their labels, not equally (UIKit's apportioning). */
  sizeToLabels?: boolean;
}) {
  // While Text Size raises the labels, each keeps one line and shrinks to fit its segment,
  // so a word never breaks; at 100% they are exactly as before Text Size.
  const fitLabels = useChromeRaise() > 1;
  return (
    <View
      accessibilityRole="tablist"
      style={[
        styles.segmentedContainer,
        {
          backgroundColor: theme.colors.surfaceHighlight,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <TouchableOpacity
            key={opt.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            activeOpacity={0.75}
            onPress={() => onChange(opt.value)}
            style={[
              styles.segmentedItem,
              sizeToLabels ? styles.segmentedItemSizedToLabel : styles.segmentedItemEqual,
              selected && {
                backgroundColor: theme.colors.surface,
                shadowColor: '#000',
                shadowOpacity: theme.isDark ? 0.25 : 0.08,
                shadowRadius: 2,
                shadowOffset: { width: 0, height: 1 },
                elevation: 1,
              },
            ]}
          >
            <Text
              chrome
              numberOfLines={fitLabels ? 1 : undefined}
              adjustsFontSizeToFit={fitLabels}
              minimumFontScale={fitLabels ? MIN_FIT_FONT_SCALE : undefined}
              style={[
                styles.segmentedLabel,
                {
                  color: selected ? theme.colors.text : theme.colors.textSecondary,
                  fontWeight: selected ? '600' : '500',
                },
              ]}
            >
              {opt.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/**
 * Native iOS grouped settings container (matching Downcast's More & Settings screens).
 */
export function GroupedSection({
  title,
  footer,
  theme,
  children,
}: {
  title?: string;
  footer?: string;
  theme: PineTheme;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.sectionWrap}>
      {title ? (
        <Text style={[styles.sectionHeader, { color: theme.colors.textSecondary }]}>
          {title.toUpperCase()}
        </Text>
      ) : null}
      <View
        style={[
          styles.sectionCard,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.separator,
          },
        ]}
      >
        {children}
      </View>
      {footer ? (
        <Text style={[styles.sectionFooter, { color: theme.colors.textTertiary }]}>
          {footer}
        </Text>
      ) : null}
    </View>
  );
}

/** iOS dims an unavailable control to about half strength. */
const DISABLED_ROW_OPACITY = 0.5;

/**
 * Individual grouped table row (supports value text, chevron, badge, switch, destructive styling).
 * `disabled` dims the row and ignores taps; VoiceOver still finds it as a dimmed button.
 */
export function SettingsRow({
  icon,
  iconColor,
  leftElement,
  title,
  subtitle,
  value,
  badge,
  onPress,
  switchValue,
  onSwitchChange,
  destructive,
  showChevron,
  isLast,
  theme,
  rightElement,
  disabled = false,
  subtitleNumberOfLines = 2,
  valueBelow = false,
}: {
  icon?: keyof typeof Ionicons.glyphMap;
  iconColor?: string;
  leftElement?: React.ReactNode;
  title: string;
  subtitle?: string;
  value?: string;
  badge?: number;
  onPress?: () => void;
  switchValue?: boolean;
  onSwitchChange?: (val: boolean) => void;
  destructive?: boolean;
  showChevron?: boolean;
  isLast?: boolean;
  theme: PineTheme;
  rightElement?: React.ReactNode;
  disabled?: boolean;
  /** Maximum lines for `subtitle` (defaults to 2; pass 0 for unrestricted wrapping). */
  subtitleNumberOfLines?: number;
  /** Puts the value under the title and lets both wrap (rows new with Text Size decide this themselves). */
  valueBelow?: boolean;
}) {
  const isInteractive = Boolean(onPress);
  // While Text Size raises the text, the value moves under the title (the title gets the
  // row's width), and from large sizes both wrap instead of cutting off. At 100% the row is
  // exactly as before Text Size.
  const contentPart = useContentAppFactor();
  const phoneScale = usePhoneFontScale();
  const raised = contentPart > 1;
  const titleLines =
    valueBelow || (raised && contentPart * phoneScale >= LARGE_TEXT_SCALE) ? undefined : 1;
  const stackValue = (raised || valueBelow) && Boolean(value || rightElement);
  const valueText = value ? (
    <Text
      numberOfLines={titleLines}
      style={[
        styles.settingsValue,
        stackValue && styles.settingsValueStacked,
        { color: theme.colors.textSecondary },
      ]}
    >
      {value}
    </Text>
  ) : null;
  // Only the row's contents dim: the row background stays solid, like a native table cell.
  const dimmed = disabled ? styles.settingsRowDisabled : null;
  const content = (
    <View
      style={[
        styles.settingsRow,
        { backgroundColor: theme.colors.surface },
        !isLast && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.separator,
        },
      ]}
    >
      {leftElement ? (
        <View style={[styles.settingsLeftElement, dimmed]}>{leftElement}</View>
      ) : icon ? (
        <View
          style={[
            styles.settingsIconBox,
            {
              backgroundColor: destructive
                ? theme.colors.destructiveSubtle
                : iconColor
                  ? theme.colors.surfaceHighlight
                  : theme.colors.accentSubtle,
            },
            dimmed,
          ]}
        >
          <Ionicons
            name={icon}
            size={18}
            color={
              destructive
                ? theme.colors.destructive
                : iconColor ?? theme.colors.accent
            }
          />
        </View>
      ) : null}

      <View style={[styles.settingsTextCol, dimmed]}>
        <Text
          numberOfLines={titleLines}
          style={[
            styles.settingsTitle,
            { color: destructive ? theme.colors.destructive : theme.colors.text },
          ]}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            numberOfLines={subtitleNumberOfLines > 0 ? subtitleNumberOfLines : undefined}
            style={[styles.settingsSubtitle, { color: theme.colors.textSecondary }]}
          >
            {subtitle}
          </Text>
        ) : null}
        {stackValue ? (
          <View style={styles.settingsStackedValue}>
            {valueText}
            {rightElement}
          </View>
        ) : null}
      </View>

      <View style={[styles.settingsRight, dimmed]}>
        {stackValue ? null : valueText}
        {badge !== undefined && badge > 0 ? (
          <CountBadge count={badge} theme={theme} />
        ) : null}
        {stackValue ? null : rightElement}
        {onSwitchChange !== undefined ? (
          <Switch
            accessibilityLabel={title}
            disabled={disabled}
            value={Boolean(switchValue)}
            onValueChange={(val) => {
              Promise.resolve(onSwitchChange(val)).catch(() => {});
            }}
            {...switchColors(theme, Boolean(switchValue))}
          />
        ) : null}
        {showChevron !== false &&
        (showChevron || (isInteractive && onSwitchChange === undefined && !rightElement)) ? (
          <Ionicons
            name="chevron-forward"
            size={17}
            color={theme.colors.textTertiary}
            style={{ marginLeft: 4 }}
          />
        ) : null}
      </View>
    </View>
  );

  if (isInteractive) {
    return (
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        activeOpacity={0.65}
        onPress={() => {
          Promise.resolve(onPress?.()).catch(() => {});
        }}
      >
        {content}
      </TouchableOpacity>
    );
  }
  return content;
}

export interface ActionSheetItem {
  label: string;
  subtitle?: string;
  icon?: keyof typeof Ionicons.glyphMap;
  destructive?: boolean;
  selected?: boolean;
  onPress: () => void;
}

/** One sheet option: its own VoiceOver button, so each option can be chosen. */
function ActionSheetRow({
  item,
  isLast,
  onSelect,
  theme,
}: {
  item: ActionSheetItem;
  isLast: boolean;
  onSelect: () => void;
  theme: PineTheme;
}) {
  const tint = item.destructive
    ? theme.colors.destructive
    : item.selected
      ? theme.colors.accent
      : undefined;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={item.label}
      accessibilityHint={item.subtitle}
      accessibilityState={{ selected: Boolean(item.selected) }}
      activeOpacity={0.65}
      onPress={onSelect}
      style={[
        styles.sheetRow,
        !isLast && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.separator,
        },
      ]}
    >
      {item.icon ? (
        <Ionicons
          name={item.icon}
          size={20}
          color={tint ?? theme.colors.textSecondary}
          style={{ marginRight: 12, width: 22 }}
        />
      ) : null}
      <View style={{ flex: 1 }}>
        <Text
          style={[
            styles.sheetRowLabel,
            { color: tint ?? theme.colors.text, fontWeight: item.selected ? '600' : '400' },
          ]}
        >
          {item.label}
        </Text>
        {item.subtitle ? (
          <Text style={[styles.sheetRowSub, { color: theme.colors.textSecondary }]}>
            {item.subtitle}
          </Text>
        ) : null}
      </View>
      {item.selected ? (
        <Ionicons name="checkmark" size={20} color={theme.colors.accent} />
      ) : null}
    </TouchableOpacity>
  );
}

interface ActionSheetModalProps {
  visible: boolean;
  title?: string;
  subtitle?: string;
  items: ActionSheetItem[];
  onClose: () => void;
  theme: PineTheme;
}

function ActionSheetModalContent({
  title,
  subtitle,
  items,
  onClose,
  theme,
}: Omit<ActionSheetModalProps, 'visible'>) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  return (
    /* The tap-to-close backdrop sits behind the sheet, not around it, so the header and
       action list scroll views work on iOS and Android at large text. */
    <View style={styles.sheetBackdrop}>
      <Pressable
        accessible={false}
        importantForAccessibility="no"
        style={StyleSheet.absoluteFill}
        onPress={onClose}
      />
      <View
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={[
          styles.sheetContainer,
          {
            backgroundColor: theme.colors.surfaceElevated,
            borderColor: theme.colors.border,
            paddingBottom: Math.max(18, insets.bottom + 6),
            maxHeight: bottomSheetMaxHeight(windowHeight, insets.top),
            ...horizontalSafePadding(insets),
          },
        ]}
      >
        <View style={styles.sheetHandleWrap}>
          <View style={[styles.sheetHandle, { backgroundColor: theme.colors.border }]} />
        </View>

        {title ? (
          // Bounded: a long title at large text scrolls here, so the actions keep their room.
          <ScrollView
            style={[styles.sheetHeaderScroll, { maxHeight: windowHeight * SHEET_HEADER_MAX_FRACTION }]}
            bounces={false}
          >
            <View
              style={[
                styles.sheetHeader,
                { borderBottomColor: theme.colors.separator },
              ]}
            >
              <Text
                accessibilityRole="header"
                numberOfLines={2}
                style={[styles.sheetTitle, { color: theme.colors.text }]}
              >
                {title}
              </Text>
              {subtitle ? (
                <Text
                  numberOfLines={1}
                  style={[styles.sheetSubtitle, { color: theme.colors.textSecondary }]}
                >
                  {subtitle}
                </Text>
              ) : null}
            </View>
          </ScrollView>
        ) : null}

        {/* Shrinks on a short window or at large text, so Cancel stays on screen. */}
        <ScrollView style={styles.sheetScroll} bounces={false}>
          {items.map((item, idx) => (
            <ActionSheetRow
              key={`${item.label}_${idx}`}
              item={item}
              isLast={idx === items.length - 1}
              onSelect={() => {
                onClose();
                Promise.resolve(item.onPress()).catch(() => {});
              }}
              theme={theme}
            />
          ))}
        </ScrollView>

        <TouchableOpacity
          accessibilityRole="button"
          activeOpacity={0.7}
          onPress={onClose}
          style={[
            styles.sheetCancelBtn,
            { borderTopColor: theme.colors.separator },
          ]}
        >
          <Text chrome style={[styles.sheetCancelText, { color: theme.colors.accent }]}>
            Cancel
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/**
 * Clean native-styled bottom sheet modal for Downcast context menus & pickers.
 * The tap-to-close backdrop sits behind the plain sheet container (not around it) so the
 * sheet's scroll views work at large text and rows stay individual accessibility elements;
 * the sheet is modal for VoiceOver and the escape gesture closes it.
 * Heavy inner content and safe-area hooks only mount while `visible` is true.
 */
export function ActionSheetModal({
  visible,
  title,
  subtitle,
  items,
  onClose,
  theme,
}: ActionSheetModalProps) {
  if (!visible) return null;
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <ActionSheetModalContent
        title={title}
        subtitle={subtitle}
        items={items}
        onClose={onClose}
        theme={theme}
      />
    </Modal>
  );
}

/**
 * A label shrunk to fit keeps at least this share of its size on iOS. `minimumFontScale` is
 * iOS-only: Android shrinks the label too (`adjustsFontSizeToFit`), with a 4 dp floor instead.
 */
export const MIN_FIT_FONT_SCALE = 0.5;

/** An action sheet's title takes at most this share of the window, then scrolls. */
const SHEET_HEADER_MAX_FRACTION = 0.3;

const styles = StyleSheet.create({
  sheetHeaderScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  sheetScroll: {
    maxHeight: 420,
    flexShrink: 1,
  },
  badge: {
    minWidth: 24,
    minHeight: 21,
    paddingVertical: 2,
    borderRadius: 11,
    paddingHorizontal: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  dotBox: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentedContainer: {
    flexDirection: 'row',
    borderRadius: 9,
    padding: 2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  segmentedItem: {
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentedItemEqual: {
    flex: 1,
  },
  // Not `flex: 1`: Yoga reads its basis as 0, whatever `flexBasis` says.
  segmentedItemSizedToLabel: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 'auto',
  },
  segmentedLabel: {
    fontSize: 13,
    textAlign: 'center',
  },
  sectionWrap: {
    marginTop: 18,
  },
  sectionHeader: {
    ...PINE_TYPOGRAPHY.sectionHeading,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  sectionCard: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sectionFooter: {
    fontSize: 13,
    lineHeight: 18,
    paddingHorizontal: 16,
    marginTop: 6,
  },
  settingsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 11,
    paddingHorizontal: 16,
    minHeight: 46,
  },
  settingsIconBox: {
    width: 30,
    height: 30,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  settingsLeftElement: {
    marginRight: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsTextCol: {
    flex: 1,
    paddingRight: 8,
  },
  settingsTitle: {
    ...PINE_TYPOGRAPHY.rowTitle,
  },
  settingsSubtitle: {
    fontSize: 13,
    marginTop: 2,
    lineHeight: 17,
  },
  settingsRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  settingsRowDisabled: {
    opacity: DISABLED_ROW_OPACITY,
  },
  settingsValue: {
    fontSize: 16,
    fontWeight: '400',
    maxWidth: 145,
  },
  settingsValueStacked: {
    maxWidth: '100%',
  },
  settingsStackedValue: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.48)',
    justifyContent: 'flex-end',
  },
  sheetContainer: {
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingBottom: 24,
  },
  sheetHandleWrap: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    paddingHorizontal: 18,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  sheetSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 13,
    paddingHorizontal: 18,
  },
  sheetRowLabel: {
    fontSize: 17,
  },
  sheetRowSub: {
    fontSize: 13,
    marginTop: 2,
  },
  sheetCancelBtn: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 4,
  },
  sheetCancelText: {
    fontSize: 17,
    fontWeight: '600',
  },
});

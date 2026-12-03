import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle, Line, Path } from 'react-native-svg';
import { PineTheme } from '../theme/theme';
import { EpisodeListSize, PlayStatus } from '../models/types';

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
            : theme.colors.badgeBackground,
        },
      ]}
    >
      <Text
        style={[
          styles.badgeText,
          { color: active ? theme.colors.accentText : theme.colors.badgeText },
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

/**
 * Exact Downcast bottom-toolbar 4-dot diamond List Size cycler icon:
 *  - level 0 (minimal / 0 desc lines): left dot filled
 *  - level 1 (compact / 1 desc line):  top dot filled (Screenshot 3)
 *  - level 2 (medium / 3 desc lines):  right dot filled (Screenshot 2)
 *  - level 3 (large / 5 desc lines):   bottom dot filled (Screenshot 0)
 */
export function ListSizeDiamondIcon({
  sizeLevel,
  size = 26,
  color,
}: {
  sizeLevel: EpisodeListSize;
  size?: number;
  color: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 28 28">
      {/* Top dot (level 1 - compact 1-line) */}
      <Circle
        cx="14"
        cy="6.5"
        r="3.2"
        fill={sizeLevel === 1 ? color : 'none'}
        stroke={color}
        strokeWidth="1.6"
      />
      {/* Right dot (level 2 - medium 3-line) */}
      <Circle
        cx="21.5"
        cy="14"
        r="3.2"
        fill={sizeLevel === 2 ? color : 'none'}
        stroke={color}
        strokeWidth="1.6"
      />
      {/* Bottom dot (level 3 - large 5-line) */}
      <Circle
        cx="14"
        cy="21.5"
        r="3.2"
        fill={sizeLevel === 3 ? color : 'none'}
        stroke={color}
        strokeWidth="1.6"
      />
      {/* Left dot (level 0 - minimal title-only) */}
      <Circle
        cx="6.5"
        cy="14"
        r="3.2"
        fill={sizeLevel === 0 ? color : 'none'}
        stroke={color}
        strokeWidth="1.6"
      />
    </Svg>
  );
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
 * Downcast iOS-style Segmented Control bar.
 */
export function SegmentedBar<T extends string>({
  options,
  value,
  onChange,
  theme,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  theme: PineTheme;
}) {
  return (
    <View
      style={[
        styles.segmentedContainer,
        {
          backgroundColor: theme.isDark ? '#1A211D' : '#E7ECE9',
          borderColor: theme.colors.border,
        },
      ]}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <TouchableOpacity
            key={opt.value}
            activeOpacity={0.75}
            onPress={() => onChange(opt.value)}
            style={[
              styles.segmentedItem,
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
              numberOfLines={1}
              style={[
                styles.segmentedLabel,
                {
                  color: selected ? theme.colors.accent : theme.colors.textSecondary,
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

/**
 * Individual grouped table row (supports value text, chevron, badge, switch, destructive styling).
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
}) {
  const isInteractive = Boolean(onPress);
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
        <View style={styles.settingsLeftElement}>{leftElement}</View>
      ) : icon ? (
        <View
          style={[
            styles.settingsIconBox,
            { backgroundColor: theme.colors.accentSubtle },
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

      <View style={styles.settingsTextCol}>
        <Text
          numberOfLines={1}
          style={[
            styles.settingsTitle,
            { color: destructive ? theme.colors.destructive : theme.colors.text },
          ]}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            numberOfLines={2}
            style={[styles.settingsSubtitle, { color: theme.colors.textSecondary }]}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>

      <View style={styles.settingsRight}>
        {value ? (
          <Text
            numberOfLines={1}
            style={[styles.settingsValue, { color: theme.colors.textSecondary }]}
          >
            {value}
          </Text>
        ) : null}
        {badge !== undefined && badge > 0 ? (
          <CountBadge count={badge} theme={theme} />
        ) : null}
        {rightElement}
        {onSwitchChange !== undefined ? (
          <Switch
            value={Boolean(switchValue)}
            onValueChange={(val) => {
              Promise.resolve(onSwitchChange(val)).catch(() => {});
            }}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
            thumbColor="#FFFFFF"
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

/**
 * Clean native-styled bottom sheet modal for Downcast context menus & pickers.
 */
export function ActionSheetModal({
  visible,
  title,
  subtitle,
  items,
  onClose,
  theme,
}: {
  visible: boolean;
  title?: string;
  subtitle?: string;
  items: ActionSheetItem[];
  onClose: () => void;
  theme: PineTheme;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <Pressable style={styles.sheetBackdrop} onPress={onClose}>
        <Pressable
          style={[
            styles.sheetContainer,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
              paddingBottom: Math.max(18, insets.bottom + 6),
            },
          ]}
          onPress={(e) => e.stopPropagation()}
        >
          <View style={styles.sheetHandleWrap}>
            <View style={[styles.sheetHandle, { backgroundColor: theme.colors.border }]} />
          </View>

          {title ? (
            <View
              style={[
                styles.sheetHeader,
                { borderBottomColor: theme.colors.separator },
              ]}
            >
              <Text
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
          ) : null}

          <ScrollView style={{ maxHeight: 420 }} bounces={false}>
            {items.map((item, idx) => (
              <TouchableOpacity
                key={`${item.label}_${idx}`}
                activeOpacity={0.65}
                onPress={() => {
                  onClose();
                  Promise.resolve(item.onPress()).catch(() => {});
                }}
                style={[
                  styles.sheetRow,
                  idx < items.length - 1 && {
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: theme.colors.separator,
                  },
                ]}
              >
                {item.icon ? (
                  <Ionicons
                    name={item.icon}
                    size={20}
                    color={
                      item.destructive
                        ? theme.colors.destructive
                        : item.selected
                          ? theme.colors.accent
                          : theme.colors.textSecondary
                    }
                    style={{ marginRight: 12, width: 22 }}
                  />
                ) : null}
                <View style={{ flex: 1 }}>
                  <Text
                    style={[
                      styles.sheetRowLabel,
                      {
                        color: item.destructive
                          ? theme.colors.destructive
                          : item.selected
                            ? theme.colors.accent
                            : theme.colors.text,
                        fontWeight: item.selected ? '600' : '400',
                      },
                    ]}
                  >
                    {item.label}
                  </Text>
                  {item.subtitle ? (
                    <Text
                      style={[
                        styles.sheetRowSub,
                        { color: theme.colors.textSecondary },
                      ]}
                    >
                      {item.subtitle}
                    </Text>
                  ) : null}
                </View>
                {item.selected ? (
                  <Ionicons name="checkmark" size={20} color={theme.colors.accent} />
                ) : null}
              </TouchableOpacity>
            ))}
          </ScrollView>

          <TouchableOpacity
            activeOpacity={0.7}
            onPress={onClose}
            style={[
              styles.sheetCancelBtn,
              { borderTopColor: theme.colors.separator },
            ]}
          >
            <Text style={[styles.sheetCancelText, { color: theme.colors.accent }]}>
              Cancel
            </Text>
          </TouchableOpacity>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  badge: {
    minWidth: 24,
    height: 21,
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
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentedLabel: {
    fontSize: 13,
  },
  sectionWrap: {
    marginTop: 18,
  },
  sectionHeader: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.4,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  sectionCard: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sectionFooter: {
    fontSize: 12,
    lineHeight: 16,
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
    fontSize: 15,
    fontWeight: '500',
  },
  settingsSubtitle: {
    fontSize: 12,
    marginTop: 2,
    lineHeight: 16,
  },
  settingsRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  settingsValue: {
    fontSize: 14,
    maxWidth: 130,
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
    fontSize: 16,
    fontWeight: '700',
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
    fontSize: 15,
  },
  sheetRowSub: {
    fontSize: 12,
    marginTop: 2,
  },
  sheetCancelBtn: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 4,
  },
  sheetCancelText: {
    fontSize: 16,
    fontWeight: '600',
  },
});

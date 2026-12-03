import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { usePineStore } from '../store/usePineStore';
import { clampSwipeTranslation, resolveSwipeOutcome } from './swipeMath';

const IOS_DESTRUCTIVE_RED = '#FF3B30';

// Single-open-row coordinator so only one swipe row is open at a time and scrolling closes it.
let activeCloseRowFn: (() => void) | null = null;

export function closeAllOpenSwipeRows(): void {
  const fn = activeCloseRowFn;
  activeCloseRowFn = null;
  fn?.();
}

export interface SwipeToDeleteRowProps {
  enabled: boolean;
  actionLabel: string;
  actionIcon?: keyof typeof Ionicons.glyphMap;
  actionWidth?: number;
  allowFullSwipe?: boolean;
  accessibilityLabel?: string;
  onAction: () => void;
  children: React.ReactNode;
}

/**
 * Native-feeling iOS & Android Swipe-Left-to-Delete Row built on RNGH 3 `Gesture.Pan()`
 * + React Native `Animated` (`useNativeDriver: true`).
 *
 * - Horizontal-only activation (`activeOffsetX([-14, 14])`, `failOffsetY([-10, 10])`) so
 *   `FlatList` / `SectionList` / `ScrollView` vertical scrolling stays 100% buttery smooth.
 * - Enforces single-open-row across lists and auto-closes via `closeAllOpenSwipeRows()`.
 * - Supports both tap-to-confirm red action button AND full-left-swipe instant delete.
 */
export const SwipeToDeleteRow = React.memo(function SwipeToDeleteRow({
  enabled,
  actionLabel,
  actionIcon = 'trash-outline',
  actionWidth = 88,
  allowFullSwipe = true,
  accessibilityLabel,
  onAction,
  children,
}: SwipeToDeleteRowProps) {
  const translateX = useRef(new Animated.Value(0)).current;
  const offsetRef = useRef(0);
  const startOffsetRef = useRef(0);
  const fullSwipeHapticFiredRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);

  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;

  const fullSwipeThreshold = Math.max(176, actionWidth * 2.05);
  const maxLeftDrag = allowFullSwipe
    ? Math.max(fullSwipeThreshold + 44, actionWidth * 2.5)
    : actionWidth + 28;

  const fireHaptic = useCallback((style: Haptics.ImpactFeedbackStyle) => {
    if (usePineStore.getState().settings.hapticFeedback) {
      Haptics.impactAsync(style).catch(() => {});
    }
  }, []);

  const closeRow = useCallback(() => {
    offsetRef.current = 0;
    setIsOpen(false);
    Animated.spring(translateX, {
      toValue: 0,
      useNativeDriver: true,
      tension: 120,
      friction: 16,
    }).start();
  }, [translateX]);

  const openRow = useCallback(() => {
    if (activeCloseRowFn && activeCloseRowFn !== closeRow) {
      activeCloseRowFn();
    }
    activeCloseRowFn = closeRow;
    offsetRef.current = -actionWidth;
    setIsOpen(true);
    Animated.spring(translateX, {
      toValue: -actionWidth,
      useNativeDriver: true,
      tension: 120,
      friction: 16,
    }).start();
  }, [actionWidth, closeRow, translateX]);

  const triggerAction = useCallback(() => {
    if (activeCloseRowFn === closeRow) {
      activeCloseRowFn = null;
    }
    closeRow();
    fireHaptic(Haptics.ImpactFeedbackStyle.Medium);
    onActionRef.current();
  }, [closeRow, fireHaptic]);

  // Reset synchronously when disabled so an interrupted close spring never leaves stale offset if re-enabled
  useEffect(() => {
    if (!enabled) {
      if (activeCloseRowFn === closeRow) {
        activeCloseRowFn = null;
      }
      offsetRef.current = 0;
      setIsOpen(false);
      translateX.stopAnimation();
      translateX.setValue(0);
    }
  }, [enabled, closeRow, translateX]);

  useEffect(() => {
    return () => {
      if (activeCloseRowFn === closeRow) {
        activeCloseRowFn = null;
      }
    };
  }, [closeRow]);

  const panGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .enabled(enabled)
      .failOffsetY([-18, 18])
      .runOnJS(true);

    // When closed, only activate on leftward drags (and fail quickly on rightward drags so
    // iOS native stack edge swipe-back works effortlessly). When open, allow dragging both ways.
    if (isOpen) {
      pan.activeOffsetX([-10, 10]);
    } else {
      pan.activeOffsetX(-10).failOffsetX(10);
    }

    return pan
      .onBegin(() => {
        if (activeCloseRowFn && activeCloseRowFn !== closeRow) {
          activeCloseRowFn();
          activeCloseRowFn = null;
        }
        startOffsetRef.current = offsetRef.current;
        fullSwipeHapticFiredRef.current = false;
      })
      .onUpdate((e) => {
        const next = clampSwipeTranslation(
          startOffsetRef.current + e.translationX,
          actionWidth,
          maxLeftDrag
        );
        offsetRef.current = next;
        translateX.setValue(next);
        if (allowFullSwipe) {
          if (next <= -fullSwipeThreshold && !fullSwipeHapticFiredRef.current) {
            fullSwipeHapticFiredRef.current = true;
            fireHaptic(Haptics.ImpactFeedbackStyle.Light);
          } else if (next > -fullSwipeThreshold + 12) {
            fullSwipeHapticFiredRef.current = false;
          }
        }
      })
      .onEnd((e) => {
        const outcome = resolveSwipeOutcome({
          currentX: offsetRef.current,
          velocityX: e.velocityX,
          actionWidth,
          fullSwipeThreshold,
          allowFullSwipe,
        });
        if (outcome === 'full_trigger') {
          triggerAction();
        } else if (outcome === 'open') {
          openRow();
        } else {
          if (activeCloseRowFn === closeRow) {
            activeCloseRowFn = null;
          }
          closeRow();
        }
      })
      .onFinalize((_, success) => {
        if (!success && offsetRef.current !== 0 && offsetRef.current !== -actionWidth) {
          if (activeCloseRowFn === closeRow) {
            activeCloseRowFn = null;
          }
          closeRow();
        }
      });
  }, [
    enabled,
    isOpen,
    actionWidth,
    maxLeftDrag,
    fullSwipeThreshold,
    allowFullSwipe,
    closeRow,
    openRow,
    triggerAction,
    fireHaptic,
    translateX,
  ]);

  if (!enabled) {
    return <>{children}</>;
  }

  const underlayOpacity = translateX.interpolate({
    inputRange: [-4, 0],
    outputRange: [1, 0],
    extrapolate: 'clamp',
  });

  const actionOpacity = translateX.interpolate({
    inputRange: [-actionWidth, -18, 0],
    outputRange: [1, 0.85, 0],
    extrapolate: 'clamp',
  });

  const actionScale = translateX.interpolate({
    inputRange: [-actionWidth, -24, 0],
    outputRange: [1, 0.88, 0.78],
    extrapolate: 'clamp',
  });

  return (
    <View style={styles.container}>
      {/* Underlay red destructive action strip (hidden cleanly at rest to prevent subpixel bleed) */}
      <Animated.View
        style={[styles.underlay, { opacity: underlayOpacity }]}
        pointerEvents={isOpen ? 'box-none' : 'none'}
      >
        <TouchableOpacity
          activeOpacity={0.82}
          onPress={triggerAction}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel || actionLabel.replace(/\n/g, ' ')}
          style={[styles.actionBtn, { width: actionWidth }]}
        >
          <Animated.View
            style={[
              styles.actionInner,
              { opacity: actionOpacity, transform: [{ scale: actionScale }] },
            ]}
          >
            <Ionicons name={actionIcon} size={20} color="#FFFFFF" />
            <Text style={styles.actionText} numberOfLines={2}>
              {actionLabel}
            </Text>
          </Animated.View>
        </TouchableOpacity>
      </Animated.View>

      {/* Foreground swipeable content */}
      <GestureDetector gesture={panGesture}>
        <Animated.View style={{ transform: [{ translateX }] }}>
          {children}
          {isOpen ? (
            <Pressable
              onPress={() => {
                if (activeCloseRowFn === closeRow) {
                  activeCloseRowFn = null;
                }
                closeRow();
              }}
              style={StyleSheet.absoluteFill}
              accessibilityLabel="Close swipe actions"
            />
          ) : null}
        </Animated.View>
      </GestureDetector>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    position: 'relative',
    overflow: 'hidden',
  },
  underlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: IOS_DESTRUCTIVE_RED,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'stretch',
  },
  actionBtn: {
    backgroundColor: IOS_DESTRUCTIVE_RED,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  actionInner: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  actionText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700',
    textAlign: 'center',
    lineHeight: 15,
  },
});

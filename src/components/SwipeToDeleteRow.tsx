import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Animated,
  Dimensions,
  Easing,
  type LayoutChangeEvent,
  Pressable,
  type ScaledSize,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from './ScaledText';
import {
  GestureDetector,
  type PanGestureConfig,
  usePanGesture,
} from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { usePineStore } from '../store/usePineStore';
import {
  clampSwipeTranslation,
  nextMeasuredRowWidth,
  resolveSwipeOutcome,
  swipeDragLimits,
} from './swipeMath';
import { TapSlopGuard } from './TapSlopGuard';

const IOS_DESTRUCTIVE_RED = '#FF3B30';

// Single shared Dimensions listener across all mounted SwipeToDeleteRow cells instead of
// registering an individual `useWindowDimensions()` listener per list row.
let sharedWindowWidth = Dimensions.get('window').width;
const windowWidthListeners = new Set<() => void>();
let windowWidthSub: ReturnType<typeof Dimensions.addEventListener> | null = null;

function getSharedWindowWidth(): number {
  return sharedWindowWidth;
}

function subscribeSharedWindowWidth(listener: () => void): () => void {
  windowWidthListeners.add(listener);
  if (!windowWidthSub) {
    sharedWindowWidth = Dimensions.get('window').width;
    windowWidthSub = Dimensions.addEventListener('change', ({ window }: { window: ScaledSize }) => {
      if (window.width !== sharedWindowWidth) {
        sharedWindowWidth = window.width;
        for (const fn of windowWidthListeners) fn();
      }
    });
  }
  return () => {
    windowWidthListeners.delete(listener);
    if (windowWidthListeners.size === 0 && windowWidthSub) {
      windowWidthSub.remove();
      windowWidthSub = null;
    }
  };
}

function useSharedWindowWidth(): number {
  return useSyncExternalStore(
    subscribeSharedWindowWidth,
    getSharedWindowWidth,
    getSharedWindowWidth
  );
}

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

type SwipeableRowInnerProps = Omit<SwipeToDeleteRowProps, 'enabled'>;

/**
 * 120 FPS Native-Driven iOS & Android Swipe-Left-to-Delete Row built on RNGH v3
 * `usePanGesture({ useAnimated: true })` + `Animated.event(..., { useNativeDriver: true })`.
 *
 * Zero JS callbacks execute during touch movement: UIKit's pan recognizer drives
 * `dragX` directly on the native UI thread, composed with `baseOffsetX` and native
 * rubber-band `interpolate(...)`. JS runs only once on gesture begin/end.
 */
const SwipeableRowInner = React.memo(function SwipeableRowInner({
  actionLabel,
  actionIcon = 'trash-outline',
  actionWidth = 88,
  allowFullSwipe = true,
  accessibilityLabel,
  onAction,
  children,
}: SwipeableRowInnerProps) {
  const [baseOffsetX] = useState(() => new Animated.Value(0));
  const [dragX] = useState(() => new Animated.Value(0));
  const baseOffsetRef = useRef(0);
  const didDeactivateRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);

  const onActionRef = useRef(onAction);
  useEffect(() => {
    onActionRef.current = onAction;
  }, [onAction]);

  // The window resizes (iPhone Duo, iPad), so the limits follow the row's measured width.
  // Until the first layout the window width stands in: list rows span it, so on a phone the
  // guarded setter leaves `rowWidth` at 0 and avoids a post-mount second render + interpolation rebuild.
  const windowWidth = useSharedWindowWidth();
  const [rowWidth, setRowWidth] = useState(0);
  const handleRowLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const w = e.nativeEvent.layout.width;
      setRowWidth((prev) => nextMeasuredRowWidth(prev, w, windowWidth));
    },
    [windowWidth]
  );
  const { actionWidth: safeAction, fullSwipeThreshold, maxLeftDrag, maxRawDrag } = useMemo(
    () => swipeDragLimits(rowWidth || windowWidth, actionWidth, allowFullSwipe),
    [rowWidth, windowWidth, actionWidth, allowFullSwipe]
  );

  const fireHaptic = useCallback((style: Haptics.ImpactFeedbackStyle) => {
    if (usePineStore.getState().settings.hapticFeedback) {
      Haptics.impactAsync(style).catch(() => {});
    }
  }, []);

  const springTo = useCallback(
    (target: number, velocityX = 0) => {
      const clampedVel = Math.max(-1800, Math.min(1800, velocityX));
      Animated.spring(baseOffsetX, {
        toValue: target,
        velocity: clampedVel,
        stiffness: 320,
        damping: 30,
        mass: 0.85,
        useNativeDriver: true,
      }).start();
    },
    [baseOffsetX]
  );

  const closeRowRef = useRef<((velocityX?: number) => void) | null>(null);

  const closeRow = useCallback(
    (velocityX = 0) => {
      if (activeCloseRowFn === closeRowRef.current) {
        activeCloseRowFn = null;
      }
      baseOffsetRef.current = 0;
      setIsOpen(false);
      dragX.setValue(0);
      springTo(0, velocityX);
    },
    [dragX, springTo]
  );

  useEffect(() => {
    closeRowRef.current = closeRow;
  }, [closeRow]);

  const openRow = useCallback(
    (velocityX = 0) => {
      if (activeCloseRowFn && activeCloseRowFn !== closeRow) {
        activeCloseRowFn();
      }
      activeCloseRowFn = closeRow;
      baseOffsetRef.current = -safeAction;
      setIsOpen(true);
      dragX.setValue(0);
      springTo(-safeAction, velocityX);
    },
    [closeRow, dragX, safeAction, springTo]
  );

  const triggerAction = useCallback(
    (slideOutFirst: boolean) => {
      if (activeCloseRowFn === closeRow) {
        activeCloseRowFn = null;
      }
      fireHaptic(Haptics.ImpactFeedbackStyle.Medium);

      if (slideOutFirst && allowFullSwipe) {
        baseOffsetRef.current = 0;
        setIsOpen(false);
        Animated.timing(baseOffsetX, {
          toValue: -maxRawDrag,
          duration: 135,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }).start(() => {
          onActionRef.current();
          // Reset cleanly in case the row remains mounted (e.g., error alert)
          dragX.setValue(0);
          baseOffsetX.setValue(0);
        });
        return;
      }

      closeRow();
      onActionRef.current();
    },
    [allowFullSwipe, baseOffsetX, closeRow, dragX, fireHaptic, maxRawDrag]
  );

  useEffect(() => {
    return () => {
      if (activeCloseRowFn === closeRow || baseOffsetRef.current !== 0) {
        if (activeCloseRowFn === closeRow) {
          activeCloseRowFn = null;
        }
        baseOffsetRef.current = 0;
        dragX.setValue(0);
        baseOffsetX.setValue(0);
        setIsOpen(false);
      }
    };
  }, [closeRow, baseOffsetX, dragX]);

  // Native-driven event: runs strictly on UIKit / Android UI thread at 120 FPS (zero JS bridge ticks!)
  const nativeOnUpdate = useMemo(
    () =>
      Animated.event(
        [{ nativeEvent: { handlerData: { translationX: dragX } } }],
        { useNativeDriver: true }
      ) as unknown as PanGestureConfig['onUpdate'],
    [dragX]
  );

  const panConfig = useMemo<PanGestureConfig>(
    () => ({
      useAnimated: true,
      activeOffsetX: isOpen ? [-10, 10] : -10,
      failOffsetX: isOpen ? undefined : 10,
      failOffsetY: [-18, 18],
      onBegin: () => {
        didDeactivateRef.current = false;
        if (activeCloseRowFn && activeCloseRowFn !== closeRow) {
          activeCloseRowFn();
          activeCloseRowFn = null;
        }
      },
      onUpdate: nativeOnUpdate,
      onDeactivate: (e) => {
        didDeactivateRef.current = true;
        const rawCombined = baseOffsetRef.current + e.translationX;
        const clampedRaw = Math.max(-maxRawDrag, Math.min(0, rawCombined));
        // Seamless zero-jump handoff from native drag to native spring
        baseOffsetX.setValue(clampedRaw);
        dragX.setValue(0);

        if (e.canceled) {
          if (baseOffsetRef.current < 0) {
            openRow(0);
          } else {
            closeRow(0);
          }
          return;
        }

        const visualX = clampSwipeTranslation(rawCombined, safeAction, maxLeftDrag);
        const outcome = resolveSwipeOutcome({
          currentX: visualX,
          velocityX: e.velocityX,
          actionWidth: safeAction,
          fullSwipeThreshold,
          allowFullSwipe,
        });

        if (outcome === 'full_trigger') {
          triggerAction(true);
        } else if (outcome === 'open') {
          openRow(e.velocityX);
        } else {
          closeRow(e.velocityX);
        }
      },
      onFinalize: () => {
        if (!didDeactivateRef.current) {
          dragX.setValue(0);
        }
      },
    }),
    [
      isOpen,
      closeRow,
      openRow,
      baseOffsetX,
      dragX,
      nativeOnUpdate,
      maxRawDrag,
      safeAction,
      maxLeftDrag,
      fullSwipeThreshold,
      allowFullSwipe,
      triggerAction,
    ]
  );

  const panGesture = usePanGesture(panConfig);

  const rawTotalX = useMemo(
    () => Animated.add(baseOffsetX, dragX),
    [baseOffsetX, dragX]
  );

  const translateX = useMemo(
    () =>
      rawTotalX.interpolate({
        inputRange: [-maxRawDrag, -safeAction, 0, 1],
        outputRange: [-maxLeftDrag, -safeAction, 0, 0],
        extrapolate: 'clamp',
      }),
    [rawTotalX, maxRawDrag, safeAction, maxLeftDrag]
  );

  const underlayOpacity = useMemo(
    () =>
      translateX.interpolate({
        inputRange: [-4, 0],
        outputRange: [1, 0],
        extrapolate: 'clamp',
      }),
    [translateX]
  );

  const actionOpacity = useMemo(
    () =>
      translateX.interpolate({
        inputRange: [-safeAction, -18, 0],
        outputRange: [1, 0.85, 0],
        extrapolate: 'clamp',
      }),
    [translateX, safeAction]
  );

  const actionScale = useMemo(
    () =>
      translateX.interpolate({
        inputRange: [-safeAction, -24, 0],
        outputRange: [1, 0.88, 0.78],
        extrapolate: 'clamp',
      }),
    [translateX, safeAction]
  );

  return (
    <View style={styles.container} onLayout={handleRowLayout}>
      {/* Underlay red destructive action strip (hidden cleanly at rest to prevent subpixel bleed).
          No pan covers it, so its own guard ends the press when the finger travels: a right
          drag that starts on the action, to close the row, never deletes. */}
      <Animated.View
        style={[styles.underlay, { opacity: underlayOpacity }]}
        pointerEvents={isOpen ? 'box-none' : 'none'}
      >
        <TapSlopGuard style={styles.actionGuard}>
          <TouchableOpacity
            activeOpacity={0.82}
            onPress={() => triggerAction(true)}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel || actionLabel.replace(/\n/g, ' ')}
            style={[styles.actionBtn, { width: safeAction }]}
          >
            <Animated.View
              style={[
                styles.actionInner,
                { opacity: actionOpacity, transform: [{ scale: actionScale }] },
              ]}
            >
              <Ionicons name={actionIcon} size={20} color="#FFFFFF" />
              <Text chrome style={styles.actionText} numberOfLines={2}>
                {actionLabel}
              </Text>
            </Animated.View>
          </TouchableOpacity>
        </TapSlopGuard>
      </Animated.View>

      {/* Foreground swipeable content. The guard ends the press inside once the finger
          travels, so a swipe whose pan failed never counts as a tap. The close overlay
          stays outside the guard: any touch on an open row may close it. */}
      <GestureDetector gesture={panGesture}>
        <Animated.View style={{ transform: [{ translateX }] }}>
          <TapSlopGuard>{children}</TapSlopGuard>
          {isOpen ? (
            <Pressable
              onPress={() => closeRow()}
              style={StyleSheet.absoluteFill}
              accessibilityLabel="Close swipe actions"
            />
          ) : null}
        </Animated.View>
      </GestureDetector>
    </View>
  );
});

export const SwipeToDeleteRow = React.memo(function SwipeToDeleteRow({
  enabled,
  ...rest
}: SwipeToDeleteRowProps) {
  if (!enabled) {
    // No pan here, so a horizontal drag fails no gesture and nothing cancels the press:
    // the guard is all that stops a long drag across the row from counting as a tap.
    return <TapSlopGuard>{rest.children}</TapSlopGuard>;
  }
  return <SwipeableRowInner {...rest} />;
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
  // Lays the button out as the underlay row does, so it still spans the row's full height.
  actionGuard: {
    flexDirection: 'row',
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

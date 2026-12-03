/**
 * Pure horizontal tap-zone resolver for Spruce's full-screen player stage.
 * Zero React Native / Expo imports so it is 100% unit-testable in Node.
 */

export type PlayerTapZone = 'left' | 'center' | 'right';

/**
 * Splits the player stage horizontally into:
 *  - 'left'   (0% .. <edgeRatio): Media-Skip Backward interval
 *  - 'center' (edgeRatio .. 1-edgeRatio): Double-tap Play / Pause
 *  - 'right'  (>1-edgeRatio .. 100%): Media-Skip Forward interval
 */
export function resolvePlayerTapZone(
  x: number,
  stageWidth: number,
  edgeRatio = 0.35
): PlayerTapZone {
  if (!Number.isFinite(x) || !Number.isFinite(stageWidth) || stageWidth <= 0) {
    return 'center';
  }
  const safeRatio = Number.isFinite(edgeRatio)
    ? Math.min(0.45, Math.max(0.2, edgeRatio))
    : 0.35;
  const leftEdge = stageWidth * safeRatio;
  const rightEdge = stageWidth * (1 - safeRatio);
  if (x < leftEdge) return 'left';
  if (x > rightEdge) return 'right';
  return 'center';
}

/**
 * App-side feature switches for full-track DAI alignment (Revision 2 / ADR-051).
 *
 * - `DAI_TRACK_V2_ENABLED`: Tier A (full-track timing + listener-only Skip Ad buttons).
 *   Turning this off reverts cleanly to ADR-049 v1 anchor alignment with zero binary track fetches.
 * - `DAI_TIER_B_ENABLED`: Tier B (confirmed-ad library auto-skip of listener-only insertions).
 *   Ships OFF by default until the real-cuts gate passes.
 */

export const DAI_TRACK_V2_ENABLED = true;
export const DAI_TIER_B_ENABLED = false;

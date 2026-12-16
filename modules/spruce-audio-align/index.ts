import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

/**
 * One decoded window of a downloaded file: `dai-fp-v1` descriptors (ADR-047) at each phase. In
 * phase p of P, descriptor k sits at `startSec + (k + p / P) * 0.064` s in the file; each phase is
 * the descriptors' little-endian uint16 base64, the same form as the server's anchors.
 */
export interface FingerprintWindow {
  startSec: number;
  phases: string[];
  /** The whole file's length as the decoder measured it. */
  fileDurationSec: number;
}

interface SpruceAudioAlignNativeModule {
  fingerprintWindow(fileUri: string, startSec: number, durationSec: number, phases: number): Promise<unknown>;
}

const nativeModule =
  Platform.OS === 'ios' || Platform.OS === 'android'
    ? requireOptionalNativeModule<SpruceAudioAlignNativeModule>('SpruceAudioAlign')
    : null;

/** The longest window one call decodes, and the most phases. */
export const MAX_WINDOW_SEC = 300;
export const MAX_PHASES = 4;

/** False in Expo Go, on the web and in tests: alignment then never runs. */
export function isAudioAlignAvailable(): boolean {
  return nativeModule !== null;
}

function toWindow(raw: unknown): FingerprintWindow {
  const w = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const { startSec, phases, fileDurationSec } = w;
  if (
    typeof startSec !== 'number' ||
    !Array.isArray(phases) ||
    !phases.every((p) => typeof p === 'string') ||
    typeof fileDurationSec !== 'number'
  ) {
    throw new Error('The audio decoder returned an unexpected window.');
  }
  return { startSec, phases: phases as string[], fileDurationSec };
}

/**
 * Decodes `durationSec` (at most 300 s) of a downloaded file from `startSec` and fingerprints
 * it at `phases` phases (1 to 4). `fileUri` is a `file://` URI or an absolute path. Rejects when
 * the module is missing or the file cannot be read.
 */
export async function fingerprintWindow(
  fileUri: string,
  startSec: number,
  durationSec: number,
  phases: number
): Promise<FingerprintWindow> {
  if (!nativeModule) throw new Error('The audio decoder is not in this build.');
  const phaseCount = Math.min(MAX_PHASES, Math.max(1, Math.round(phases)));
  return toWindow(await nativeModule.fingerprintWindow(fileUri, startSec, Math.min(MAX_WINDOW_SEC, durationSec), phaseCount));
}

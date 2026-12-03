import type React from 'react';
import { Platform, type StyleProp, type ViewStyle } from 'react-native';
import {
  type EventSubscription,
  requireNativeViewManager,
  requireOptionalNativeModule,
} from 'expo-modules-core';

export interface SystemVolumeEvent {
  volume: number;
}

export interface VoiceResultEvent {
  text: string;
  isFinal: boolean;
}

export interface VoiceStateEvent {
  listening: boolean;
}

export interface VoiceErrorEvent {
  message: string;
  denied?: boolean;
}

export interface StartVoiceRecognitionResult {
  started: boolean;
  denied?: boolean;
  error?: string;
}

interface PineSystemVolumeNativeModule {
  isHardwareVolumeViewSupported(): boolean;
  isNativeVoiceBoostSupported(): boolean;
  isVoiceRecognitionSupported(): boolean;
  configureSpokenAudioSession(): boolean;
  setVoiceBoostEnabled(enabled: boolean): boolean;
  setVoiceBoostActive(active: boolean): boolean;
  setSmartSpeedSamplingEnabled?(enabled: boolean): boolean;
  excludePodcastDatabaseFromICloudBackup?(): boolean;
  getSystemVolume(): number;
  setSystemVolume(level: number): void;
  startVoiceRecognition(): Promise<StartVoiceRecognitionResult>;
  stopVoiceRecognition(): boolean;
  addListener(
    eventName: 'onVolumeChange',
    listener: (event: SystemVolumeEvent) => void
  ): EventSubscription;
  addListener(
    eventName: 'onVoiceResult',
    listener: (event: VoiceResultEvent) => void
  ): EventSubscription;
  addListener(
    eventName: 'onVoiceState',
    listener: (event: VoiceStateEvent) => void
  ): EventSubscription;
  addListener(
    eventName: 'onVoiceError',
    listener: (event: VoiceErrorEvent) => void
  ): EventSubscription;
}

export interface PineSystemVolumeViewProps {
  minimumTrackTintColor?: string;
  maximumTrackTintColor?: string;
  thumbTintColor?: string;
  style?: StyleProp<ViewStyle>;
}

export interface PineAirPlayRoutePickerViewProps {
  tint?: string;
  activeTint?: string;
  prioritizeVideoDevices?: boolean;
  style?: StyleProp<ViewStyle>;
}

const nativeModule =
  requireOptionalNativeModule<PineSystemVolumeNativeModule>('PineSystemVolume');

let cachedVolumeView: React.ComponentType<PineSystemVolumeViewProps> | null | undefined;
let cachedAirPlayView:
  | React.ComponentType<PineAirPlayRoutePickerViewProps>
  | null
  | undefined;

export function hasNativeSystemVolumeModule(): boolean {
  return nativeModule !== null;
}

export function isNativeVolumeViewAvailable(): boolean {
  if (Platform.OS !== 'ios' || !nativeModule) return false;
  try {
    return Boolean(nativeModule.isHardwareVolumeViewSupported());
  } catch {
    return false;
  }
}

export function isNativeVoiceBoostSupported(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.isNativeVoiceBoostSupported());
  } catch {
    return false;
  }
}

export function configureSpokenAudioSession(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.configureSpokenAudioSession());
  } catch {
    return false;
  }
}

export function setNativeVoiceBoostEnabled(enabled: boolean): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.setVoiceBoostEnabled(enabled));
  } catch {
    return false;
  }
}

export function setNativeVoiceBoostActive(active: boolean): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.setVoiceBoostActive(active));
  } catch {
    return false;
  }
}

export function setNativeSmartSpeedSamplingEnabled(enabled: boolean): boolean {
  if (!nativeModule || typeof nativeModule.setSmartSpeedSamplingEnabled !== 'function') {
    return false;
  }
  try {
    return Boolean(nativeModule.setSmartSpeedSamplingEnabled(enabled));
  } catch {
    return false;
  }
}

export function excludePodcastDatabaseFromICloudBackup(): boolean {
  if (
    Platform.OS !== 'ios' ||
    !nativeModule ||
    typeof nativeModule.excludePodcastDatabaseFromICloudBackup !== 'function'
  ) {
    return false;
  }
  try {
    return Boolean(nativeModule.excludePodcastDatabaseFromICloudBackup());
  } catch {
    return false;
  }
}

export function getNativeSystemVolumeView(): React.ComponentType<PineSystemVolumeViewProps> | null {
  if (!isNativeVolumeViewAvailable()) return null;
  if (cachedVolumeView === undefined) {
    try {
      cachedVolumeView = requireNativeViewManager<PineSystemVolumeViewProps>(
        'PineSystemVolume',
        'PineSystemVolumeView'
      );
    } catch {
      cachedVolumeView = null;
    }
  }
  return cachedVolumeView;
}

export function getNativeAirPlayRoutePickerView(): React.ComponentType<PineAirPlayRoutePickerViewProps> | null {
  if (Platform.OS !== 'ios' || !nativeModule) return null;
  if (cachedAirPlayView === undefined) {
    try {
      cachedAirPlayView = requireNativeViewManager<PineAirPlayRoutePickerViewProps>(
        'PineSystemVolume',
        'PineAirPlayRoutePickerView'
      );
    } catch {
      cachedAirPlayView = null;
    }
  }
  return cachedAirPlayView;
}

export function getSystemVolume(): number | null {
  if (!nativeModule) return null;
  try {
    const value = nativeModule.getSystemVolume();
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
  } catch {
    return null;
  }
}

export function setSystemVolume(level: number): boolean {
  if (!nativeModule) return false;
  try {
    const clamped = Math.max(0, Math.min(1, level));
    nativeModule.setSystemVolume(clamped);
    return true;
  } catch {
    return false;
  }
}

export function addSystemVolumeListener(
  listener: (event: SystemVolumeEvent) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onVolumeChange', (evt) => {
      if (evt && typeof evt.volume === 'number' && Number.isFinite(evt.volume)) {
        listener({ volume: Math.max(0, Math.min(1, evt.volume)) });
      }
    });
  } catch {
    return null;
  }
}

export function isVoiceRecognitionSupported(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.isVoiceRecognitionSupported());
  } catch {
    return false;
  }
}

export async function startVoiceRecognition(): Promise<StartVoiceRecognitionResult> {
  if (!nativeModule) {
    return {
      started: false,
      error: 'Voice search requires a native Spruce iOS or Android build.',
    };
  }
  try {
    return await nativeModule.startVoiceRecognition();
  } catch (err) {
    return {
      started: false,
      error: err instanceof Error ? err.message : 'Unable to start voice recognition.',
    };
  }
}

export function stopVoiceRecognition(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.stopVoiceRecognition());
  } catch {
    return false;
  }
}

export function addVoiceResultListener(
  listener: (event: VoiceResultEvent) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onVoiceResult', (evt) => {
      if (evt && typeof evt.text === 'string') {
        listener({ text: evt.text, isFinal: Boolean(evt.isFinal) });
      }
    });
  } catch {
    return null;
  }
}

export function addVoiceStateListener(
  listener: (event: VoiceStateEvent) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onVoiceState', (evt) => {
      listener({ listening: Boolean(evt?.listening) });
    });
  } catch {
    return null;
  }
}

export function addVoiceErrorListener(
  listener: (event: VoiceErrorEvent) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onVoiceError', (evt) => {
      if (evt && typeof evt.message === 'string') {
        listener({ message: evt.message, denied: Boolean(evt.denied) });
      }
    });
  } catch {
    return null;
  }
}

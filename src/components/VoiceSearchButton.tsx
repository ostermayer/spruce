import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  Linking,
  StyleSheet,
  TouchableOpacity,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import {
  addVoiceErrorListener,
  addVoiceResultListener,
  addVoiceStateListener,
  startVoiceRecognition,
  stopVoiceRecognition,
} from '../../modules/pine-system-volume';
import { usePineStore } from '../store/usePineStore';
import { audioController } from '../engine/playback/audioController';

export interface VoiceSearchButtonProps {
  onTranscript: (text: string, isFinal: boolean) => void;
  disabled?: boolean;
  size?: number;
}

const RED_MIC_COLOR = '#E53935';
const RED_MIC_ACTIVE_COLOR = '#C62828';

/**
 * Reusable red circular Voice-to-Text microphone button for Pine's Search bars.
 * - Uses native on-device iOS Speech.framework & Android SpeechRecognizer
 * - Pauses podcast playback while listening so audio never bleeds into the mic, then resumes it
 * - Streams live partial transcripts into `onTranscript(text, false)` and commits `onTranscript(text, true)` on stop/silence
 */
export function VoiceSearchButton({
  onTranscript,
  disabled = false,
  size = 32,
}: VoiceSearchButtonProps) {
  const [listening, setListening] = useState(false);
  const [pulseAnim] = useState(() => new Animated.Value(1));
  const listeningRef = useRef(false);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);
  const ownsSessionRef = useRef(false);
  const sessionGenRef = useRef(0);
  // Set only when dictation paused the audio, so playback the user paused stays paused.
  const pausedPlaybackRef = useRef(false);
  // Native results always reach the latest `onTranscript` without re-subscribing.
  const emitTranscript = useEffectEvent(onTranscript);

  const resumePlaybackAfterDictation = useCallback(() => {
    if (!pausedPlaybackRef.current) return;
    pausedPlaybackRef.current = false;
    const { playback, togglePlayPause } = usePineStore.getState();
    if (playback.currentEpisodeId && !playback.isPlaying) {
      togglePlayPause().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!listening) {
      pulseAnim.stopAnimation();
      pulseAnim.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, {
          toValue: 1.14,
          duration: 520,
          useNativeDriver: true,
        }),
        Animated.timing(pulseAnim, {
          toValue: 1.0,
          duration: 520,
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [listening, pulseAnim]);

  useEffect(() => {
    const resultSub = addVoiceResultListener(({ text, isFinal }) => {
      if (!ownsSessionRef.current) return;
      emitTranscript(text, isFinal);
      if (isFinal) {
        ownsSessionRef.current = false;
        listeningRef.current = false;
        setListening(false);
        resumePlaybackAfterDictation();
      }
    });

    const stateSub = addVoiceStateListener(({ listening: nextListening }) => {
      if (!ownsSessionRef.current && nextListening) return;
      listeningRef.current = nextListening;
      setListening(nextListening);
      if (!nextListening) {
        ownsSessionRef.current = false;
        // A stale "stopped" event can arrive while a new session starts; the mic must stay quiet.
        if (!startingRef.current) resumePlaybackAfterDictation();
      }
    });

    const errorSub = addVoiceErrorListener(({ message, denied }) => {
      if (!ownsSessionRef.current) return;
      ownsSessionRef.current = false;
      listeningRef.current = false;
      setListening(false);
      resumePlaybackAfterDictation();
      if (denied) {
        Alert.alert('Microphone Permission Needed', message, [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Open Settings',
            onPress: () => Linking.openSettings().catch(() => {}),
          },
        ]);
      } else if (message) {
        Alert.alert('Voice Search', message);
      }
    });

    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      resultSub?.remove();
      stateSub?.remove();
      errorSub?.remove();
      const hadSession = ownsSessionRef.current || listeningRef.current;
      ownsSessionRef.current = false;
      startingRef.current = false;
      listeningRef.current = false;
      setListening(false);
      if (hadSession) {
        stopVoiceRecognition();
      }
      resumePlaybackAfterDictation();
    };
  }, [resumePlaybackAfterDictation]);

  const handlePress = async () => {
    if (disabled || startingRef.current) return;
    const store = usePineStore.getState();
    if (store.settings.hapticFeedback) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }

    if (listeningRef.current) {
      ownsSessionRef.current = false;
      listeningRef.current = false;
      setListening(false);
      stopVoiceRecognition();
      resumePlaybackAfterDictation();
      return;
    }

    // Pause active podcast audio so playback doesn't bleed into dictation
    if (store.playback.isPlaying) {
      store.pausePlayback();
      pausedPlaybackRef.current = true;
    }

    const myGen = ++sessionGenRef.current;
    startingRef.current = true;
    ownsSessionRef.current = true;
    try {
      const res = await startVoiceRecognition();
      // Voice search may have just been allowed the microphone, which Smart Speed reads with.
      audioController.refreshAudioAccess();
      if (!mountedRef.current || sessionGenRef.current !== myGen) {
        if (res.started && !ownsSessionRef.current) {
          stopVoiceRecognition();
        }
        if (!ownsSessionRef.current) {
          resumePlaybackAfterDictation();
        }
        return;
      }
      if (!res.started) {
        ownsSessionRef.current = false;
        listeningRef.current = false;
        setListening(false);
        resumePlaybackAfterDictation();
        if (res.denied) {
          Alert.alert(
            'Microphone Permission Needed',
            res.error || 'Enable microphone and speech recognition access in Settings.',
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Open Settings',
                onPress: () => Linking.openSettings().catch(() => {}),
              },
            ]
          );
        } else if (res.error) {
          Alert.alert('Voice Search Unavailable', res.error);
        }
      }
    } finally {
      if (sessionGenRef.current === myGen) {
        startingRef.current = false;
      }
    }
  };

  return (
    <Animated.View style={{ transform: [{ scale: pulseAnim }] }}>
      <TouchableOpacity
        onPress={() => {
          handlePress().catch(() => {});
        }}
        disabled={disabled}
        activeOpacity={0.78}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={listening ? 'Stop voice search' : 'Speak search query'}
        style={[
          styles.button,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: listening ? RED_MIC_ACTIVE_COLOR : RED_MIC_COLOR,
            opacity: disabled ? 0.5 : 1,
          },
        ]}
      >
        <Ionicons
          name={listening ? 'stop' : 'mic'}
          size={Math.round(size * 0.54)}
          color="#FFFFFF"
        />
      </TouchableOpacity>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  button: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});

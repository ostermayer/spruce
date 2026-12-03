/**
 * Idempotent postinstall patch for expo-audio iOS AudioTapProcessor.m:
 * Integrates Pine's real-time, lock-free 2-Stage Bidirectional Broadcast "Voice Boost & Leveling"
 * DSP right inside the existing MTAudioProcessingTap (runs AFTER Smart Speed's sampleBufferCallback):
 *   - Stage 0: Broadcast Vocal EQ (80 Hz HPF + 200 Hz +1.5 dB warmth + 3.0 kHz +2.5 dB presence)
 *   - Stage 1: Slow Speech-Gated Bidirectional AGC targeting -16 dBFS (cuts loud voices down up
 *     to -12 dB w/ ~130 ms attack, boosts quiet voices up to +14 dB w/ ~550 ms release, freezes
 *     gain below -50 dBFS so silence/hiss is NEVER amplified)
 *   - Stage 2: Fast peak protection (5 ms attack, 4:1 above -6 dBFS) + -1.0 dBFS tanh soft limiter
 *
 * Includes full safety guards: mBitsPerChannel == 32 check, mDataByteSize bounds clamp,
 * *numberFramesOut passed to Smart Speed callback, and CFRelease(_audioProcessingTap) on teardown.
 */
const fs = require('fs');
const path = require('path');

const MARKER = 'PINE_VOICE_BOOST_DSP_V4';

const targetFile = path.join(
  __dirname,
  '..',
  'node_modules',
  'expo-audio',
  'ios',
  'AudioTapProcessor.m'
);

if (!fs.existsSync(targetFile)) {
  process.exit(0);
}

const original = fs.readFileSync(targetFile, 'utf8');
if (original.includes(MARKER)) {
  process.exit(0);
}

const patchedSource = `// Copyright 2016-present 650 Industries. All rights reserved.
// ${MARKER} — Pine 2-Stage Bidirectional Broadcast Voice Boost & Leveling DSP

#import "AudioTapProcessor.h"
#import <AudioToolbox/AudioToolbox.h>
#import <math.h>
#import <os/lock.h>
#import <stdatomic.h>

NS_ASSUME_NONNULL_BEGIN

#define PINE_MAX_DSP_CHANNELS 8

typedef struct PineBiquadCoeffs {
  float b0, b1, b2, a1, a2;
} PineBiquadCoeffs;

typedef struct PineBiquadState {
  float x1, x2, y1, y2;
} PineBiquadState;

typedef struct PineVoiceBoostDSP {
  double sampleRate;
  PineBiquadCoeffs hpf;
  PineBiquadCoeffs warmth;
  PineBiquadCoeffs presence;
  PineBiquadState hpfState[PINE_MAX_DSP_CHANNELS];
  PineBiquadState warmthState[PINE_MAX_DSP_CHANNELS];
  PineBiquadState presenceState[PINE_MAX_DSP_CHANNELS];
  float speechRmsDb;
  float agcGainDb;
  float peakEnvDb;
  float peakAttackCoeff;
  float peakReleaseCoeff;
  Boolean initialized;
} PineVoiceBoostDSP;

typedef struct AVAudioTapProcessorContext {
  Boolean isNonInterleaved;
  Boolean supportedTapProcessingFormat;
  void *self;
  _Atomic BOOL isValid;
  PineVoiceBoostDSP dsp;
} AVAudioTapProcessorContext;

static _Atomic BOOL gPineVoiceBoostEnabled = YES;
static _Atomic BOOL gPineSmartSpeedSamplingEnabled = NO;
static dispatch_once_t gPineVoiceBoostOnce;

static void pineEnsureVoiceBoostObserver(void) {
  dispatch_once(&gPineVoiceBoostOnce, ^{
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    if ([defaults objectForKey:@"PineVoiceBoostEnabled"] != nil) {
      BOOL initial = [defaults boolForKey:@"PineVoiceBoostEnabled"];
      atomic_store_explicit(&gPineVoiceBoostEnabled, initial, memory_order_relaxed);
    }
    if ([defaults objectForKey:@"PineSmartSpeedSamplingEnabled"] != nil) {
      BOOL initialSampling = [defaults boolForKey:@"PineSmartSpeedSamplingEnabled"];
      atomic_store_explicit(&gPineSmartSpeedSamplingEnabled, initialSampling, memory_order_relaxed);
    }
    [[NSNotificationCenter defaultCenter]
      addObserverForName:@"PineVoiceBoostChangedNotification"
                  object:nil
                   queue:nil
              usingBlock:^(NSNotification *note) {
                NSNumber *val = note.userInfo[@"enabled"];
                if (val != nil) {
                  atomic_store_explicit(&gPineVoiceBoostEnabled, [val boolValue], memory_order_relaxed);
                }
              }];
    [[NSNotificationCenter defaultCenter]
      addObserverForName:@"PineSmartSpeedSamplingChangedNotification"
                  object:nil
                   queue:nil
              usingBlock:^(NSNotification *note) {
                NSNumber *val = note.userInfo[@"enabled"];
                if (val != nil) {
                  atomic_store_explicit(&gPineSmartSpeedSamplingEnabled, [val boolValue], memory_order_relaxed);
                }
              }];
  });
}

static PineBiquadCoeffs pineDesignHighPass(double fs, double f0, double q) {
  double w0 = 2.0 * M_PI * f0 / fs;
  double cosw = cos(w0);
  double sinw = sin(w0);
  double alpha = sinw / (2.0 * q);
  double b0 = (1.0 + cosw) * 0.5;
  double b1 = -(1.0 + cosw);
  double b2 = (1.0 + cosw) * 0.5;
  double a0 = 1.0 + alpha;
  double a1 = -2.0 * cosw;
  double a2 = 1.0 - alpha;
  PineBiquadCoeffs c = {
    (float)(b0 / a0), (float)(b1 / a0), (float)(b2 / a0),
    (float)(a1 / a0), (float)(a2 / a0)
  };
  return c;
}

static PineBiquadCoeffs pineDesignPeakingEq(double fs, double f0, double q, double gainDb) {
  double A = pow(10.0, gainDb / 40.0);
  double w0 = 2.0 * M_PI * f0 / fs;
  double cosw = cos(w0);
  double sinw = sin(w0);
  double alpha = sinw / (2.0 * q);
  double b0 = 1.0 + alpha * A;
  double b1 = -2.0 * cosw;
  double b2 = 1.0 - alpha * A;
  double a0 = 1.0 + alpha / A;
  double a1 = -2.0 * cosw;
  double a2 = 1.0 - alpha / A;
  PineBiquadCoeffs c = {
    (float)(b0 / a0), (float)(b1 / a0), (float)(b2 / a0),
    (float)(a1 / a0), (float)(a2 / a0)
  };
  return c;
}

static inline float pineProcessBiquad(float x, const PineBiquadCoeffs *c, PineBiquadState *s) {
  float y = c->b0 * x + c->b1 * s->x1 + c->b2 * s->x2 - c->a1 * s->y1 - c->a2 * s->y2;
  if (fabsf(y) < 1e-20f) y = 0.0f;
  s->x2 = s->x1;
  s->x1 = x;
  s->y2 = s->y1;
  s->y1 = y;
  return y;
}

static void pineInitVoiceBoostDSP(PineVoiceBoostDSP *dsp, double sampleRate) {
  double fs = (sampleRate >= 8000.0 && sampleRate <= 192000.0) ? sampleRate : 44100.0;
  memset(dsp, 0, sizeof(PineVoiceBoostDSP));
  dsp->sampleRate = fs;
  dsp->hpf = pineDesignHighPass(fs, 80.0, 0.70710678);
  dsp->warmth = pineDesignPeakingEq(fs, 200.0, 1.0, 1.5);
  dsp->presence = pineDesignPeakingEq(fs, 3000.0, 0.85, 2.5);
  dsp->speechRmsDb = -20.0f;
  dsp->agcGainDb = 0.0f;
  dsp->peakEnvDb = -40.0f;
  // Fast Stage-2 peak follower: 5 ms attack, 60 ms release
  dsp->peakAttackCoeff = expf((float)(-1.0 / (0.005 * fs)));
  dsp->peakReleaseCoeff = expf((float)(-1.0 / (0.060 * fs)));
  dsp->initialized = true;
}

static inline float pineSoftLimit(float x) {
  const float knee = 0.75f;
  const float ceiling = 0.89125f; // -1.0 dBFS
  const float headroom = ceiling - knee;
  float ax = fabsf(x);
  if (ax <= knee) return x;
  float excess = (ax - knee) / headroom;
  float limited = knee + headroom * tanhf(excess);
  return x >= 0.0f ? limited : -limited;
}

static void pineUpdateBlockAgc(PineVoiceBoostDSP *dsp, float blockRms, CMItemCount frameCount) {
  float instDb = 20.0f * log10f(blockRms + 1e-6f);
  // Speech gate: freeze AGC gain below -50 dBFS so background room noise is NEVER amplified
  if (instDb < -50.0f) {
    return;
  }
  double dtSec = (double)frameCount / dsp->sampleRate;
  if (dtSec < 0.001) dtSec = 0.001;
  if (dtSec > 0.2) dtSec = 0.2;

  float rmsAlpha = 1.0f - expf((float)(-dtSec / 0.180));
  dsp->speechRmsDb += rmsAlpha * (instDb - dsp->speechRmsDb);

  // Target -16 dBFS with 0.85 slope, bounded [-12 dB cut .. +14 dB boost]
  float desiredDb = (-16.0f - dsp->speechRmsDb) * 0.85f;
  if (desiredDb < -12.0f) desiredDb = -12.0f;
  if (desiredDb > 14.0f) desiredDb = 14.0f;

  // Fast attack (~130 ms) for loud voices, smooth release (~550 ms) for quiet voices
  double tauSec = (desiredDb < dsp->agcGainDb) ? 0.130 : 0.550;
  float gainAlpha = 1.0f - expf((float)(-dtSec / tauSec));
  dsp->agcGainDb += gainAlpha * (desiredDb - dsp->agcGainDb);
}

static void pineProcessVoiceBoostInPlace(
  AVAudioTapProcessorContext *context,
  AudioBufferList *bufferList,
  CMItemCount numberFrames
) {
  if (!context->supportedTapProcessingFormat || !context->dsp.initialized || numberFrames <= 0) {
    return;
  }
  PineVoiceBoostDSP *dsp = &context->dsp;
  UInt32 numBuffers = bufferList->mNumberBuffers;
  if (numBuffers == 0) return;

  if (context->isNonInterleaved) {
    UInt32 chCount = numBuffers > PINE_MAX_DSP_CHANNELS ? PINE_MAX_DSP_CHANNELS : numBuffers;
    float *ptrs[PINE_MAX_DSP_CHANNELS];
    CMItemCount safeFrames = numberFrames;
    for (UInt32 c = 0; c < chCount; c++) {
      ptrs[c] = (float *)bufferList->mBuffers[c].mData;
      if (!ptrs[c]) return;
      CMItemCount maxChFrames = (CMItemCount)(bufferList->mBuffers[c].mDataByteSize / sizeof(float));
      if (maxChFrames < safeFrames) safeFrames = maxChFrames;
    }
    if (safeFrames <= 0) return;

    // Pass 1: Broadcast Vocal EQ + block RMS measurement
    double sumSq = 0.0;
    for (CMItemCount i = 0; i < safeFrames; i++) {
      for (UInt32 c = 0; c < chCount; c++) {
        float s = ptrs[c][i];
        s = pineProcessBiquad(s, &dsp->hpf, &dsp->hpfState[c]);
        s = pineProcessBiquad(s, &dsp->warmth, &dsp->warmthState[c]);
        s = pineProcessBiquad(s, &dsp->presence, &dsp->presenceState[c]);
        ptrs[c][i] = s;
        sumSq += (double)s * (double)s;
      }
    }
    float blockRms = sqrtf((float)(sumSq / (double)(safeFrames * chCount)));
    float prevGainLin = powf(10.0f, dsp->agcGainDb * 0.05f);
    pineUpdateBlockAgc(dsp, blockRms, safeFrames);
    float nextGainLin = powf(10.0f, dsp->agcGainDb * 0.05f);
    float gainStep = (nextGainLin - prevGainLin) / (float)safeFrames;

    // Pass 2: Smoothly ramped Stage-1 AGC + fast Stage-2 peak protection + -1 dBFS brickwall limiter
    float curAgcLin = prevGainLin;
    for (CMItemCount i = 0; i < safeFrames; i++) {
      curAgcLin += gainStep;
      float peak = 0.0f;
      for (UInt32 c = 0; c < chCount; c++) {
        float a = fabsf(ptrs[c][i] * curAgcLin);
        if (a > peak) peak = a;
      }
      float peakDb = 20.0f * log10f(peak + 1e-6f);
      float coeff = peakDb > dsp->peakEnvDb ? dsp->peakAttackCoeff : dsp->peakReleaseCoeff;
      dsp->peakEnvDb = coeff * dsp->peakEnvDb + (1.0f - coeff) * peakDb;

      float peakGainLin = 1.0f;
      if (dsp->peakEnvDb > -6.0f) {
        float overDb = dsp->peakEnvDb + 6.0f;
        float cutDb = -(overDb * 0.75f); // 4:1 fast peak safety
        peakGainLin = powf(10.0f, cutDb * 0.05f);
      }
      float totalLin = curAgcLin * peakGainLin;
      for (UInt32 c = 0; c < chCount; c++) {
        ptrs[c][i] = pineSoftLimit(ptrs[c][i] * totalLin);
      }
    }
  } else {
    AudioBuffer *buf = &bufferList->mBuffers[0];
    float *data = (float *)buf->mData;
    UInt32 chCount = buf->mNumberChannels;
    if (!data || chCount == 0) return;
    CMItemCount maxBufFrames = (CMItemCount)(buf->mDataByteSize / (sizeof(float) * chCount));
    CMItemCount safeFrames = numberFrames < maxBufFrames ? numberFrames : maxBufFrames;
    if (safeFrames <= 0) return;
    UInt32 dspCh = chCount > PINE_MAX_DSP_CHANNELS ? PINE_MAX_DSP_CHANNELS : chCount;

    double sumSq = 0.0;
    for (CMItemCount i = 0; i < safeFrames; i++) {
      CMItemCount base = i * chCount;
      for (UInt32 c = 0; c < dspCh; c++) {
        float s = data[base + c];
        s = pineProcessBiquad(s, &dsp->hpf, &dsp->hpfState[c]);
        s = pineProcessBiquad(s, &dsp->warmth, &dsp->warmthState[c]);
        s = pineProcessBiquad(s, &dsp->presence, &dsp->presenceState[c]);
        data[base + c] = s;
        sumSq += (double)s * (double)s;
      }
    }
    float blockRms = sqrtf((float)(sumSq / (double)(safeFrames * dspCh)));
    float prevGainLin = powf(10.0f, dsp->agcGainDb * 0.05f);
    pineUpdateBlockAgc(dsp, blockRms, safeFrames);
    float nextGainLin = powf(10.0f, dsp->agcGainDb * 0.05f);
    float gainStep = (nextGainLin - prevGainLin) / (float)safeFrames;

    float curAgcLin = prevGainLin;
    for (CMItemCount i = 0; i < safeFrames; i++) {
      CMItemCount base = i * chCount;
      curAgcLin += gainStep;
      float peak = 0.0f;
      for (UInt32 c = 0; c < dspCh; c++) {
        float a = fabsf(data[base + c] * curAgcLin);
        if (a > peak) peak = a;
      }
      float peakDb = 20.0f * log10f(peak + 1e-6f);
      float coeff = peakDb > dsp->peakEnvDb ? dsp->peakAttackCoeff : dsp->peakReleaseCoeff;
      dsp->peakEnvDb = coeff * dsp->peakEnvDb + (1.0f - coeff) * peakDb;

      float peakGainLin = 1.0f;
      if (dsp->peakEnvDb > -6.0f) {
        float overDb = dsp->peakEnvDb + 6.0f;
        float cutDb = -(overDb * 0.75f);
        peakGainLin = powf(10.0f, cutDb * 0.05f);
      }
      float totalLin = curAgcLin * peakGainLin;
      for (UInt32 c = 0; c < dspCh; c++) {
        data[base + c] = pineSoftLimit(data[base + c] * totalLin);
      }
    }
  }
}

@implementation AudioTapProcessor {
  os_unfair_lock _lock;
  MTAudioProcessingTapRef _audioProcessingTap;
  BOOL _isTapInstalled;
  BOOL _isInvalidated;
}

- (instancetype)initWithPlayer:(AVPlayer *)player {
  self = [super init];
  if (self) {
    pineEnsureVoiceBoostObserver();
    _player = player;
    _lock = OS_UNFAIR_LOCK_INIT;
    _isTapInstalled = NO;
    _isInvalidated = NO;
    _audioProcessingTap = NULL;
  }
  return self;
}

- (BOOL)isTapInstalled {
  os_unfair_lock_lock(&_lock);
  BOOL installed = _isTapInstalled;
  os_unfair_lock_unlock(&_lock);
  return installed;
}

- (BOOL)installTap {
  os_unfair_lock_lock(&_lock);

  if (_isInvalidated || _isTapInstalled) {
    os_unfair_lock_unlock(&_lock);
    return _isTapInstalled;
  }

  if (![_player currentItem]) {
    os_unfair_lock_unlock(&_lock);
    return NO;
  }

  AVAssetTrack *track = nil;
  for (AVPlayerItemTrack *itemTrack in _player.currentItem.tracks) {
    if (itemTrack.assetTrack && [itemTrack.assetTrack.mediaType isEqualToString:AVMediaTypeAudio]) {
      track = itemTrack.assetTrack;
      break;
    }
  }
  if (!track) {
    track = _player.currentItem.tracks.firstObject.assetTrack;
  }
  if (!track) {
    os_unfair_lock_unlock(&_lock);
    return NO;
  }

  AVMutableAudioMix *audioMix = [AVMutableAudioMix audioMix];
  if (!audioMix) {
    os_unfair_lock_unlock(&_lock);
    return NO;
  }

  AVMutableAudioMixInputParameters *audioMixInputParameters = [AVMutableAudioMixInputParameters audioMixInputParametersWithTrack:track];
  if (!audioMixInputParameters) {
    os_unfair_lock_unlock(&_lock);
    return NO;
  }

  MTAudioProcessingTapCallbacks callbacks;
  callbacks.version = kMTAudioProcessingTapCallbacksVersion_0;
  callbacks.clientInfo = (__bridge void *)self;
  callbacks.init = tapInit;
  callbacks.finalize = tapFinalize;
  callbacks.prepare = tapPrepare;
  callbacks.unprepare = nil;
  callbacks.process = tapProcess;

  OSStatus status = MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks, kMTAudioProcessingTapCreationFlag_PostEffects, &_audioProcessingTap);
  if (status == noErr) {
    audioMixInputParameters.audioTapProcessor = _audioProcessingTap;
    audioMix.inputParameters = @[audioMixInputParameters];
    [_player.currentItem setAudioMix:audioMix];
    _isTapInstalled = YES;
    os_unfair_lock_unlock(&_lock);
    return YES;
  } else {
    NSLog(@"Failed to create audio processing tap: %d", (int)status);
    os_unfair_lock_unlock(&_lock);
    return NO;
  }
}

- (void)uninstallTap {
  os_unfair_lock_lock(&_lock);

  if (_isTapInstalled && !_isInvalidated) {
    [_player.currentItem setAudioMix:nil];
    _isTapInstalled = NO;

    if (_audioProcessingTap) {
      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);
      if (context) {
        atomic_store_explicit(&context->isValid, NO, memory_order_release);
        context->self = NULL;
      }
      CFRelease(_audioProcessingTap);
    }

    _audioProcessingTap = NULL;
  }

  os_unfair_lock_unlock(&_lock);
}

- (void)invalidate {
  os_unfair_lock_lock(&_lock);

  _isInvalidated = YES;

  // Detach audioMix and atomically invalidate context BEFORE clearing sampleBufferCallback
  if (_isTapInstalled) {
    [_player.currentItem setAudioMix:nil];
    _isTapInstalled = NO;
  }

  if (_audioProcessingTap) {
    AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);
    if (context) {
      atomic_store_explicit(&context->isValid, NO, memory_order_release);
      context->self = NULL;
    }
    CFRelease(_audioProcessingTap);
    _audioProcessingTap = NULL;
  }

  self.sampleBufferCallback = nil;

  os_unfair_lock_unlock(&_lock);
}

- (void)dealloc {
  [self invalidate];
}

#pragma mark - Audio Sample Buffer Callbacks (MTAudioProcessingTapCallbacks)

void tapInit(MTAudioProcessingTapRef tap, void *clientInfo, void **tapStorageOut) {
  AVAudioTapProcessorContext *context = calloc(1, sizeof(AVAudioTapProcessorContext));
  if (context) {
    context->isNonInterleaved = false;
    context->self = clientInfo;
    atomic_store_explicit(&context->isValid, YES, memory_order_release);
    *tapStorageOut = context;
  } else {
    *tapStorageOut = NULL;
  }
}

void tapFinalize(MTAudioProcessingTapRef tap) {
  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);
  if (context) {
    atomic_store_explicit(&context->isValid, NO, memory_order_release);
    context->self = NULL;
    free(context);
  }
}

void tapPrepare(MTAudioProcessingTapRef tap, CMItemCount maxFrames, const AudioStreamBasicDescription *processingFormat) {
  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);
  if (!context) return;

  BOOL isFloat32Pcm =
    (processingFormat->mFormatID == kAudioFormatLinearPCM) &&
    ((processingFormat->mFormatFlags & kAudioFormatFlagIsFloat) != 0) &&
    (processingFormat->mBitsPerChannel == 32);
  context->supportedTapProcessingFormat = isFloat32Pcm;
  context->isNonInterleaved = (processingFormat->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;

  if (isFloat32Pcm) {
    pineInitVoiceBoostDSP(&context->dsp, processingFormat->mSampleRate);
  }
}

void tapProcess(MTAudioProcessingTapRef tap, CMItemCount numberFrames, MTAudioProcessingTapFlags flags, AudioBufferList *bufferListInOut, CMItemCount *numberFramesOut, MTAudioProcessingTapFlags *flagsOut) {
  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);

  OSStatus status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, NULL, numberFramesOut);
  if (status != noErr) {
    return;
  }

  if (!context || !atomic_load_explicit(&context->isValid, memory_order_acquire) || !context->self) {
    return;
  }

  AudioTapProcessor *processor = (__bridge AudioTapProcessor *)context->self;
  if (!atomic_load_explicit(&context->isValid, memory_order_acquire)) {
    return;
  }

  CMItemCount actualFrames = numberFramesOut ? *numberFramesOut : 0;
  if (actualFrames <= 0) {
    return;
  }

  // 1. Run Smart Speed RMS sampling BEFORE Voice Boost ONLY when Smart Speed is enabled
  //    (zero Swift allocations on the CoreAudio render thread when Voice Boost is used alone!).
  if (atomic_load_explicit(&gPineSmartSpeedSamplingEnabled, memory_order_relaxed)) {
    SampleBufferCallback callback = processor.sampleBufferCallback;
    if (callback && bufferListInOut && bufferListInOut->mNumberBuffers > 0) {
      UInt32 loudestIdx = 0;
      if (context->isNonInterleaved && context->supportedTapProcessingFormat && bufferListInOut->mNumberBuffers > 1) {
        double bestEnergy = -1.0;
        for (UInt32 b = 0; b < bufferListInOut->mNumberBuffers; b++) {
          AudioBuffer *buf = &bufferListInOut->mBuffers[b];
          float *samples = (float *)buf->mData;
          if (!samples) continue;
          UInt32 avail = buf->mDataByteSize / (UInt32)sizeof(float);
          UInt32 count = (UInt32)actualFrames < avail ? (UInt32)actualFrames : avail;
          double sumSq = 0.0;
          for (UInt32 i = 0; i < count; i += 4) {
            float s = samples[i];
            sumSq += (double)s * (double)s;
          }
          if (sumSq > bestEnergy) {
            bestEnergy = sumSq;
            loudestIdx = b;
          }
        }
      }
      double timestamp = 0.0;
      callback(&bufferListInOut->mBuffers[loudestIdx], (long)actualFrames, timestamp);
    }
  }

  // 2. Apply real-time 2-Stage Bidirectional Broadcast Voice Boost & Leveling DSP in-place
  if (atomic_load_explicit(&gPineVoiceBoostEnabled, memory_order_relaxed) && bufferListInOut) {
    pineProcessVoiceBoostInPlace(context, bufferListInOut, actualFrames);
  }
}

@end

NS_ASSUME_NONNULL_END
`;

if (!original.includes('MTAudioProcessingTapGetSourceAudio')) {
  console.warn(
    '[patch-expo-audio-voice-boost] Upstream AudioTapProcessor.m signature changed; skipping patch safely.'
  );
  process.exit(0);
}

fs.writeFileSync(targetFile, patchedSource, 'utf8');
console.log('[patch-expo-audio-voice-boost] Applied Pine V4 Bidirectional Voice Boost DSP patch to AudioTapProcessor.m.');

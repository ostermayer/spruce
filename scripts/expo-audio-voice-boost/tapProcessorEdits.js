/**
 * Anchored edits that turn expo-audio's upstream iOS AudioTapProcessor.m into Spruce's
 * Voice Boost tap. Each anchor is exact upstream text (expo-audio 58.0.12); see
 * scripts/vendor/expo-audio-58.0.12/AudioTapProcessor.m.
 *
 * Real-time rules for the render thread (tapProcess):
 *  - It reads only the C context. The context never points back at the Objective-C processor,
 *    so teardown cannot race a callback, and the context is freed only in tapFinalize.
 *  - Smart Speed no longer calls expo-audio's Swift sample callback (which allocates and
 *    schedules JS). The tap publishes a level through two atomics instead, and PineSystemVolume
 *    polls them off the render thread through the PineVoiceBoostTap class.
 */
const { VOICE_BOOST_DSP_C } = require('./voiceBoostDsp');

const MARKER = 'PINE_VOICE_BOOST_DSP_V6';

const lines = (...rows) => `${rows.join('\n')}\n`;

const UPSTREAM_CONTEXT = lines(
  'typedef struct AVAudioTapProcessorContext {',
  '  Boolean isNonInterleaved;',
  '  Boolean supportedTapProcessingFormat;',
  '  void *self;',
  '  Boolean isValid;',
  '} AVAudioTapProcessorContext;'
);

const SPRUCE_CONTEXT = `${VOICE_BOOST_DSP_C}

typedef struct AVAudioTapProcessorContext {
  Boolean isNonInterleaved;
  Boolean supportedTapProcessingFormat;
  _Atomic bool isValid;
  PineVoiceBoostDSP dsp;
} AVAudioTapProcessorContext;

static _Atomic bool gPineVoiceBoostEnabled = true;
static _Atomic bool gPineSmartSpeedSamplingEnabled = false;
// Latest Smart Speed level: written by the render thread, polled by PineSystemVolume.
static _Atomic float gPineSmartSpeedRms = 0.0f;
static _Atomic uint32_t gPineSmartSpeedRmsSequence = 0;
static dispatch_once_t gPineVoiceBoostOnce;

static void pineObserveFlag(NSString *notificationName, _Atomic bool *flag) {
  [[NSNotificationCenter defaultCenter]
    addObserverForName:notificationName
                object:nil
                 queue:nil
            usingBlock:^(NSNotification *note) {
              NSNumber *value = note.userInfo[@"enabled"];
              if (value != nil) {
                atomic_store_explicit(flag, [value boolValue], memory_order_relaxed);
              }
            }];
}

static void pineLoadFlag(NSString *defaultsKey, _Atomic bool *flag) {
  NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
  if ([defaults objectForKey:defaultsKey] != nil) {
    atomic_store_explicit(flag, [defaults boolForKey:defaultsKey], memory_order_relaxed);
  }
}

static void pineEnsureVoiceBoostObserver(void) {
  dispatch_once(&gPineVoiceBoostOnce, ^{
    pineLoadFlag(@"PineVoiceBoostEnabled", &gPineVoiceBoostEnabled);
    pineLoadFlag(@"PineSmartSpeedSamplingEnabled", &gPineSmartSpeedSamplingEnabled);
    pineObserveFlag(@"PineVoiceBoostChangedNotification", &gPineVoiceBoostEnabled);
    pineObserveFlag(@"PineSmartSpeedSamplingChangedNotification", &gPineSmartSpeedSamplingEnabled);
  });
}

static void pinePublishSmartSpeedRms(const PineChannelLayout *layout) {
  float rms = pineLoudestChannelRms(layout);
  if (rms < 0.0f) return;
  atomic_store_explicit(&gPineSmartSpeedRms, rms, memory_order_relaxed);
  atomic_fetch_add_explicit(&gPineSmartSpeedRmsSequence, 1, memory_order_release);
}
`;

const UPSTREAM_TRACK = lines(
  '  AVAssetTrack *track = _player.currentItem.tracks.firstObject.assetTrack;'
);

// Video files list the video track first; the tap must sit on the audio track.
const SPRUCE_TRACK = lines(
  '  AVAssetTrack *track = nil;',
  '  for (AVPlayerItemTrack *itemTrack in _player.currentItem.tracks) {',
  '    if ([itemTrack.assetTrack.mediaType isEqualToString:AVMediaTypeAudio]) {',
  '      track = itemTrack.assetTrack;',
  '      break;',
  '    }',
  '  }',
  '  if (!track) {',
  '    track = _player.currentItem.tracks.firstObject.assetTrack;',
  '  }'
);

const UPSTREAM_TEARDOWN = lines(
  '- (void)uninstallTap {',
  '  os_unfair_lock_lock(&_lock);',
  '  ',
  '  if (_isTapInstalled && !_isInvalidated) {',
  '    [_player.currentItem setAudioMix:nil];',
  '    _isTapInstalled = NO;',
  '    ',
  '    if (_audioProcessingTap) {',
  '      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);',
  '      if (context) {',
  '        context->isValid = NO;',
  '        context->self = NULL;',
  '      }',
  '    }',
  '    ',
  '    _audioProcessingTap = NULL;',
  '  }',
  '  ',
  '  os_unfair_lock_unlock(&_lock);',
  '}',
  '',
  '- (void)invalidate {',
  '  os_unfair_lock_lock(&_lock);',
  '  ',
  '  _isInvalidated = YES;',
  '  self.sampleBufferCallback = nil;',
  '  ',
  '  if (_isTapInstalled) {',
  '    [_player.currentItem setAudioMix:nil];',
  '    _isTapInstalled = NO;',
  '    ',
  '    if (_audioProcessingTap) {',
  '      AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);',
  '      if (context) {',
  '        context->isValid = NO;',
  '        context->self = NULL;',
  '      }',
  '    }',
  '    _audioProcessingTap = NULL;',
  '  }',
  '  ',
  '  os_unfair_lock_unlock(&_lock);',
  '}'
);

const SPRUCE_TEARDOWN = `- (void)uninstallTap {
  os_unfair_lock_lock(&_lock);

  if (_isTapInstalled && !_isInvalidated) {
    [_player.currentItem setAudioMix:nil];
    _isTapInstalled = NO;
    [self releaseProcessingTapLocked];
  }

  os_unfair_lock_unlock(&_lock);
}

- (void)invalidate {
  os_unfair_lock_lock(&_lock);

  _isInvalidated = YES;
  self.sampleBufferCallback = nil;

  if (_isTapInstalled) {
    [_player.currentItem setAudioMix:nil];
    _isTapInstalled = NO;
  }
  [self releaseProcessingTapLocked];

  os_unfair_lock_unlock(&_lock);
}

// Stops DSP on buffers still in flight and drops the +1 reference from MTAudioProcessingTapCreate.
// The audio mix keeps the tap alive until MediaToolbox calls tapFinalize, which frees the context.
- (void)releaseProcessingTapLocked {
  if (!_audioProcessingTap) {
    return;
  }
  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(_audioProcessingTap);
  if (context) {
    atomic_store_explicit(&context->isValid, false, memory_order_release);
  }
  CFRelease(_audioProcessingTap);
  _audioProcessingTap = NULL;
}
`;

const UPSTREAM_CALLBACKS = lines(
  'void tapInit(MTAudioProcessingTapRef tap, void *clientInfo, void **tapStorageOut) {',
  '  AVAudioTapProcessorContext *context = calloc(1, sizeof(AVAudioTapProcessorContext));',
  '  if (context) {',
  '    context->isNonInterleaved = false;',
  '    context->self = clientInfo;',
  '    context->isValid = true;',
  '    *tapStorageOut = context;',
  '  } else {',
  '    *tapStorageOut = NULL;',
  '  }',
  '}',
  '',
  'void tapFinalize(MTAudioProcessingTapRef tap) {',
  '  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);',
  '  if (context) {',
  '    context->isValid = false;',
  '    context->self = NULL;',
  '    free(context);',
  '  }',
  '}',
  '',
  'void tapPrepare(MTAudioProcessingTapRef tap, CMItemCount maxFrames, const AudioStreamBasicDescription *processingFormat) {',
  '  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);',
  '  context->supportedTapProcessingFormat = true;',
  '  ',
  '  if (processingFormat->mFormatID != kAudioFormatLinearPCM) {',
  '    NSLog(@"Audio Format ID for audioProcessingTap: LinearPCM");',
  '  }',
  '  ',
  '  if (!(processingFormat->mFormatFlags & kAudioFormatFlagIsFloat)) {',
  '    NSLog(@"Audio Format ID for audioProcessingTap: Float only");',
  '  }',
  '  ',
  '  if (processingFormat->mFormatFlags & kAudioFormatFlagIsNonInterleaved) {',
  '    context->isNonInterleaved = true;',
  '  }',
  '}',
  '',
  'void tapProcess(MTAudioProcessingTapRef tap, CMItemCount numberFrames, MTAudioProcessingTapFlags flags, AudioBufferList *bufferListInOut, CMItemCount *numberFramesOut, MTAudioProcessingTapFlags *flagsOut) {',
  '  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);',
  '  ',
  '  OSStatus status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, NULL, numberFramesOut);',
  '  if (status != noErr) {',
  '    return;',
  '  }',
  '  ',
  '  if (!context || !context->isValid || !context->self) {',
  '    return;',
  '  }',
  '  ',
  '  AudioTapProcessor *processor = (__bridge AudioTapProcessor *)context->self;',
  '  ',
  '  if (!context->isValid) {',
  '    return;',
  '  }',
  '  ',
  '  SampleBufferCallback callback = processor.sampleBufferCallback;',
  '  if (callback && bufferListInOut && bufferListInOut->mNumberBuffers > 0) {',
  '    double timestamp = 0.0; ',
  '    callback(&bufferListInOut->mBuffers[0], (long)numberFrames, timestamp);',
  '  }',
  '}'
);

const SPRUCE_CALLBACKS = `void tapInit(MTAudioProcessingTapRef tap, void *clientInfo, void **tapStorageOut) {
  AVAudioTapProcessorContext *context = calloc(1, sizeof(AVAudioTapProcessorContext));
  if (context) {
    atomic_init(&context->isValid, true);
  }
  *tapStorageOut = context;
}

void tapFinalize(MTAudioProcessingTapRef tap) {
  // MediaToolbox calls this after the last tapProcess, so the context is freed only here.
  free(MTAudioProcessingTapGetStorage(tap));
}

void tapPrepare(MTAudioProcessingTapRef tap, CMItemCount maxFrames, const AudioStreamBasicDescription *processingFormat) {
  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);
  if (!context) {
    return;
  }
  Boolean isFloat32Pcm =
    (processingFormat->mFormatID == kAudioFormatLinearPCM) &&
    ((processingFormat->mFormatFlags & kAudioFormatFlagIsFloat) != 0) &&
    (processingFormat->mBitsPerChannel == 32);
  context->supportedTapProcessingFormat = isFloat32Pcm;
  context->isNonInterleaved = (processingFormat->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;

  // A re-prepare keeps the AGC level, so a quiet speaker is not reset to 0 dB. A new sample rate
  // needs new filters, and the level carries over to them.
  double sampleRate = pineSanitizedSampleRate(processingFormat->mSampleRate);
  if (isFloat32Pcm && (!context->dsp.initialized || context->dsp.sampleRate != sampleRate)) {
    Boolean keepLevel = context->dsp.initialized;
    float speechRmsDb = context->dsp.speechRmsDb;
    float agcGainDb = context->dsp.agcGainDb;
    pineInitVoiceBoostDSP(&context->dsp, sampleRate);
    if (keepLevel) {
      context->dsp.speechRmsDb = speechRmsDb;
      context->dsp.agcGainDb = agcGainDb;
    }
  }
}

// Render thread: C only. No Objective-C or Swift messaging, no allocation, no locks.
void tapProcess(MTAudioProcessingTapRef tap, CMItemCount numberFrames, MTAudioProcessingTapFlags flags, AudioBufferList *bufferListInOut, CMItemCount *numberFramesOut, MTAudioProcessingTapFlags *flagsOut) {
  AVAudioTapProcessorContext *context = (AVAudioTapProcessorContext *)MTAudioProcessingTapGetStorage(tap);

  OSStatus status = MTAudioProcessingTapGetSourceAudio(tap, numberFrames, bufferListInOut, flagsOut, NULL, numberFramesOut);
  if (status != noErr || !context || !atomic_load_explicit(&context->isValid, memory_order_acquire)) {
    return;
  }

  PineChannelLayout layout;
  CMItemCount frames = numberFramesOut ? *numberFramesOut : 0;
  if (!context->supportedTapProcessingFormat ||
      !pineResolveLayout(context->isNonInterleaved, bufferListInOut, frames, &layout)) {
    return;
  }
  // Smart Speed measures the source audio, before Voice Boost changes its level.
  if (atomic_load_explicit(&gPineSmartSpeedSamplingEnabled, memory_order_relaxed)) {
    pinePublishSmartSpeedRms(&layout);
  }
  if (atomic_load_explicit(&gPineVoiceBoostEnabled, memory_order_relaxed) && context->dsp.initialized) {
    pineProcessVoiceBoostInPlace(&context->dsp, &layout);
  }
}
`;

const UPSTREAM_END = lines('@end', '', 'NS_ASSUME_NONNULL_END');

// PineSystemVolume looks this class up at runtime: its presence proves the patch is compiled in.
const SPRUCE_END = lines(
  '@end',
  '',
  '@interface PineVoiceBoostTap : NSObject',
  '+ (float)smartSpeedRms;',
  '+ (uint32_t)smartSpeedRmsSequence;',
  '@end',
  '',
  '@implementation PineVoiceBoostTap',
  '',
  '+ (float)smartSpeedRms {',
  '  return atomic_load_explicit(&gPineSmartSpeedRms, memory_order_relaxed);',
  '}',
  '',
  '+ (uint32_t)smartSpeedRmsSequence {',
  '  return atomic_load_explicit(&gPineSmartSpeedRmsSequence, memory_order_acquire);',
  '}',
  '',
  '@end',
  '',
  'NS_ASSUME_NONNULL_END'
);

const TAP_PROCESSOR_EDITS = [
  {
    name: 'copyright header (marker)',
    anchor: lines('// Copyright 2016-present 650 Industries. All rights reserved.'),
    replacement: lines(
      '// Copyright 2016-present 650 Industries. All rights reserved.',
      `// ${MARKER}: Spruce Voice Boost DSP and real-time-safe Smart Speed meter (scripts/patch-expo-audio-voice-boost.js)`
    ),
  },
  {
    name: 'imports',
    anchor: lines('#import <os/lock.h>'),
    replacement: lines('#import <math.h>', '#import <os/lock.h>', '#import <stdatomic.h>'),
  },
  { name: 'tap context struct', anchor: UPSTREAM_CONTEXT, replacement: SPRUCE_CONTEXT },
  {
    name: 'initWithPlayer observer',
    anchor: lines('    _player = player;'),
    replacement: lines('    pineEnsureVoiceBoostObserver();', '    _player = player;'),
  },
  { name: 'installTap audio track', anchor: UPSTREAM_TRACK, replacement: SPRUCE_TRACK },
  { name: 'uninstallTap and invalidate', anchor: UPSTREAM_TEARDOWN, replacement: SPRUCE_TEARDOWN },
  { name: 'tap callbacks', anchor: UPSTREAM_CALLBACKS, replacement: SPRUCE_CALLBACKS },
  { name: 'PineVoiceBoostTap class', anchor: UPSTREAM_END, replacement: SPRUCE_END },
];

module.exports = { MARKER, TAP_PROCESSOR_EDITS };

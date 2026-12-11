/**
 * C source of Spruce's Voice Boost DSP and Smart Speed level meter, injected into expo-audio's
 * iOS AudioTapProcessor.m. Everything here runs on the CoreAudio render thread, so it is plain
 * C: no Objective-C or Swift messaging, no allocation, no locks.
 *
 *  - Stage 0: broadcast vocal EQ (80 Hz high-pass, 200 Hz +1.5 dB warmth, 3 kHz +2.5 dB presence)
 *  - Stage 1: slow speech-gated AGC toward -16 dBFS (-12..+14 dB; frozen below -50 dBFS so
 *    silence and hiss are never lifted)
 *  - Stage 2: fast peak protection (5 ms attack, 4:1 above -6 dBFS) and a -1 dBFS tanh limiter
 *  - Non-finite samples reset the DSP instead of poisoning its filters and AGC.
 *
 * Kept separate from the tap edits so a test can compile it on its own with clang.
 */

const VOICE_BOOST_DSP_C = `#define PINE_MAX_DSP_CHANNELS 8
// The Smart Speed meter reads every 4th sample of long blocks, the same as the JS meter.
#define PINE_METER_STRIDE 4
#define PINE_METER_STRIDE_MIN_FRAMES 256
#define PINE_LIMITER_CEILING 0.89125f
// -6 dBFS in linear amplitude (10^(-6/20))
#define PINE_PEAK_THRESHOLD_LINEAR 0.50118723f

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
  float peakEnvLinear;
  float peakAttackCoeff;
  float peakReleaseCoeff;
  Boolean initialized;
} PineVoiceBoostDSP;

// One view over interleaved and non-interleaved float buffers:
// sample i of channel c is channel[c][i * stride].
typedef struct PineChannelLayout {
  float *_Nonnull channel[PINE_MAX_DSP_CHANNELS];
  UInt32 channelCount;
  UInt32 stride;
  CMItemCount frames;
} PineChannelLayout;

static PineBiquadCoeffs pineNormalizedBiquad(double b0, double b1, double b2, double a0, double a1, double a2) {
  PineBiquadCoeffs c = {
    (float)(b0 / a0), (float)(b1 / a0), (float)(b2 / a0),
    (float)(a1 / a0), (float)(a2 / a0)
  };
  return c;
}

static PineBiquadCoeffs pineDesignHighPass(double fs, double f0, double q) {
  double w0 = 2.0 * M_PI * f0 / fs;
  double cosw = cos(w0);
  double alpha = sin(w0) / (2.0 * q);
  return pineNormalizedBiquad((1.0 + cosw) * 0.5, -(1.0 + cosw), (1.0 + cosw) * 0.5,
                              1.0 + alpha, -2.0 * cosw, 1.0 - alpha);
}

static PineBiquadCoeffs pineDesignPeakingEq(double fs, double f0, double q, double gainDb) {
  double A = pow(10.0, gainDb / 40.0);
  double w0 = 2.0 * M_PI * f0 / fs;
  double cosw = cos(w0);
  double alpha = sin(w0) / (2.0 * q);
  return pineNormalizedBiquad(1.0 + alpha * A, -2.0 * cosw, 1.0 - alpha * A,
                              1.0 + alpha / A, -2.0 * cosw, 1.0 - alpha / A);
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

static double pineSanitizedSampleRate(double sampleRate) {
  return (sampleRate >= 8000.0 && sampleRate <= 192000.0) ? sampleRate : 44100.0;
}

static void pineInitVoiceBoostDSP(PineVoiceBoostDSP *dsp, double sampleRate) {
  double fs = pineSanitizedSampleRate(sampleRate);
  memset(dsp, 0, sizeof(PineVoiceBoostDSP));
  dsp->sampleRate = fs;
  dsp->hpf = pineDesignHighPass(fs, 80.0, 0.70710678);
  dsp->warmth = pineDesignPeakingEq(fs, 200.0, 1.0, 1.5);
  dsp->presence = pineDesignPeakingEq(fs, 3000.0, 0.85, 2.5);
  dsp->speechRmsDb = -20.0f;
  dsp->agcGainDb = 0.0f;
  dsp->peakEnvLinear = 0.0f;
  // Fast Stage-2 peak follower: 5 ms attack, 60 ms release
  dsp->peakAttackCoeff = expf((float)(-1.0 / (0.005 * fs)));
  dsp->peakReleaseCoeff = expf((float)(-1.0 / (0.060 * fs)));
  dsp->initialized = true;
}

static inline float pineSoftLimit(float x) {
  if (!isfinite(x)) return 0.0f;
  const float knee = 0.75f;
  const float headroom = PINE_LIMITER_CEILING - knee;
  float ax = fabsf(x);
  if (ax <= knee) return x;
  float limited = knee + headroom * tanhf((ax - knee) / headroom);
  return x >= 0.0f ? limited : -limited;
}

static void pineUpdateBlockAgc(PineVoiceBoostDSP *dsp, float blockRms, CMItemCount frameCount) {
  if (!isfinite(blockRms)) return;
  float instDb = 20.0f * log10f(blockRms + 1e-6f);
  // Speech gate: freeze AGC gain below -50 dBFS so background room noise is never amplified
  if (instDb < -50.0f) return;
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

static Boolean pineResolveNonInterleaved(AudioBufferList *list, CMItemCount frames, PineChannelLayout *layout) {
  UInt32 count = list->mNumberBuffers > PINE_MAX_DSP_CHANNELS ? PINE_MAX_DSP_CHANNELS : list->mNumberBuffers;
  CMItemCount safeFrames = frames;
  for (UInt32 c = 0; c < count; c++) {
    AudioBuffer *buf = &list->mBuffers[c];
    if (!buf->mData) return false;
    CMItemCount available = (CMItemCount)(buf->mDataByteSize / sizeof(float));
    if (available < safeFrames) safeFrames = available;
    layout->channel[c] = (float *)buf->mData;
  }
  layout->channelCount = count;
  layout->stride = 1;
  layout->frames = safeFrames;
  return count > 0 && safeFrames > 0;
}

static Boolean pineResolveInterleaved(AudioBufferList *list, CMItemCount frames, PineChannelLayout *layout) {
  AudioBuffer *buf = &list->mBuffers[0];
  UInt32 interleaved = buf->mNumberChannels;
  if (!buf->mData || interleaved == 0) return false;
  CMItemCount available = (CMItemCount)(buf->mDataByteSize / (sizeof(float) * interleaved));
  UInt32 count = interleaved > PINE_MAX_DSP_CHANNELS ? PINE_MAX_DSP_CHANNELS : interleaved;
  for (UInt32 c = 0; c < count; c++) {
    layout->channel[c] = (float *)buf->mData + c;
  }
  layout->channelCount = count;
  layout->stride = interleaved;
  layout->frames = frames < available ? frames : available;
  return layout->frames > 0;
}

static Boolean pineResolveLayout(Boolean nonInterleaved, AudioBufferList *list, CMItemCount frames, PineChannelLayout *layout) {
  if (!list || list->mNumberBuffers == 0 || frames <= 0) return false;
  return nonInterleaved
    ? pineResolveNonInterleaved(list, frames, layout)
    : pineResolveInterleaved(list, frames, layout);
}

// Stage 0: vocal EQ in place. Returns the block's sum of squares for the AGC.
static double pineEqualizeBlock(PineVoiceBoostDSP *dsp, const PineChannelLayout *layout) {
  double sumSq = 0.0;
  for (CMItemCount i = 0; i < layout->frames; i++) {
    CMItemCount offset = i * layout->stride;
    for (UInt32 c = 0; c < layout->channelCount; c++) {
      float s = layout->channel[c][offset];
      s = pineProcessBiquad(s, &dsp->hpf, &dsp->hpfState[c]);
      s = pineProcessBiquad(s, &dsp->warmth, &dsp->warmthState[c]);
      s = pineProcessBiquad(s, &dsp->presence, &dsp->presenceState[c]);
      layout->channel[c][offset] = s;
      sumSq += (double)s * (double)s;
    }
  }
  return sumSq;
}

static void pineSilenceBlock(const PineChannelLayout *layout) {
  for (CMItemCount i = 0; i < layout->frames; i++) {
    for (UInt32 c = 0; c < layout->channelCount; c++) {
      layout->channel[c][i * layout->stride] = 0.0f;
    }
  }
}

// Stage 2: linear-domain peak follower that cuts 4:1 above -6 dBFS (0.501187f).
// Below threshold: 1 multiply-add/sample with zero log10f/powf calls.
// Above threshold: (T / env)^0.75 = sqrtf(r) * sqrtf(sqrtf(r)), exact 4:1 gain reduction.
static inline float pinePeakProtectionGain(PineVoiceBoostDSP *dsp, float peak) {
  float env = dsp->peakEnvLinear;
  float coeff = peak > env ? dsp->peakAttackCoeff : dsp->peakReleaseCoeff;
  env = peak + coeff * (env - peak);
  if (env < 1e-12f) env = 0.0f;
  dsp->peakEnvLinear = env;
  if (env <= PINE_PEAK_THRESHOLD_LINEAR) return 1.0f;
  float ratio = PINE_PEAK_THRESHOLD_LINEAR / env;
  float root = sqrtf(ratio);
  return root * sqrtf(root);
}

// Ramps the Stage-1 AGC gain across the block, then applies peak protection and the limiter.
static void pineApplyLevelingGain(PineVoiceBoostDSP *dsp, const PineChannelLayout *layout, float startGain, float endGain) {
  float gainStep = (endGain - startGain) / (float)layout->frames;
  float agcGain = startGain;
  for (CMItemCount i = 0; i < layout->frames; i++) {
    CMItemCount offset = i * layout->stride;
    agcGain += gainStep;
    float peak = 0.0f;
    for (UInt32 c = 0; c < layout->channelCount; c++) {
      float a = fabsf(layout->channel[c][offset] * agcGain);
      if (a > peak) peak = a;
    }
    float totalGain = agcGain * pinePeakProtectionGain(dsp, peak);
    for (UInt32 c = 0; c < layout->channelCount; c++) {
      layout->channel[c][offset] = pineSoftLimit(layout->channel[c][offset] * totalGain);
    }
  }
}

static void pineProcessVoiceBoostInPlace(PineVoiceBoostDSP *dsp, const PineChannelLayout *layout) {
  double sumSq = pineEqualizeBlock(dsp, layout);
  if (!isfinite(sumSq)) {
    // One bad sample would poison every filter and the AGC; drop the block and start clean.
    pineSilenceBlock(layout);
    pineInitVoiceBoostDSP(dsp, dsp->sampleRate);
    return;
  }
  float blockRms = sqrtf((float)(sumSq / (double)(layout->frames * layout->channelCount)));
  float startGain = powf(10.0f, dsp->agcGainDb * 0.05f);
  pineUpdateBlockAgc(dsp, blockRms, layout->frames);
  float endGain = powf(10.0f, dsp->agcGainDb * 0.05f);
  pineApplyLevelingGain(dsp, layout, startGain, endGain);
}

// Loudest-channel RMS of the source audio for Smart Speed; non-finite samples are skipped.
// Returns -1 when the block has no usable samples.
static float pineLoudestChannelRms(const PineChannelLayout *layout) {
  CMItemCount step = layout->frames > PINE_METER_STRIDE_MIN_FRAMES ? PINE_METER_STRIDE : 1;
  float loudest = -1.0f;
  for (UInt32 c = 0; c < layout->channelCount; c++) {
    double sumSq = 0.0;
    CMItemCount count = 0;
    for (CMItemCount i = 0; i < layout->frames; i += step) {
      float s = layout->channel[c][i * layout->stride];
      if (!isfinite(s)) continue;
      sumSq += (double)s * (double)s;
      count++;
    }
    float rms = count > 0 ? (float)sqrt(sumSq / (double)count) : -1.0f;
    if (rms > loudest) loudest = rms;
  }
  return loudest;
}`;

module.exports = { VOICE_BOOST_DSP_C };

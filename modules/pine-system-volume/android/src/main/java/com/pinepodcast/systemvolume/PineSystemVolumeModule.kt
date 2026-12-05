package com.pinepodcast.systemvolume

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.audiofx.AudioEffect
import android.media.audiofx.DynamicsProcessing
import android.media.audiofx.LoudnessEnhancer
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.SpeechRecognizer
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.media3.exoplayer.ExoPlayer
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedObject
import expo.modules.kotlin.sharedobjects.SharedRef
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

private const val TAG = "PineSystemVolume"
private const val VOLUME_CHANGE_EVENT = "onVolumeChange"
private const val VOICE_RESULT_EVENT = "onVoiceResult"
private const val VOICE_STATE_EVENT = "onVoiceState"
private const val VOICE_ERROR_EVENT = "onVoiceError"
private const val ACTION_VOLUME_CHANGED = "android.media.VOLUME_CHANGED_ACTION"
private const val EXTRA_VOLUME_STREAM_TYPE = "android.media.EXTRA_VOLUME_STREAM_TYPE"
// Session 0 is the device output mix: effects there would process every other app's audio.
private const val UNKNOWN_AUDIO_SESSION = 0
private const val VOICE_BOOST_EFFECT_PRIORITY = 0
private const val LOUDNESS_FALLBACK_GAIN_MB = 350 // +3.5 dB broadcast speech loudness lift
// media3 generates a new player's session id off the main thread, so it can read 0 at first.
private const val SESSION_ID_RETRY_DELAY_MS = 200L
private const val SESSION_ID_MAX_RETRIES = 10

class PineSystemVolumeModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val audioManager: AudioManager
    get() = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private val mainHandler = Handler(Looper.getMainLooper())
  private var isObserving = false
  private var isReceiverRegistered = false

  // Native Broadcast Vocal Mastering DSP state (only attached while voiceBoostEnabled && playbackActive).
  // Confined to the main thread: ExoPlayer reports its audio session id only there.
  private var voiceBoostEnabled = false
  private var voiceBoostActive = false
  private var effectAttachFailed = false
  private var voiceBoostTarget: WeakReference<SharedObject>? = null
  private var attachedSessionId = UNKNOWN_AUDIO_SESSION
  private var sessionIdRetries = 0
  private val retrySessionId = Runnable { syncVoiceBoostEffect() }
  private var dynamicsProcessing: DynamicsProcessing? = null
  private var loudnessEnhancer: LoudnessEnhancer? = null
  // Read by JS on its own thread; written on main after every sync.
  @Volatile private var nativeVoiceBoostSupported = true
  private var voiceDictation: VoiceDictationController? = null
  private val voiceSessionId = AtomicLong(0L)

  private val volumeReceiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
      if (intent?.action != ACTION_VOLUME_CHANGED) return
      val streamType = intent.getIntExtra(EXTRA_VOLUME_STREAM_TYPE, AudioManager.STREAM_MUSIC)
      if (streamType != AudioManager.STREAM_MUSIC) return

      mainHandler.post {
        try {
          val vol = readMusicVolume()
          val payload = Bundle().apply {
            putDouble("volume", vol)
          }
          sendEvent(VOLUME_CHANGE_EVENT, payload)
        } catch (e: Exception) {
          Log.w(TAG, "Dropped system volume event during teardown", e)
        }
      }
    }
  }

  private fun readMusicVolume(): Double {
    val am = audioManager
    val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
    if (max <= 0) return 1.0
    val current = am.getStreamVolume(AudioManager.STREAM_MUSIC)
    return (current.toDouble() / max.toDouble()).coerceIn(0.0, 1.0)
  }

  private fun registerVolumeReceiver() {
    if (isReceiverRegistered) return
    try {
      val filter = IntentFilter(ACTION_VOLUME_CHANGED)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.registerReceiver(volumeReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        @Suppress("UnspecifiedRegisterReceiverFlag")
        context.registerReceiver(volumeReceiver, filter)
      }
      isReceiverRegistered = true
    } catch (e: Exception) {
      Log.w(TAG, "Failed to register system volume receiver", e)
    }
  }

  private fun unregisterVolumeReceiver() {
    if (!isReceiverRegistered) return
    try {
      context.unregisterReceiver(volumeReceiver)
    } catch (e: Exception) {
      Log.w(TAG, "Failed to unregister system volume receiver", e)
    } finally {
      isReceiverRegistered = false
    }
  }

  private fun runOnMainThread(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
    } else {
      mainHandler.post { block() }
    }
  }

  /**
   * Audio session of the player JS last pointed Voice Boost at, or [UNKNOWN_AUDIO_SESSION].
   * expo-audio's AudioPlayer is a SharedRef<ExoPlayer>; expo-video's VideoPlayer exposes `player`
   * (kept under that name by proguard-rules.pro). Main thread only.
   */
  private fun targetSessionId(): Int {
    val target = voiceBoostTarget?.get() ?: return UNKNOWN_AUDIO_SESSION
    val exoPlayer = (target as? SharedRef<*>)?.ref as? ExoPlayer
      ?: runCatching { target.javaClass.getMethod("getPlayer").invoke(target) as? ExoPlayer }.getOrNull()
    return runCatching { exoPlayer?.audioSessionId }.getOrNull() ?: UNKNOWN_AUDIO_SESSION
  }

  @RequiresApi(Build.VERSION_CODES.P)
  private fun buildVoiceBoostConfig(): DynamicsProcessing.Config {
    val config = DynamicsProcessing.Config.Builder(
      DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
      2,
      true, 5,   // Pre-EQ: 5 broadcast vocal bands
      true, 1,   // MBC: 1 wideband soft-knee 3:1 speech compressor
      false, 0,  // Post-EQ unused
      true       // Brickwall soft limiter at -1.5 dBFS
    ).build()
    config.setPreEqAllChannelsTo(buildVoiceBoostPreEq())
    config.setMbcAllChannelsTo(buildVoiceBoostMbc())
    config.setLimiterAllChannelsTo(buildVoiceBoostLimiter())
    return config
  }

  // Broadcast vocal EQ: 80Hz rumble cut, 220Hz warmth, 1.2kHz clarity, 3.5kHz presence, 12kHz smooth air
  @RequiresApi(Build.VERSION_CODES.P)
  private fun buildVoiceBoostPreEq(): DynamicsProcessing.Eq {
    return DynamicsProcessing.Eq(true, true, 5).apply {
      setBand(0, DynamicsProcessing.EqBand(true, 80f, -9.0f))
      setBand(1, DynamicsProcessing.EqBand(true, 220f, 1.5f))
      setBand(2, DynamicsProcessing.EqBand(true, 1200f, 0.5f))
      setBand(3, DynamicsProcessing.EqBand(true, 3500f, 2.5f))
      setBand(4, DynamicsProcessing.EqBand(true, 12000f, 0.0f))
    }
  }

  // Bidirectional speech-leveling MBC: cuts loud speakers down & lifts quiet voices up while gating <-55dB noise
  @RequiresApi(Build.VERSION_CODES.P)
  private fun buildVoiceBoostMbc(): DynamicsProcessing.Mbc {
    return DynamicsProcessing.Mbc(true, true, 1).apply {
      setBand(
        0,
        DynamicsProcessing.MbcBand(
          true,
          20000f,  // wideband cutoff
          12f,     // attackTime ms
          220f,    // smooth releaseTime ms
          4.0f,    // 4:1 leveling ratio around target speech level
          -22.0f,  // threshold dBFS
          6.0f,    // soft knee width dB
          -55.0f,  // noise gate threshold dBFS
          1.5f,    // gentle expander keeps room hiss quiet
          6.0f,    // upward pre-gain lifts quiet voices into target zone
          2.0f     // balanced post-gain
        )
      )
    }
  }

  // -1.0 dBFS brickwall limiter so boosted speech never clips
  @RequiresApi(Build.VERSION_CODES.P)
  private fun buildVoiceBoostLimiter(): DynamicsProcessing.Limiter {
    return DynamicsProcessing.Limiter(
      true,
      true,
      0,
      1.0f,
      50.0f,
      10.0f,
      -1.0f,
      0.0f
    )
  }

  /** setEnabled reports failure (another app controls the session, a dead effect) without throwing. */
  private fun enableOrRelease(effect: AudioEffect): Boolean {
    val enabled = runCatching {
      effect.setEnabled(true) == AudioEffect.SUCCESS && effect.hasControl()
    }.getOrDefault(false)
    if (!enabled) {
      releaseEffect(effect)
    }
    return enabled
  }

  private fun releaseEffect(effect: AudioEffect?) {
    if (effect == null) return
    runCatching { effect.setEnabled(false) }
    runCatching { effect.release() }
  }

  @RequiresApi(Build.VERSION_CODES.P)
  private fun attachDynamicsProcessing(sessionId: Int): Boolean {
    val dp = try {
      DynamicsProcessing(VOICE_BOOST_EFFECT_PRIORITY, sessionId, buildVoiceBoostConfig())
    } catch (e: Exception) {
      Log.w(TAG, "DynamicsProcessing unavailable on this device, falling back to LoudnessEnhancer", e)
      return false
    }
    if (!enableOrRelease(dp)) return false
    dynamicsProcessing = dp
    return true
  }

  private fun attachLoudnessFallback(sessionId: Int): Boolean {
    val le = try {
      LoudnessEnhancer(sessionId)
    } catch (e: Exception) {
      Log.w(TAG, "LoudnessEnhancer unavailable on this device", e)
      return false
    }
    if (runCatching { le.setTargetGain(LOUDNESS_FALLBACK_GAIN_MB) }.isFailure) {
      releaseEffect(le)
      return false
    }
    if (!enableOrRelease(le)) return false
    loudnessEnhancer = le
    return true
  }

  private fun attachVoiceBoostEffects(sessionId: Int): Boolean {
    val attached =
      (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && attachDynamicsProcessing(sessionId)) ||
        attachLoudnessFallback(sessionId)
    if (attached) {
      attachedSessionId = sessionId
    }
    return attached
  }

  private fun releaseVoiceBoostEffects() {
    releaseEffect(dynamicsProcessing)
    dynamicsProcessing = null
    releaseEffect(loudnessEnhancer)
    loudnessEnhancer = null
    attachedSessionId = UNKNOWN_AUDIO_SESSION
  }

  private fun scheduleSessionIdRetry(sessionId: Int) {
    mainHandler.removeCallbacks(retrySessionId)
    if (sessionId != UNKNOWN_AUDIO_SESSION || voiceBoostTarget?.get() == null) {
      sessionIdRetries = 0
    } else if (voiceBoostEnabled && sessionIdRetries < SESSION_ID_MAX_RETRIES) {
      sessionIdRetries += 1
      mainHandler.postDelayed(retrySessionId, SESSION_ID_RETRY_DELAY_MS)
    }
  }

  /**
   * Main thread only. Attaches the effects to the target player's own session while Voice Boost
   * is on and playing, and never to session 0. Returns whether Voice Boost runs natively; when it
   * does not (no session id, or the device refused the effects), JS runs its own leveler.
   */
  private fun syncVoiceBoostEffect(): Boolean {
    val sessionId = targetSessionId()
    val shouldRun = voiceBoostEnabled && voiceBoostActive && sessionId != UNKNOWN_AUDIO_SESSION
    if (!shouldRun || sessionId != attachedSessionId) {
      releaseVoiceBoostEffects()
    }
    if (shouldRun && attachedSessionId == UNKNOWN_AUDIO_SESSION && !effectAttachFailed) {
      effectAttachFailed = !attachVoiceBoostEffects(sessionId)
    }
    scheduleSessionIdRetry(sessionId)
    // Until JS names a player, stay optimistic so the leveler does not start for one frame.
    nativeVoiceBoostSupported =
      voiceBoostTarget == null || (sessionId != UNKNOWN_AUDIO_SESSION && !effectAttachFailed)
    return nativeVoiceBoostSupported
  }

  override fun definition() = ModuleDefinition {
    Name("PineSystemVolume")

    Events(
      VOLUME_CHANGE_EVENT,
      VOICE_RESULT_EVENT,
      VOICE_STATE_EVENT,
      VOICE_ERROR_EVENT
    )

    Function("isHardwareVolumeViewSupported") {
      false
    }

    Function("isNativeVoiceBoostSupported") {
      nativeVoiceBoostSupported
    }

    Function("isVoiceRecognitionSupported") {
      try {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
          SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
      } catch (_: Exception) {
        false
      }
    }

    AsyncFunction("startVoiceRecognition") { promise: Promise ->
      val sessionId = voiceSessionId.incrementAndGet()
      val hasMic = ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.RECORD_AUDIO
      ) == PackageManager.PERMISSION_GRANTED
      if (!hasMic) {
        val perms = appContext.permissions
        if (perms != null) {
          perms.askForPermissions(
            { results ->
              if (voiceSessionId.get() != sessionId) {
                promise.resolve(mapOf("started" to false, "denied" to false))
                return@askForPermissions
              }
              val granted = results[Manifest.permission.RECORD_AUDIO]?.status == PermissionsStatus.GRANTED
              if (granted) {
                startDictation(sessionId, promise)
              } else {
                val msg = "Microphone permission is required for voice search."
                promise.resolve(mapOf("started" to false, "denied" to true, "error" to msg))
              }
            },
            Manifest.permission.RECORD_AUDIO
          )
        } else {
          val msg = "Microphone permission is required for voice search."
          promise.resolve(mapOf("started" to false, "denied" to true, "error" to msg))
        }
      } else {
        startDictation(sessionId, promise)
      }
    }

    Function("stopVoiceRecognition") {
      voiceSessionId.incrementAndGet()
      mainHandler.post {
        voiceDictation?.stop()
      }
      true
    }

    Function("configureSpokenAudioSession") {
      true
    }

    Function("setVoiceBoostEnabled") { enabled: Boolean ->
      runOnMainThread {
        if (voiceBoostEnabled != enabled) {
          voiceBoostEnabled = enabled
          effectAttachFailed = false
        }
        syncVoiceBoostEffect()
      }
      true
    }

    Function("setVoiceBoostActive") { active: Boolean ->
      runOnMainThread {
        if (voiceBoostActive != active) {
          voiceBoostActive = active
          effectAttachFailed = false
        }
        syncVoiceBoostEffect()
      }
      true
    }

    AsyncFunction("setVoiceBoostTarget") { player: SharedObject ->
      if (voiceBoostTarget?.get() !== player) {
        voiceBoostTarget = WeakReference(player)
        effectAttachFailed = false
        sessionIdRetries = 0
      }
      syncVoiceBoostEffect()
    }.runOnQueue(Queues.MAIN)

    Function("setSmartSpeedSamplingEnabled") { _: Boolean ->
      true
    }

    Function("getSystemVolume") {
      try {
        readMusicVolume()
      } catch (_: Exception) {
        1.0
      }
    }

    Function("setSystemVolume") { level: Double ->
      try {
        val clamped = level.coerceIn(0.0, 1.0)
        val am = audioManager
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        if (max > 0) {
          val target = (clamped * max).roundToInt().coerceIn(0, max)
          am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
        }
      } catch (e: Exception) {
        Log.w(TAG, "Failed to set system volume", e)
      }
    }

    OnStartObserving(VOLUME_CHANGE_EVENT) {
      isObserving = true
      registerVolumeReceiver()
    }

    OnStopObserving(VOLUME_CHANGE_EVENT) {
      isObserving = false
      unregisterVolumeReceiver()
    }

    OnActivityEntersForeground {
      if (isObserving) {
        registerVolumeReceiver()
        mainHandler.post {
          try {
            val payload = Bundle().apply {
              putDouble("volume", readMusicVolume())
            }
            sendEvent(VOLUME_CHANGE_EVENT, payload)
          } catch (_: Exception) {
            // ignore
          }
        }
      }
    }

    OnActivityEntersBackground {
      unregisterVolumeReceiver()
    }

    OnDestroy {
      isObserving = false
      voiceSessionId.incrementAndGet()
      mainHandler.removeCallbacksAndMessages(null)
      runOnMainThread {
        voiceBoostActive = false
        voiceBoostTarget = null
        releaseVoiceBoostEffects()
      }
      val dictation = voiceDictation
      voiceDictation = null
      if (dictation != null) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
          dictation.destroy()
        } else {
          mainHandler.post { dictation.destroy() }
        }
      }
      unregisterVolumeReceiver()
    }
  }

  private fun startDictation(sessionId: Long, promise: Promise) {
    mainHandler.post {
      try {
        if (voiceSessionId.get() != sessionId) {
          promise.resolve(mapOf("started" to false, "denied" to false))
          return@post
        }
        val available =
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
        if (!available) {
          val msg = "On-device voice search is unavailable on this device/locale."
          promise.resolve(mapOf("started" to false, "denied" to false, "error" to msg))
          return@post
        }
        val ctrl = voiceDictation ?: VoiceDictationController(
          context = context,
          onResult = { text, isFinal ->
            sendEvent(VOICE_RESULT_EVENT, Bundle().apply {
              putString("text", text)
              putBoolean("isFinal", isFinal)
            })
          },
          onState = { listening ->
            sendEvent(VOICE_STATE_EVENT, Bundle().apply {
              putBoolean("listening", listening)
            })
          },
          onError = { message ->
            sendEvent(VOICE_ERROR_EVENT, Bundle().apply {
              putString("message", message)
              putBoolean("denied", false)
            })
          }
        ).also { voiceDictation = it }
        ctrl.start()
        promise.resolve(mapOf("started" to true, "denied" to false))
      } catch (e: Exception) {
        val msg = e.message ?: "Unable to start voice recognition."
        promise.resolve(mapOf("started" to false, "denied" to false, "error" to msg))
      }
    }
  }
}

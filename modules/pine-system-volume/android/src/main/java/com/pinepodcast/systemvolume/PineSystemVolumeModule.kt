package com.pinepodcast.systemvolume

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioManager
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
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

private const val TAG = "PineSystemVolume"
private const val VOLUME_CHANGE_EVENT = "onVolumeChange"
private const val VOICE_RESULT_EVENT = "onVoiceResult"
private const val VOICE_STATE_EVENT = "onVoiceState"
private const val VOICE_ERROR_EVENT = "onVoiceError"
private const val ACTION_VOLUME_CHANGED = "android.media.VOLUME_CHANGED_ACTION"
private const val EXTRA_VOLUME_STREAM_TYPE = "android.media.EXTRA_VOLUME_STREAM_TYPE"

class PineSystemVolumeModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val audioManager: AudioManager
    get() = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  private val mainHandler = Handler(Looper.getMainLooper())
  private var isObserving = false
  private var isReceiverRegistered = false

  // Native Broadcast Vocal Mastering DSP state (only attached while voiceBoostEnabled && playbackActive)
  private var voiceBoostEnabled = false
  private var voiceBoostActive = false
  private var effectAttachFailed = false
  private var dynamicsProcessing: DynamicsProcessing? = null
  private var loudnessEnhancer: LoudnessEnhancer? = null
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

  @RequiresApi(Build.VERSION_CODES.P)
  private fun attachDynamicsProcessing(): Boolean {
    return try {
      val config = DynamicsProcessing.Config.Builder(
        DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
        2,
        true, 5,   // Pre-EQ: 5 broadcast vocal bands
        true, 1,   // MBC: 1 wideband soft-knee 3:1 speech compressor
        false, 0,  // Post-EQ unused
        true       // Brickwall soft limiter at -1.5 dBFS
      ).build()

      // Broadcast vocal EQ: 80Hz rumble cut, 220Hz warmth, 1.2kHz clarity, 3.5kHz presence, 12kHz smooth air
      val preEq = DynamicsProcessing.Eq(true, true, 5).apply {
        setBand(0, DynamicsProcessing.EqBand(true, 80f, -9.0f))
        setBand(1, DynamicsProcessing.EqBand(true, 220f, 1.5f))
        setBand(2, DynamicsProcessing.EqBand(true, 1200f, 0.5f))
        setBand(3, DynamicsProcessing.EqBand(true, 3500f, 2.5f))
        setBand(4, DynamicsProcessing.EqBand(true, 12000f, 0.0f))
      }
      config.setPreEqAllChannelsTo(preEq)

      // Bidirectional speech-leveling MBC: cuts loud speakers down & lifts quiet voices up while gating <-55dB noise
      val mbc = DynamicsProcessing.Mbc(true, true, 1).apply {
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
      config.setMbcAllChannelsTo(mbc)

      // -1.0 dBFS brickwall limiter so boosted speech never clips
      val limiter = DynamicsProcessing.Limiter(
        true,
        true,
        0,
        1.0f,
        50.0f,
        10.0f,
        -1.0f,
        0.0f
      )
      config.setLimiterAllChannelsTo(limiter)

      val dp = DynamicsProcessing(0, 0, config)
      dp.enabled = true
      dynamicsProcessing = dp
      true
    } catch (e: Exception) {
      Log.w(TAG, "DynamicsProcessing unavailable on this device, falling back to LoudnessEnhancer", e)
      false
    }
  }

  private fun attachLoudnessFallback(): Boolean {
    return try {
      val le = LoudnessEnhancer(0)
      le.setTargetGain(350) // +3.5 dB broadcast speech loudness lift
      le.enabled = true
      loudnessEnhancer = le
      true
    } catch (e: Exception) {
      Log.w(TAG, "LoudnessEnhancer unavailable on this device", e)
      false
    }
  }

  private fun releaseVoiceBoostEffects() {
    try {
      dynamicsProcessing?.enabled = false
      dynamicsProcessing?.release()
    } catch (_: Exception) {
      // ignore
    } finally {
      dynamicsProcessing = null
    }
    try {
      loudnessEnhancer?.enabled = false
      loudnessEnhancer?.release()
    } catch (_: Exception) {
      // ignore
    } finally {
      loudnessEnhancer = null
    }
  }

  private fun syncVoiceBoostEffect(): Boolean {
    val shouldRun = voiceBoostEnabled && voiceBoostActive
    if (!shouldRun) {
      effectAttachFailed = false
      releaseVoiceBoostEffects()
      return false
    }
    if (dynamicsProcessing != null || loudnessEnhancer != null) {
      try {
        dynamicsProcessing?.enabled = true
        loudnessEnhancer?.enabled = true
        return true
      } catch (_: Exception) {
        releaseVoiceBoostEffects()
      }
    }
    if (effectAttachFailed) {
      return false
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && attachDynamicsProcessing()) {
      return true
    }
    if (attachLoudnessFallback()) {
      return true
    }
    effectAttachFailed = true
    return false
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
      !effectAttachFailed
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
      if (voiceBoostEnabled != enabled) {
        voiceBoostEnabled = enabled
        effectAttachFailed = false
      }
      syncVoiceBoostEffect()
    }

    Function("setVoiceBoostActive") { active: Boolean ->
      if (voiceBoostActive != active) {
        voiceBoostActive = active
        effectAttachFailed = false
      }
      syncVoiceBoostEffect()
    }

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
      voiceBoostActive = false
      effectAttachFailed = false
      voiceSessionId.incrementAndGet()
      releaseVoiceBoostEffects()
      mainHandler.removeCallbacksAndMessages(null)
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

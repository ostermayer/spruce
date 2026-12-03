package com.pinepodcast.systemvolume

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import java.util.Locale

internal class VoiceDictationController(
  private val context: Context,
  private val onResult: (String, Boolean) -> Unit,
  private val onState: (Boolean) -> Unit,
  private val onError: (String) -> Unit
) : RecognitionListener {
  private var engine: SpeechRecognizer? = null
  private var active = false
  private var bufferedText = ""

  fun start() {
    tearDownEngine()
    if (
      Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
      !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
    ) {
      throw IllegalStateException("On-device voice search is unavailable on this device/locale.")
    }
    val sr = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
    sr.setRecognitionListener(this)
    engine = sr
    bufferedText = ""
    active = true
    onState(true)

    val req = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
      putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
      putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }
    sr.startListening(req)
  }

  fun stop() {
    if (!active) return
    val text = bufferedText
    val wasActive = tearDownSession()
    if (text.isNotEmpty()) {
      onResult(text, true)
    }
    if (wasActive) onState(false)
  }

  fun destroy() {
    active = false
    bufferedText = ""
    tearDownEngine()
  }

  private fun tearDownSession(): Boolean {
    val wasActive = active
    active = false
    bufferedText = ""
    tearDownEngine()
    return wasActive
  }

  private fun tearDownEngine() {
    val sr = engine ?: return
    engine = null
    runCatching { sr.stopListening() }
    runCatching { sr.cancel() }
    runCatching { sr.destroy() }
  }

  private fun topMatch(bundle: Bundle?): String =
    bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
      ?.firstOrNull()
      ?.trim()
      .orEmpty()

  override fun onReadyForSpeech(params: Bundle?) = Unit
  override fun onBeginningOfSpeech() = Unit
  override fun onRmsChanged(rmsdB: Float) = Unit
  override fun onBufferReceived(buffer: ByteArray?) = Unit
  override fun onEndOfSpeech() = Unit
  override fun onEvent(eventType: Int, params: Bundle?) = Unit

  override fun onPartialResults(partialResults: Bundle?) {
    if (!active) return
    val text = topMatch(partialResults)
    if (text.isNotEmpty()) {
      bufferedText = text
      onResult(text, false)
    }
  }

  override fun onResults(results: Bundle?) {
    if (!active) return
    val text = topMatch(results).ifEmpty { bufferedText }
    val wasActive = tearDownSession()
    if (text.isNotEmpty()) {
      onResult(text, true)
    }
    if (wasActive) onState(false)
  }

  override fun onError(error: Int) {
    if (!active) return
    val text = bufferedText
    val wasActive = tearDownSession()
    if (text.isNotEmpty()) {
      onResult(text, true)
    } else if (error != SpeechRecognizer.ERROR_CLIENT && error != SpeechRecognizer.ERROR_NO_MATCH) {
      onError("Voice recognition failed (code $error). Try speaking closer to the microphone.")
    }
    if (wasActive) onState(false)
  }
}

package com.spruceapp.audioalign

import android.net.Uri
import android.os.Process
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.Executors

internal class AudioWindowException(message: String, cause: Throwable?) :
  CodedException("ERR_AUDIO_WINDOW", message, cause)

/**
 * DAI alignment's decoder (ADR-047): the `dai-fp-v1` descriptors of one window of a downloaded
 * file. One background-priority thread decodes, one window at a time, off the JS thread.
 */
class SpruceAudioAlignModule : Module() {
  private val executor = Executors.newSingleThreadExecutor { task ->
    Thread({
      Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
      task.run()
    }, "SpruceAudioAlign")
  }
  private val decoderThread = executor.asCoroutineDispatcher()

  override fun definition() = ModuleDefinition {
    Name("SpruceAudioAlign")

    AsyncFunction("fingerprintWindow") Coroutine { fileUri: String, startSec: Double, durationSec: Double, phases: Int ->
      withContext(decoderThread) {
        val window = try {
          AudioWindowDecoder.decode(localPath(fileUri), startSec, durationSec, phases)
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The audio could not be read.", error)
        }
        mapOf(
          "startSec" to window.startSec,
          "phases" to window.phasesBase64,
          "fileDurationSec" to window.fileDurationSec
        )
      }
    }

    OnDestroy {
      executor.shutdownNow()
    }
  }

  private fun localPath(fileUri: String): String {
    val trimmed = fileUri.trim()
    val path = if (trimmed.startsWith("/")) trimmed else Uri.parse(trimmed).takeIf { it.scheme == "file" }?.path
    require(path != null && File(path).isFile) { "Only a downloaded file can be read." }
    return path
  }
}

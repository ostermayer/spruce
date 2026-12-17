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
import java.util.concurrent.atomic.AtomicInteger

/**
 * A window's failure for JS, with a code the search reads: a deadline or a cancel stays one
 * (`ERR_AUDIO_WINDOW_TIMEOUT`, `ERR_AUDIO_WINDOW_CANCELLED`), never a decode error that would be
 * kept as the file's result (review round 2, Astra F10).
 */
internal class AudioWindowException(message: String, cause: Throwable?) :
  CodedException(codeOf(cause), message, cause)

private fun codeOf(cause: Throwable?): String = when ((cause as? AudioWindowDecoder.Stopped)?.message) {
  "timeout" -> "ERR_AUDIO_WINDOW_TIMEOUT"
  "cancelled" -> "ERR_AUDIO_WINDOW_CANCELLED"
  else -> "ERR_AUDIO_WINDOW"
}

/**
 * DAI alignment's decoder (ADR-047): the `dai-fp-v1` descriptors of one window of a downloaded
 * file, and the file's content hash. One background-priority thread works, one call at a time,
 * off the JS thread; `cancelAll` stops the call in flight (a generation it checks as it goes).
 */
class SpruceAudioAlignModule : Module() {
  private val executor = Executors.newSingleThreadExecutor { task ->
    Thread({
      Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
      task.run()
    }, "SpruceAudioAlign")
  }
  private val decoderThread = executor.asCoroutineDispatcher()
  private val generation = AtomicInteger()

  override fun definition() = ModuleDefinition {
    Name("SpruceAudioAlign")

    AsyncFunction("fingerprintWindow") Coroutine { fileUri: String, startSec: Double, durationSec: Double, phases: Int, deadlineMs: Double ->
      val started = generation.get()
      withContext(decoderThread) {
        val window = try {
          AudioWindowDecoder.decode(localPath(fileUri), startSec, durationSec, phases, deadlineMs.toLong()) { generation.get() != started }
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The audio could not be read.", error)
        }
        mapOf(
          "startSec" to window.startSec,
          "phases" to window.phasesBase64,
          "quiet" to window.quietBase64,
          "fileDurationSec" to window.fileDurationSec
        )
      }
    }

    AsyncFunction("fileContentHash") Coroutine { fileUri: String ->
      val started = generation.get()
      withContext(decoderThread) {
        try {
          FileContentHash.of(localPath(fileUri)) { generation.get() != started }
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The file could not be read.", error)
        }
      }
    }

    Function("cancelAll") {
      generation.incrementAndGet()
    }

    Function("releaseCaches") {
      Mp3FrameIndex.release()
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

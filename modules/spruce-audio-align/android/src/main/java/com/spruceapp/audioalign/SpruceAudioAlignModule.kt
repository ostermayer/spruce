package com.spruceapp.audioalign

import android.net.Uri
import android.os.Process
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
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

internal class LoadTrackReferenceOptions : Record {
  @Field var jobId: String = ""
  @Field var wordsBase64: String = ""
  @Field var quietBase64: String = ""
  @Field var activeBase64: String = ""
  @Field var eligibleBase64: String = ""
  @Field var wordCount: Int = 0
}

internal class ScanTrackAnchorOptions : Record {
  @Field var handleId: String = ""
  @Field var jobId: String = ""
  @Field var probePhasesBase64: List<String> = emptyList()
  @Field var probeQuietBase64: List<String> = emptyList()
  @Field var firstR: Int = 0
  @Field var lastR: Int = 0
  @Field var veto: Boolean = false
  @Field var hintR: Int = -1
  @Field var deadlineMs: Double = 0.0
}

internal class VetoTrackGapOptions : Record {
  @Field var handleId: String = ""
  @Field var jobId: String = ""
  @Field var gapPhasesBase64: List<String> = emptyList()
  @Field var gapQuietBase64: List<String> = emptyList()
  @Field var gapWordCount: Int = 0
  @Field var deadlineMs: Double = 0.0
}

/**
 * DAI alignment's decoder & anchor scanner (ADR-049 / ADR-051): `dai-fp-v1` descriptors of one
 * window of a downloaded file, native Hamming anchor scanning on a loaded reference track, and
 * the file's content hash. Decodes/scans run on one background thread (`decoderThread`); content
 * hashing runs on its own background thread (`hashThread`) so playback-start hashes never queue
 * behind v2 alignment and `cancelJob(jobId)` never cancels `fileContentHash`.
 */
class SpruceAudioAlignModule : Module() {
  private val executor = Executors.newSingleThreadExecutor { task ->
    Thread({
      Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
      task.run()
    }, "SpruceAudioAlign")
  }
  private val hashExecutor = Executors.newSingleThreadExecutor { task ->
    Thread({
      Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
      task.run()
    }, "SpruceAudioHash")
  }
  private val decoderThread = executor.asCoroutineDispatcher()
  private val hashThread = hashExecutor.asCoroutineDispatcher()
  private val generation = AtomicInteger()
  private val cancelLock = Any()
  private val cancelledJobs = LinkedHashSet<String>()

  private fun markJobCancelled(jobId: String) {
    if (jobId.isEmpty()) return
    synchronized(cancelLock) {
      cancelledJobs.add(jobId)
      if (cancelledJobs.size > 128) {
        val it = cancelledJobs.iterator()
        if (it.hasNext()) {
          it.next()
          it.remove()
        }
      }
    }
    TrackAnchorScanner.releaseForJob(jobId)
  }

  private fun isJobCancelled(jobId: String?): Boolean {
    if (jobId.isNullOrEmpty()) return false
    synchronized(cancelLock) { return cancelledJobs.contains(jobId) }
  }

  override fun definition() = ModuleDefinition {
    Name("SpruceAudioAlign")

    AsyncFunction("fingerprintWindow") Coroutine { fileUri: String, startSec: Double, durationSec: Double, phases: Int, deadlineMs: Double, jobId: String? ->
      val started = generation.get()
      withContext(decoderThread) {
        val window = try {
          AudioWindowDecoder.decode(localPath(fileUri), startSec, durationSec, phases, deadlineMs.toLong()) {
            generation.get() != started || isJobCancelled(jobId)
          }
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

    AsyncFunction("loadTrackReference") Coroutine { options: LoadTrackReferenceOptions ->
      withContext(decoderThread) {
        try {
          TrackAnchorScanner.loadReference(
            options.jobId,
            options.wordsBase64,
            options.quietBase64,
            options.activeBase64,
            options.eligibleBase64,
            options.wordCount
          )
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The reference track could not be loaded.", error)
        }
      }
    }

    Function("releaseTrackReference") { handleId: String ->
      TrackAnchorScanner.releaseReference(handleId)
    }

    AsyncFunction("scanTrackAnchor") Coroutine { options: ScanTrackAnchorOptions ->
      val started = generation.get()
      withContext(decoderThread) {
        val hit = try {
          TrackAnchorScanner.scan(
            options.handleId,
            options.probePhasesBase64,
            options.probeQuietBase64,
            options.firstR,
            options.lastR,
            options.veto,
            options.hintR,
            options.deadlineMs.toLong()
          ) { generation.get() != started || isJobCancelled(options.jobId) }
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The anchor scan failed.", error)
        }
        hit?.let { mapOf("p" to it.p, "r" to it.r, "errors" to it.errors) }
      }
    }

    AsyncFunction("vetoTrackGap") Coroutine { options: VetoTrackGapOptions ->
      val started = generation.get()
      withContext(decoderThread) {
        try {
          TrackAnchorScanner.vetoGap(
            options.handleId,
            options.gapPhasesBase64,
            options.gapQuietBase64,
            options.gapWordCount,
            options.deadlineMs.toLong()
          ) { generation.get() != started || isJobCancelled(options.jobId) }
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The gap veto scan failed.", error)
        }
      }
    }

    AsyncFunction("fileContentHash") Coroutine { fileUri: String ->
      val started = generation.get()
      withContext(hashThread) {
        try {
          FileContentHash.of(localPath(fileUri)) { generation.get() != started }
        } catch (error: Throwable) {
          throw AudioWindowException(error.message ?: "The file could not be read.", error)
        }
      }
    }

    Function("cancelJob") { jobId: String ->
      markJobCancelled(jobId)
    }

    Function("cancelAll") {
      generation.incrementAndGet()
      TrackAnchorScanner.releaseAll()
    }

    Function("releaseCaches") {
      Mp3FrameIndex.release()
      TrackAnchorScanner.releaseAll()
    }

    OnDestroy {
      TrackAnchorScanner.releaseAll()
      executor.shutdownNow()
      hashExecutor.shutdownNow()
    }
  }

  private fun localPath(fileUri: String): String {
    val trimmed = fileUri.trim()
    val path = if (trimmed.startsWith("/")) trimmed else Uri.parse(trimmed).takeIf { it.scheme == "file" }?.path
    require(path != null && File(path).isFile) { "Only a downloaded file can be read." }
    return path
  }
}

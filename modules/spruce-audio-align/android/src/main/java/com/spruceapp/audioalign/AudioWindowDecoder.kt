package com.spruceapp.audioalign

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.SystemClock
import android.util.Base64
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.min

/** One decoded window: in phase p of P, descriptor k is at `startSec + (k + p / P) * 0.064`. */
class FingerprintWindow(val startSec: Double, val phasesBase64: List<String>, val quietBase64: List<String>, val fileDurationSec: Double)

/**
 * Decodes a time window of a downloaded file with MediaCodec, mixes it to mono, brings it to
 * 8 kHz (`Decimator`) and fingerprints it at each phase as it streams: at most one window of
 * descriptors is held, never the PCM. An MP3 is fed from its own frame index (`Mp3FrameIndex`:
 * MediaExtractor's MP3 seek is seconds off in a long file); anything else through MediaExtractor,
 * whose MP4 sample tables are exact. Decoding starts 300 ms early so the codec and the filter
 * settle; the codec, the extractor and the file are always released. A window stops at its
 * deadline or when cancelled (`stop`), checked on every turn of the codec loop.
 */
object AudioWindowDecoder {
  const val MAX_WINDOW_SEC = 300.0
  const val MAX_PHASES = 4
  private const val MP3_MIME = "audio/mpeg"
  private const val MP3_FRAMES_PER_BUFFER = 32
  private const val PREROLL_US = 300_000L
  /** Inputs are queued without waiting; an output is waited for briefly, then input goes on. */
  private const val OUTPUT_WAIT_US = 2_000L
  /** A codec that stops answering is given up on. */
  private const val STALL_LIMIT_MS = 15_000L
  private const val US_PER_SEC = 1_000_000.0

  /** Compressed input for the codec: the next access unit's size and time, or null at the end. */
  private interface Input {
    fun next(buffer: ByteBuffer): Pair<Int, Long>?
  }

  /** Why a window stopped before its end (its message is the reason). */
  class Stopped(reason: String) : RuntimeException(reason)

  /**
   * `deadlineMs`: how long the window may take; `cancelled`: true once JS stopped every window.
   */
  fun decode(path: String, startSec: Double, durationSec: Double, phases: Int, deadlineMs: Long, cancelled: () -> Boolean): FingerprintWindow {
    val deadlineAt = SystemClock.elapsedRealtime() + max(0L, deadlineMs)
    val stop = {
      if (cancelled()) throw Stopped("cancelled")
      if (SystemClock.elapsedRealtime() > deadlineAt) throw Stopped("timeout")
    }
    val extractor = MediaExtractor()
    var file: RandomAccessFile? = null
    var codec: MediaCodec? = null
    try {
      extractor.setDataSource(path)
      val track = (0 until extractor.trackCount).firstOrNull { i ->
        extractor.getTrackFormat(i).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
      } ?: throw IllegalStateException("The file has no audio track.")
      val format = extractor.getTrackFormat(track)
      val mime = format.getString(MediaFormat.KEY_MIME)!!
      val mp3 = if (mime == MP3_MIME) Mp3FrameIndex.of(path, stop) else null
      val fileSec = mp3?.let { it.durationUs / US_PER_SEC }
        ?: if (format.containsKey(MediaFormat.KEY_DURATION)) format.getLong(MediaFormat.KEY_DURATION) / US_PER_SEC else 0.0
      if (fileSec <= 0) throw IllegalStateException("The file has no duration.")
      val start = if (startSec.isFinite()) max(0.0, startSec) else 0.0
      val length = min(MAX_WINDOW_SEC, min(if (durationSec.isFinite()) max(0.0, durationSec) else 0.0, fileSec - start))
      val phaseCount = min(MAX_PHASES, max(1, phases))
      // Phase p starts p / P of a hop later.
      val dsps = List(phaseCount) { p -> AudioFingerprintDSP(skip = p * AudioFingerprintDSP.HOP_SIZE / phaseCount) }
      if (length <= 0) return FingerprintWindow(start, List(phaseCount) { "" }, List(phaseCount) { "" }, fileSec)
      val fromUs = max(0L, (start * US_PER_SEC).toLong() - PREROLL_US)
      val untilUs = ((start + length) * US_PER_SEC).toLong() + PREROLL_US
      val input: Input = if (mp3 != null) {
        file = RandomAccessFile(path, "r")
        mp3Input(mp3, Mp3FrameIndex.Reader(file), fromUs, untilUs, stop)
      } else {
        extractor.selectTrack(track)
        extractor.seekTo(fromUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        extractorInput(extractor, untilUs)
      }
      stop()
      codec = MediaCodec.createDecoderByType(mime)
      codec.configure(mp3?.let { MediaFormat.createAudioFormat(MP3_MIME, it.sampleRate, it.channels) } ?: format, null, null, 0)
      codec.start()
      val firstSec = run(input, codec, WindowSink(start, start + length) { sample -> for (dsp in dsps) dsp.push(sample) }, stop)
      val encoded = dsps.map { Base64.encodeToString(it.descriptorBytes(), Base64.NO_WRAP) }
      val quiet = dsps.map { Base64.encodeToString(it.quietBytes(), Base64.NO_WRAP) }
      return FingerprintWindow(firstSec ?: start, encoded, quiet, fileSec)
    } finally {
      try { codec?.stop() } catch (_: Throwable) {}
      try { codec?.release() } catch (_: Throwable) {}
      try { extractor.release() } catch (_: Throwable) {}
      try { file?.close() } catch (_: Throwable) {}
    }
  }

  private fun extractorInput(extractor: MediaExtractor, untilUs: Long) = object : Input {
    override fun next(buffer: ByteBuffer): Pair<Int, Long>? {
      val size = extractor.readSampleData(buffer, 0)
      val timeUs = extractor.sampleTime
      if (size < 0 || timeUs > untilUs) return null
      extractor.advance()
      return size to timeUs
    }
  }

  /**
   * MP3 frames from the one that holds `fromUs` (walked to by header from the checkpoint before
   * it, so the decoder reads the warm-up the search pays for and one frame more at most; review
   * round 2, Astra F12), at their exact times, several whole frames to an input buffer: a software
   * codec runs in another process, and a buffer per 26 ms frame made each window cost its round
   * trips (measured: four times the decoding itself).
   */
  private fun mp3Input(index: Mp3FrameIndex, reader: Mp3FrameIndex.Reader, fromUs: Long, untilUs: Long, stop: () -> Unit): Input {
    var (offset, checkpointUs) = index.checkpointBefore(fromUs)
    var startTime = checkpointUs.toDouble()
    while (true) {
      val frame = Mp3FrameIndex.nextFrame(reader, offset, synced = true, stop = stop) ?: break
      val frameUs = frame.samples * US_PER_SEC / frame.sampleRate
      if (startTime + frameUs > fromUs) break
      offset = frame.offset + frame.length
      startTime += frameUs
    }
    return object : Input {
      private var at = offset
      private var time = startTime
      private var bytes = ByteArray(0)

      override fun next(buffer: ByteBuffer): Pair<Int, Long>? {
        buffer.clear()
        val firstTimeUs = time.toLong()
        var frames = 0
        while (frames < MP3_FRAMES_PER_BUFFER && time <= untilUs) {
          // Checkpoints and each frame's end are frame starts: walked as the index walked them.
          val frame = Mp3FrameIndex.nextFrame(reader, at, synced = true, stop = stop) ?: break
          if (frame.length > buffer.remaining()) break
          if (bytes.size < frame.length) bytes = ByteArray(frame.length)
          val read = reader.read(frame.offset, bytes, frame.length)
          if (read <= 0) break
          buffer.put(bytes, 0, read)
          at = frame.offset + frame.length
          time += frame.samples * US_PER_SEC / frame.sampleRate
          frames++
          // A stitched file may change rate: a new rate starts its own buffer.
          if (Mp3FrameIndex.nextFrame(reader, at, synced = true)?.sampleRate?.let { it != frame.sampleRate } == true) break
        }
        return if (frames == 0) null else buffer.position() to firstTimeUs
      }
    }
  }

  /** Pumps input and output until the window is covered or the stream ends. */
  private fun run(input: Input, codec: MediaCodec, sink: WindowSink, stop: () -> Unit): Double? {
    val info = MediaCodec.BufferInfo()
    var inputDone = false
    var lastProgress = SystemClock.elapsedRealtime()
    while (!sink.done) {
      stop()
      while (!inputDone) {
        val index = codec.dequeueInputBuffer(0)
        if (index < 0) break
        // Past the window's end the rest is not needed: end of stream now, so the codec drains.
        val unit = input.next(codec.getInputBuffer(index)!!)
        if (unit == null) {
          codec.queueInputBuffer(index, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
          inputDone = true
        } else {
          codec.queueInputBuffer(index, 0, unit.first, unit.second, 0)
        }
      }
      val index = codec.dequeueOutputBuffer(info, OUTPUT_WAIT_US)
      when {
        index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> sink.setFormat(codec.outputFormat)
        index >= 0 -> {
          if (info.size > 0) {
            if (!sink.hasFormat) sink.setFormat(codec.outputFormat)
            sink.accept(codec.getOutputBuffer(index)!!, info)
          }
          codec.releaseOutputBuffer(index, false)
          lastProgress = SystemClock.elapsedRealtime()
          if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
      }
      if (SystemClock.elapsedRealtime() - lastProgress > STALL_LIMIT_MS) throw IllegalStateException("The decoder stalled.")
    }
    return sink.firstSec
  }

  /** Decoded buffers to mono samples on the file's clock, into the decimator and the DSPs. */
  private class WindowSink(private val startSec: Double, val endSec: Double, private val emit: (Double) -> Unit) {
    private var rate = 0
    private var channels = 1
    private var floatPcm = false
    private var decimator: Decimator? = null
    var hasFormat = false
      private set
    val done: Boolean
      get() = decimator?.let { it.nextOutputSec() > endSec } ?: false
    val firstSec: Double?
      get() = decimator?.firstSec?.takeUnless { it.isNaN() }

    fun setFormat(format: MediaFormat) {
      val newRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
      channels = max(1, format.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
      floatPcm = format.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
        format.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
      if (newRate != rate) {
        // A rate change inside the window keeps its clock: only the filter is made anew.
        val current = decimator
        if (current == null) decimator = Decimator(newRate, startSec, emit) else current.changeRate(newRate)
        rate = newRate
      }
      hasFormat = true
    }

    fun accept(buffer: ByteBuffer, info: MediaCodec.BufferInfo) {
      val pcm = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
      pcm.position(info.offset)
      pcm.limit(info.offset + info.size)
      val bytesPerFrame = channels * (if (floatPcm) 4 else 2)
      val frames = info.size / bytesPerFrame
      val firstSec = info.presentationTimeUs / US_PER_SEC
      val decimator = decimator ?: return
      for (i in 0 until frames) {
        var sum = 0.0
        for (c in 0 until channels) sum += if (floatPcm) pcm.float.toDouble() else pcm.short / 32768.0
        decimator.push(firstSec + i.toDouble() / rate, sum / channels)
        if (decimator.nextOutputSec() > endSec) return
      }
    }
  }
}

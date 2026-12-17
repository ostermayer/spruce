package com.spruceapp.audioalign

import java.io.File
import java.io.RandomAccessFile

/**
 * Exact times for an MP3 (MPEG audio Layer III): MediaExtractor's MP3 seek reads the Xing table,
 * whose 1/256-of-the-file steps put a seek in an hour-long file seconds off (measured on Android
 * 36), so DAI alignment never seeks an MP3 through it. This scans the frame headers once and
 * keeps every 16th frame's byte offset and start time: a window is then fed to the decoder from
 * an exact frame. A stitched file's tags, junk and sample rate changes are stepped over: once in
 * sync, a frame counts by its own header (the frame before a tag or a rate change too); to find
 * sync again a frame must be followed by another, and an ID3 tag is skipped only when its header
 * is whole and its size fits the file. Time 0 is the first audio frame (a Xing, Info or VBRI frame
 * holds no audio and is not counted). Pure Kotlin: no Android types.
 */
internal class Mp3FrameIndex private constructor(
  val path: String,
  private val fileLength: Long,
  private val modified: Long,
  private val offsets: LongArray,
  private val timesUs: LongArray,
  val durationUs: Long,
  val sampleRate: Int,
  val channels: Int
) {
  /** One frame: where it is, how long, its audio's length and its format. */
  class Frame(val offset: Long, val length: Int, val samples: Int, val sampleRate: Int, val channels: Int) {
    val durationUs: Double
      get() = samples * 1_000_000.0 / sampleRate

    /** Decodes under the same output format as `other`. */
    fun sameFormat(other: Frame): Boolean = sampleRate == other.sampleRate && channels == other.channels
  }

  companion object {
    private const val CHECKPOINT_EVERY = 16
    private const val CHUNK = 64 * 1024
    private val BITRATES_V1 = intArrayOf(0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
    private val BITRATES_V2 = intArrayOf(0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
    private val RATES = arrayOf(intArrayOf(11025, 12000, 8000), intArrayOf(0, 0, 0), intArrayOf(22050, 24000, 16000), intArrayOf(44100, 48000, 32000))

    /** Bytes scanned, or frames walked, between two `stop` checks. */
    private const val STOP_EVERY = 4096

    /** The last file's index; read and written without a lock, so `release` never waits on a scan. */
    @Volatile private var cached: Mp3FrameIndex? = null

    /** Drops the kept index (after each job): the next job reads its file afresh. */
    fun release() {
      cached = null
    }

    /**
     * The index of `path`, built once per file (and again when the file changed). The scan checks
     * `stop` (a deadline, a cancel) as it goes and holds no lock (review round 2, Neon F3, Carbon F5,
     * DeepSeek F3, Astra F11).
     */
    fun of(path: String, stop: () -> Unit = {}): Mp3FrameIndex {
      val file = File(path)
      cached?.let { if (it.path == path && it.fileLength == file.length() && it.modified == file.lastModified()) return it }
      return RandomAccessFile(file, "r").use { build(path, file, Reader(it), stop) }.also { cached = it }
    }

    /** The frame whose header starts at `at`, or null when none does. */
    fun frameAt(reader: Reader, at: Long): Frame? {
      if (at + 4 > reader.length) return null
      val b1 = reader.byte(at + 1)
      if (reader.byte(at) != 0xff || b1 and 0xe0 != 0xe0) return null
      val version = (b1 shr 3) and 3
      if (version == 1 || (b1 shr 1) and 3 != 1) return null // reserved version, or not Layer III
      val b2 = reader.byte(at + 2)
      val bitrateIndex = b2 shr 4
      val rateIndex = (b2 shr 2) and 3
      if (bitrateIndex == 0 || bitrateIndex == 15 || rateIndex == 3) return null // free, bad or reserved
      val rate = RATES[version][rateIndex]
      val mpeg1 = version == 3
      val bitrate = (if (mpeg1) BITRATES_V1 else BITRATES_V2)[bitrateIndex] * 1000
      val length = (if (mpeg1) 144 else 72) * bitrate / rate + ((b2 shr 1) and 1)
      val channels = if ((reader.byte(at + 3) shr 6) == 3) 1 else 2
      return Frame(at, length, if (mpeg1) 1152 else 576, rate, channels)
    }

    /** A frame here whose successor follows it: not a stray 0xFF in the data. */
    private fun syncedFrameAt(reader: Reader, at: Long): Frame? {
      val frame = frameAt(reader, at) ?: return null
      val next = at + frame.length
      return if (next >= reader.length || frameAt(reader, next)?.sampleRate == frame.sampleRate) frame else null
    }

    /**
     * The next frame at or after `from`, past tags and junk; null at the end. `synced`: `from` is
     * where the previous frame ended, so a valid header there counts on its own.
     */
    fun nextFrame(reader: Reader, from: Long, synced: Boolean = false, stop: () -> Unit = {}): Frame? {
      if (synced) frameAt(reader, from)?.let { return it }
      var at = from
      while (at + 4 <= reader.length) {
        if ((at - from) % STOP_EVERY == 0L) stop()
        val tag = id3Length(reader, at)
        if (tag != null) {
          at += tag
          continue
        }
        syncedFrameAt(reader, at)?.let { return it }
        at++
      }
      return null
    }

    /**
     * The frames from `from` (a frame start, at `fromUs`) to queue as one decoder input: whole
     * frames, at most `maxFrames` and `room` bytes, until past `untilUs`, all of one format. A
     * software codec decodes a buffer under one output format, so a stitched file's change of rate
     * or of channels starts a new buffer; every scan, the look ahead too, checks `stop` (final
     * check, Neon F4, Carbon F5).
     */
    fun batch(reader: Reader, from: Long, fromUs: Double, untilUs: Long, maxFrames: Int, room: Int, stop: () -> Unit): List<Frame> {
      val frames = ArrayList<Frame>()
      var timeUs = fromUs
      var bytes = 0
      var frame = nextFrame(reader, from, synced = true, stop = stop)
      while (frame != null && frames.size < maxFrames && timeUs <= untilUs && bytes + frame.length <= room) {
        if (frames.isNotEmpty() && !frame.sameFormat(frames[0])) break
        frames.add(frame)
        bytes += frame.length
        timeUs += frame.durationUs
        frame = nextFrame(reader, frame.offset + frame.length, synced = true, stop = stop)
      }
      return frames
    }

    /** The length of a whole ID3v2 tag at `at`, or null when none starts there. */
    private fun id3Length(reader: Reader, at: Long): Long? {
      if (at + 10 > reader.length || !tagAt(reader, at, "ID3")) return null
      val version = reader.byte(at + 3)
      val revision = reader.byte(at + 4)
      val flags = reader.byte(at + 5)
      if (version == 0xff || revision == 0xff || flags and 0x0f != 0) return null
      var size = 0L
      for (i in 6..9) {
        val b = reader.byte(at + i)
        if (b and 0x80 != 0) return null // a size byte is synchsafe: seven bits
        size = (size shl 7) or b.toLong()
      }
      val length = 10 + size + (if (flags and 0x10 != 0) 10 else 0)
      return if (at + length <= reader.length) length else null
    }

    /** A Xing, Info or VBRI header frame: the encoder's notes, no audio. */
    private fun isInfoFrame(reader: Reader, frame: Frame): Boolean {
      val mpeg1 = frame.samples == 1152
      val mono = (reader.byte(frame.offset + 3) shr 6) == 3
      val sideInfo = if (mpeg1) (if (mono) 17 else 32) else (if (mono) 9 else 17)
      val xing = frame.offset + 4 + sideInfo
      return tagAt(reader, xing, "Xing") || tagAt(reader, xing, "Info") || tagAt(reader, frame.offset + 36, "VBRI")
    }

    private fun tagAt(reader: Reader, at: Long, tag: String): Boolean =
      at + 4 <= reader.length && tag.indices.all { reader.byte(at + it) == tag[it].code }

    private fun build(path: String, file: File, reader: Reader, stop: () -> Unit): Mp3FrameIndex {
      val offsets = ArrayList<Long>()
      val times = ArrayList<Long>()
      var timeUs = 0.0
      var count = 0
      var first: Frame? = null
      var frame = nextFrame(reader, 0, stop = stop)
      if (frame != null && isInfoFrame(reader, frame)) frame = nextFrame(reader, frame.offset + frame.length, stop = stop)
      while (frame != null) {
        if (count % STOP_EVERY == 0) stop()
        if (first == null) first = frame
        if (count % CHECKPOINT_EVERY == 0) {
          offsets.add(frame.offset)
          times.add(timeUs.toLong())
        }
        timeUs += frame.durationUs
        count++
        frame = nextFrame(reader, frame.offset + frame.length, synced = true, stop = stop)
      }
      require(first != null) { "No MP3 audio frames." }
      return Mp3FrameIndex(
        path, file.length(), file.lastModified(), offsets.toLongArray(), times.toLongArray(), timeUs.toLong(), first.sampleRate, first.channels
      )
    }
  }

  /** The checkpoint at or before `timeUs`: its byte offset and start time. */
  fun checkpointBefore(timeUs: Long): Pair<Long, Long> {
    var lo = 0
    var hi = timesUs.size - 1
    while (lo < hi) {
      val mid = (lo + hi + 1) ushr 1
      if (timesUs[mid] <= timeUs) lo = mid else hi = mid - 1
    }
    return offsets[lo] to timesUs[lo]
  }

  /** Reads a file in cached chunks: header checks touch a few bytes at a time. */
  class Reader(private val file: RandomAccessFile) {
    val length: Long = file.length()
    private val chunk = ByteArray(CHUNK)
    private var chunkStart = -1L
    private var chunkLength = 0

    fun byte(at: Long): Int {
      if (at < chunkStart || at >= chunkStart + chunkLength) {
        file.seek(at)
        chunkLength = maxOf(0, file.read(chunk, 0, CHUNK))
        chunkStart = at
      }
      return if (at - chunkStart < chunkLength) chunk[(at - chunkStart).toInt()].toInt() and 0xff else 0
    }

    fun read(at: Long, into: ByteArray, length: Int): Int {
      file.seek(at)
      return file.read(into, 0, length)
    }
  }
}

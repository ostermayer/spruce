package com.spruceapp.audioalign

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.ln
import kotlin.math.sin

/**
 * `dai-fp-v1` descriptors of 8 kHz mono PCM, streamed one sample at a time. The same definition
 * as `src/engine/playback/daiFingerprint.ts` (the reference) and the iOS `AudioFingerprintDSP.swift`:
 * 1,024-sample periodic Hann frames, hop 512, 17 frozen bands, bit m of descriptor k set when
 * band difference m grew from FFT frame k to k + 1. A DSP made with `skip` drops that many samples
 * first: the same audio fingerprinted at a later phase. Each descriptor also has a quiet bit: either
 * of its frames' RMS under -70 dBFS (its bits compare noise). Pure Kotlin: no Android types.
 */
class AudioFingerprintDSP(skip: Int = 0) {
  companion object {
    const val FRAME_SIZE = 1024
    const val HOP_SIZE = 512
    private const val BITS = 16
    private const val LOG_FLOOR = 1e-12
    /** -70 dBFS RMS (`DAI_QUIET_FLOOR_DBFS`). */
    private val QUIET_RMS = Math.pow(10.0, -70.0 / 20.0)
    private val BAND_EDGES = intArrayOf(38, 44, 51, 58, 67, 77, 89, 102, 118, 135, 156, 179, 206, 237, 273, 314, 361, 410)
    private val HANN = DoubleArray(FRAME_SIZE) { n -> 0.5 * (1 - cos(2 * PI * n / FRAME_SIZE)) }
    private val BIT_REVERSED = IntArray(FRAME_SIZE).also { table ->
      var j = 0
      for (i in 0 until FRAME_SIZE) {
        table[i] = j
        var bit = FRAME_SIZE shr 1
        while (j and bit != 0) {
          j = j xor bit
          bit = bit shr 1
        }
        j = j or bit
      }
    }
    private val COS = DoubleArray(FRAME_SIZE / 2) { k -> cos(-2 * PI * k / FRAME_SIZE) }
    private val SIN = DoubleArray(FRAME_SIZE / 2) { k -> sin(-2 * PI * k / FRAME_SIZE) }
  }

  private var toSkip = maxOf(0, skip)
  private val ring = DoubleArray(FRAME_SIZE)
  private var filled = 0
  private val re = DoubleArray(FRAME_SIZE)
  private val im = DoubleArray(FRAME_SIZE)
  private var previous = DoubleArray(BITS)
  private var current = DoubleArray(BITS)
  private var fftFrames = 0
  private var words = IntArray(4096)
  private var quiet = BooleanArray(4096)
  private var previousQuiet = false
  var count = 0
    private set

  fun push(sample: Double) {
    if (toSkip > 0) {
      toSkip--
      return
    }
    ring[filled++] = sample
    if (filled == FRAME_SIZE) {
      processFrame()
      System.arraycopy(ring, HOP_SIZE, ring, 0, FRAME_SIZE - HOP_SIZE)
      filled = FRAME_SIZE - HOP_SIZE
    }
  }

  private fun fft() {
    for (i in 0 until FRAME_SIZE) {
      val j = BIT_REVERSED[i]
      if (j > i) {
        var t = re[i]; re[i] = re[j]; re[j] = t
        t = im[i]; im[i] = im[j]; im[j] = t
      }
    }
    var size = 2
    while (size <= FRAME_SIZE) {
      val half = size shr 1
      val step = FRAME_SIZE / size
      for (k in 0 until half) {
        val wr = COS[k * step]
        val wi = SIN[k * step]
        var a = k
        while (a < FRAME_SIZE) {
          val b = a + half
          val tr = re[b] * wr - im[b] * wi
          val ti = re[b] * wi + im[b] * wr
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
          a += size
        }
      }
      size = size shl 1
    }
  }

  private fun processFrame() {
    var sum = 0.0
    for (i in 0 until FRAME_SIZE) {
      sum += ring[i] * ring[i]
      re[i] = ring[i] * HANN[i]
      im[i] = 0.0
    }
    val isQuiet = Math.sqrt(sum / FRAME_SIZE) < QUIET_RMS
    fft()
    var level = 0.0
    for (band in 0 until BAND_EDGES.size - 1) {
      var energy = 0.0
      for (k in BAND_EDGES[band] until BAND_EDGES[band + 1]) energy += re[k] * re[k] + im[k] * im[k]
      val next = ln(energy + LOG_FLOOR)
      if (band > 0) current[band - 1] = level - next
      level = next
    }
    if (fftFrames > 0) {
      var word = 0
      for (m in 0 until BITS) if (current[m] - previous[m] > 0) word = word or (1 shl m)
      if (count == words.size) {
        words = words.copyOf(words.size * 2)
        quiet = quiet.copyOf(quiet.size * 2)
      }
      quiet[count] = isQuiet || previousQuiet
      words[count++] = word
    }
    previousQuiet = isQuiet
    val last = previous
    previous = current
    current = last
    fftFrames++
  }

  /** The quiet bits, one a descriptor, least significant first. */
  fun quietBytes(): ByteArray {
    val out = ByteArray((count + 7) / 8)
    for (k in 0 until count) if (quiet[k]) out[k shr 3] = (out[k shr 3].toInt() or (1 shl (k and 7))).toByte()
    return out
  }

  /** The descriptors as little-endian uint16 bytes, the anchors' wire form before base64. */
  fun descriptorBytes(): ByteArray {
    val out = ByteArray(count * 2)
    for (i in 0 until count) {
      out[2 * i] = (words[i] and 0xff).toByte()
      out[2 * i + 1] = (words[i] shr 8).toByte()
    }
    return out
  }
}

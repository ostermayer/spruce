package com.spruceapp.audioalign

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

/**
 * Mono PCM at the decoder's rate to 8 kHz on the window's own clock: an 8th-order Butterworth
 * low-pass at 3.6 kHz (four biquads) keeps what lies above 4 kHz from folding into the 300 to
 * 3,200 Hz bands, then linear interpolation (accurate on a signal 5x oversampled) puts samples at
 * exactly `startSec + m / 8000`. A stitched file may change rate inside a window: `changeRate`
 * resets only the filter, so the window's clock goes on. Pure Kotlin: no Android types.
 */
class Decimator(inputRate: Int, private val startSec: Double, private val sink: (Double) -> Unit) {
  companion object {
    const val OUTPUT_RATE = 8000
    /** The most a decoder's clock may move between two samples (a frame's priming, a rounding). */
    const val MAX_GAP_SEC = 0.5
    private const val CUTOFF_HZ = 3600.0
    private const val ORDER = 8
  }

  private class Biquad(fc: Double, fs: Double, q: Double) {
    private val b0: Double
    private val b1: Double
    private val a1: Double
    private val a2: Double
    private var z1 = 0.0
    private var z2 = 0.0

    init {
      val w0 = 2 * PI * fc / fs
      val alpha = sin(w0) / (2 * q)
      val a0 = 1 + alpha
      b0 = (1 - cos(w0)) / 2 / a0
      b1 = (1 - cos(w0)) / a0
      a1 = -2 * cos(w0) / a0
      a2 = (1 - alpha) / a0
    }

    fun process(x: Double): Double {
      val y = b0 * x + z1
      z1 = b1 * x - a1 * y + z2
      z2 = b0 * x - a2 * y
      return y
    }
  }

  private var stages = stagesFor(inputRate)

  // Butterworth poles in conjugate pairs: Q = 1 / (2 cos((2k - 1) pi / 2N)).
  private fun stagesFor(rate: Int): List<Biquad> =
    if (rate > OUTPUT_RATE) {
      (1..ORDER / 2).map { k -> Biquad(CUTOFF_HZ, rate.toDouble(), 1 / (2 * cos((2 * k - 1) * PI / (2 * ORDER)))) }
    } else {
      emptyList()
    }

  /** The input's rate changed: a filter for the new rate; the output clock and samples go on. */
  fun changeRate(rate: Int) {
    stages = stagesFor(rate)
  }
  private var previousSec = Double.NaN
  private var previousValue = 0.0
  private var emitted = 0L
  /** The first output time: the window's start, or the first sample when decoding began later. */
  var firstSec = Double.NaN
    private set

  /**
   * One mono sample at `sec` (file time). Samples before the window still warm the filter. A clock
   * that jumps more than MAX_GAP_SEC fails the window: filling the gap would push minutes of made-up
   * samples (review round 2, Neon F4, GLM F2).
   */
  fun push(sec: Double, value: Double) {
    if (!previousSec.isNaN() && sec - previousSec > MAX_GAP_SEC) throw IllegalStateException("The decoder's clock jumped.")
    var y = value
    for (stage in stages) y = stage.process(y)
    if (firstSec.isNaN() && sec >= startSec) {
      firstSec = if (previousSec.isNaN()) sec else startSec
    }
    if (!firstSec.isNaN()) {
      var at = firstSec + emitted.toDouble() / OUTPUT_RATE
      while (at <= sec) {
        val out =
          if (previousSec.isNaN() || sec <= previousSec) y
          else previousValue + (y - previousValue) * (at - previousSec) / (sec - previousSec)
        sink(out)
        emitted++
        at = firstSec + emitted.toDouble() / OUTPUT_RATE
      }
    }
    previousSec = sec
    previousValue = y
  }

  /** File time of the next output sample. */
  fun nextOutputSec(): Double = if (firstSec.isNaN()) startSec else firstSec + emitted.toDouble() / OUTPUT_RATE
}

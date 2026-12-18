package com.spruceapp.audioalign

import android.os.SystemClock
import android.util.Base64
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Native Hamming-distance anchor scanner for full-track DAI alignment (Revision 2 / ADR-051, A2).
 *
 * Bit-for-bit match to `src/engine/playback/daiTrackProbes.ts` and `TrackAnchorScanner.swift`:
 * same constants, chunk order, dynamic rival cap, strict-`<` tie-breaking, exact integer
 * same-offset collapse (`abs((best.p - c.p) - 2 * (best.r - c.r)) <= 3`), quiet masks, and
 * `refEligible` / `active >= 75` / `distinct >= 32` eligibility checks.
 *
 * Holds at most one active reference handle in memory (capped at `MAX_TRACK_BYTES = 700,000`),
 * freed on job end (`releaseReference`), job cancel (`releaseForJob`), or suspend (`releaseAll`).
 */
object TrackAnchorScanner {
  data class ScanHit(val p: Int, val r: Int, val errors: Int)

  private class Reference(
    val handleId: String,
    val jobId: String,
    val words: IntArray,
    val quiet: ByteArray,
    val active: ByteArray,
    val eligible: ByteArray,
    val subEligible: ByteArray
  )

  const val ANCHOR_WORDS = 124
  const val VETO_SUB_WORDS = 31
  const val MAX_TRACK_WORDS = 281_250
  const val MAX_TRACK_BYTES = 700_000
  const val MAX_VETO_GAP_WORDS = 16_000
  private const val HEADER_BYTES = 80
  private const val MAX_BEST_BITS = 476     // floor(0.24 * 124 * 16)
  private const val VETO_SUB_MAX_BITS = 158 // floor(476 / 3)
  private const val MARGIN_BITS = 159       // ceil(0.08 * 124 * 16)
  private const val MAX_RIVAL_CAP = 635     // 476 + 159
  private const val MAX_TOP = 16
  private const val CHUNK_SIZE = 2048
  private const val MIN_ACTIVE_WORDS = 75   // ceil(0.6 * 124)
  private const val MIN_DISTINCT = 32
  private const val QUIET_PROBE_LIMIT = 49  // floor(0.4 * 124)

  private val lock = Any()
  private var activeRef: Reference? = null
  private var nextHandleSeq = 0

  fun loadReference(
    jobId: String,
    wordsBase64: String,
    quietBase64: String,
    activeBase64: String,
    eligibleBase64: String,
    wordCount: Int
  ): String {
    require(wordCount in ANCHOR_WORDS..MAX_TRACK_WORDS) { "Track word count out of range." }
    val maskBytes = (wordCount + 7) / 8
    require(HEADER_BYTES + wordCount * 2 + maskBytes * 2 <= MAX_TRACK_BYTES) { "Track exceeds byte cap." }

    val wordsRaw = Base64.decode(wordsBase64, Base64.DEFAULT)
    val quietRaw = Base64.decode(quietBase64, Base64.DEFAULT)
    val activeRaw = Base64.decode(activeBase64, Base64.DEFAULT)
    val eligibleRaw = Base64.decode(eligibleBase64, Base64.DEFAULT)
    require(
      wordsRaw.size == wordCount * 2 &&
        quietRaw.size == maskBytes &&
        activeRaw.size == maskBytes &&
        eligibleRaw.size == maskBytes
    ) { "Malformed track reference payload." }

    val words = unpackWords(wordsRaw, wordCount)
    val quiet = unpackMask(quietRaw, wordCount)
    val active = unpackMask(activeRaw, wordCount)
    val eligible = unpackMask(eligibleRaw, wordCount)
    val subEligible = buildSubEligible(eligible, wordCount)

    synchronized(lock) {
      nextHandleSeq += 1
      val handleId = "ref-$nextHandleSeq"
      activeRef = Reference(handleId, jobId, words, quiet, active, eligible, subEligible)
      return handleId
    }
  }

  fun releaseReference(handleId: String) {
    synchronized(lock) {
      if (activeRef?.handleId == handleId) activeRef = null
    }
  }

  fun releaseForJob(jobId: String) {
    synchronized(lock) {
      if (activeRef?.jobId == jobId) activeRef = null
    }
  }

  fun releaseAll() {
    synchronized(lock) {
      activeRef = null
    }
  }

  fun scan(
    handleId: String,
    probePhasesBase64: List<String>,
    probeQuietBase64: List<String>,
    firstR: Int,
    lastR: Int,
    veto: Boolean,
    hintR: Int,
    deadlineMs: Long,
    cancelled: () -> Boolean
  ): ScanHit? {
    val deadlineAt = SystemClock.elapsedRealtime() + max(0L, deadlineMs)
    val checkStop = {
      if (cancelled()) throw AudioWindowDecoder.Stopped("cancelled")
      if (SystemClock.elapsedRealtime() > deadlineAt) throw AudioWindowDecoder.Stopped("timeout")
    }
    checkStop()

    val ref = synchronized(lock) { activeRef }
    if (ref == null || ref.handleId != handleId) throw AudioWindowDecoder.Stopped("cancelled")

    val phaseCount = probePhasesBase64.size
    require(phaseCount == 2 && probeQuietBase64.size == phaseCount) { "Expected 2 probe phases." }
    val maskBytes = (ANCHOR_WORDS + 7) / 8
    val probes = Array(phaseCount) { p ->
      val raw = Base64.decode(probePhasesBase64[p], Base64.DEFAULT)
      require(raw.size == ANCHOR_WORDS * 2) { "Malformed probe words." }
      unpackWords(raw, ANCHOR_WORDS)
    }
    val probeQuiet = Array(phaseCount) { p ->
      val raw = Base64.decode(probeQuietBase64[p], Base64.DEFAULT)
      require(raw.size == maskBytes) { "Malformed probe quiet mask." }
      unpackMask(raw, ANCHOR_WORDS)
    }

    // Quiet probe check: reject when both phases are quiet on > 49 of 124 words.
    var bothQuiet = 0
    for (i in 0 until ANCHOR_WORDS) {
      if (probeQuiet[0][i].toInt() != 0 && probeQuiet[1][i].toInt() != 0) {
        bothQuiet += 1
        if (bothQuiet > QUIET_PROBE_LIMIT) return null
      }
    }

    val first = max(0, firstR)
    val last = min(ref.words.size - ANCHOR_WORDS, lastR)
    if (first > last) return null

    val refWords = ref.words
    val refQuiet = ref.quiet
    val refActive = ref.active
    val refEligible = ref.eligible

    fun scoreAt(probe: IntArray, r: Int, cap: Int): Int {
      var errors = 0
      for (j in 0 until ANCHOR_WORDS) {
        errors += Integer.bitCount(probe[j] xor refWords[r + j])
        if (errors > cap) return errors
      }
      return errors
    }

    fun isEligible(p: Int, r: Int): Boolean {
      if (refEligible[r].toInt() == 0) return false
      var activeCount = 0
      var seenCount = 0
      val seen = IntArray(MIN_DISTINCT)
      val q = probeQuiet[p]
      for (i in 0 until ANCHOR_WORDS) {
        if (refActive[r + i].toInt() != 1 || refQuiet[r + i].toInt() != 0 || q[i].toInt() != 0) continue
        activeCount += 1
        if (seenCount < MIN_DISTINCT) {
          val w = refWords[r + i]
          var found = false
          for (s in 0 until seenCount) {
            if (seen[s] == w) {
              found = true
              break
            }
          }
          if (!found) {
            seen[seenCount] = w
            seenCount += 1
          }
        }
      }
      return activeCount >= MIN_ACTIVE_WORDS && seenCount >= MIN_DISTINCT
    }

    if (veto) {
      var chunkStart = first
      while (chunkStart <= last) {
        checkStop()
        val chunkEnd = min(last, chunkStart + CHUNK_SIZE - 1)
        for (p in 0 until phaseCount) {
          val probe = probes[p]
          for (r in chunkStart..chunkEnd) {
            if (refEligible[r].toInt() == 0) continue
            val errors = scoreAt(probe, r, MAX_BEST_BITS)
            if (errors <= MAX_BEST_BITS && isEligible(p, r)) {
              return ScanHit(p, r, errors)
            }
          }
        }
        chunkStart += CHUNK_SIZE
      }
      return null
    }

    val top = ArrayList<ScanHit>(MAX_TOP + 1)

    fun currentCap(): Int {
      if (top.isEmpty() || top[0].errors > MAX_BEST_BITS) return MAX_RIVAL_CAP
      return min(MAX_RIVAL_CAP, top[0].errors + MARGIN_BITS - 1)
    }

    fun addHit(h: ScanHit) {
      for (i in 0 until top.size) {
        if (top[i].r == h.r && top[i].p == h.p) {
          if (h.errors < top[i].errors) {
            top[i] = h
            top.sortBy { it.errors }
          }
          return
        }
      }
      if (top.size == MAX_TOP && h.errors >= top[MAX_TOP - 1].errors) return
      var idx = top.size
      while (idx > 0 && h.errors < top[idx - 1].errors) idx -= 1
      top.add(idx, h)
      if (top.size > MAX_TOP) top.removeAt(top.size - 1)
    }

    // Seed dynamic rival cap from provisional offset before full-reference scan.
    if (hintR in first..last) {
      for (p in 0 until phaseCount) {
        val cap = currentCap()
        val errors = scoreAt(probes[p], hintR, cap)
        if (errors <= cap) addHit(ScanHit(p, hintR, errors))
      }
    }

    var chunkStart = first
    while (chunkStart <= last) {
      checkStop()
      val chunkEnd = min(last, chunkStart + CHUNK_SIZE - 1)
      for (p in 0 until phaseCount) {
        val probe = probes[p]
        var cap = currentCap()
        for (r in chunkStart..chunkEnd) {
          val errors = scoreAt(probe, r, cap)
          if (errors <= cap) {
            addHit(ScanHit(p, r, errors))
            cap = currentCap()
          }
        }
      }
      chunkStart += CHUNK_SIZE
    }

    if (top.isEmpty() || top[0].errors > MAX_BEST_BITS) return null
    val best = top[0]
    for (i in 1 until top.size) {
      val c = top[i]
      val same = abs((best.p - c.p) - 2 * (best.r - c.r)) <= 3
      if (!same && c.errors - best.errors < MARGIN_BITS) return null
    }
    return if (isEligible(best.p, best.r)) best else null
  }

  /**
   * Exact 31-word pigeonhole screen + 124-word verification over a candidate gap against the full
   * loaded reference track. Bit-for-bit match to `vetoTrackGapReference` in `daiTrackProbes.ts`.
   */
  fun vetoGap(
    handleId: String,
    gapPhasesBase64: List<String>,
    gapQuietBase64: List<String>,
    gapWordCount: Int,
    deadlineMs: Long,
    cancelled: () -> Boolean
  ): Boolean {
    val deadlineAt = SystemClock.elapsedRealtime() + max(0L, deadlineMs)
    val checkStop = {
      if (cancelled()) throw AudioWindowDecoder.Stopped("cancelled")
      if (SystemClock.elapsedRealtime() > deadlineAt) throw AudioWindowDecoder.Stopped("timeout")
    }
    checkStop()

    val ref = synchronized(lock) { activeRef }
    if (ref == null || ref.handleId != handleId) throw AudioWindowDecoder.Stopped("cancelled")

    require(gapWordCount in ANCHOR_WORDS..MAX_VETO_GAP_WORDS) { "Veto gap word count out of range." }
    val phaseCount = gapPhasesBase64.size
    require(phaseCount == 2 && gapQuietBase64.size == phaseCount) { "Expected 2 gap phases." }
    val maskBytes = (gapWordCount + 7) / 8
    val gapWords = Array(phaseCount) { p ->
      val raw = Base64.decode(gapPhasesBase64[p], Base64.DEFAULT)
      require(raw.size == gapWordCount * 2) { "Malformed gap veto words." }
      unpackWords(raw, gapWordCount)
    }
    val gapQuiet = Array(phaseCount) { p ->
      val raw = Base64.decode(gapQuietBase64[p], Base64.DEFAULT)
      require(raw.size == maskBytes) { "Malformed gap veto quiet mask." }
      unpackMask(raw, gapWordCount)
    }

    val refWords = ref.words
    val refQuiet = ref.quiet
    val refActive = ref.active
    val refEligible = ref.eligible
    val subElig = ref.subEligible
    val maxRefSub = refWords.size - VETO_SUB_WORDS
    val maxAnchorR = refWords.size - ANCHOR_WORDS
    if (maxRefSub < 0 || maxAnchorR < 0) return false
    val lastK = gapWordCount - ANCHOR_WORDS
    val maxShift = ANCHOR_WORDS - VETO_SUB_WORDS // 93

    val gapQuietAnchors = ByteArray(lastK + 1)
    val q0 = gapQuiet[0]
    val q1 = gapQuiet[1]
    var quietCount = 0
    for (i in 0 until gapWordCount) {
      if (q0[i].toInt() != 0 && q1[i].toInt() != 0) quietCount += 1
      val k0 = i - ANCHOR_WORDS + 1
      if (k0 >= 0) {
        if (quietCount > QUIET_PROBE_LIMIT) gapQuietAnchors[k0] = 1
        if (q0[k0].toInt() != 0 && q1[k0].toInt() != 0) quietCount -= 1
      }
    }

    fun scoreSubAt(probe: IntArray, kb: Int, rb: Int): Int {
      var errors = 0
      for (j in 0 until VETO_SUB_WORDS) {
        errors += Integer.bitCount(probe[kb + j] xor refWords[rb + j])
        if (errors > VETO_SUB_MAX_BITS) return errors
      }
      return errors
    }

    fun scoreFullAt(probe: IntArray, k0: Int, r0: Int): Int {
      var errors = 0
      for (j in 0 until ANCHOR_WORDS) {
        errors += Integer.bitCount(probe[k0 + j] xor refWords[r0 + j])
        if (errors > MAX_BEST_BITS) return errors
      }
      return errors
    }

    fun isGapEligible(p: Int, k0: Int, r0: Int): Boolean {
      if (refEligible[r0].toInt() == 0) return false
      var activeCount = 0
      var seenCount = 0
      val seen = IntArray(MIN_DISTINCT)
      val lq = gapQuiet[p]
      for (i in 0 until ANCHOR_WORDS) {
        if (refActive[r0 + i].toInt() != 1 || refQuiet[r0 + i].toInt() != 0 || lq[k0 + i].toInt() != 0) continue
        activeCount += 1
        if (seenCount < MIN_DISTINCT) {
          val w = refWords[r0 + i]
          var found = false
          for (s in 0 until seenCount) {
            if (seen[s] == w) {
              found = true
              break
            }
          }
          if (!found) {
            seen[seenCount] = w
            seenCount += 1
          }
        }
      }
      return activeCount >= MIN_ACTIVE_WORDS && seenCount >= MIN_DISTINCT
    }

    var verifs = 0
    var kb = 0
    while (kb + VETO_SUB_WORDS <= gapWordCount) {
      var chunkStart = 0
      while (chunkStart <= maxRefSub) {
        checkStop()
        val chunkEnd = min(maxRefSub, chunkStart + CHUNK_SIZE - 1)
        for (p in 0 until phaseCount) {
          val probe = gapWords[p]
          for (rb in chunkStart..chunkEnd) {
            if (subElig[rb].toInt() == 0) continue
            if (scoreSubAt(probe, kb, rb) > VETO_SUB_MAX_BITS) continue
            val minOff = max(-maxShift, max(-kb, -rb))
            val maxOff = min(0, min(lastK - kb, maxAnchorR - rb))
            if (minOff <= maxOff) {
              for (off in minOff..maxOff) {
                verifs += 1
                if ((verifs and 63) == 0) checkStop()
                val k0 = kb + off
                val r0 = rb + off
                if (refEligible[r0].toInt() == 0 || gapQuietAnchors[k0].toInt() != 0) continue
                val errors = scoreFullAt(probe, k0, r0)
                if (errors <= MAX_BEST_BITS && isGapEligible(p, k0, r0)) return true
              }
            }
          }
        }
        chunkStart += CHUNK_SIZE
      }
      kb += VETO_SUB_WORDS
    }
    return false
  }

  private fun buildSubEligible(eligible: ByteArray, wordCount: Int): ByteArray {
    val maxRefSub = wordCount - VETO_SUB_WORDS
    if (maxRefSub < 0) return ByteArray(0)
    val maxAnchorR = wordCount - ANCHOR_WORDS
    val maxShift = ANCHOR_WORDS - VETO_SUB_WORDS
    val subElig = ByteArray(maxRefSub + 1)
    var activeWindow = 0
    for (r in 0..maxRefSub) {
      if (r <= maxAnchorR && eligible[r].toInt() != 0) activeWindow += 1
      val leaving = r - maxShift - 1
      if (leaving >= 0 && leaving <= maxAnchorR && eligible[leaving].toInt() != 0) activeWindow -= 1
      if (activeWindow > 0) subElig[r] = 1
    }
    return subElig
  }

  private fun unpackWords(raw: ByteArray, count: Int): IntArray {
    val out = IntArray(count)
    for (i in 0 until count) {
      val lo = raw[i * 2].toInt() and 0xff
      val hi = raw[i * 2 + 1].toInt() and 0xff
      out[i] = lo or (hi shl 8)
    }
    return out
  }

  private fun unpackMask(raw: ByteArray, count: Int): ByteArray {
    val out = ByteArray(count)
    for (i in 0 until count) {
      out[i] = (((raw[i shr 3].toInt() and 0xff) ushr (i and 7)) and 1).toByte()
    }
    return out
  }
}

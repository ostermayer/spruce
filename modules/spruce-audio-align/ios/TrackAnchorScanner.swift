import Foundation

/// Native Hamming-distance anchor scanner for full-track DAI alignment (Revision 2 / ADR-051, A2).
///
/// Exact bit-for-bit match to the TypeScript reference in `src/engine/playback/daiTrackProbes.ts`:
/// same constants, chunk order, dynamic rival cap, strict-`<` tie-breaking, exact integer
/// same-offset collapse (`abs((best.p - c.p) - 2 * (best.r - c.r)) <= 3`), quiet masks, and
/// `refEligible` / `active >= 75` / `distinct >= 32` eligibility checks.
///
/// Holds at most one active reference handle in memory (capped at `maxTrackBytes = 700,000`),
/// freed on job end (`releaseReference`), job cancel (`releaseForJob`), or suspend (`releaseAll`).
final class TrackAnchorScanner: @unchecked Sendable {
  static let shared = TrackAnchorScanner()

  struct ScanHit {
    let p: Int
    let r: Int
    let errors: Int
  }

  private struct Reference {
    let handleId: String
    let jobId: String
    let words: [UInt16]
    let quiet: [UInt8]
    let active: [UInt8]
    let eligible: [UInt8]
    let subEligible: [UInt8]
  }

  static let anchorWords = 124
  static let vetoSubWords = 31
  static let maxTrackWords = 281_250
  static let maxTrackBytes = 700_000
  static let maxVetoGapWords = 16_000
  private static let headerBytes = 80
  private static let maxBestBits = 476       // floor(0.24 * 124 * 16)
  private static let vetoSubMaxBits = 158    // floor(476 / 3)
  private static let marginBits = 159        // ceil(0.08 * 124 * 16)
  private static let maxRivalCap = 635       // 476 + 159
  private static let maxTop = 16
  private static let chunkSize = 2048
  private static let minActiveWords = 75     // ceil(0.6 * 124)
  private static let minDistinct = 32
  private static let quietProbeLimit = 49    // floor(0.4 * 124)

  private let lock = NSLock()
  private var activeRef: Reference?
  private var nextHandleSeq = 0

  /// Loads one full-track reference into memory, replacing any previous handle (strictly 1 handle).
  func loadReference(
    jobId: String,
    wordsBase64: String,
    quietBase64: String,
    activeBase64: String,
    eligibleBase64: String,
    wordCount: Int
  ) throws -> String {
    guard wordCount >= Self.anchorWords && wordCount <= Self.maxTrackWords else {
      throw AudioWindowError.unreadable("track word count out of range")
    }
    let maskBytes = (wordCount + 7) / 8
    guard Self.headerBytes + wordCount * 2 + maskBytes * 2 <= Self.maxTrackBytes else {
      throw AudioWindowError.unreadable("track exceeds byte cap")
    }
    guard
      let wordsData = Data(base64Encoded: wordsBase64), wordsData.count == wordCount * 2,
      let quietData = Data(base64Encoded: quietBase64), quietData.count == maskBytes,
      let activeData = Data(base64Encoded: activeBase64), activeData.count == maskBytes,
      let eligibleData = Data(base64Encoded: eligibleBase64), eligibleData.count == maskBytes
    else {
      throw AudioWindowError.unreadable("malformed track reference payload")
    }

    let words = Self.unpackWords(wordsData, count: wordCount)
    let quiet = Self.unpackMask(quietData, count: wordCount)
    let active = Self.unpackMask(activeData, count: wordCount)
    let eligible = Self.unpackMask(eligibleData, count: wordCount)
    let subEligible = Self.buildSubEligible(eligible, wordCount: wordCount)

    lock.lock()
    nextHandleSeq += 1
    let handleId = "ref-\(nextHandleSeq)"
    activeRef = Reference(
      handleId: handleId,
      jobId: jobId,
      words: words,
      quiet: quiet,
      active: active,
      eligible: eligible,
      subEligible: subEligible
    )
    lock.unlock()
    return handleId
  }

  func releaseReference(_ handleId: String) {
    lock.lock()
    if activeRef?.handleId == handleId { activeRef = nil }
    lock.unlock()
  }

  func releaseForJob(_ jobId: String) {
    lock.lock()
    if activeRef?.jobId == jobId { activeRef = nil }
    lock.unlock()
  }

  func releaseAll() {
    lock.lock()
    activeRef = nil
    lock.unlock()
  }

  func scan(
    handleId: String,
    probePhasesBase64: [String],
    probeQuietBase64: [String],
    firstR: Int,
    lastR: Int,
    veto: Bool,
    hintR: Int,
    stop: () -> AudioWindowError?
  ) throws -> ScanHit? {
    if let reason = stop() { throw reason }
    lock.lock()
    let ref = activeRef
    lock.unlock()
    guard let ref, ref.handleId == handleId else {
      throw AudioWindowError.cancelled
    }

    let phaseCount = probePhasesBase64.count
    guard phaseCount == 2 && probeQuietBase64.count == phaseCount else {
      throw AudioWindowError.unreadable("expected 2 probe phases")
    }
    let n = Self.anchorWords
    let maskBytes = (n + 7) / 8
    var probes = [[UInt16]]()
    var probeQuiet = [[UInt8]]()
    probes.reserveCapacity(phaseCount)
    probeQuiet.reserveCapacity(phaseCount)
    for p in 0..<phaseCount {
      guard
        let wData = Data(base64Encoded: probePhasesBase64[p]), wData.count == n * 2,
        let qData = Data(base64Encoded: probeQuietBase64[p]), qData.count == maskBytes
      else {
        throw AudioWindowError.unreadable("malformed probe payload")
      }
      probes.append(Self.unpackWords(wData, count: n))
      probeQuiet.append(Self.unpackMask(qData, count: n))
    }

    // Quiet probe check: reject when both phases are quiet on > 49 of 124 words.
    var bothQuiet = 0
    for i in 0..<n {
      if probeQuiet[0][i] != 0 && probeQuiet[1][i] != 0 {
        bothQuiet += 1
        if bothQuiet > Self.quietProbeLimit { return nil }
      }
    }

    let first = max(0, firstR)
    let last = min(ref.words.count - n, lastR)
    if first > last { return nil }

    return try ref.words.withUnsafeBufferPointer { refBuf in
      let refPtr = refBuf.baseAddress!

      @inline(__always)
      func scoreAt(_ probePtr: UnsafePointer<UInt16>, _ r: Int, _ cap: Int) -> Int {
        var errors = 0
        let rPtr = refPtr + r
        for j in 0..<n {
          errors += (probePtr[j] ^ rPtr[j]).nonzeroBitCount
          if errors > cap { return errors }
        }
        return errors
      }

      func isEligible(_ p: Int, _ r: Int) -> Bool {
        if ref.eligible[r] == 0 { return false }
        var activeCount = 0
        var seenCount = 0
        var seen = [UInt16](repeating: 0, count: Self.minDistinct)
        let q = probeQuiet[p]
        for i in 0..<n {
          if ref.active[r + i] != 1 || ref.quiet[r + i] != 0 || q[i] != 0 { continue }
          activeCount += 1
          if seenCount < Self.minDistinct {
            let w = refPtr[r + i]
            var found = false
            for s in 0..<seenCount where seen[s] == w {
              found = true
              break
            }
            if !found {
              seen[seenCount] = w
              seenCount += 1
            }
          }
        }
        return activeCount >= Self.minActiveWords && seenCount >= Self.minDistinct
      }

      if veto {
        var chunkStart = first
        while chunkStart <= last {
          if let reason = stop() { throw reason }
          let chunkEnd = min(last, chunkStart + Self.chunkSize - 1)
          for p in 0..<phaseCount {
            if let hit = probes[p].withUnsafeBufferPointer({ pBuf -> ScanHit? in
              let pPtr = pBuf.baseAddress!
              for r in chunkStart...chunkEnd {
                if ref.eligible[r] == 0 { continue }
                let errors = scoreAt(pPtr, r, Self.maxBestBits)
                if errors <= Self.maxBestBits && isEligible(p, r) {
                  return ScanHit(p: p, r: r, errors: errors)
                }
              }
              return nil
            }) {
              return hit
            }
          }
          chunkStart += Self.chunkSize
        }
        return nil
      }

      var top = [ScanHit]()
      top.reserveCapacity(Self.maxTop + 1)

      @inline(__always)
      func currentCap() -> Int {
        guard let firstHit = top.first, firstHit.errors <= Self.maxBestBits else {
          return Self.maxRivalCap
        }
        return min(Self.maxRivalCap, firstHit.errors + Self.marginBits - 1)
      }

      func addHit(_ h: ScanHit) {
        for i in 0..<top.count {
          if top[i].r == h.r && top[i].p == h.p {
            if h.errors < top[i].errors {
              top[i] = h
              top.sort { $0.errors < $1.errors }
            }
            return
          }
        }
        if top.count == Self.maxTop && h.errors >= top[Self.maxTop - 1].errors { return }
        var idx = top.count
        while idx > 0 && h.errors < top[idx - 1].errors { idx -= 1 }
        top.insert(h, at: idx)
        if top.count > Self.maxTop { top.removeLast() }
      }

      // Seed dynamic rival cap from provisional offset before full-reference scan.
      if hintR >= first && hintR <= last {
        for p in 0..<phaseCount {
          let cap = currentCap()
          let errors = probes[p].withUnsafeBufferPointer { scoreAt($0.baseAddress!, hintR, cap) }
          if errors <= cap { addHit(ScanHit(p: p, r: hintR, errors: errors)) }
        }
      }

      var chunkStart = first
      while chunkStart <= last {
        if let reason = stop() { throw reason }
        let chunkEnd = min(last, chunkStart + Self.chunkSize - 1)
        for p in 0..<phaseCount {
          var cap = currentCap()
          probes[p].withUnsafeBufferPointer { pBuf in
            let pPtr = pBuf.baseAddress!
            for r in chunkStart...chunkEnd {
              let errors = scoreAt(pPtr, r, cap)
              if errors <= cap {
                addHit(ScanHit(p: p, r: r, errors: errors))
                cap = currentCap()
              }
            }
          }
        }
        chunkStart += Self.chunkSize
      }

      guard let best = top.first, best.errors <= Self.maxBestBits else { return nil }
      for i in 1..<top.count {
        let c = top[i]
        let same = abs((best.p - c.p) - 2 * (best.r - c.r)) <= 3
        if !same && c.errors - best.errors < Self.marginBits { return nil }
      }
      return isEligible(best.p, best.r) ? best : nil
    }
  }

  /// Exact 31-word pigeonhole screen + 124-word verification over a candidate gap against the full
  /// loaded reference track. Bit-for-bit match to `vetoTrackGapReference` in `daiTrackProbes.ts`.
  func vetoGap(
    handleId: String,
    gapPhasesBase64: [String],
    gapQuietBase64: [String],
    gapWordCount: Int,
    stop: () -> AudioWindowError?
  ) throws -> Bool {
    if let reason = stop() { throw reason }
    lock.lock()
    let ref = activeRef
    lock.unlock()
    guard let ref, ref.handleId == handleId else {
      throw AudioWindowError.cancelled
    }

    let n = Self.anchorWords
    let subW = Self.vetoSubWords
    guard gapWordCount >= n && gapWordCount <= Self.maxVetoGapWords else {
      throw AudioWindowError.unreadable("veto gap word count out of range")
    }
    let phaseCount = gapPhasesBase64.count
    guard phaseCount == 2 && gapQuietBase64.count == phaseCount else {
      throw AudioWindowError.unreadable("expected 2 gap phases")
    }
    let maskBytes = (gapWordCount + 7) / 8
    var gapWords = [[UInt16]]()
    var gapQuiet = [[UInt8]]()
    gapWords.reserveCapacity(phaseCount)
    gapQuiet.reserveCapacity(phaseCount)
    for p in 0..<phaseCount {
      guard
        let wData = Data(base64Encoded: gapPhasesBase64[p]), wData.count == gapWordCount * 2,
        let qData = Data(base64Encoded: gapQuietBase64[p]), qData.count == maskBytes
      else {
        throw AudioWindowError.unreadable("malformed gap veto payload")
      }
      gapWords.append(Self.unpackWords(wData, count: gapWordCount))
      gapQuiet.append(Self.unpackMask(qData, count: gapWordCount))
    }

    let refCount = ref.words.count
    let maxRefSub = refCount - subW
    let maxAnchorR = refCount - n
    if maxRefSub < 0 || maxAnchorR < 0 { return false }
    let lastK = gapWordCount - n
    let maxShift = n - subW // 93

    // Sliding window marking gap anchor starts where both phases are quiet on > 49 of 124 words.
    var gapQuietAnchors = [UInt8](repeating: 0, count: lastK + 1)
    let q0 = gapQuiet[0]
    let q1 = gapQuiet[1]
    var quietCount = 0
    for i in 0..<gapWordCount {
      if q0[i] != 0 && q1[i] != 0 { quietCount += 1 }
      let k0 = i - n + 1
      if k0 >= 0 {
        if quietCount > Self.quietProbeLimit { gapQuietAnchors[k0] = 1 }
        if q0[k0] != 0 && q1[k0] != 0 { quietCount -= 1 }
      }
    }

    return try ref.words.withUnsafeBufferPointer { refBuf in
      let refPtr = refBuf.baseAddress!
      return try ref.subEligible.withUnsafeBufferPointer { subEligBuf in
        let subEligPtr = subEligBuf.baseAddress!

        @inline(__always)
        func scoreSubAt(_ pPtr: UnsafePointer<UInt16>, _ kb: Int, _ rb: Int) -> Int {
          var errors = 0
          let gPtr = pPtr + kb
          let rPtr = refPtr + rb
          for j in 0..<subW {
            errors += (gPtr[j] ^ rPtr[j]).nonzeroBitCount
            if errors > Self.vetoSubMaxBits { return errors }
          }
          return errors
        }

        @inline(__always)
        func scoreFullAt(_ pPtr: UnsafePointer<UInt16>, _ k0: Int, _ r0: Int) -> Int {
          var errors = 0
          let gPtr = pPtr + k0
          let rPtr = refPtr + r0
          for j in 0..<n {
            errors += (gPtr[j] ^ rPtr[j]).nonzeroBitCount
            if errors > Self.maxBestBits { return errors }
          }
          return errors
        }

        func isGapEligible(_ p: Int, _ k0: Int, _ r0: Int) -> Bool {
          if ref.eligible[r0] == 0 { return false }
          var activeCount = 0
          var seenCount = 0
          var seen = [UInt16](repeating: 0, count: Self.minDistinct)
          let lq = gapQuiet[p]
          for i in 0..<n {
            if ref.active[r0 + i] != 1 || ref.quiet[r0 + i] != 0 || lq[k0 + i] != 0 { continue }
            activeCount += 1
            if seenCount < Self.minDistinct {
              let w = refPtr[r0 + i]
              var found = false
              for s in 0..<seenCount where seen[s] == w {
                found = true
                break
              }
              if !found {
                seen[seenCount] = w
                seenCount += 1
              }
            }
          }
          return activeCount >= Self.minActiveWords && seenCount >= Self.minDistinct
        }

        var verifs = 0
        var kb = 0
        while kb + subW <= gapWordCount {
          var chunkStart = 0
          while chunkStart <= maxRefSub {
            if let reason = stop() { throw reason }
            let chunkEnd = min(maxRefSub, chunkStart + Self.chunkSize - 1)
            for p in 0..<phaseCount {
              let matched = try gapWords[p].withUnsafeBufferPointer { gBuf -> Bool in
                let pPtr = gBuf.baseAddress!
                for rb in chunkStart...chunkEnd {
                  if subEligPtr[rb] == 0 { continue }
                  if scoreSubAt(pPtr, kb, rb) > Self.vetoSubMaxBits { continue }
                  let minOff = max(-maxShift, max(-kb, -rb))
                  let maxOff = min(0, min(lastK - kb, maxAnchorR - rb))
                  if minOff <= maxOff {
                    for off in minOff...maxOff {
                      verifs += 1
                      if (verifs & 63) == 0, let reason = stop() { throw reason }
                      let k0 = kb + off
                      let r0 = rb + off
                      if ref.eligible[r0] == 0 || gapQuietAnchors[k0] != 0 { continue }
                      let errors = scoreFullAt(pPtr, k0, r0)
                      if errors <= Self.maxBestBits && isGapEligible(p, k0, r0) {
                        return true
                      }
                    }
                  }
                }
                return false
              }
              if matched { return true }
            }
            chunkStart += Self.chunkSize
          }
          kb += subW
        }
        return false
      }
    }
  }

  private static func buildSubEligible(_ eligible: [UInt8], wordCount: Int) -> [UInt8] {
    let maxRefSub = wordCount - Self.vetoSubWords
    if maxRefSub < 0 { return [] }
    let maxAnchorR = wordCount - Self.anchorWords
    let maxShift = Self.anchorWords - Self.vetoSubWords
    var subElig = [UInt8](repeating: 0, count: maxRefSub + 1)
    var activeWindow = 0
    for r in 0...maxRefSub {
      if r <= maxAnchorR && eligible[r] != 0 { activeWindow += 1 }
      let leaving = r - maxShift - 1
      if leaving >= 0 && leaving <= maxAnchorR && eligible[leaving] != 0 { activeWindow -= 1 }
      if activeWindow > 0 { subElig[r] = 1 }
    }
    return subElig
  }

  private static func unpackWords(_ data: Data, count: Int) -> [UInt16] {
    var out = [UInt16](repeating: 0, count: count)
    data.withUnsafeBytes { raw in
      let bytes = raw.bindMemory(to: UInt8.self)
      for i in 0..<count {
        out[i] = UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8)
      }
    }
    return out
  }

  private static func unpackMask(_ data: Data, count: Int) -> [UInt8] {
    var out = [UInt8](repeating: 0, count: count)
    data.withUnsafeBytes { raw in
      let bytes = raw.bindMemory(to: UInt8.self)
      for i in 0..<count {
        out[i] = (bytes[i >> 3] >> (i & 7)) & 1
      }
    }
    return out
  }
}

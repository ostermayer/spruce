import ExpoModulesCore

internal struct LoadTrackReferenceOptions: Record {
  @Field var jobId: String = ""
  @Field var wordsBase64: String = ""
  @Field var quietBase64: String = ""
  @Field var activeBase64: String = ""
  @Field var eligibleBase64: String = ""
  @Field var wordCount: Int = 0
}

internal struct ScanTrackAnchorOptions: Record {
  @Field var handleId: String = ""
  @Field var jobId: String = ""
  @Field var probePhasesBase64: [String] = []
  @Field var probeQuietBase64: [String] = []
  @Field var firstR: Int = 0
  @Field var lastR: Int = 0
  @Field var veto: Bool = false
  @Field var hintR: Int = -1
  @Field var deadlineMs: Double = 0
}

internal struct VetoTrackGapOptions: Record {
  @Field var handleId: String = ""
  @Field var jobId: String = ""
  @Field var gapPhasesBase64: [String] = []
  @Field var gapQuietBase64: [String] = []
  @Field var gapWordCount: Int = 0
  @Field var deadlineMs: Double = 0
}

/// DAI alignment's decoder (ADR-049): the `dai-fp-v1` descriptors of one window of a downloaded
/// file, and the file's content hash. Decoding and hashing run off the JS and main threads at
/// utility priority; JS runs one job at a time and can stop them (`cancelAll`).
public final class SpruceAudioAlignModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SpruceAudioAlign")

    AsyncFunction("fingerprintWindow") { (fileUri: String, startSec: Double, durationSec: Double, phases: Int, deadlineMs: Double, jobId: String?) async throws -> [String: Any] in
      let window: FingerprintWindow
      do {
        let url = try AudioWindowReader.localFileURL(fileUri)
        window = try await Task.detached(priority: .utility) {
          try await AudioWindowReader.shared.read(url: url, startSec: startSec, durationSec: durationSec, phases: phases, deadlineMs: deadlineMs, jobId: jobId)
        }.value
      } catch {
        throw audioWindowException(error)
      }
      return [
        "startSec": window.startSec,
        "phases": window.phasesBase64,
        "quiet": window.quietBase64,
        "fileDurationSec": window.fileDurationSec,
      ]
    }

    AsyncFunction("loadTrackReference") { (options: LoadTrackReferenceOptions) async throws -> String in
      let jobId = options.jobId
      let wordsBase64 = options.wordsBase64
      let quietBase64 = options.quietBase64
      let activeBase64 = options.activeBase64
      let eligibleBase64 = options.eligibleBase64
      let wordCount = options.wordCount
      do {
        return try await Task.detached(priority: .utility) {
          try TrackAnchorScanner.shared.loadReference(
            jobId: jobId,
            wordsBase64: wordsBase64,
            quietBase64: quietBase64,
            activeBase64: activeBase64,
            eligibleBase64: eligibleBase64,
            wordCount: wordCount
          )
        }.value
      } catch {
        throw audioWindowException(error)
      }
    }

    Function("releaseTrackReference") { (handleId: String) in
      TrackAnchorScanner.shared.releaseReference(handleId)
    }

    AsyncFunction("scanTrackAnchor") { (options: ScanTrackAnchorOptions) async throws -> [String: Int]? in
      let handleId = options.handleId
      let jobId = options.jobId
      let probePhasesBase64 = options.probePhasesBase64
      let probeQuietBase64 = options.probeQuietBase64
      let firstR = options.firstR
      let lastR = options.lastR
      let veto = options.veto
      let hintR = options.hintR
      let deadlineMs = options.deadlineMs
      let started = AudioWindowReader.shared.currentGeneration()
      let stop = AudioWindowReader.shared.makeStop(started: started, jobId: jobId, deadlineMs: deadlineMs)
      do {
        let hit = try await Task.detached(priority: .utility) {
          try TrackAnchorScanner.shared.scan(
            handleId: handleId,
            probePhasesBase64: probePhasesBase64,
            probeQuietBase64: probeQuietBase64,
            firstR: firstR,
            lastR: lastR,
            veto: veto,
            hintR: hintR,
            stop: stop
          )
        }.value
        guard let hit else { return nil }
        return ["p": hit.p, "r": hit.r, "errors": hit.errors]
      } catch {
        throw audioWindowException(error)
      }
    }

    AsyncFunction("vetoTrackGap") { (options: VetoTrackGapOptions) async throws -> Bool in
      let handleId = options.handleId
      let jobId = options.jobId
      let gapPhasesBase64 = options.gapPhasesBase64
      let gapQuietBase64 = options.gapQuietBase64
      let gapWordCount = options.gapWordCount
      let deadlineMs = options.deadlineMs
      let started = AudioWindowReader.shared.currentGeneration()
      let stop = AudioWindowReader.shared.makeStop(started: started, jobId: jobId, deadlineMs: deadlineMs)
      do {
        return try await Task.detached(priority: .utility) {
          try TrackAnchorScanner.shared.vetoGap(
            handleId: handleId,
            gapPhasesBase64: gapPhasesBase64,
            gapQuietBase64: gapQuietBase64,
            gapWordCount: gapWordCount,
            stop: stop
          )
        }.value
      } catch {
        throw audioWindowException(error)
      }
    }

    AsyncFunction("fileContentHash") { (fileUri: String) async throws -> String in
      do {
        let url = try AudioWindowReader.localFileURL(fileUri)
        return try await Task.detached(priority: .utility) {
          try AudioWindowReader.shared.contentHash(url: url)
        }.value
      } catch {
        throw audioWindowException(error)
      }
    }

    Function("cancelJob") { (jobId: String) in
      AudioWindowReader.shared.cancelJob(jobId)
    }

    Function("cancelAll") {
      AudioWindowReader.shared.cancelAll()
    }

    Function("releaseCaches") {
      AudioWindowReader.shared.releaseCaches()
    }
  }
}

/**
 * A window's failure for JS, with a code the search reads: a deadline or a cancel stays one
 * (`ERR_AUDIO_WINDOW_TIMEOUT`, `ERR_AUDIO_WINDOW_CANCELLED`), never a decode error that would be
 * kept as the file's result (review round 2, Astra F10).
 */
private func audioWindowException(_ error: Error) -> Exception {
  let code: String
  switch error as? AudioWindowError {
  case .timeout: code = "ERR_AUDIO_WINDOW_TIMEOUT"
  case .cancelled: code = "ERR_AUDIO_WINDOW_CANCELLED"
  default: code = "ERR_AUDIO_WINDOW"
  }
  return Exception(name: "AudioWindowException", description: String(describing: error), code: code)
}

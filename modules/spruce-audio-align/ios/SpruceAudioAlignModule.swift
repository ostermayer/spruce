import ExpoModulesCore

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

    AsyncFunction("loadTrackReference") { (jobId: String, wordsBase64: String, quietBase64: String, activeBase64: String, eligibleBase64: String, wordCount: Int) async throws -> String in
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

    AsyncFunction("scanTrackAnchor") { (handleId: String, jobId: String, probePhasesBase64: [String], probeQuietBase64: [String], firstR: Int, lastR: Int, veto: Bool, hintR: Int, deadlineMs: Double) async throws -> [String: Int]? in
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

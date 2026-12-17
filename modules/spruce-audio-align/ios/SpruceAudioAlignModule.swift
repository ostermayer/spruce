import ExpoModulesCore

/// DAI alignment's decoder (ADR-049): the `dai-fp-v1` descriptors of one window of a downloaded
/// file, and the file's content hash. Decoding and hashing run off the JS and main threads at
/// utility priority; JS runs one job at a time and can stop them (`cancelAll`).
public final class SpruceAudioAlignModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SpruceAudioAlign")

    AsyncFunction("fingerprintWindow") { (fileUri: String, startSec: Double, durationSec: Double, phases: Int, deadlineMs: Double) async throws -> [String: Any] in
      let window: FingerprintWindow
      do {
        let url = try AudioWindowReader.localFileURL(fileUri)
        window = try await Task.detached(priority: .utility) {
          try await AudioWindowReader.shared.read(url: url, startSec: startSec, durationSec: durationSec, phases: phases, deadlineMs: deadlineMs)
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

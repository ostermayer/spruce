import ExpoModulesCore

/// DAI alignment's decoder (ADR-047): the `dai-fp-v1` descriptors of one window of a downloaded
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
        throw AudioWindowException(String(describing: error))
      }
      return [
        "startSec": window.startSec,
        "phases": window.phasesBase64,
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
        throw AudioWindowException(String(describing: error))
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

internal final class AudioWindowException: GenericException<String>, @unchecked Sendable {
  override var reason: String {
    param
  }
}

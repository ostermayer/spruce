import ExpoModulesCore
import Foundation

private let CARPLAY_CONNECTION_EVENT = "onCarPlayConnectionChange"
private let CARPLAY_COMMAND_EVENT = "onCarPlayCommand"

public final class SpruceCarPlayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SpruceCarPlay")

    Events(
      CARPLAY_CONNECTION_EVENT,
      CARPLAY_COMMAND_EVENT
    )

    Function("isCarPlaySupported") { () -> Bool in
      return true
    }

    Function("isCarPlayConnected") { () -> Bool in
      return SpruceCarPlayManager.shared.isConnected
    }

    Function("hasEverConnectedCarPlay") { () -> Bool in
      return SpruceCarPlayManager.shared.hasEverConnected
    }

    Function("updateLibrarySnapshot") { (json: String) -> Bool in
      return SpruceCarPlayManager.shared.updateLibrarySnapshot(json: json)
    }

    Function("updateNowPlayingState") { (json: String) -> Bool in
      return SpruceCarPlayManager.shared.updateNowPlayingState(json: json)
    }

    Function("showNowPlaying") { () -> Bool in
      return SpruceCarPlayManager.shared.showNowPlaying()
    }

    // Expo runs these hooks off the main thread; the manager reads its handlers on main only.
    OnStartObserving {
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        let manager = SpruceCarPlayManager.shared
        manager.onConnectionChange = { [weak self] connected in
          self?.sendEvent(CARPLAY_CONNECTION_EVENT, [
            "connected": connected,
          ])
        }
        manager.onCommand = { [weak self] payload in
          self?.sendEvent(CARPLAY_COMMAND_EVENT, payload)
        }
        // Emit current connection state & flush any commands queued during cold launch
        if manager.isConnected {
          self.sendEvent(CARPLAY_CONNECTION_EVENT, ["connected": true])
        }
        manager.flushPendingCommandsIfReady()
      }
    }

    OnStopObserving {
      DispatchQueue.main.async {
        SpruceCarPlayManager.shared.onConnectionChange = nil
        SpruceCarPlayManager.shared.onCommand = nil
      }
    }
  }
}

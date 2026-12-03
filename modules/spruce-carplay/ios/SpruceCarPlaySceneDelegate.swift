import CarPlay
import UIKit

@objc(SpruceCarPlaySceneDelegate)
public final class SpruceCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didConnect interfaceController: CPInterfaceController
  ) {
    SpruceCarPlayManager.shared.connect(interfaceController: interfaceController)
  }

  public func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didDisconnectInterfaceController interfaceController: CPInterfaceController
  ) {
    SpruceCarPlayManager.shared.disconnect()
  }
}

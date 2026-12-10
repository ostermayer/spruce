import ExpoModulesCore
import StoreKit
import UIKit

private let TRANSACTION_UPDATE_EVENT = "onTransactionUpdate"

/// StoreKit 2 consumables for Notes credits. Only verified transactions reach JavaScript.
/// JavaScript finishes a transaction only after the notes server credited it, so a purchase
/// that is paid but not yet credited stays in `StoreKit.Transaction.unfinished` and replays later.
public final class SpruceStoreKitModule: Module {
  // Expo runs the observing hooks off the main thread; the lock guards the listener task.
  private let updatesLock = NSLock()
  private var updatesTask: Task<Void, Never>?

  public func definition() -> ModuleDefinition {
    Name("SpruceStoreKit")

    Events(TRANSACTION_UPDATE_EVENT)

    Function("canMakePayments") { () -> Bool in
      return AppStore.canMakePayments
    }

    AsyncFunction("loadProducts") { (ids: [String]) async throws -> [[String: Any]] in
      let products = try await Product.products(for: ids)
      return products.map(StoreKitPayloads.product)
    }

    AsyncFunction("purchase") { (productId: String) async throws -> [String: Any] in
      guard let product = try await Product.products(for: [productId]).first else {
        throw ProductNotFoundException(productId)
      }
      let result = try await StoreKitPurchaser.purchase(product)
      return StoreKitPayloads.purchaseResult(result)
    }

    AsyncFunction("finishTransaction") { (transactionId: String) async -> Bool in
      return await StoreKitPurchaser.finishUnfinished(transactionId: transactionId)
    }

    AsyncFunction("unfinishedTransactions") { () async -> [[String: Any]] in
      var payloads: [[String: Any]] = []
      for await verification in StoreKit.Transaction.unfinished {
        if let payload = await StoreKitPurchaser.creditable(verification) {
          payloads.append(payload)
        }
      }
      return payloads
    }

    // Purchases made outside `purchase` (Ask to Buy approvals, another device, a retry after
    // the credit call failed) arrive on `StoreKit.Transaction.updates`. One listener while JS listens.
    OnStartObserving(TRANSACTION_UPDATE_EVENT) {
      self.startTransactionUpdates()
    }

    OnStopObserving(TRANSACTION_UPDATE_EVENT) {
      self.stopTransactionUpdates()
    }

    OnDestroy {
      self.stopTransactionUpdates()
    }
  }

  private func startTransactionUpdates() {
    updatesLock.lock()
    defer { updatesLock.unlock() }
    guard updatesTask == nil else { return }
    updatesTask = Task.detached { [weak self] in
      for await verification in StoreKit.Transaction.updates {
        guard let payload = await StoreKitPurchaser.creditable(verification) else { continue }
        self?.sendEvent(TRANSACTION_UPDATE_EVENT, payload)
      }
    }
  }

  private func stopTransactionUpdates() {
    updatesLock.lock()
    defer { updatesLock.unlock() }
    updatesTask?.cancel()
    updatesTask = nil
  }
}

internal final class ProductNotFoundException: GenericException<String>, @unchecked Sendable {
  override var reason: String {
    "The App Store did not return the product `\(param)`"
  }
}

private enum StoreKitPurchaser {
  /// Shows the App Store sheet on the phone's foreground window scene. Spruce also runs a
  /// CarPlay scene, so the scene is named explicitly where the OS allows it (iOS 17+).
  @MainActor
  static func purchase(_ product: Product) async throws -> Product.PurchaseResult {
    if #available(iOS 17.0, *), let scene = foregroundWindowScene() {
      return try await product.purchase(confirmIn: scene)
    }
    return try await product.purchase()
  }

  /// The payload of a transaction to credit, or nil. A refunded transaction (`revocationDate`
  /// set) keeps any credit it already got (refunds are not taken back yet, see the roadmap), so
  /// it is finished here and never sent: the server refuses it, and it would replay forever.
  static func creditable(_ verification: VerificationResult<StoreKit.Transaction>) async -> [String: Any]? {
    guard case .verified(let transaction) = verification else { return nil }
    if transaction.revocationDate != nil {
      await transaction.finish()
      return nil
    }
    return StoreKitPayloads.transaction(verification)
  }

  static func finishUnfinished(transactionId: String) async -> Bool {
    guard let id = UInt64(transactionId) else { return false }
    for await verification in StoreKit.Transaction.unfinished {
      guard case .verified(let transaction) = verification, transaction.id == id else { continue }
      await transaction.finish()
      return true
    }
    return false
  }

  @MainActor
  private static func foregroundWindowScene() -> UIWindowScene? {
    // The phone's own scenes only: never the CarPlay template scene.
    let windowScenes = UIApplication.shared.connectedScenes
      .filter { $0.session.role == .windowApplication }
      .compactMap { $0 as? UIWindowScene }
    return windowScenes.first(where: { $0.activationState == .foregroundActive }) ?? windowScenes.first
  }
}

private enum StoreKitPayloads {
  static func product(_ product: Product) -> [String: Any] {
    return [
      "id": product.id,
      "displayName": product.displayName,
      "description": product.description,
      "displayPrice": product.displayPrice,
      "price": NSDecimalNumber(decimal: product.price).doubleValue,
    ]
  }

  /// Unverified transactions never leave native code: they are not sent to the server.
  static func transaction(_ verification: VerificationResult<StoreKit.Transaction>) -> [String: Any]? {
    guard case .verified(let transaction) = verification else { return nil }
    return [
      "transactionId": String(transaction.id),
      "productId": transaction.productID,
      "jws": verification.jwsRepresentation,
    ]
  }

  static func purchaseResult(_ result: Product.PurchaseResult) -> [String: Any] {
    switch result {
    case .success(let verification):
      guard var payload = transaction(verification) else { return ["status": "unverified"] }
      payload["status"] = "purchased"
      return payload
    case .pending:
      return ["status": "pending"]
    case .userCancelled:
      return ["status": "cancelled"]
    @unknown default:
      return ["status": "cancelled"]
    }
  }
}

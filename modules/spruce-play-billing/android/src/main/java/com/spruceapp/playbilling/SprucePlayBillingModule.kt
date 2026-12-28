package com.spruceapp.playbilling

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.ConsumeParams
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import com.android.billingclient.api.consumePurchase
import com.android.billingclient.api.queryProductDetails
import com.android.billingclient.api.queryPurchasesAsync
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

private const val TAG = "SprucePlayBilling"
private const val PLAY_STORE_PACKAGE = "com.android.vending"
private const val TRANSACTION_UPDATE_EVENT = "onTransactionUpdate"
private const val BILLING_UNAVAILABLE_CODE = "ERR_BILLING_UNAVAILABLE"
private const val CONNECT_TIMEOUT_MS = 15_000L
private const val PURCHASE_CALLBACK_TIMEOUT_MS = 180_000L
private const val FOREGROUND_RECOVERY_GRACE_MS = 2_500L
private val TRANSACTION_ID_PATTERN = Regex("^[\\x21-\\x7e]{1,64}$")

internal class ProductNotFoundException(productId: String) :
  CodedException("Google Play did not return the product `$productId`.")

internal class PurchaseInProgressException :
  CodedException("Another Google Play purchase is already in progress.")

internal class MissingActivityException :
  CodedException("No active Android activity is available for Google Play Billing.")

internal class PlayBillingException(
  code: String,
  message: String,
  cause: Throwable? = null
) : CodedException(code, message, cause)

/**
 * Google Play Billing Library v8 consumable purchases for Spruce Notes credits.
 *
 * JavaScript consumes (`finishTransaction`) a purchase only after the notes server has verified
 * and credited it (or confirmed it was refunded / claimed elsewhere), so a paid purchase whose
 * credit request failed stays unconsumed in Google Play and replays on the next pass or launch.
 */
class SprucePlayBillingModule : Module() {
  private sealed class PurchaseWaitOutcome {
    data class Callback(
      val billingResult: BillingResult,
      val purchases: List<Purchase>
    ) : PurchaseWaitOutcome()

    data class Recovered(
      val result: Map<String, Any>
    ) : PurchaseWaitOutcome()
  }

  private data class InFlightPurchase(
    val productId: String,
    val deferred: CompletableDeferred<PurchaseWaitOutcome>
  )

  private val moduleScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  private val connectionLock = Any()
  private var billingClient: BillingClient? = null
  private var connectDeferred: CompletableDeferred<BillingClient>? = null

  private val purchaseLock = Any()
  private var purchaseCallActive = false
  private var awaitingPurchaseResult: InFlightPurchase? = null
  private var foregroundRecoveryJob: Job? = null

  private val productDetailsCache = ConcurrentHashMap<String, ProductDetails>()
  private val tokenByTxId = ConcurrentHashMap<String, String>()
  private val observerCount = AtomicInteger(0)
  @Volatile private var isDestroyed = false

  private val applicationContext: Context
    get() = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()

  private val purchasesUpdatedListener = PurchasesUpdatedListener { billingResult, purchases ->
    if (isDestroyed) return@PurchasesUpdatedListener

    val purchaseList = purchases.orEmpty()
    if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
      for (purchase in purchaseList) {
        if (purchase.purchaseState == Purchase.PurchaseState.PURCHASED && purchase.purchaseToken.isNotBlank()) {
          recordPurchaseToken(purchase)
        }
      }
    }

    var primaryMatch: Purchase? = null
    var recoveryToCancel: Job? = null
    val pending = synchronized(purchaseLock) {
      val current = awaitingPurchaseResult
      if (current == null) {
        null
      } else if (billingResult.responseCode == BillingClient.BillingResponseCode.OK && purchaseList.isNotEmpty()) {
        val match = findMatchingPurchase(purchaseList, current.productId)
        if (match != null) {
          primaryMatch = match
          awaitingPurchaseResult = null
          recoveryToCancel = foregroundRecoveryJob
          foregroundRecoveryJob = null
          current
        } else {
          // Unrelated out-of-band purchase update while another checkout is still open.
          null
        }
      } else {
        awaitingPurchaseResult = null
        recoveryToCancel = foregroundRecoveryJob
        foregroundRecoveryJob = null
        current
      }
    }
    recoveryToCancel?.cancel()

    if (pending != null) {
      // If Google Play delivered any other already-purchased items alongside the active purchase,
      // forward them out-of-band so delayed approvals are not dropped.
      if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
        for (purchase in purchaseList) {
          if (purchase !== primaryMatch && purchase.purchaseState == Purchase.PurchaseState.PURCHASED) {
            emitPurchaseUpdateIfObserving(purchase)
          }
        }
      }
      pending.deferred.complete(PurchaseWaitOutcome.Callback(billingResult, purchaseList))
      return@PurchasesUpdatedListener
    }

    // Out-of-band purchase update (e.g., delayed PENDING purchase approved later).
    if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
      for (purchase in purchaseList) {
        if (purchase.purchaseState == Purchase.PurchaseState.PURCHASED) {
          emitPurchaseUpdateIfObserving(purchase)
        }
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("SprucePlayBilling")

    Events(TRANSACTION_UPDATE_EVENT)

    Function("isPlayBillingAvailable") {
      isPlayStoreInstalledAndEnabled()
    }

    Function("isInstalledFromGooglePlay") {
      isInstalledFromPlayStore()
    }

    AsyncFunction("loadProducts") Coroutine { ids: List<String> ->
      loadProductsInternal(ids)
    }

    AsyncFunction("purchase") Coroutine { productId: String ->
      purchaseInternal(productId)
    }

    AsyncFunction("finishTransaction") Coroutine { transactionId: String ->
      finishTransactionInternal(transactionId)
    }

    AsyncFunction("unfinishedTransactions") Coroutine { ->
      unfinishedTransactionsInternal()
    }

    OnStartObserving(TRANSACTION_UPDATE_EVENT) {
      observerCount.incrementAndGet()
    }

    OnStopObserving(TRANSACTION_UPDATE_EVENT) {
      observerCount.updateAndGet { current -> (current - 1).coerceAtLeast(0) }
    }

    OnActivityEntersForeground {
      scheduleForegroundPurchaseRecovery()
    }

    OnActivityEntersBackground {
      cancelForegroundPurchaseRecovery()
    }

    OnDestroy {
      teardown()
    }
  }

  private fun isPlayStoreInstalledAndEnabled(): Boolean {
    val ctx = appContext.reactContext ?: return false
    return try {
      val pm = ctx.packageManager
      val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(PLAY_STORE_PACKAGE, PackageManager.PackageInfoFlags.of(0L))
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(PLAY_STORE_PACKAGE, 0)
      }
      pkgInfo.applicationInfo?.enabled == true
    } catch (_: PackageManager.NameNotFoundException) {
      false
    } catch (_: Exception) {
      false
    }
  }

  private fun isInstalledFromPlayStore(): Boolean {
    val ctx = appContext.reactContext ?: return false
    return try {
      val pm = ctx.packageManager
      val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        pm.getInstallSourceInfo(ctx.packageName).installingPackageName
      } else {
        @Suppress("DEPRECATION")
        pm.getInstallerPackageName(ctx.packageName)
      }
      installer == PLAY_STORE_PACKAGE
    } catch (_: Exception) {
      false
    }
  }

  private fun createBillingClient(): BillingClient {
    val pendingPurchasesParams = PendingPurchasesParams.newBuilder()
      .enableOneTimeProducts()
      .build()
    return BillingClient.newBuilder(applicationContext)
      .setListener(purchasesUpdatedListener)
      .enablePendingPurchases(pendingPurchasesParams)
      .enableAutoServiceReconnection()
      .build()
  }

  private data class ConnectAttempt(
    val client: BillingClient,
    val deferred: CompletableDeferred<BillingClient>,
    val shouldStart: Boolean,
    val orphanedClient: BillingClient? = null
  )

  private suspend fun ensureConnected(): BillingClient {
    val attempt = synchronized(connectionLock) {
      if (isDestroyed) {
        throw PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing is no longer active.")
      }
      val existingClient = billingClient
      if (existingClient != null && existingClient.isReady) {
        return existingClient
      }
      val activeConnect = connectDeferred
      if (activeConnect != null && activeConnect.isActive && existingClient != null &&
        existingClient.connectionState != BillingClient.ConnectionState.CLOSED
      ) {
        ConnectAttempt(existingClient, activeConnect, shouldStart = false)
      } else {
        var orphaned: BillingClient? = null
        val client = when {
          existingClient == null ||
            existingClient.connectionState == BillingClient.ConnectionState.CLOSED -> {
            createBillingClient().also { billingClient = it }
          }
          existingClient.connectionState == BillingClient.ConnectionState.CONNECTING -> {
            orphaned = existingClient
            createBillingClient().also { billingClient = it }
          }
          else -> existingClient
        }
        val deferred = CompletableDeferred<BillingClient>()
        connectDeferred = deferred
        ConnectAttempt(client, deferred, shouldStart = true, orphanedClient = orphaned)
      }
    }

    if (attempt.orphanedClient != null) {
      runCatching { attempt.orphanedClient.endConnection() }
    }

    val client = attempt.client
    val deferred = attempt.deferred

    if (attempt.shouldStart) {
      if (isDestroyed) {
        synchronized(connectionLock) {
          if (connectDeferred === deferred) connectDeferred = null
        }
        val err = PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing is no longer active.")
        deferred.completeExceptionally(err)
        throw err
      }
      try {
        client.startConnection(object : BillingClientStateListener {
          override fun onBillingSetupFinished(billingResult: BillingResult) {
            synchronized(connectionLock) {
              if (connectDeferred === deferred) {
                connectDeferred = null
              }
            }
            if (isDestroyed) {
              deferred.completeExceptionally(
                PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing is no longer active.")
              )
              return
            }
            if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
              deferred.complete(client)
            } else {
              deferred.completeExceptionally(
                PlayBillingException(
                  billingErrorCode("ERR_BILLING_CONNECT", billingResult),
                  safeBillingErrorMessage("Unable to connect to Google Play Billing", billingResult)
                )
              )
            }
          }

          override fun onBillingServiceDisconnected() {
            val pending = synchronized(connectionLock) {
              if (connectDeferred === deferred) {
                connectDeferred = null
                deferred
              } else {
                null
              }
            }
            pending?.completeExceptionally(
              PlayBillingException(
                "ERR_BILLING_DISCONNECTED",
                "Google Play Billing service disconnected."
              )
            )
          }
        })
      } catch (t: Throwable) {
        synchronized(connectionLock) {
          if (connectDeferred === deferred) {
            connectDeferred = null
          }
        }
        val err = PlayBillingException(
          "ERR_BILLING_CONNECT",
          "Unable to start Google Play Billing connection.",
          t
        )
        deferred.completeExceptionally(err)
        throw err
      }
    }

    return try {
      withTimeout(CONNECT_TIMEOUT_MS) {
        deferred.await()
      }
    } catch (_: TimeoutCancellationException) {
      var stuckClient: BillingClient? = null
      synchronized(connectionLock) {
        if (connectDeferred === deferred) {
          connectDeferred = null
        }
        if (billingClient === client && !client.isReady) {
          billingClient = null
          stuckClient = client
        }
      }
      runCatching { stuckClient?.endConnection() }
      val err = PlayBillingException("ERR_BILLING_TIMEOUT", "Timed out connecting to Google Play Billing.")
      deferred.completeExceptionally(err)
      throw err
    }
  }

  private fun invalidateClient(deadClient: BillingClient) {
    var pendingConnect: CompletableDeferred<BillingClient>? = null
    synchronized(connectionLock) {
      if (billingClient === deadClient) {
        billingClient = null
        pendingConnect = connectDeferred
        connectDeferred = null
      }
    }
    pendingConnect?.completeExceptionally(
      PlayBillingException("ERR_BILLING_DISCONNECTED", "Google Play Billing service disconnected.")
    )
    try {
      deadClient.endConnection()
    } catch (_: Throwable) {
      // Ignore teardown errors from an already-disconnected client.
    }
  }

  private suspend fun <T> withConnectedClient(
    getBillingResult: (T) -> BillingResult,
    block: suspend (BillingClient) -> T
  ): T {
    val firstClient = ensureConnected()
    val firstResult = block(firstClient)
    if (getBillingResult(firstResult).responseCode != BillingClient.BillingResponseCode.SERVICE_DISCONNECTED) {
      return firstResult
    }
    invalidateClient(firstClient)
    val reconnectedClient = ensureConnected()
    return block(reconnectedClient)
  }

  private suspend fun queryProductDetailsInternal(ids: List<String>): List<ProductDetails> {
    val uniqueIds = ids.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    if (uniqueIds.isEmpty()) return emptyList()

    val products = uniqueIds.map { id ->
      QueryProductDetailsParams.Product.newBuilder()
        .setProductId(id)
        .setProductType(BillingClient.ProductType.INAPP)
        .build()
    }
    val params = QueryProductDetailsParams.newBuilder()
      .setProductList(products)
      .build()

    val result = withConnectedClient(
      getBillingResult = { it.billingResult }
    ) { client ->
      client.queryProductDetails(params)
    }

    if (result.billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
      throw PlayBillingException(
        "ERR_LOAD_PRODUCTS",
        safeBillingErrorMessage("Unable to load Google Play products", result.billingResult)
      )
    }

    val detailsList = result.productDetailsList.orEmpty()
    for (details in detailsList) {
      productDetailsCache[details.productId] = details
    }
    return detailsList
  }

  private fun selectOneTimeOffer(details: ProductDetails): ProductDetails.OneTimePurchaseOfferDetails? {
    return details.oneTimePurchaseOfferDetailsList?.firstOrNull()
      ?: details.oneTimePurchaseOfferDetails
  }

  private suspend fun loadProductsInternal(ids: List<String>): List<Map<String, Any>> {
    val detailsList = queryProductDetailsInternal(ids)
    return detailsList.mapNotNull { details ->
      val offer = selectOneTimeOffer(details) ?: return@mapNotNull null
      mapOf(
        "id" to details.productId,
        "displayName" to details.name.ifBlank { details.title },
        "description" to details.description,
        "displayPrice" to offer.formattedPrice,
        "price" to (offer.priceAmountMicros / 1_000_000.0)
      )
    }
  }

  private suspend fun launchFlowOnMain(
    client: BillingClient,
    flowParams: BillingFlowParams,
    pending: InFlightPurchase
  ): BillingResult {
    return withContext(Dispatchers.Main) {
      val activity = appContext.currentActivity
      if (activity == null || activity.isFinishing || activity.isDestroyed) {
        throw MissingActivityException()
      }
      synchronized(purchaseLock) {
        if (isDestroyed) {
          throw PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing is no longer active.")
        }
        awaitingPurchaseResult = pending
      }
      try {
        val launchResult = client.launchBillingFlow(activity, flowParams)
        if (launchResult.responseCode != BillingClient.BillingResponseCode.OK) {
          synchronized(purchaseLock) {
            if (awaitingPurchaseResult === pending) {
              awaitingPurchaseResult = null
            }
          }
        }
        launchResult
      } catch (t: Throwable) {
        synchronized(purchaseLock) {
          if (awaitingPurchaseResult === pending) {
            awaitingPurchaseResult = null
          }
        }
        throw t
      }
    }
  }

  private suspend fun purchaseInternal(productId: String): Map<String, Any> {
    val trimmedId = productId.trim()
    if (trimmedId.isEmpty()) {
      throw ProductNotFoundException(productId)
    }

    val acquired = synchronized(purchaseLock) {
      if (isDestroyed) {
        throw PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing is no longer active.")
      }
      if (purchaseCallActive) {
        false
      } else {
        purchaseCallActive = true
        true
      }
    }
    if (!acquired) {
      throw PurchaseInProgressException()
    }

    var activePending: InFlightPurchase? = null
    try {
      var client = ensureConnected()
      val productDetails = productDetailsCache[trimmedId]
        ?: queryProductDetailsInternal(listOf(trimmedId)).firstOrNull { it.productId == trimmedId }
        ?: throw ProductNotFoundException(trimmedId)

      if (!client.isReady) {
        client = ensureConnected()
      }

      val selectedOffer = selectOneTimeOffer(productDetails)
      val productDetailsParamsBuilder = BillingFlowParams.ProductDetailsParams.newBuilder()
        .setProductDetails(productDetails)
      val offerToken = selectedOffer?.offerToken
      if (!offerToken.isNullOrBlank()) {
        productDetailsParamsBuilder.setOfferToken(offerToken)
      }
      val productDetailsParams = productDetailsParamsBuilder.build()
      val flowParams = BillingFlowParams.newBuilder()
        .setProductDetailsParamsList(listOf(productDetailsParams))
        .build()

      var pending = InFlightPurchase(trimmedId, CompletableDeferred())
      activePending = pending
      var launchResult = launchFlowOnMain(client, flowParams, pending)

      if (launchResult.responseCode == BillingClient.BillingResponseCode.SERVICE_DISCONNECTED) {
        invalidateClient(client)
        val reconnected = ensureConnected()
        pending = InFlightPurchase(trimmedId, CompletableDeferred())
        activePending = pending
        launchResult = launchFlowOnMain(reconnected, flowParams, pending)
      }

      return when (launchResult.responseCode) {
        BillingClient.BillingResponseCode.OK -> {
          val waitOutcome = try {
            withTimeout(PURCHASE_CALLBACK_TIMEOUT_MS) {
              pending.deferred.await()
            }
          } catch (_: TimeoutCancellationException) {
            var recoveryToCancel: Job? = null
            synchronized(purchaseLock) {
              if (awaitingPurchaseResult === pending) {
                awaitingPurchaseResult = null
                recoveryToCancel = foregroundRecoveryJob
                foregroundRecoveryJob = null
              }
            }
            recoveryToCancel?.cancel()
            return resolveAlreadyOwnedPurchase(trimmedId)
          }
          when (waitOutcome) {
            is PurchaseWaitOutcome.Callback -> handlePurchaseCallback(trimmedId, waitOutcome)
            is PurchaseWaitOutcome.Recovered -> waitOutcome.result
          }
        }
        BillingClient.BillingResponseCode.USER_CANCELED -> {
          mapOf("status" to "cancelled")
        }
        BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> {
          resolveAlreadyOwnedPurchase(trimmedId)
        }
        else -> {
          throw PlayBillingException(
            "ERR_LAUNCH_BILLING_FLOW",
            safeBillingErrorMessage("Unable to launch Google Play Billing", launchResult)
          )
        }
      }
    } finally {
      var recoveryToCancel: Job? = null
      synchronized(purchaseLock) {
        if (activePending != null && awaitingPurchaseResult === activePending) {
          awaitingPurchaseResult = null
        }
        recoveryToCancel = foregroundRecoveryJob
        foregroundRecoveryJob = null
        purchaseCallActive = false
      }
      recoveryToCancel?.cancel()
    }
  }

  private fun scheduleForegroundPurchaseRecovery() {
    val current = synchronized(purchaseLock) {
      if (isDestroyed) null else awaitingPurchaseResult
    } ?: return

    val job = moduleScope.launch {
      delay(FOREGROUND_RECOVERY_GRACE_MS)
      recoverOrphanedPurchase(current)
    }

    var previousJob: Job? = null
    var shouldCancelNew = false
    synchronized(purchaseLock) {
      if (isDestroyed || awaitingPurchaseResult !== current) {
        shouldCancelNew = true
      } else {
        previousJob = foregroundRecoveryJob
        foregroundRecoveryJob = job
      }
    }
    previousJob?.cancel()
    if (shouldCancelNew) {
      job.cancel()
    }
  }

  private fun cancelForegroundPurchaseRecovery() {
    val job = synchronized(purchaseLock) {
      foregroundRecoveryJob.also { foregroundRecoveryJob = null }
    }
    job?.cancel()
  }

  private suspend fun recoverOrphanedPurchase(expected: InFlightPurchase) {
    val stillPending = synchronized(purchaseLock) {
      !isDestroyed && awaitingPurchaseResult === expected
    }
    if (!stillPending) return

    val recovered = resolveOrphanedPurchaseResult(expected.productId)

    val claimed = synchronized(purchaseLock) {
      if (!isDestroyed && awaitingPurchaseResult === expected) {
        awaitingPurchaseResult = null
        foregroundRecoveryJob = null
        true
      } else {
        false
      }
    }
    if (claimed) {
      expected.deferred.complete(PurchaseWaitOutcome.Recovered(recovered))
    }
  }

  private suspend fun resolveOrphanedPurchaseResult(productId: String): Map<String, Any> {
    return try {
      val result = queryInAppPurchases()
      if (result.billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
        return mapOf("status" to "cancelled")
      }
      val purchases = result.purchasesList
      for (purchase in purchases) {
        if (purchase.purchaseState == Purchase.PurchaseState.PURCHASED && purchase.purchaseToken.isNotBlank()) {
          recordPurchaseToken(purchase)
        }
      }
      val match = findMatchingPurchase(purchases, productId)
      when {
        match != null && match.purchaseState == Purchase.PurchaseState.PURCHASED && match.purchaseToken.isNotBlank() -> {
          val txId = recordPurchaseToken(match)
          mapOf(
            "status" to "purchased",
            "transactionId" to txId,
            "productId" to productId,
            "jws" to match.purchaseToken
          )
        }
        match != null && match.purchaseState == Purchase.PurchaseState.PENDING -> {
          mapOf("status" to "pending")
        }
        else -> mapOf("status" to "cancelled")
      }
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      Log.w(TAG, "Failed to recover orphaned Google Play checkout: ${e.javaClass.simpleName}")
      mapOf("status" to "cancelled")
    }
  }

  private suspend fun handlePurchaseCallback(
    productId: String,
    callbackResult: PurchaseWaitOutcome.Callback
  ): Map<String, Any> {
    return when (callbackResult.billingResult.responseCode) {
      BillingClient.BillingResponseCode.OK -> {
        if (callbackResult.purchases.isEmpty()) {
          return mapOf("status" to "cancelled")
        }
        val match = findMatchingPurchase(callbackResult.purchases, productId)
        when {
          match == null -> mapOf("status" to "unverified")
          match.purchaseState == Purchase.PurchaseState.PURCHASED && match.purchaseToken.isNotBlank() -> {
            val txId = recordPurchaseToken(match)
            mapOf(
              "status" to "purchased",
              "transactionId" to txId,
              "productId" to productId,
              "jws" to match.purchaseToken
            )
          }
          match.purchaseState == Purchase.PurchaseState.PENDING -> {
            mapOf("status" to "pending")
          }
          else -> mapOf("status" to "unverified")
        }
      }
      BillingClient.BillingResponseCode.USER_CANCELED -> {
        mapOf("status" to "cancelled")
      }
      BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> {
        resolveAlreadyOwnedPurchase(productId)
      }
      else -> {
        throw PlayBillingException(
          "ERR_PURCHASE_FAILED",
          safeBillingErrorMessage("Google Play purchase failed", callbackResult.billingResult)
        )
      }
    }
  }

  private suspend fun resolveAlreadyOwnedPurchase(productId: String): Map<String, Any> {
    return try {
      val result = queryInAppPurchases()
      if (result.billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
        return mapOf("status" to "unverified")
      }
      val purchases = result.purchasesList
      for (purchase in purchases) {
        if (purchase.purchaseState == Purchase.PurchaseState.PURCHASED && purchase.purchaseToken.isNotBlank()) {
          recordPurchaseToken(purchase)
        }
      }
      val match = findMatchingPurchase(purchases, productId)
      when {
        match != null && match.purchaseState == Purchase.PurchaseState.PURCHASED && match.purchaseToken.isNotBlank() -> {
          val txId = recordPurchaseToken(match)
          mapOf(
            "status" to "purchased",
            "transactionId" to txId,
            "productId" to productId,
            "jws" to match.purchaseToken
          )
        }
        match != null && match.purchaseState == Purchase.PurchaseState.PENDING -> {
          mapOf("status" to "pending")
        }
        else -> mapOf("status" to "unverified")
      }
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      Log.w(TAG, "Failed to resolve already-owned Google Play purchase: ${e.javaClass.simpleName}")
      mapOf("status" to "unverified")
    }
  }

  private suspend fun queryInAppPurchases() = withConnectedClient(
    getBillingResult = { it.billingResult }
  ) { client ->
    val params = QueryPurchasesParams.newBuilder()
      .setProductType(BillingClient.ProductType.INAPP)
      .build()
    client.queryPurchasesAsync(params)
  }

  private suspend fun unfinishedTransactionsInternal(): List<Map<String, Any>> {
    val result = queryInAppPurchases()
    if (result.billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
      throw PlayBillingException(
        billingErrorCode("ERR_QUERY_PURCHASES", result.billingResult),
        safeBillingErrorMessage("Unable to query Google Play purchases", result.billingResult)
      )
    }
    val payloads = mutableListOf<Map<String, Any>>()
    for (purchase in result.purchasesList) {
      if (purchase.purchaseState != Purchase.PurchaseState.PURCHASED) continue
      val token = purchase.purchaseToken
      if (token.isBlank()) continue
      val txId = recordPurchaseToken(purchase)
      for (productId in purchase.products) {
        if (productId.isBlank()) continue
        payloads.add(
          mapOf(
            "transactionId" to txId,
            "productId" to productId,
            "jws" to token
          )
        )
      }
    }
    return payloads
  }

  private suspend fun finishTransactionInternal(transactionId: String): Boolean {
    val trimmedId = transactionId.trim()
    if (trimmedId.isEmpty()) return false

    return try {
      var matchedTxId: String? = null
      var token = tokenByTxId[trimmedId]

      if (token == null) {
        val queryResult = queryInAppPurchases()
        if (queryResult.billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
          Log.w(
            TAG,
            "Unable to query purchases while finishing transaction (${responseCodeName(queryResult.billingResult.responseCode)})"
          )
          return false
        }
        for (purchase in queryResult.purchasesList) {
          if (purchase.purchaseToken.isBlank()) continue
          val txId = transactionIdFor(purchase)
          if (purchase.purchaseState == Purchase.PurchaseState.PURCHASED) {
            tokenByTxId[txId] = purchase.purchaseToken
          }
          if (token == null && (txId == trimmedId || purchase.purchaseToken == trimmedId)) {
            token = purchase.purchaseToken
            matchedTxId = txId
          }
        }
      }

      val purchaseToken = token ?: return false
      val consumeParams = ConsumeParams.newBuilder()
        .setPurchaseToken(purchaseToken)
        .build()

      val consumeResult = withConnectedClient(
        getBillingResult = { it.billingResult }
      ) { client ->
        client.consumePurchase(consumeParams)
      }

      val code = consumeResult.billingResult.responseCode
      if (code == BillingClient.BillingResponseCode.OK ||
        code == BillingClient.BillingResponseCode.ITEM_NOT_OWNED
      ) {
        removeTokenMappings(trimmedId, matchedTxId, purchaseToken)
        true
      } else {
        Log.w(TAG, "Unable to consume Google Play purchase (${responseCodeName(code)})")
        false
      }
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      Log.w(TAG, "Failed to finish Google Play transaction: ${e.javaClass.simpleName}")
      false
    }
  }

  private fun removeTokenMappings(requestedId: String, matchedTxId: String?, token: String) {
    tokenByTxId.remove(requestedId)
    if (matchedTxId != null) {
      tokenByTxId.remove(matchedTxId)
    }
    tokenByTxId.forEach { (key, value) ->
      if (value == token) {
        tokenByTxId.remove(key, token)
      }
    }
  }

  private fun emitPurchaseUpdateIfObserving(purchase: Purchase) {
    if (isDestroyed || observerCount.get() <= 0) return
    val token = purchase.purchaseToken
    if (token.isBlank()) return
    val txId = recordPurchaseToken(purchase)
    for (productId in purchase.products) {
      if (productId.isBlank()) continue
      try {
        sendEvent(
          TRANSACTION_UPDATE_EVENT,
          mapOf(
            "transactionId" to txId,
            "productId" to productId,
            "jws" to token
          )
        )
      } catch (e: Exception) {
        Log.w(TAG, "Dropped Google Play transaction update during teardown: ${e.javaClass.simpleName}")
      }
    }
  }

  private fun findMatchingPurchase(purchases: List<Purchase>, productId: String): Purchase? {
    val matching = purchases.filter { it.products.contains(productId) }
    return matching.firstOrNull { it.purchaseState == Purchase.PurchaseState.PURCHASED }
      ?: matching.firstOrNull { it.purchaseState == Purchase.PurchaseState.PENDING }
      ?: matching.firstOrNull()
  }

  private fun recordPurchaseToken(purchase: Purchase): String {
    val txId = transactionIdFor(purchase)
    val token = purchase.purchaseToken
    if (token.isNotBlank()) {
      tokenByTxId[txId] = token
    }
    return txId
  }

  private fun transactionIdFor(purchase: Purchase): String {
    val orderId = purchase.orderId?.trim()
    return if (orderId != null && TRANSACTION_ID_PATTERN.matches(orderId)) {
      orderId
    } else {
      "gp_" + sha256Hex(purchase.purchaseToken).take(32)
    }
  }

  private fun sha256Hex(input: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
    val chars = CharArray(digest.size * 2)
    val hex = "0123456789abcdef"
    for (i in digest.indices) {
      val v = digest[i].toInt() and 0xFF
      chars[i * 2] = hex[v ushr 4]
      chars[i * 2 + 1] = hex[v and 0x0F]
    }
    return String(chars)
  }

  private fun safeBillingErrorMessage(prefix: String, billingResult: BillingResult): String {
    return "$prefix (${responseCodeName(billingResult.responseCode)})."
  }

  /**
   * JavaScript reads only the code. These two answers mean this device cannot use Google Play
   * Billing at all (no Google account, an unsupported country); any other failure may pass.
   */
  private fun billingErrorCode(otherwise: String, billingResult: BillingResult): String =
    when (billingResult.responseCode) {
      BillingClient.BillingResponseCode.BILLING_UNAVAILABLE,
      BillingClient.BillingResponseCode.FEATURE_NOT_SUPPORTED -> BILLING_UNAVAILABLE_CODE
      else -> otherwise
    }

  private fun responseCodeName(code: Int): String = when (code) {
    BillingClient.BillingResponseCode.OK -> "OK"
    BillingClient.BillingResponseCode.USER_CANCELED -> "USER_CANCELED"
    BillingClient.BillingResponseCode.SERVICE_UNAVAILABLE -> "SERVICE_UNAVAILABLE"
    BillingClient.BillingResponseCode.BILLING_UNAVAILABLE -> "BILLING_UNAVAILABLE"
    BillingClient.BillingResponseCode.ITEM_UNAVAILABLE -> "ITEM_UNAVAILABLE"
    BillingClient.BillingResponseCode.DEVELOPER_ERROR -> "DEVELOPER_ERROR"
    BillingClient.BillingResponseCode.ERROR -> "ERROR"
    BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> "ITEM_ALREADY_OWNED"
    BillingClient.BillingResponseCode.ITEM_NOT_OWNED -> "ITEM_NOT_OWNED"
    BillingClient.BillingResponseCode.SERVICE_DISCONNECTED -> "SERVICE_DISCONNECTED"
    BillingClient.BillingResponseCode.FEATURE_NOT_SUPPORTED -> "FEATURE_NOT_SUPPORTED"
    BillingClient.BillingResponseCode.NETWORK_ERROR -> "NETWORK_ERROR"
    else -> "CODE_$code"
  }

  private fun teardown() {
    isDestroyed = true
    observerCount.set(0)

    var recoveryToCancel: Job? = null
    val pendingPurchase = synchronized(purchaseLock) {
      purchaseCallActive = false
      recoveryToCancel = foregroundRecoveryJob
      foregroundRecoveryJob = null
      awaitingPurchaseResult.also { awaitingPurchaseResult = null }
    }
    recoveryToCancel?.cancel()
    moduleScope.cancel()
    pendingPurchase?.deferred?.completeExceptionally(
      PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing module was destroyed.")
    )

    var pendingConnect: CompletableDeferred<BillingClient>? = null
    var clientToClose: BillingClient? = null
    synchronized(connectionLock) {
      pendingConnect = connectDeferred
      connectDeferred = null
      clientToClose = billingClient
      billingClient = null
    }
    pendingConnect?.completeExceptionally(
      PlayBillingException("ERR_BILLING_DESTROYED", "Google Play Billing module was destroyed.")
    )
    runCatching { clientToClose?.endConnection() }

    productDetailsCache.clear()
    tokenByTxId.clear()
  }
}

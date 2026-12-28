import { Platform } from 'react-native';
import {
  type EventSubscription,
  requireOptionalNativeModule,
} from 'expo-modules-core';
import type {
  StoreProduct,
  StorePurchaseResult,
  StoreTransaction,
} from '../spruce-storekit';

export type { StoreProduct, StoreTransaction, StorePurchaseResult };

interface SprucePlayBillingNativeModule {
  isPlayBillingAvailable(): boolean;
  isInstalledFromGooglePlay(): boolean;
  loadProducts(ids: string[]): Promise<unknown[]>;
  purchase(productId: string): Promise<unknown>;
  finishTransaction(transactionId: string): Promise<boolean>;
  unfinishedTransactions(): Promise<unknown[]>;
  addListener(
    eventName: 'onTransactionUpdate',
    listener: (event: unknown) => void
  ): EventSubscription;
}

const nativeModule =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<SprucePlayBillingNativeModule>('SprucePlayBilling')
    : null;

type Fields = Record<string, unknown>;

function isFields(raw: unknown): raw is Fields {
  return typeof raw === 'object' && raw !== null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function toStoreProduct(raw: unknown): StoreProduct | null {
  if (!isFields(raw)) return null;
  const id = nonEmptyString(raw.id);
  const displayPrice = nonEmptyString(raw.displayPrice);
  if (!id || !displayPrice) return null;
  return {
    id,
    displayName: nonEmptyString(raw.displayName) ?? id,
    description: typeof raw.description === 'string' ? raw.description : '',
    displayPrice,
    price: typeof raw.price === 'number' && Number.isFinite(raw.price) ? raw.price : 0,
  };
}

function toStoreTransaction(raw: unknown): StoreTransaction | null {
  if (!isFields(raw)) return null;
  const transactionId = nonEmptyString(raw.transactionId);
  const productId = nonEmptyString(raw.productId);
  const jws = nonEmptyString(raw.jws);
  return transactionId && productId && jws ? { transactionId, productId, jws } : null;
}

function toPurchaseResult(raw: unknown): StorePurchaseResult {
  const status = isFields(raw) ? raw.status : undefined;
  if (status === 'purchased') {
    const transaction = toStoreTransaction(raw);
    return transaction ? { status: 'purchased', ...transaction } : { status: 'unverified' };
  }
  if (status === 'pending' || status === 'unverified') return { status };
  return { status: 'cancelled' };
}

/** True on an Android build with the native module when Google Play Store is installed and enabled. */
export function isPlayBillingAvailable(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.isPlayBillingAvailable());
  } catch {
    return false;
  }
}

/** True only on Android when this build was installed by Google Play (`com.android.vending`). */
export function isInstalledFromGooglePlay(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.isInstalledFromGooglePlay());
  } catch {
    return false;
  }
}

/** Products Google Play knows, in the order returned. Rejects when Google Play fails. */
export async function loadProducts(ids: readonly string[]): Promise<StoreProduct[]> {
  if (!nativeModule) return [];
  const raw = await nativeModule.loadProducts([...ids]);
  return Array.isArray(raw)
    ? raw.map(toStoreProduct).filter((p): p is StoreProduct => p !== null)
    : [];
}

/** Launches the Google Play Billing sheet. Rejects when Google Play reports an error. */
export async function purchase(productId: string): Promise<StorePurchaseResult> {
  if (!nativeModule) throw new Error('Google Play purchases need the Spruce Android app.');
  return toPurchaseResult(await nativeModule.purchase(productId));
}

/** Consumes an unconsumed purchase after the server credits it. False on transient failure or if already gone. */
export async function finishTransaction(transactionId: string): Promise<boolean> {
  if (!nativeModule) return false;
  try {
    return Boolean(await nativeModule.finishTransaction(transactionId));
  } catch {
    return false;
  }
}

/**
 * Paid one-time purchases that have not been consumed yet. Empty without the native
 * module. Rejects when Google Play could not be asked: that is never an empty list, as a paid
 * purchase may be waiting. The error's `code` is `ERR_BILLING_UNAVAILABLE` when this device
 * cannot use Google Play Billing at all, and another code when asking again may work.
 */
export async function unfinishedTransactions(): Promise<StoreTransaction[]> {
  if (!nativeModule) return [];
  const raw = await nativeModule.unfinishedTransactions();
  if (!Array.isArray(raw)) throw new Error('Google Play gave no list of purchases.');
  return raw.map(toStoreTransaction).filter((t): t is StoreTransaction => t !== null);
}

/**
 * Listens for out-of-band Google Play purchase updates (for example, a delayed pending purchase
 * approved later). Native emits only while at least one JS listener is registered.
 */
export function addTransactionUpdateListener(
  listener: (transaction: StoreTransaction) => void
): EventSubscription | null {
  if (!nativeModule) return null;
  try {
    return nativeModule.addListener('onTransactionUpdate', (event) => {
      const transaction = toStoreTransaction(event);
      if (transaction) listener(transaction);
    });
  } catch {
    return null;
  }
}

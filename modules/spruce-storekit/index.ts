import { Platform } from 'react-native';
import {
  type EventSubscription,
  requireOptionalNativeModule,
} from 'expo-modules-core';

/** A product as StoreKit returns it: the name and localized price come from App Store Connect. */
export interface StoreProduct {
  id: string;
  displayName: string;
  description: string;
  displayPrice: string;
  price: number;
}

/** A verified transaction. `jws` is Apple's signed transaction for the server to verify. */
export interface StoreTransaction {
  transactionId: string;
  productId: string;
  jws: string;
}

export type StorePurchaseResult =
  | ({ status: 'purchased' } & StoreTransaction)
  | { status: 'cancelled' }
  | { status: 'pending' }
  | { status: 'unverified' };

interface SpruceStoreKitNativeModule {
  canMakePayments(): boolean;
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
  Platform.OS === 'ios'
    ? requireOptionalNativeModule<SpruceStoreKitNativeModule>('SpruceStoreKit')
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

/** True on an iOS build with the native module, where this device may make payments. */
export function isStoreKitAvailable(): boolean {
  if (!nativeModule) return false;
  try {
    return Boolean(nativeModule.canMakePayments());
  } catch {
    return false;
  }
}

/** Products StoreKit knows, in the order it returned them. Rejects when the App Store fails. */
export async function loadProducts(ids: readonly string[]): Promise<StoreProduct[]> {
  if (!nativeModule) return [];
  const raw = await nativeModule.loadProducts([...ids]);
  return raw.map(toStoreProduct).filter((p): p is StoreProduct => p !== null);
}

/** Shows the App Store purchase sheet. Rejects when StoreKit reports an error. */
export async function purchase(productId: string): Promise<StorePurchaseResult> {
  if (!nativeModule) throw new Error('App Store purchases need the Spruce iOS app.');
  return toPurchaseResult(await nativeModule.purchase(productId));
}

/** Finishes a verified unfinished transaction. False when it is not unfinished any more. */
export async function finishTransaction(transactionId: string): Promise<boolean> {
  if (!nativeModule) return false;
  try {
    return Boolean(await nativeModule.finishTransaction(transactionId));
  } catch {
    return false;
  }
}

/**
 * Verified transactions that were paid for but not finished yet. Empty without the native
 * module. Rejects when StoreKit could not be asked: that is never an empty list, as a paid
 * purchase may be waiting.
 */
export async function unfinishedTransactions(): Promise<StoreTransaction[]> {
  if (!nativeModule) return [];
  const raw = await nativeModule.unfinishedTransactions();
  if (!Array.isArray(raw)) throw new Error('StoreKit gave no list of purchases.');
  return raw.map(toStoreTransaction).filter((t): t is StoreTransaction => t !== null);
}

/**
 * Listens to `Transaction.updates` (Ask to Buy approvals, purchases on another device).
 * Native starts the StoreKit listener with the first JS listener and stops it with the last.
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

/**
 * App Store transactions already reported finished, kept across launches. A purchase whose
 * StoreKit finish failed is delivered again, even after a restart; it already has its credits,
 * so it is never counted or announced twice. Storage is best effort: a failed read or write
 * never holds up a credit or a finish, and at worst repeats one message.
 */

/**
 * The newest ids kept. A purchase whose finish failed comes back within a launch or two, so this
 * covers far more purchases than any listener makes between them.
 */
export const REPORTED_FINISHES_KEPT = 200;

/** Where the ids live (`notesService.ts`: the notes database's key-value table). */
export interface ReportedFinishesStore {
  load(): Promise<string[]>;
  save(ids: string[]): Promise<void>;
}

export interface ReportedFinishes {
  /** Loads the saved ids once; later calls share that load. Never rejects. */
  ready(): Promise<void>;
  has(transactionId: string): boolean;
  /** Adds an id and saves the newest ones, in order, without waiting for the save. */
  add(transactionId: string): void;
}

/** Each id once, its first place kept, then only the newest `limit`. */
function newest(ids: readonly string[], limit: number): string[] {
  return [...new Set(ids)].slice(-limit);
}

/** A stored list as read back: only non-empty strings, whatever was saved. */
function savedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export function createReportedFinishes(
  store: ReportedFinishesStore,
  limit: number = REPORTED_FINISHES_KEPT
): ReportedFinishes {
  let ids: string[] = [];
  let loading: Promise<void> | null = null;
  let saving: Promise<void> = Promise.resolve();

  const load = async () => {
    try {
      // Ids added before the load ends are newer than any saved one.
      ids = newest([...savedIds(await store.load()), ...ids], limit);
    } catch {
      // Unreadable: a purchase reported before the restart may be announced once more.
    }
  };
  const ready = () => (loading ??= load());

  const add = (transactionId: string) => {
    ids = newest([...ids, transactionId], limit);
    // One save at a time, each after the load, so an older list never lands over a newer one.
    saving = saving
      .then(ready)
      .then(() => store.save([...ids]))
      .catch(() => {});
  };

  return { ready, has: (transactionId) => ids.includes(transactionId), add };
}

import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  addNetworkStateListener,
  getNetworkStateAsync,
  NetworkState,
} from 'expo-network';
import { usePineStore } from '../store/usePineStore';
import { getNotesApiUrl } from '../engine/notes/notesModel';
import { isNetworkDefinitelyOffline } from '../engine/downloads/networkPolicy';
import {
  fetchSuperSearchTerms,
  SuperSearchClient,
  SuperSearchScheduler,
  superSearchQuery,
} from '../engine/search/superSearch';

/** One cache and one "server unavailable" pause for every search box in the app. */
const sharedClient = new SuperSearchClient({
  fetchTerms: (query, signal) => fetchSuperSearchTerms({ query, baseUrl: getNotesApiUrl(), signal }),
});

const NO_TERMS: readonly string[] = [];

// Single module-level ExpoNetwork subscription shared across all mounted callers of
// `useDeviceOffline()` and `useSuperSearchAvailable()` so screens do not register duplicate
// native listeners or re-render on online-to-online interface transitions.
let sharedDeviceOffline = false;
const offlineListeners = new Set<() => void>();
let sharedNetworkSub: ReturnType<typeof addNetworkStateListener> | null = null;
let sharedNetworkFetchGen = 0;

function updateSharedDeviceOffline(state: NetworkState): void {
  const nextOffline = isNetworkDefinitelyOffline(state);
  if (nextOffline !== sharedDeviceOffline) {
    sharedDeviceOffline = nextOffline;
    for (const listener of offlineListeners) listener();
  }
}

function subscribeDeviceOffline(listener: () => void): () => void {
  offlineListeners.add(listener);
  if (!sharedNetworkSub) {
    const gen = ++sharedNetworkFetchGen;
    try {
      sharedNetworkSub = addNetworkStateListener((nextState) => {
        sharedNetworkFetchGen += 1;
        updateSharedDeviceOffline(nextState);
      });
    } catch {
      sharedNetworkSub = null;
    }
    getNetworkStateAsync()
      .then((initialState) => {
        if (sharedNetworkFetchGen === gen && offlineListeners.size > 0) {
          updateSharedDeviceOffline(initialState);
        }
      })
      .catch(() => {});
  }
  return () => {
    offlineListeners.delete(listener);
    if (offlineListeners.size === 0) {
      sharedNetworkFetchGen += 1;
      try {
        sharedNetworkSub?.remove();
      } catch {
        // Ignore teardown errors on platforms without a native listener.
      }
      sharedNetworkSub = null;
    }
  };
}

function getDeviceOfflineSnapshot(): boolean {
  return sharedDeviceOffline;
}

/** True only when the device reports no connection; unknown counts as online. */
export function useDeviceOffline(): boolean {
  return useSyncExternalStore(
    subscribeDeviceOffline,
    getDeviceOfflineSnapshot,
    () => false
  );
}

/** True when Super Search may run now: the setting is on and the device is not offline. */
export function useSuperSearchAvailable(): boolean {
  const enabled = usePineStore((s) => s.settings.superSearch);
  const offline = useDeviceOffline();
  return enabled && !offline;
}

/**
 * Related terms for the typed query (none until they arrive, or when Super Search is off,
 * offline or failing). Local results never wait: pass the terms to the offline search as
 * `extraTerms` and related matches merge in below the direct ones.
 */
export function useSuperSearchTerms(query: string, active = true): readonly string[] {
  const available = useSuperSearchAvailable();
  const wanted = active && available ? superSearchQuery(query) : null;
  const [scheduler] = useState(() => new SuperSearchScheduler({ client: sharedClient }));
  const [answer, setAnswer] = useState<{ query: string; terms: string[] } | null>(null);

  useEffect(() => {
    scheduler.request(wanted, (answeredQuery, terms) => setAnswer({ query: answeredQuery, terms }));
  }, [scheduler, wanted]);
  useEffect(() => () => scheduler.cancel(), [scheduler]);

  return answer !== null && answer.query === wanted ? answer.terms : NO_TERMS;
}

/**
 * Related terms for a submitted search (no debounce), or null when Super Search cannot
 * help. Callers check `useSuperSearchAvailable()` first.
 */
export function loadSuperSearchTerms(query: string, signal: AbortSignal): Promise<string[] | null> {
  const wanted = superSearchQuery(query);
  return wanted ? sharedClient.load(wanted, signal) : Promise.resolve(null);
}

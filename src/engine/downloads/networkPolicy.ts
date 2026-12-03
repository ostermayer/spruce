/**
 * Pure network download / streaming policy evaluator (tested directly in Node unit tests).
 *
 * Important iOS `expo-network` behavior:
 * When a VPN (Tailscale, WireGuard, corporate VPN) or iCloud Private Relay tunnel is
 * active on Wi-Fi, `expo-network` (`NWPathMonitor`) matches `.other` before `.wifi`
 * and reports `type: 'UNKNOWN'` or `'VPN'` while `isConnected: true`.
 * Therefore:
 *  - Treat `isConnected === false` OR `isInternetReachable === false` OR `type === 'NONE'` as offline
 *  - When `wifiOnly === false`: allow all connected networks (Wi-Fi, Cellular, VPN, UNKNOWN)
 *  - When `wifiOnly === true`: explicitly block `CELLULAR` (and offline), while allowing
 *    connected `WIFI`, `ETHERNET`, `VPN`, and `UNKNOWN` so Wi-Fi + VPN / Private Relay works!
 */

export interface SimpleNetworkState {
  isConnected?: boolean | null;
  isInternetReachable?: boolean | null;
  type?: string | null;
}

export type NetworkBlockKind = 'none' | 'offline' | 'wifi_only';

export function isNetworkDefinitelyOffline(
  state: SimpleNetworkState | null | undefined
): boolean {
  if (!state) return false;
  if (state.isConnected === false) return true;
  if (state.type === 'NONE') return true;
  if (state.isInternetReachable === false) return true;
  return false;
}

export function isNetworkDefinitelyCellular(
  state: SimpleNetworkState | null | undefined
): boolean {
  if (!state) return false;
  return state.type === 'CELLULAR';
}

export function getNetworkDownloadBlockKind(
  state: SimpleNetworkState | null | undefined,
  wifiOnly: boolean
): NetworkBlockKind {
  if (isNetworkDefinitelyOffline(state)) return 'offline';
  if (wifiOnly && isNetworkDefinitelyCellular(state)) return 'wifi_only';
  return 'none';
}

export function evaluateNetworkDownloadPolicy(
  state: SimpleNetworkState | null | undefined,
  wifiOnly: boolean
): { allowed: boolean; wifiBlocked?: boolean; offline?: boolean; reason?: string } {
  const block = getNetworkDownloadBlockKind(state, wifiOnly);
  if (block === 'offline') {
    return {
      allowed: false,
      offline: true,
      wifiBlocked: true,
      reason: 'No internet connection.',
    };
  }
  if (block === 'wifi_only') {
    return {
      allowed: false,
      wifiBlocked: true,
      reason:
        'Wi-Fi Only Downloads is enabled. Queued until Wi-Fi connects, or tap Download Now.',
    };
  }
  return { allowed: true };
}

export function evaluateNetworkStreamPolicy(
  state: SimpleNetworkState | null | undefined,
  wifiOnlyStreaming: boolean
): { allowed: boolean; reason?: string } {
  if (isNetworkDefinitelyOffline(state)) {
    return {
      allowed: false,
      reason: 'Offline — download episodes to listen without internet.',
    };
  }
  if (wifiOnlyStreaming && isNetworkDefinitelyCellular(state)) {
    return {
      allowed: false,
      reason: 'Stream On Wi-Fi Only is enabled. Switch to Wi-Fi or disable it in Settings.',
    };
  }
  return { allowed: true };
}

/**
 * Identifies adaptive streaming manifests (HLS `.m3u8` / DASH `.mpd`) that should
 * be streamed online rather than downloaded as a single offline media file.
 */
export function isHlsStreamUrl(url: string, mimeType = ''): boolean {
  const lowerMime = mimeType.toLowerCase();
  if (
    lowerMime === 'application/x-mpegurl' ||
    lowerMime === 'application/vnd.apple.mpegurl' ||
    lowerMime === 'application/dash+xml'
  ) {
    return true;
  }
  return /\.(m3u8|mpd)(\?|$)/i.test(url);
}

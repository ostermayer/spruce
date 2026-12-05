import { Alert } from 'react-native';
import { usePineStore } from '../store/usePineStore';

const CELLULAR_CONFIRM_MESSAGE =
  'Wi-Fi Only Downloads is on and you are using cellular data. Download this episode over cellular?';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * "Download Now" and retry for one episode. Over cellular with Wi-Fi Only Downloads on, it
 * asks first (like the episode sheet); Cancel leaves the episode where it was.
 */
export function requestDownloadNow(episodeId: string, errorTitle = 'Download Error'): void {
  const { downloadEpisode } = usePineStore.getState();
  downloadEpisode(episodeId, { automatic: false }).catch((err) => {
    // downloadEpisode records the block it hit before it throws.
    if (usePineStore.getState().networkBlockKind !== 'wifi_only') {
      Alert.alert(errorTitle, errorMessage(err));
      return;
    }
    Alert.alert('Wi-Fi Only Downloads', CELLULAR_CONFIRM_MESSAGE, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Download Anyway',
        onPress: () => {
          downloadEpisode(episodeId, { bypassWifiCheck: true, automatic: false }).catch((e) =>
            Alert.alert(errorTitle, errorMessage(e))
          );
        },
      },
    ]);
  });
}

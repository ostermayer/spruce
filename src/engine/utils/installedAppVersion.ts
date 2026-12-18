import { nativeApplicationVersion, nativeBuildVersion } from 'expo-application';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { appVersionLabel } from './appVersion';

// Distribution can renumber a build after the Expo config was bundled.
export const APP_VERSION_LABEL = appVersionLabel(Constants.expoConfig, Platform.OS, {
  version: nativeApplicationVersion,
  build: nativeBuildVersion,
});

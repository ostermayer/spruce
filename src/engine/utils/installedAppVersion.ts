import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { appVersionLabel } from './appVersion';

export const APP_VERSION_LABEL = appVersionLabel(Constants.expoConfig, Platform.OS);

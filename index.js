// Android WorkManager can start JS without mounting a layout. Keep iOS on Router's
// normal startup order. Both requires must remain ordered (ES imports are hoisted).
if (require('react-native').Platform.OS === 'android') {
  require('./src/engine/refresh/backgroundTask');
}
require('expo-router/entry');

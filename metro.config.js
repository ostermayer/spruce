const { getDefaultConfig } = require('expo/metro-config');
const withBareKit = require('expo-bare-kit/metro');

const config = getDefaultConfig(__dirname);

module.exports = withBareKit(config);

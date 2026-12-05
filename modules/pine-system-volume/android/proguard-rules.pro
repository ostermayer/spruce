# PineSystemVolume finds the ExoPlayer inside expo-video's VideoPlayer by its getter name, to
# attach Voice Boost to that player's audio session. Keep the getter name in minified builds.
-keepclassmembers class expo.modules.video.player.VideoPlayer {
  public androidx.media3.exoplayer.ExoPlayer getPlayer();
}

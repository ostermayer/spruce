/**
 * Anchored edits for expo-audio's Android BaseAudioPlayer.kt (expo-audio 58.0.12):
 *  - Cancel `updateJob` whenever playback pauses, stops, ends, or releases so `Dispatchers.Main`
 *    never wakes up every 250–500ms while paused or idle.
 *  - Restart the periodic status update coroutine automatically in `onIsPlayingChanged(true)`.
 *  - Preserve the initial `sendStatusUpdate()` in `startUpdating()` without launching an idle loop.
 */

const BASE_AUDIO_PLAYER_KT_MARKER = 'SPRUCE_BASE_AUDIO_PLAYER_BATTERY_V1';

const lines = (...rows) => `${rows.join('\n')}\n`;

const BASE_AUDIO_PLAYER_KT_EDITS = [
  {
    name: 'package header (marker)',
    anchor: lines('package expo.modules.audio'),
    replacement: lines(
      `// ${BASE_AUDIO_PLAYER_KT_MARKER}: cancel periodic update coroutine when paused/stopped (scripts/patch-expo-audio-voice-boost.js)`,
      'package expo.modules.audio'
    ),
  },
  {
    name: 'remove unused onStart import',
    anchor: lines('import kotlinx.coroutines.flow.onEach', 'import kotlinx.coroutines.flow.onStart'),
    replacement: lines('import kotlinx.coroutines.flow.onEach'),
  },
  {
    name: 'startUpdating, stopUpdating, and startUpdateLoop',
    anchor: lines(
      '  protected fun startUpdating() {',
      '    updateJob?.cancel()',
      '    updateJob = flow {',
      '      while (true) {',
      '        emit(Unit)',
      '        delay(updateInterval.toLong())',
      '      }',
      '    }',
      '      .onStart {',
      '        sendStatusUpdate()',
      '      }',
      '      .onEach {',
      '        if (playing) {',
      '          sendStatusUpdate()',
      '        }',
      '      }',
      '      .launchIn(playerScope)',
      '  }'
    ),
    replacement: lines(
      '  protected fun startUpdating() {',
      '    stopUpdating()',
      '    sendStatusUpdate()',
      '    if (playing) {',
      '      startUpdateLoop()',
      '    }',
      '  }',
      '',
      '  protected fun stopUpdating() {',
      '    updateJob?.cancel()',
      '    updateJob = null',
      '  }',
      '',
      '  private fun startUpdateLoop() {',
      '    if (!playing || updateJob?.isActive == true) {',
      '      return',
      '    }',
      '    val intervalMs = updateInterval.toLong().coerceAtLeast(16L)',
      '    updateJob = flow {',
      '      while (true) {',
      '        delay(intervalMs)',
      '        emit(Unit)',
      '      }',
      '    }',
      '      .onEach {',
      '        if (playing) {',
      '          sendStatusUpdate()',
      '        }',
      '      }',
      '      .launchIn(playerScope)',
      '  }'
    ),
  },
  {
    name: 'onIsPlayingChanged and onPlaybackStateChanged toggle updateJob',
    anchor: lines(
      '      override fun onIsPlayingChanged(isPlaying: Boolean) {',
      '        playing = isPlaying',
      '        onPlaybackStateChange?.invoke(isPlaying)',
      '',
      '        val isTransient = !isPlaying &&',
      '          (ref.playbackState == Player.STATE_ENDED || ref.playbackState == Player.STATE_BUFFERING)',
      '        if (!isTransient) {',
      '          intendedPlayingState = isPlaying',
      '        }',
      '',
      '        if (isTransient) {',
      '          return',
      '        }',
      '        sendStatusUpdate(mapOf("playing" to isPlaying))',
      '      }',
      '',
      '      override fun onIsLoadingChanged(isLoading: Boolean) {',
      '        this@BaseAudioPlayer.onLoadingChanged(isLoading)',
      '      }',
      '',
      '      override fun onPlaybackStateChanged(playbackState: Int) {',
      '        val justFinished = playbackState == Player.STATE_ENDED &&',
      '          previousPlaybackState != Player.STATE_ENDED',
      '        previousPlaybackState = playbackState',
      '',
      '        if (justFinished) {',
      '          intendedPlayingState = false',
      '        }',
      '        this@BaseAudioPlayer.onPlaybackStateUpdated(playbackState, justFinished)',
      '      }'
    ),
    replacement: lines(
      '      override fun onIsPlayingChanged(isPlaying: Boolean) {',
      '        playing = isPlaying',
      '        if (isPlaying) {',
      '          startUpdateLoop()',
      '        } else {',
      '          stopUpdating()',
      '        }',
      '        onPlaybackStateChange?.invoke(isPlaying)',
      '',
      '        val isTransient = !isPlaying &&',
      '          (ref.playbackState == Player.STATE_ENDED || ref.playbackState == Player.STATE_BUFFERING)',
      '        if (!isTransient) {',
      '          intendedPlayingState = isPlaying',
      '        }',
      '',
      '        if (isTransient) {',
      '          return',
      '        }',
      '        sendStatusUpdate(mapOf("playing" to isPlaying))',
      '      }',
      '',
      '      override fun onIsLoadingChanged(isLoading: Boolean) {',
      '        this@BaseAudioPlayer.onLoadingChanged(isLoading)',
      '      }',
      '',
      '      override fun onPlaybackStateChanged(playbackState: Int) {',
      '        val justFinished = playbackState == Player.STATE_ENDED &&',
      '          previousPlaybackState != Player.STATE_ENDED',
      '        previousPlaybackState = playbackState',
      '',
      '        if (justFinished) {',
      '          intendedPlayingState = false',
      '        }',
      '        if (playbackState == Player.STATE_IDLE || playbackState == Player.STATE_ENDED) {',
      '          stopUpdating()',
      '        }',
      '        this@BaseAudioPlayer.onPlaybackStateUpdated(playbackState, justFinished)',
      '      }'
    ),
  },
  {
    name: 'releasePlayer stops updateJob',
    anchor: lines(
      '  protected open fun releasePlayer() {',
      '    playerListener?.let { ref.removeListener(it) }',
      '    playerScope.cancel()',
      '    ref.release()',
      '  }'
    ),
    replacement: lines(
      '  protected open fun releasePlayer() {',
      '    stopUpdating()',
      '    playerListener?.let { ref.removeListener(it) }',
      '    playerScope.cancel()',
      '    ref.release()',
      '  }'
    ),
  },
];

module.exports = {
  BASE_AUDIO_PLAYER_KT_MARKER,
  BASE_AUDIO_PLAYER_KT_EDITS,
};

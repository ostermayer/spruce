/** Level measurement for Smart Speed and the JS leveler: PCM frames to RMS and dBFS. */

export function rmsToDbfs(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 1e-6) return -120;
  return 20 * Math.log10(rms);
}

/**
 * Strided RMS of the loudest PCM channel (`[-1.0, 1.0]`), so a panned speaker still counts.
 * `null` when the callback has no valid samples (empty buffers during buffering or seeks).
 */
export function computePcmRms(channels: { frames: number[] }[]): number | null {
  if (!channels || channels.length === 0) return null;
  let maxChannelRms = -1;
  for (let c = 0; c < channels.length; c++) {
    const frames = channels[c]?.frames;
    if (!frames || frames.length === 0) continue;
    // Stride by 4 for O(256) work per 1024-sample buffer — negligible CPU impact
    const stride = frames.length > 256 ? 4 : 1;
    let sumSq = 0;
    let count = 0;
    for (let i = 0; i < frames.length; i += stride) {
      const v = frames[i];
      if (Number.isFinite(v)) {
        sumSq += v * v;
        count++;
      }
    }
    if (count > 0) {
      const rms = Math.sqrt(sumSq / count);
      if (rms > maxChannelRms) maxChannelRms = rms;
    }
  }
  return maxChannelRms >= 0 ? maxChannelRms : null;
}

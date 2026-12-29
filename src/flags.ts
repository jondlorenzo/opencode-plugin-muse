/**
 * Feature flags.
 *
 * Native history is gated off until the live compaction gate passes. The
 * default is deliberately off: an unverified hook-supplied window is silently
 * dropped by opencode, and a silent drop looks like a successful compaction
 * until the next turn is missing context.
 */
function envFlagOn(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on";
}

export function nativeHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn(env.MUSE_NATIVE_HISTORY);
}

/**
 * Audio transcription is opt-in. It shells out to the signed-in CLI's
 * `voice transcribe`, spending a local subprocess and subscription-lane
 * inference the user never asked for when they attached a clip (the spike
 * also could not prove the transcriber's lane from outside, contributor
 * mode forced off notwithstanding). Without the opt-in the render path
 * names the audio with instructions for enabling it and no subprocess runs.
 */
export function audioTranscriptionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn(env.MUSE_AUDIO_TRANSCRIBE);
}

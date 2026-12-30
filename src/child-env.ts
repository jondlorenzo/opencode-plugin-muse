/** Muse prefers an API key to the subscription login. Windows ignores key casing. */
export function envWithoutMetaApiKey(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(copy)) {
    if (key.toLowerCase() === "meta_api_key") delete copy[key];
  }
  return copy;
}

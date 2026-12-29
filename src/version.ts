import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * The version this package actually is, read from its own manifest.
 *
 * Two places reported a version and both were literals that drifted: the
 * adapter info said `1.4.15` (a Muse SDK release it was written against) and the
 * host-facing client info defaulted to `0.1.0`. A version an operator uses to
 * debug a handshake has to be the version on disk, so both now read this.
 *
 * `package.json` sits at the package root: `..` from `src/` and from the
 * main build's `dist/`. The doctor build (`tsconfig.doctor.json`, rootDir at
 * the repo root) emits this file to `dist/src/` instead, one level deeper,
 * so the fall-back candidate covers that layout too.
 *
 * The host's own version is a different fact and comes from
 * `HostFacts.serverVersion`, which is the `serverInfo` the host reports.
 */
export function packageVersion(): string {
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const manifest = require(candidate) as { version?: unknown };
      if (typeof manifest.version === "string") return manifest.version;
    } catch {
      // Not this layout; try the next candidate.
    }
  }
  return "0.0.0";
}

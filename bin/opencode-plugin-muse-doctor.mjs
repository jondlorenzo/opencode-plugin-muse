#!/usr/bin/env node
// Shipped doctor entry: runs the compiled doctor (dist/scripts/doctor.js,
// built by tsconfig.doctor.json) under bun, forwarding its exit code.
// The doctor itself shells out to `muse`/`opencode`, so bun is already a
// prerequisite of anyone who can use it; say so plainly when it is missing.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const doctor = join(here, "..", "dist", "scripts", "doctor.js");

const result = spawnSync("bun", ["run", doctor, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env,
});

if (result.error) {
  if (result.error.code === "ENOENT") {
    console.error(
      "opencode-plugin-muse-doctor: `bun` not found on PATH; install bun (>= 1.4.4) or run `bun run doctor` from a checkout instead.",
    );
    process.exit(127);
  }
  console.error(`opencode-plugin-muse-doctor: failed to start bun: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  console.error(`opencode-plugin-muse-doctor: bun terminated by ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);

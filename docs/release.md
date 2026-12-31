# Release gates

This page is the operational release record: what is published, what the release
tree must prove, and how a version reaches npm. It does not itself authorize a
publish, a staged upload, a tag, or a push.

## 1.6.0 lifecycle checks

The earlier compatibility matrix varied CLI versions while repeating a
short, active conversation. Starting a new process for each test hid the
effect of opening more directories and leaving the server idle. See the
[1.6.0 results](compatibility.md#160-host-lifetime).

`check:offline` now runs server setup with two Locations, a duplicate
entry, a cold catalog, a reload and a registration failure. A delayed
allowance warning must arrive before discovery closes. A stalled read
gets 500 ms per discovery attempt while the catalog loads. The suite checks
retirement during admission, a running turn, a pending tool and a reopen
that arrives during shutdown. It also covers a completion before the
start acknowledgment, a reload during a one-off request, and a rewind
after a native compaction and idle close. The attachment tests cover
concurrent inputs, batches larger than the cache and cleanup across
directories. A cancelled resume must keep its ID reserved until Muse
rejects the original command or confirms release. The tool tests also
check that refreshing a schema preserves a native compaction checkpoint.

For changes to the provider lifecycle, also run these checks locally:

1. Use an isolated server and a fresh data directory. Request the model
   list in two directories. Repeat after two reloads. Compare model IDs
   and count surviving `muse serve` children after each cycle.
2. Repeat discovery with a populated catalog. Sample idle CPU separately
   from startup and record the age and size of the session history.
3. Make a synthetic request, wait for retirement and ask for a value from
   the first turn. Verify native ID continuity as well as the answer.
   Record any shortened timeout. Repeat with a tool held past the deadline.
4. Check the process tree after closing the server. Track Windows desktop
   results separately because a hosted runner can reap child processes.

## 1.5.2 changes

The only change in `src/` since 1.5.1 is the Ember 1.1 display name.
See the [release notes](../CHANGELOG.md#152) and [build hash](provenance.md).

## Previous releases

- [1.5.1](https://www.npmjs.com/package/@jonathand34/opencode-plugin-muse/v/1.5.1)
  and tag `v1.5.1` point to `8d762e9`. This release isolates the subscription
  login from inherited API keys and updates the packaged doctor.

- [1.5.0](https://www.npmjs.com/package/@jonathand34/opencode-plugin-muse/v/1.5.0)
  and tag `v1.5.0` both point to `28791da`. See the [live checks](compatibility.md)
  and [build hash](provenance.md).
- `1.4.1`, from tag `v1.4.1`, was documentation-only over
  `1.4.0` — supported versions are stated by most-recent major version,
  floored where the cumulative 50% mark falls within that major
  (opencode ≥2.4.4 and <3.0.0, Muse CLI ≥1.4.14 and <2.0.0; see
  [`compatibility.md`](compatibility.md)), instead of the single tested
  pair. No source, `dist/`, dependency, export, provider id, or documented
  `MUSE_*` variable changed: `dist/` still hashes to
  `4950646f6b155f9105d5b971ce00634cbb04c860f9f71bd2354fb10add7225f8` over
  220 files, the value recorded for `1.4.0`, so the range-proof live checks
  of 2026-12-29 describe the shipped plugin code. `1.4.0` below stays the
  attachments completion release: video upload, opt-in audio transcription
  via `MUSE_AUDIO_TRANSCRIBE=1`, PDF staging with poppler text when present,
  the ≥1.4.0 runtime double-load guard, TUI footer status tokens, and the
  doctor shipped in the package.
- `1.2.0`, published 2026-12-09 from tag `v1.2.0` (commit `e6ab1a8`), carries
  the transcript-renderer rewrite (suffix retention with loss accounting), the
  media pipeline, and the pin bump to `@muse-code/sdk` 1.4.28 /
  `@opencode/plugin` 2.4.6, live-smoked on OpenCode 2.4.6 / Muse CLI 1.4.28 on
  2026-12-08. `restart-live`, `fork-live`, and `model-live` pass on that pair;
  `containment-live`'s tool-call turn was quota-blocked (429, reset
  2026-12-09T03:15:47Z) after its tool-listing turn proved bridge-only tools.
- `1.1.0` adds the `/connect` `Muse Agent` row and the login status built on
  it; its record and hashes are in [`provenance.md`](provenance.md).
- `1.0.1` is documentation-only: no source, `dist/`, dependency, export,
  provider id, or documented `MUSE_*` variable changed. `dist/` still hashes to
  `3fef9808acc1c6b0b1fcbf49b9eaa49fafc58d0c2443395a6389a73b0a350669` over 160
  files, the value recorded for `1.0.0`, so the X9 runs below still describe the
  shipped plugin code and were not repeated. It exists because npm renders the
  README inside the tarball and cannot be edited in place: it publishes the
  current README and adds `homepage`. Its record is
  [`evidence/2026-11-24-1.0.1-release.json`](evidence/2026-11-24-1.0.1-release.json).
- X9a passed on 2026-11-24 with opencode 2.4.1 and Muse CLI 1.4.25: a simple
  turn, a bridged tool call, and a resumed turn all returned the expected nonce.
  X9b then installed the published `1.0.0` and returned an exact nonce from a
  run that loaded only that package. See
  [`evidence/2026-11-24-r36-x9.json`](evidence/2026-11-24-r36-x9.json).
- Both stages were downloaded and matched the release tree byte for byte before
  approval. Their records are
  [`evidence/2026-11-24-r36-release.json`](evidence/2026-11-24-r36-release.json)
  and [`evidence/2026-11-24-1.0.1-release.json`](evidence/2026-11-24-1.0.1-release.json).
- The build identity and published hashes are recorded in
  [`provenance.md`](provenance.md) for `1.0.0`; `comparison.md` and
  `provenance.md` keep their `1.0.0` dates because those record what was verified
  then.
- `docs/integration-landscape.md` is an owner-modified file and is deliberately
  not part of a release commit.

## Watch item

Re-run E65/E65b when a Muse release changes plugin approval loading for `muse
serve`, or when `hook/list` exposes a per-plugin trust status or hash — on the
next Muse minor after 1.4.25, or by 2027-02-28, whichever is sooner. The trigger
fired with CLI 1.4.28 (2026-12-08): the recheck is owed, P1 A stands meanwhile,
and `bun run doctor` reports no installed plugin handlers. If the
private host starts reading the user's approvals, re-open P1 and implement the
`plugin` gate. Until then P1 A stands: the allow stays, and the doctor and this
page carry the caveat.

## Version policy

`1.0.0` declares the narrow API in [`compatibility.md`](compatibility.md): the
package name, `.` and `./tui` exports, provider id `muse`, documented `MUSE_*`
variables, and the install command. Model ids and vendor behavior remain data. Use
a patch for fixes and narrow compatible changes, and a minor for substantial
compatible work. Never reuse a published version; npm does not allow overwriting
one.

The release version agrees in `package.json`, `package-lock.json`, the tag name,
and the release notes.

## Pre-release gates

All of these run before the release is called ready. `bash
scripts/check-release.sh` is the executable contract; `publish.yml` runs it
before `npm stage publish`.

| Gate | Enforced by | Evidence | Owner-only? |
|---|---|---|---|
| Strict external claims | `check-release.sh` → `check-claims.ts --strict` | `docs/claims.json` | No |
| Typecheck and offline suite | `publish.yml` → `npm run check:offline` | `test/` | No |
| Reproducible `dist/` | `publish.yml` → `scripts/repro.sh` | `docs/provenance.md` | No |
| Pack inspection | `check-release.sh` | `scratch/r31-pack.json` | No |
| Isolated install and import | `check-release.sh` | temp app under `$TMPDIR` | No |
| Clean packed-install audit | `check-release.sh` | `scratch/r31-audit.json` | No |
| Windows sentence | Owner review of `docs/platform-support.md` | named desktop result or absence | Yes |
| Diff check | `check-release.sh` → `git diff --check` | working tree | No |
| Stage approval | `npm stage approve <stage-id>` with 2FA | npm stage | Yes |
| Stage rejection | `npm stage reject <stage-id>` with 2FA | npm stage | Yes |

A green suite is necessary, not sufficient. It does not exercise the publish
workflow, the registry, or a model turn.

## What is verified when

| Object | How it is verified | When |
|---|---|---|
| Release tarball | `npm pack` plus SHA-256 of the `.tgz` | Before any stage |
| Staged tarball | `npm stage download <stage-id>` plus SHA-256; compare with the release tarball | While the stage is pending |
| Provenance | Signed and logged to the transparency log when the package is staged (`npm stage publish`); the registry serves the attestation for the public version after approval | At stage time; served after approval |
| Public version | `npm view <pkg> versions --json` and `dist-tags --json` | After approval only |

The CLI signs the provenance statement and publishes it to the transparency log
during `npm stage publish`, before any approval; only the staged version stays
non-public. `npm audit signatures` verifies an installed package that already
carries an attestation. It is not a pre-approval check for a staged tarball.

## Dependency gate

Run `npm audit --omit=dev` in a clean install of the packed tarball, not only in
this checkout. The release rule is:

- **high or critical:** block the release;
- **moderate:** record the count, the dependency path, and whether the vulnerable
  code is reachable from the plugin's loaded entry; accept only with a written
  review date;
- **low or none:** record the result and proceed.

### 1.7.1: OpenCode supplies the plugin SDK

1.7.1 supersedes the staged 1.7.0 build and adds random UUIDs for one-off
sessions. The 1.7.0 tag remains as a record of that build.

OpenCode supplies `@opencode/plugin` when it calls `setup`. A required peer
made npm install the SDK and its dependencies in a clean app. Marking the
peer optional reduced the Linux install from 230 packages to 11 including
the plugin. Both `npm install` and `opencode plugin add` produced clean audits.
The release check rejects a runtime copy of `@opencode/plugin`, compiles a
standalone TypeScript consumer and blocks every high or critical finding.
Before publishing, load the packed plugin in the oldest supported and
current OpenCode CLIs. A standalone import skips activation and cannot
verify that the host supplies the SDK.

### Development checkout

The `glob` and `minimatch` overrides apply only under `@opencode/util`.
Remove them when its direct and nested dependencies resolve to patched
versions. Recheck the lockfile after each SDK upgrade.

The existing checkout override for `tar@8.1.5` has a compatibility problem:
`pacote@21.5.1` expects the tar 7 stream API. A local directory pack failed
with both 8.1.5 and 8.2.3. The supported 7.5.24 passed but had high-severity
advisories. On Linux, file traces of the build and offline suite showed no
reads of the checkout's tar implementation. npm uses its own copy during
installation. Keep the checkout's `pacote` out of packaging and extraction.
Recheck when [pacote supports tar 8](https://github.com/npm/pacote/pull/561),
before adding any installer code, or by 2027-02-28 UTC. Verify both a
directory pack and a clean extraction along with the audit.

### Historical exception through 1.6.0

For those releases, `scripts/audit-tar-exception.mjs` allowed one high finding
in the indirect dependency `tar@7.5.24`. Each advisory ID and severity
must match the 33 reviewed records. Every path in `npm explain tar` must
pass from this package through `@opencode/plugin@2.6.7` and then
`@opencode/util@2.6.7`. The installed locations must match the audit.
Any other high or critical finding blocked release. The old check expires
at the start of 2027-02-28 UTC. Current builds do not use that exception.

### 1.6.0 packed-install review

The candidate's clean install reported 22 moderate packages, one high
(`tar`) and zero critical. npm listed 38 advisories, including an additional
[`glob` directory matching issue](https://github.com/advisories/GHSA-ph72-6qx5-m2gq).
The existing `tar` exception still applies, now enforced as narrowly as
described above using the packed install's audit and `npm explain tar`
evidence. Dependency pins and the review deadline are unchanged.

### 1.5.1 and 1.5.2 packed-install review

On 2026-12-30, `npm audit --omit=dev` in clean installs of both versions
reported 16 moderate packages, one high and zero critical. All 37 advisory
IDs and severities matched the 1.5.0 release audit. npm counts affected packages,
including dependents, and groups multiple advisories under one package.

All three paths below start at `@opencode/plugin@2.6.7` → `@opencode/util@2.6.7`.

| Dependency | Finding | Decision |
|---|---|---|
| `glob@13.0.5` | [Cancellation](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) and [ignore pattern expansion](https://github.com/advisories/GHSA-qxr8-q827-836c) | Moderate. npm offers no fix under the current pins. |
| `minimatch@10.2.5` | [Pattern amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [literal escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4) | Moderate. npm offers no fix under the current pins. |
| `pacote` → `tar@7.5.24`, also via `node-gyp` | High. npm reports a fix available in the consumer install. | Retain the exception. A fix applied to the consumer's lockfile does not change what other users install. |

A Node import trace of the installed provider and TUI loaded `@opencode/plugin`
without loading `@opencode/util`, `glob`, `minimatch` or `tar`. Muse Bridge
doesn't call the utility package's install, extraction or glob functions.
This check covers the plugin entry points only. OpenCode's own plugin
installation and discovery run separately.

Review again if the import paths change or upstream updates the pins.
Repeat the clean install before accepting a fix; repository overrides
do not propagate to consumers. Do not run `npm audit fix --force` during
a release. The [November audit](evidence/2026-11-26-r30-dep.json) records
the earlier decision.

## Publish flow

The workflow uses GitHub OIDC trusted publishing, so no long-lived npm token is
stored. Under O22 A the flow is:

1. CI checks out the release tree, runs the gates, then runs `npm stage publish`.
2. The owner reads the stage ID from `npm stage list --json`.
3. The owner inspects it, downloads it, and compares its digest with the
   release tarball:

   ```bash
   npm stage list --json
   npm stage view <stage-id>
   npm stage download <stage-id>
   # inspect the tarball and compare its sha256 with the release tarball
   ```

4. The owner approves that exact ID with `npm stage approve <stage-id>` and 2FA.
   On npmjs.com the same review and approval are available in the UI.
5. If the stage is wrong, reject it with `npm stage reject <stage-id>` **and
   2FA**. Only an approved stage becomes public.

`npm stage approve` takes a **stage ID**, never a package spec. `npm stage
publish` does not require 2FA; `approve` and `reject` both do. Reject is not an
unattended operation: it prompts for a one-time password, so the owner must be
present. The trusted publisher should be configured as **stage-only**; that
setting is owner-side, not repo-side, and rejects a direct `npm publish` from the
workflow. The workflow does not publish anything until the owner dispatches it.

A newly created trusted-publisher configuration expires if its first successful
publish is not completed within **2 days**. Create the configuration when a
release is ready to stage, not weeks in advance. These are npm-side facts, not
repo-side checks.

The repository is **PUBLIC** (`jondlorenzo/opencode-plugin-muse`), so repository
visibility does not block provenance. Trusted publishing with `id-token: write`
generates it automatically at stage time; do not add `--provenance` to the
workflow. Stage-only is an owner-side setting: the repository can record it and
record that the workflow only calls `npm stage publish`, but CI cannot prove it,
and it is not tested with a direct publish.

Staged publishing requires npm CLI 11.15.0+. The workflow pins `npm@11.19.1`
before `npm ci` so the runner does not depend on the bundled CLI.

A staged package is not a registry version. If it cannot be approved, reject it;
it does not need a rollback.

## GitHub Releases

Every six hours `github-release.yml` checks the public npm `latest` tag.
You can also run it from Actions on `main` after approval. It creates a
GitHub Release only when npm lists SLSA provenance and `gitHead` matches
an existing lightweight version tag on `main` ahead of the last release.
It takes the notes from the tagged changelog's `## x.y.z` section.
Run `bash scripts/github-release.sh` to preview them. The workflow has
no npm publishing credentials and never approves a stage or edits a release.

## Rollback

Never overwrite or unpublish a version users may have installed. Deprecate the
bad version with a message that names the replacement, then publish a patch.
A failed stage can be rejected before approval. A tag or GitHub Release must
name the same commit as the published artifact.

## What not to promise

- No Windows desktop parity. The runner matrix and installer checks are not a
  signed-in desktop.
- No containment behind the bridge. opencode's permission rules are the gate;
  Muse approvals are not a sandbox for bridged calls.
- No per-turn cost ceiling. The provider allowance is the durable limit.
- No offline or air-gapped path.
- No automatic approval surface. `allowAll` plus opencode's rules remains the
  current posture; see [`approval.md`](approval.md).
- No execution of a Muse plugin hook that is approved only in the user's Muse
  config. The private host config carries no such approval; `bun run doctor`
  reports the installed handler and the limitation. A private config that holds
  its own approval is amnestied by `muse plugins update` on 1.4.25, and this
  plugin never creates or updates one.

## Evidence

- [`provenance.md`](provenance.md) — build hash, toolchain, and what the record
  does not prove.
- [`platform-support.md`](platform-support.md) — per-surface platform claims and
  their runs.
- [`claims.md`](claims.md) — the external statements this record depends on.
- [`../CHANGELOG.md`](../CHANGELOG.md) — user-visible changes.

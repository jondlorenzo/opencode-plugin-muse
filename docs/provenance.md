# Provenance record

## What was verified

The base tree recorded below plus patches 1 and 2 reproduces the source
and build output in the npm package `@rasyid_rafi/opencode-muse@0.1.9`.

1. `src/` from the base tree plus patches 1 and 2 is identical to the `src/`
   shipped in the published tarball: 21 files, zero differences.
2. Building that tree with the toolchain below produces a `dist/` identical to
   the published `dist/`: 84 files, zero differences.
3. The two patch files in `evidence/` regenerate the patched files from upstream's.

Commit `8756059` is the comparison point for 0.1.9. Patches 3 through 5
record early Muse Bridge work on containment, context and reasoning
effort. Development continued after those patches. By `v1.5.1`, `src/`
contained 35 additional TypeScript files and changes to all 21 inherited
files. To inspect the changes, run `git diff --stat 8756059 v1.5.1 -- src`.
See [CREDITS.md](../CREDITS.md) for the origins of individual components.

## Canonical build hash

```bash
cd <package> && find dist -type f | sort | xargs sha256sum | sha256sum
```

Published 0.1.9 (base + patches 1-2):

```text
b90a36974cfeaf2957bec91a687546ba850adf5a0dc94d6eb95b60ebb0f040c3
```

84 files, reproduced by `bash scripts/repro.sh` on the tree before patch 3.

Published 1.0.0 (base + patches 1-5):

```text
3fef9808acc1c6b0b1fcbf49b9eaa49fafc58d0c2443395a6389a73b0a350669
```

160 files, built from the committed lockfile with node v24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. The published npm tarball is `1.0.0`, and its provenance attestation names
commit `af503fd`. The GitHub Release `v1.0.0` is immutable and attaches the X9
evidence; `npm audit signatures` verified the installed package's signatures and
attestations.

Round 30 repacked the tarball after moving four unshipped README doc links to
absolute GitHub URLs. The `dist/` hash above is unchanged. Round 31 then changed
the package to ship the built `dist/` entry only; the published tarball is 165 files.
The published `.tgz` SHA-256 is
`35645c2224c2a64d5ef3292739a346cb97dd2b32324e9c4a5b1cc8ce15dc77f2`; the registry
copy has the same raw hash. A fresh `npm pack` from a later docs-only commit
changes the archive because the packaged README or CHANGELOG changed, while
`dist/` stays the same. The published artifact is fixed. Compare the extracted
file list and per-file hashes, not the raw archive header. The published
artifact's normalized content digest is
`54cc6eef776e806b581cfe992b78316c9fded90404231bdee91ed021114757c4`. The old
208-file digest remains in the local archive. Round 33 added the advisory doctor
detail; round 36 fixed the Windows host teardown before the 1.0.0 build. Two
clean builders (E64, branch B1) produced the same `dist/` and the same 165-file
content; the record is
[`evidence/2026-11-24-r36-e64.json`](evidence/2026-11-24-r36-e64.json). The
previous E64 record at
[`evidence/2026-11-26-r33-e64.json`](evidence/2026-11-26-r33-e64.json) covers the
superseded build.

Published 1.1.0 (base + patches 1-5, plus the `/connect` and allowance changes):

```text
3175a42e42e17648dcca6d3456aef351e9aa120d85c1127285690bd2bbe4f42b
```

168 files, built from the committed lockfile with node v24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Those changes add the `/connect` row and the login status built on it,
and make the allowance warning skip a window that has already reset.

Published 2026-11-25 from commit `0f04fbd`, tag `v1.1.0`, through the `publish`
workflow's staged path (run
[45695226723](https://github.com/jondlorenzo/opencode-plugin-muse/actions/runs/45695226723)):

```text
tarball shasum   b4badf06c5248148cd30b1a0ba36a8603013562d
tarball integrity  sha512-2zC6xXHM+bSllQs1mW842CVFzrfreebuHMeUcJVsB+QAm4o//+jj+6I1KRUhCxktBM//bF/yCiFQwHFHnO92kQ==
provenance       https://search.sigstore.dev/?logIndex=4111049771
```

The tarball shasum equals a local `npm pack` of this tree, so the published
artifact is the reproduced build and not a rebuild of it.

Prepared 1.2.0 (base + patches 1-5, the `/connect` and allowance changes, the
1.2.0 fixes, the doctor capability removal, the queued-turn ack, the local title
unwrapping, the price declaration, the queued-reclaim handler, the reseed
follow-up retention, the transcript-renderer rewrite with loss accounting, the
media pipeline, and the `@muse-code/sdk` 1.4.28 / `@opencode/plugin` 2.4.6 pins):

```text
cd20795318b8d13bbbc2ef88ec1225b9bd293fddd24b06d6d39617ce26f802a0
```

212 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Earlier 1.2.0 candidates (`027f9ae1…`, 168 files, SDK 1.4.25 pin, before
the renderer rewrite and pin bump; `0c2af598…`, 212 files, before the
comment-only ponytail markers, which tsc preserves in emit) are not this tree.
Published `1.2.0` from tag `v1.2.0` (commit `e6ab1a8`) with that hash. The
documentation-only `1.2.1` release keeps the same hash.

Prepared 1.3.0 (1.2.1 plus the agent-switch rebuild on the pass lane, the
tool-less one-off placeholder fix, and the lean refactors: boolean delivered
flag, `historyState` snapshot, `recordStep`, duplicate held-flag and
test-only wrapper removals):

```text
91ca1f0b5639f6dd2c4f131287b334bc9e33039e2f76faa76b0704a1af5e7a80
```

212 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Published `1.3.0` from tag `v1.3.0` with that hash.

Prepared 1.3.1 (1.3.0 plus the provider display rename, the
`@opencode/plugin` pin bump to 2.6.7, and the glob/minimatch overrides):

```text
83e0840a2029d9c89a87419a5ff8db461a2dc82ee6c4be61ece3a5baf1a14545
```

212 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Published `1.3.1` from tag `v1.3.1` with that hash.

Prepared 1.3.2 (1.3.1 plus backend-first compaction: Muse soft/hard
thresholds derived from opencode's `compaction.buffer` below its trigger,
`limit.input` reported equal to `limit.context`, pinned provider meta, and
the `compaction-live` survival gate):

```text
a2097c89bce276b2e2bbba25573c2f575341c586a3e94d5f6a77a5184e12da45
```

212 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Published `1.3.2` from tag `v1.3.2` with that hash.

Prepared 1.3.3 (1.3.2 plus the step-cap fix: a tool call handed to a step
that already closed is detected, its turn is closed instead of steering
into a parked turn, and handed-off calls are rejected on close while
queued calls keep their place for the next step):

```text
c14df2da294432781db2e9cabb2286c8e4f2a6c4eb9092f4da6a03bdb56defd0
```

212 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Staging `1.3.3` from tag `v1.3.3` with that hash; public once the owner
approves the stage.

Prepared 1.4.0 (1.3.3 plus attachments completion — video upload, opt-in
audio transcription under `MUSE_AUDIO_TRANSCRIBE=1`, PDF staging with
poppler text when present — the ≥1.4.0 runtime double-load guard, TUI
footer status tokens, the doctor shipped in the package, and the
`@muse-code/sdk` `^1.5.5` pin):

```text
4950646f6b155f9105d5b971ce00634cbb04c860f9f71bd2354fb10add7225f8
```

220 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash. Staging `1.4.0` from tag `v1.4.0` with that hash; public once the owner
approves the stage.

Prepared 1.4.1 (documentation-only over 1.4.0: the supported-version range
statement — opencode ≥2.4.4 and <3.0.0, Muse CLI ≥1.4.14 and <2.0.0 — in
README, `docs/compatibility.md`, and the changelog; no source, `dist/`,
dependency, or lockfile-content change beyond the version field):

```text
4950646f6b155f9105d5b971ce00634cbb04c860f9f71bd2354fb10add7225f8
```

220 files, built from the committed lockfile with node 24.22.1, npm 11.19.1, and
tsc 5.9.3. `bash scripts/repro.sh` compares the rebuilt `dist/` against this
hash for `v1.4.1`.

1.5.0 candidates built from the same lockfile dependency graph change
session replacement, compaction, replay, instruction delivery and bridge
call IDs. Two independent clean builds produced the same 220 files:

```text
4aa37219fad474fddd3a4db6288cacb86396ebf58838dc41c29429cca92dcf4c
```

The 1.5.1 release adds an internal environment helper for Muse processes
and changes allowance warnings and diagnostics. The provider build produces
224 files with the same dependency versions:

```text
0d54493e846cf37ed18f794a00799523193751529958a865055015c81ffdd72d
```

The 1.5.2 Ember 1.1 display name change preserves the `muse` provider ID,
`Muse Agent` provider name and `muse-ember-1.1` model ID. The provider
build still produces 224 files:

```text
15b83280a1e1dd44c803bca1260afdd1c2daf4bf6842dbfa6365ac0b4ee3d391
```

The 1.6.0 provider build contains 224 files. Commit `815e477` changes
Location registration, discovery, idle shutdown and cleanup. `e26c9b1`
reduces history reads and `ad461ce` isolates audio inputs and labels.
`2a39e03` handles early completions and reload cancellation. `0607ba4`
keeps a pending compaction checkpoint across retirement. `0b57da0`
distinguishes discovery and inference hosts in diagnostics. `8470c96`
keeps discovery open while the allowance check finishes or times out.

`5c8296f` waits for Muse to confirm session release. `fc268ee` handles
cancelled utility streams. `e4e71c4` limits startup and model switch
waits and skips resume when logging is off. `98d8726` refreshes changed
tools between turns. `29ceaf4` limits attachment caches and gives each
process its own staged PDF names. `c503335` handles a host exit during
release and cancellation while queued for the same chat. `fd892f9`
corrects the omitted character count for whitespace-only tool results.
`78f787d` updates the planner comment and checks the count against the
marker shown in the transcript.

```text
3946422e76878d3c880209024098ce24c5dd5cd86d1e623e88491fdb2ff17ad8
```

In the staged 1.7.0 build, `82fa717` loads the server module at setup so OpenCode
supplies the plugin SDK. The SDK still defines the plugin and constructs
the provider and model records. The 224-file provider build has this hash:

```text
d8f408ad0d90be49e017addb613f7250ef606a481de35dd5fb58ac803c1cbd91
```

In 1.7.1, `5fc3bc7` switched one-off session IDs to `randomUUID()`.
The 224-file provider build now hashes to:

```text
d14e01c4eafb00bb666be1e7f806ba715917cdcd9b873a9e3defa14ee87eb6f1
```

In 1.7.2, `6b98608` gives each plugin activation its own provider
settings so OpenCode can tell the new model from a cached one whose
session registry has closed. The 224-file provider build hashes to:

```text
1adc5fe55a230fe055b1a541b74725259ff966a74cf0f9f6c8dfa34e9c3f9327
```

In 1.7.3, `0349f36` limits concurrent submissions on each host and
checks buffered tool requests before OpenCode receives them. A watchdog
shutdown now reaches every session on the host. The 228-file provider
build hashes to:

```text
e09b0c17c183755f4edf3cd036bbbf677e72ece7c6ef9e871654544c149fb9f5
```

`bash scripts/repro.sh` checks this hash. The release gate also
builds the doctor, installs the tarball in a clean directory, and runs
the packaged doctor offline under Node with an empty `PATH`.

Historical tree (base + patches 1-5) at `bcfabcb`, earlier record:

```text
d2d50a429436ec085bc1fa107073e0489e2864bad088edd4fe06b2ed608b5867
```

100 files. That hash is kept for the older record; it is not the 1.0.0 artifact
and `repro.sh` does not compare against it.

## Inputs

| Input | Value |
| --- | --- |
| Base commit | `edb5d52f9fa6e9571cc5741bb5f3c996e63996a7` |
| Base source tarball | sha256 `8bdc3f6a3d5c6351abd97db1073dc482da34955d4f7c2e2196aec6b77838cbba` |
| Patch 1 (`events.ts`) | sha256 `2c62813874155637c8bc684ee130f1b9fb238fb8de083ff52f7dc02d9ef443c9` |
| Patch 2 (`session-registry.ts`) | sha256 `f8099ba5be47c5b0e1f7f10d35bfb24a0731f8e9a985202dc7847ef6ceca8616` |
| Patch 3 (containment) | sha256 `8a875580a279a8b963fc1962b9645e7840e0582b7058ac2f228ef33a900a5956` |
| Patch 4 (harness-owned context) | sha256 `d87bb126d265c243620297d4abb03112eecda422d228e1e9040e4caaaffc54d4` |
| Patch 5 (effort, prompt, and rewritten-history boundaries) | sha256 `8283f7f5f9b168230d9085f3cc7834971c7e1d3237ac97f40fc9c545bba74fdd` |
| Toolchain | node v24.22.1, tsc 5.9.3, npm 11.19.1 |
| Published artifact | `1.0.0`, 160 files, hash `3fef9808acc1c6b0b1fcbf49b9eaa49fafc58d0c2443395a6389a73b0a350669` |
| Dependency graph | `package-lock.json`, 275 packages |

`evidence/` holds the raw inputs behind this record. It lives in the repository.
The npm tarball carries `dist/`, README, LICENSE, CREDITS, CHANGELOG, and
package.json; it does not carry `evidence/` or `docs/`. The hashes above are
enough to check the tarball on their own.

The base tarball is not committed; fetch it by commit:

```bash
curl -sL https://codeload.github.com/rasyidrafi/opencode-muse/tar.gz/edb5d52f9fa6e9571cc5741bb5f3c996e63996a7 \
  | sha256sum   # expect 8bdc3f6a…
```

That URL records where the bytes came from. It is not a claim that the account behind it
owns the npm package, and nothing here links to that account as an author; no public
record connects the two. The check that needs no such claim is the first one above,
which compares the base plus patches 1-2 with the `src/` inside the published 0.1.9
tarball from npm.

## The patches

The base tree is 2 files / 23 changed lines ahead of the published 0.1.9 source, and no
public commit carries the published source as-is.

- `src/events.ts`: a fallback message for a session that ends without a reason.
- `src/session-registry.ts`: track a terminal error, emit an `error` part, and set
  `finishReason: {unified: "error"}` rather than returning a silent empty turn.

With those two applied, `src/` matches what users run from 0.1.9.

Patch 3 introduced Muse Bridge's private configuration after the 0.1.9 baseline:

- `src/host-config.ts` (new): writes a private `settings.json` and links `auth.json`
  into it, so `muse serve` starts with `run.toolset` pinned to the bridge, a short
  control prompt in place of Muse's base prompt, and Muse's compaction
  thresholds set low so Muse compacts first.
- `src/plugin.ts`: starts the host with that private `XDG_CONFIG_HOME`; keeps
  `MUSE_PRESET` as an override and `empty` as the fallback when the file cannot be
  written.
- `src/session-registry.ts`: the bridge serves each session's own tool list instead of
  one registry-wide list, and cancelling a step parked on a tool call rejects the call
  and interrupts the native turn.
- `src/language-model.ts`, `src/index.ts`: pass the step's tools through and export the
  new module.

Patch 4 moved more of the model's context management into OpenCode:

- `src/host-config.ts`: turns Muse's skills, observer reminders, workflow triggers,
  context-usage message, context slimming, and foreign personal skills off, using the
  same settings keys as pi-muse-subscription. Skill enumeration runs
  `muse skills list --json`; any failure omits the map and leaves the control prompt as
  the fallback.
- `src/effort.ts`, `src/language-model.ts`, `src/plugin.ts`, `src/contract/adapter.ts`,
  `src/session.ts`: carries `request.model.variant` in a request header, resolves it to
  Muse's closed effort vocabulary, and sends it as `turn/start.reasoningEffort` (and
  `turn/steer`).
- `src/meta.ts`, `src/plugin.ts`: answers opencode's `title` and `compaction` hooks
  locally. Titles are 72-codepoint derivations of the first user message; compaction is
  a deterministic transcript digest, so neither spends a Muse turn.
- `src/fingerprint.ts`, `src/session-registry.ts`, `src/language-model.ts`: fingerprints
  the visible user/assistant transcript, persists it per opencode session, and
  classifies a prompt as `same`, `compacted`, or `diverged`. A rewrite recycles the
  native session and reseeds; fork-at-boundary was still deferred in this patch.
- `src/session.ts`: bridge sessions default to `approvalMode: "allowAll"`, because
  opencode's permission evaluation is the only fence and a second Muse prompt would
  double-ask.

Patch 5 finishes the boundaries left open by patch 4:

- `src/effort.ts`: `"default"` omits `reasoningEffort` instead of guessing the
  catalog default; a known tier the model does not offer now fails closed instead of
  falling to its lowest tier; the unused catalog default field is gone.
- `src/language-model.ts`: a primary request with no bridge tools fails with an
  actionable error before `session/start`, because Muse's `run.toolset` wildcard
  cannot resolve zero tools. A `diverged` or `compacted` transcript still retires the
  native session and reseeds from the full prompt.
- `src/session.ts`, `src/adapter.ts`, `src/session-registry.ts`: carries
  `museAgent` + `museInstructions` as `SessionConfig.developerPrompt` on start and
  resume, so the first user turn is not prefixed.
- `src/host-config.ts`, `src/plugin.ts`: reports whether skill enumeration was
  enumerated, empty, or failed, and warns when the control prompt is the only
  remaining skill fence.

The containment behavior was measured on Muse CLI 1.4.23 before it was written:
`run.toolset` is honoured only from `settings.json`, `-c run.toolset=…` and `[]` are
ignored, and `preset: "empty"` leaves the user's own Muse MCP servers live. The
experiment rows are in `scratch/toolset-results.md`, which is not committed.

Patch 5's live probes used the same CLI. `config.developerPrompt` was accepted on
`session/start` and `session/resume`, and the model followed it on start.
Whether a resume replaces the stored prompt — and the agent-switch semantics
that follow from it — was measured separately on 2026-12-22; see
`evidence/measurements.md`. A native
`session/fork` at a completed turn could be made to work by leaving the fresh child
(`stop: true`) and resuming it with the source's `config`, but the token measurement in
`evidence/measurements.md` showed 2.4x the fresh input and 1.9x the total input of a
reseed in all five production-shaped reps, and 2.7x / 1.9x in a tool-call workload.
The fork path was removed; rewritten histories reseed.

## Conformance audit, 2026-11-22

One run, not a gate: `check:offline` does not include it and no workflow runs it.

`bun test test/conformance.test.ts` against a real `muse serve` (Muse Code 1.4.25):
1 passed, 0 failed, 3 expect calls, 11.5 s. The shared driver provides only
`startSimpleTurn`, so the scenarios that were recorded:

| Scenario | Result |
|---|---|
| capabilities shape | passed |
| open session | passed |
| simple turn | passed |
| close | passed |
| interrupt turn | skipped — the driver has no `startLongTurn` |
| approval request | skipped — the driver has no `startApprovalTurn` |
| tool bridge | skipped — no bridge was passed to the runner |

The intended step was a replay of the vendor transcript corpus under
`schema/msp/`. That corpus is not in this tree, and the published
`@muse-code/sdk@1.4.24` ships only `dist/src` (`files` in its manifest; no
schemas, fixtures, or transcripts). It does exist in the SDK's source repository:
`schema/msp/transcripts/<scenario>/transcript.ndjson` under
`meta-models/muse-code-sdk` at commit `fbce769ccb75ab971d00e01a00fe076de4c773fc`
(HTTP 200 for `schema/msp/msp.d.ts` and for
`goal-set-round-trip/transcript.ndjson` on 2026-11-22). The CLI exports the wire
schema (`muse schema generate-json-schema`) and can export a user's own session
(`muse export`), but exposes no transcript corpus. So the replay
was not run: what ran is scaffolding for that input — the harness conformance suite
exercises the adapter's own contract against a real host, which a replay harness
would reuse, but it is not transcript parity and is not recorded as such.

## What this does not prove

- **Two clean builders, one machine.** E64 rebuilt the release tree twice with separate
  HOME, cache, and temporary directories and got identical output, but both builders
  used the same machine and toolchain. This is locally reproducible, not an
  independent rebuild on another machine.
- **Nothing about source authorship.** The build hash shows the artifact corresponds
  to this source. It says nothing about whether the source is safe, and nothing about
  who wrote upstream's code. Upstream has no verified npm-to-GitHub identity link.
- **Nothing about dependencies.** Reproducibility does not address dependency,
  distribution, or install-time threats. `postinstall` scripts in the dependency tree
  run regardless of whether the build is reproducible.
- **Not a security audit.** A review of 0.1.9 found no exfiltration, no filesystem
  writes, no dynamic evaluation, and only loopback network use, but that is a reading
  of the code at one moment, not a guarantee.

# Implementation plan: Muse in OpenCode

Status: **Phase 0 spikes complete. Phase 1/2 executed 2026-12-28 (see
"Execution record" below). Phase 3 verification executed 2026-12-29 (see the
Phase 3 addendum at the end); the 1.4.0 release is committed from this tree
and its npm stage publish awaits the owner's 2FA approval.** Evidence lives in
`/tmp/opencode/muse-spikes/` (protocol in `PROTOCOL.md`, per-spike
`results-e*.json`); this document is the durable record.

## Execution record (2026-12-28)

Decisions taken and shipped in the working tree (all gate-checked):

- **E0 matrix:** upgrade to the installed pair — opencode 2.6.7 / Muse CLI
  1.5.5, `@muse-code/sdk` `^1.5.5`; graded strict-host (only a
  declared-breaking schema, a missing fingerprint, or a withheld bridge
  refuses; routine drift warns). Tested-pair badges/docs updated.
- **E1 PDFs:** branches 2+3 together — stage read-only into
  `.opencode-muse-uploads/` and prewarm plugin-side `pdftotext` extraction
  (100k-char cap, staged path still named); without poppler the staged-path
  pointer stands. Doctor gained a `pdf-text` row (PATH inspection only).
- **E2 audio:** adopted with a 120 s plugin-side deadline, contributor mode
  forced off for the subprocess, content-hash cache so renders stay
  deterministic.
- **E3 video:** adopted — chunked `media/upload` (64 KiB chunks, receipt
  uploadId verified) inside the product session machinery, mp4/mov ≤64 MiB.
- **E4 footer:** adopted — append-only `prompt.footer.status` token
  (`lane:contributor`, `allowance NN%`), blank in a normal session.
- Doctor ships in the package as `opencode-plugin-muse-doctor`.

Not changed, by decision: native-history default flip (E6 measurement not
run; `MUSE_NATIVE_HISTORY` stays opt-in) and Windows live smoke (doctor
platform row + PDF PATH handling only).

## The gate (non-negotiable, applied to every path and feature)

> "my priority is subscription + opencode authority + credential safety.
> anything else we do must be conditional on that"

Operationalised as three simultaneous requirements. Failing any one rejects
the path outright; there is no trading a gate failure against other merits.

1. **Subscription (S)** — billing/identity only through the signed-in `muse`
   CLI. No API-key, minted-key, or per-token lane.
2. **OpenCode authority (A)** — OpenCode executes every tool and owns
   permissions, transcript, and history. Muse's native tools/subagents/skills
   stay off; the bridged toolset is pinned to `mcp__opencode__*`.
3. **Credential safety (C)** — no credential ever reaches the plugin or
   OpenCode. `muse serve` holds the sign-in; OpenCode's key for this provider
   is a placeholder. Reading auth state or minting keys fails by definition.

Preserved invariants: contributor mode forced off on the bridged host;
settings the MSP cannot carry are reported, never silently approximated.

## Market question: is there a better adapter?

No — **under the gate**, the current architecture is the only survivor of the
path analysis below. Several alternatives are better products in absolute
terms, but each fails at least one gate leg. If the gate ever changes, the
verdicts change with it (noted per path).

## Paths considered

`S` subscription, `A` OpenCode authority, `C` credential safety.

### A. MSP via `muse serve`, OpenCode-tools-only (current plugin) — KEEP as spine

The plugin spawns `muse serve --contributor-mode=off`, speaks MSP, and bridges
every tool call back to OpenCode's MCP toolset (`mcp__opencode__*`). Passes
S+A+C. Costs: protocol surface is Meta-internal (schema drift managed by the
fingerprint check + strict-host refusal on unknown CLI versions), and any
capability must come through MSP. This is the architecture everything below
was judged against.

### B. MSP with Muse-native loop (Muse tools/subagents/skills on) — REJECT (fails A)

Letting the Muse host execute its own tools makes Muse — not OpenCode — the
actor: permissions, transcript, and history split across two owners. Fails the
authority leg even though subscription and credentials are fine.

### C. Dual backend (native mode as a flag beside bridged mode) — REJECT (fails A)

Same failure as B, plus a standing temptation: a flag-gated native lane will
be used, debugged against, and eventually defaulted. The gate is about what
the product *is*, not what its default is.

### D. Minted-key direct API (plugin obtains a Meta API key) — REJECT (fails S, C)

Breaks subscription billing and puts a real credential in play. The upstream
authors themselves document revoke/attestation-403 risk for minted keys.
Non-starter under this gate regardless of technical elegance.

### E. BYOK via OpenCode's built-in `meta` provider — REJECT as a feature (fails S)

The best BYOK product: zero adapter code, first-party provider. But it is
per-token billing through an API key, which is exactly what the subscription
leg forbids. Correct disposition: documentation pointer ("if you ever drop
the subscription requirement, use this"), never shipped code in this plugin.
This path wins outright the moment the gate's S leg is dropped.

### F. ACP shim (translate MSP ↔ Agent Client Protocol) — REJECT (fails A in spirit, adds nothing)

An extra translation layer whose only effect is to re-open design questions
A already settled (who executes tools), while adding a second protocol's
drift surface. No gate leg improves.

### G. OpenAI-compatible proxy in front of `muse serve` — REJECT (fails A)

Same objection as F, worse: a compat proxy presents Muse as an OpenAI model,
which invites OpenCode native provider machinery (including its own key
handling and tool loop assumptions) around the bridge's carefully pinned
toolset.

### H. muse.ai web/cookie integration — REJECT (fails S, C)

Scraping or cookie-authenticating against the web product: credential-bearing,
ToS-fragile, and not the CLI subscription lane.

### I. Multi-account support — DEFERRED (gate-compatible only in one form)

Multiple signed-in `muse` identities are compatible with the gate **only** via
isolated official-CLI config directories (one `muse serve` per identity,
plugin selects the dir). Anything involving credential copying or key storage
fails C. Dormant until there is a concrete user need; the isolated-dir form
is the only acceptable shape when revived.

### J. No-change baseline

Keep 1.3.3 as-is. Always available; Phase 0 exists to price the alternatives
honestly before spending on them.

## Features judged under the gate (spiked in Phase 0)

| Feature | Path | Gate | Spike | Verdict |
|---|---|---|---|---|
| Version support matrix | A | — | E0 | Pass w/ caveats; pin-vs-upgrade decision to user |
| PDF/document staging | A | A+C ok if plugin-side | E1 | **Decline as designed** (3 branches to user) |
| Audio transcription | A | conditional | E2 | Adopt-conditional (plugin-side timeout) |
| Video input | A (`media/upload`) | A+C ok | E3 | **Adopt** (Phase-2 candidate) |
| TUI footer status | A | — | E4 | **Adopt** |

## Phase 0 protocol (pre-registered before running)

Full text: `/tmp/opencode/muse-spikes/PROTOCOL.md`. Rules were fixed before
any experiment ran; verdicts below are against those rules, not retrofitted.
All work in scratch (`/tmp/opencode/muse-spikes/`), synthetic canaries only,
no credential reads, no global config changes.

## Results

### E0 — Baseline health: PASS with caveats

- `bun run check:offline`: **832 pass / 0 fail**, 18,576 expects, 56 files.
- `bun run doctor`: all checks ok (warnings noted).
- Live turns through installed pair (Muse 1.5.5 / OpenCode 2.6.7), i.e. newer
  than the tested pins (SDK 1.4.28 / OpenCode 2.4.6): greeting canary ✓,
  read+count via OpenCode Read tool ✓ (answer `5`), session-resume recall ✓.
- Caveat: `MUSE_STRICT_HOST=1` refuses the newer host CLI by design.
- **Decision enabled:** continue spikes on the installed pair. Still owed:
  the support-matrix decision — stay on tested pins, or retest/upgrade pins
  to 1.5.5/2.6.7 (with strict-host posture decided alongside).

### E1 — PDF staging via OpenCode `read`: FAIL as designed (pre-registered branch)

Protocol: 12 handcrafted PDFs (4 classes × 3: text, mixed, scanned-image,
decoy-bearing) staged read-only; success criterion fixed in advance was the
model acquiring content **through the `read` tool**.

- Pre-check: OpenCode `read` on a PDF returns only
  `PDF read successfully: <path> [application/pdf]` (84 chars, no content).
  Per protocol this branch fires immediately: staging-as-designed is declined.
- Empirically, the model improvised in 12/12 trials: shell `pdftotext`, or
  `pdftoppm` render → image `read` (vision path). All 12 canaries correct,
  0 decoys taken. This is **not** a pass for staging-as-designed — the
  acquisition path differs from the pre-registered criterion, and depends on
  poppler-utils existing on the user's machine plus extra permission prompts.

**Decision enabled (user picks one):**
1. Decline PDF staging entirely; or
2. Ship staging that openly depends on model shell improvisation (fragile,
   environment-dependent — populate the docs with the poppler prerequisite); or
3. Design plugin-side deterministic extraction (new design, needs its own
   spike before adoption).

### E2 — Audio via `muse voice transcribe`: ADOPT-CONDITIONAL

8 clips (3 piper TTS speech, silence, noise, tones, corrupt, 120s noise) + m4a.

- Speech: exit 0 in ~2s. Raw word-match 0.80/1.00/0.75 is a tokenization
  artifact ("seven thirty"→`7.30`, "twelve percent"→`12%`); transcripts are
  semantically exact (1.00/1.00/1.00 under number-aware scoring).
- Silence/noise/tones: exit 7, stderr `error: no words heard: voice session
  closed before final transcript` — a defined, mappable outcome ✓.
- Corrupt file: exit 3 in 0.1s (ffmpeg error) ✓. m4a works ✓.
- 120s clip: terminates at ~117s (≈ clip length; it streams, it does not
  hang). External timeout-kill verified clean (10s probe). But the CLI
  exposes **no timeout flag** — a plugin-side subprocess timeout is mandatory.
- Contributor lane: `muse voice transcribe` has no contributor flag;
  `MUSE_CONTRIBUTOR_MODE=off` produced identical output (lane not externally
  provable), and the global setting is already
  `contributor_mode_enabled: false`. Adoption condition: plugin sets the env
  kill-switch **and** enforces its own timeout; residual unverifiability is
  accepted explicitly, not discovered later.

**Decision enabled:** adopt audio attachment → transcript stub, conditional
on plugin-side timeout (value is a product choice: clip-length-proportional
processing means the cap trades turnaround against hang safety).

### E3 — Video via MSP `media/upload`: PASS → ADOPT

The pinned SDK exposes the full path: `media/upload` in the `MspMethod`
union, `MediaUploadParams` (chunked base64, client-minted `uploadId`,
per-chunk `commandId`, `video/mp4|quicktime`), and a `video` turn-input part
requiring the upload receipt. Repo src had zero usage.

Live attempt (scratch script `spike-e3b.ts`, host spawned contributor-off):
232,513-byte canary clip in 4×64KiB chunks → **4/4 receipts echoing the
uploadId**; `turn/start` accepted (`startedNewTurn`); agent final answer was
exactly the on-screen canary `E3CANARY7741`.

Caveat: in this bare-session script, routed notifications did not reach a
registered sink (result retrieved via `session/read` polling). Product
sessions demonstrably route notifications through the plugin's existing
session machinery (E0 live turns), so integration must go through that
machinery — not the bare pattern.

**Decision enabled:** video is a Phase-2 candidate: plugin chunks + uploads
via `media/upload`, attaches receipt to the turn part. Gate-clean (A+C;
subscription lane unchanged).

### E4 — TUI footer status slot: PASS → ADOPT

`prompt.footer.status` exists in the installed `@opencode/plugin` 2.6.7
types and docs ("appear after health indicators, before the version").
Throwaway TUI package in an isolated config dir (user config untouched),
registered via `cli.json`, marker `E4FOOTEROK`:

- Exactly **one** marker instance: home prompt footer at 5s, session prompt
  footer at ~11s and ~21s, inline in the footer row.
- Clean removal: with the plugin unregistered, marker count 0 in home and
  session captures.

**Decision enabled:** adopt a persistent footer status (e.g. bridged-model /
allowance state) via `append: "prompt.footer.status"`. Note the current
plugin's TUI part deliberately avoids solid-js imports; JSX slot rendering
may require revisiting that posture.

## Decisions owed by the user (reassessment agenda)

1. **E0 support matrix:** stay on tested pins (SDK 1.4.28 / OpenCode 2.4.6)
   or upgrade/re-test against installed 1.5.5 / 2.6.7? Strict-host posture?
2. **E1 PDFs:** decline / rely on improvisation / spike plugin-side extraction?
3. **E2 audio:** accept adopt-conditional? Choose the plugin-side timeout.
4. **E3 video:** promote to Phase-2 candidate now, or bank the finding?
5. **E4 footer:** adopt persistent footer status? What state should it show?

## Conditional Phase 1/2 sketch (NOT authorized, for pricing only)

- **Phase 1 (hardening):** whichever E0 matrix is chosen — pin updates,
  strict-host semantics, `test:offline` list maintenance for any new tests.
- **Phase 2 (features, each gated individually):** video upload
  (`media/upload` chunking in the adapter's attachment path), audio stub
  (subprocess + timeout + env kill-switch), footer status (TUI part slot).
  PDF only under E1 branch 3, after its own spike.

## Risks and honesty notes

- E1's 12/12 improvisation success must not be misread as a staging pass;
  the pre-registered criterion was `read`-tool content acquisition, which
  the platform does not provide for PDFs.
- E2's contributor-off enforcement for the transcribe subprocess rests on
  global setting + env, not on any externally observable signal.
- E3's empty notification sink in bare sessions is unexplained; product
  integration must reuse existing session machinery and re-verify there.
- Version drift (installed 1.5.5/2.6.7 vs tested 1.4.28/2.4.6) is real and
  currently papered over by non-strict host mode; E0 shows it works, not
  that it is supported.

## Phase 3 addendum (2026-12-29): verification subset & release

Executed against the installed pair (opencode 2.6.7, Muse CLI 1.5.5,
poppler present). Raw probe outputs are machine-local under
`/tmp/opencode/muse-phase3/`; this section is the durable summary. The E0
support matrix is recorded as the graded schema-gate table in
`docs/compatibility.md` (checked pairs plus strict-host semantics),
superseding the spike-era state/shape counts in the spike protocol.

Release gates, in order: `tsc -p tsconfig.test.json` clean; the full offline
suite at **882 pass / 0 fail / 18,712 expects across 59 files** (including
`test/double-load.test.ts`, added to `test:offline`); claims and docs checks
green (`claims:check`, `check:docs`, strict claims 27/27).

### (a) `usage/read` wire probe — shape, freshness, absent

Standalone host (`MuseHost.spawn`, contributor mode off), no OpenCode
involved:

- **Absent (fresh host, before any turn):** `usage/read` returned an empty
  object `{}`. `parseAllowance` narrows that to null and the plugin stays
  silent — the correct behaviour for a host that has observed nothing yet.
- **Absent method:** a request for `usage/nonexistent-probe` was rejected
  (`MspError: method not found`), i.e. an older host without the method
  fails as an ordinary rejected request the plugin already tolerates.
- **Shape (after one minimal live turn):** the result was
  `{usage: {observedAtMs, tier, weekly, window}}`; window keys
  `resetsAtMs`, `usedPercent`, `windowDurationMins`; weekly keys
  `resetsAtMs`, `usedPercent`. The plugin reads only the fields in
  `src/allowance.ts` and ignores the rest. Percent and tier values are
  deliberately not recorded here.
- **Freshness at read time:** observation age ~114 s, window reset ~2120 s
  ahead, window not expired, no warning at the 90% threshold. (Turn
  completion itself was not directly observed; the populated usage reading
  is the recorded fact.) Absent/null payload narrowing is also covered by
  `test/allowance.test.ts` in the offline suite.

### (b) Audio: 24-clip run through the shipped path

All 24 files went through `transcribeAudioAttachment` with the opt-in
forced on (the 14 pre-existing E2 clips plus 10 generated: six piper
speech clips and four ffmpeg format conversions). Results:

- **13 transcripts** (speech1 wav/m4a, speech2, speech3, speech4
  wav/mp3/ogg/flac/m4a, speech5–speech9). Word match against the piper
  reference text: 1.0 on 10 of 13, and 0.67–0.8 on the rest — the sub-1.0
  cases are number formatting ("7.30", "47", "12%") and one misheard word,
  the same caveat as E2.
- **7 no-words** (silence, noise, tones, and the silent flac/mp3/ogg/webm
  variants) — the exit-7 class, surfaced as the no-words notice.
- **1 corrupt** file: failure notice in 0.08 s, no crash.
- **1 deadline-killed:** the 120 s clip under a 15 s deadline override
  produced the "did not finish within 15s" notice, proving the kill path
  without spending the product 120 s deadline.
- **1 unsupported:** `sil.opus` (`audio/opus` is not in the plugin's
  extension map) returned no notice, so the omission stub stands.
- **Opt-in-off arm:** with transcription disabled the notice came back
  immediately (no subprocess ran) and named `MUSE_AUDIO_TRANSCRIBE=1`.

Audio stays opt-in by default regardless of this run.

### (c) PDFs: deterministic arms over the E1 set

The same 12 E1 PDFs (native/multi/scanned/table ×3), driven through
`prewarmPdfAttachments` + `stagePdfAttachment` in a scratch workspace:

- **Poppler arm:** native, multi, and table classes (9/9) carried the
  extracted-text block with the canary present in the turn text. Scanned
  class (3/3) was pointer-only — image-only pages have no text layer, as
  expected; the staged path still stands for file-tool/vision reading.
- **No-extractor arm** (extractor command pointed at a nonexistent binary
  through the options seam): 12/12 staged pointer-only, zero extracted
  text — deterministic degradation, identical on every machine.

Against live E1: the model improvised `pdftotext`/`pdftoppm` through shell
and vision for 12/12, which was explicitly not a staging pass. The plugin
path now covers the text classes deterministically with no permission
prompts; the scanned class depends on the model's file tools exactly as it
did in E1.

### (d) Footer: live TUI capture attempted, deferred

An isolated tmux TUI (isolated XDG dirs, product plugin from this tree,
`MUSE_CONTRIBUTOR_MODE=1` to force the `lane:contributor` token) was
attempted but not captured: opencode 2.6.7's managed background service
refused to start because its configured port is already held by the user's
running service, and repointing it would mutate the user's service config —
not done unattended. Fallback evidence: `test/tui-notice.test.ts` covers
`footerStatusText` (lane token, allowance token, blank in a normal
session) and is green in the offline suite, and the E4 spike proved the
`prompt.footer.status` append mechanism on a throwaway package. A live
capture of the product footer remains owed to an interactive session.

### (e) E6 native-history at n=12/arm — cost recorded, not run

Not run in this release step. Cost and feasibility, from
`bench/prereg/native-history.md` and `scripts/native-history-server.zsh`:

- Each session needs its own isolated `opencode serve` (ready window 60 s),
  seed turns up to the compaction buffer (90%, keep 400 tokens), a manual
  `/compact`, and a probe turn — so n=12/arm is 24 isolated servers and
  24 multi-turn live sessions against the subscription lane, on the order
  of hours of wall-clock plus real quota, unattended.
- The gate harness (`scripts/native-history-gate.zsh`) is not tracked in
  `scripts/` (only the server and analyzer are); a rerun first needs the
  harness restored and revalidated with a pilot.
- The frozen confirmatory run was on opencode 2.3.2 / Muse 1.4.24
  (Gate A: old arm vault 0/5 reseeding 5/5, new arm 5/5 without reseed;
  Gate B: 0 failures in 29, 95% one-sided upper bound 9.81%). By the
  prereg's own rule, any change after the confirmatory turn is a new
  study — a rerun on 2.6.7/1.5.5 needs a fresh freeze, not an ad-hoc run.

`MUSE_NATIVE_HISTORY` stays opt-in, as does audio transcription.

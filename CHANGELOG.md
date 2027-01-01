# Changelog

## 1.7.3

- Muse Bridge now queues bursts of session opens, closes and turn starts
  on each Muse host. Interrupts and approval replies can go through while
  other requests wait. Existing Muse capacity settings still apply.
- Cancelling a request during attachment preparation or while it waits
  in the queue prevents the turn from starting. The bridge also drops
  buffered tool calls if the request was cancelled, the session ended
  or the tool definition changed before delivery.
- If Muse may have accepted a request but the reply was lost, the bridge
  warns you to check the result before trying again.
- When the watchdog shuts down a stalled host, other sessions on that
  host now report the failure. If Muse cannot confirm that it released
  a session, the log explains how to reopen it safely.

## 1.7.2

- Updating Muse Bridge in a running OpenCode server could leave Ember
  subagents failing with `Muse Location disposed`. New requests now use
  the replacement plugin’s session registry.

## 1.7.1

- Muse Bridge now uses the plugin SDK that OpenCode supplies at startup.
  A clean npm install on Linux dropped from 230 packages to 11. Existing
  OpenCode configurations keep working without changes.
- If you call the server plugin's `setup()` yourself outside OpenCode,
  provide `@opencode/plugin@^2.4.4`. You can still import both entry points
  and run the doctor without installing the SDK.
- One-off requests, such as titles and summaries, now use a random UUID
  for each session ID.

## 1.6.0

- Opening a second directory in one OpenCode server now registers Muse
  there too. Utility requests use the directory that opened the plugin.
- Model discovery releases its host. A Muse request starts the inference
  host, which closes after ten idle minutes. With session logging enabled,
  the next request tries to resume the same conversation. Thanks to
  [kosciak9](https://github.com/kosciak9/wave-os/pull/322) for tracing idle
  CPU use and testing the timeout downstream.
- Reloads clean up the departing directory's private configuration and
  staged PDFs. Simultaneous audio transcriptions use separate files.
- When you change a tool or its arguments, Muse picks up the change on
  the next user turn once outstanding calls finish. With logging enabled,
  the bridge waits for Muse to release the session before resuming it.
- Cancelling a title or summary stops the request. Startup and model
  changes now have time limits. If resume fails, the bridge starts over
  only when Muse reports a missing session. With logging off, the bridge
  sends the conversation again whenever it opens a replacement session.
- The bridge keeps up to 32 PDF extraction results and 32 audio notices
  across requests. Separate OpenCode processes can stage the same PDF
  without deleting each other's copies.
- Routine follow-ups skip a scan of the usage ledger. Startup reads each
  session record's modification time once when sorting the history.

## 1.5.2

- The model picker shows **Muse Ember 1.1** under **Muse Agent**.
  Existing `muse/muse-ember-1.1` settings keep working.
- The setup guide shows how to use Ember for `general` and `explore`
  while keeping your main model, and how to choose automatic updates
  or an exact version.
- The comparison guide covers sign-in and tool execution across six
  integrations. The credits distinguish inherited code from features
  developed in Muse Bridge and include both upstream MIT notices.

## 1.5.1

- Muse Bridge removes `META_API_KEY` from the environment of every Muse
  process it starts. Earlier versions could pass a key to `muse serve`,
  where it takes precedence over a subscription login. Other applications
  keep their environment. If you relied on a key, sign in with `muse login`.
- The packaged doctor runs on Node 22 or newer without Bun. It shows
  weekly and rolling usage separately. If a fresh host has no reading,
  the online doctor checks `muse usage --json`. It also recognizes an npm
  installation without suggesting that you configure the `npx` cache path.
- When Muse omits the rolling allowance reset time, the plugin now warns
  once per process. The footer clears that warning after five minutes.
- The setup guide explains Contributor mode and credits upstream for the
  original OpenCode tool bridge and its defaults.

## 1.5.0

### Changed

- Rewinds and other intentional history replacements start a fresh Muse
  session. Ordinary restarts can still resume matching history.
- Compaction keeps tool names, IDs and outcomes across OpenCode message
  formats. Repeated checkpoints preserve more of the original request and
  later corrections. Large replays shorten older observations before
  dropping whole turns.
- The provider forwards OpenCode's effective system instructions, including
  model-specific guidance. Agent changes clear superseded native prompts.
- Tool calls retain their unique bridge IDs across session replacements.
  A late result can no longer match a new call by a reused counter.
- A confirmed no-op, failed or cancelled compaction without evidence of a
  history change no longer triggers a rebuild.

## 1.4.1

### Changed

- Supported versions are stated by most-recent major version, floored
  where the cumulative 50% mark falls within that major — opencode
  ≥ 2.4.4 and < 3.0.0 (50% of 2.x GitHub binary-release downloads),
  Muse Code CLI ≥ 1.4.14 and < 2.0.0 (no per-version usage counts are
  published, so the mark is cumulative days-as-latest; see
  `docs/compatibility.md`) — instead of the single tested pair. The
  2.6.7 / 1.5.5 pair remains the latest fully verified pair, and the
  range floors and interior points were live-checked across both
  surfaces on 2026-12-29. Runtime behavior is unchanged: drift outside
  the tested pair was already advisory, and strict mode already refuses
  only a declared-breaking schema, a missing fingerprint, or a withheld
  bridge.

## 1.4.0

### Added

- Video attachments (mp4 and mov, up to 64 MiB) are uploaded to the Muse
  host in chunks and handed to the turn; larger or other file types keep the
  existing omission stub.
- Audio attachments (up to 64 MiB) are transcribed by the signed-in CLI's
  `voice transcribe` under a 120 s deadline, and the transcript rides the
  turn as text — only with `MUSE_AUDIO_TRANSCRIBE=1`. Transcription stays
  opt-in (`1`, `true`, or `on`): attaching a clip is not consent to spend a
  subprocess, and without the opt-in no subprocess runs and the turn names
  the clip with the opt-in instructions instead. Transcription runs off the
  event loop as a subprocess with contributor mode forced off; results are
  cached by content hash so every render of a prompt says the same thing.
- PDFs (up to 64 MiB) still stage read-only into
  `.opencode-muse-uploads/` with the path named in the turn, and when
  poppler's `pdftotext` is on PATH the extracted text (bounded, with an
  explicit truncation note past the cap) rides the turn too. Without
  poppler the staged-path notice stands unchanged. `bun run doctor` gains
  a `pdf-text` row that locates the binary by PATH inspection only.
- The doctor ships in the package: `opencode-plugin-muse-doctor` (usable
  via `npx --package=@jonathand34/opencode-plugin-muse -- opencode-plugin-muse-doctor`)
  runs the compiled doctor under bun and says so plainly when bun is absent.
- The TUI footer carries one short token for state opencode does not show:
  `lane:contributor` while contributor routing is on, and `allowance NN%`
  while an allowance warning is pending.

### Changed

- The `@muse-code/sdk` pin moves from 1.4.28 to `^1.5.5`; the tested pair is
  now opencode 2.6.7 with Muse CLI 1.5.5.

### Fixed

- Rendered prompts are deterministic around async attachment preparation:
  audio transcription and PDF extraction prewarm before the turn starts,
  so transcript rendering never depends on subprocess timing.
- A double plugin load no longer masks the first copy's refusal: a runtime
  guard claims activation process-wide, a duplicate load waits for and
  mirrors the first copy's outcome — active suppresses the second
  registration, a refusal is mirrored (re-thrown) instead of starting
  unguarded, briefly (2 s) so a genuine retry may claim. The guard binds
  only copies that carry it (≥1.4.0); a pre-guard copy cannot be suppressed
  from outside, so the doctor's duplicate-entry warning remains the
  config-level half of the defence.

## 1.3.3

### Fixed

- A tool call handed to a step that already closed no longer parks the
  native turn forever: the next step detects the unresolved handed-off call,
  closes the turn instead of steering into it, and the handed-off calls are
  rejected on close. Calls still queued for the next step are untouched.

## 1.3.2

### Changed

- Muse's backend now compacts first: its soft/hard thresholds derive from
  opencode's `compaction.buffer` (80% of its trigger fraction, capped at 0.5;
  fallback 0.08/0.10), leaving opencode's digest as the emergency fallback
  above them. On identical planted-fact sessions the backend summary recalled
  12/12 checklist items where opencode's digest recalled 0/12 through both its
  manual and automatic triggers; `test/compaction-live.test.ts` is the
  regression gate.
- Models now report `limit.input` equal to their context limit alongside the
  existing `limit.context` and `limit.output`.

## 1.3.1

### Fixed

- The provider now displays as "Muse Agent" instead of "Muse Code", matching
  the existing Muse Agent integration name. The provider id (`muse`), exports,
  and `MUSE_*` variables are unchanged.

### Changed

- The `@opencode/plugin` pin is bumped from 2.4.6 to 2.6.7.
- npm overrides pin patched `glob` (14.0.9) and `minimatch` (11.0.22) over the
  versions `@opencode/util` still pins upstream (anomalyco/opencode#63160
  pending). Overrides apply when this package is the install root; they will
  be removed once upstream ships fixed pins.

## 1.3.0

### Fixed

- Agent switches now take effect on the verified developer-prompt lane. Switching
  from Plan to Build mid-session rebuilds the native session under the new agent
  prompt and reseeds it, instead of leaving the held Plan prompt in force; the
  Plan-mode revocation OpenCode sends just before the switch turn is no longer
  dropped.
- Tool-less turns (the developer-prompt probe and utility prompts) no longer fail
  with `unknown tool mcp__opencode__*`: the wildcard toolset cannot resolve an
  empty bridge, so one inert placeholder tool is registered and every call to it
  is refused.

Internal refactors otherwise: the persisted preamble hash is now a single
delivered flag, and history-state assembly and step persistence moved behind the
session/registry interfaces. No export, provider id, or `MUSE_*` variable changes.

## 1.2.1

Documentation-only patch. No source, `dist/`, dependency, or export changes; the
`.`, `./tui`, provider id, `MUSE_*` variables, and model behaviour are the same as
`1.2.0`.

- The repository and homepage links now point to
  `github.com/jondlorenzo/opencode-plugin-muse`; the npm page no longer links to
  the deleted `jond34` account.
- The install and config pins name `1.2.1`.

## 1.2.0

### Fixed

- A replay never drops the system message. It is rendered first, whole, and is
  not counted against the replay budget; the cap governs replayable history.
  Previously a long final question could evict the instructions that govern the
  turn.
- `toolBlocks` and the harness note describe the transcript that was sent, not
  the one assembled before the cap. A capped replay with no surviving tool block
  no longer claims that authoritative results are present below.
- Two tool calls or results that reuse an id with different content are kept,
  the second under `id~2`, with a note naming the reuse. A literal replay
  duplicate is still rendered once.
- The harness note is dropped before any conversation content and is no longer
  counted in `charsOmitted`, because losing framing loses no content.
- A tool body can no longer close its own envelope. `</tool_result>`, `<tool_call`
  and their whitespace variants are escaped to `&lt;…`, case-insensitively, so
  tool output cannot end a block early and fabricate a turn. Ordinary `<` in
  code and markup is left alone.
- Clipping steps back off a split surrogate pair, so a truncated transcript is
  always valid UTF-8 and cannot be rejected by a provider's encoder.
- Tool-result images are no longer lost on a reseed. They are collected with
  user attachments and named in the tool-result body, so the model can tell
  which call produced the image.
- A non-image attachment (PDF, audio, a URL reference, anything Muse cannot
  forward) is named in the text instead of vanishing without a trace.
- An empty tool result is `status="unknown"` with an explicit empty body, never
  `status="ok"`.

- A reseed keeps the newest user message when the transcript exceeds the replay
  budget. The renderer filled the budget from the start and dropped the tail, so
  a follow-up sent after a large, tool-heavy session disappeared and Muse
  replayed the original request (issue #21; reproduced at 119,643 chars, where
  the follow-up was absent and only the first message survived). The renderer
  now keeps the prefix and that message and marks the gap, clipping the message
  only when it alone exceeds the cap.
- A turn that reached its agent's step limit now ends with a summary instead of
  a refused tool call. opencode marks the last allowed step with
  `toolChoice: "none"` and appends a text-only instruction; Muse obeys that only
  when no turn is in flight, so after any tool result it kept calling tools and
  opencode refused each one, leaving an error card and no answer. The plugin now
  closes the running turn at that signal and delivers the instruction as a turn
  of its own (measured 12/12 on 2026-11-27; the previous behaviour was a refused
  tool call in 28/28 capped turns).
- A submitted turn that Muse answers `queued` is now adopted instead of refused.
  After `turn/completed` the host keeps the previous turn marked active for a
  moment; a submit in that window answers `queued` with a new turn id, and that
  id launches 0-50 ms later carrying the submitted text (measured on 1.4.25:
  4 submits, 3 completions, 0 drops). The plugin refused the ack, so the text
  reached Muse with no host turn reading it. The ack names the turn that runs
  the input, so it is adopted; `steered` is still refused, because that folds the
  input into a turn already running.
- A turn whose queued input Muse reclaims now fails at once, retryable, naming
  the reclaim. `turn/unqueued` carries the pre-minted turn id and the protocol
  promises no `turn/started` or `turn/completed` for it, so without a handler
  the host turn waited out the watchdog and reported a dead host that was in
  fact answering. The adapter never asks for a reclaim, so the event means the
  host dropped the input on its own; the failure says to send it again.
- A Muse turn can write again. The plugin no longer passes `--disable-write` or
  `--disable-shell` to `muse serve`. Both flags reach further than Muse's own
  tools: Muse reports the posture to the model, which then declined the same
  operation through the bridged tool opencode actually runs (on 1.4.25 Ember
  answered "filesystem writes are disabled in this session" and skipped
  opencode's `write`). The `run.toolset` allowlist is the fence, and the write
  itself is opencode's tool under opencode's permissions.

### Added

- `plugins[].options.sessionLog` (default on), with `MUSE_HOST_SESSION_LOG` as
  the non-erasable override. `false` passes `--no-session-log`, which removes
  Muse's native transcript and with it warm resume: every turn reseeds from the
  full prompt. Measured on a two-turn recall: 1,456 input tokens with the log,
  10,770 without (roughly 7x on a short conversation, growing with history). The
  resolved value is logged at startup, and an unparseable value is ignored
  rather than coerced.

### Changed

- The Muse SDK compile pin moved 1.4.24 → 1.4.25 → 1.4.28 and the
  `@opencode/plugin` pin 2.3.2 → 2.4.6. Each older SDK reported the installed
  CLI's schema as a fingerprint mismatch (1.4.24: pinned `b7fb9137…`, served
  `6bf51806…`), so `MUSE_STRICT_HOST=1` refused the installed CLI and
  `bun run doctor` warned on every run. With 1.4.28 the fingerprint
  (`ae5eb5f0…`) matches the installed Muse CLI 1.4.28 and strict mode starts
  again. The 1.4.25 step also kept the plugin pin at 2.3.2 because the 2.4.2
  type surface added only surface this plugin does not use; the 2.4.6 pin is a
  clean compile against the live-tested host (OpenCode 2.4.6), verified by the
  offline suite and a live smoke on 2026-12-08 (exact nonce; bridged `write`
  and `shell` verified on disk).
- `bun run doctor` prints the contributor mode the plugin will actually use.
  It used to echo the raw `MUSE_CONTRIBUTOR_MODE` string, so `yes` showed as
  `yes` while the plugin ran with it off; it now prints `on` or `off`.
- `bun run doctor` no longer asks for Muse's beta capability, so its `posture`
  row is gone. The plugin uses only the stable MSP surface; `permissionState`
  and `permissionProfile/list` are served only to a connection that declares
  `experimentalApi`, and the row could not ship without that opt-in. The host,
  hooks, allowance, and ledger rows are unchanged.
- Every Muse model declares no per-token price (`cost: []`), matching
  opencode's own Sign in with ChatGPT and first-party Claude Agent logins: a
  subscription covers usage, so the picker shows nothing rather than a price of
  zero or a "Free" that is false of the bill. Muse's wire `model/list` returned
  `cost: null` on 1.4.25. Usage stays on the allowance notice.
- A local session title is now derived from the message, not from opencode's
  title prompt. The `title` hook receives a framed request ("Here is the first
  message of the conversation: `<message>…</message>` Reply with only the
  title."), and the plugin read the framing as the first user message: all 109
  Muse sessions examined that still carried a generated title held it verbatim.
  Both framings are unwrapped, including the regenerated conversation form,
  which is read at `Original request:`. Titles also drop
  leading framing ("can you", "please", "I need to", "how do I") and are
  sentence-cased, so the sidebar shows the request instead of the question
  around it; a path or identifier that opens the message is left alone. Titles
  stay local: a Muse title measured 2,051 input tokens and 2.4 s per session
  over 10/10 turns, ten times the pre-registered cost bound, so no model-title
  path is offered.
- A rendered transcript now tells the truth about truncation at every
  granularity. Each clipped block gets a leading marker with the omitted
  character count, and `truncated` is true whenever any marker was emitted, not
  only when a whole block was dropped. The ledger records `truncationKind`,
  `markers`, `charsOmitted`, `blocksDropped`, `imageCount`, and `imageBytes`.
  The renderer now retains the newest suffix behind an omission ladder, keeps
  the system prompt whole, treats a tool call and its result as one unit, and
  escapes tool output that would close its own envelope.
- The documentation now states loop ownership correctly: Muse runs the turn
  loop; opencode executes the tools and owns permissions, transcript, and
  history. The model-facing control prompt says the same. There is still no
  API-key (BYOK) lane: an attestation denial fails the turn rather than
  degrading to a key.

## 1.1.0

- `/connect` gains a `Muse Agent` row, shaped like opencode's own `claude-agent`
  integration: one external method, "Muse CLI login (`muse login`)". Connecting
  records the choice only. The credential stays with `muse login`, and the stored
  connection is `{"type": "external", "methodID": "muse-login"}` with no secret.
- The provider names that row with `integrationID: "muse-agent"`, so the picker
  and `/connect` share one identity. The provider id remains `muse`, and it stays
  `activation: "enabled"`, so the link cannot hide the models when no connection
  exists.
- Measured on opencode 2.4.1 on 2026-11-25: the row reaches `GET /api/integration`
  after plugin activation; `opencode auth login muse-agent --method muse-login`
  connects; one `muse/muse-ember-1.0` turn still completes. The user's
  `~/.config/muse/auth.json` and `settings.json` hashes were unchanged.
- The row now reports a login that has not happened. A read-only probe
  (`muse usage --json`, no model turn) distinguishes "not logged in" from
  everything else; only that answer sets a `needs_auth` status, which `/connect`
  renders as "Sign in required →". Offline, a timeout, or a renamed subcommand
  leaves the row untouched, and a successful login clears the status. The probe
  runs when the plugin starts with a saved connection and after a credential
  change, never during a turn, and it reads no token of its own.
- A finished turn updates the same status without running the CLI: a turn that
  fails for auth sets it, and a clean finish clears it. That notices a login
  that expired mid-session, which a startup probe cannot. A turn verdict is
  always newer than a probe already in flight, and the probe is cancelled when
  the plugin stops, so neither can outlive its purpose.
- The allowance warning no longer repeats a window that has already reset.
  `usage/read` answers from the observation the host holds, so an idle host (or a
  notice left behind by a failed toast) could carry a 95% window whose reset was
  days in the past; the line then named a number and a reset time that were both
  history. `checkAllowance` skips an expired window without claiming its
  warn-once key, and the TUI half drops an expired notice instead of showing it.
- The line now names the observation's age, e.g. `(observed 3h 05m ago)`, so a
  stale reading reads as stale rather than as current.

## 1.0.1

Documentation-only patch. No source, `dist/`, dependency, or export changes; the
`.`, `./tui`, provider id, `MUSE_*` variables, and model behaviour are the same as
`1.0.0`.

- The npm page now shows the same README as GitHub: the demo GIF, the quickstart,
  and the `opencode.jsonc` pin. npm renders the README from the published
  tarball, so this needed a version.
- `package.json` gains `homepage`, so the npm sidebar links to this repository's
  README next to the existing `repository` link.
- The install and config pins name `1.0.1`.

## 1.0.0

First stable release of the cleaned public tree, published on 2026-11-24. The
package name, `.` and `./tui` exports, provider id `muse`, documented `MUSE_*`
variables, and the install command are the compatibility promise; model ids and
vendor behavior remain data.

X9a passed on 2026-11-24 with opencode 2.4.1 and Muse CLI 1.4.25: a simple turn,
a bridged `shell` call, and a resumed turn all returned the expected nonce. X9b
then installed the published `1.0.0` and returned an exact nonce from a run that
loaded only that package. The package compiles against `@opencode/plugin` 2.3.2
and `@muse-code/sdk` 1.4.24; that pair was not live-run in this pass. On 2.4.1,
`opencode models` does not list the plugin-injected `muse/*` provider, but a
direct `opencode run -m muse/...` resolves it.

### Containment and private host configuration

- The plugin starts `muse serve` with a private config directory, so Muse's own
  skills, observer reminders, workflow triggers, context slimming, and foreign
  personal skills are off and opencode owns the context around the model.
- The bridge's toolset is pinned to `mcp__opencode__*`. Muse's own spawner tools
  stay outside it; every bridged call is emitted into opencode and crosses
  opencode's permission engine.
- Project-supplied Muse hooks are refused unless their exact hash is trusted
  with `bun run doctor --trust-hooks` or `MUSE_ALLOW_PROJECT_HOOKS=1` is set for
  one run. Installed plugin handlers remain allowed and are reported by origin.

### Known limitation

- A Muse plugin hook approved in your Muse config does not run in opencode
  sessions: the plugin starts the host with a private config, so the host sees
  no approval. A private config that holds its own approval is amnestied by
  `muse plugins update` on 1.4.25; this plugin never creates or updates one.
  `bun run doctor` reports an installed plugin handler with this limitation.

### opencode-owned context and native history

- Titles and compaction are answered inside opencode. Titles are derived from
  the first user message; compaction is a deterministic transcript digest, so
  neither spends a Muse turn.
- The visible transcript is fingerprinted. A rewritten or compacted history
  retires the native session and reseeds from the full prompt instead of
  silently continuing a different conversation.
- Native history remains opt-in. The digest is the fallback when it is off.

### Effort, prompt, and history boundaries

- A request's `model.variant` is resolved to Muse's closed effort vocabulary and
  sent as `reasoningEffort`; `default` omits the field, and an unavailable tier
  fails closed instead of falling to the lowest tier.
- Agent and instruction text travel as `SessionConfig.developerPrompt` on start
  and resume, so the first user turn is not prefixed.
- A primary request with no bridge tools fails before `session/start` with an
  actionable error. A rewritten history reseeds; the measured fork path was
  removed because it cost more input than a reseed.
- Images remain the only attachment kind. There is no PDF or text-file surface.

### Limits that did not change

- No Windows desktop parity. The runner matrix and installer checks do not
  become a desktop claim.
- No containment behind the bridge. opencode's permission rules are the gate,
  and `allowAll` remains the Muse-side mode.
- No per-turn cost cap, no offline path, and no native-history default change.

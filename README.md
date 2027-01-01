# Muse Bridge: use your Muse Code subscription in OpenCode

Keep your main [OpenCode](https://opencode.ai) model and let Muse Ember
handle code searches through the Explore subagent.

I use Ember to find where I set a timeout and my frontier model to decide
whether that timeout makes sense. Ember's the cheapest mid-tier model
I've found that I trust with those searches. I rarely hit my Muse Code limit, so I
can save more of my main model's allowance for reasoning through changes.

Muse Bridge adds a `muse` provider to OpenCode v2 through your signed-in
Muse CLI. No API key required. OpenCode checks permissions, runs the tools
and keeps your chat history.

[![npm version](https://img.shields.io/npm/v/@jonathand34/opencode-plugin-muse?label=npm)](https://www.npmjs.com/package/@jonathand34/opencode-plugin-muse)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/LICENSE)
![supported versions](https://img.shields.io/badge/supported-opencode%202.x%20%C2%B7%20muse%201.x-lightgrey)

[Install](#install-and-run-muse-ember) ·
[Set up Explore](#keep-your-main-model-and-use-muse-ember-for-subagents) ·
[Compare six integrations](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/comparison.md) ·
[Tested versions](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/compatibility.md#tested-versions) ·
[Permissions](#safety) · [Troubleshooting](#troubleshooting)

![Animated replay: Flint delegates an HTTP timeout search to Explore. Muse Ember finds timeoutMs: 7500 on line 2 of src/http.ts.](https://raw.githubusercontent.com/jondlorenzo/opencode-plugin-muse/main/media/muse-explore.gif)

## Install and run Muse Ember

You need OpenCode 2.x (2.4.4+), Muse Code CLI 1.x (1.4.14+), and a subscription
with model access. Check [Meta's subscription terms](https://dev.meta.ai/help/subscriptions/what-is-a-muse-code-subscription)
for your account. Neither Meta nor OpenCode endorses this unofficial plugin.

```bash
muse login
opencode plugin add @jonathand34/opencode-plugin-muse@latest
opencode models
```

With `@latest`, [OpenCode checks for updates](https://opencode.ai/docs/plugins)
at startup and every 24 hours. To pin a release, replace `@latest` with
`@1.7.3`. If you already have a plugin entry in `opencode.jsonc`, edit
it in place.

Once `opencode models` lists `muse/muse-ember-1.1`, you can
[set up Explore](#keep-your-main-model-and-use-muse-ember-for-subagents)
or try Ember as your main model:

```bash
opencode run -m muse/muse-ember-1.1 "hello"
```

[Watch Ember read a file and run a script](https://raw.githubusercontent.com/jondlorenzo/opencode-plugin-muse/main/media/muse-bridge-demo.gif).

## Keep your main model and use Muse Ember for subagents

After `plugin add`, merge this `explore` entry into `agents` in
`opencode.jsonc`. Leave the top-level `model` unchanged.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "explore": { "model": "muse/muse-ember-1.1#max" }
  }
}
```

Try this in a project with an HTTP client:

> Use the Explore subagent to find the HTTP timeout. Give me the file, line and value.

New Explore tasks use Ember Max under **Muse Agent**. To use Ember for
`general` tasks too, give `general` the same `model` setting. Other
[subagents](https://opencode.ai/docs/agents) keep their own settings or
inherit the parent model.

## Choosing a Muse integration

In [12 Linux combinations tested with Muse Bridge 1.5.0](https://github.com/jondlorenzo/opencode-plugin-muse/blob/v1.5.0/docs/compatibility.md),
Ember recalled a ticket across a restart and read a new file value through
OpenCode. Tests covered both minimums together and OpenCode 2.7.0 + CLI 1.5.5.

- Muse Bridge uses a private Muse configuration and rebuilds the session
  from OpenCode history after a rewind. Both Muse Bridge and its upstream
  project default to OpenCode tools with Contributor mode off.
- Prefer Muse's own tools? [pgquiles/opencode-muse](https://www.npmjs.com/package/opencode-muse/v/1.2.0)
  uses them by default and offers an OpenCode option.
- [opencode-muse-auth](https://github.com/TheStreamCode/opencode-muse-auth/blob/16ef02a869cd61541fda2484384955535394db53/README.md)
  lets you sign in via `/connect` without installing the Muse CLI.
  See its [account access disclaimer](https://github.com/TheStreamCode/opencode-muse-auth/blob/16ef02a869cd61541fda2484384955535394db53/DISCLAIMER.md).

[Compare sign-in and tool execution across six integrations](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/comparison.md).

## How it works

OpenCode sends requests through Muse Bridge whether Ember is your main
model or powers a subagent. If Ember requests a tool, OpenCode checks
that agent's permissions before running it.

```mermaid
flowchart LR
    accTitle: How OpenCode uses Ember for main agents and subagents
    accDescr: Muse Bridge sends model requests to the signed-in Muse CLI over stdio. Tool requests return through local MCP to OpenCode for permission checks and execution.
    OC("<b>OpenCode</b><br/>Checks access<br/>Runs tools")
    MB("<b>Muse Bridge</b><br/>Syncs history<br/>Routes calls")
    CLI("<b>Muse CLI</b><br/>Handles login<br/>Runs Ember")

    OC -->|Model request| MB
    MB -->|Prompt via stdio| CLI
    CLI -->|Tool call via MCP| MB
    MB -->|Tool request| OC

    classDef oc fill:#EAF2FF,stroke:#4573B3,color:#132F55,stroke-width:1.5px
    classDef bridge fill:#123E42,stroke:#27847E,color:#FFFFFF,stroke-width:1.5px
    classDef cli fill:#FFF1DE,stroke:#C37A25,color:#623410,stroke-width:1.5px
    class OC oc
    class MB bridge
    class CLI cli
```

- Each OpenCode directory gets its own model list. Muse Bridge closes
  the discovery process and starts `muse serve` for the first request.
  After ten idle minutes it closes the host. Active turns and pending
  tools keep it open. The next request can take longer while Muse starts
  and resumes the conversation.
- Muse Bridge communicates over stdio. Its private configuration
  disables Muse's tools, workflows and subagents and limits calls to the
  OpenCode bridge. A local MCP server (`127.0.0.1`, random port, fresh
  bearer token) carries the calls.
- The Muse CLI handles your credentials. Muse Bridge removes `META_API_KEY`
  from every Muse process it starts because the CLI prefers a key over
  your login. This leaves your shell and other providers unchanged.
- Contributor mode is off by default: the plugin passes
  `--contributor-mode off` unless `MUSE_CONTRIBUTOR_MODE` is `1`, `true`,
  or `on`. This leaves your [saved Muse setting](https://dev.meta.ai/docs/muse-code/subscriptions)
  unchanged. Contributor mode offers more usage and allows training on
  your content. You can also select models marked `Contributor` directly.
  With automatic Contributor routing on, a model without that variant can fail.
- At the step limit the plugin closes the turn and sends OpenCode's
  text-only instruction as its own turn; the cap ends in a summary.
  Reasoning effort maps from variants. `museAgent` and
  `museInstructions` become developer instructions.

## Options

`sessionLog` keeps Muse's native transcript; on by default.

```jsonc
// opencode.jsonc
{
  "plugins": [
    {
      "package": "@jonathand34/opencode-plugin-muse@latest",
      "options": { "sessionLog": true }
    }
  ]
}
```

`false` passes `--no-session-log`: no warm resume; each turn reseeds
from the full prompt. Two-turn recall took 1,456 input tokens with the
log, 10,770 without; the gap grows with history. A project entry
replaces the global one wholesale, so `MUSE_HOST_SESSION_LOG=0`
overrides repo config. Bad values are ignored with a warning.
On a fresh Muse installation, `false` can leave the model list empty
until Muse has populated its catalog. The plugin respects that setting
during discovery too.

The footer shows `lane:contributor` when automatic routing is on and
`allowance NN%` for a rolling usage warning. Without a reset time, that
warning expires after five minutes. Run `muse usage` to check your allowance.

## Limitations

| Setting | What happens |
|---|---|
| `temperature`, `topP`, `topK`, penalties, `seed`, `stop` | Not settable: no protocol field; OpenCode 2.x cannot deliver one. |
| `provider.<id>.options.timeout` | Enforced above the provider; plugin never sees it. Use watchdog variables. |
| `maxOutputTokens` | Not forwarded; host fits its own output. |
| Titles | Answered locally; no Muse turn spent. |
| Model catalog | Snapshot at startup; new models after restart. |
| Accounts | One identity per host. To switch, run `muse logout`, sign in again and restart the host. |
| API keys | Unsupported. If Muse denies a request, the turn fails. |
| Offline | Turns require a connection to Muse. |
| Windows | Best effort. The sandbox may prompt for UAC consent, and shutdown can force the host to exit. |

Muse Bridge sends images as bytes and uploads MP4/MOV video in chunks.
It stages PDFs read-only in `.opencode-muse-uploads/` until shutdown,
names the path for file tools and includes a bounded text extract when
`pdftotext` is available. Audio transcription (`muse voice transcribe`,
120 s timeout) requires `MUSE_AUDIO_TRANSCRIBE=1`. The limit for video,
PDF and audio is 64 MiB each. Other files and disabled audio are named
and skipped.

## Safety

The Muse side runs `allowAll`, so OpenCode policies and permissions are
the only gate for a bridged call. Default permissions are broad.
Review them before working in a sensitive repository.

`policies` is the recommended gate: binary, no prompts, after agent
rules and saved approvals:

```jsonc
// opencode.jsonc
{
  "policies": [
    { "action": "tool.use", "resource": "shell:*", "effect": "deny" }
  ]
}
```

Denied calls return `Blocked by configuration policy` as a tool error.
The turn can continue using other tools.

`permissions` is per-agent, last match wins. `ask` needs a person
attached; unattended it settles as deny. Top-level rules go further: a
deny there removes the tool from the model's list:

```jsonc
{
  "permissions": [
    { "action": "edit",  "resource": "*", "effect": "deny" },
    { "action": "shell", "resource": "*", "effect": "deny" }
  ]
}
```

Use OpenCode's action names (`edit`, `shell`, `read`). Denying `read` alone
still allowed `grep` and `shell` to read the same file in our tests. Cover
every tool that can access the file. If per-agent restrictions matter,
deny `subagent` too: children can inherit the default agent's rules.

The bridge requires workspace trust. Muse can load project skills and
`.agents/memory/MEMORY.md` outside OpenCode permissions. Review
`.muse/hooks.json` before allowing its commands. By default the plugin
refuses unrecognized project hooks. Append `--trust-hooks` to the
[doctor command](#troubleshooting) to trust the reviewed handlers by hash,
or set `MUSE_ALLOW_PROJECT_HOOKS=1` for one run. The plugin cannot inspect
Muse's active permission profile.

The measured posture is in [docs/approval.md](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/approval.md).

## Native history

OpenCode manages session IDs, forks and rewinds. `MUSE_NATIVE_HISTORY=1`
lets a turn continue the same Muse session after compaction when possible.
If resume fails, the plugin rebuilds context from OpenCode history and its
digest. This option stays off by default because we haven't measured
[subscription savings](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/native-history-evidence.md).

## Environment

Read at startup; changes apply at next start.

| Variable | Default | Effect |
|---|---|---|
| `MUSE_BIN` | `muse` | CLI spawned |
| `MUSE_PRESET` | private config dir | host preset |
| `MUSE_CONTAINMENT` | `warn` | `strict` refuses start on critical failure; `off` skips |
| `MUSE_CONTRIBUTOR_MODE` | off | `1`/`true`/`on` enables routing |
| `MUSE_NATIVE_HISTORY` | off | same values; native windows |
| `MUSE_AUDIO_TRANSCRIBE` | off | same values; audio transcribed, else none |
| `MUSE_STRICT_HOST` | off | `1` rejects breaking change, missing fingerprint, unavailable bridge. On 2.6.7, pre-1.4.0 second copy could mask refusal; remove duplicates first. |
| `MUSE_PROBE_PROMPT` | off | `1` probes prompt delivery |
| `MUSE_CONTEXT_LIMIT` | field, then 128k | overrides limit |
| `MUSE_OUTPUT_LIMIT` | field, then 8,192 | overrides limit |
| `MUSE_SESSIONS_ROOT` | host home | toolset record location |
| `MUSE_DEBUG_CONTAINMENT` | off | `1` prints report |
| `MUSE_ALLOW_PROJECT_HOOKS` | off | `1` runs repo hooks |
| `MUSE_FIRST_BYTE_TIMEOUT_MS` | `900000` | first-frame wait; `0`=off |
| `MUSE_IDLE_TIMEOUT_MS` | `180000` | silence, paused during calls; `0`=off |
| `MUSE_IDLE_WARN_MS` | `90000` | warning after silence; `0`=off |
| `MUSE_TOOL_CEILING_MS` | `0` (off) | longest bridged call |
| `MUSE_RETRY_CAP_MS` | `600000` | max retry extension |
| `MUSE_ALLOWANCE_WARN_PERCENT` | `90` | warn once per window at/above; `0`=off |
| `MUSE_HOST_SESSION_LOG` | on | `0`/`false`/`off` disables log; beats the option |

`NODE_EXTRA_CA_CERTS` passes to the host child, so a corporate CA set for
OpenCode works there.

## Troubleshooting

Run the doctor from a trusted workspace with Node 22+ (no Bun required).
It checks the installation and shows rolling and weekly usage when available.

```bash
npx --package=@jonathand34/opencode-plugin-muse@1.7.3 -- opencode-plugin-muse-doctor
```

- `Muse Location disposed` after a plugin update: finish pending permission
  prompts and forms, then run `opencode reload` and retry. Reload refreshes
  all open directories and cancels unanswered prompts.
- `NpmInstallFailedError`: install in your config directory and load the
  package from a local file instead:

  ```js
  // ~/.config/opencode/plugins/muse.js
  export { default } from "@jonathand34/opencode-plugin-muse";
  ```

- No models: check `muse --version` and `muse login`. Look for
  `model discovery failed` in the log.
- Plugin not loading: two entries for one package. OpenCode loads one
  instance per name, first wins, so a global install can shadow a
  checkout while the log prints `loading plugin`. Keep one entry or a
  clean `XDG_CONFIG_HOME`.
- Headless runs: `opencode run` needs one entry, `steps` > 1. `steps` is
  OpenCode's per-agent ceiling, unset by default. One step = one request;
  N calls need N+1.
- If Muse says a turn may have run, check its history and any files or
  services the tools could have changed before sending the request again.
- `EMFILE` during a burst: run fewer agents at once. Each open session
  needs a local tool connection.
- Turn stops responding: a silent host is ended: 900 s no first frame or
  180 s silence fails the turn; next turn resumes the same native
  session. Warning at 90 s; `0` disables each budget.
- Denial did nothing: invalid policy statements are dropped, not
  rejected. Check the log and prove a deny by its effect; the doctor
  lists dropped ones by pointer and action.

## Development

```bash
npm run build            # compile
npm run check:offline    # typecheck plus the offline suite
bun run doctor           # versions, host, hooks, policies, ledger
bash scripts/repro.sh    # rebuild and compare against the recorded hash
```

Checkout work still uses Bun, including `bun test` for live suites that
spawn a real `muse serve` host under a logged-in CLI. Build and publish
gates: [docs/release.md](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/release.md).

## Credit and licence

Muse Bridge started as a fork of
[`@rasyid_rafi/opencode-muse` 0.1.9](https://www.npmjs.com/package/@rasyid_rafi/opencode-muse/v/0.1.9).
See [CREDITS.md](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/CREDITS.md)
for the original code and subsequent development, and `LICENSE` for the MIT terms.

One maintainer provides best-effort support. The local usage ledger
(`$XDG_STATE_HOME/opencode-muse/usage-*.jsonl`, mode 0600 on POSIX)
excludes prompt text, tool output and file contents. The plugin sends no telemetry.

If Muse Bridge saved you time, [star the repo on GitHub](https://github.com/jondlorenzo/opencode-plugin-muse)
to help other OpenCode users find it.

# Muse Bridge credits

## Developed in Muse Bridge

We built the private Muse configuration to limit which tools Muse can
see and added checks for project hooks. We also developed transcript
replay after rewinds, local compaction summaries and recovery when a
Muse host stops responding. New tests cover restarts and repeated
compaction.

The `/connect` integration, allowance warnings, usage ledger and
diagnostic command originated here. We extended the original image
support with PDF staging, video uploads and optional audio transcription.

## Inherited code

Muse Bridge started from
[`@rasyid_rafi/opencode-muse` 0.1.9](https://www.npmjs.com/package/@rasyid_rafi/opencode-muse/v/0.1.9).
The original implementation supplied the Muse adapter, OpenCode provider,
session registry and MCP tool bridge. We also inherited the initial tests
from the source repository. The original provider already used OpenCode
tools and turned Contributor mode off by default.

The imported code included the adapter interfaces in `src/contract/`
and the original conformance helpers in `test/harness/` from
[`@rasyid_rafi/opencode-agent-harness-core` 0.1.0](https://www.npmjs.com/package/@rasyid_rafi/opencode-agent-harness-core/v/0.1.0).

Both projects use the MIT terms in `LICENSE`. Their notices apply to
their respective contributions:

- `opencode-muse`: Copyright (c) 2026 The opencode-muse authors
- `opencode-agent-harness-core`: Copyright (c) 2026 The opencode-agent-harness authors

The [provenance record](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/provenance.md)
documents the source comparison with the npm package and subsequent builds.

## Implementation references

- [kosciak9's wave-os patches](https://github.com/kosciak9/wave-os/pull/322)
  identified the cost of idle Muse hosts and demonstrated delayed startup
  and ten-minute idle shutdown. Muse Bridge uses a temporary host for
  catalog discovery and checks the inference host when it starts.
- We used `pi-muse-subscription` as a reference for the settings keys
  that disable Muse skills, reminders and workflows.
- [pgquiles/opencode-muse 1.1.0](https://www.npmjs.com/package/opencode-muse/v/1.1.0)
  informed the use of a request header to carry the reasoning variant.
  Muse Bridge lets Muse choose the default effort and rejects an explicit
  tier the model doesn't offer. The pgquiles project also documented
  why `META_API_KEY` should be removed from Muse child processes.
- Muse Bridge uses Meta's [Muse Code SDK](https://github.com/meta-models/muse-code-sdk)
  to communicate with `muse serve`.

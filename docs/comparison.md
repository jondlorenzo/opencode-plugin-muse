# Muse Code subscriptions in OpenCode

If you want to keep your main model and delegate work to Muse Ember,
choose an integration that lets OpenCode run the tools. That way, the
worker can use the tools and permissions you configured for its role.
See [Muse Bridge's subagent setup](../README.md#keep-your-main-model-and-use-muse-ember-for-subagents).

We checked the linked project documentation on December 30, 2026. The
table describes each project's defaults. We haven't run a head-to-head
benchmark.

## Integrations that run the signed-in Muse CLI

These projects use `muse serve`. Sign in with `muse login` first.

| Project | Who runs tools by default? | What to check |
|---|---|---|
| [Muse Bridge](https://github.com/jondlorenzo/opencode-plugin-muse/blob/v1.5.1/README.md) (this project) | OpenCode | Uses a private Muse configuration, removes `META_API_KEY` from Muse child processes and defaults Contributor mode to off. [Compatibility tests](compatibility.md) cover restarts and repeated compaction. |
| [@rasyid_rafi/opencode-muse](https://github.com/rasyidrafi/opencode-muse/blob/13a1fcf51c3e19b5fad4b617dced524b8a0b6511/README.md) | OpenCode | The upstream project that Muse Bridge forked. Uses the `empty` preset and defaults Contributor mode to off. |
| [pgquiles/opencode-muse](https://github.com/pgquiles/opencode-muse/blob/1ef21dcfaa9711268f689fa6f91a96e77f7ae5d2/README.md) | Muse | Set `OPENCODE_MUSE_TOOL_BACKEND=opencode` for OpenCode tools. The plugin removes `META_API_KEY` from its child environment. Contributor mode defaults to on; use `OPENCODE_MUSE_CONTRIBUTOR_MODE=off` for standard usage. |
| [open-muse](https://github.com/jaylamping/open-muse/blob/981023fb4b1112e5970ef3e083437a425096ebf8/README.md) | Muse | A local proxy streams Muse's tool activity back to OpenCode. On Windows, set up the Muse sandbox before running shell commands. |

Contributor mode offers more usage and allows training on your content.
Check [Meta's subscription documentation](https://dev.meta.ai/docs/muse-code/subscriptions)
before enabling it.

## Integrations that call the Meta API directly

Both projects below use an inference key and let OpenCode run the tools.
Check the project's account access guidance and your subscription terms
before choosing this approach.

| Project | How it signs in |
|---|---|
| [opencode-muse-auth](https://github.com/TheStreamCode/opencode-muse-auth/blob/16ef02a869cd61541fda2484384955535394db53/README.md) | Use `/connect` without installing the Muse CLI. Device login creates an inference key that OpenCode stores. Read the project's [account access warning](https://github.com/TheStreamCode/opencode-muse-auth/blob/16ef02a869cd61541fda2484384955535394db53/DISCLAIMER.md). |
| [opencode-muse-code](https://github.com/swalker326/opencode-muse-code/blob/4690c3f4540343c0138224d2c5a9caa7c8b6b0a0/README.md) | Can use an existing Muse CLI login to obtain a key. An explicit key or a key in the environment takes precedence. |

These are community projects. For corrections, please [open an issue](https://github.com/jondlorenzo/opencode-plugin-muse/issues).

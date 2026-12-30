# Credits

Muse Bridge started with the npm package
[`@rasyid_rafi/opencode-muse`](https://www.npmjs.com/package/@rasyid_rafi/opencode-muse)
(MIT, "Copyright (c) 2026 The opencode-muse authors"), published by the npm user
`rasyid_rafi`. The adapter, provider, session registry, tool bridge, and test suite come
from that project. The first two patches reconcile the base tree with the
published 0.1.9 tarball. Patches 3 through 5 introduced the private Muse
configuration and changes to context handling in Muse Bridge 1.0.0.

## Why republish

I wanted to know what code I was running. The 0.1.9 package had no
`repository` field or build attestation, and I couldn't verify a link
between its npm publisher and a GitHub account. I rebuilt the package
from a recorded tree, documented the differences, and published Muse
Bridge with a link to its source and a build attestation.

## What changed in the fork

Upstream's [0.1.9](https://www.npmjs.com/package/@rasyid_rafi/opencode-muse/v/0.1.9)
and [0.1.12](https://www.npmjs.com/package/@rasyid_rafi/opencode-muse/v/0.1.12)
both use the `empty` preset for OpenCode tools and turn Contributor
mode off by default. In our tests with Muse CLI 1.4.23, that preset still
left the user's Muse MCP servers available. Muse Bridge creates a private
configuration by default and limits the tool list to the OpenCode bridge.
The [patch record](https://github.com/jondlorenzo/opencode-plugin-muse/blob/main/docs/provenance.md)
describes the tests and the changes to session handling.

The containment settings come from `pi-muse-subscription`. Reasoning effort
handling follows [pgquiles/opencode-muse](https://github.com/pgquiles/opencode-muse)
1.1.0. That project's documented handling of `META_API_KEY` also informed
the subscription safeguard in 1.5.1.

## Second upstream

`src/contract/` and the `test/harness/` helpers ported from it come from
[`@rasyid_rafi/opencode-agent-harness-core`](https://www.npmjs.com/package/@rasyid_rafi/opencode-agent-harness-core)
0.1.0, same npm scope, MIT, and also without a `repository` field.

## Base

`edb5d52f9fa6e9571cc5741bb5f3c996e63996a7` (2026-11-15T12:02:37Z, "Name contributor
models the way models.dev does"). The base tree plus patches 1 and 2 rebuilds the 0.1.9
tarball byte for byte. The patches and their evidence are in
`docs/provenance.md` and `evidence/`.

That commit is asserted here, not certified upstream. `docs/provenance.md` says what the
record does and does not prove.

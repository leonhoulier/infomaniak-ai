# Validation

## Current release checks

The [latest release](https://github.com/leonhoulier/infomaniak-ai/releases/latest)
lists the checks for that tag and distributes `SHA256SUMS`. Compare its version
with the [runtime manifest](https://infomaniak-mcp.com/releases/latest.json),
[public capabilities](https://infomaniak-mcp.com/api/capabilities),
[client evidence](https://infomaniak-mcp.com/clients/status.json) and
[MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.leonhoulier%2Finfomaniak-mcp/versions/latest).

The 0.4.1 tests check the Desktop bundle name against the current package,
cross-check plugin manifests and verify that the website and AI instructions
distinguish read-only inspections from previews. The CLI installation checks
are recorded in [distribution.md](distribution.md).

For [0.4.0](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.4.0),
clean installs passed 256 Node tests and three Python tests on Node 22 and 24.
The hosted read-only test used a selected domain, refused an unapproved domain
and verified that revocation disabled the connection. Those checks did not
exercise a live write.

## Earlier confirmation checks on 0.3.5

The release added client-native confirmation through MCP form elicitation, with
browser review for clients without form support and for the JSON API. Neither
a model argument nor installation consent approves an individual write.

The local regression suite included 205 tests, including 34 native-confirmation
tests using the standard MCP SDK over real HTTP and synthetic provider data.
Coverage includes confirmation, refusal, replay, expiry, permission changes,
cross-connection isolation, cancellation during final ownership reads, batch
limits and confirmation replies under full tool capacity. Aborted sessions retain
capacity until their tool handlers finish. Each batched tool call reserves its
own slot. Failed ownership checks before mutation dispatch release the lock;
errors after dispatch remain uncertain until readback. Browser approval is
refused while a native confirmation is open; browser cancellation remains available.

Validation also covers compilation, formatting, Python checks, dependency audit,
plugin manifests and package integrity. The deployment process checks the built
image without networking and tests an upgrade against an isolated copy of the
encrypted store. Private credentials, account identifiers, provider responses
and operator records are excluded from the public source and release assets.

## What this establishes

Fixture tests exercise the protocol and lifecycle under controlled conditions.
Package checks establish which files and checksums were released. Live checks
establish the observed service version, HTTPS metadata and download availability.
These are separate kinds of evidence.

Prior live qualification covered scoped DNS and mailbox operations, a disposable
stateless app deployment and rollback, and authenticated documentation reads.
Fresh Claude web consent and Codex OAuth/model calls passed on 0.3.2. Those results
do not establish native confirmation in every client on later releases.

For current, version-bound client evidence, use
[/clients](https://infomaniak-mcp.com/clients). Fresh installs, a client-rendered
confirmation and an end-to-end write must be qualified for each advertised
client. Directory publication is a separate review process.

## Reproduce locally

```sh
npm ci --ignore-scripts
npm test
npm run format:check
python3 -m unittest discover -s tests -p 'test_*.py'
npm audit --omit=dev
```

Tests use temporary stores and fake credentials. Do not load real provider
credentials, SSH configuration or live resource settings into fixture runs.
See [testing.md](testing.md) for live-test boundaries and
[reviewer-testing.md](reviewer-testing.md) for the directory review cases.

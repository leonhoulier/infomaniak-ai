# Plugin distribution and discovery

The [latest GitHub release](https://github.com/leonhoulier/infomaniak-ai/releases/latest)
contains both hosted plugin archives, the local runtime, unsigned Desktop bundle,
source manifest and checksums. The [plugin page](https://infomaniak-mcp.com/plugins)
links the archives for the running service. Compare the version with
[the MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.leonhoulier%2Finfomaniak-mcp/versions/latest)
and [the runtime manifest](https://infomaniak-mcp.com/releases/latest.json).

## Installation evidence

On 22 December 2026, Claude Code 2.1.354 and Codex CLI 0.179.0 each installed
and enabled plugin 0.4.1 from a local copy of the marketplace in a clean
profile. The test stopped before account authentication. See the [client
table](https://infomaniak-mcp.com/clients) for earlier sign-in and tool checks.
The [0.4.0 release](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.4.0)
introduced read-only DNS, website and storage checks, v2 mailbox aliases and
dual MCP support. The Registry accepted that release on 21 December 2026.

The last recorded portal checks showed a Claude submission with a passed
security scan, a Cursor publisher application and an OpenAI draft with a
verified domain and a read-only scanner connection. These are historical
milestones. Check each portal before announcing directory approval.

## Deliverable

`plugins/infomaniak/` is a thin hosted plugin: portable Agent Plugins manifests,
Claude compatibility files, a private-connection onboarding skill and an
Infomaniak operations skill. It connects to the existing OAuth MCP endpoint;
customers do not install Node, copy an API token into configuration, or host a
server. A VPS runner is needed only for the optional deployment workflow.

Build the submission ZIP with:

```sh
node scripts/package-plugin.mjs
```

The build prints the versioned names of the portable and OpenAI ZIPs in
`artifacts/`. The portable package targets compatible plugin hosts. The OpenAI
package adds the OAuth registration declaration for the submission portal.
OpenAI documents an MCP-entry vendor extension that the current strict portable
MCP schema rejects. Keep that addition confined to the OpenAI variant; validate
it in the submission portal rather than claiming it passes the portable schema.

Each archive has an explicit file allowlist and includes no local runtime,
credentials, customer examples or operator evidence. Its root is the plugin
root, as expected by the OpenAI submission portal. Its generic icon is an
independent product mark, not Infomaniak's logo. The existing root
`.claude-plugin/plugin.json` remains the separate local-runtime alternative.
The hosted plugin's identity is `infomaniak`.

Repository marketplace catalogs are included at `.claude-plugin/marketplace.json`
and `.agents/plugins/marketplace.json`. Both point to `./plugins/infomaniak`.
The published repository is a shareable installation source. It does not create
a listing in a public directory.

## Publication routes

| Surface           | Available today                                                | What to check next                                                                     |
| ----------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| MCP Registry      | Public Streamable HTTP endpoint in `registry/server.json`      | Compare the latest active record with the deployed GitHub release.                     |
| Claude            | Repository marketplace, portable ZIP and direct MCP connection | Verify sign-in and an approved action in the target client. Check the existing review. |
| ChatGPT and Codex | OpenAI ZIP, direct MCP connection and a Codex marketplace      | Check the current portal draft, reviewer access, scans and native client tests.        |
| Cursor            | Direct MCP configuration and a portable plugin                 | Confirm publisher status, native sign-in and the marketplace review.                   |
| Grok              | Remote MCP via the xAI API                                     | Test the intended bot or client separately.                                            |

OpenAI's current public directory is shared by ChatGPT and Codex. A custom MCP
connection, a local marketplace entry, a portal draft, approval and publication
are separate states. A declared remote URL does not itself create a public
plugin. Publisher credentials and reviewer credentials never belong in the ZIP.

For OpenAI review, prepare a dedicated account with sample resources, five
positive cases, three negative cases and an accessible walkthrough. The current
operator's live account is not a public reviewer account. Do not weaken production
authentication to make review easier. Publish only after the relevant native
workflows and review requirements have passed.

The [public Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.leonhoulier%2Finfomaniak-mcp/versions/latest)
uses the independent namespace `io.github.leonhoulier/infomaniak-mcp`.
The listing points to the hosted OAuth service. Update it after the GitHub
release and the live runtime agree on the version.

## Readiness before broad promotion

Release validation includes fixture tests, packaged-image smoke checks and live
service checks. That evidence does not qualify fresh
plugin installation or model-driven workflows in every client. Finish these:

1. Reconcile the public source, README, release assets and deployed capability
   claims. Source promotion must exclude private validation/deployment evidence.
2. Test a fresh account in each advertised client: install, OAuth, choose an
   account, inspect resources, preview a disposable change, review, execute,
   verify and disconnect. Test explicit read-only and rejected changes too.
3. Check dependency advisories with `npm audit --omit=dev` on a clean install
   of the tagged version. Record the date and results for that release.
4. Complete recovery and operator checks, then publish the exact verification
   scope and client status. Keep source checks, local packaging, native flows,
   production verification and marketplace approval distinct.

## Discovery priorities

1. **Searchable directories:** MCP Registry first, then the Claude directory,
   Cursor marketplace and OpenAI's shared directory. Each listing should use the
   same product name, publisher, canonical URL, privacy policy and supported scope.
2. **GitHub release:** current public source, a short first-run README, plugin ZIP
   and checksum, compatibility evidence, limitations and a useful issue template.
   Use accurate topics: `infomaniak`, `mcp`, `claude-code`, `codex`, `dns`, `vps`,
   `ai-agents`, `agent-plugin`. No claim of provider endorsement.
3. **Three concrete demonstrations:** inspect and change a DNS record; manage a
   disposable mailbox alias; deploy and recover a small stateless VPS app. Show
   the independent review step and actual readback, not just a successful tool call.
4. **Task pages:** explain connecting Infomaniak to each qualified client, DNS
   management, mailbox settings and VPS deployment. Include clear supported
   actions, real limits, installation links and reproducible examples. Existing
   metadata, sitemap and `llms.txt` support retrieval; they do not guarantee ranking
   or AI recommendations. Complete search-engine verification and indexing.
5. **Targeted outreach:** a release note and short demo for Infomaniak's developer
   community and relevant repositories, drafted first. Distribution work does not
   authorize unsolicited messages or marketplace submissions.

Use the positioning: **Your Infomaniak infrastructure, in your AI coding tools.**
Then show DNS, mail and VPS workflows. Competing on demonstrated outcomes gives
users more useful information than a list of unsupported API endpoints.

## Official references

- [OpenAI portable plugin packaging](https://developers.openai.com/plugins/build/plugins)
- [OpenAI submission and review](https://developers.openai.com/plugins/deploy/submission)
- [Claude distribution and directory submission](https://code.claude.com/docs/en/plugins/publish)
- [Cursor plugin formats and submission](https://prod.cursor.com/docs/reference/plugins)
- [MCP Registry remote-server metadata](https://modelcontextprotocol.io/registry/remote-servers)
- [MCP Registry publishing](https://modelcontextprotocol.io/registry/quickstart)

## Native confirmation

Hosted MCP connections negotiating form elicitation can confirm exact writes in
their client's own dialog. Account/resource consent and credential entry still
use the private browser. Clients without form support, oversized previews and
the JSON API retain the browser review. Native form support must be qualified
in the intended client; SDK fixtures and capability negotiation do not establish
that the UI is usable or that a human approved a live mutation.

The live 0.3.2 service passed fresh Claude web consent/disconnect, fresh Codex
browser/native OAuth, scoped preview/refusal/cancel/disconnect, real model status
and documentation calls, HTTPS and exact runtime-download checks. Its authorised
TXT test expired without execution. Those checks apply to that earlier version.

## Task-focused rollout

[English guides](https://infomaniak-mcp.com/guides) and
[French guides](https://infomaniak-mcp.com/fr/guides) cover connection, DNS and
stateless VPS apps. [Rollout notes](growth.md) define privacy-preserving metrics,
prepared listing copy and unsent customer-test invitations. A real fresh-client
recording remains pending. Do not substitute a screenshot, fixture walkthrough
or demo placeholder for review evidence.

## Registry updates

The manually triggered `Publish released MCP metadata` workflow checks that the
published GitHub release, tagged metadata and live runtime manifest have the same
version before publishing. It verifies a pinned publisher's Sigstore bundle and
uses GitHub OIDC; no persistent publisher token or customer credentials are stored
in repository secrets. The first successful run published 0.3.8 on 19 November 2026.
Compare the Registry response with the tagged manifest after every update.

Other portal states above are the latest recorded checks, not fresh verification
of an approval. Account access, real native-client cases and reviewer materials
still gate those submissions. Customer invitations in `growth.md` are drafts;
no outreach has been sent.

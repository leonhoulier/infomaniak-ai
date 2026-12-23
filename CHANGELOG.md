# Changelog

[Latest downloads](https://github.com/leonhoulier/infomaniak-ai/releases/latest) ·
[All GitHub releases](https://github.com/leonhoulier/infomaniak-ai/releases) ·
[Client compatibility](https://infomaniak-mcp.com/clients)

Release dates use GitHub’s publication time in UTC. Select a version for its notes, downloads and checksums.

## [0.4.1](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.4.1) · Client setup and downloads

23 December 2026 · [Changes since 0.4.0](https://github.com/leonhoulier/infomaniak-ai/compare/v0.4.0...v0.4.1)

- Fixed Claude Desktop setup so it names the bundle for the installed version. It previously pointed to `0.2.0`.
- Documented installation from GitHub for Claude Code and Codex CLI. The compatibility page reports installation, sign-in and tool checks separately.
- Linked the website footer to the running release. Visitors who open Operations before signing in now see setup instructions.
- Updated [parse5](https://github.com/advisories/GHSA-wp8c-jm64-5g84) and [Hono](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) to address security advisories.

## [0.4.0](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.4.0) · Read-only infrastructure checks

21 December 2026 · [Changes since 0.3.8](https://github.com/leonhoulier/infomaniak-ai/compare/v0.3.8...v0.4.0)

- Added **Inspect a domain** to check DNS and mail routing, Web Hosting certificates and application updates, and S3 backup settings. Existing connections keep their permissions. Reconnect to add these checks.
- Added titles and update dates to Infomaniak help results in English, French, German, Italian and Spanish.
- Added MCP `2026-07-28` alongside `2025-11-25` at the same endpoint. Compatible clients can follow VPS deployments with MCP Tasks.
- Moved mailbox aliases to the v2 API and preserved disabled aliases when editing the list.

**Upgrading from v1 aliases?** Recreate any unsent alias plans. If a change was sent and the outcome is uncertain, check the original plan before trying again.

## [0.3.8](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.3.8) · DNS walkthrough and bilingual guides

19 November 2026 · [Changes since 0.3.6](https://github.com/leonhoulier/infomaniak-ai/compare/v0.3.6...v0.3.8)

- Added a first Claude Code task that checks DNS and email authentication without changing records.
- Published English and French guides for setup, DNS changes, VPS deployment and rollback.
- Added an unsigned Claude Desktop bundle to the GitHub downloads.
- Added anonymous setup counts and fixed gaps in how the service counts tool outcomes. The fix first appeared in [source version 0.3.7](https://github.com/leonhoulier/infomaniak-ai/commit/2bc67af862568fb49d43d751427e4d786ecbf424), which had no separate GitHub release.

## [0.3.6](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.3.6) · Support and terms

29 October 2026 · [Changes since 0.3.5](https://github.com/leonhoulier/infomaniak-ai/compare/v0.3.5...v0.3.6)

- Added public [support](https://infomaniak-mcp.com/support) and [terms](https://infomaniak-mcp.com/terms) pages and linked them in the footer.
- Updated the OpenAI package description to explain how users confirm changes and where to get help.

## [0.3.5](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.3.5) · Write failures and connection limits

29 October 2026 · [Changes since 0.3.4](https://github.com/leonhoulier/infomaniak-ai/compare/v0.3.4...v0.3.5)

- Fixed a case where an ownership check could fail before sending a change and leave the resource locked. If a request may have reached Infomaniak, the lock stays in place until the outcome is checked.
- Counted each tool call in a batch separately. Disconnecting no longer frees capacity while the call is still running.
- Published the hosted endpoint in the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.leonhoulier%2Finfomaniak-mcp/versions/0.3.5).

## [0.3.4](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.3.4) · Confirmation across browser and chat

29 October 2026 · [Changes since 0.3.3](https://github.com/leonhoulier/infomaniak-ai/compare/v0.3.3...v0.3.4)

- Prevented a second request or browser approval from bypassing an open confirmation in chat.
- Kept browser cancellation available. Accepting a prompt after cancellation can no longer revive the plan.

## [0.3.3](https://github.com/leonhoulier/infomaniak-ai/releases/tag/v0.3.3) · First GitHub release

29 October 2026 · [Source at 0.3.3](https://github.com/leonhoulier/infomaniak-ai/tree/v0.3.3)

- Connected AI clients to an Infomaniak account and selected resources through browser sign-in.
- Added exact previews for DNS and mailbox changes, with confirmation in supported clients or in the browser.
- Supported VPS app deployments and rollback through a signed runner on the customer’s server.
- Published the portable and OpenAI plugins, the runtime and checksums.

## Before the first GitHub release

- **20 October 2026** · [0.1.0](https://github.com/leonhoulier/infomaniak-ai/commit/e65bb2171a876e4bd490f55bce8434f954349dad) began as a local, read-only plugin. [0.2.0](https://github.com/leonhoulier/infomaniak-ai/commit/1f254f0ba3e14d348a2d3cc6f10300f729413db6) added resource permissions, independent approval and a history of changes.
- **28 October 2026** · The [hosted pilot](https://github.com/leonhoulier/infomaniak-ai/blob/611a875970a0ec972525ff3b94ed8368aaf2d44d/README.md) documented account discovery and an optional test on a single DNS TXT record.
- **Early hosted builds** · The [upgrade notes](https://github.com/leonhoulier/infomaniak-ai/blob/v0.3.3/docs/hosted.md?plain=1#L211-L213) cover changes already sent by 0.3.1. [Tests on 0.3.2](https://github.com/leonhoulier/infomaniak-ai/blob/v0.3.3/docs/distribution.md?plain=1#L129-L133) verified sign-in and disconnection in Claude web and Codex.

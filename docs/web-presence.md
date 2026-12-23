# Website, privacy and discovery

Updated 22 December 2026. This page describes the public website and its checks.

## Public experience

The homepage leads with a Claude Code command and a read-only DNS audit.
Other clients can copy the hosted URL or use their own setup guide. The footer credits Léon Houlier and
links to leonhoulier.com. Copy buttons use a small first-party script permitted
by its exact CSP hash. There are no browser analytics scripts, external fonts,
replay, advertising cookies or local-storage preferences.

The later visual refinement uses self-hosted IBM Plex Sans, neutral surfaces,
flat blue actions and definition rows for capabilities. Detailed setup and tool
instructions use native disclosures. The social preview matches the page.
See [design.md](design.md) for the implemented design choices.

Privacy and cookie pages describe operator access to encrypted tokens, AI-provider
sharing, connection expiry, seven-day encrypted backups and infrastructure logs.
They distinguish the essential 10-minute sign-in cookie from the 30-day browser
management cookie. The service respects GPC and DNT on each analytics-generating
request. This is a request-level choice, not a preference automatically propagated
from a browser to a separate AI client.

The hosted [API reference](https://infomaniak-mcp.com/api) covers selected
DNS, website and storage checks, mailbox management and paired VPS deployments.
Inspection grants allow reads only. A JSON write requires a separate plan and
approval in the consenting browser.

## Search and AI retrieval

- Page-specific titles, descriptions, canonical URLs and author metadata.
- Open Graph and Twitter metadata with a first-party 1200 x 630 PNG.
- SoftwareApplication/Person microdata matching the public product and author.
- The [sitemap](https://infomaniak-mcp.com/sitemap.xml) includes public setup pages and English and French guides. It excludes sign-in and account pages.
- robots.txt plus noindex headers and markup on private/error pages. Authentication
  remains the actual access boundary; robots.txt is not a security control.
- A short `/llms.txt` reference with explicit current coverage, auth instructions
  and links. This is useful documentation, not a guarantee of AI citations.
- Public `/api/capabilities` JSON without customer data or provider calls.

No search-engine ownership verification, index submission, ranking improvement or
AI recommendation was established by these changes.

## GitHub

The footer links each running version to its GitHub release. The
[plugin page](https://infomaniak-mcp.com/plugins) links versioned downloads
and checksums. Compare the public release against the
[hosted runtime manifest](https://infomaniak-mcp.com/releases/latest.json)
and the [MCP Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.leonhoulier%2Finfomaniak-mcp/versions/latest).
The [client table](https://infomaniak-mcp.com/clients) records the version
tested for each setup or sign-in result.

## References used

- [Theo Browne community skill](https://github.com/marcusrbrown/dev-like/blob/main/registry/theo/skill/develop-like-theo/SKILL.md): small TypeScript changes, delivery and maintainability; not a first-party endorsement.
- [Claude Code HTTP MCP setup](https://code.claude.com/docs/en/mcp): command syntax, followed by browser authentication.
- [Google AI features and websites](https://developers.google.com/search/docs/appearance/ai-features): ordinary SEO fundamentals apply; no special AI markup guarantees inclusion.
- [Google generated-content guidance](https://developers.google.com/search/docs/fundamentals/using-gen-ai-content): accurate, useful content and metadata.
- [CNIL cookie guidance](https://www.cnil.fr/fr/cookies-et-autres-traceurs/que-dit-la-loi): authentication and security cookies are distinct from optional advertising trackers.

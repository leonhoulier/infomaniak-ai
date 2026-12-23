# Infomaniak MCP plugin

Manage the Infomaniak services you already run from your AI tools.
Independent, MIT licensed and open source. Built by [Léon Houlier](https://leonhoulier.com).

This plugin connects to `https://infomaniak-mcp.com/mcp`. It bundles connection
guidance and Infomaniak workflows. No local runtime, API key in plugin settings,
or customer-hosted server is required. VPS deployment is optional and requires
a separately paired runner on your own VPS.

## Install

Choose one method. The plugin includes two skills and one hosted MCP connection.

**Claude Code**

```sh
claude plugin marketplace add leonhoulier/infomaniak-ai
claude plugin install infomaniak@infomaniak-mcp
```

**Codex CLI**

```sh
codex plugin marketplace add leonhoulier/infomaniak-ai
codex plugin add infomaniak@infomaniak-mcp
```

**Other clients** can add `https://infomaniak-mcp.com/mcp` as a remote server.
For clients with a plugin uploader, [download a versioned ZIP](https://infomaniak-mcp.com/plugins)
and verify its checksum. Choose the portable ZIP for compatible hosts or the
OpenAI ZIP for OpenAI's uploader. See [client compatibility](https://infomaniak-mcp.com/clients)
for tested versions and sign-in results. Each directory reviews listings separately.

For development, load this folder with `claude --plugin-dir ./plugins/infomaniak`.

## Connect

Install the package through a supported plugin host, then use its private OAuth
sign-in flow. Choose your Infomaniak account and named resources on the browser
consent page. Enter the provider token there, never in chat. The independent
service encrypts it at rest; the operator holds the encryption key. Your AI
application receives a separate OAuth credential. You can choose read-only.

Start with the [Claude Code DNS audit guide](https://infomaniak-mcp.com/guides/claude-code)
([en français](https://infomaniak-mcp.com/fr/guides/claude-code)).

Choose **Inspect a domain** during sign-in, then **Show domains for this account**.
Pick a domain and substitute its name for `example.com` in this question.

> Can I move the website at example.com without breaking email? Check its stored
> DNS, explain the MX, SPF, DKIM and DMARC findings, and tell me what still needs
> testing. Leave everything unchanged.

**List services** shows inventory only. **Inspect a domain** also checks selected
Web Hosting sites and S3 buckets without write tools. **Prepare changes** enables
previews for the resources you name. Each write needs your confirmation.

## Workflows

- Check website certificates, DNS errors and application updates.
- Review S3 public access, versioning, replication and Object Lock without opening files.
- Inspect DNS and mail authentication; prepare exact record changes and check propagation.
- Inspect mailbox settings; prepare alias and forwarding changes.
- Deploy pinned commits through a paired VPS runner and recover a retained image.
- Find current official guides for Manager tasks using your agent's browser tools.

Every supported write has a complete preview and independent confirmation. Clients
that support MCP form elicitation show their own confirmation dialog; other clients
use the private browser review. API-token entry always stays in the browser. Documentation
access does not authorize browser actions. There is no generic HTTP executor,
arbitrary shell, purchasing or mailbox-content access.

## Package formats and status

The portable ZIP uses root `plugin.json` and `mcp.json` in the portable Agent Plugins format for
compatible hosts, including OpenAI and Cursor. The Claude compatibility files
are `.claude-plugin/plugin.json` and `.mcp.json`. Both target the same hosted MCP. A separate OpenAI submission ZIP adds its
OAuth/DCR declaration. The OpenAI documentation uses a vendor extension on
MCP entries that the strict portable MCP schema currently rejects, so that
portal-specific declaration is kept out of the portable package.

Client support depends on the host and its account settings. Importing the
archive does not establish OAuth or workflow compatibility. Public directory
approval and per-client workflow qualification are separate steps. See the service's
[client evidence](https://infomaniak-mcp.com/clients).

[Website](https://infomaniak-mcp.com) · [API](https://infomaniak-mcp.com/api) ·
[Privacy](https://infomaniak-mcp.com/privacy) · [Source](https://github.com/leonhoulier/infomaniak-ai)

## Contribute

Small fixes, client reports and documented Infomaniak operations are welcome.
See [the contribution guide](https://github.com/leonhoulier/infomaniak-ai/blob/main/CONTRIBUTING.md). Never include credentials or customer data in an issue.

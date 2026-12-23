import type { Express } from "express";
import { SERVICE_VERSION as version } from "./version.js";
import { page, escapeHtml as e } from "./hosted-pages.js";
export const SERVICE_VERSION = version;

// Compatibility is evidence, not a promise inferred from the MCP protocol.
export const CLIENT_QUALIFICATION = {
  updated: "2026-12-22",
  service_version: version,
  protocol: {
    transport: "Streamable HTTP",
    oauth:
      "authorization code + S256 PKCE with dynamic registration or supported client metadata documents",
    revisions: ["2025-11-25", "2026-07-28"],
    evidence:
      "Official SDK tests with isolated accounts. Individual client results below retain the version and date tested.",
    isolated_http_tests: true,
  },
  clients: [
    {
      id: "claude",
      name: "Claude web / Desktop",
      version: "Desktop 3.6556.2; web checked 2026-10-29",
      setup:
        "Hosted plugin 0.3.2 imported in Claude web: two skills and one connector. Desktop upload chooser did not accept the ZIP.",
      native_oauth:
        "Consent and disconnect verified on Claude web with 0.3.2. Current native confirmation unverified.",
      native_tools:
        "Six tools discovered on 0.3.2; model call blocked by Claude usage limit. Native confirmation not UI-qualified.",
    },
    {
      id: "claude-code",
      guide: "claude",
      name: "Claude Code",
      version: "2.1.354",
      setup:
        "Plugin 0.4.1 installed and enabled from a local marketplace in a clean CLI profile on 22 December 2026.",
      native_oauth:
        "Read and write consent tested on 0.3.x. Sign-in on this release is unverified.",
      native_tools: "Earlier handshake passed. A model-driven call on this release is unverified.",
    },
    {
      id: "codex",
      name: "Codex",
      version: "CLI 0.179.0",
      setup:
        "Plugin 0.4.1 installed and enabled from a local marketplace in a clean CLI profile on 22 December 2026. Desktop remains unverified.",
      native_oauth:
        "On 0.3.2, browser sign-in, scoped preview, refusal before approval, cancellation and disconnect passed.",
      native_tools:
        "On 0.3.2, the model checked status, searched documentation and read a guide. Native write confirmation on this release is unverified.",
    },
    {
      id: "cursor",
      name: "Cursor",
      version: "3.25.9",
      setup: "Fresh native setup attempted; account sign-in pending",
      native_oauth: "pending",
      native_tools: "pending",
    },
    {
      id: "vscode",
      name: "VS Code",
      version: "1.143.1",
      setup: "Official client installed; HTTP MCP configuration added to isolated fresh profile",
      native_oauth: "pending",
      native_tools: "pending",
    },
    {
      id: "chatgpt",
      name: "ChatGPT",
      version: "Web checked 2026-10-29",
      setup: "Private ZIP import on 0.3.2 showed one MCP server and two skills.",
      native_oauth: "pending",
      native_tools: "pending",
    },
    {
      id: "grok",
      name: "Grok",
      version: null,
      setup: "API integration instructions; fresh native qualification pending",
      native_oauth: "pending",
      native_tools: "pending",
    },
  ],
  meaning:
    "Results refer to the versions shown. Pending means we have no completed check for that step on this release. Installing a plugin alone does not verify sign-in, tool calls or write confirmation.",
};
export function mountClients(app: Express, origin: URL, notice?: string, guides = false): void {
  app.get("/clients/status.json", (_req, res) => res.json(CLIENT_QUALIFICATION));
  app.get("/clients", (_req, res) =>
    res.type("html").send(
      page(
        "Client compatibility",
        `<h1>Client compatibility.</h1><p class="lead">Select a client for setup instructions. The table shows which steps we tested.</p><p>${e(CLIENT_QUALIFICATION.meaning)}</p><div class="table-scroll"><table><thead><tr><th>Client</th><th>Setup</th><th>Native sign-in</th><th>Native tool call</th></tr></thead><tbody>${CLIENT_QUALIFICATION.clients.map((c) => `<tr><td><a href="${guides && c.id === "claude-code" ? "/guides/claude-code" : "/clients/" + e(c.guide ?? c.id)}">${e(c.name)}</a>${c.version ? `<small>${e(c.version)}</small>` : ""}</td><td>${e(c.setup)}</td><td>${e(c.native_oauth)}</td><td>${e(c.native_tools)}</td></tr>`).join("")}</tbody></table></div><p>Page updated ${e(CLIENT_QUALIFICATION.updated)} · service ${e(CLIENT_QUALIFICATION.service_version)}. <a href="/clients/status.json">Machine-readable status</a>.</p>`,
        notice,
        {
          origin: origin.origin,
          path: "/clients",
          description:
            "Infomaniak MCP client compatibility and qualification evidence for Claude Code, Codex, Cursor, VS Code, ChatGPT and Grok.",
        },
      ),
    ),
  );
}

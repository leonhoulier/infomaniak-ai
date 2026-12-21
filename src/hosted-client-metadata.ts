import { z } from "zod";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

// Only fixed, reviewed HTTPS URLs can result in a network request. A document
// identifies published callbacks. It cannot authenticate a public client binary.
const loopbacks = ["http://127.0.0.1/callback", "http://localhost/callback"];
export const METADATA_CLIENTS = new Map<string, { name: string; callbacks: string[] }>([
  [
    "https://vscode.dev/oauth/client-metadata.json",
    {
      name: "Visual Studio Code",
      callbacks: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
    },
  ],
  [
    "https://claude.ai/oauth/mcp-oauth-client-metadata",
    { name: "Claude", callbacks: ["https://claude.ai/api/mcp/auth_callback"] },
  ],
  [
    "https://claude.ai/oauth/claude-code-client-metadata",
    { name: "Claude Code", callbacks: loopbacks },
  ],
  ["https://chatgpt.com/oauth/codex/client.json", { name: "Codex", callbacks: loopbacks }],
  [
    "https://chatgpt.com/oauth/client.json",
    { name: "ChatGPT", callbacks: ["https://chatgpt.com/connector_platform_oauth_redirect"] },
  ],
]);
const Document = z.object({
  client_id: z.string(),
  client_name: z.string(),
  redirect_uris: z.array(z.string()).min(1).max(10),
  token_endpoint_auth_method: z.string(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  client_secret: z.never().optional(),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
});

export class ClientMetadata {
  private cache = new Map<string, { expires: number; client: OAuthClientInformationFull }>();
  private pending = new Map<string, Promise<OAuthClientInformationFull | undefined>>();
  constructor(
    private transport: typeof fetch = fetch,
    private now = Date.now,
  ) {}
  get(id: string) {
    if (!METADATA_CLIENTS.has(id)) return;
    const cached = this.cache.get(id);
    if (cached && cached.expires > this.now()) return cached.client;
    const request = this.pending.get(id);
    if (request) return request;
    const read = this.load(id)
      .catch(() => undefined)
      .finally(() => this.pending.delete(id));
    this.pending.set(id, read);
    return read;
  }
  private async load(id: string): Promise<OAuthClientInformationFull | undefined> {
    const expected = METADATA_CLIENTS.get(id)!;
    const response = await this.transport(id, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (
      !response.ok ||
      response.redirected ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
    ) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array[] = [];
    try {
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((size += value.byteLength) > 65536) return;
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const doc = Document.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    // This service supports public-client PKCE for CIMD. ChatGPT publishes
    // both public and signed exchange. Never infer public mode from a missing field.
    if (
      doc.client_id !== id ||
      doc.client_name !== expected.name ||
      !doc.grant_types.includes("authorization_code") ||
      !doc.response_types.includes("code") ||
      (doc.token_endpoint_auth_method !== "none" &&
        !(
          id === "https://chatgpt.com/oauth/client.json" &&
          doc.token_endpoint_auth_methods_supported?.includes("none")
        )) ||
      (doc.token_endpoint_auth_methods_supported &&
        !doc.token_endpoint_auth_methods_supported.includes("none")) ||
      !doc.redirect_uris.every((uri) => expected.callbacks.includes(uri))
    )
      return;
    const client: OAuthClientInformationFull = {
      client_id: id,
      client_name: expected.name,
      redirect_uris: doc.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: doc.grant_types.filter((g) =>
        ["authorization_code", "refresh_token"].includes(g),
      ),
      response_types: ["code"],
    };
    const control = response.headers.get("cache-control") ?? "";
    const seconds = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(control)?.[1] ?? 0);
    if (seconds > 0 && !/no-store|no-cache/i.test(control))
      this.cache.set(id, { client, expires: this.now() + Math.min(seconds, 300) * 1000 });
    return client;
  }
}

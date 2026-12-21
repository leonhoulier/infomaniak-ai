import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HostedStore, fingerprint } from "../dist/hosted-store.js";
import { ClientMetadata, METADATA_CLIENTS } from "../dist/hosted-client-metadata.js";
import { HostedOAuth } from "../dist/hosted-oauth.js";
import { hostedFixture } from "./fixtures/hosted.mjs";
import { HEALTH_SCOPE, DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE } from "../dist/hosted-resources.js";

test("an abandoned native callback does not retain its unused provider credential", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ik-abandoned-consent-"));
  let now = Date.now();
  const store = new HostedStore(directory, randomBytes(32), () => now),
    oauth = new HostedOAuth(store, new URL("https://hosted.example/"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const pending = {
    client: "fixture-client",
    redirect: "https://ai.example/callback",
    challenge: "fixture-challenge",
    scopes: ["infomaniak:read"],
    token: "fixture-provider-token",
    accounts: [{ id: 10, name: "Owner" }],
    csrf: "fixture-csrf",
  };
  store.put("pending", fingerprint("fixture-request"), pending, now + 600000);
  oauth.complete("fixture-request", pending, 10, "fixture-owner");
  assert.equal(store.list("grant").length, 1);
  now += 60001;
  store.prune();
  assert.equal(store.list("grant").length, 0);
  assert.equal(store.list("connection-record").length, 0);
  assert.equal(store.list("code").length, 0);
});

async function consent(
  f,
  readOnly = false,
  inspection = false,
  documentClient,
  privateSetup = false,
) {
  const verifier = randomBytes(32).toString("base64url"),
    challenge = createHash("sha256").update(verifier).digest("base64url");
  const client =
    documentClient ??
    (await (
      await f.json("/register", {
        client_name: "Consent fixture",
        redirect_uris: ["https://ai.example/callback"],
        token_endpoint_auth_method: "none",
        ...(readOnly ? { scope: "infomaniak:read" } : {}),
      })
    ).json());
  const start = await f.request(
    "/authorize?" +
      new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: client.redirect_uris[0],
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: f.origin.origin + "/mcp",
      }),
  );
  assert.equal(start.status, 303);
  const cookie = start.headers.getSetCookie()[0].split(";")[0],
    path = start.headers.get("location"),
    request = new URL(path, f.origin).searchParams.get("request");
  const form = (path, data) =>
    f.request(path, {
      method: "POST",
      headers: {
        origin: f.origin.origin,
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(data),
    });
  const page = await (
      await f.request(path, { headers: { cookie, ...(privateSetup ? { "sec-gpc": "1" } : {}) } })
    ).text(),
    csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
  if (documentClient)
    assert(page.includes("document published by " + new URL(client.client_id).hostname));
  else assert.match(page, /name is unverified/);
  const verified = await form("/connect/token", {
    request,
    csrf,
    provider_token: "fixture-consent-provider-token",
  });
  assert.equal(verified.status, 200);
  const html = await verified.text();
  if (!readOnly) {
    assert.match(html, /Resources your AI can manage/);
    assert(!html.includes("This connection is read-only."));
  }
  const accountCsrf = /name="csrf" value="([^"]+)"/.exec(html)[1];
  if (inspection) {
    assert.match(html, /Inspect a domain/);
    const picker = await form("/connect/finish", {
      request,
      csrf: accountCsrf,
      account: "10",
      decision: "domains",
    });
    const choices = await picker.text();
    assert.equal(picker.status, 200);
    assert.match(choices, /select name="audit_domain"/);
    assert.match(choices, /option value="example.com"/);
    const managedPicker = await form("/connect/finish", {
      request,
      csrf: accountCsrf,
      account: "10",
      decision: "domains",
      enable_resources: "yes",
      dns_zones: "example.com",
      audit_sites: 'a"><script>',
    });
    const retained = await managedPicker.text();
    assert.match(retained, /value="yes" checked>Prepare changes/);
    assert.match(retained, /name="dns_zones" value="example.com"/);
    assert.doesNotMatch(retained, /a"><script>|name="deployment_enrollment" value="yes" checked/);
    assert.match(choices, /value="inspect" checked/);
    assert.equal(f.store.list("grant").length, 1, "picker must not create another grant");
  }
  const finish = await form("/connect/finish", {
    request,
    csrf: accountCsrf,
    account: "10",
    decision: "allow",
    ...(inspection
      ? {
          enable_resources: "inspect",
          audit_domain: "EXAMPLE.com",
          deployment_enrollment: "yes",
          dns_zones: "example.com",
          mailbox_addresses: "hello@example.com",
        }
      : readOnly
        ? {}
        : {
            enable_resources: "yes",
            dns_zones: "EXAMPLE.com",
            mailbox_addresses: "hello@example.com",
            deployment_enrollment: "yes",
          }),
  });
  assert.equal(
    finish.status,
    303,
    /<main[^>]*>([\s\S]*?)<footer>/.exec(await finish.clone().text())?.[1]?.slice(0, 600),
  );
  const callback = new URL(finish.headers.get("location"));
  assert.equal(callback.searchParams.get("iss"), f.origin.href);
  const exchanged = await f.request("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.client_id,
      grant_type: "authorization_code",
      code: callback.searchParams.get("code"),
      code_verifier: verifier,
      redirect_uri: client.redirect_uris[0],
      resource: f.origin.origin + "/mcp",
    }),
  });
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  return { client, tokens: await exchanged.json() };
}
test("fresh hosted clients receive only verified named resource grants, with issuer-bound consent", async (t) => {
  const f = await hostedFixture(t),
    { client, tokens } = await consent(f);
  assert.deepEqual(
    new Set(client.scope.split(" ")),
    new Set(["infomaniak:read", HEALTH_SCOPE, DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE]),
  );
  const caps = await (await f.json("/api/v1/capabilities", undefined, tokens.access_token)).json();
  assert.deepEqual(caps.resources.zones, ["example.com"]);
  assert.equal(caps.resources.mailboxes[0].hosting, 30);
  assert.equal(caps.resources.deploymentEnrollment, true);
  assert(caps.available_reads.includes("dns.records.list"));
  assert(caps.available_reads.includes("mail.aliases.list"));
  assert(!Object.hasOwn(caps, "source"));
  const metadata = await (await f.request("/.well-known/oauth-authorization-server")).json();
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert(f.api.calls.every((c) => c.method === "GET"));
});
test("explicit read-only registration stays read-only in the resource edition", async (t) => {
  const f = await hostedFixture(t),
    { tokens } = await consent(f, true);
  assert.equal(tokens.scope, "infomaniak:read");
  const caps = await (await f.json("/api/v1/capabilities", undefined, tokens.access_token)).json();
  assert.equal(caps.writes_enabled, false);
  assert.equal(caps.resources, null);
  assert.equal(
    (
      await f.json(
        "/api/v1/plans",
        {
          operation: "dns.record.create",
          arguments: {
            account_id: 10,
            zone: "example.com",
            source: "staging",
            type: "A",
            target: "192.0.2.1",
            ttl: 300,
          },
        },
        tokens.access_token,
      )
    ).status,
    403,
  );
  assert(f.api.calls.every((c) => c.method === "GET"));
});

test("inspect consent issues no mutation scope, with a working audit on JSON and MCP", async (t) => {
  const f = await hostedFixture(t),
    { client: app, tokens } = await consent(f, false, true);
  assert.deepEqual(tokens.scope.split(" "), ["infomaniak:read", HEALTH_SCOPE]);
  const caps = await (await f.json("/api/v1/capabilities", undefined, tokens.access_token)).json();
  assert.equal(caps.writes_enabled, false);
  assert.deepEqual(caps.available_writes, []);
  assert.deepEqual(caps.resources.zones, []);
  assert.deepEqual(caps.resources.health.zones, ["example.com"]);
  const read = { operation: "dns.audit", arguments: { account_id: 10, zone: "example.com" } };
  const json = async (data) => f.json("/api/v1/reads", data, tokens.access_token);
  const response = await json(read);
  assert.equal(response.status, 200);
  const audit = (await response.json()).data;
  assert.equal(audit.findings[0].action, "permission_required");
  assert.match(audit.findings[0].source.url, /faq.infomaniak.com/);
  assert.equal(
    (await json({ ...read, arguments: { ...read.arguments, zone: "other.example" } })).status,
    403,
  );
  assert.equal(
    (await json({ ...read, arguments: { ...read.arguments, account_id: 20 } })).status,
    403,
  );
  assert.equal(
    (
      await f.json(
        "/api/v1/plans",
        { operation: "dns.record.create", arguments: {} },
        tokens.access_token,
      )
    ).status,
    403,
  );
  const client = new Client({ name: "inspection-fixture", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", f.origin), {
      requestInit: { headers: { authorization: "Bearer " + tokens.access_token } },
    }),
  );
  t.after(() => client.close());
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 6);
  assert(!tools.tools.some((t) => t.name === "infomaniak_plan"));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const status = (await call("infomaniak_status", {})).structuredContent;
  assert.equal(status.mode, "hosted-inspection");
  assert.equal(status.writes_enabled, false);
  assert(status.available_reads.includes("dns.audit"));
  const search = (await call("infomaniak_search", { query: "DMARC", include_unavailable: false }))
    .structuredContent;
  assert.equal(search.operations[0].operation, "dns.audit");
  assert.deepEqual(search.operations[0].input_schema.properties.zone.enum, ["example.com"]);
  assert.equal((await call("infomaniak_read", read)).structuredContent.data.zone, "example.com");
  for (const op of ["dns.records.list", "dns.propagation", "mail.mailbox.get"])
    assert((await call("infomaniak_read", { ...read, operation: op })).isError);
  assert((await call("infomaniak_plan", { ...read, operation: "dns.record.create" })).isError);
  f.api.domains = [];
  assert.equal((await json(read)).status, 403);
  const refresh = async (scope) =>
    f.request("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: app.client_id,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        scope,
      }),
    });
  assert.equal((await refresh("infomaniak:read " + DNS_SCOPE)).status, 400);
  const downgraded = await refresh("infomaniak:read");
  assert.equal(downgraded.status, 200);
  const denied = await f.json("/api/v1/reads", read, (await downgraded.json()).access_token);
  assert.equal(denied.status, 403);
  assert.match((await denied.json()).message, /Reconnect and choose Inspect a domain/);
  assert(f.api.calls.every((c) => c.method === "GET"));
});
test("discovery grants explain missing inspection permission before contacting the provider", async (t) => {
  const f = await hostedFixture(t),
    { tokens } = await consent(f, true);
  const previous = f.api.calls.length;
  const r = await f.json(
    "/api/v1/reads",
    { operation: "dns.audit", arguments: { account_id: 10, zone: "example.com" } },
    tokens.access_token,
  );
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, "inspection_required");
  assert.equal(f.api.calls.length, previous);
});

test("public metadata clients complete consent and PKCE without registering or retaining client secrets", async (t) => {
  const metadata = new ClientMetadata(async (id) => {
    const publisher = METADATA_CLIENTS.get(id);
    return Response.json({
      client_id: id,
      client_name: publisher.name,
      redirect_uris: publisher.callbacks,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(publisher.name === "ChatGPT"
        ? {
            token_endpoint_auth_method: "private_key_jwt",
            token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
          }
        : { token_endpoint_auth_method: "none" }),
    });
  });
  const f = await hostedFixture(t, { clientMetadata: metadata });
  const server = await (await f.request("/.well-known/oauth-authorization-server")).json();
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal(server.registration_endpoint, f.origin.origin + "/register");
  for (const [client_id, info] of METADATA_CLIENTS) {
    const { tokens } = await consent(f, false, false, {
      client_id,
      redirect_uris: [info.callbacks[0]],
    });
    assert(tokens.refresh_token);
    assert.equal(
      (await f.json("/api/v1/capabilities", undefined, tokens.access_token)).status,
      200,
    );
    assert.equal(f.store.get("client", client_id), undefined);
    const mismatched = await f.request(
      "/authorize?" +
        new URLSearchParams({
          client_id,
          redirect_uri: "https://other.invalid/callback",
          response_type: "code",
          code_challenge: "a".repeat(43),
          code_challenge_method: "S256",
        }),
    );
    assert.equal(mismatched.status, 400);
    assert(!mismatched.headers.get("location"));
  }
});

test("a private browser setup stays opted out when the AI makes requests without a browser privacy header", async (t) => {
  const events = [],
    record = (name) => events.push(name);
  const f = await hostedFixture(t, {
    analytics: {
      record,
      once: record,
      active: record,
      eligible: record,
      audited: record,
      shutdown: async () => {},
    },
  });
  const { tokens } = await consent(f, false, true, undefined, true);
  const r = await f.json(
    "/api/v1/reads",
    { operation: "dns.audit", arguments: { account_id: 10, zone: "example.com" } },
    tokens.access_token,
  );
  assert.equal(r.status, 200);
  assert.deepEqual(events, []);
});

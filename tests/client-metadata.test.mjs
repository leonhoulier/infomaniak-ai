import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientMetadata } from "../dist/hosted-client-metadata.js";

const id = "https://chatgpt.com/oauth/codex/client.json";
const doc = {
  client_id: id,
  client_name: "Codex",
  redirect_uris: ["http://127.0.0.1/callback"],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
};
test("unrecognised client IDs never cause outbound requests", async () => {
  let calls = 0;
  const resolver = new ClientMetadata(async () => {
    calls++;
    return Response.json(doc);
  });
  for (const client of [
    id + "?surprise",
    id + "#x",
    id + "/",
    "https://other.invalid/doc",
    id.replace("com/", "com@other.invalid/"),
    "http://127.0.0.1/",
    "http://[::1]/",
    "file:///tmp/client",
  ]) {
    assert.equal(await resolver.get(client), undefined);
  }
  assert.equal(calls, 0);
});
test("metadata rejects changed identity, new callbacks, credentials, missing grants, malformed documents and redirects", async () => {
  for (const patch of [
    { client_id: id + "/" },
    { client_name: "Other" },
    { token_endpoint_auth_method: "client_secret_post" },
    { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
    { response_types: ["token"] },
    { grant_types: [] },
    { client_secret: "fixture" },
    { redirect_uris: [...doc.redirect_uris, "https://other.invalid/"] },
    { redirect_uris: [] },
  ]) {
    assert.equal(
      await new ClientMetadata(async () => Response.json({ ...doc, ...patch })).get(id),
      undefined,
    );
  }
  for (const response of [
    new Response(JSON.stringify(doc)),
    Response.redirect("https://other.invalid/"),
    Response.json(doc, { status: 404 }),
    Response.json({ ...doc, notes: "a".repeat(65536) }),
    new Response("junk", { headers: { "content-type": "application/json" } }),
  ]) {
    assert.equal(await new ClientMetadata(async () => response).get(id), undefined);
  }
  assert.equal(
    await new ClientMetadata(async () => {
      throw new Error("offline");
    }).get(id),
    undefined,
  );
});
test("metadata shares simultaneous lookups, honours no-store and revalidates within five minutes", async () => {
  let time = 0,
    count = 0;
  const resolver = new ClientMetadata(
    async (url, options) => {
      assert.equal(url, id);
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.credentials, "omit");
      assert.deepEqual(options.headers, { accept: "application/json" });
      count++;
      return Response.json(doc, {
        headers: {
          "Cache-Control": count === 1 ? "public, max-age=86400" : "no-store, max-age=300",
        },
      });
    },
    () => time,
  );
  assert(
    (await Promise.all([resolver.get(id), resolver.get(id)])).every(
      (c) => c.client_name === "Codex",
    ),
  );
  assert.equal(count, 1);
  time = 299999;
  await resolver.get(id);
  assert.equal(count, 1);
  time = 300000;
  await resolver.get(id);
  await resolver.get(id);
  assert.equal(count, 3);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Engine } from "../dist/engine.js";
import { fingerprint } from "../dist/registry.js";
import { PublicApi, RequestQueue } from "../dist/provider.js";
import { fixture, mailbox } from "./fixtures/api.mjs";
const path = "/2/mail_hostings/30/mailboxes/hello/aliases";
const row = (address, status = "enabled") => ({ address, status });
function paged(pages) {
  const calls = [];
  const provider = new PublicApi("fixture", new RequestQueue(0), async (url, init) => {
    assert.equal(url.origin, "https://api.infomaniak.com");
    assert.equal(init.method, "GET");
    assert.equal(url.pathname, path);
    calls.push(url.href);
    const page = Number(url.searchParams.get("page") ?? 1);
    return Response.json({
      result: "success",
      page,
      pages: pages.length,
      items_per_page: 1,
      total: pages.length,
      ...pages[page - 1],
    });
  });
  return { provider, calls };
}
test("v2 alias pages are assembled from the fixed path and never follow third-party links", async () => {
  const { provider, calls } = paged([
    { data: [row("a")], next: "https://other.invalid/n" },
    { data: [row("b", "disabled")] },
  ]);
  assert.deepEqual(await provider.request("GET", path), [row("a"), row("b", "disabled")]);
  assert.equal(calls.length, 2);
});
test("inconsistent, oversized or partial alias collections stop before planning", async () => {
  for (const last of [
    { page: 1 },
    { total: 3 },
    { pages: 1 },
    { has_more: true },
    { data: [] },
    { total: 1001 },
    { pages: 999 },
  ]) {
    const { provider } = paged([{ data: [row("a")] }, { data: [row("b")], ...last }]);
    await assert.rejects(provider.request("GET", path), { code: "incomplete_response" });
  }
});
test("exact status, disabled entries and verified mailbox domains participate in the precondition", async (t) => {
  const f = await fixture(t),
    old = f.api.request.bind(f.api);
  let entries = [row("Old@example.com", "disabled"), row("existing")];
  f.api.request = async (method, url, body) =>
    method === "GET" && url === path ? entries : old(method, url, body);
  const p = await f.engine.plan("mail.alias.add", { ...mailbox, alias: "New" });
  assert.equal(p.change.request.path, path);
  assert.deepEqual(p.change.request.body, { alias: "new" });
  assert.deepEqual(p.change.after.entries, [row("existing"), row("new"), row("old", "disabled")]);
  f.app.approve(f.principal, p.id, p.hash);
  entries[0].status = "enabled";
  assert.equal((await f.engine.execute(p.id, p.hash)).state, "stale");
  assert(f.api.calls.every((c) => c.method === "GET"));
  for (const invalid of [
    [row("new"), row("NEW@example.com")],
    [row("new@other.example")],
    [row("new", "unknown")],
    [row("a@b@c")],
  ]) {
    entries = invalid;
    await assert.rejects(f.engine.plan("mail.alias.add", { ...mailbox, alias: "another" }), {
      code: "invalid_response",
    });
  }
});
test("v2 cancellation and replay leave only the approved single mutation", async (t) => {
  const f = await fixture(t);
  const args = { ...mailbox, alias: "new" };
  const cancelled = await f.engine.plan("mail.alias.add", args);
  f.engine.cancel(cancelled.id);
  await assert.rejects(f.engine.execute(cancelled.id, cancelled.hash));
  const p = await f.engine.plan("mail.alias.add", args);
  f.app.approve(f.principal, p.id, p.hash);
  assert.equal((await f.engine.execute(p.id, p.hash)).state, "verified");
  await assert.rejects(f.engine.execute(p.id, p.hash));
  assert.deepEqual(
    f.api.calls.filter((c) => c.method !== "GET"),
    [{ method: "POST", path, body: { alias: "new" } }],
  );
});
test("both retained v1 alias contracts allow readback only, never dispatch or replay", async (t) => {
  const f = await fixture(t);
  for (const revision of [
    "1:c8fa901d214afe3af4fb68bb846d3f8d29c9189e07ca3e314e3e04603cb94478",
    "1:2c852cc623a69731534d1186e5f09ac9909fbffb4d90c78d42c2c3e6ab450c35",
  ]) {
    const p = await f.engine.plan("mail.alias.add", { ...mailbox, alias: "new" });
    p.revision = revision;
    p.change.after = { enabled_alias: true, aliases: ["existing"] };
    const { id, principal, operation, args, change, expires_at } = p;
    p.hash = fingerprint({ id, principal, operation, revision, args, change, expires_at });
    const engine = new Engine(
      { get: () => p, transition: (_id, _principal, _from, state) => Object.assign(p, { state }) },
      f.principal,
      f.api,
      [],
    );
    p.state = "approved";
    await assert.rejects(engine.execute(p.id, p.hash), { code: "plan_mismatch" });
    p.state = "unknown";
    assert.equal((await engine.reconcile(p.id)).state, "verified");
    assert.equal(f.api.calls.at(-1).path, path.replace("/2/", "/1/"));
    assert(f.api.calls.every((c) => c.method === "GET"));
  }
});

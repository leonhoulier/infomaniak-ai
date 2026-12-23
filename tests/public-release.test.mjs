import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { hostedFixture } from "./fixtures/hosted.mjs";

const read = (file) => readFile(new URL("../" + file, import.meta.url), "utf8");
const manifest = async (file) => JSON.parse(await read(file));
const { version } = await manifest("package.json");

test("registry, local bundles and both marketplace entries agree with the release", async () => {
  for (const file of [
    "package-lock.json",
    "desktop/manifest.json",
    ".claude-plugin/plugin.json",
    "plugins/infomaniak/plugin.json",
    "plugins/infomaniak/.claude-plugin/plugin.json",
    "registry/server.json",
  ]) {
    assert.equal((await manifest(file)).version, version, file);
  }
  assert.equal((await manifest("package-lock.json")).packages[""].version, version);
  const claude = await manifest(".claude-plugin/marketplace.json");
  const codex = await manifest(".agents/plugins/marketplace.json");
  assert.equal(claude.plugins[0].version, version);
  assert.equal(claude.plugins[0].source, "./plugins/infomaniak");
  assert.equal(codex.plugins[0].source.path, claude.plugins[0].source);
  for (const file of ["README.md", "plugins/infomaniak/README.md"]) {
    const readme = await read(file);
    for (const [market, command] of [
      [claude, "claude plugin install"],
      [codex, "codex plugin add"],
    ]) {
      assert(readme.includes(command + " " + market.plugins[0].name + "@" + market.name), file);
    }
  }
  const [remote] = (await manifest("registry/server.json")).remotes;
  for (const file of ["mcp.json", ".mcp.json"]) {
    const { mcpServers } = await manifest("plugins/infomaniak/" + file);
    assert.equal(mcpServers.infomaniak.url, remote.url, file);
  }
  for (const file of [
    "README.md",
    "desktop/README.md",
    "docs/onboarding.md",
    "docs/distribution.md",
  ]) {
    const docs = await read(file);
    for (const match of docs.matchAll(
      /infomaniak-(?:ai|plugin-(?:portable|openai))-(\d+\.\d+\.\d+)\.(?:tgz|mcpb|zip)/g,
    )) {
      assert.equal(match[1], version, file);
    }
  }
});

test("public instructions distinguish inspection from write access and link this release", async (t) => {
  const f = await hostedFixture(t);
  const capabilities = await (await f.request("/api/capabilities")).json();
  const status = await (await f.request("/clients/status.json")).json();
  const home = await (await f.request("/")).text();
  const clients = await (await f.request("/clients")).text();
  const reference = await (await f.request("/llms.txt")).text();
  assert.equal(capabilities.version, version);
  assert.equal(status.service_version, version);
  const release = "https://github.com/leonhoulier/infomaniak-ai/releases/tag/v" + version;
  for (const text of [home, clients, reference]) assert(text.includes(release));
  assert(home.includes('itemprop="softwareVersion" content="' + version + '"'));
  assert(clients.includes('href="/guides/claude-code">Claude Code</a>'));
  assert.match(reference, /Inspect a domain grants read-only checks/);
  assert.match(reference, /choose Prepare changes/);
  assert.doesNotMatch(reference, /naming a domain.*permits change previews/i);
  assert.equal(f.api.calls.length, 0);
});

test("the client list keeps a working Claude link without the hosted guides", async (t) => {
  const f = await hostedFixture(t, { resourceWrites: false });
  const html = await (await f.request("/clients")).text();
  assert(html.includes('href="/clients/claude">Claude Code</a>'));
  assert.equal((await f.request("/clients/claude")).status, 200);
  assert.equal(f.api.calls.length, 0);
});

test("the public Operations link helps signed-out visitors without revealing activity", async (t) => {
  const f = await hostedFixture(t);
  const preview = await f.json("/api/v1/plans", {
    operation: "dns.record.create",
    arguments: {
      account_id: 10,
      zone: "example.com",
      source: "staging",
      type: "A",
      target: "192.0.2.7",
      ttl: 300,
    },
  });
  const { plan } = await preview.json();
  const own = await f.request("/operations", { headers: { cookie: "ik_manage=" + f.browser } });
  assert((await own.text()).includes(plan.id));
  const calls = f.api.calls.length;
  for (const cookie of ["", "ik_manage=" + "x".repeat(43)]) {
    const headers = { cookie };
    const page = await f.request("/operations", { headers });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.match(page.headers.get("x-robots-tag"), /noindex/);
    assert.equal(page.headers.get("set-cookie"), null);
    const html = await page.text();
    assert(html.includes('href="/#setup">Set up your connection</a>'));
    for (const privateValue of [plan.id, f.id, f.csrf, "Fixture AI", "Account 10", "example.com"])
      assert(!html.includes(privateValue));
    for (const path of ["/operations/" + plan.id, "/connections/" + f.id + "/access"]) {
      const denied = await f.request(path, { headers });
      assert.equal(denied.status, 400);
      assert(!(await denied.text()).includes("Fixture AI"));
    }
  }
  assert.equal(f.api.calls.length, calls);
});

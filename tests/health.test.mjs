import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedFixture } from "./fixtures/hosted.mjs";
import { HEALTH_SCOPE } from "../dist/hosted-resources.js";
import { verifyHealth } from "../dist/hosted-health.js";
import { dnsReport } from "../dist/registry.js";

async function setup(t) {
  const calls = [];
  const site = {
    site_id: 99,
    account_id: 10,
    fqdn: "example.com",
    has_ssl: true,
    ssl_expired_at: Math.floor(Date.now() / 1000) - 300,
    has_outdated_applications: true,
    has_dns_error: true,
    administrator_email: "hidden@example.org",
    has_sender_email_spf: false,
  };
  const bucket = {
    bucket: "archives",
    id: "archive-bucket",
    project: { public_cloud_id: 12, id: 121 },
    is_public: true,
    versioning_enabled: false,
    object_lock_enabled: false,
    replication_enabled: true,
    public_url: "https://private.example",
    secret: "DO NOT RETURN",
  };
  const clouds = [{ public_cloud_id: 12, account_id: 10 }];
  const api = {
    request: async (method, path) => {
      calls.push(path);
      assert.equal(method, "GET");
      if (
        path ===
        "/1/web_hostings/sites?account_id=10&with=infos,application,diagnostic_dns&per_page=100"
      )
        return [
          site,
          { ...site, account_id: 20, fqdn: "other.example", directory: "private-path" },
        ];
      if (path === "/1/public_clouds?account_id=10&per_page=100") return clouds;
      if (
        path === "/1/public_clouds/s3aas?account_id=10&with=projects&per_page=100" ||
        path === "/1/public_clouds/12/projects/121/s3aas?per_page=100"
      )
        return [bucket, { ...bucket, id: "secret-id", bucket: "unselected" }];
      assert.fail(path);
    },
  };
  const f = await hostedFixture(t, { api: () => api });
  f.grant.scopes = ["infomaniak:read", HEALTH_SCOPE];
  f.grant.resources = {
    zones: [],
    mailboxes: [],
    health: await verifyHealth(api, 10, {
      zones: [],
      sites: ["example.com"],
      buckets: ["archives"],
    }),
  };
  f.store.put("grant", f.id, f.grant, f.grant.expires);
  const read = (operation, args) =>
    f.json("/api/v1/reads", { operation, arguments: { account_id: 10, ...args } });
  return { f, read, site, bucket, calls, clouds, api };
}
test("site audit reports certificate expiry and outdated applications, with no neighbour or contact data", async (t) => {
  const { read, site } = await setup(t);
  const response = await read("website.audit", {});
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.doesNotMatch(JSON.stringify(result), /hidden|other.example|private-path/);
  assert.equal(result.data.sites.length, 1);
  assert.deepEqual(
    result.data.sites[0].findings.map((f) => f.code),
    ["ssl_expired", "dns_error", "sender_spf", "outdated_applications"],
  );
  delete site.has_outdated_applications;
  delete site.ssl_expired_at;
  const partial = (await (await read("website.audit", { site: "example.com" })).json()).data
    .sites[0];
  assert.deepEqual(partial.unknown, ["ssl_expires_at", "has_outdated_applications"]);
  site.applications = [{ site_id: 99, is_update_available: true, settings: "do not expose" }];
  const derived = (await (await read("website.audit", {})).json()).data.sites[0];
  assert.equal(derived.has_outdated_applications, true);
  assert.doesNotMatch(JSON.stringify(derived), /settings|do not expose/);
  site.site_id++;
  assert.equal((await read("website.audit", {})).status, 403);
});
test("S3 audit checks settings only and follows the exact verified account, project and bucket", async (t) => {
  const { read, clouds, bucket, calls } = await setup(t);
  const result = await (await read("storage.audit", { bucket: "archives" })).json();
  assert.equal(result.data.versioning_enabled, false);
  assert.equal(result.data.findings.length, 4);
  assert(result.data.findings.some((f) => f.code === "replication_mirrors_deletes"));
  assert.doesNotMatch(JSON.stringify(result), /unselected|secret|private|DO NOT RETURN/);
  assert(!calls.some((path) => path.includes("/objects") || path.includes("credentials")));
  bucket.project.id++;
  assert.equal((await read("storage.audit", { bucket: "archives" })).status, 403);
  bucket.project.id--;
  clouds[0].account_id = 20;
  assert.equal((await read("storage.audit", { bucket: "archives" })).status, 403);
});
test("consented inspections reject other names, account, unknown arguments and permission increases before transport", async (t) => {
  const { read, f, calls } = await setup(t);
  const before = calls.length;
  for (const [operation, args] of [
    ["storage.audit", { bucket: "unselected" }],
    ["website.audit", { site: "other.example" }],
    ["website.audit", { site: "example.com/foo" }],
    ["storage.audit", { bucket: "archives", account_id: 20 }],
    ["website.audit", { objects: true }],
  ]) {
    assert((await read(operation, args)).status >= 400);
  }
  assert.equal(calls.length, before);
  const changed = await f.form("/connections/" + f.id + "/access", {
    csrf: f.csrf,
    checks: "Website · other.example",
  });
  assert.equal(changed.status, 303);
  assert.equal((await read("website.audit", { site: "other.example" })).status, 403);
  assert.equal((await read("storage.audit", { bucket: "archives" })).status, 403);
  assert(!f.store.get("grant", f.id).scopes.includes(HEALTH_SCOPE));
  assert.equal(calls.length, before);
});
test("moving an address flags dependent MX and SPF records without returning unrelated TXT values", async () => {
  const rows = [
    [".", "MX", "10 mail.example.com."],
    ["mail", "A", "192.0.2.1"],
    [".", "TXT", "v=spf1 a -all"],
    [".", "TXT", "unrelated-private-token"],
    ["_dmarc", "CNAME", "policy.example.net."],
  ];
  const result = await dnsReport(
    {
      request: async () =>
        rows.map(([source, type, target], i) => ({ source, type, target, id: i + 1, ttl: 3600 })),
    },
    { account_id: 10, zone: "example.com" },
  );
  for (const code of ["mx_web_dependency", "spf_web_dependency", "dmarc_delegated"])
    assert(
      result.findings.some((f) => f.code === code),
      code,
    );
  assert(!result.findings.some((f) => f.code === "dmarc_missing"));
  assert.doesNotMatch(JSON.stringify(result), /unrelated-private-token/);
  assert(
    result.findings.every(
      (f) => f.action !== "reviewed_plan" && f.source.article_updated_at && f.next_step,
    ),
  );
});

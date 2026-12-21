import { z } from "zod";
import type { Grant } from "./hosted-oauth.js";
import { HEALTH_SCOPE, DNS_SCOPE, domainName, accountProducts } from "./hosted-resources.js";
import { list, object, type Api } from "./provider.js";
import { boundedResult, PluginError } from "./errors.js";
import { dnsReport, guide } from "./registry.js";

export interface HealthResources {
  zones: string[];
  sites: { name: string; id: number }[];
  buckets: { name: string; cloud: number; project: number; id: string }[];
}
const id = z.number().int().positive().safe();
const domain = z.string().max(254).transform(domainName);
const bucketName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
  .refine((v) => !v.includes(".."));
export const AUDITS = ["dns.audit", "website.audit", "storage.audit"] as const;
export type Audit = (typeof AUDITS)[number];
const missing = () =>
  new PluginError(
    "inspection_required",
    "This connection can list services. Reconnect and choose Inspect a domain to run this audit. Select the domain, site or bucket there. If the choice is missing, allow the health read scope in the client.",
  );
const changed = () =>
  new PluginError(
    "ownership_changed",
    "The selected resource could not be matched uniquely to this account. Check its name and permissions in Manager, then reconnect.",
  );
function only<T>(rows: T[]): T {
  if (rows.length !== 1) throw changed();
  return rows[0]!;
}
const sitesOf = async (api: Api, account: number) =>
  list(
    await api.request(
      "GET",
      "/1/web_hostings/sites?account_id=" +
        account +
        "&with=infos,application,diagnostic_dns&per_page=100",
    ),
  )
    .map(object)
    .filter((r) => r.account_id === account);
function siteFor(rows: Record<string, unknown>[], name: string) {
  const site = only(
    rows.filter(
      (r) => typeof r.fqdn === "string" && r.fqdn.toLowerCase().replace(/\.$/, "") === name,
    ),
  );
  if (!id.safeParse(site.site_id).success) throw changed();
  return site;
}
async function bucketsOf(api: Api, account: number, names: string[]) {
  const clouds = list(
    await api.request("GET", "/1/public_clouds?account_id=" + account + "&per_page=100"),
  )
    .map(object)
    .filter((r) => r.account_id === account);
  const rows = list(
    await api.request(
      "GET",
      "/1/public_clouds/s3aas?account_id=" + account + "&with=projects&per_page=100",
    ),
  ).map(object);
  return names.map((name) => {
    const row = only(rows.filter((r) => r.bucket === name)),
      project = object(row.project),
      cloud = project.public_cloud_id;
    if (
      !id.safeParse(cloud).success ||
      !id.safeParse(project.id).success ||
      typeof row.id !== "string" ||
      !row.id ||
      row.id.length > 200
    )
      throw changed();
    only(clouds.filter((c) => c.public_cloud_id === cloud));
    return { name, cloud: Number(cloud), project: Number(project.id), id: row.id };
  });
}
export async function verifyHealth(
  api: Api,
  account: number,
  input: { zones: string[]; sites: string[]; buckets: string[] },
): Promise<HealthResources> {
  const zones = [...new Set(input.zones.map(domainName))],
    sites = [...new Set(input.sites.map(domainName))],
    buckets = [...new Set(input.buckets.map((n) => bucketName.parse(n)))];
  if (zones.length + sites.length + buckets.length > 20)
    throw new PluginError("invalid_input", "Choose up to 20 resources to inspect per connection.");
  if (zones.length) {
    const products = await accountProducts(api, account);
    for (const name of zones)
      only(
        products.filter(
          (p) =>
            p.service_name === "domain" &&
            String(p.customer_name).toLowerCase().replace(/\.$/, "") === name,
        ),
      );
  }
  const rows = sites.length ? await sitesOf(api, account) : [];
  return {
    zones,
    sites: sites.map((name) => ({ name, id: Number(siteFor(rows, name).site_id) })),
    buckets: buckets.length ? await bucketsOf(api, account, buckets) : [],
  };
}
export function healthFor(grant: Grant) {
  return grant.scopes?.includes(HEALTH_SCOPE) ? grant.resources?.health : undefined;
}
export function auditEligible(grant: Grant) {
  const h = healthFor(grant);
  return Boolean(
    h?.zones.length ||
    h?.sites.length ||
    h?.buckets.length ||
    (grant.scopes?.includes(DNS_SCOPE) && grant.resources?.zones.length),
  );
}
export function visibleResources(grant: Grant) {
  const resources = grant.resources;
  if (!resources) return null;
  const { health: _, ...others } = resources;
  const h = healthFor(grant);
  return h
    ? {
        ...others,
        health: {
          zones: h.zones,
          sites: h.sites.map((s) => s.name),
          buckets: h.buckets.map((b) => b.name),
        },
      }
    : others;
}
export function healthDescriptors(grant: Grant) {
  const h = healthFor(grant);
  if (!h) return [];
  const zones = [
    ...new Set([
      ...h.zones,
      ...(grant.scopes?.includes(DNS_SCOPE) ? (grant.resources?.zones ?? []) : []),
    ]),
  ];
  const schema = (
    operation: Audit,
    summary: string,
    field: string,
    names: string[],
    optional = false,
  ) => ({
    operation,
    summary,
    implemented: true,
    policy_enabled: true,
    write: false,
    input_schema: {
      type: "object",
      properties: {
        account_id: { type: "integer", const: grant.account },
        [field]: { type: "string", enum: names },
      },
      required: optional ? ["account_id"] : ["account_id", field],
      additionalProperties: false,
    },
  });
  return [
    ...(zones.length
      ? [
          schema(
            "dns.audit",
            "Check a stored DNS zone for mail delivery, SPF, DKIM, DMARC, MX and website migration risks.",
            "zone",
            zones,
          ),
        ]
      : []),
    ...(h.sites.length
      ? [
          schema(
            "website.audit",
            "Review website health, DNS, SSL certificate expiry, sender SPF and outdated applications. Omit site for all selected sites.",
            "site",
            h.sites.map((s) => s.name),
            true,
          ),
        ]
      : []),
    ...(h.buckets.length
      ? [
          schema(
            "storage.audit",
            "Check a Public Cloud S3 backup bucket for public access, versioning, Object Lock and replication.",
            "bucket",
            h.buckets.map((b) => b.name),
          ),
        ]
      : []),
  ];
}
const flag = (v: unknown) => (typeof v === "boolean" ? v : null);
const days = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
// Some site listings omit the aggregate flag. A partial application list can
// establish a positive finding but never a clean bill of health.
function outdated(row: Record<string, unknown>) {
  const apps = Array.isArray(row.applications) ? row.applications : [];
  const flags = apps.map((a) =>
    a &&
    typeof a === "object" &&
    !Array.isArray(a) &&
    (a.site_id === undefined || a.site_id === row.site_id)
      ? flag(a.is_update_available)
      : null,
  );
  if (flags.includes(true)) return true;
  return (
    flag(row.has_outdated_applications) ??
    (row.count_applications === flags.length && flags.every((v) => v === false) ? false : null)
  );
}
function website(row: Record<string, unknown>, now: number) {
  const stamp = days(row.ssl_expired_at),
    expiry = stamp && stamp < 253402300800 ? stamp * 1000 : null;
  const flags = {
    has_ssl: flag(row.has_ssl),
    ssl_expires_at: expiry ? new Date(expiry).toISOString() : null,
    has_dns_error: flag(row.has_dns_error),
    has_sender_email_spf: flag(row.has_sender_email_spf),
    has_outdated_applications: outdated(row),
  };
  const findings: Record<string, unknown>[] = [];
  if (flags.has_ssl === false || (expiry && expiry <= now + 30 * 86400000))
    findings.push({
      code:
        flags.has_ssl === false
          ? "ssl_missing"
          : expiry! <= now
            ? "ssl_expired"
            : "ssl_expires_soon",
      next_step: "Check the certificate and renewal in Manager.",
      action: "manager",
      source: guide(2306, "2026-12-09"),
    });
  if (flags.has_dns_error)
    findings.push({
      code: "dns_error",
      next_step: "Check the site DNS diagnostic against the active name servers.",
      action: "manager",
      source: guide(2026, "2026-12-09"),
    });
  if (flags.has_sender_email_spf === false)
    findings.push({
      code: "sender_spf",
      next_step: "Check which service sends mail for this website before adjusting SPF.",
      action: "manager",
      source: guide(2199, "2026-12-17"),
    });
  if (flags.has_outdated_applications)
    findings.push({
      code: "outdated_applications",
      next_step: "Back up the site, then review the application updates in Manager.",
      action: "manager",
      source: guide(2226, "2026-12-14"),
    });
  return {
    site: row.fqdn,
    ...flags,
    unknown: Object.entries(flags)
      .filter(([, v]) => v === null)
      .map(([k]) => k),
    findings,
  };
}
function storage(row: Record<string, unknown>) {
  const flags = {
    is_public: flag(row.is_public),
    versioning_enabled: flag(row.versioning_enabled),
    replication_enabled: flag(row.replication_enabled),
    object_lock_enabled: flag(row.object_lock_enabled),
  };
  const findings: Record<string, unknown>[] = [];
  const add = (code: string, next_step: string) =>
    findings.push({
      code,
      next_step,
      action: "manager",
      source: {
        url: "https://news.infomaniak.com/en/new-s3-object-storage-public-cloud/",
        article_published_at: "2026-11-06",
        checked_at: "2026-12-21",
      },
    });
  if (flags.is_public)
    add("public_access", "Confirm public access is intentional before storing backups.");
  if (flags.versioning_enabled === false)
    add("versioning_off", "Review versioning and the cost of retaining older versions.");
  if (flags.object_lock_enabled === false)
    add(
      "object_lock_off",
      "Review retention requirements before enabling Object Lock. Locked versions can prevent intentional deletion.",
    );
  if (flags.replication_enabled)
    add(
      "replication_mirrors_deletes",
      "Replication can copy deletions. Verify independent retention and test restoring an older version.",
    );
  if (flags.replication_enabled === false)
    add("single_location", "Check whether you need an independent copy in a second location.");
  return {
    bucket: row.bucket,
    ...flags,
    unknown: Object.entries(flags)
      .filter(([, v]) => v === null)
      .map(([k]) => k),
    retention_days: days(row.object_lock_retention_days),
    retention_years: days(row.object_lock_retention_years),
    findings,
    limits:
      "Bucket settings alone cannot prove individual objects are locked, a backup is complete or a restore will work. No objects, access keys or files were read.",
  };
}
/** A GET-only projection. Validate account, resource and live grant again on every read. */
export async function inspectHealth(grant: Grant, api: Api, input: unknown, now: number) {
  const { operation, arguments: a } = z
    .object({ operation: z.enum(AUDITS), arguments: z.record(z.string(), z.unknown()).default({}) })
    .strict()
    .parse(input);
  const h = healthFor(grant);
  if (!h) throw missing();
  if (a.account_id !== undefined && a.account_id !== grant.account) throw changed();
  const account_id = z.literal(grant.account);
  let data: unknown;
  if (operation === "dns.audit") {
    if (!h.zones.length) throw missing();
    const args = z.object({ account_id, zone: domain }).strict().parse(a);
    if (!h.zones.includes(args.zone)) throw missing();
    await verifyHealth(api, grant.account, { zones: [args.zone], sites: [], buckets: [] });
    data = await dnsReport(api, args);
  } else if (operation === "website.audit") {
    const { site } = z.object({ account_id, site: domain.optional() }).strict().parse(a);
    const selected = h.sites.filter((s) => site === undefined || s.name === site);
    if (!selected.length) throw missing();
    const rows = await sitesOf(api, grant.account);
    data = {
      checked_at: new Date(now).toISOString(),
      basis:
        "Infomaniak Web Hosting site metadata. Null fields are unavailable. No public certificate or uptime probe was run.",
      sites: selected.map((s) => {
        const row = siteFor(rows, s.name);
        if (row.site_id !== s.id) throw changed();
        return website(row, now);
      }),
    };
  } else {
    const { bucket } = z.object({ account_id, bucket: bucketName }).strict().parse(a);
    const b = h.buckets.find((r) => r.name === bucket);
    if (!b) throw missing();
    const [identity] = await bucketsOf(api, grant.account, [bucket]);
    if (identity?.id !== b.id || identity.cloud !== b.cloud || identity.project !== b.project)
      throw changed();
    const rows = list(
      await api.request(
        "GET",
        "/1/public_clouds/" + b.cloud + "/projects/" + b.project + "/s3aas?per_page=100",
      ),
    ).map(object);
    const row = only(rows.filter((r) => r.bucket === bucket));
    if (row.id !== b.id) throw changed();
    data = { checked_at: new Date(now).toISOString(), ...storage(row) };
  }
  return boundedResult({ operation, data }, [grant.token]);
}

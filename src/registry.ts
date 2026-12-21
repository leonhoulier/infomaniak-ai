import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import type { Backend } from "./backend.js";
import type { Principal, ResourceKind } from "./access.js";
import { digest } from "./access.js";
import { PluginError } from "./errors.js";
import { list, object, type Api } from "./provider.js";

// Plan hashes must not depend on the machine's locale or ICU version.
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => compare(a, b))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "null";
}
export const fingerprint = (value: unknown): string => digest(canonical(value));
export type Args = Record<string, unknown>;
export interface RequestSpec {
  method: "POST" | "PUT" | "DELETE";
  path: string;
  body?: Args;
}
export interface Change {
  before: unknown;
  after: unknown;
  request: RequestSpec;
  impact: string;
  recovery: string;
  resource: string;
}
export interface Operation {
  id: string;
  product: string;
  summary: string;
  method: string;
  path: string;
  input: z.ZodObject;
  revision: string;
  write: boolean;
  /** Infomaniak-specific facts a model needs to use this operation correctly. */
  notes?: string[];
  requiresBackend?: boolean;
  resource?: (args: Args) => { kind: ResourceKind; key: string };
  read?: (api: Api, args: Args, principal: Principal, backend?: Backend) => Promise<unknown>;
  inspect?: (api: Api, args: Args, planId?: string) => Promise<unknown>;
  change?: (args: Args, before: unknown) => Change;
  matches?: (actual: unknown, expected: unknown) => boolean;
}
const id = z.number().int().positive().safe();
const zone = z
  .string()
  .min(3)
  .max(253)
  .regex(/^(?=.{3,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/)
  .refine((s) => !s.includes(".."));
const local = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9!#$&'*+_=\-\x5e\x60{|}~.]+$/)
  .refine((s) => s !== "." && s !== ".." && !s.includes(".."));
const email = z
  .string()
  .email()
  .max(254)
  .refine((s) => !/[\r\n]/.test(s));
const base = { account_id: id };
const dns = { ...base, zone };
const mail = { ...base, mail_hosting_id: id, mailbox_name: local };
const ttl = z.number().int().min(60).max(86400);
const value = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => !/[\r\n\0]/.test(s));
const dnsFields = {
  source: z
    .string()
    .min(1)
    .max(253)
    .regex(/^(?:\.|[A-Za-z0-9_*][A-Za-z0-9_*.\-]*)$/)
    .refine((s) => !s.includes("..")),
  type: z.enum(["A", "AAAA", "CNAME", "MX", "TXT", "SRV", "CAA", "NS"]),
  target: value,
  ttl,
};
const dnsBase = (a: Args): string => "/2/zones/" + encodeURIComponent(String(a.zone)) + "/records";
const mailBase = (a: Args): string =>
  "/1/mail_hostings/" +
  a.mail_hosting_id +
  "/mailboxes/" +
  encodeURIComponent(String(a.mailbox_name));
const scopeDns = (a: Args): { kind: ResourceKind; key: string } => ({
  kind: "zones",
  key: String(a.zone),
});
const scopeDnsWrite = (a: Args): { kind: ResourceKind; key: string } =>
  typeof (a.source ?? a.expected_source) === "string"
    ? { kind: "dns_names", key: String(a.zone) + ":" + String(a.source ?? a.expected_source) }
    : scopeDns(a);
const scopeMail = (a: Args): { kind: ResourceKind; key: string } =>
  a.mailbox_name === undefined
    ? { kind: "mail_hostings", key: String(a.mail_hosting_id) }
    : { kind: "mailboxes", key: String(a.mail_hosting_id) + ":" + String(a.mailbox_name) };
const sorted = <T>(array: T[]): T[] => array.sort((a, b) => compare(canonical(a), canonical(b)));
const bool = (v: unknown): boolean => {
  if ([true, 1, "1", "true"].includes(v as never)) return true;
  if ([false, 0, "0", "false"].includes(v as never)) return false;
  throw new PluginError("invalid_response", "Provider returned an unknown boolean representation.");
};
async function dnsState(api: Api, a: Args): Promise<unknown> {
  return sorted(
    list(await api.request("GET", dnsBase(a))).map((v) => {
      const r = object(v);
      if (
        !Number.isSafeInteger(r.id) ||
        (typeof r.source !== "string" && r.source !== null) ||
        typeof r.type !== "string" ||
        typeof r.target !== "string" ||
        !Number.isSafeInteger(r.ttl)
      )
        throw new PluginError(
          "invalid_response",
          "Incomplete DNS records cannot be used for a write plan.",
        );
      return { id: r.id, source: r.source || ".", type: r.type, target: r.target, ttl: r.ttl };
    }),
  );
}
const aliasBase = (a: Args) => "/2" + mailBase(a).slice(2) + "/aliases";
export const legacyAliasInput = z.object({ ...mail, alias: local }).strict();
const aliasName = local
  .refine((s) => /^[a-zA-Z0-9._-]+$/.test(s))
  .transform((s) => s.toLowerCase());
type Alias = { address: string; status: "enabled" | "disabled" };
function normalizedAliases(rows: Alias[]) {
  const entries = sorted(rows);
  return {
    aliases: entries.map((r) => r.address),
    entries,
    enabled_alias: entries.some((r) => r.status === "enabled"),
  };
}
async function aliasState(api: Api, a: Args): Promise<unknown> {
  const rows = list(await api.request("GET", aliasBase(a))).map(object);
  let domain: string | undefined;
  if (rows.some((r) => typeof r.address === "string" && r.address.includes("@"))) {
    const box = object(await api.request("GET", mailBase(a)));
    const full = String(box.mailbox ?? box.email)
      .toLowerCase()
      .split("@");
    if (full.length !== 2 || !full[1] || full[0] !== String(a.mailbox_name).toLowerCase())
      throw new PluginError("invalid_response", "The mailbox domain could not be verified.");
    domain = full[1];
  }
  const seen = new Set<string>();
  return normalizedAliases(
    rows.map((row) => {
      const parts = typeof row.address === "string" ? row.address.toLowerCase().split("@") : [];
      const address = parts[0];
      if (
        !address ||
        !local.safeParse(address).success ||
        parts.length > 2 ||
        (parts.length === 2 && parts[1] !== domain) ||
        seen.has(address) ||
        (row.status !== "enabled" && row.status !== "disabled")
      )
        throw new PluginError(
          "invalid_response",
          "Alias identity or status is ambiguous. Review the mailbox in Manager.",
        );
      seen.add(address);
      return { address, status: row.status };
    }),
  );
}
// Only used by reconciliation of previously sent v1 mutations.
export async function legacyAliasState(api: Api, a: Args): Promise<unknown> {
  const data = object(await api.request("GET", mailBase(a) + "/aliases"));
  return {
    enabled_alias: bool(data.enabled_alias),
    aliases: sorted(
      list(data.aliases).map((v) => {
        if (typeof v !== "string") throw new PluginError("invalid_response", "Invalid alias list.");
        return v.split("@")[0]!;
      }),
    ),
  };
}
async function dnsWriteState(api: Api, a: Args): Promise<unknown> {
  const records = list(await dnsState(api, a)),
    source = a.source ?? a.expected_source;
  return typeof source === "string" ? records.filter((r) => object(r).source === source) : records;
}
async function forwardState(api: Api, a: Args): Promise<unknown> {
  const data = object(await api.request("GET", mailBase(a) + "/forwarding_addresses"));
  return {
    is_enabled: bool(data.is_enabled),
    has_dont_deliver: bool(data.has_dont_deliver),
    has_forward_spam: bool(data.has_forward_spam),
    redirect_addresses: sorted(
      list(data.redirect_adresses ?? data.redirect_addresses).map((v) => {
        const e = typeof v === "string" ? v : object(v).email;
        return email.parse(e);
      }),
    ),
  };
}
/** Decode DNS TXT presentation quoting; unsupported or malformed input stays exact. */
export function txtData(value: string): string {
  if (!value.startsWith('"')) return value;
  const bytes: Buffer[] = [];
  let i = 0;
  try {
    while (i < value.length) {
      if (value[i++] !== '"') return value;
      let closed = false;
      while (i < value.length) {
        const char = value[i++];
        if (char === '"') {
          closed = true;
          break;
        }
        if (char === "\\") {
          if (i >= value.length) return value;
          const decimal = value.slice(i, i + 3);
          if (/^[0-9]{3}$/.test(decimal)) {
            const n = Number(decimal);
            if (n > 255) return value;
            bytes.push(Buffer.from([n]));
            i += 3;
          } else {
            const point = String.fromCodePoint(value.codePointAt(i)!);
            bytes.push(Buffer.from(point));
            i += point.length;
          }
        } else {
          const point = String.fromCodePoint(value.codePointAt(i - 1)!);
          bytes.push(Buffer.from(point));
          i += point.length - 1;
        }
      }
      if (!closed) return value;
      if (i < value.length && !/\s/.test(value[i]!)) return value;
      while (i < value.length && /\s/.test(value[i]!)) i++;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
  } catch {
    return value;
  }
}
export function dnsTargetValue(type: string, target: string): string {
  if (type === "TXT") return txtData(target);
  if (["CNAME", "NS"].includes(type)) return target.trim().toLowerCase().replace(/\.$/, "");
  if (type === "MX") {
    const match = /^(\d+)\s+(\S+)$/.exec(target.trim());
    if (match) return Number(match[1]) + " " + match[2]!.toLowerCase().replace(/\.$/, "");
  }
  if (type === "AAAA" && isIP(target) === 6)
    return new URL("http://[" + target + "]").hostname.slice(1, -1);
  return target;
}
const recordsMatch = (a: unknown, b: unknown): boolean => {
  const semantic = (data: unknown) =>
    sorted(
      list(data).map((v) => {
        const { id: _, ...rest } = object(v);
        if (typeof rest.type === "string" && typeof rest.target === "string")
          rest.target = dnsTargetValue(rest.type, rest.target);
        return rest;
      }),
    );
  return canonical(semantic(a)) === canonical(semantic(b));
};
const recoveryDns =
  "Restoring a record is a new approved change. DNS caches can retain old values until TTL expiry; no universal undo or atomicity is promised.";
const recoveryMail =
  "Restoring this configuration requires a separate approved change. Already delivered, forwarded or rejected mail cannot be recalled.";
/** Product fields worth showing; the rest is billing and rights metadata. */
export function productSummary(value: unknown): Record<string, unknown> {
  const r = object(value);
  return Object.fromEntries(
    [
      "id",
      "account_id",
      "service_id",
      "service_name",
      "customer_name",
      "internal_name",
      "expired_at",
      "is_locked",
      "has_maintenance",
      "has_operation_in_progress",
    ]
      .filter((k) => Object.hasOwn(r, k))
      .map((k) => [k, r[k]]),
  );
}
const mailboxSummary = (value: unknown): Record<string, unknown> => {
  const r = object(value);
  return {
    mailbox_name: r.mailbox_name,
    email: r.mailbox,
    type: r.type ?? null,
    is_free_mail: r.is_free_mail,
    is_limited: r.is_limited,
  };
};
function mutation(o: Omit<Operation, "revision" | "write">): Operation {
  return { ...o, revision: "1", write: true };
}
function reading(o: Omit<Operation, "revision" | "write">): Operation {
  return { ...o, revision: "1", write: false };
}
const operations: Operation[] = [
  reading({
    id: "accounts.list",
    notes: [
      "An account ID is not a product ID, a mail hosting ID or a service_id; never substitute one for another.",
    ],
    product: "Core Resources",
    summary: "List only the accounts granted to this connection.",
    method: "GET",
    path: "/1/accounts",
    input: z.object(base).strict(),
    read: async (api, _a, p) =>
      list(await api.request("GET", "/1/accounts"))
        .map(object)
        .filter((r) => p.accounts.includes(Number(r.id)))
        .map((r) => ({ id: r.id, name: r.name ?? r.customer_name ?? "" })),
  }),
  reading({
    id: "products.list",
    notes: [
      "service_name tells products apart: domain, email_hosting, hosting (some accounts report web hosting as web_hosting), cloud (VPS / Cloud Server, service_id 25; not OpenStack Public Cloud).",
      "For an email_hosting product, id is the mail_hosting_id used by mail operations.",
      "expired_at is a Unix timestamp in UTC; the Manager shows local time.",
    ],
    product: "Core Resources",
    summary: "Inspect products in an explicitly granted account.",
    method: "GET",
    path: "/1/products",
    input: z.object(base).strict(),
    read: async (api, a) =>
      list(
        await api.request("GET", "/1/products?account_id=" + a.account_id + "&per_page=1000"),
      ).map(productSummary),
  }),
  reading({
    id: "dns.records.list",
    notes: [
      'The zone apex has source "." in the API; zone files write it as @.',
      'MX priority is part of the target ("10 mx.example.com"); there is no priority field.',
      "TXT targets can include their quotes; compare targets literally.",
    ],
    product: "Domain & Zone",
    summary: "Inspect the complete DNS record list in a granted zone.",
    method: "GET",
    path: "/2/zones/{zone}/records",
    resource: scopeDns,
    input: z.object(dns).strict(),
    read: dnsState,
  }),
  reading({
    id: "mail.mailboxes.list",
    notes: [
      "mailbox_name is the part before @; pass it, not the full address, to mailbox operations.",
      "mail_hosting_id is the email_hosting product id, not the account id.",
    ],
    product: "Mail Services",
    summary: "List mailbox names and addresses in a granted mail hosting.",
    method: "GET",
    path: "/1/mail_hostings/{mail_hosting_id}/mailboxes",
    resource: scopeMail,
    input: z.object({ ...base, mail_hosting_id: id }).strict(),
    read: async (api, a) =>
      list(
        await api.request(
          "GET",
          "/1/mail_hostings/" + a.mail_hosting_id + "/mailboxes?per_page=1000",
        ),
      ).map(mailboxSummary),
  }),
  reading({
    id: "mail.mailbox.get",
    notes: ["mailbox_name is the part before @."],
    product: "Mail Services",
    summary: "Inspect mailbox metadata without users, messages or credential fields.",
    method: "GET",
    path: "/1/mail_hostings/{mail_hosting_id}/mailboxes/{mailbox_name}",
    resource: scopeMail,
    input: z.object(mail).strict(),
    read: async (api, a) => mailboxSummary(await api.request("GET", mailBase(a))),
  }),
  reading({
    id: "mail.aliases.list",
    notes: [
      "The entries list gives the local part and enabled or disabled status. Supply just the local part to add or remove one alias.",
    ],
    product: "Mail Services",
    summary: "Inspect aliases for a mailbox in a granted hosting.",
    method: "GET",
    path: "/2/mail_hostings/{service_mail}/mailboxes/{mailbox}/aliases",
    resource: scopeMail,
    input: z.object(mail).strict(),
    read: aliasState,
  }),
  reading({
    id: "mail.forwarding.get",
    notes: [
      "has_dont_deliver=true means no local copy is kept: mail only goes to the recipients.",
      "Recipients with is_enabled=false forward nothing.",
      "Mailbox forwarding is separate from hosting-level redirections.",
    ],
    product: "Mail Services",
    summary: "Inspect forwarding recipients and delivery flags.",
    method: "GET",
    path: "/1/mail_hostings/{mail_hosting_id}/mailboxes/{mailbox_name}/forwarding_addresses",
    resource: scopeMail,
    input: z.object(mail).strict(),
    read: forwardState,
  }),
  mutation({
    id: "dns.record.create",
    product: "Domain & Zone",
    summary: "Plan one DNS record creation; requires independent approval.",
    method: "POST",
    path: "/2/zones/{zone}/records",
    resource: scopeDnsWrite,
    input: z
      .object({ ...dns, ...dnsFields })
      .strict()
      .superRefine((a, ctx) => {
        if ((a.type === "A" && isIP(a.target) !== 4) || (a.type === "AAAA" && isIP(a.target) !== 6))
          ctx.addIssue({ code: "custom", message: "IP address does not match record type" });
      }),
    inspect: dnsWriteState,
    matches: recordsMatch,
    change: (a, b) => {
      const after = { source: a.source, type: a.type, target: a.target, ttl: a.ttl };
      return {
        before: b,
        after: sorted([...list(b), after]),
        request: { method: "POST", path: dnsBase(a), body: after },
        resource: "dns:" + a.zone,
        impact:
          "Create a public DNS record. DNS changes can affect websites, mail and service verification.",
        recovery: recoveryDns,
      };
    },
  }),
  mutation({
    id: "dns.record.update",
    notes: ["Only target and TTL change; a different source or type needs delete + create."],
    product: "Domain & Zone",
    summary: "Plan a DNS target/TTL update; source/type changes require a different record.",
    method: "PUT",
    path: "/2/zones/{zone}/records/{record}",
    resource: scopeDnsWrite,
    input: z
      .object({
        ...dns,
        record_id: id,
        expected_source: dnsFields.source
          .optional()
          .describe(
            "Required for a named DNS grant; must match the existing record source. This does not rename the record.",
          ),
        target: value.optional(),
        ttl: ttl.optional(),
      })
      .strict()
      .refine((a) => a.target !== undefined || a.ttl !== undefined),
    inspect: dnsWriteState,
    matches: recordsMatch,
    change: (a, b) => {
      const rows = list(b).map(object),
        row = rows.find((r) => r.id === a.record_id);
      if (!row) throw new PluginError("resource_not_found", "The selected record is absent.");
      if (
        typeof a.target === "string" &&
        ((row.type === "A" && isIP(a.target) !== 4) ||
          (row.type === "AAAA" && isIP(a.target) !== 6))
      )
        throw new PluginError(
          "invalid_input",
          "The new address does not match the existing record type.",
        );
      const body = {
        ...(a.target !== undefined ? { target: a.target } : {}),
        ...(a.ttl !== undefined ? { ttl: a.ttl } : {}),
      };
      return {
        before: b,
        after: sorted(rows.map((r) => (r.id === a.record_id ? { ...r, ...body } : r))),
        request: { method: "PUT", path: dnsBase(a) + "/" + a.record_id, body },
        resource: "dns:" + a.zone,
        impact:
          "Change an existing DNS target/TTL; this may interrupt service. The public update API does not change source/type.",
        recovery: recoveryDns,
      };
    },
  }),
  mutation({
    id: "dns.record.delete",
    product: "Domain & Zone",
    summary: "Plan deletion of one exact DNS record.",
    method: "DELETE",
    path: "/2/zones/{zone}/records/{record}",
    resource: scopeDnsWrite,
    input: z
      .object({ ...dns, record_id: id, expected_source: dnsFields.source.optional() })
      .strict(),
    inspect: dnsWriteState,
    matches: recordsMatch,
    change: (a, b) => {
      if (!list(b).some((v) => object(v).id === a.record_id))
        throw new PluginError("resource_not_found", "The selected record is absent.");
      return {
        before: b,
        after: list(b).filter((v) => object(v).id !== a.record_id),
        request: { method: "DELETE", path: dnsBase(a) + "/" + a.record_id },
        resource: "dns:" + a.zone,
        impact: "Delete this DNS record. This can interrupt websites, mail or verification.",
        recovery: recoveryDns,
      };
    },
  }),
];
for (const action of ["add", "delete"] as const)
  operations.push(
    mutation({
      id: "mail.alias." + action,
      product: "Mail Services",
      summary: "Plan " + action + " of one mailbox alias.",
      method: action === "add" ? "POST" : "DELETE",
      path:
        "/2/mail_hostings/{service_mail}/mailboxes/{mailbox}/aliases" +
        (action === "delete" ? "/{alias}" : ""),
      resource: scopeMail,
      input: z.object({ ...mail, alias: aliasName }).strict(),
      inspect: aliasState,
      change: (a, b) => {
        const entries = list(object(b).entries) as Alias[];
        if (entries.some((r) => r.address === a.alias) === (action === "add"))
          throw new PluginError("no_change", "The alias is already in the requested state.");
        return {
          before: b,
          after: normalizedAliases(
            action === "add"
              ? [...entries, { address: String(a.alias), status: "enabled" }]
              : entries.filter((r) => r.address !== a.alias),
          ),
          request:
            action === "add"
              ? { method: "POST", path: aliasBase(a), body: { alias: a.alias } }
              : {
                  method: "DELETE",
                  path: aliasBase(a) + "/" + encodeURIComponent(String(a.alias)),
                },
          resource: "mail:" + a.mail_hosting_id + ":" + a.mailbox_name,
          impact:
            "Change which addresses reach this mailbox. Adding an alias expects the new address to be enabled. Infomaniak may notify mailbox users when aliases change. Existing aliases and delivery state are included in the precondition.",
          recovery: recoveryMail,
        };
      },
    }),
  );
for (const action of ["add", "delete"] as const)
  operations.push(
    mutation({
      id: "mail.forwarding." + action,
      product: "Mail Services",
      summary: "Plan " + action + " of one mailbox forwarding recipient.",
      method: action === "add" ? "POST" : "DELETE",
      path:
        "/1/mail_hostings/{mail_hosting_id}/mailboxes/{mailbox_name}/forwarding_addresses" +
        (action === "delete" ? "/{redirect_addresses}" : ""),
      resource: scopeMail,
      input: z.object({ ...mail, redirect_address: email }).strict(),
      inspect: forwardState,
      change: (a, b) => {
        const before = object(b),
          recipients = list(before.redirect_addresses) as string[];
        if (recipients.includes(String(a.redirect_address)) === (action === "add"))
          throw new PluginError(
            "no_change",
            "The forwarding recipient is already in the requested state.",
          );
        return {
          before: b,
          after: {
            ...before,
            is_enabled: action === "add" || recipients.length > 1,
            redirect_addresses: sorted(
              action === "add"
                ? [...recipients, String(a.redirect_address)]
                : recipients.filter((v) => v !== a.redirect_address),
            ),
          },
          request:
            action === "add"
              ? {
                  method: "POST",
                  path: mailBase(a) + "/forwarding_addresses",
                  body: { redirect_address: a.redirect_address },
                }
              : {
                  method: "DELETE",
                  path:
                    mailBase(a) +
                    "/forwarding_addresses/" +
                    encodeURIComponent(String(a.redirect_address)),
                },
          resource: "mail:" + a.mail_hosting_id + ":" + a.mailbox_name,
          impact:
            "Change an external recipient of future mail. Adding a recipient enables forwarding; removing the last recipient disables it. Forwarded messages cannot be recalled.",
          recovery: recoveryMail,
        };
      },
    }),
  );
operations.push(
  mutation({
    id: "mail.forwarding.update",
    notes: ["Disabling forwarding removes every recipient; the plan shows the loss."],
    product: "Mail Services",
    summary: "Plan forwarding settings, including recipient loss when forwarding is disabled.",
    method: "PUT",
    path: "/1/mail_hostings/{mail_hosting_id}/mailboxes/{mailbox_name}/forwarding_addresses",
    resource: scopeMail,
    input: z
      .object({
        ...mail,
        is_enabled: z.boolean().optional(),
        has_dont_deliver: z.boolean().optional(),
        has_forward_spam: z.boolean().optional(),
        redirect_addresses: z
          .array(email)
          .min(1)
          .max(100)
          .refine((a) => new Set(a).size === a.length)
          .optional(),
      })
      .strict()
      .refine(
        (a) =>
          Object.keys(a).length > 3 &&
          !(a.is_enabled === false && a.redirect_addresses !== undefined),
      ),
    inspect: forwardState,
    change: (a, b) => {
      const { account_id: _, mail_hosting_id: __, mailbox_name: ___, ...body } = a;
      const before = object(b),
        after = { ...before, ...body };
      if (a.is_enabled === false) after.redirect_addresses = [];
      if (Array.isArray(after.redirect_addresses))
        after.redirect_addresses = sorted([...after.redirect_addresses]);
      return {
        before: b,
        after,
        request: { method: "PUT", path: mailBase(a) + "/forwarding_addresses", body },
        resource: "mail:" + a.mail_hosting_id + ":" + a.mailbox_name,
        impact:
          "Change mail delivery. Disabling forwarding removes all existing forwarding addresses; has_dont_deliver=true prevents local delivery.",
        recovery: recoveryMail,
      };
    },
  }),
);
for (const [name, backendName, fields, scope] of [
  ["vps.list", "infomaniak_list_vps", { ...base }, undefined],
  [
    "vps.firewall.get",
    "infomaniak_get_vps_firewall",
    { ...base, vps_id: id },
    (a: Args) => ({ kind: "vps" as const, key: String(a.vps_id) }),
  ],
] as const)
  operations.push(
    reading({
      id: name,
      product: "VPS (reviewed MCP adapter)",
      notes: [
        "cloud products are VPS. The public API offers list and firewall reads; there is no lifecycle (start/stop/reboot) API.",
      ],
      summary: "Use the existing reviewed token-only MCP read for " + name + ".",
      method: "GET",
      path: name === "vps.list" ? "/2/vps" : "/2/vps/{vps_id}/firewall",
      requiresBackend: true,
      input: z.object(fields).strict(),
      ...(scope ? { resource: scope } : {}),
      read: async (_api, a, _p, backend) => {
        if (!backend)
          throw new PluginError(
            "operation_unavailable",
            "Configure a reviewed MCP backend for VPS support.",
          );
        const catalogue = await backend.catalogue();
        if (
          !catalogue.tools.some(
            (t) => t.name === "infomaniak_get_vps_firewall" && t.annotations?.readOnlyHint === true,
          )
        )
          throw new PluginError(
            "operation_unavailable",
            "The selected backend lacks reviewed token-only VPS support.",
          );
        const response = await backend.read(backendName, a);
        if (response.isError)
          throw new PluginError(
            "provider_error",
            "The reviewed backend could not complete this read.",
          );
        return response.structuredContent ?? { content: response.content };
      },
    }),
  );
// ---------------------------------------------------------------------------
// Read-only diagnostics. They combine reads; none of them can write.
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
const apexName = (zone: string, source: string): string =>
  source === "." || source === "@" ? zone : source + "." + zone;
const host = (v: string): string => v.trim().toLowerCase().replace(/\.$/, "");
const unquote = (v: string): string =>
  v
    .trim()
    .replace(/"\s+"/g, "")
    .replace(/^"(.*)"$/s, "$1");
interface Finding {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
}
/** Mail-authentication and record hygiene checks on one zone's stored records. */
export function auditRecords(records: Array<Record<string, unknown>>): Finding[] {
  const at = (type: string, source: string) =>
    records.filter(
      (r) =>
        String(r.type).toUpperCase() === type &&
        String(r.source || ".")
          .toLowerCase()
          .replace(/^@$/, ".") === source,
    );
  const findings: Finding[] = [];
  const add = (code: string, severity: Finding["severity"], message: string) =>
    findings.push({ code, severity, message });
  const spf = at("TXT", ".").filter((r) => /^v=spf1(?:\s|$)/i.test(unquote(String(r.target))));
  const mx = at("MX", ".").map((r) => host(String(r.target).replace(/^\d+\s+/, "")));
  if (spf.length === 0)
    add(
      "spf_missing",
      "warning",
      "No apex SPF policy was found in the stored zone. Check which services send mail for this domain.",
    );
  if (spf.length > 1)
    add("spf_multiple", "error", "Multiple apex SPF policies can cause a permanent SPF error.");
  for (const r of spf) {
    const value = unquote(String(r.target));
    if (/\s\+all\b/.test(value))
      add(
        "spf_allows_all",
        "error",
        "SPF contains +all, which allows any sender reaching that rule.",
      );
    if (mx.includes("mta-gw.infomaniak.ch") && !value.includes("include:spf.infomaniak.ch"))
      add(
        "spf_missing_infomaniak",
        "warning",
        "Inbound mail uses Infomaniak. Verify the outgoing servers before deciding whether to include spf.infomaniak.ch.",
      );
  }
  const dmarc = at("TXT", "_dmarc").filter((r) =>
    /^v=DMARC1(?:\s*;|$)/i.test(unquote(String(r.target))),
  );
  if (dmarc.length > 1)
    add(
      "dmarc_multiple",
      "error",
      "Multiple DMARC policies can prevent receivers from applying the intended policy.",
    );
  else if (at("CNAME", "_dmarc").length)
    add(
      "dmarc_delegated",
      "info",
      "_dmarc points elsewhere. Check the target before adding any record.",
    );
  else if (dmarc.length === 0) add("dmarc_missing", "warning", "No DMARC record at _dmarc.");
  else if (dmarc.some((r) => /;\s*p=none\b/i.test(unquote(String(r.target)))))
    add(
      "dmarc_monitor_only",
      "info",
      "DMARC requests monitoring. Receiving servers can still filter mail.",
    );
  const dkim = records.filter(
    (r) =>
      /^(?:.*\.)?_domainkey$/i.test(String(r.source ?? "")) &&
      ["TXT", "CNAME", "NS"].includes(String(r.type)),
  );
  if (dkim.some((r) => r.type === "NS"))
    add(
      "dkim_delegated",
      "info",
      "An NS record delegates DKIM lookups. Check the delegated name servers.",
    );
  else if (dkim.length === 0 && mx.length > 0)
    add(
      "dkim_not_found",
      "info",
      "No DKIM records were found here. Verify the active selector with the mail service.",
    );
  if (mx.length === 0)
    add(
      "mx_missing",
      "info",
      "No apex MX is stored. Senders can fall back to the domain address, so confirm the intended mail routing.",
    );
  else if (mx.includes(""))
    add(
      "mx_null",
      "info",
      "A null MX can intentionally disable incoming email. Check whether this domain should receive mail.",
    );
  if (at("CNAME", ".").length > 0)
    add(
      "apex_cname",
      "error",
      "CNAME at the apex conflicts with the zone's NS/SOA and MX records.",
    );
  const low = records.filter((r) => Number(r.ttl) < 300 && r.type !== "NS");
  if (low.length > 0) add("low_ttl", "info", low.length + " record(s) have a TTL under 300 s.");
  return findings;
}
/** Dated references are release metadata. docs_read retrieves the current guide. */
export function guide(id: number, date: string) {
  return {
    url: "https://faq.infomaniak.com/" + id,
    article_updated_at: date,
    checked_at: "2026-12-21",
  };
}
export async function dnsReport(api: Api, a: Args, writable = false) {
  const records = list(await dnsState(api, a)).map(object);
  const detected = auditRecords(records);
  const domain = String(a.zone);
  const mailHosts = records
    .filter((r) => r.type === "MX" && [".", "@"].includes(String(r.source)))
    .map((r) => host(String(r.target).replace(/^\d+\s+/, "")));
  if (
    mailHosts.includes(domain) ||
    records.some(
      (r) =>
        ["A", "AAAA", "CNAME"].includes(String(r.type)) &&
        mailHosts.includes(host(apexName(domain, String(r.source)))),
    )
  ) {
    detected.push({
      code: "mx_web_dependency",
      severity: "warning",
      message:
        "A mail exchanger points at a host in this zone. Changing its address during a web move could reroute incoming mail.",
    });
  }
  if (
    records.some(
      (r) =>
        r.type === "TXT" &&
        /^v=spf1\s/i.test(unquote(String(r.target))) &&
        /\s[+~?-]?a(?:\s|\/|$)/i.test(unquote(String(r.target))),
    )
  ) {
    detected.push({
      code: "spf_web_dependency",
      severity: "warning",
      message:
        "An SPF a mechanism depends on the domain address. A website move can change which senders pass SPF.",
    });
  }
  const findings = detected.map((f) => {
    const source = f.code.startsWith("spf")
      ? guide(2199, "2026-12-17")
      : f.code.startsWith("dkim")
        ? guide(841, "2026-12-17")
        : f.code.startsWith("dmarc")
          ? guide(1552, "2026-12-17")
          : f.code.startsWith("mx")
            ? guide(2110, "2026-12-17")
            : guide(2026, "2026-12-09");
    const manager =
      f.code.includes("delegated") ||
      ["dkim_not_found", "mx_null", "dmarc_monitor_only", "low_ttl"].includes(f.code);
    const next = f.code.startsWith("spf")
      ? "Confirm all sending services before preparing a single SPF policy."
      : f.code.startsWith("dkim")
        ? "Check the signing selector and delegation with the mail service."
        : f.code.startsWith("dmarc")
          ? "Check reporting and sender alignment before setting an enforcement policy."
          : f.code.startsWith("mx")
            ? "Confirm the incoming mail host before changing web addresses or name servers."
            : "Check the record and its TTL against the planned website move.";
    return {
      ...f,
      source,
      next_step: next,
      action: manager ? "manager" : writable ? "reviewed_plan" : "permission_required",
    };
  });
  return {
    zone: domain,
    records: records.length,
    checked_at: new Date().toISOString(),
    basis: "Infomaniak stored DNS zone",
    checks: [
      "MX routing",
      "SPF",
      "DKIM selectors and delegation",
      "DMARC",
      "apex CNAME",
      "TTL",
      "website move dependencies",
    ],
    findings,
    move_check:
      "Preserve MX, SPF, DKIM, DMARC and the addresses used by mail hosts. Compare the public answers before changing name servers.",
    limits:
      "This checks stored configuration only. It cannot confirm public DNS, message delivery, DKIM signing, spam placement or sender reputation.",
  };
}
const RESOLVERS = { google: "8.8.8.8", cloudflare: "1.1.1.1", quad9: "9.9.9.9" } as const;
/** Swappable for tests; real lookups go to the three public resolvers directly. */
export const lookup = {
  query: async (server: string, name: string, type: string): Promise<unknown[]> => {
    // Two tries: with one, about a fifth of healthy lookups time out.
    const resolver = new Resolver({ timeout: 3000, tries: 2 });
    resolver.setServers([server]);
    return (await resolver.resolve(name, type)) as unknown[];
  },
};
function caa(flag: unknown, tag: unknown, value: unknown): string {
  if (
    !Number.isInteger(flag) ||
    Number(flag) < 0 ||
    Number(flag) > 255 ||
    typeof tag !== "string" ||
    !/^[a-z0-9]+$/i.test(tag) ||
    typeof value !== "string"
  )
    throw new PluginError("invalid_response", "Invalid CAA record representation.");
  return `${flag} ${tag.toLowerCase()} ${JSON.stringify(value)}`;
}
function caaTarget(target: string): string {
  const match = /^(\d{1,3})\s+([a-z0-9]+)\s+(.+)$/i.exec(target.trim());
  if (!match) throw new PluginError("invalid_response", "Invalid CAA target.");
  const raw = match[3]!;
  let value = raw;
  if (raw.startsWith('"')) {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new PluginError("invalid_response", "Unsupported CAA quoted value.");
    }
  } else if (/\s|"/.test(raw)) {
    throw new PluginError("invalid_response", "Invalid CAA unquoted value.");
  }
  return caa(Number(match[1]), match[2], value);
}
function answer(type: string, v: unknown): string {
  if (type === "MX" && v && typeof v === "object") {
    const r = v as { priority?: unknown; exchange?: unknown };
    return r.priority + " " + host(String(r.exchange));
  }
  if (type === "TXT" && Array.isArray(v)) return v.join("");
  if (type === "CAA") {
    const r = object(v),
      tags = Object.entries(r).filter(([key]) => key !== "critical");
    if (tags.length !== 1)
      throw new PluginError("invalid_response", "Expected one CAA property tag.");
    return caa(r.critical, tags[0]![0], tags[0]![1]);
  }
  return ["CNAME", "NS"].includes(type) ? host(String(v)) : String(v);
}
function zoneValue(type: string, target: string): string {
  if (type === "CAA") return caaTarget(target);
  if (type === "MX") {
    const [priority, exchange] = target.trim().split(/\s+/, 2);
    return priority + " " + host(String(exchange));
  }
  if (type === "TXT") return unquote(target);
  return ["CNAME", "NS"].includes(type) ? host(target) : target.trim();
}
operations.push(
  reading({
    id: "domains.expiry",
    product: "Domain & Zone",
    summary: "List domain registrations with UTC expiry dates and days left.",
    method: "GET",
    path: "/1/products?service_name=domain",
    notes: [
      "Dates are UTC; the Manager shows local time.",
      "Expiry is registration expiry, not DNS or certificate expiry.",
    ],
    input: z.object({ ...base, warn_days: z.number().int().min(1).max(365).default(30) }).strict(),
    read: async (api, a) => {
      const now = Date.now();
      return sorted(
        list(
          await api.request(
            "GET",
            "/1/products?account_id=" + a.account_id + "&service_name=domain&per_page=1000",
          ),
        ).map((v) => {
          const r = object(v),
            at = Number(r.expired_at);
          const known = Number.isFinite(at) && at > 0;
          // Status from the timestamp itself: 12 hours past expiry is expired, not "0 days left".
          const days = known ? Math.trunc((at * 1000 - now) / DAY) || 0 : null;
          return {
            domain: r.customer_name,
            product_id: r.id,
            expires_at_utc: days === null ? null : new Date(at * 1000).toISOString(),
            days_left: days,
            status:
              days === null
                ? "unknown"
                : at * 1000 <= now
                  ? "expired"
                  : days <= Number(a.warn_days)
                    ? "expiring"
                    : "ok",
          };
        }),
      ).sort((x, y) => (x.days_left ?? Infinity) - (y.days_left ?? Infinity));
    },
  }),
  reading({
    id: "dns.audit",
    product: "Domain & Zone",
    summary: "Check one zone's SPF, DMARC, DKIM, MX, apex CNAME and TTLs from its stored records.",
    method: "GET",
    path: "/2/zones/{zone}/records?view=audit",
    resource: scopeDns,
    notes: [
      "Findings describe the stored zone, not delivery or signing tests.",
      "_domainkey delegated by NS (common on Infomaniak mail) means DKIM lives on those servers.",
    ],
    input: z.object(dns).strict(),
    read: async (api, a, principal) =>
      dnsReport(
        api,
        a,
        principal.operations.includes("dns.record.create") &&
          principal.resources.zones[String(a.zone)]?.writable === true &&
          principal.writes === "enabled",
      ),
  }),
  reading({
    id: "dns.propagation",
    product: "Domain & Zone",
    summary:
      "Ask Google, Cloudflare and Quad9 for one name in a granted zone and compare with the zone.",
    method: "GET",
    path: "/2/zones/{zone}/records?view=propagation",
    resource: scopeDns,
    notes: [
      "A failed or empty lookup counts as disagreement.",
      "Agreement among three resolvers is not proof of global propagation; caches hold old values until TTL expiry.",
    ],
    input: z
      .object({
        ...dns,
        source: dnsFields.source.default("."),
        type: z.enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "CAA"]).default("A"),
      })
      .strict(),
    read: async (api, a) => {
      const type = String(a.type),
        source = String(a.source);
      const expected = [
        ...new Set(
          list(await dnsState(api, a))
            .map(object)
            .filter((r) => r.source === source && r.type === type)
            .map((r) => zoneValue(type, String(r.target))),
        ),
      ].sort(compare);
      const name = apexName(String(a.zone), source);
      const results = await Promise.all(
        Object.entries(RESOLVERS).map(async ([resolver, ip]) => {
          try {
            const answers = [
              ...new Set((await lookup.query(ip, name, type)).map((v) => answer(type, v))),
            ].sort(compare);
            return { resolver, ip, answers, error: answers.length ? null : "no answer" };
          } catch (e) {
            const code = (e as { code?: unknown }).code;
            return {
              resolver,
              ip,
              answers: [] as string[],
              error: typeof code === "string" ? code : "lookup failed",
            };
          }
        }),
      );
      const first = canonical(results[0]!.answers);
      const agree = results.every((r) => r.error === null && canonical(r.answers) === first);
      return {
        name,
        type,
        zone_values: expected,
        resolvers: results,
        resolvers_agree: agree,
        matches_zone: agree && expected.length > 0 ? first === canonical(expected) : null,
      };
    },
  }),
);
export const OPERATIONS = new Map(operations.map((o) => [o.id, o]));
export function inputSchema(operation: Operation): Record<string, unknown> {
  return z.toJSONSchema(operation.input, { target: "draft-7", io: "input" });
}
export function requireOperation(id: string): Operation {
  const op = OPERATIONS.get(id);
  if (!op)
    throw new PluginError(
      "operation_denied",
      "This operation is catalogued only or has no reviewed handler. It cannot execute.",
    );
  return op;
}

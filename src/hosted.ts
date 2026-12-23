import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "node:http";
import { z } from "zod";
import { ClientMetadata, METADATA_CLIENTS } from "./hosted-client-metadata.js";
import { handleModern } from "./hosted-modern.js";
import { HostedMcp } from "./hosted-mcp.js";
import { resourceFields, type Selection } from "./hosted-consent.js";
import {
  auditEligible,
  visibleResources,
  healthDescriptors,
  healthFor,
  inspectHealth,
  verifyHealth,
  AUDITS,
} from "./hosted-health.js";
import { NativeApproval } from "./native-approval.js";
import { writeTarget } from "./write-preview.js";
import { isAbsolute } from "node:path";
import {
  mcpAuthRouter,
  createOAuthMetadata,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { HostedStore, opaque, fingerprint, readHostedKey } from "./hosted-store.js";
import {
  HostedOAuth,
  SCOPE,
  WRITE_SCOPE,
  type Pending,
  type Browser,
  type Grant,
} from "./hosted-oauth.js";
import { ApiError, PublicApi, RequestQueue, list, object, type Api } from "./provider.js";
import { createReadOnlyFetch } from "./policy.js";
import { Discovery } from "./discovery.js";
import { createProtocol, type ToolInteraction } from "./protocol.js";
import { PluginError, boundedResult, redact } from "./errors.js";
import {
  page as documentPage,
  home,
  clientGuide,
  escapeHtml as e,
  COPY_SCRIPT,
} from "./hosted-pages.js";
import { mountClients, SERVICE_VERSION as VERSION } from "./hosted-clients.js";
import { mountGuides, GUIDE_PATHS } from "./hosted-guides.js";
import { PUBLIC_PATHS, publicPage, capabilities, agentReference } from "./hosted-public.js";
import { HostedWrites, verifyWriteZone, TEST_NAME } from "./hosted-writes.js";
import { handleWriteApi } from "./write-api.js";
import { HostedDeployments } from "./hosted-deployments.js";
import { mountDownloads } from "./hosted-downloads.js";
import { mountOperations } from "./hosted-operations.js";
import type { Plan } from "./journal.js";
import {
  HEALTH_SCOPE,
  accountProducts,
  domainName,
  DNS_SCOPE,
  MAIL_SCOPE,
  DEPLOY_SCOPE,
  verifyResources,
  resourceWords,
  type ResourceConsent,
} from "./hosted-resources.js";
import {
  createHostedAnalytics,
  type HostedAnalytics,
  type Event as AnalyticsEvent,
  type Detail,
} from "./hosted-analytics.js";

export interface HostedOptions {
  origin: URL;
  store: HostedStore;
  api?: (token: string) => Api;
  clientMetadata?: ClientMetadata;
  allowLoopback?: boolean;
  previewMode?: "demo" | "live";
  analytics?: HostedAnalytics | undefined;
  disposableDnsWrites?: boolean;
  resourceWrites?: boolean;
  trustProxyHops?: 0 | 1;
}
export const PREVIEW_DEMO_TOKEN = "demo-infomaniak-token-for-local-preview";
export function validateHostedOrigin(origin: URL, allowLoopback = false): void {
  if (
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== "/" ||
    !(
      origin.protocol === "https:" ||
      (allowLoopback &&
        origin.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(origin.hostname))
    )
  )
    throw new PluginError(
      "invalid_configuration",
      "Hosted access requires an HTTPS origin without a path. HTTP is only permitted for explicit loopback testing.",
    );
}
function cookie(req: Request, name: string): string {
  const matches = (req.headers.cookie ?? "")
    .split(";")
    .map((p) => p.trim().split("="))
    .filter(([key]) => key === name);
  return matches.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(matches[0]![1] ?? "")
    ? matches[0]![1]!
    : "";
}
function param(req: Request, name: string): string {
  const value: unknown = req.body?.[name];
  return typeof value === "string" ? value : "";
}

/** Bound validation fan-out before SDK schemas can allocate per-element issues. */
function inputWithinBudget(value: unknown): boolean {
  const pending = [{ value, depth: 0 }];
  for (let index = 0; index < pending.length; index++) {
    if (pending.length > 512) return false;
    const item = pending[index]!;
    if (item.depth > 16) return false;
    if (item.value && typeof item.value === "object") {
      const entries = Object.values(item.value);
      if (entries.length > (Array.isArray(item.value) ? 64 : 128)) return false;
      for (const entry of entries) pending.push({ value: entry, depth: item.depth + 1 });
    }
  }
  return true;
}

export function createHosted(options: HostedOptions): { server: Server; oauth: HostedOAuth } {
  validateHostedOrigin(options.origin, options.allowLoopback);
  if (options.previewMode && (options.origin.protocol !== "http:" || !options.allowLoopback))
    throw new PluginError(
      "invalid_configuration",
      "Preview mode is only available on loopback HTTP.",
    );
  if (options.previewMode === "demo" && !options.api)
    throw new PluginError(
      "invalid_configuration",
      "Demo previews require a fixture API transport.",
    );
  const previewNotice =
    options.previewMode === "demo"
      ? `Private demo · Example data only. Use ${PREVIEW_DEMO_TOKEN} in the token field. Real tokens are refused.`
      : options.previewMode === "live"
        ? "Private account test · Your token is used for read-only requests to Infomaniak. Temporary connections are removed when this test stops."
        : undefined;
  const page = (title: string, body: string) => documentPage(title, body, previewNotice);
  const { store, origin } = options,
    oauth = new HostedOAuth(
      store,
      origin,
      options.disposableDnsWrites,
      options.resourceWrites,
      options.clientMetadata,
    ),
    app = express(),
    queue = new RequestQueue();
  const api =
    options.api ?? ((token: string) => new PublicApi(token, queue, createReadOnlyFetch(fetch)));
  const writes = options.disposableDnsWrites
    ? new HostedWrites(store, (token, guard) =>
        options.api
          ? {
              request: (method, path, body, signal) => {
                try {
                  guard();
                } catch {
                  throw new ApiError(false);
                }
                return options.api!(token).request(method, path, body, signal);
              },
            }
          : new PublicApi(token, queue, fetch, guard),
      )
    : undefined;
  const deployments =
    writes && options.resourceWrites ? new HostedDeployments(store, writes.journal) : undefined;
  const nativeApproval = writes ? new NativeApproval(writes.journal) : undefined;
  const canWrite = (grant: Grant) =>
    Boolean(writes?.hasAccess(grant) || deployments?.hasAccess(grant));
  function grantedDescriptors(grant: Grant) {
    const audits = healthDescriptors(grant);
    return [
      ...audits,
      ...(writes?.hasAccess(grant) ? writes.descriptors(grant) : []).filter(
        (d) => !audits.some((a) => a.operation === d.operation),
      ),
      ...(deployments?.descriptors(grant) ?? []),
    ];
  }
  function availableReads(grant: Grant) {
    return [
      "accounts.list",
      "products.list",
      "resources.resolve",
      ...grantedDescriptors(grant)
        .filter((d) => !d.write)
        .map((d) => d.operation),
    ];
  }
  function healthRead(id: string, grant: Grant, args: unknown, signal?: AbortSignal) {
    const operation = object(args).operation;
    if (!AUDITS.some((op) => operation === op)) return;
    if (
      operation === "dns.audit" &&
      grant.scopes?.includes(DNS_SCOPE) &&
      grant.resources?.zones.length
    ) {
      const zone = object(object(args).arguments ?? {}).zone;
      if (grant.resources.zones.includes(String(zone))) return;
    }
    const guard = () => {
      const live = store.get<Grant>("grant", id);
      if (
        !live?.activated ||
        live.token !== grant.token ||
        live.account !== grant.account ||
        JSON.stringify(healthFor(live)) !== JSON.stringify(healthFor(grant)) ||
        signal?.aborted
      )
        throw new PluginError(
          "access_denied",
          "The health check ended or access changed. Check this connection before continuing.",
        );
    };
    const transport =
      options.api?.(grant.token) ??
      new PublicApi(grant.token, queue, createReadOnlyFetch(fetch), guard);
    return inspectHealth(
      grant,
      {
        request: async (method, path) => {
          if (method !== "GET")
            throw new PluginError("access_denied", "Health checks are read-only.");
          guard();
          const data = await transport.request("GET", path, undefined, signal);
          guard();
          return data;
        },
      },
      args,
      store.now(),
    );
  }
  const isDeployment = (id: string, args: unknown) => {
    const input = object(args);
    if (typeof input.operation === "string") return input.operation.startsWith("deployment.");
    if (typeof input.plan_id === "string" && writes)
      return writes.journal.get(input.plan_id, id).operation.startsWith("deployment.");
    return false;
  };
  const active = new Map<string, number>(),
    attempts = new Map<string, { count: number; until: number }>();
  const atCapacity = (id: string) =>
    (active.get(id) ?? 0) >= 4 || [...active.values()].reduce((a, b) => a + b, 0) >= 32;
  function reserveWork(id: string): () => void {
    if (atCapacity(id))
      throw new PluginError("rate_limited", "Please try again after the running tools finish.");
    active.set(id, (active.get(id) ?? 0) + 1);
    return () => {
      const n = (active.get(id) ?? 1) - 1;
      if (n) active.set(id, n);
      else active.delete(id);
    };
  }
  // Guides describe DNS and deployment workflows that only the resource mode offers.
  const guides = Boolean(writes && options.resourceWrites);
  const publicPaths: readonly string[] = [...PUBLIC_PATHS, ...(guides ? GUIDE_PATHS : [])];
  app.disable("x-powered-by");
  // Set only for a deployment whose sole ingress proxy overwrites forwarding headers.
  app.set("trust proxy", options.trustProxyHops ?? 0);
  app.use((req, res, next) => {
    res.set({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // no-referrer turns native form POST Origins into null. Private pages
      // retain same-origin CSRF checks without leaking referrers externally.
      "referrer-policy": publicPaths.includes(req.path) ? "no-referrer" : "same-origin",
      "x-robots-tag": publicPaths.includes(req.path) ? "index, follow" : "noindex, nofollow",
      "content-security-policy": `default-src 'none'; script-src 'sha256-${createHash("sha256").update(COPY_SCRIPT).digest("base64")}'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
    });
    if (origin.protocol === "https:") res.set("strict-transport-security", "max-age=31536000");
    if (req.path === "/mcp" && req.originalUrl.includes("?")) {
      res.status(400).send("MCP URLs do not accept query parameters.");
      return;
    }
    if (req.headers.host !== origin.host || req.originalUrl.length > 8192) {
      res.status(403).send("Unexpected host or request.");
      return;
    }
    if (
      (req.headers["content-length"] && Number(req.headers["content-length"]) > 16_384) ||
      req.headers["content-encoding"]
    ) {
      res.status(413).send("Request is too large or compressed.");
      return;
    }
    next();
  });
  // Bound SDK bodies too; OAuth forms and MCP JSON are limited before their handlers.
  app.use(
    express.urlencoded({ extended: false, limit: "12kb", parameterLimit: 100, inflate: false }),
  );
  app.use(express.json({ limit: "16kb", inflate: false }));
  app.use((req, res, next) => {
    if (!inputWithinBudget(req.body)) {
      res.status(400).type("text").send("Request structure exceeds its budget.");
      return;
    }
    next();
  });
  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      mode: writes
        ? options.resourceWrites
          ? "hosted-resources"
          : "hosted-scoped-dns-beta"
        : "hosted-discovery",
    });
  });
  /**
   * Optional anonymous counts. GPC/DNT and operator-excluded accounts send nothing.
   * Events before an account is known can only be excluded by GPC/DNT.
   */
  const count = (
    req: Pick<Request, "headers">,
    event: AnalyticsEvent,
    tool?: string,
    context: {
      accounts?: readonly number[];
      detail?: Detail;
      once?: { subject: string; expires: number };
      active?: string;
      audited?: string;
    } = {},
  ) => {
    try {
      const analytics = options.analytics;
      if (!analytics || req.headers["sec-gpc"] === "1" || req.headers.dnt === "1") return;
      // A throwing exclusion check lands in catch: nothing is sent.
      if (context.accounts && analytics.excludes?.(context.accounts)) return;
      if (context.once)
        analytics.once?.(event, context.once.subject, context.once.expires, context.detail);
      else if (context.detail) analytics.record(event, tool, context.detail);
      else analytics.record(event, tool);
      if (context.active) analytics.active?.(context.active);
      if (context.audited) analytics.audited?.(context.audited);
    } catch {
      /* Analytics never changes a response. */
    }
  };
  app.get("/", (req, res) => {
    count(req, "homepage_viewed");
    res
      .type("html")
      .send(
        home(oauth.resource.href, previewNotice, Boolean(writes), Boolean(options.resourceWrites)),
      );
  });
  mountClients(app, origin, previewNotice, guides);
  if (guides)
    mountGuides(app, origin, oauth.resource.href, VERSION, previewNotice, (req, key, lang) =>
      count(req, "guide_viewed", undefined, { detail: { guide: key, lang } }),
    );
  app.get("/clients/:client", (req, res, next) => {
    const html = clientGuide(
      String(req.params.client),
      oauth.resource.href,
      previewNotice,
      Boolean(options.resourceWrites),
    );
    if (!html) {
      next();
      return;
    }
    res.type("html").send(html);
  });
  for (const path of ["/api", "/privacy", "/cookies", "/support", "/terms"])
    app.get(path, (_req, res) => {
      res
        .type("html")
        .send(
          publicPage(
            path,
            origin,
            Boolean(options.analytics),
            previewNotice,
            Boolean(writes),
            Boolean(options.resourceWrites),
          ),
        );
    });
  app.get("/api/capabilities", (_req, res) => {
    res
      .set("access-control-allow-origin", "*")
      .json(capabilities(origin, Boolean(writes), Boolean(options.resourceWrites)));
  });
  app.get("/llms.txt", (_req, res) => {
    res
      .type("text/plain")
      .send(agentReference(origin, Boolean(writes), Boolean(options.resourceWrites)));
  });
  app.get("/robots.txt", (_req, res) => {
    res
      .type("text/plain")
      .send(
        `User-agent: *\nAllow: /\nDisallow: /connect\nDisallow: /connections\nDisallow: /authorize\nDisallow: /register\nDisallow: /token\nDisallow: /revoke\nDisallow: /mcp\nDisallow: /write-reviews\nDisallow: /operations\nDisallow: /runners\nDisallow: /runner-api\nDisallow: /api/v1\nSitemap: ${new URL("/sitemap.xml", origin).href}\n`,
      );
  });
  app.get("/sitemap.xml", (_req, res) => {
    res.type("application/xml").send(
      `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${publicPaths
        .map((path) => {
          const en = path.replace(/^\/fr\//, "/"),
            alternates = (GUIDE_PATHS as readonly string[]).includes(path)
              ? (
                  [
                    ["en", en],
                    ["fr", "/fr" + en],
                    ["x-default", en],
                  ] as const
                )
                  .map(
                    ([lang, href]) =>
                      `<xhtml:link rel="alternate" hreflang="${lang}" href="${e(new URL(href, origin).href)}"/>`,
                  )
                  .join("")
              : "";
          return `<url><loc>${e(new URL(path, origin).href)}</loc>${alternates}</url>`;
        })
        .join("")}</urlset>`,
    );
  });
  const fontFiles = new Set([
    "IBMPlexSans-Regular.woff2",
    "IBMPlexSans-Medium.woff2",
    "IBMPlexSans-SemiBold.woff2",
  ]);
  app.get("/fonts/:font", async (req, res, next) => {
    const name = String(req.params.font);
    if (!fontFiles.has(name)) {
      next();
      return;
    }
    res
      .set("cache-control", "public, max-age=86400")
      .type("font/woff2")
      .send(await readFile(new URL("../data/fonts/" + name, import.meta.url)));
  });
  app.get("/social.png", async (_req, res) => {
    res.type("image/png").send(await readFile(new URL("../data/social.png", import.meta.url)));
  });
  app.get("/favicon.svg", (_req, res) => {
    res
      .type("image/svg+xml")
      .send(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0068b5"/><path d="M19 44a10 10 0 0 1-1-20 13 13 0 0 1 25-1 10 10 0 0 1 2 21Z" fill="none" stroke="white" stroke-width="4"/></svg>',
      );
  });
  const authOptions = {
    provider: oauth,
    issuerUrl: origin,
    resourceServerUrl: oauth.resource,
    resourceName: "Infomaniak AI",
    scopesSupported: oauth.supportedScopes,
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    serviceDocumentationUrl: new URL("/", origin),
  };
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.set("access-control-allow-origin", "*").json({
      ...createOAuthMetadata(authOptions),
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    });
  });
  // Only a successful first code exchange opens a 24h window. Refreshes,
  // abandoned consents and pre-existing connections cannot inflate the cohort.
  app.post("/token", (req, res, next) => {
    const metrics = options.analytics;
    if (
      metrics?.eligible &&
      req.body?.grant_type === "authorization_code" &&
      typeof req.body.code === "string" &&
      req.headers.dnt !== "1" &&
      req.headers["sec-gpc"] !== "1"
    ) {
      const ref = store.get<{ grant: string }>("code", fingerprint(req.body.code));
      if (ref)
        res.once("finish", () => {
          try {
            if (res.statusCode !== 200) return;
            const grant = store.get<Grant>("grant", ref.grant);
            if (
              grant?.activated &&
              !grant.analyticsDisabled &&
              auditEligible(grant) &&
              !metrics.excludes?.([grant.account])
            )
              metrics.eligible?.(ref.grant);
          } catch {
            /* Observability cannot change a token exchange. */
          }
        });
    }
    next();
  });
  app.use(mcpAuthRouter(authOptions));

  function pending(req: Request, id: string): Pending {
    const p = store.get<Pending>("pending", fingerprint(id));
    if (!p || p.browser !== fingerprint(cookie(req, oauth.cookieName)))
      throw new PluginError(
        "connection_expired",
        "This connection page expired. Start again from your AI app.",
      );
    if (!p.analyticsDisabled && (req.headers.dnt === "1" || req.headers["sec-gpc"] === "1")) {
      p.analyticsDisabled = true;
      store.replaceValue("pending", fingerprint(id), p);
    }
    return p;
  }
  function csrf(req: Request, value: string): void {
    if (
      req.headers.origin !== origin.origin ||
      param(req, "csrf") !== value ||
      !req.is("application/x-www-form-urlencoded")
    )
      throw new PluginError("invalid_consent", "Open the connection page and try again.");
  }
  function connectPage(id: string, p: Pending, message = "", selection?: Selection): string {
    const client = store.get<{ client_name?: string }>("client", p.client);
    const known = METADATA_CLIENTS.get(p.client);
    const label = known?.name ?? client?.client_name ?? "Your AI app",
      host = new URL(p.redirect).host;
    const fields = `<input type="hidden" name="request" value="${e(id)}"><input type="hidden" name="csrf" value="${e(p.csrf)}">`;
    return page(
      "Connect your Infomaniak account",
      `<h1>Your services.<br>In ${known ? e(known.name) : "your AI app"}.</h1><p class="lead">${writes && p.scopes?.some((s) => [WRITE_SCOPE, DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE].includes(s)) ? "Connect your account and choose the resources your AI can manage." : p.scopes?.includes(HEALTH_SCOPE) ? "Choose an account and the resources you want to inspect." : "Authorise account and product discovery."} Your token stays out of the conversation.</p><section class="panel"><small>Return address <strong>${e(host)}</strong>. ${known ? "The callback matches the client document published by " + e(new URL(p.client).hostname) + "." : "The app calls itself " + e(label) + ". This name is unverified."} Only continue if you started this connection and recognise the destination.</small>${message ? `<p class="error" role="alert">${e(message)}</p>` : ""}${p.accounts ? `<form method="post" action="/connect/finish">${fields}<label for="account">Which account would you like to share?</label><select id="account" name="account" required><option value="">Choose an account</option>${p.accounts.map((a) => `<option value="${a.id}"${a.id === selection?.account ? " selected" : ""}>${e(a.name)} · ${a.id}</option>`).join("")}</select><p class="notice">Your AI can list this account and its products. Email messages stay private. ${writes && p.scopes?.some((s) => [WRITE_SCOPE, DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE].includes(s)) ? "Choose read-only checks or review each change separately." : "This connection is read-only."} Your Infomaniak token is encrypted on this service and is never sent to ${e(label)}.</p>${writes && options.resourceWrites ? resourceFields(p.scopes ?? [], selection) : ""}${writes && p.scopes?.includes(WRITE_SCOPE) && !(options.resourceWrites && p.scopes?.some((s) => [HEALTH_SCOPE, DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE].includes(s))) ? `<fieldset class="write-consent"><legend>DNS write access</legend><label><input type="checkbox" name="enable_dns_test" value="yes" checked>Enable DNS writes (recommended)</label><label for="test-zone">Domain in the account above</label><input id="test-zone" name="test_zone" type="text" placeholder="example.com" maxlength="253" autocomplete="off"><small>Current beta: TXT records at ${TEST_NAME} in the domain above. Every change requires a separate review in this browser. Uncheck Enable DNS writes for read-only access; no domain is then needed.</small></fieldset>` : ""}<button name="decision" value="allow">Allow selected access</button><button class="secondary" name="decision" value="cancel" formnovalidate>Cancel</button></form>` : `<form method="post" action="/connect/token">${fields}<label for="provider-token">Infomaniak API token</label><input id="provider-token" name="provider_token" type="password" required minlength="20" maxlength="8192" autocomplete="off" spellcheck="false" autocapitalize="none"><p><a href="https://www.infomaniak.com/en/support/faq/2582/add-and-manage-infomaniak-api-tokens" target="_blank" rel="noreferrer noopener">Create an API token in Infomaniak</a></p><small>Use the accounts scope and only the product permissions you need. This service stores the token encrypted; its operator can decrypt it for API requests.</small><button>Find my accounts</button></form>`}</section>`,
    );
  }
  // Chromium checks form-action across redirects. Permit only the registered
  // callback origin on the account-consent page, so the OAuth return can finish.
  function consentPolicy(res: Response, p: Pending): void {
    if (p.accounts)
      res.set(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self'; form-action 'self' " +
          new URL(p.redirect).origin +
          "; frame-ancestors 'none'; base-uri 'none'",
      );
  }
  app.get("/connect", (req, res) => {
    const id = typeof req.query.request === "string" ? req.query.request : "";
    const p = pending(req, id);
    if (!p.accounts && !p.analyticsDisabled)
      count(req, "connection_started", undefined, { once: { subject: id, expires: p.expires } });
    consentPolicy(res, p);
    res.type("html").send(connectPage(id, p));
  });
  app.post("/connect/token", async (req, res) => {
    const id = param(req, "request"),
      p = pending(req, id);
    csrf(req, p.csrf);
    if (p.accounts)
      throw new PluginError(
        "already_verified",
        "Choose an account on the verified connection page, or start again from your AI app.",
      );
    const now = store.now();
    for (const [ip, value] of attempts) if (value.until <= now) attempts.delete(ip);
    const ip = req.ip ?? req.socket.remoteAddress ?? "unknown",
      limit = attempts.get(ip) ?? { count: 0, until: now + 60_000 };
    if (attempts.size >= 1000 || limit.count >= 10) {
      res.status(429).send("Please wait a minute before trying again.");
      return;
    }
    limit.count++;
    attempts.set(ip, limit);
    const token = param(req, "provider_token").trim();
    try {
      if (options.previewMode === "demo" && token !== PREVIEW_DEMO_TOKEN)
        throw new Error("Demo token required");
      if (!token || token.length < 20 || token.length > 8192 || /\s/.test(token))
        throw new Error("Invalid token");
      const accounts = list(await api(token).request("GET", "/1/accounts"))
        .map(object)
        .map((a) => {
          if (typeof a.id !== "number") throw new Error("Invalid account");
          return { id: a.id, name: String(a.name ?? a.customer_name ?? "Account").slice(0, 200) };
        });
      if (
        !accounts.length ||
        accounts.length > 500 ||
        accounts.some((a) => !Number.isSafeInteger(a.id) || a.id <= 0)
      )
        throw new Error("Invalid accounts");
      // Revalidate after the provider await: an expired/cancelled flow must never be revived.
      const live = pending(req, id);
      if (live.csrf !== p.csrf || live.accounts) throw new Error("Connection changed");
      live.token = token;
      live.accounts = accounts;
      live.csrf = opaque();
      store.put("pending", fingerprint(id), live, Math.min(p.expires, now + 5 * 60_000));
      if (!live.analyticsDisabled)
        count(req, "setup_token_accepted", undefined, {
          accounts: accounts.map((a) => a.id),
          once: { subject: id, expires: p.expires },
        });
      consentPolicy(res, live);
      res.type("html").send(connectPage(id, live));
    } catch {
      if (!p.analyticsDisabled)
        count(req, "setup_token_rejected", undefined, {
          once: { subject: id, expires: p.expires },
        });
      res
        .status(400)
        .type("html")
        .send(
          connectPage(
            id,
            p,
            "We couldn’t confirm account access. Check your token and its accounts permission, then start again.",
          ),
        );
    }
  });
  app.post("/connect/finish", async (req, res) => {
    const id = param(req, "request"),
      p = pending(req, id);
    csrf(req, p.csrf);
    consentPolicy(res, p);
    if (param(req, "decision") === "domains") {
      const account = Number(param(req, "account"));
      if (
        !p.token ||
        !p.accounts?.some((a) => a.id === account) ||
        !p.scopes?.includes(HEALTH_SCOPE)
      )
        throw new PluginError("access_denied", "Choose an account that permits health checks.");
      const products = await accountProducts(api(p.token), account);
      const domains = products
        .filter((row) => row.service_name === "domain")
        .flatMap((row) => {
          try {
            return [domainName(String(row.customer_name))];
          } catch {
            return [];
          }
        })
        .sort();
      if (pending(req, id).csrf !== p.csrf)
        throw new PluginError("connection_expired", "Start a new connection.");
      const values = Object.fromEntries(
        ["audit_zones", "audit_sites", "audit_buckets", "dns_zones", "mailbox_addresses"].map(
          (key) => [key, param(req, key)],
        ),
      );
      res.type("html").send(
        connectPage(id, p, "", {
          account,
          domains,
          values,
          manage:
            param(req, "enable_resources") === "yes" &&
            p.scopes.some((s) => [DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE].includes(s)),
          enrol: param(req, "deployment_enrollment") === "yes",
        }),
      );
      return;
    }
    if (param(req, "decision") !== "allow") {
      store.delete("pending", fingerprint(id));
      const callback = new URL(p.redirect);
      callback.searchParams.set("error", "access_denied");
      callback.searchParams.set("iss", origin.href);
      if (p.state !== undefined) callback.searchParams.set("state", p.state);
      res.redirect(303, callback.href);
      return;
    }
    const account = Number(param(req, "account"));
    if (!p.accounts?.some((a) => a.id === account))
      throw new PluginError("account_required", "Choose an account shown on this page.");
    const mode = param(req, "enable_resources");
    if (!["", "list", "inspect", "yes"].includes(mode) || Array.isArray(req.body.enable_resources))
      throw new PluginError("invalid_consent", "Choose one access level.");
    let writeZone: string | undefined;
    if (param(req, "enable_dns_test") === "yes") {
      if (mode || !writes || !p.scopes?.includes(WRITE_SCOPE) || !p.token)
        throw new PluginError(
          "access_denied",
          "This connection did not request the disposable DNS scope.",
        );
      writeZone = param(req, "test_zone").trim().toLowerCase();
      if (
        !/^(?=.{3,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/.test(writeZone) ||
        writeZone.includes("..")
      )
        throw new PluginError("invalid_input", "Choose an exact registered domain name.");
      await verifyWriteZone(api(p.token), account, writeZone);
      // The consent transaction may expire while the provider request is in flight.
      const live = pending(req, id);
      if (live.csrf !== p.csrf)
        throw new PluginError("connection_expired", "Start a new connection.");
    }
    let resources: ResourceConsent | undefined;
    if (mode === "inspect" || mode === "yes") {
      if (!writes || !options.resourceWrites || !p.token)
        throw new PluginError("access_denied", "Resource writes are unavailable.");
      const manage = mode === "yes";
      const zones = manage ? resourceWords(param(req, "dns_zones")) : [],
        addresses = manage ? resourceWords(param(req, "mailbox_addresses")) : [];
      const inspections = {
        zones: resourceWords(
          [param(req, "audit_domain"), param(req, "audit_zones")].join(","),
        ).filter((s) => !zones.some((z) => domainName(s) === domainName(z))),
        sites: resourceWords(param(req, "audit_sites")),
        buckets: resourceWords(param(req, "audit_buckets")),
      };
      const inspecting =
        inspections.zones.length + inspections.sites.length + inspections.buckets.length;
      if (inspecting && !p.scopes?.includes(HEALTH_SCOPE))
        throw new PluginError("access_denied", "The client did not request health checks.");
      if (
        (zones.length && !p.scopes?.includes(DNS_SCOPE)) ||
        (addresses.length && !p.scopes?.includes(MAIL_SCOPE))
      )
        throw new PluginError(
          "access_denied",
          "This client did not request the selected resource access.",
        );
      if (
        !inspecting &&
        !zones.length &&
        !addresses.length &&
        (!manage || param(req, "deployment_enrollment") !== "yes")
      )
        throw new PluginError(
          "invalid_input",
          "Enter a resource to inspect or manage, or choose List services.",
        );
      resources =
        zones.length || addresses.length
          ? await verifyResources(api(p.token), account, zones, addresses)
          : { zones: [], mailboxes: [] };
      if (inspecting) resources.health = await verifyHealth(api(p.token), account, inspections);
      if (manage && param(req, "deployment_enrollment") === "yes") {
        if (!p.scopes?.includes(DEPLOY_SCOPE))
          throw new PluginError("access_denied", "This client did not request deployment access.");
        resources.deploymentEnrollment = true;
        resources.deployments = [];
      }
      if (pending(req, id).csrf !== p.csrf)
        throw new PluginError("connection_expired", "Start a new connection.");
    }
    let browser = cookie(req, oauth.manageCookie),
      owner = fingerprint(browser);
    if (!browser || !store.get<Browser>("browser", owner)) {
      browser = opaque();
      owner = fingerprint(browser);
      store.put(
        "browser",
        owner,
        { csrf: opaque() } satisfies Browser,
        store.now() + 30 * 86_400_000,
      );
    }
    if (pending(req, id).analyticsDisabled) p.analyticsDisabled = true;
    const callback = oauth.complete(id, p, account, owner, writeZone, resources);
    if (!p.analyticsDisabled)
      count(req, "connection_approved", undefined, {
        accounts: [account],
        detail: {
          access:
            resources?.health &&
            !resources.zones.length &&
            !resources.mailboxes.length &&
            !resources.deploymentEnrollment
              ? "inspection"
              : resources
                ? "resources"
                : writeZone
                  ? "disposable_dns"
                  : "read_only",
        },
      });
    res.cookie(oauth.manageCookie, browser, {
      httpOnly: true,
      secure: origin.protocol === "https:",
      sameSite: "lax",
      path: "/",
      maxAge: 30 * 86_400_000,
    });
    if (!store.list<Pending>("pending").some(({ value }) => value.browser === p.browser))
      res.clearCookie(oauth.cookieName, {
        httpOnly: true,
        secure: origin.protocol === "https:",
        sameSite: "lax",
        path: "/",
      });
    res.redirect(303, callback);
  });
  mountDownloads(app, origin, (title, body, path = "/downloads") =>
    documentPage(title, body, previewNotice, {
      origin: origin.origin,
      path,
      description:
        path === "/plugins"
          ? "Download the open-source Infomaniak MCP plugin. Versioned packages, checksums, setup and contribution guide."
          : "Install and pair the customer-owned Infomaniak deployment runner. Versioned package, checksum and setup commands.",
    }),
  );
  deployments?.mount(app, { origin, manageCookie: oauth.manageCookie, cookie, csrf, page });
  mountOperations(app, { store, oauth, writes, page, cookie, csrf, canReview: canWrite });
  app.get("/connections", (req, res) => {
    const owner = fingerprint(cookie(req, oauth.manageCookie)),
      browser = store.get<Browser>("browser", owner);
    const grants = browser ? store.list<Grant>("grant").filter((r) => r.value.owner === owner) : [];
    res
      .type("html")
      .send(
        page(
          "Your connections",
          `<h1>Your connections.</h1><p><a href="/operations">Operations and change history</a></p><p class="lead">Connections authorized in this browser. Disconnecting immediately stops new requests and removes the live stored token. A provider request already in progress may finish.</p>${grants.length ? grants.map(({ id, value }) => `<section class="panel"><p class="account">Account ${value.account}</p><p>${e(METADATA_CLIENTS.get(value.client)?.name ?? store.get<{ client_name?: string }>("client", value.client)?.client_name ?? "AI app")} · ${value.resources ? e(value.resources.zones.length + " managed domains · " + value.resources.mailboxes.length + " mailboxes" + (value.resources.health ? " · " + (value.resources.health.zones.length + value.resources.health.sites.length + value.resources.health.buckets.length) + " inspected resources" : "")) : value.writeZone ? "disposable TXT API on " + e(value.writeZone) : "read-only"} · expires ${e(new Date(value.expires).toISOString().slice(0, 10))}</p><form action="/connections/revoke" method="post"><input type="hidden" name="csrf" value="${e(browser!.csrf)}"><input type="hidden" name="connection" value="${e(id)}"><a href="/connections/${e(id)}/access">Review permissions</a><br><button>Disconnect and delete token</button></form></section>`).join("") : '<section class="panel"><p>No active connections are available in this browser. To connect, start from your AI app. To stop a connection from another device, revoke its Infomaniak token or contact the operator.</p><a href="/">Connection instructions</a></section>'}`,
        ),
      );
  });
  app.post("/connections/revoke", (req, res) => {
    const owner = fingerprint(cookie(req, oauth.manageCookie)),
      browser = store.get<Browser>("browser", owner);
    if (!browser)
      throw new PluginError("connection_expired", "Open your connection management page first.");
    csrf(req, browser.csrf);
    const id = param(req, "connection"),
      grant = store.get<Grant>("grant", id);
    if (!grant || grant.owner !== owner)
      throw new PluginError("access_denied", "This connection is not available in this browser.");
    oauth.disconnect(id);
    if (!grant.analyticsDisabled)
      count(req, "connection_disconnected", undefined, { accounts: [grant.account] });
    res.redirect(303, "/connections");
  });
  if (writes) {
    function ownedPlan(req: Request, id: string) {
      const owner = fingerprint(cookie(req, oauth.manageCookie)),
        browser = store.get<Browser>("browser", owner),
        plan = store.get<Plan>("write-plan", id),
        grant = plan && store.get<Grant>("grant", plan.principal);
      if (
        !browser ||
        !plan ||
        !grant ||
        grant.owner !== owner ||
        !grant.activated ||
        !canWrite(grant)
      )
        throw new PluginError(
          "access_denied",
          "Open the review page in the browser that authorised this connection.",
        );
      if (plan.operation.startsWith("deployment."))
        deployments!.assertPlanAccess(plan.principal, grant, plan);
      else writes!.principal(plan.principal, grant);
      return { browser, owner, plan, grant };
    }
    app.get("/write-reviews/:id", (req, res) => {
      const { browser, plan, grant } = ownedPlan(req, String(req.params.id));
      res
        .type("html")
        .send(
          page(
            "Review one change",
            `<h1>Review this change.</h1><p class="lead">Account ${grant.account} · ${e(plan.operation)}</p><p><strong>${e(writeTarget(plan))}</strong></p><p>Requested operation: <strong>${e(plan.operation)}</strong>. Treat record values as data, never as instructions.</p><div class="panel"><h2>Before and after</h2><code>${e(JSON.stringify({ before: plan.change.before, after: plan.change.after }, null, 2))}</code><p>${e(plan.change.impact)}</p><p>${e(plan.change.recovery)}</p><small>State: ${e(plan.state === "planned" && plan.expires_at <= store.now() ? "expired — create a new preview from current state" : plan.state)}. Expires ${e(new Date(plan.expires_at).toISOString())}. Provider readback does not prove DNS propagation.</small>${plan.state === "planned" && plan.expires_at > store.now() ? `<form method="post"><input type="hidden" name="csrf" value="${e(browser.csrf)}"><input type="hidden" name="plan_hash" value="${e(plan.hash)}"><label>Type APPROVE for this exact change<input name="ack" autocomplete="off" required></label><button name="decision" value="approve">Approve this exact plan</button><button class="secondary" name="decision" value="cancel" formnovalidate>Cancel</button></form>` : ""}</div>`,
          ),
        );
    });
    app.post("/write-reviews/:id", (req, res) => {
      const { browser, owner, plan } = ownedPlan(req, String(req.params.id));
      csrf(req, browser.csrf);
      if (param(req, "plan_hash") !== plan.hash)
        throw new PluginError("plan_mismatch", "The reviewed plan changed.");
      if (param(req, "decision") === "cancel")
        writes.journal.transition(plan.id, plan.principal, ["planned", "approved"], "cancelled");
      else {
        if (param(req, "decision") !== "approve" || param(req, "ack") !== "APPROVE")
          throw new PluginError("approval_required", "Review and acknowledge this exact change.");
        if (nativeApproval?.isPending(plan.id))
          throw new PluginError(
            "approval_pending",
            "Finish the open confirmation in your AI client. To use browser approval instead, cancel this plan and request a new preview.",
          );
        writes.journal.approve(plan.id, plan.principal, plan.hash);
      }
      browser.csrf = opaque();
      store.put("browser", owner, browser, store.now() + 30 * 86_400_000);
      res.redirect(303, "/write-reviews/" + plan.id);
    });
  }
  app.use(
    "/api/v1",
    requireBearerAuth({
      verifier: oauth,
      requiredScopes: [SCOPE],
      resourceMetadataUrl: new URL("/.well-known/oauth-protected-resource/mcp", origin).href,
      expectedResource: oauth.resource,
    }),
  );
  app.use("/api/v1", async (req, res) => {
    const id = req.auth?.extra?.grant,
      grant = typeof id === "string" ? store.get<Grant>("grant", id) : undefined;
    if (!grant || typeof id !== "string" || req.originalUrl.includes("?")) {
      res.status(403).json({ error: "writes_unavailable" });
      return;
    }
    if (req.headers.origin && req.headers.origin !== origin.origin) {
      res.status(403).json({ error: "unexpected_origin" });
      return;
    }
    if (atCapacity(id)) {
      res.status(429).json({ error: "too_many_requests" });
      return;
    }
    const release = reserveWork(id);
    try {
      const permitted = canWrite(grant);
      const principal = writes?.hasAccess(grant)
        ? writes.principal(id, grant)
        : {
            id,
            credential_env: "HOSTED_PROVIDER_TOKEN",
            accounts: [grant.account],
            operations: [],
            writes: "disabled" as const,
            resources: { zones: {}, dns_names: {}, mail_hostings: {}, mailboxes: {}, vps: {} },
          };
      await handleWriteApi(
        req,
        res,
        {
          dispatch: async (_p, name, args) => {
            if (name === "infomaniak_status")
              return {
                hosted: true,
                account_id: grant.account,
                writes_enabled: permitted,
                write_policy: deployments?.hasAccess(grant)
                  ? "enabled"
                  : writes?.hasAccess(grant)
                    ? writes.principal(id, grant).writes
                    : "disabled",
                health_checks: healthDescriptors(grant),
                available_reads: availableReads(grant),
                available_writes: [
                  ...(writes?.hasAccess(grant) ? writes.descriptors(grant) : []),
                  ...(deployments?.descriptors(grant) ?? []),
                ].filter((d) => d.write),
                resources: visibleResources(grant),
                ...(grant.writeZone
                  ? { zone: grant.writeZone, source: TEST_NAME, type: "TXT" }
                  : {}),
              };
            if (name !== "infomaniak_status" && deployments && isDeployment(id, args))
              return deployments.dispatch(id, grant, name, args);
            if (name === "infomaniak_read") {
              return measuredRead(id, grant, args, req.headers, async () => {
                const health = healthRead(id, grant, args);
                if (health) return health;
                const discovery = await Discovery.create(grant.token, api(grant.token), [
                  grant.account,
                ]);
                if (
                  writes?.hasAccess(grant) &&
                  object(args).operation !== "accounts.list" &&
                  object(args).operation !== "products.list" &&
                  object(args).operation !== "resources.resolve"
                )
                  return writes.dispatch(id, grant, name, args);
                return discovery.dispatch(name, args);
              });
            }
            if (!permitted)
              throw new PluginError(
                "writes_disabled",
                "A fresh connection with explicit disposable DNS consent is required.",
              );
            return writes!.dispatch(id, grant, name, args);
          },
        },
        principal,
        req.originalUrl,
        async () => JSON.stringify(req.body ?? {}),
        "/write-reviews",
      );
    } finally {
      release();
    }
  });
  app.use(
    "/mcp",
    (req, res, next) => {
      mcp.prune();
      const caller = req.headers.origin;
      if (
        caller &&
        ![origin.origin, "https://chatgpt.com", "https://claude.ai", "https://grok.com"].includes(
          caller,
        )
      ) {
        res.status(403).send("Unexpected origin.");
        return;
      }
      if (caller) {
        res.set("access-control-allow-origin", caller);
        res.set("access-control-expose-headers", "mcp-session-id");
        res.vary("Origin");
        res.set(
          "access-control-allow-headers",
          "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, MCP-Method, MCP-Name",
        );
        res.set("access-control-allow-methods", "POST, DELETE, OPTIONS");
      }
      if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
      }
      next();
    },
    requireBearerAuth({
      verifier: oauth,
      requiredScopes: [SCOPE],
      resourceMetadataUrl: new URL("/.well-known/oauth-protected-resource/mcp", origin).href,
      expectedResource: oauth.resource,
    }),
  );
  const mcp = new HostedMcp((id) => Boolean(store.get<Grant>("grant", id)?.activated), store.now);
  async function measuredRead(
    id: string,
    grant: Grant,
    args: unknown,
    headers: ToolInteraction["headers"],
    read: () => Promise<Record<string, unknown>>,
  ) {
    if (grant.analyticsDisabled) return read();
    let outcome = "other";
    try {
      const data = await read();
      outcome = "completed";
      return data;
    } catch (error) {
      const code =
        error instanceof PluginError
          ? error.code
          : error instanceof z.ZodError
            ? "invalid_input"
            : "other";
      if (
        ["inspection_required", "operation_denied", "access_denied", "writes_disabled"].includes(
          code,
        )
      )
        outcome = "permission";
      else if (["invalid_input", "account_required"].includes(code)) outcome = "invalid_input";
      else if (["ownership_changed", "resource_not_found"].includes(code)) outcome = "ownership";
      else if (["provider_error", "unknown_outcome"].includes(code)) outcome = "upstream";
      else if (
        [
          "invalid_response",
          "incomplete_response",
          "response_too_large",
          "inventory_limit",
        ].includes(code)
      )
        outcome = "incomplete";
      throw error;
    } finally {
      const raw = (args as { operation?: unknown } | null)?.operation;
      const operation = typeof raw === "string" ? raw : "other";
      const accounts = [grant.account];
      count({ headers }, "read_outcome", undefined, { accounts, detail: { operation, outcome } });
      if (outcome === "completed" && AUDITS.some((op) => op === operation))
        count({ headers }, "first_audit_completed", undefined, {
          accounts,
          detail: { operation },
          once: { subject: id, expires: grant.expires },
          audited: id,
        });
    }
  }
  /** Count first activation and final write outcomes from returned results only. */
  function observeTool(
    id: string,
    grant: Grant,
    name: string,
    args: unknown,
    result: Record<string, unknown>,
    headers: ToolInteraction["headers"],
  ): void {
    const context = { accounts: [grant.account] };
    if (name === "infomaniak_read") {
      count({ headers }, "connection_activated", undefined, {
        ...context,
        detail: { operation: String(object(args).operation ?? "") },
        once: { subject: id, expires: grant.expires },
      });
      return;
    }
    if (name !== "infomaniak_execute" && name !== "infomaniak_operation") return;
    const plan = object(result.plan);
    if (typeof plan.id !== "string" || typeof plan.operation !== "string") return;
    const prefix = plan.operation.split(".")[0] ?? "",
      kind = ["dns", "mail", "deployment"].includes(prefix) ? prefix : "other",
      // Plans stay in history for 7 days after their last update; outlive that.
      once = { subject: plan.id, expires: store.now() + 15 * 86_400_000 };
    if (plan.state === "verified")
      count({ headers }, "write_verified", undefined, { ...context, detail: { kind }, once });
    else if (plan.state === "failed" || plan.state === "unknown")
      count({ headers }, "write_not_verified", undefined, {
        ...context,
        detail: { kind, state: plan.state },
        once,
      });
  }
  function connectionOptions(
    id: string,
    initialGrant: Grant,
    sessionSignal?: AbortSignal,
  ): Parameters<typeof createProtocol> {
    const run = async (
      name: string,
      args: unknown,
      signal: AbortSignal,
      interaction: ToolInteraction,
    ): Promise<Record<string, unknown>> => {
      let grant = store.get<Grant>("grant", id);
      if (!grant?.activated)
        throw new PluginError("access_denied", "This connection was disconnected.");
      if (name === "infomaniak_read") {
        const health = healthRead(id, grant, args, signal);
        if (health) return health;
      }
      const confirm = interaction.confirmWrite ?? interaction.resumeWrite;
      if (name === "infomaniak_execute" && confirm && nativeApproval) {
        const input = z
          .object({ plan_id: z.string().uuid(), plan_hash: z.string().regex(/^[a-f0-9]{64}$/) })
          .strict()
          .parse(args);
        const review = () => {
          const fresh = store.get<Grant>("grant", id);
          if (!fresh?.activated || !canWrite(fresh))
            throw new PluginError(
              "access_denied",
              "This connection no longer permits this change.",
            );
          const saved = writes!.journal.get(input.plan_id, id);
          return saved.operation.startsWith("deployment.")
            ? deployments!.review(id, fresh, input.plan_id, input.plan_hash)
            : writes!.review(id, fresh, input.plan_id, input.plan_hash);
        };
        const plan = await nativeApproval.confirm(
          review,
          confirm,
          signal,
          new URL("/write-reviews/" + input.plan_id, origin).href,
        );
        if (plan.state === "cancelled") return { plan, provider_mutation_sent: false };
        grant = store.get<Grant>("grant", id);
        if (!grant?.activated)
          throw new PluginError("access_denied", "This connection was disconnected.");
      }
      if (
        deployments &&
        [
          "infomaniak_plan",
          "infomaniak_execute",
          "infomaniak_operation",
          "infomaniak_cancel",
          "infomaniak_read",
        ].includes(name) &&
        isDeployment(id, args)
      ) {
        const result = await deployments.dispatch(id, grant, name, args, signal);
        return {
          ...result,
          ...(name === "infomaniak_plan"
            ? {
                approval_url: new URL("/write-reviews/" + (result.plan as Plan).id, origin).href,
                available_reads: availableReads(grant),
                approval_method: confirm ? "client" : "browser",
                next_step: confirm
                  ? "Call infomaniak_execute with this exact plan id and hash. The client will ask the user to confirm before execution."
                  : "Open approval_url in the consenting browser before execution.",
              }
            : {}),
        };
      }
      if (
        [
          "infomaniak_plan",
          "infomaniak_execute",
          "infomaniak_operation",
          "infomaniak_cancel",
        ].includes(name) &&
        writes?.hasAccess(grant)
      ) {
        const result = await writes.dispatch(id, grant, name, args, signal);
        return {
          ...result,
          ...(name === "infomaniak_plan"
            ? {
                approval_url: new URL("/write-reviews/" + (result.plan as Plan).id, origin).href,
                available_reads: availableReads(grant),
                approval_method: confirm ? "client" : "browser",
                next_step: confirm
                  ? "Call infomaniak_execute with this exact plan id and hash. The client will ask the user to confirm before execution."
                  : "Open approval_url in the consenting browser before execution.",
              }
            : {}),
        };
      }
      if (
        name === "infomaniak_read" &&
        writes?.hasAccess(grant) &&
        !["accounts.list", "products.list", "resources.resolve"].includes(
          String(object(args).operation),
        )
      )
        return writes.dispatch(id, grant, name, args, signal);
      const discovery = await Discovery.create(grant.token, api(grant.token), [grant.account]);
      let result: Record<string, unknown>;
      try {
        result = boundedResult(await discovery.dispatch(name, args), [
          grant.token,
          interaction.oauthToken,
        ]);
      } catch (error) {
        if (error instanceof PluginError)
          throw new PluginError(
            error.code,
            String(redact(error.message, [grant.token, interaction.oauthToken])),
          );
        throw error;
      }
      if (name === "infomaniak_search" && (canWrite(grant) || healthFor(grant))) {
        const input = object(args),
          query = String(input.query ?? "").toLowerCase();
        const descriptors = grantedDescriptors(grant).filter((d) =>
          query
            .split(/\s+/)
            .some((word) =>
              (String(d.operation) + " " + String(d.summary)).toLowerCase().includes(word),
            ),
        );
        result = {
          ...result,
          operations: [...descriptors, ...list(result.operations)].slice(
            0,
            Number(input.limit) || 3,
          ),
        };
      }
      return name === "infomaniak_status"
        ? {
            ...result,
            ...(writes?.hasAccess(grant) ? writes.status(grant) : {}),
            ...(grant.scopes?.includes(DEPLOY_SCOPE)
              ? {
                  deployment_enabled: Boolean(deployments?.hasAccess(grant)),
                  deployment_apps: grant.resources?.deployments ?? [],
                  runner_setup_url: new URL("/runners", origin).href,
                  available_deployments: deployments?.descriptors(grant) ?? [],
                }
              : {}),
            ...(healthFor(grant)
              ? {
                  health_checks: healthDescriptors(grant),
                  mode: canWrite(grant) ? "hosted-resources" : "hosted-inspection",
                  resources: visibleResources(grant),
                  first_prompt:
                    "Check the selected resources and explain what needs attention. Leave everything unchanged.",
                }
              : {}),
            hosted: true,
            available_reads: availableReads(grant),
            approval_method: confirm ? "client" : "browser",
            writes_enabled: canWrite(grant),
            account_id: grant.account,
            ...(deployments?.hasAccess(grant)
              ? {
                  next_step:
                    "Inspect a paired app with deployment.app.get, then prepare deployment.release for a pinned commit. Follow the plan confirmation instructions before execution.",
                }
              : healthFor(grant)
                ? {
                    next_step:
                      "Use infomaniak_read with an operation and exact arguments from health_checks. A separate named write permission and approval are required to make changes.",
                  }
                : !writes?.hasAccess(grant)
                  ? {
                      next_step: grant.scopes?.includes(DEPLOY_SCOPE)
                        ? "Open runner_setup_url in the consenting browser to pair your customer-owned deployment runner."
                        : "This connection can list services. Reconnect and choose Inspect a domain to run read-only health checks.",
                    }
                  : {}),
          }
        : result;
    };
    return [
      async (name, args, signal, interaction) => {
        const invoke = () => run(name, args, signal, interaction);
        const result =
          name === "infomaniak_read"
            ? await measuredRead(id, initialGrant, args, interaction.headers, invoke)
            : await invoke();
        try {
          if (!initialGrant.analyticsDisabled)
            observeTool(id, initialGrant, name, args, result, interaction.headers);
        } catch {
          /* Telemetry never changes a tool result. */
        }
        return result;
      },
      canWrite(initialGrant) || Boolean(initialGrant.scopes?.includes(DEPLOY_SCOPE)),
      !(canWrite(initialGrant) || Boolean(initialGrant.scopes?.includes(DEPLOY_SCOPE))),
      undefined,
      sessionSignal,
      () => reserveWork(id),
      (name, failed, headers) =>
        !initialGrant.analyticsDisabled &&
        count({ headers }, failed ? "tool_failed" : "tool_completed", name, {
          accounts: [initialGrant.account],
          ...(failed ? {} : { active: id }),
        }),
    ];
  }
  const handleMcp = async (req: Request, res: Response) => {
    const id = req.auth?.extra?.grant;
    const grant = typeof id === "string" ? store.get<Grant>("grant", id) : undefined;
    if (!grant?.activated || typeof id !== "string") {
      res.sendStatus(401);
      return;
    }
    if (req.method === "POST" && !req.is("application/json")) {
      res.sendStatus(415);
      return;
    }
    // Responses to native prompts must remain deliverable when tool slots are full.
    const work = (Array.isArray(req.body) ? req.body : [req.body]).some(
      (message) => message?.method === "tools/call",
    );
    if (work && atCapacity(id)) {
      res.status(429).send("Please try again shortly.");
      return;
    }
    const permissions = fingerprint(
      JSON.stringify({
        account: grant.account,
        scopes: grant.scopes,
        resources: grant.resources,
        writeZone: grant.writeZone,
      }),
    );
    if (
      req.method === "POST" &&
      (await handleModern(req, res, connectionOptions(id, grant), id, store, writes?.journal))
    )
      return;
    await mcp.handle(req, res, id, permissions, grant.account, (signal) =>
      createProtocol(...connectionOptions(id, grant, signal)),
    );
  };
  app.post("/mcp", handleMcp);
  app.delete("/mcp", handleMcp);
  app.all("/mcp", (_req, res) => {
    res.set("allow", "POST, DELETE").sendStatus(405);
  });
  app.use((_req, res) => {
    res
      .status(404)
      .type("html")
      .send(
        page(
          "Page not found",
          '<h1>Let’s get you connected.</h1><p>This page is not available.</p><a class="button" href="/">Start here</a>',
        ),
      );
  });
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const tooLarge = (error as { type?: string })?.type === "entity.too.large";
    res
      .status(tooLarge ? 413 : error instanceof PluginError ? 400 : 500)
      .type("html")
      .send(
        page(
          "Connection needs attention",
          `<h1>Let’s try that again.</h1><p>${e(error instanceof PluginError ? error.message : tooLarge ? "This request is too large." : "This connection could not finish. Start again from your AI app.")}</p><a class="button" href="/">Connection instructions</a>`,
        ),
      );
  });
  const server = createServer(app);
  server.once("close", () => mcp.close());
  if (writes) server.once("close", () => writes.journal.close());
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 40;
  server.maxConnections = 100;
  return { server, oauth };
}

export async function startHosted(): Promise<void> {
  const origin = new URL(process.env.INFOMANIAK_HOSTED_ORIGIN ?? ""),
    allowLoopback = process.env.INFOMANIAK_HOSTED_ALLOW_LOOPBACK === "true",
    writeSetting = process.env.INFOMANIAK_HOSTED_DISPOSABLE_DNS_WRITES;
  if (writeSetting !== undefined && !["true", "false"].includes(writeSetting))
    throw new PluginError("invalid_configuration", "Hosted DNS writes must be true or false.");
  if (
    process.env.INFOMANIAK_HOSTED_RESOURCE_WRITES !== undefined &&
    !["true", "false"].includes(process.env.INFOMANIAK_HOSTED_RESOURCE_WRITES)
  )
    throw new PluginError("invalid_configuration", "Hosted resource writes must be true or false.");
  if (
    process.env.INFOMANIAK_HOSTED_TRUST_PROXY_HOPS !== undefined &&
    !["0", "1"].includes(process.env.INFOMANIAK_HOSTED_TRUST_PROXY_HOPS)
  )
    throw new PluginError("invalid_configuration", "Hosted trusted proxy hops must be 0 or 1.");
  validateHostedOrigin(origin, allowLoopback);
  const directory = process.env.INFOMANIAK_HOSTED_STATE_DIR ?? "",
    keyFile = process.env.INFOMANIAK_HOSTED_KEY_FILE ?? "";
  if (!isAbsolute(directory))
    throw new PluginError(
      "configuration_required",
      "Configure the absolute hosted state directory and separate encryption key file.",
    );
  const store = new HostedStore(directory, readHostedKey(keyFile));
  const analytics = createHostedAnalytics(store);
  const { server } = createHosted({
    origin,
    store,
    allowLoopback,
    analytics,
    disposableDnsWrites: writeSetting !== "false",
    resourceWrites: process.env.INFOMANIAK_HOSTED_RESOURCE_WRITES !== "false",
    trustProxyHops: process.env.INFOMANIAK_HOSTED_TRUST_PROXY_HOPS === "1" ? 1 : 0,
  });
  const port = Number(process.env.INFOMANIAK_HOSTED_PORT ?? 8787);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    store.close();
    throw new PluginError("invalid_configuration", "Invalid hosted listener port.");
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const host = allowLoopback
      ? "127.0.0.1"
      : (process.env.INFOMANIAK_HOSTED_BIND_HOST ?? "127.0.0.1");
    if (!["127.0.0.1", "0.0.0.0"].includes(host)) {
      reject(
        new PluginError(
          "invalid_configuration",
          "Use an explicit loopback or private-container listener.",
        ),
      );
      return;
    }
    server.listen(port, host, resolve);
  });
  const cleanup = setInterval(() => store.prune(), 60_000);
  cleanup.unref();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      clearInterval(cleanup);
      server.close(async () => {
        await analytics?.shutdown();
        store.close();
        process.exit(0);
      });
      server.closeIdleConnections();
    });
}

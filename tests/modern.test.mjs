import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { hostedFixture } from "./fixtures/hosted.mjs";

const modern = { pin: "2026-07-28" };
async function connect(
  t,
  f,
  { mode = modern, confirm, extensions = [], access = f.access, intercept, restart = false } = {},
) {
  const log = [];
  const client = new Client(
    { name: "protocol-fixture", version: "1" },
    {
      versionNegotiation: { mode },
      extensions,
      ...(confirm ? { capabilities: { elicitation: { form: {} } } } : {}),
    },
  );
  if (confirm) client.setRequestHandler("elicitation/create", confirm);
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", f.origin), {
    // The test runner and both clients share Node's HTTP pool. During a
    // restart, keep the next signed poll off a closed client socket.
    requestInit: {
      headers: { authorization: "Bearer " + access, ...(restart ? { connection: "close" } : {}) },
    },
    fetch: async (url, init) => {
      assert.equal(new URL(url instanceof Request ? url.url : url).origin, f.origin.origin);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const r = await fetch(url, init);
      if (intercept && body.method) await intercept(body, r.clone(), init);
      log.push([body.method, r.status]);
      return r;
    },
  });
  t.after(() => client.close().catch(() => {}));
  await client.connect(transport);
  return { client, log };
}
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const args = {
  account_id: 10,
  zone: "example.com",
  type: "TXT",
  source: "_fixture",
  target: "test",
  ttl: 3600,
};
const create = async (client) => {
  const result = await call(client, "infomaniak_plan", {
    operation: "dns.record.create",
    arguments: args,
  });
  assert(!result.isError, JSON.stringify(result));
  return result.structuredContent;
};
const exact = (plan) => ({ plan_id: plan.id, plan_hash: plan.hash });
for (const mode of ["legacy", "auto", modern])
  test(
    "official SDK negotiates, lists tools and audits using " + JSON.stringify(mode),
    async (t) => {
      const f = await hostedFixture(t);
      const replies = [];
      const { client, log } = await connect(t, f, {
        mode,
        intercept: async (_b, r) => {
          if (r.headers.get("content-type")?.includes("application/json"))
            replies.push(await r.json());
          else void r.body?.cancel();
        },
      });
      assert.equal(
        client.getNegotiatedProtocolVersion(),
        mode === "legacy" ? "2025-11-25" : "2026-07-28",
      );
      assert.equal((await client.listTools()).tools.length, 10);
      const read = await call(client, "infomaniak_read", {
        operation: "dns.audit",
        arguments: { account_id: 10, zone: "example.com" },
      });
      assert(!read.isError, JSON.stringify(read));
      assert.equal(read.structuredContent.data.zone, "example.com");
      assert(f.api.calls.every((c) => c.method === "GET"));
      if (mode !== "legacy") {
        assert.equal(log[0][0], "server/discover");
        assert(!log.some(([m, s]) => m === "initialize" || s === 400));
        assert(replies.filter((r) => r.result?.tools || r.result?.capabilities).length >= 2);
        for (const r of replies.filter((r) => r.result?.tools || r.result?.capabilities)) {
          assert.equal(r.result.cacheScope, "private");
          assert.equal(r.result.ttlMs, 30000);
        }
      }
    },
  );
for (const action of ["accept", "decline", "cancel"])
  test("multi-round native " + action + " is exact and single-use", async (t) => {
    const f = await hostedFixture(t);
    let asked = 0;
    const { client } = await connect(t, f, {
      confirm: async (r) => {
        assert.match(r.params.message, /example.com/);
        assert.equal(f.api.calls.filter((c) => c.method !== "GET").length, 0);
        asked++;
        return { action, ...(action === "accept" ? { content: {} } : {}) };
      },
    });
    const { plan, approval_method } = await create(client);
    assert.equal(approval_method, "client");
    const result = await call(client, "infomaniak_execute", exact(plan));
    assert(!result.isError, JSON.stringify(result));
    assert.equal(
      result.structuredContent.plan.state,
      action === "accept" ? "verified" : "cancelled",
    );
    assert.equal(asked, 1);
    assert((await call(client, "infomaniak_execute", exact(plan))).isError);
    assert.equal(f.api.calls.filter((c) => c.method !== "GET").length, action === "accept" ? 1 : 0);
  });

import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { fingerprint } from "../dist/hosted-store.js";
import { randomUUID } from "node:crypto";
import { pairedFixture } from "./fixtures/paired.mjs";

test("modern clients can retrieve the packaged skill without any additional account access", async (t) => {
  const f = await hostedFixture(t);
  const { client } = await connect(t, f);
  const skills = new SkillsClient(client);
  const page = await skills.list();
  assert.equal(page.skills.length, 1);
  const manifest = await skills.read(page.skills[0]);
  assert.match(JSON.stringify(manifest), /infomaniak_status/);
  assert.equal(f.api.calls.length, 0);
});
test("interrupted native confirmations cannot be overridden by browser approval or reused by a different connection", async (t) => {
  const f = await hostedFixture(t);
  let ticket, request, replay;
  let release;
  const gate = new Promise((r) => (release = r));
  const { client } = await connect(t, f, {
    confirm: async () => {
      await gate;
      return { action: "decline" };
    },
    intercept: async (body, response, init) => {
      if (body.params?.name !== "infomaniak_execute") return;
      const reply = await response.json();
      if (reply.result?.resultType === "input_required") {
        ticket = reply.result.requestState;
        request = { ...init, signal: undefined };
      } else replay = { ...init, signal: undefined };
    },
  });
  const { plan } = await create(client);
  const pending = call(client, "infomaniak_execute", exact(plan));
  try {
    for (let i = 0; i < 60 && !ticket; i++) await new Promise((r) => setTimeout(r, 10));
    assert(ticket);
    const review = await f.form("/write-reviews/" + plan.id, {
      csrf: f.csrf,
      plan_hash: plan.hash,
      decision: "approve",
      ack: "APPROVE",
    });
    assert.notEqual(review.status, 303);
    const second = await f.json("/api/v1/plans/" + plan.id + "/execute", { plan_hash: plan.hash });
    assert.equal(second.status, 409);
    const foreign = randomUUID(),
      key = randomUUID();
    f.store.put("grant", foreign, f.grant, f.grant.expires);
    f.store.put(
      "access",
      fingerprint(key),
      { grant: foreign, client: f.grant.client, expires: Math.floor(f.grant.expires / 1000) },
      f.grant.expires,
    );
    for (const [access, token] of [
      [key, ticket],
      [f.access, "X".repeat(43)],
    ]) {
      const headers = new Headers(request.headers);
      headers.set("authorization", "Bearer " + access);
      const attempt = JSON.parse(request.body);
      attempt.params.requestState = token;
      attempt.params.inputResponses = { confirm: { action: "accept", content: {} } };
      const denied = await fetch(new URL("/mcp", f.origin), {
        ...request,
        headers,
        body: JSON.stringify(attempt),
      });
      const result = await denied.json();
      assert(result.error || result.result?.isError, JSON.stringify(result));
      assert.equal(f.store.get("write-plan", plan.id).state, "planned");
    }
  } finally {
    release();
  }
  const declined = await pending;
  assert.equal(declined.structuredContent.plan.state, "cancelled");
  assert(replay);
  const resent = JSON.parse(replay.body);
  resent.params.inputResponses.confirm = { action: "accept", content: {} };
  const duplicate = await fetch(new URL("/mcp", f.origin), {
    ...replay,
    body: JSON.stringify(resent),
  });
  const answer = await duplicate.json();
  assert(answer.error || answer.result?.isError);
  assert.equal(f.api.calls.filter((c) => c.method !== "GET").length, 0);
});
test("approval after the five-minute window cannot execute", async (t) => {
  const f = await hostedFixture(t);
  const { client } = await connect(t, f, {
    confirm: async () => {
      const after = Date.now() + 301000;
      t.mock.method(Date, "now", () => after);
      return { action: "accept", content: {} };
    },
  });
  const { plan } = await create(client);
  const result = await call(client, "infomaniak_execute", exact(plan));
  assert(result.isError);
  assert.equal(f.api.calls.filter((c) => c.method !== "GET").length, 0);
  assert.equal(f.store.get("write-plan", plan.id).state, "planned");
});
test("modern clients without forms still require the independent browser review", async (t) => {
  const f = await hostedFixture(t);
  const { client } = await connect(t, f);
  const { plan, approval_method } = await create(client);
  assert.equal(approval_method, "browser");
  assert((await call(client, "infomaniak_execute", exact(plan))).isError);
  assert(f.api.calls.every((c) => c.method === "GET"));
  assert.equal(
    (
      await f.form("/write-reviews/" + plan.id, {
        csrf: f.csrf,
        plan_hash: plan.hash,
        decision: "approve",
        ack: "APPROVE",
      })
    ).status,
    303,
  );
  assert.equal(
    (await call(client, "infomaniak_execute", exact(plan))).structuredContent.plan.state,
    "verified",
  );
});

for (const cancel of [true, false])
  test(
    "negotiated Tasks follow one signed deployment " +
      (cancel ? "through queued cancellation" : "across restart and verification"),
    async (t) => {
      const { f, paired, initial, poll } = await pairedFixture(t);
      const tasks = new TasksClientExtension();
      const { client } = await connect(t, f, {
        extensions: [tasks],
        restart: !cancel,
        confirm: async () => ({ action: "accept", content: {} }),
      });
      const proposed = await call(client, "infomaniak_plan", {
        operation: "deployment.release",
        arguments: {
          account_id: 10,
          runner_id: paired.runner,
          app: "canary",
          revision: "a".repeat(40),
        },
      });
      assert(!proposed.isError, JSON.stringify(proposed));
      const plan = proposed.structuredContent.plan;
      const outcome = await tasks.callTool({ name: "infomaniak_execute", arguments: exact(plan) });
      assert.equal(outcome.kind, "task", JSON.stringify(outcome));
      const task = outcome.task;
      assert.equal(task.taskId, plan.id);
      assert.equal((await tasks.get(task.taskId)).status, "working");
      const other = randomUUID(),
        key = randomUUID();
      f.store.put("grant", other, f.store.get("grant", f.id), f.grant.expires);
      f.store.put(
        "access",
        fingerprint(key),
        { grant: other, client: f.grant.client, expires: Math.floor(f.grant.expires / 1000) },
        f.grant.expires,
      );
      const foreign = new TasksClientExtension();
      await connect(t, f, { access: key, extensions: [foreign], restart: !cancel });
      await assert.rejects(foreign.get(task.taskId));
      await assert.rejects(foreign.cancel(task.taskId));
      if (cancel) {
        await tasks.cancel(task.taskId);
        assert.equal((await tasks.get(task.taskId)).status, "cancelled");
        assert.equal((await (await poll(initial)).json()).jobs.length, 0);
        assert.equal(f.store.list("write-lock").length, 0);
        return;
      }
      await f.restart();
      const jobs = (await (await poll(initial)).json()).jobs;
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].job.id, plan.id);
      assert.match((await tasks.get(task.taskId)).statusMessage, /runner has/);
      await assert.rejects(tasks.cancel(task.taskId));
      assert.equal(f.store.list("write-lock").length, 1);
      const done = structuredClone(initial);
      Object.assign(done.apps.canary, { revision: "a".repeat(40), healthy: true });
      done.results = [{ id: plan.id, app: "canary", state: "verified", code: "ok" }];
      assert.equal((await poll(done)).status, 200);
      const result = await tasks.get(task.taskId);
      assert.equal(result.status, "completed");
      assert.equal(result.result.structuredContent.state, "verified");
      assert.equal(f.store.list("write-lock").length, 0);
    },
  );

test("cancelling while a reply is outstanding frees the next prompt and invalidates the first response", async (t) => {
  const f = await hostedFixture(t);
  let release, ready;
  const gate = new Promise((r) => (release = r)),
    prompt = new Promise((r) => (ready = r));
  const { client } = await connect(t, f, {
    confirm: async () => {
      ready();
      await gate;
      return { action: "accept", content: {} };
    },
  });
  const first = await create(client);
  const pending = call(client, "infomaniak_execute", exact(first.plan));
  try {
    await prompt;
    const { client: another } = await connect(t, f, {
      confirm: async () => ({ action: "decline" }),
    });
    const cancelled = await call(another, "infomaniak_cancel", { plan_id: first.plan.id });
    assert.equal(cancelled.structuredContent?.plan?.state, "cancelled", JSON.stringify(cancelled));
    const next = await create(another);
    assert.equal(
      (await call(another, "infomaniak_execute", exact(next.plan))).structuredContent?.plan?.state,
      "cancelled",
    );
  } finally {
    release();
    await pending.catch(() => {});
  }
  assert((await pending).isError);
  assert.equal(f.api.calls.filter((c) => c.method !== "GET").length, 0);
});
test("loss of a negotiated task keeps the submitted operation discoverable without a second job", async (t) => {
  const { f, paired } = await pairedFixture(t);
  const tasks = new TasksClientExtension();
  const { client } = await connect(t, f, {
    extensions: [tasks],
    confirm: async () => ({ action: "accept", content: {} }),
  });
  const proposed = await call(client, "infomaniak_plan", {
    operation: "deployment.release",
    arguments: {
      account_id: 10,
      runner_id: paired.runner,
      app: "canary",
      revision: "a".repeat(40),
    },
  });
  const plan = proposed.structuredContent.plan;
  const put = f.store.put.bind(f.store);
  t.mock.method(f.store, "put", (kind, ...rest) => {
    if (kind === "deployment-task") throw new Error("storage unavailable");
    return put(kind, ...rest);
  });
  const r = await call(client, "infomaniak_execute", exact(plan));
  assert(!r.isError, JSON.stringify(r));
  assert.equal(r.structuredContent?.plan?.id, plan.id);
  assert.match(r.structuredContent.next_step, /infomaniak_operation/);
  assert.equal(f.store.list("runner-job").length, 1);
  assert((await call(client, "infomaniak_execute", exact(plan))).isError);
  assert.equal(f.store.list("runner-job").length, 1);
});

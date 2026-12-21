import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { signed, Report } from "../../dist/runner-contract.js";
import { hostedFixture } from "./hosted.mjs";
export async function pairedFixture(t) {
  const f = await hostedFixture(t),
    pair = generateKeyPairSync("ed25519"),
    privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const definition = {
    name: "canary",
    repository: "https://github.com/example/canary.git",
    hostname: "canary.example.com",
    container_port: 3000,
    health_path: "/",
  };
  const registration = await f.json("/runner-api/register", { publicKey, apps: [definition] });
  assert.equal(registration.status, 201);
  const registered = await registration.json();
  const pairPath = new URL(registered.pairing_url).pathname;
  assert.equal(
    (await f.form(pairPath, { csrf: f.csrf, connection: f.id }, "foreign-browser")).status,
    400,
  );
  assert.equal((await f.form(pairPath, { csrf: f.csrf, connection: f.id })).status, 303);
  const paired = await (
    await f.json("/runner-api/pair-status", {
      request: registered.request,
      signature: signed({ request: registered.request }, privateKey),
    })
  ).json();
  assert(paired.runner && paired.publicKey);
  let sequence = 0;
  const poll = async (report, override = {}) => {
    const payload = {
      runner: paired.runner,
      sequence: ++sequence,
      report: Report.parse(report),
      ...override,
    };
    return f.json("/runner-api/poll", { ...payload, signature: signed(payload, privateKey) });
  };
  const initial = {
    version: 1,
    apps: {
      canary: {
        revision: null,
        previous_revision: null,
        healthy: false,
        uncertain: false,
        updated_at: Date.now(),
        url: "https://canary.example.com",
      },
    },
    results: [],
  };
  assert.equal((await poll(initial)).status, 200);
  assert.equal((await poll(initial, { sequence: 1 })).status, 400);
  sequence = 1;
  return { f, paired, initial, poll, definition };
}

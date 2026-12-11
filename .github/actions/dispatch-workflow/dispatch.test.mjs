import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { createAppJwt, dispatchWorkflow } from "./dispatch.mjs";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

test("createAppJwt produces a valid RS256 JWT verifiable with the public key", () => {
  const jwt = createAppJwt("123456", privateKey, 1700000000);
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.deepEqual(payload, { iat: 1699999940, exp: 1700000300, iss: "123456" });

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], "base64url")), true);
});

test("dispatchWorkflow scopes token to single repo, retries 5xx, and revokes token", async () => {
  const calls = [];
  let dispatchCalls = 0;

  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.endsWith("/installation")) {
      return { ok: true, status: 200, json: async () => ({ id: 42 }) };
    }
    if (url.endsWith("/access_tokens")) {
      return { ok: true, status: 201, json: async () => ({ token: "ghs_test_token" }) };
    }
    if (url.endsWith("/dispatches")) {
      dispatchCalls += 1;
      if (dispatchCalls === 1) {
        return { ok: false, status: 503, text: async () => "unavailable" };
      }
      return { ok: true, status: 204, text: async () => "" };
    }
    if (url.endsWith("/installation/token") && opts.method === "DELETE") {
      return { ok: true, status: 204, text: async () => "" };
    }
    throw new Error(`Unexpected call: ${opts.method} ${url}`);
  };

  const result = await dispatchWorkflow({
    appId: "123456",
    privateKey,
    owner: "PostHog",
    repository: "charts",
    workflow: "state-update.yml",
    ref: "main",
    inputs: { payload: '{"release":"billing"}' },
    fetchImpl,
    sleepImpl: async () => {},
  });

  assert.deepEqual(result, { status: 204, attempts: 2 });
  assert.deepEqual(calls[1].body, {
    repositories: ["charts"],
    permissions: { actions: "write" },
  });
  assert.deepEqual(calls[2].body, {
    ref: "main",
    inputs: { payload: '{"release":"billing"}' },
  });
  assert.equal(calls.at(-1).method, "DELETE");
  assert.ok(calls.at(-1).url.endsWith("/installation/token"));
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createAppJwt,
  dispatchWorkflow,
  escapeCommandData,
  parseDispatchRequest,
} from "./dispatch.mjs";

const DISPATCH_SCRIPT = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function verifyJwt(token, expectedIss) {
  const parts = token.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.equal(payload.iss, expectedIss);

  const valid = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    publicKey,
    Buffer.from(parts[2], "base64url"),
  );
  assert.equal(valid, true);
  return { header, payload };
}

function createFetchMock({
  installationResponse = () => ({ ok: true, status: 200, json: async () => ({ id: 42 }) }),
  tokenResponse = () => ({ ok: true, status: 201, json: async () => ({ token: "ghs_test_token" }) }),
  dispatchResponse = () => ({ ok: true, status: 204, text: async () => "" }),
  revokeResponse = () => ({ ok: true, status: 204, text: async () => "" }),
} = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({
      url,
      method: opts.method,
      headers: opts.headers,
      body: opts.body ? JSON.parse(opts.body) : null,
      signal: opts.signal,
    });
    if (url.endsWith("/installation") && opts.method === "GET") {
      return installationResponse(url, opts);
    }
    if (url.endsWith("/access_tokens") && opts.method === "POST") {
      return tokenResponse(url, opts);
    }
    if (url.endsWith("/dispatches") && opts.method === "POST") {
      return dispatchResponse(url, opts);
    }
    if (url.endsWith("/installation/token") && opts.method === "DELETE") {
      return revokeResponse(url, opts);
    }
    throw new Error(`Unexpected call: ${opts.method} ${url}`);
  };
  return { calls, fetchImpl };
}

function defaultDispatchArgs(overrides = {}) {
  return {
    appId: "123456",
    privateKey,
    owner: "example-org",
    repository: "example-repo",
    workflow: "deploy.yml",
    inputs: {},
    ...overrides,
  };
}

function runCli({ script = DISPATCH_SCRIPT, args = [], env = {}, input } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    input,
    env: {
      PATH: process.env.PATH,
      GITHUB_REPOSITORY_OWNER: "example-org",
      REPOSITORY: "example-repo",
      WORKFLOW: "deploy.yml",
      DISPATCH_INPUTS: "{}",
      ...env,
    },
    encoding: "utf8",
  });
}

test("createAppJwt produces a valid RS256 JWT verifiable with the public key", () => {
  const jwt = createAppJwt("123456", privateKey, 1700000000);
  const { payload } = verifyJwt(jwt, "123456");
  assert.deepEqual(payload, { iat: 1699999940, exp: 1700000300, iss: "123456" });
});

test("dispatchWorkflow pins URLs, methods, auth headers, token scope, timeouts, masks, and revoke", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));

  const { calls, fetchImpl } = createFetchMock();

  const result = await dispatchWorkflow(
    defaultDispatchArgs({ inputs: { environment: "staging" }, fetchImpl }),
  );

  assert.deepEqual(result, { status: 204 });

  assert.deepEqual(
    calls.map(({ method, url }) => ({ method, url })),
    [
      { method: "GET", url: "https://api.github.com/repos/example-org/example-repo/installation" },
      { method: "POST", url: "https://api.github.com/app/installations/42/access_tokens" },
      {
        method: "POST",
        url: "https://api.github.com/repos/example-org/example-repo/actions/workflows/deploy.yml/dispatches",
      },
      { method: "DELETE", url: "https://api.github.com/installation/token" },
    ],
  );

  for (const call of calls) {
    assert.ok(call.signal instanceof AbortSignal, `Expected AbortSignal on ${call.method} ${call.url}`);
  }

  const instAuth = calls[0].headers.Authorization;
  assert.ok(instAuth.startsWith("Bearer "));
  const jwt = instAuth.slice("Bearer ".length);
  verifyJwt(jwt, "123456");
  assert.equal(calls[1].headers.Authorization, `Bearer ${jwt}`);
  assert.equal(calls[2].headers.Authorization, "Bearer ghs_test_token");
  assert.equal(calls[3].headers.Authorization, "Bearer ghs_test_token");
  assert.notEqual(jwt, "ghs_test_token");

  assert.deepEqual(calls[1].body, {
    repositories: ["example-repo"],
    permissions: { actions: "write" },
  });
  assert.deepEqual(calls[2].body, {
    ref: "main",
    inputs: { environment: "staging" },
  });

  const privateKeyLines = privateKey.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of privateKeyLines) {
    assert.ok(logged.includes(`::add-mask::${line}`), "Expected every non-blank private key line to be masked");
  }
  assert.ok(logged.includes(`::add-mask::${jwt}`), "Expected App JWT to be masked");
  assert.ok(logged.includes("::add-mask::ghs_test_token"), "Expected installation token to be masked");
});

test("dispatchWorkflow fails without dispatching when installation lookup returns non-2xx", async (t) => {
  t.mock.method(console, "log", () => {});

  const { calls, fetchImpl } = createFetchMock({
    installationResponse: () => ({ ok: false, status: 404, text: async () => "Not Found" }),
  });

  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ appId: 123456, fetchImpl })),
    /installation.*HTTP 404.*Not Found/i,
  );

  assert.deepEqual(
    calls.map(({ method, url }) => ({ method, url })),
    [{ method: "GET", url: "https://api.github.com/repos/example-org/example-repo/installation" }],
  );

  const unreadable = createFetchMock({
    installationResponse: () => ({
      ok: false,
      status: 502,
      text: async () => {
        throw new Error("stream closed");
      },
    }),
  });

  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: unreadable.fetchImpl })),
    /installation.*HTTP 502/i,
  );
  assert.equal(unreadable.calls.length, 1);
});

test("dispatchWorkflow fails without dispatching when token mint returns non-2xx", async (t) => {
  t.mock.method(console, "log", () => {});

  const { calls, fetchImpl } = createFetchMock({
    tokenResponse: () => ({ ok: false, status: 403, text: async () => "Forbidden" }),
  });

  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl })),
    /mint installation token.*HTTP 403.*Forbidden/i,
  );

  assert.deepEqual(
    calls.map(({ method, url }) => ({ method, url })),
    [
      { method: "GET", url: "https://api.github.com/repos/example-org/example-repo/installation" },
      { method: "POST", url: "https://api.github.com/app/installations/42/access_tokens" },
    ],
  );

  const unreadable = createFetchMock({
    tokenResponse: () => ({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("body read failed");
      },
    }),
  });

  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: unreadable.fetchImpl })),
    /mint installation token.*HTTP 500/i,
  );
  assert.equal(unreadable.calls.length, 2);
});

for (const status of [200, 429, 503]) {
  test(`dispatchWorkflow treats dispatch HTTP ${status} as fatal without retrying and still revokes token`, async (t) => {
    t.mock.method(console, "log", () => {});

    const { calls, fetchImpl } = createFetchMock({
      dispatchResponse: () => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => `status-${status}`,
      }),
    });

    await assert.rejects(
      dispatchWorkflow(defaultDispatchArgs({ fetchImpl })),
      new RegExp(`Dispatch.*HTTP ${status}.*status-${status}`),
    );

    assert.deepEqual(
      calls.map(({ method, url }) => ({ method, url })),
      [
        { method: "GET", url: "https://api.github.com/repos/example-org/example-repo/installation" },
        { method: "POST", url: "https://api.github.com/app/installations/42/access_tokens" },
        {
          method: "POST",
          url: "https://api.github.com/repos/example-org/example-repo/actions/workflows/deploy.yml/dispatches",
        },
        { method: "DELETE", url: "https://api.github.com/installation/token" },
      ],
    );
  });
}

test("dispatchWorkflow reports phase and status when non-204 dispatch body cannot be read", async (t) => {
  t.mock.method(console, "log", () => {});

  const { calls, fetchImpl } = createFetchMock({
    dispatchResponse: () => ({
      ok: false,
      status: 502,
      text: async () => {
        throw new Error("connection reset");
      },
    }),
  });

  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl })),
    /Dispatch.*HTTP 502/,
  );
  assert.equal(calls.length, 4);
  assert.equal(calls[3].method, "DELETE");
});

test("dispatchWorkflow warns when token revoke fails or times out without hiding primary result", async (t) => {
  const logged = [];
  t.mock.method(console, "log", (...args) => logged.push(args.join(" ")));

  const failedRevoke = createFetchMock({
    revokeResponse: () => ({ ok: false, status: 500, text: async () => "revoke error\nline2" }),
  });

  const okResult = await dispatchWorkflow(defaultDispatchArgs({ fetchImpl: failedRevoke.fetchImpl }));

  assert.deepEqual(okResult, { status: 204 });
  assert.ok(
    logged.some((line) => line === "::warning::Failed to revoke installation token (HTTP 500): revoke error%0Aline2"),
    `Expected escaped warning for HTTP 500 revoke, got: ${JSON.stringify(logged)}`,
  );

  logged.length = 0;
  const timedOutRevoke = createFetchMock({
    revokeResponse: async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
  });

  const timeoutResult = await dispatchWorkflow(
    defaultDispatchArgs({ fetchImpl: timedOutRevoke.fetchImpl }),
  );

  assert.deepEqual(timeoutResult, { status: 204 });
  assert.ok(
    logged.some((line) => line.startsWith("::warning::Failed to revoke installation token:") && line.includes("timeout")),
    `Expected warning for timed-out revoke, got: ${JSON.stringify(logged)}`,
  );

  logged.length = 0;
  const bothFail = createFetchMock({
    dispatchResponse: () => ({ ok: false, status: 503, text: async () => "unavailable" }),
    revokeResponse: async () => {
      throw new Error("revoke network failure");
    },
  });

  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: bothFail.fetchImpl })),
    /Dispatch.*HTTP 503.*unavailable/,
  );
  assert.ok(
    logged.some((line) => line === "::warning::Failed to revoke installation token: revoke network failure"),
    `Expected warning when revoke fails after dispatch error, got: ${JSON.stringify(logged)}`,
  );
});

test("dispatchWorkflow rejects invalid appId or privateKey before making network calls", async (t) => {
  t.mock.method(console, "log", () => {});

  const invalidPairs = [
    { appId: "", privateKey },
    { appId: "   ", privateKey },
    { appId: 0, privateKey },
    { appId: -1, privateKey },
    { appId: 1.5, privateKey },
    { appId: {}, privateKey },
    { appId: "123456", privateKey: "" },
    { appId: "123456", privateKey: "   \n  " },
    { appId: "123456", privateKey: 12345 },
  ];

  for (const pair of invalidPairs) {
    const { calls, fetchImpl } = createFetchMock();
    await assert.rejects(
      dispatchWorkflow(defaultDispatchArgs({ ...pair, fetchImpl })),
      /app_id and private_key/,
    );
    assert.equal(calls.length, 0);
  }
});

test("parseDispatchRequest accepts valid requests including numeric workflow id", () => {
  assert.deepEqual(
    parseDispatchRequest({
      owner: "example-org",
      repository: "example-repo",
      workflow: "deploy.yml",
      inputs: '{"environment":"staging"}',
    }),
    {
      owner: "example-org",
      repository: "example-repo",
      workflow: "deploy.yml",
      ref: "main",
      inputs: { environment: "staging" },
    },
  );

  assert.deepEqual(
    parseDispatchRequest({
      owner: "example-org",
      repository: "example.repo_1",
      workflow: "12345678",
      inputs: "{}",
    }),
    {
      owner: "example-org",
      repository: "example.repo_1",
      workflow: "12345678",
      ref: "main",
      inputs: {},
    },
  );
});

const invalidSegmentCases = [
  ["dot segment", "."],
  ["dot-dot segment", ".."],
  ["slash", "a/b"],
  ["fragment", "a#b"],
  ["query", "a?b"],
  ["empty string", ""],
];

for (const [label, value] of invalidSegmentCases) {
  test(`parseDispatchRequest rejects repository with ${label}`, () => {
    assert.throws(
      () =>
        parseDispatchRequest({
          owner: "example-org",
          repository: value,
          workflow: "deploy.yml",
          inputs: "{}",
        }),
      (err) => {
        assert.match(err.message, /Invalid repository name/);
        if (value.length > 1) {
          assert.ok(!err.message.includes(value));
        }
        return true;
      },
    );
  });

  test(`parseDispatchRequest rejects workflow with ${label}`, () => {
    assert.throws(
      () =>
        parseDispatchRequest({
          owner: "example-org",
          repository: "example-repo",
          workflow: value,
          inputs: "{}",
        }),
      (err) => {
        assert.match(err.message, /Invalid workflow identifier/);
        if (value.length > 1) {
          assert.ok(!err.message.includes(value));
        }
        return true;
      },
    );
  });
}

test("parseDispatchRequest rejects over-long repository and workflow values", () => {
  const longRepo = "a".repeat(101);
  assert.throws(
    () =>
      parseDispatchRequest({
        owner: "example-org",
        repository: longRepo,
        workflow: "deploy.yml",
        inputs: "{}",
      }),
    (err) => {
      assert.match(err.message, /Invalid repository name/);
      assert.ok(!err.message.includes(longRepo));
      return true;
    },
  );

  const longWorkflow = "a".repeat(256);
  assert.throws(
    () =>
      parseDispatchRequest({
        owner: "example-org",
        repository: "example-repo",
        workflow: longWorkflow,
        inputs: "{}",
      }),
    (err) => {
      assert.match(err.message, /Invalid workflow identifier/);
      assert.ok(!err.message.includes(longWorkflow));
      return true;
    },
  );
});

const invalidInputCases = [
  ["non-string number value", '{"count":1}'],
  ["non-string boolean value", '{"dry_run":true}'],
  ["non-string object value", '{"nested":{"a":"b"}}'],
  ["two JSON documents", '{"environment":"staging"}{"extra":"value"}'],
  ["two JSON documents separated by newline", '{"environment":"staging"}\n{"extra":"value"}'],
  ["JSON array", '["staging"]'],
  ["JSON null", "null"],
  ["empty string", ""],
  ["invalid JSON", "{not-json}"],
];

for (const [label, rawInputs] of invalidInputCases) {
  test(`parseDispatchRequest rejects inputs with ${label}`, () => {
    assert.throws(
      () =>
        parseDispatchRequest({
          owner: "example-org",
          repository: "example-repo",
          workflow: "deploy.yml",
          inputs: rawInputs,
        }),
      (err) => {
        assert.match(err.message, /inputs parameter/);
        if (rawInputs.length > 0) {
          assert.ok(!err.message.includes(rawInputs));
        }
        return true;
      },
    );
  });
}

test("escapeCommandData escapes percent, carriage return, and line feed", () => {
  assert.equal(escapeCommandData("100% done\r\nnext"), "100%25 done%0D%0Anext");
});

test("CLI entry point validates without echoing rejected inputs and never echoes invalid stdin", () => {
  const validValidate = runCli({
    args: ["--validate"],
    env: { DISPATCH_INPUTS: '{"environment":"staging"}' },
  });
  assert.equal(validValidate.status, 0, validValidate.stdout + validValidate.stderr);

  const badRepo = "bad/repo%0A::warning::injected";
  const invalidValidate = runCli({
    args: ["--validate"],
    env: { REPOSITORY: badRepo },
  });
  assert.equal(invalidValidate.status, 1);
  assert.match(invalidValidate.stdout, /^::error::Invalid repository name\.\n$/);
  assert.ok(!invalidValidate.stdout.includes(badRepo));
  assert.ok(!invalidValidate.stderr.includes(badRepo));

  const secretInput = "SUPER_SECRET_RAW_STDIN_TOKEN%0Anot-valid-json";
  const invalidStdin = runCli({ input: secretInput });
  assert.equal(invalidStdin.status, 1);
  assert.match(invalidStdin.stdout, /^::error::Secrets Manager value is not valid JSON\.\n$/);
  assert.ok(!invalidStdin.stdout.includes("SUPER_SECRET_RAW_STDIN_TOKEN"));
  assert.ok(!invalidStdin.stderr.includes("SUPER_SECRET_RAW_STDIN_TOKEN"));

  const emptyStdin = runCli({ input: "" });
  assert.equal(emptyStdin.status, 1);
  assert.match(emptyStdin.stdout, /^::error::Secrets Manager returned an empty secret value\.\n$/);
});

test("CLI entry point executes when invoked through a symlink", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-workflow-symlink-"));
  const linkPath = path.join(tempDir, "dispatch-link.mjs");
  try {
    fs.symlinkSync(DISPATCH_SCRIPT, linkPath);
    const res = runCli({
      script: linkPath,
      args: ["--validate"],
      env: { REPOSITORY: ".." },
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /^::error::Invalid repository name\.\n$/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

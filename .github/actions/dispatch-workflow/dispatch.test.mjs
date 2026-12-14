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
const ACTION_YML = fileURLToPath(new URL("./action.yml", import.meta.url));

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
  onCall,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const call = {
      index: calls.length,
      url,
      method: opts.method,
      headers: opts.headers,
      redirect: opts.redirect,
      body: opts.body ? JSON.parse(opts.body) : null,
      signal: opts.signal,
    };
    calls.push(call);
    if (onCall) {
      onCall(call);
    }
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
    inputs: "{}",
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

function extractActionRunBlock(actionYamlPath) {
  const lines = fs.readFileSync(actionYamlPath, "utf8").split(/\r?\n/);
  const runIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*run:/.test(lines[i])) {
      runIndices.push(i);
    }
  }
  assert.equal(runIndices.length, 1, "Expected exactly one 'run:' block in action.yml");
  const runHeaderIdx = runIndices[0];
  assert.match(lines[runHeaderIdx], /^\s*run:\s*\|\s*$/, "Expected literal block scalar 'run: |' in action.yml");
  const keyIndent = lines[runHeaderIdx].match(/^(\s*)/)[1].length;
  const bodyLines = [];
  for (let i = runHeaderIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0) {
      bodyLines.push("");
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= keyIndent) {
      break;
    }
    bodyLines.push(line);
  }
  const firstNonBlank = bodyLines.find((line) => line.length > 0);
  assert.ok(firstNonBlank, "Expected non-empty 'run: |' block in action.yml");
  const blockIndent = firstNonBlank.match(/^(\s*)/)[1].length;
  const indentPrefix = " ".repeat(blockIndent);
  return `${bodyLines
    .map((line) => {
      if (line.length === 0) {
        return "";
      }
      assert.ok(line.startsWith(indentPrefix), `Unexpected indentation in run block: ${line}`);
      return line.slice(blockIndent);
    })
    .join("\n")}\n`;
}

const ACTION_RUN_BLOCK = extractActionRunBlock(ACTION_YML);

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

const REAL_ENV_PATH = (() => {
  const res = spawnSync("/bin/sh", ["-c", "command -v env"], { encoding: "utf8" });
  assert.ifError(res.error);
  assert.equal(res.status, 0, "Expected 'env' on PATH");
  const resolved = res.stdout.trim();
  assert.ok(path.isAbsolute(resolved), `Expected absolute path for env, got: ${resolved}`);
  return resolved;
})();

function parseArgCalls(text) {
  const calls = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("CALL:")) {
      calls.push({ tool: line.slice("CALL:".length), argv: [] });
    } else if (line.startsWith("ARG:") && calls.length > 0) {
      calls.at(-1).argv.push(line.slice("ARG:".length));
    }
  }
  return calls;
}

function assertFlagValue(argv, flag, expected) {
  const idx = argv.indexOf(flag);
  assert.ok(idx >= 0 && idx + 1 < argv.length, `Expected ${flag} with a value in ${JSON.stringify(argv)}`);
  const value = argv[idx + 1];
  if (expected instanceof RegExp) {
    assert.match(value, expected, `Unexpected value for ${flag}: ${value}`);
  } else {
    assert.equal(value, expected, `Unexpected value for ${flag}: ${value}`);
  }
}

const POISON_AWS_OVERRIDES = {
  AWS_PROFILE: "poison-profile",
  AWS_DEFAULT_PROFILE: "poison-default",
  AWS_ENDPOINT_URL: "https://endpoint.example.invalid",
  AWS_ENDPOINT_URL_STS: "https://sts.example.invalid",
  AWS_ENDPOINT_URL_SECRETS_MANAGER: "https://sm.example.invalid",
  AWS_CONFIG_FILE: "/nonexistent/config",
  AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/creds",
  AWS_WEB_IDENTITY_TOKEN_FILE: "/nonexistent/token",
  AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/poison-role",
  AWS_CA_BUNDLE: "/nonexistent/ca.pem",
};

const POISON_AWS_CREDENTIALS = {
  AWS_ACCESS_KEY_ID: "POISON_ACCESS_KEY",
  AWS_SECRET_ACCESS_KEY: "POISON_SECRET_KEY",
  AWS_SESSION_TOKEN: "POISON_SESSION_TOKEN",
};

function runActionShellStep({
  envOverrides = {},
  stsMode = "ok",
  smMode = "ok",
} = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-shell-test-"));
  try {
    const stubBin = path.join(tempDir, "bin");
    fs.mkdirSync(stubBin);

    const stepScript = path.join(tempDir, "step.sh");
    fs.writeFileSync(stepScript, ACTION_RUN_BLOCK);

    const argsPath = path.join(tempDir, "args.log");
    const curlStdinPath = path.join(tempDir, "curl-stdin.txt");
    const stsPipePath = path.join(tempDir, "sts-token-pipe.txt");
    const stsEnvPath = path.join(tempDir, "aws-sts.env");
    const smEnvPath = path.join(tempDir, "aws-sm.env");
    const nodeStdinPath = path.join(tempDir, "node-stdin.txt");
    const combinedLogPath = path.join(tempDir, "combined.log");

    fs.writeFileSync(argsPath, "");

    fs.writeFileSync(
      path.join(stubBin, "env"),
      `#!/bin/sh
set -eu
printf 'CALL:env\\n' >> ${shellQuote(argsPath)}
for arg in "$@"; do
  printf 'ARG:%s\\n' "$arg" >> ${shellQuote(argsPath)}
done
exec ${shellQuote(REAL_ENV_PATH)} "$@"
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(stubBin, "curl"),
      `#!/bin/sh
set -eu
printf 'CALL:curl\\n' >> ${shellQuote(argsPath)}
for arg in "$@"; do
  printf 'ARG:%s\\n' "$arg" >> ${shellQuote(argsPath)}
done
echo "STUB_EVENT:curl" >&2
cat > ${shellQuote(curlStdinPath)}
printf '{"value":"DUMMY_OIDC_JWT_VALUE"}\\n'
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(stubBin, "aws"),
      `#!/bin/sh
set -eu
service="$1"
op="$2"
printf 'CALL:aws:%s\\n' "$service" >> ${shellQuote(argsPath)}
for arg in "$@"; do
  printf 'ARG:%s\\n' "$arg" >> ${shellQuote(argsPath)}
done
echo "STUB_EVENT:aws:\${service}:\${op}" >&2

if [ "$service" = "sts" ] && [ "$op" = "assume-role-with-web-identity" ]; then
  ${shellQuote(REAL_ENV_PATH)} > ${shellQuote(stsEnvPath)}
  token_arg=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--web-identity-token" ]; then
      token_arg="$arg"
    fi
    prev="$arg"
  done
  case "$token_arg" in
    file://*)
      cat "\${token_arg#file://}" > ${shellQuote(stsPipePath)}
      ;;
  esac
  case "\${STUB_STS_MODE:-ok}" in
    ok)
      printf '{"Credentials":{"AccessKeyId":"ASIAEXAMPLEACCESSKEY","SecretAccessKey":"DUMMY_STS_SECRET_ACCESS_KEY","SessionToken":"DUMMY_STS_SESSION_TOKEN"}}\\n'
      ;;
    missing_session)
      printf '{"Credentials":{"AccessKeyId":"ASIAEXAMPLEACCESSKEY","SecretAccessKey":"DUMMY_STS_SECRET_ACCESS_KEY"}}\\n'
      ;;
    null_secret)
      printf '{"Credentials":{"AccessKeyId":"ASIAEXAMPLEACCESSKEY","SecretAccessKey":null,"SessionToken":"DUMMY_STS_SESSION_TOKEN"}}\\n'
      ;;
  esac
  exit 0
fi

if [ "$service" = "secretsmanager" ] && [ "$op" = "get-secret-value" ]; then
  ${shellQuote(REAL_ENV_PATH)} > ${shellQuote(smEnvPath)}
  case "\${STUB_SM_MODE:-ok}" in
    ok)
      printf '%s\\n' ${shellQuote(JSON.stringify({ SecretString: JSON.stringify({ app_id: "123456", private_key: "PLACEHOLDER_KEY" }) }))}
      ;;
    blank)
      printf '{"SecretString":"   "}\\n'
      ;;
    fail)
      echo "An error occurred (AccessDeniedException) when calling the GetSecretValue operation: not authorized" >&2
      exit 254
      ;;
  esac
  exit 0
fi

echo "Unexpected aws invocation: $*" >&2
exit 91
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(stubBin, "node"),
      `#!/bin/sh
set -eu
printf 'CALL:node\\n' >> ${shellQuote(argsPath)}
for arg in "$@"; do
  printf 'ARG:%s\\n' "$arg" >> ${shellQuote(argsPath)}
done
for arg in "$@"; do
  if [ "$arg" = "--validate" ]; then
    exec ${shellQuote(process.execPath)} "$@"
  fi
done
echo "STUB_EVENT:node:dispatch" >&2
cat > ${shellQuote(nodeStdinPath)}
exit 0
`,
      { mode: 0o755 },
    );

    const fd = fs.openSync(combinedLogPath, "w");
    let res;
    try {
      res = spawnSync("bash", [stepScript], {
        stdio: ["ignore", fd, fd],
        env: {
          PATH: `${stubBin}:${process.env.PATH}`,
          ACTION_PATH: path.dirname(ACTION_YML),
          GITHUB_REPOSITORY_OWNER: "example-org",
          ROLE_ARN: "arn:aws:iam::123456789012:role/example-dispatch-role",
          SECRET_ID: "ci/example/dispatch-app",
          AWS_REGION: "us-east-1",
          REPOSITORY: "example-repo",
          WORKFLOW: "deploy.yml",
          DISPATCH_INPUTS: '{"environment":"staging"}',
          RUN_ID: "1001",
          RUN_ATTEMPT: "1",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "DUMMY_OIDC_REQ_BEARER",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.invalid/token?api-version=2.0",
          ...POISON_AWS_OVERRIDES,
          ...POISON_AWS_CREDENTIALS,
          STUB_STS_MODE: stsMode,
          STUB_SM_MODE: smMode,
          ...envOverrides,
        },
      });
    } finally {
      fs.closeSync(fd);
    }
    assert.ifError(res.error);

    const readOptional = (filePath) => (fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "");
    const parseEnvDump = (text) =>
      Object.fromEntries(
        text
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const sep = line.indexOf("=");
            return [line.slice(0, sep), line.slice(sep + 1)];
          }),
      );

    const output = readOptional(combinedLogPath);
    const outputLines = output.split(/\r?\n/).filter(Boolean);
    const trace = outputLines
      .filter((line) => line.startsWith("STUB_EVENT:"))
      .map((line) => line.slice("STUB_EVENT:".length));

    return {
      status: res.status,
      output,
      outputLines,
      trace,
      calls: parseArgCalls(readOptional(argsPath)),
      curlStdin: readOptional(curlStdinPath),
      stsPipeToken: readOptional(stsPipePath),
      stsEnv: parseEnvDump(readOptional(stsEnvPath)),
      smEnv: parseEnvDump(readOptional(smEnvPath)),
      nodeStdin: readOptional(nodeStdinPath),
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test("createAppJwt produces a valid RS256 JWT verifiable with the public key", () => {
  const jwt = createAppJwt("123456", privateKey, 1700000000);
  const { payload } = verifyJwt(jwt, "123456");
  assert.deepEqual(payload, { iat: 1699999940, exp: 1700000300, iss: "123456" });
});

test("dispatchWorkflow pins URLs, methods, redirects, auth headers, token scope, timeouts, masks, and revoke", async (t) => {
  const timeline = [];
  t.mock.method(console, "log", (...args) => timeline.push({ kind: "log", line: args.join(" ") }));

  const originalTimeout = AbortSignal.timeout;
  const timeoutBudgets = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeoutBudgets.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  });

  const { calls, fetchImpl } = createFetchMock({
    onCall: (call) => timeline.push({ kind: "fetch", index: call.index, method: call.method, url: call.url }),
  });

  const result = await dispatchWorkflow(
    defaultDispatchArgs({ inputs: '{"environment":"staging"}', fetchImpl }),
  );

  assert.deepEqual(result, { status: 204 });

  assert.deepEqual(
    calls.map(({ method, url, redirect }) => ({ method, url, redirect })),
    [
      {
        method: "GET",
        url: "https://api.github.com/repos/example-org/example-repo/installation",
        redirect: "manual",
      },
      {
        method: "POST",
        url: "https://api.github.com/app/installations/42/access_tokens",
        redirect: "manual",
      },
      {
        method: "POST",
        url: "https://api.github.com/repos/example-org/example-repo/actions/workflows/deploy.yml/dispatches",
        redirect: "manual",
      },
      {
        method: "DELETE",
        url: "https://api.github.com/installation/token",
        redirect: "manual",
      },
    ],
  );

  for (const call of calls) {
    assert.ok(call.signal instanceof AbortSignal, `Expected AbortSignal on ${call.method} ${call.url}`);
  }
  assert.equal(timeoutBudgets.length, 4);
  for (const ms of timeoutBudgets) {
    assert.ok(Number.isFinite(ms) && ms > 0, `Expected positive timeout budget, got ${ms}`);
  }
  const [installMs, mintMs, dispatchMs, revokeMs] = timeoutBudgets;
  assert.equal(installMs, mintMs);
  assert.equal(mintMs, dispatchMs);
  assert.ok(revokeMs < dispatchMs, `Expected revoke budget (${revokeMs}) < request budget (${dispatchMs})`);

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

  const installFetchIdx = timeline.findIndex((e) => e.kind === "fetch" && e.index === 0);
  const dispatchFetchIdx = timeline.findIndex((e) => e.kind === "fetch" && e.index === 2);
  const privateKeyLines = privateKey.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of privateKeyLines) {
    const idx = timeline.findIndex((e) => e.kind === "log" && e.line === `::add-mask::${line}`);
    assert.ok(idx >= 0 && idx < installFetchIdx, "Expected private key line masked before first request");
  }
  const jwtMaskIdx = timeline.findIndex((e) => e.kind === "log" && e.line === `::add-mask::${jwt}`);
  assert.ok(jwtMaskIdx >= 0 && jwtMaskIdx < installFetchIdx, "Expected App JWT masked before installation lookup");
  const tokenMaskIdx = timeline.findIndex((e) => e.kind === "log" && e.line === "::add-mask::ghs_test_token");
  assert.ok(tokenMaskIdx >= 0 && tokenMaskIdx < dispatchFetchIdx, "Expected installation token masked before dispatch");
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
    /Mint installation token.*HTTP 403.*Forbidden/,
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
    /Mint installation token.*HTTP 500/,
  );
  assert.equal(unreadable.calls.length, 2);
});

test("dispatchWorkflow names phase, distinguishes timeout, and preserves cause on transport failures", async (t) => {
  t.mock.method(console, "log", () => {});

  const lookupErr = new TypeError("fetch failed");
  const lookupFail = createFetchMock({
    installationResponse: async () => {
      throw lookupErr;
    },
  });
  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: lookupFail.fetchImpl })),
    (err) => {
      assert.match(err.message, /Resolve GitHub App installation for example-org\/example-repo failed: fetch failed/);
      assert.equal(err.cause, lookupErr);
      return true;
    },
  );
  assert.equal(lookupFail.calls.length, 1);

  const mintTimeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const mintFail = createFetchMock({
    tokenResponse: async () => {
      throw mintTimeout;
    },
  });
  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: mintFail.fetchImpl })),
    (err) => {
      assert.match(err.message, /Mint installation token for example-org\/example-repo timed out:/);
      assert.equal(err.cause, mintTimeout);
      return true;
    },
  );
  assert.equal(mintFail.calls.length, 2);

  const dispatchErr = new TypeError("connection reset");
  const dispatchFail = createFetchMock({
    dispatchResponse: async () => {
      throw dispatchErr;
    },
  });
  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: dispatchFail.fetchImpl })),
    (err) => {
      assert.match(err.message, /Dispatch to example-org\/example-repo\/deploy\.yml failed: connection reset/);
      assert.equal(err.cause, dispatchErr);
      return true;
    },
  );
  assert.deepEqual(
    dispatchFail.calls.map(({ method, url }) => ({ method, url })),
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

test("dispatchWorkflow names phase and preserves cause when JSON body read rejects on lookup or mint", async (t) => {
  t.mock.method(console, "log", () => {});

  const lookupBodyErr = new SyntaxError("Unexpected end of JSON input");
  const lookupBodyFail = createFetchMock({
    installationResponse: () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw lookupBodyErr;
      },
    }),
  });
  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: lookupBodyFail.fetchImpl })),
    (err) => {
      assert.match(
        err.message,
        /Resolve GitHub App installation for example-org\/example-repo failed: Unexpected end of JSON input/,
      );
      assert.equal(err.cause, lookupBodyErr);
      return true;
    },
  );
  assert.equal(lookupBodyFail.calls.length, 1);

  const mintBodyTimeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const mintBodyFail = createFetchMock({
    tokenResponse: () => ({
      ok: true,
      status: 201,
      json: async () => {
        throw mintBodyTimeout;
      },
    }),
  });
  await assert.rejects(
    dispatchWorkflow(defaultDispatchArgs({ fetchImpl: mintBodyFail.fetchImpl })),
    (err) => {
      assert.match(err.message, /Mint installation token for example-org\/example-repo timed out:/);
      assert.equal(err.cause, mintBodyTimeout);
      return true;
    },
  );
  assert.equal(mintBodyFail.calls.length, 2);
});

for (const status of [200, 307, 429, 503]) {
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
    logged.some((line) => line === "::warning::Revoke installation token failed (HTTP 500): revoke error%0Aline2"),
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
    logged.some((line) => line.startsWith("::warning::Revoke installation token timed out:")),
    `Expected timeout warning for revoke, got: ${JSON.stringify(logged)}`,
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
    logged.some((line) => line === "::warning::Revoke installation token failed: revoke network failure"),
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
  ["pre-parsed object instead of JSON text", { environment: "staging" }],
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
        if (typeof rawInputs === "string" && rawInputs.length > 0) {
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

test("action.yml shell step stops before curl and aws on invalid request", () => {
  const res = runActionShellStep({ envOverrides: { REPOSITORY: ".." } });
  assert.equal(res.status, 1);
  assert.match(res.output, /^::error::Invalid repository name\.\n$/);
  assert.deepEqual(res.trace, []);
});

test("action.yml shell step keeps credentials out of argv, clears caller AWS env, enforces flags, and masks before use", () => {
  const res = runActionShellStep();
  assert.equal(res.status, 0, res.output);
  assert.deepEqual(res.trace, [
    "curl",
    "aws:sts:assume-role-with-web-identity",
    "aws:secretsmanager:get-secret-value",
    "node:dispatch",
  ]);

  assert.match(res.curlStdin, /header = "Authorization: bearer DUMMY_OIDC_REQ_BEARER"/);
  assert.equal(res.stsPipeToken, "DUMMY_OIDC_JWT_VALUE");
  assert.equal(res.nodeStdin, '{"app_id":"123456","private_key":"PLACEHOLDER_KEY"}');

  const envCalls = res.calls.filter((call) => call.tool === "env");
  assert.equal(envCalls.length, 2, "Expected both AWS calls to run through env");
  const nodeCalls = res.calls.filter((call) => call.tool === "node");
  assert.equal(nodeCalls.length, 2, "Expected validate and dispatch node calls");
  assert.deepEqual(nodeCalls[1].argv, [DISPATCH_SCRIPT]);

  const curlCall = res.calls.find((call) => call.tool === "curl");
  assert.ok(curlCall, "Expected recorded curl call");
  assertFlagValue(curlCall.argv, "--config", "-");
  assertFlagValue(curlCall.argv, "--connect-timeout", /^[1-9]\d*$/);
  assertFlagValue(curlCall.argv, "--max-time", /^[1-9]\d*$/);

  const stsCall = res.calls.find((call) => call.tool === "aws:sts");
  assert.ok(stsCall, "Expected recorded aws sts call");
  assertFlagValue(stsCall.argv, "--cli-connect-timeout", /^[1-9]\d*$/);
  assertFlagValue(stsCall.argv, "--cli-read-timeout", /^[1-9]\d*$/);

  const smCall = res.calls.find((call) => call.tool === "aws:secretsmanager");
  assert.ok(smCall, "Expected recorded aws secretsmanager call");
  assertFlagValue(smCall.argv, "--cli-connect-timeout", /^[1-9]\d*$/);
  assertFlagValue(smCall.argv, "--cli-read-timeout", /^[1-9]\d*$/);

  const secrets = [
    "DUMMY_OIDC_REQ_BEARER",
    "DUMMY_OIDC_JWT_VALUE",
    "ASIAEXAMPLEACCESSKEY",
    "DUMMY_STS_SECRET_ACCESS_KEY",
    "DUMMY_STS_SESSION_TOKEN",
    "PLACEHOLDER_KEY",
  ];
  for (const call of res.calls) {
    for (const arg of call.argv) {
      for (const secret of secrets) {
        assert.ok(!arg.includes(secret), `Secret leaked into ${call.tool} arg: ${arg}`);
      }
    }
  }

  for (const name of [...Object.keys(POISON_AWS_OVERRIDES), ...Object.keys(POISON_AWS_CREDENTIALS)]) {
    assert.equal(res.stsEnv[name], undefined, `Expected ${name} absent from STS call`);
  }
  for (const name of Object.keys(POISON_AWS_OVERRIDES)) {
    assert.equal(res.smEnv[name], undefined, `Expected ${name} absent from Secrets Manager call`);
  }
  assert.equal(res.smEnv.AWS_ACCESS_KEY_ID, "ASIAEXAMPLEACCESSKEY");
  assert.equal(res.smEnv.AWS_SECRET_ACCESS_KEY, "DUMMY_STS_SECRET_ACCESS_KEY");
  assert.equal(res.smEnv.AWS_SESSION_TOKEN, "DUMMY_STS_SESSION_TOKEN");

  const lines = res.outputLines;
  const oidcMaskIdx = lines.indexOf("::add-mask::DUMMY_OIDC_JWT_VALUE");
  const stsEventIdx = lines.indexOf("STUB_EVENT:aws:sts:assume-role-with-web-identity");
  const accessKeyMaskIdx = lines.indexOf("::add-mask::ASIAEXAMPLEACCESSKEY");
  const secretKeyMaskIdx = lines.indexOf("::add-mask::DUMMY_STS_SECRET_ACCESS_KEY");
  const sessionTokenMaskIdx = lines.indexOf("::add-mask::DUMMY_STS_SESSION_TOKEN");
  const smEventIdx = lines.indexOf("STUB_EVENT:aws:secretsmanager:get-secret-value");

  assert.ok(oidcMaskIdx >= 0 && oidcMaskIdx < stsEventIdx, "Expected OIDC mask before STS call");
  assert.ok(accessKeyMaskIdx >= 0 && accessKeyMaskIdx < smEventIdx, "Expected AccessKeyId mask before Secrets Manager call");
  assert.ok(secretKeyMaskIdx >= 0 && secretKeyMaskIdx < smEventIdx, "Expected SecretAccessKey mask before Secrets Manager call");
  assert.ok(sessionTokenMaskIdx >= 0 && sessionTokenMaskIdx < smEventIdx, "Expected SessionToken mask before Secrets Manager call");

  const unmaskedLines = lines.filter((line) => !line.startsWith("::add-mask::"));
  for (const line of unmaskedLines) {
    for (const secret of secrets) {
      assert.ok(!line.includes(secret), `Secret leaked in unmasked output line: ${line}`);
    }
  }
});

test("action.yml shell step stops with named error on missing or null STS field", () => {
  const missingSession = runActionShellStep({ stsMode: "missing_session" });
  assert.equal(missingSession.status, 1);
  assert.match(missingSession.output, /::error::STS response missing Credentials\.SessionToken\./);
  assert.deepEqual(missingSession.trace, ["curl", "aws:sts:assume-role-with-web-identity"]);

  const nullSecret = runActionShellStep({ stsMode: "null_secret" });
  assert.equal(nullSecret.status, 1);
  assert.match(nullSecret.output, /::error::STS response missing Credentials\.SecretAccessKey\./);
  assert.deepEqual(nullSecret.trace, ["curl", "aws:sts:assume-role-with-web-identity"]);
});

test("action.yml shell step stops with named error on blank SecretString", () => {
  const res = runActionShellStep({ smMode: "blank" });
  assert.equal(res.status, 1);
  assert.match(res.output, /::error::Secrets Manager response did not contain a non-empty SecretString\./);
  assert.deepEqual(res.trace, [
    "curl",
    "aws:sts:assume-role-with-web-identity",
    "aws:secretsmanager:get-secret-value",
  ]);
});

test("action.yml shell step ends with AWS error and exit code on failing secret read", () => {
  const res = runActionShellStep({ smMode: "fail" });
  assert.equal(res.status, 254);
  const nonEmptyLines = res.output.split(/\r?\n/).filter(Boolean);
  assert.match(nonEmptyLines.at(-1), /AccessDeniedException/);
  assert.deepEqual(res.trace, [
    "curl",
    "aws:sts:assume-role-with-web-identity",
    "aws:secretsmanager:get-secret-value",
  ]);
});

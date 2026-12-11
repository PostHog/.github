import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const GITHUB_API_BASE = "https://api.github.com";
const TARGET_REF = "main";
const REQUEST_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 5_000;
const MAX_OWNER_LENGTH = 100;
const MAX_REPOSITORY_LENGTH = 100;
const MAX_WORKFLOW_LENGTH = 255;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const API_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "posthog-dispatch-workflow-action",
};

export function escapeCommandData(value) {
  return String(value)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function maskValue(value) {
  if (typeof value === "string" && value.length > 0) {
    console.log(`::add-mask::${escapeCommandData(value)}`);
  }
}

function maskMultiline(value) {
  for (const line of value.split(/\r?\n/)) {
    if (line.trim().length > 0) {
      maskValue(line);
    }
  }
}

function warn(message) {
  console.log(`::warning::${escapeCommandData(message)}`);
}

function validateSegment(value, label, maxLength) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    value === "." ||
    value === ".." ||
    !SAFE_SEGMENT_RE.test(value)
  ) {
    throw new Error(`Invalid ${label}.`);
  }
}

function validateInputsObject(parsed) {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The inputs parameter must be a single JSON object with string values.");
  }
  for (const value of Object.values(parsed)) {
    if (typeof value !== "string") {
      throw new Error("The inputs parameter must be a single JSON object with string values.");
    }
  }
  return parsed;
}

export function parseDispatchRequest({ owner, repository, workflow, inputs = "{}" }) {
  validateSegment(owner, "owner name", MAX_OWNER_LENGTH);
  validateSegment(repository, "repository name", MAX_REPOSITORY_LENGTH);
  validateSegment(workflow, "workflow identifier", MAX_WORKFLOW_LENGTH);

  let parsedInputs;
  if (typeof inputs === "string") {
    try {
      parsedInputs = JSON.parse(inputs);
    } catch {
      throw new Error("The inputs parameter must be a single JSON object with string values.");
    }
  } else {
    parsedInputs = inputs;
  }

  return {
    owner,
    repository,
    workflow,
    ref: TARGET_REF,
    inputs: validateInputsObject(parsedInputs),
  };
}

function isValidAppId(appId) {
  return (
    (typeof appId === "string" && appId.trim().length > 0) ||
    (typeof appId === "number" && Number.isSafeInteger(appId) && appId > 0)
  );
}

function isValidPrivateKey(privateKey) {
  return typeof privateKey === "string" && privateKey.trim().length > 0;
}

async function readErrorBody(res) {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function formatHttpError(phase, status, body) {
  const detail = body ? `: ${body}` : "";
  return `${phase} (HTTP ${status})${detail}`;
}

function githubRequest(fetchImpl, { method, path, bearer, body, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const headers = { ...API_HEADERS, Authorization: `Bearer ${bearer}` };
  const opts = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  return fetchImpl(`${GITHUB_API_BASE}${path}`, opts);
}

export function createAppJwt(appId, privateKey, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 300,
      iss: String(appId).trim(),
    }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = crypto
    .sign("RSA-SHA256", Buffer.from(signingInput), privateKey)
    .toString("base64url");
  return `${signingInput}.${signature}`;
}

export async function dispatchWorkflow({
  appId,
  privateKey,
  owner,
  repository,
  workflow,
  inputs = "{}",
  fetchImpl = fetch,
}) {
  const request = parseDispatchRequest({ owner, repository, workflow, inputs });

  if (isValidPrivateKey(privateKey)) {
    maskMultiline(privateKey);
  }
  if (!isValidAppId(appId) || !isValidPrivateKey(privateKey)) {
    throw new Error("Secret must be a JSON object with non-empty app_id and private_key fields.");
  }

  const encodedOwner = encodeURIComponent(request.owner);
  const encodedRepository = encodeURIComponent(request.repository);
  const encodedWorkflow = encodeURIComponent(request.workflow);
  const dispatchPath = `/repos/${encodedOwner}/${encodedRepository}/actions/workflows/${encodedWorkflow}/dispatches`;
  const dispatchPayload = { ref: request.ref, inputs: request.inputs };

  const jwt = createAppJwt(appId, privateKey);
  maskValue(jwt);

  const instRes = await githubRequest(fetchImpl, {
    method: "GET",
    path: `/repos/${encodedOwner}/${encodedRepository}/installation`,
    bearer: jwt,
  });
  if (!instRes.ok) {
    const body = await readErrorBody(instRes);
    throw new Error(
      formatHttpError(
        `Failed to resolve GitHub App installation for ${request.owner}/${request.repository}`,
        instRes.status,
        body,
      ),
    );
  }
  const instData = await instRes.json();
  const installationId = instData?.id;
  if (typeof installationId !== "number" || !Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new Error(`Installation lookup for ${request.owner}/${request.repository} returned no valid installation id.`);
  }

  const tokenRes = await githubRequest(fetchImpl, {
    method: "POST",
    path: `/app/installations/${encodeURIComponent(String(installationId))}/access_tokens`,
    bearer: jwt,
    body: {
      repositories: [request.repository],
      permissions: { actions: "write" },
    },
  });
  if (!tokenRes.ok) {
    const body = await readErrorBody(tokenRes);
    throw new Error(
      formatHttpError(
        `Failed to mint installation token for ${request.owner}/${request.repository}`,
        tokenRes.status,
        body,
      ),
    );
  }
  const tokenData = await tokenRes.json();
  const token = tokenData?.token;
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new Error(`Installation token response for ${request.owner}/${request.repository} contained no token.`);
  }
  maskValue(token);

  try {
    const res = await githubRequest(fetchImpl, {
      method: "POST",
      path: dispatchPath,
      bearer: token,
      body: dispatchPayload,
    });

    if (res.status !== 204) {
      const body = await readErrorBody(res);
      throw new Error(
        formatHttpError(
          `Dispatch to ${request.owner}/${request.repository}/${request.workflow} failed`,
          res.status,
          body,
        ),
      );
    }

    return { status: res.status };
  } finally {
    try {
      const revokeRes = await githubRequest(fetchImpl, {
        method: "DELETE",
        path: "/installation/token",
        bearer: token,
        timeoutMs: REVOKE_TIMEOUT_MS,
      });
      if (!revokeRes.ok) {
        const body = await readErrorBody(revokeRes);
        warn(formatHttpError("Failed to revoke installation token", revokeRes.status, body));
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      warn(`Failed to revoke installation token: ${detail}`);
    }
  }
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const request = parseDispatchRequest({
    owner: env.GITHUB_REPOSITORY_OWNER ?? "",
    repository: env.REPOSITORY ?? "",
    workflow: env.WORKFLOW ?? "",
    inputs: env.DISPATCH_INPUTS ?? "{}",
  });

  if (argv.includes("--validate")) {
    return;
  }

  const secretRaw = fs.readFileSync(0, "utf8");
  if (secretRaw.trim().length === 0) {
    throw new Error("Secrets Manager returned an empty secret value.");
  }

  let secret;
  try {
    secret = JSON.parse(secretRaw);
  } catch {
    throw new Error("Secrets Manager value is not valid JSON.");
  }

  const result = await dispatchWorkflow({
    appId: secret?.app_id,
    privateKey: secret?.private_key,
    owner: request.owner,
    repository: request.repository,
    workflow: request.workflow,
    inputs: request.inputs,
  });
  console.log(
    `Dispatched ${request.owner}/${request.repository}/${request.workflow} on ${request.ref} (HTTP ${result.status}).`,
  );
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`::error::${escapeCommandData(message)}`);
    process.exit(1);
  });
}

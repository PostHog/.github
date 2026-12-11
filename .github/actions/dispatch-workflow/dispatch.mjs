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

const INVALID_INPUTS_ERROR = "The inputs parameter must be a single JSON object with string values.";

export function parseDispatchRequest({ owner, repository, workflow, inputs }) {
  validateSegment(owner, "owner name", MAX_OWNER_LENGTH);
  validateSegment(repository, "repository name", MAX_REPOSITORY_LENGTH);
  validateSegment(workflow, "workflow identifier", MAX_WORKFLOW_LENGTH);

  if (typeof inputs !== "string") {
    throw new Error(INVALID_INPUTS_ERROR);
  }

  let parsedInputs;
  try {
    parsedInputs = JSON.parse(inputs);
  } catch {
    throw new Error(INVALID_INPUTS_ERROR);
  }

  if (
    parsedInputs === null ||
    typeof parsedInputs !== "object" ||
    Array.isArray(parsedInputs) ||
    Object.values(parsedInputs).some((value) => typeof value !== "string")
  ) {
    throw new Error(INVALID_INPUTS_ERROR);
  }

  return {
    owner,
    repository,
    workflow,
    ref: TARGET_REF,
    inputs: parsedInputs,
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

async function githubRequest(
  fetchImpl,
  {
    phase,
    method,
    path,
    bearer,
    body,
    timeoutMs = REQUEST_TIMEOUT_MS,
    isSuccess = (res) => res.ok,
    parseJson = false,
  },
) {
  const headers = { ...API_HEADERS, Authorization: `Bearer ${bearer}` };
  const opts = {
    method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }

  const wrapFailure = (err) => {
    const detail = err instanceof Error ? err.message : String(err);
    const outcome = err?.name === "TimeoutError" ? "timed out" : "failed";
    return new Error(`${phase} ${outcome}: ${detail}`, { cause: err });
  };

  let res;
  try {
    res = await fetchImpl(`${GITHUB_API_BASE}${path}`, opts);
  } catch (err) {
    throw wrapFailure(err);
  }

  if (!isSuccess(res)) {
    const text = await readErrorBody(res);
    const detail = text ? `: ${text}` : "";
    throw new Error(`${phase} failed (HTTP ${res.status})${detail}`);
  }

  if (!parseJson) {
    return res;
  }

  try {
    return await res.json();
  } catch (err) {
    throw wrapFailure(err);
  }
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
  inputs,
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

  const instData = await githubRequest(fetchImpl, {
    phase: `Resolve GitHub App installation for ${request.owner}/${request.repository}`,
    method: "GET",
    path: `/repos/${encodedOwner}/${encodedRepository}/installation`,
    bearer: jwt,
    parseJson: true,
  });
  const installationId = instData?.id;
  if (typeof installationId !== "number" || !Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new Error(`Installation lookup for ${request.owner}/${request.repository} returned no valid installation id.`);
  }

  const tokenData = await githubRequest(fetchImpl, {
    phase: `Mint installation token for ${request.owner}/${request.repository}`,
    method: "POST",
    path: `/app/installations/${encodeURIComponent(String(installationId))}/access_tokens`,
    bearer: jwt,
    body: {
      repositories: [request.repository],
      permissions: { actions: "write" },
    },
    parseJson: true,
  });
  const token = tokenData?.token;
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new Error(`Installation token response for ${request.owner}/${request.repository} contained no token.`);
  }
  maskValue(token);

  try {
    const res = await githubRequest(fetchImpl, {
      phase: `Dispatch to ${request.owner}/${request.repository}/${request.workflow}`,
      method: "POST",
      path: dispatchPath,
      bearer: token,
      body: dispatchPayload,
      isSuccess: (response) => response.status === 204,
    });

    return { status: res.status };
  } finally {
    try {
      await githubRequest(fetchImpl, {
        phase: "Revoke installation token",
        method: "DELETE",
        path: "/installation/token",
        bearer: token,
        timeoutMs: REVOKE_TIMEOUT_MS,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      warn(detail);
    }
  }
}

async function main() {
  const rawRequest = {
    owner: process.env.GITHUB_REPOSITORY_OWNER ?? "",
    repository: process.env.REPOSITORY ?? "",
    workflow: process.env.WORKFLOW ?? "",
    inputs: process.env.DISPATCH_INPUTS ?? "{}",
  };

  if (process.argv.slice(2).includes("--validate")) {
    parseDispatchRequest(rawRequest);
    return;
  }

  const secretRaw = fs.readFileSync(0, "utf8");
  let secret;
  try {
    secret = JSON.parse(secretRaw);
  } catch {
    throw new Error("Secrets Manager value is not valid JSON.");
  }

  const result = await dispatchWorkflow({
    appId: secret?.app_id,
    privateKey: secret?.private_key,
    ...rawRequest,
  });
  console.log(
    `Dispatched ${rawRequest.owner}/${rawRequest.repository}/${rawRequest.workflow} on ${TARGET_REF} (HTTP ${result.status}).`,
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

import crypto from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const GITHUB_API_BASE = "https://api.github.com";
const API_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "posthog-dispatch-workflow-action",
};

function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function createAppJwt(appId, privateKey, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 300,
      iss: String(appId).trim(),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64url(signer.sign(privateKey));
  return `${signingInput}.${signature}`;
}

export async function dispatchWorkflow({
  appId,
  privateKey,
  owner,
  repository,
  workflow,
  ref,
  inputs,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  apiBase = GITHUB_API_BASE,
}) {
  if (!appId || !privateKey) {
    throw new Error("Secret must be a JSON object with non-empty app_id and private_key fields.");
  }

  const jwt = createAppJwt(appId, privateKey);

  const instRes = await fetchImpl(`${apiBase}/repos/${owner}/${repository}/installation`, {
    method: "GET",
    headers: { ...API_HEADERS, Authorization: `Bearer ${jwt}` },
  });
  if (!instRes.ok) {
    throw new Error(
      `Failed to resolve GitHub App installation for ${owner}/${repository} (HTTP ${instRes.status}): ${await instRes.text()}`,
    );
  }
  const instData = await instRes.json();
  const installationId = instData?.id;
  if (!installationId) {
    throw new Error(`Installation lookup for ${owner}/${repository} returned no installation id.`);
  }

  const tokenRes = await fetchImpl(`${apiBase}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      ...API_HEADERS,
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repositories: [repository],
      permissions: { actions: "write" },
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(
      `Failed to mint installation token for ${owner}/${repository} (HTTP ${tokenRes.status}): ${await tokenRes.text()}`,
    );
  }
  const tokenData = await tokenRes.json();
  const token = tokenData?.token;
  if (!token) {
    throw new Error(`Installation token response for ${owner}/${repository} contained no token.`);
  }

  const dispatchUrl = `${apiBase}/repos/${owner}/${repository}/actions/workflows/${workflow}/dispatches`;
  const dispatchBody = JSON.stringify({ ref, inputs });

  try {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await fetchImpl(dispatchUrl, {
        method: "POST",
        headers: {
          ...API_HEADERS,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: dispatchBody,
      });

      if (res.status === 204) {
        return { status: res.status, attempts: attempt };
      }

      if (attempt < 3 && (res.status === 429 || res.status >= 500)) {
        console.warn(`::warning::Dispatch returned HTTP ${res.status} (attempt ${attempt}/3); retrying...`);
        await sleepImpl(attempt * 5000);
        continue;
      }

      throw new Error(
        `Dispatch to ${owner}/${repository}/${workflow} failed with HTTP ${res.status}: ${await res.text()}`,
      );
    }
  } finally {
    try {
      await fetchImpl(`${apiBase}/installation/token`, {
        method: "DELETE",
        headers: { ...API_HEADERS, Authorization: `Bearer ${token}` },
      });
    } catch {
      // Best-effort revocation; short-lived token still expires automatically.
    }
  }
}

async function main() {
  const secretRaw = fs.readFileSync(0, "utf8");
  let secret;
  try {
    secret = JSON.parse(secretRaw);
  } catch {
    throw new Error("Secrets Manager value is not valid JSON.");
  }

  const owner = process.env.OWNER ?? "";
  const repository = process.env.REPOSITORY ?? "";
  const workflow = process.env.WORKFLOW ?? "";
  const ref = process.env.TARGET_REF ?? "";
  const inputs = JSON.parse(process.env.DISPATCH_INPUTS ?? "{}");

  const result = await dispatchWorkflow({
    appId: secret?.app_id,
    privateKey: secret?.private_key,
    owner,
    repository,
    workflow,
    ref,
    inputs,
  });
  console.log(`Dispatched ${owner}/${repository}/${workflow} on ${ref} (HTTP ${result.status}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}

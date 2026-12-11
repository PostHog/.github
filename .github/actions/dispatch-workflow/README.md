# dispatch-workflow

Triggers a `workflow_dispatch` event on `main` in another repository of the calling organization without storing a GitHub App private key in GitHub Actions secrets.

## Caller contract

- Run this action in a dedicated job that contains only this step, with `permissions: id-token: write` and nothing controlled by a pull request (no checkout of pull request code, no build, no package install).
- Any step in a job with `id-token: write` can request the OIDC token, so the job is the security boundary.
- Adding a job `environment:` changes the OIDC subject (`sub`) claim that the AWS IAM role sees.
- Pin the action to a full commit SHA (`PostHog/.github/.github/actions/dispatch-workflow@<full-commit-sha>`).
- The runner must provide `bash`, `jq`, `curl`, the AWS CLI (v2 with `file://` parameter support), and Node.js with global `fetch` (all preinstalled on GitHub-hosted `ubuntu-latest` runners).

## Inputs

| Input        | Required | Default     | Description                                                                   |
| ------------ | -------- | ----------- | ----------------------------------------------------------------------------- |
| `role-arn`   | yes      |             | AWS IAM role ARN trusted via GitHub OIDC to read the secret.                  |
| `secret-id`  | yes      |             | AWS Secrets Manager secret ID or ARN containing JSON `{app_id, private_key}`. |
| `aws-region` | no       | `us-east-1` | AWS region for STS and Secrets Manager.                                       |
| `repository` | yes      |             | Target repository name (without owner) in the calling organization.           |
| `workflow`   | yes      |             | Target workflow file name (e.g. `deploy.yml`) or numeric workflow ID.         |
| `inputs`     | no       | `{}`        | JSON object of `workflow_dispatch` inputs with string values.                 |

The target owner is always the calling repository's organization (`github.repository_owner`) and the target ref is always `main`; neither is configurable by the caller.

## How it works and credential handling

1. Checks that `role-arn`, `secret-id`, and `aws-region` are non-empty and validates `repository`, `workflow`, and `inputs` in `dispatch.mjs` before requesting any credential; empty AWS inputs or invalid `repository`, `workflow`, or `inputs` values stop before OIDC or AWS are called.
2. Requests the GitHub Actions OIDC token via `curl --config -` (passing the OIDC request bearer header on stdin rather than as a process argument) with explicit connect and total timeouts, then registers the token with `::add-mask::`.
3. Exchanges the OIDC token for temporary AWS STS credentials via `aws sts assume-role-with-web-identity` with explicit CLI timeouts and caller AWS override variables cleared (`AWS_PROFILE`, `AWS_DEFAULT_PROFILE`, `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_STS`, `AWS_ENDPOINT_URL_SECRETS_MANAGER`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_ARN`, `AWS_CA_BUNDLE`, plus caller `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN`). The OIDC token is supplied through an in-memory pipe (`file://<(printf ...)`), not as a command-line argument or a file on disk. Each returned STS credential field is validated and registered with `::add-mask::`.
4. Reads the JSON secret (`{"app_id": "...", "private_key": "..."}`) from AWS Secrets Manager into shell memory (with the same AWS override variables cleared and the assumed STS credentials set only for that invocation) and pipes it into `dispatch.mjs` on stdin.
5. Masks every non-blank line of the private key, the signed App JWT, and the minted installation token with `::add-mask::`.
6. Mints an installation token scoped to `actions: write` on the single target repository, sends one `POST /repos/{owner}/{repository}/actions/workflows/{workflow}/dispatches` for `ref: "main"` (no retries and no redirects; any status other than `204` fails), and revokes the installation token in `finally` with a shorter timeout (emitting a `::warning::` if revocation fails or times out without hiding the dispatch result). All four GitHub API calls disable redirects and have an explicit timeout.

What this action does not do:

- It does not write the OIDC token, STS credentials, App private key, App JWT, or installation token to disk, `GITHUB_ENV`, or `GITHUB_OUTPUT`.
- It does not isolate credentials from other steps in the same job (use a dedicated job) or defend against a compromised runner that can inspect process memory.

## Example

```yaml
jobs:
  dispatch:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      id-token: write
    steps:
      - name: Dispatch deployment workflow
        uses: PostHog/.github/.github/actions/dispatch-workflow@<full-commit-sha>
        with:
          role-arn: arn:aws:iam::123456789012:role/example-dispatch-role
          secret-id: ci/example/dispatch-app
          repository: example-repo
          workflow: deploy.yml
          inputs: '{"environment":"staging"}'
```

## Tests

```bash
node --test .github/actions/dispatch-workflow/dispatch.test.mjs
```

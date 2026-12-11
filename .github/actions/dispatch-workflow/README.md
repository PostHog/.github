# dispatch-workflow

Triggers a `workflow_dispatch` event on another GitHub repository without storing a GitHub App private key in GitHub Actions secrets.

## How it works

1. Validates `owner`, `repository`, `workflow`, `ref`, and `inputs` before fetching any credential.
2. Exchanges the calling job's GitHub Actions OIDC JWT for temporary AWS credentials (`sts:AssumeRoleWithWebIdentity`) with caller `AWS_*` env vars cleared so any existing AWS credentials in `GITHUB_ENV` are untouched.
3. Reads a JSON secret (`{"app_id": "...", "private_key": "..."}`) from AWS Secrets Manager and pipes it directly into `dispatch.mjs` over stdin (the private key never touches disk, `GITHUB_ENV`, or `GITHUB_OUTPUT`).
4. Mints a short-lived installation token narrowed to `actions: write` on the single target repository, sends `POST /repos/{owner}/{repository}/actions/workflows/{workflow}/dispatches` (retrying transient `429`/`5xx` responses), and revokes the installation token in `finally`.

## Example

The calling job must grant `permissions: id-token: write`.

```yaml
- name: Dispatch deployment workflow
  uses: PostHog/.github/.github/actions/dispatch-workflow@<full-commit-sha>
  with:
    role-arn: arn:aws:iam::<account-id>:role/github-charts-dispatch-key-reader
    secret-id: ci/charts/dispatch-app
    repository: charts
    workflow: state-update.yml
    inputs: |
      {
        "payload": "{\"release\":\"my-app\",\"values\":{\"image\":{\"sha\":\"...\"}}}"
      }
```

## Tests

```bash
node --test .github/actions/dispatch-workflow/dispatch.test.mjs
```

# dispatch-workflow

Triggers a `workflow_dispatch` event on another GitHub repository without storing a GitHub App private key in GitHub Actions secrets.

## How it works

1. Exchanges the calling job's GitHub Actions OIDC JWT for temporary AWS credentials (`sts:AssumeRoleWithWebIdentity`) in an isolated subshell so any existing AWS credentials in `GITHUB_ENV` are untouched.
2. Reads a JSON secret (`{"app_id": "...", "private_key": "..."}`) from AWS Secrets Manager and masks every line before passing it to `actions/create-github-app-token`.
3. Mints a short-lived installation token narrowed to `permission-actions: write` on the single target repository.
4. Sends `POST /repos/{owner}/{repository}/actions/workflows/{workflow}/dispatches` (retrying transient `429`/`5xx` responses).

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

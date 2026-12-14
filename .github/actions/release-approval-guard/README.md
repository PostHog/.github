# Release approval guard

Fails a release when someone who approved its environment authored or queued a PR in the push that triggered the run. In `report` mode it only names who is excluded, so the approval request can say so.

This restores what GitHub's "Prevent self-review" environment setting did before merge queues. That setting excludes the run's triggering actor. When a person merged a PR, the actor was that person, so they couldn't approve the release. With a merge queue (GitHub or Trunk), the actor is a bot, so nobody is excluded.

## Usage

Add the step to the job that uses the approval environment, before the job uses its secrets:

```yaml
jobs:
    version-bump:
        environment: 'NPM Release'
        permissions:
            contents: read
            actions: read # approvals of this run, `enforce` mode only
            pull-requests: read # PRs in the push
        steps:
            - uses: PostHog/.github/.github/actions/release-approval-guard@<sha>
              with:
                  environment: 'NPM Release'
```

It needs no checkout. It needs Node, which GitHub-hosted runners include.

## Inputs

| Input          | Default          | Purpose                                                                                      |
| -------------- | ---------------- | -------------------------------------------------------------------------------------------- |
| `environment`  |                  | Environment whose approval gates the release. Required in `enforce` mode.                    |
| `mode`         | `enforce`        | `enforce` fails the job on a blocked approval. `report` never fails and only writes outputs. |
| `base`         |                  | Full 40-character commit SHA to compare from instead of the push's `before`. See [Release base](#release-base). |
| `require-base` | `false`          | Set to `true` to fail when `base` is empty. See [Release base](#release-base). |
| `github-token` | `github.token`   | Token for the GitHub API.                                                                    |

## Report mode

Use `mode: report` before the approval exists, for example in the job that posts the approval request to Slack:

```yaml
- id: guard
  uses: PostHog/.github/.github/actions/release-approval-guard@<sha>
  with:
      mode: report
```

It lists the PRs in the push and who can't approve them. It never calls the approvals API, so it needs only `contents: read` and `pull-requests: read`, not `actions: read`. On any error it logs a warning and writes empty outputs. Both modes write these outputs, empty when the event isn't a `push`:

| Output           | Example                                                         |
| ---------------- | --------------------------------------------------------------- |
| `blocked_logins` | `alice,bob`                                                     |
| `blocked_mrkdwn` | `<https://github.com/alice\|alice> (queued #5273), <https://github.com/bob\|bob> (author of #5270)` |
| `violations_mrkdwn` | `<https://github.com/alice\|alice> (queued #5273)` (approvers who violated the rule; empty in `report` mode and when none did) |
| `prs_mrkdwn`     | `<https://github.com/PostHog/posthog-js/pull/5273\|#5273> fix: flush queue` (one PR per line) |
| `prs`            | `5270,5273`                                                     |

Titles are escaped for Slack (`&`, `<`, `>`). `prs_mrkdwn` is capped to fit a Slack field. Bots such as the merge queue are left out of the blocked list.

## Release base

By default the guard checks the PRs in the triggering push only. If that release run is cancelled or fails, its PRs' changesets ship with the next release, whose push doesn't contain them, so their authors aren't excluded. Pass `base` to check everything since the last release instead: the guard compares `base...after`, where `after` is still the push's head.

The caller resolves `base`, so the action stays generic. `base` must be a full 40-character commit SHA. Refs and tags are rejected, because they can move. It must also be at or before the push's `before`, so the range covers the whole push. Pass the last release commit itself, not a commit before it. The compare range then starts after it, so the release bot's own commit, which has no PR, is left out. Any other commit without a merged PR still fails the guard. The guard also fails if `base` itself belongs to a merged PR, so a PR commit can't pose as the release base. Pass the same value to `report` and `enforce`, so the approval request names the same people the release blocks.

`base` must be a commit your release job creates only after this guard passes in that same job, so every PR before it was already checked. posthog-js meets this: its version-bump job runs the guard before it commits the `[version bump]` commit.

An empty `base` falls back to `before...after`. If you pass `base`, also set `require-base: 'true'`, so an empty value fails instead of silently narrowing the check. In `report` mode that failure is a warning with empty outputs.

In posthog-js, the last release commit is the last `[version bump]` commit from the releaser bot. Resolve it once from the pushed commit, in a job that checks out with `fetch-depth: 0`, and pass it to both steps:

```yaml
- name: Find the last release commit
  id: release-base
  run: |
      set -euo pipefail
      base=$(git log -1 --format=%H --fixed-strings --grep='[version bump]' \
          --author='<249978072+releaser-posthog-js[bot]@users.noreply.github.com>' "$GITHUB_SHA")
      if [ -z "$base" ]; then
          echo "::error::No release commit before $GITHUB_SHA."
          exit 1
      fi
      echo "sha=$base" >> "$GITHUB_OUTPUT"
```

Expose `steps.release-base.outputs.sha` as a job output, then set `base` from it on the guard step, and the same `base` input on `notify-approval-needed.yml`. That workflow forwards it to its report step only from a commit whose guard pin has the `base` input. Older pins ignore it. The compare API lists at most 250 commits. A longer range fails the guard rather than skipping commits.

A commit without a merged PR fails every later release while `base` is set, because the range only moves when a release commit lands and the failing guard stops that. To release past a commit that has no merged PR, pass that commit itself as `base` for one release. That run checks every PR after it, but not the PRs between the last release and that commit. The approver must confirm by hand that they didn't author or queue any of those. Use the compare view `https://github.com/<owner>/<repo>/compare/<last-release-sha>...<that-commit>` to list them.

## Behavior

- It finds every PR in the push that triggered the run (`before...after`), or since `base` when set (`base...after`). A merge queue can merge several PRs in one push.
- It finds each commit's PR through GitHub's commit-to-PR link. GitHub's merge queue leaves some merge commits of a stack without that link. For those it reads the trailing `(#N)` in the commit subject and accepts PR #N only if it is merged with that commit as its `merge_commit_sha`.
- It blocks approval by each PR's author and by whoever queued it. With GitHub's merge queue, `merged_by` is the person who added the PR to the queue. With Trunk, it's `trunk-io[bot]`, so only the author is checked.
- On events other than `push`, it does nothing, because GitHub's own check already excludes whoever triggered the run.
- It fails closed if the run has no approval for the environment, if a commit in the push isn't part of a merged PR by either route, or if the push range can't be listed in full.
- After a block, re-run the failed jobs. That requests a new approval, and a different approver must give it. The approvals endpoint then lists only the new approval, so the guard passes on the next attempt.
- Without `base`, like the setting it replaces, it only covers the PRs in the triggering push. If a release also publishes earlier unreleased changes, their authors aren't excluded.

Run the tests with `node --test .github/actions/release-approval-guard/guard.test.mjs`.

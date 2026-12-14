import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    blockedApprovers,
    blockedMrkdwn,
    checkReleaseApproval,
    assertReleaseBase,
    createApi,
    GuardError,
    guardOutputs,
    prsMrkdwn,
    releaseRange,
    writeOutputs,
} from './guard.mjs';

const repo = 'PostHog/posthog-js';
const API = 'https://api.github.test';
const script = fileURLToPath(new URL('./guard.mjs', import.meta.url));
const before = 'b'.repeat(40);
const after = 'a'.repeat(40);
const base = 'e'.repeat(40);

function fakeApi(routes, failures = {}) {
    const fetchImpl = async (url) => {
        const path = url.slice(API.length);
        if (failures[path] > 0) {
            failures[path]--;
            return new Response('unavailable', { status: 502 });
        }
        if (!(path in routes)) return new Response(`no route ${path}`, { status: 404 });
        return Response.json(routes[path]);
    };
    return createApi({ token: 't', apiUrl: API, fetchImpl, retryDelayMs: 0 });
}

const approval = (login, environment = 'NPM Release', state = 'approved') => ({
    state,
    user: { login },
    environments: [{ name: environment }],
});

// Each entry is [commit sha, PR number, author, merged_by].
function push(approvals, prs, from = before) {
    const routes = {
        [`/repos/${repo}/actions/runs/7/approvals`]: approvals,
        [`/repos/${repo}/compare/${from}...${after}`]: {
            total_commits: prs.length,
            commits: prs.map(([sha]) => ({ sha })),
        },
    };
    for (const [sha, number, author, mergedBy] of prs) {
        routes[`/repos/${repo}/commits/${sha}/pulls`] = [{ number, merged_at: '2026-10-01T00:00:00Z' }];
        routes[`/repos/${repo}/pulls/${number}`] = {
            number,
            html_url: `https://github.com/${repo}/pull/${number}`,
            title: `PR ${number}`,
            user: { login: author },
            merged_by: mergedBy && { login: mergedBy },
        };
    }
    return routes;
}

const check = (routes, environment = 'NPM Release') =>
    checkReleaseApproval({ api: fakeApi(routes), repo, runId: 7, environment, before, after });

test('passes when no approver authored or merged a PR in the push', async () => {
    const result = await check(push([approval('bob')], [['c1', 1, 'alice', 'alice']]));
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1]);
});

test('blocks the PR author', async () => {
    const result = await check(push([approval('alice')], [['c1', 1, 'alice', 'github-merge-queue[bot]']]));
    assert.deepEqual(result.violations, [{ login: 'alice', reasons: ['author of #1'] }]);
});

test('blocks whoever queued the PR', async () => {
    const result = await check(push([approval('bob')], [['c1', 1, 'external', 'bob']]));
    assert.deepEqual(result.violations, [{ login: 'bob', reasons: ['queued #1'] }]);
});

test('checks every PR in a batched merge queue push', async () => {
    const prs = [
        ['c1', 1, 'alice', 'alice'],
        ['c2', 2, 'carol', 'carol'],
    ];
    const result = await check(push([approval('carol')], prs));
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1, 2]);
    assert.deepEqual(result.violations.map((v) => v.login), ['carol']);
});

test('matches logins case-insensitively', async () => {
    const result = await check(push([approval('Alice')], [['c1', 1, 'alice', 'alice']]));
    assert.deepEqual(result.violations.map((v) => v.login), ['alice']);
});

test('blocks when any approval in the run came from an author', async () => {
    const result = await check(push([approval('bob'), approval('alice')], [['c1', 1, 'alice', 'alice']]));
    assert.deepEqual(result.violations.map((v) => v.login), ['alice']);
});

test('ignores approvals that are rejected or for other environments', async () => {
    const approvals = [approval('alice', 'S3 Upload'), approval('alice', 'NPM Release', 'rejected'), approval('bob')];
    const result = await check(push(approvals, [['c1', 1, 'alice', 'alice']]));
    assert.deepEqual(result.approvers, ['bob']);
    assert.deepEqual(result.violations, []);
});

test('fails closed when the run has no approval for the environment', async () => {
    await assert.rejects(check(push([approval('bob', 'Other')], [['c1', 1, 'alice', 'alice']])), GuardError);
});

test('fails closed when a commit in the push is not from a merged PR', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']]);
    routes[`/repos/${repo}/commits/c1/pulls`] = [{ number: 1, merged_at: null }];
    await assert.rejects(check(routes), /c1 in the push does not belong to a merged PR/);
});

function withUnlinkedCommit(routes, { sha, subject, number, mergeCommitSha = sha, mergedAt = '2026-12-09T19:52:39Z' }) {
    const compare = routes[`/repos/${repo}/compare/${before}...${after}`];
    compare.commits.push({ sha, commit: { message: `${subject}\n\n* body` } });
    compare.total_commits++;
    routes[`/repos/${repo}/commits/${sha}/pulls`] = [];
    if (number) {
        routes[`/repos/${repo}/pulls/${number}`] = {
            number,
            html_url: `https://github.com/${repo}/pull/${number}`,
            title: `PR ${number}`,
            user: { login: 'stack-author' },
            merged_by: { login: 'stack-queuer' },
            merged_at: mergedAt,
            merge_commit_sha: mergeCommitSha,
        };
    }
    return routes;
}

const f06586f = 'f06586f7ee396e00e70a78f69096ec5bd1641372';

test('finds a stacked PR from its merge commit subject when GitHub has no commit link', async () => {
    const routes = withUnlinkedCommit(push([approval('stack-author')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'fix(replay): load a canvas image only after its command decodes (#6132)',
        number: 6132,
    });
    const result = await check(routes);
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1, 6132]);
    assert.deepEqual(result.violations, [{ login: 'stack-author', reasons: ['author of #6132'] }]);
    assert.deepEqual(
        result.blocked.map((b) => b.login),
        ['alice', 'stack-author', 'stack-queuer'],
    );
});

test('fails closed when the subject names a PR merged as a different commit', async () => {
    const routes = withUnlinkedCommit(push([approval('bob')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'chore: sneak in (#6132)',
        number: 6132,
        mergeCommitSha: 'e'.repeat(40),
    });
    await assert.rejects(check(routes), new RegExp(`${f06586f} in the push does not belong to a merged PR`));
});

test('fails closed when an unlinked commit names no PR', async () => {
    const routes = withUnlinkedCommit(push([approval('bob')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'chore: direct push',
    });
    await assert.rejects(check(routes), new RegExp(`${f06586f} in the push does not belong to a merged PR`));
});

test('fails closed when the subject names a PR that is not merged', async () => {
    const routes = withUnlinkedCommit(push([approval('bob')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'fix: something (#6132)',
        number: 6132,
        mergedAt: null,
    });
    await assert.rejects(check(routes), new RegExp(`${f06586f} in the push does not belong to a merged PR`));
});

test('fails closed when the subject names a number with no PR', async () => {
    const routes = withUnlinkedCommit(push([approval('bob')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'chore: x (#999)',
    });
    await assert.rejects(check(routes), new RegExp(`${f06586f} in the push does not belong to a merged PR`));
});

test('uses the subject when the commit links only to an unmerged PR', async () => {
    const routes = withUnlinkedCommit(push([approval('bob')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'fix(replay): load a canvas image only after its command decodes (#6132)',
        number: 6132,
    });
    routes[`/repos/${repo}/commits/${f06586f}/pulls`] = [{ number: 6131, merged_at: null }];
    const result = await check(routes);
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1, 6132]);
});

test('fails closed when "(#N)" is not at the end of the subject', async () => {
    const routes = withUnlinkedCommit(push([approval('bob')], [['c1', 1, 'alice', 'alice']]), {
        sha: f06586f,
        subject: 'fix: follow-up to (#6132) cleanup',
        number: 6132,
    });
    await assert.rejects(check(routes), new RegExp(`${f06586f} in the push does not belong to a merged PR`));
});

test('fails closed when the comparison does not list every commit', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']]);
    routes[`/repos/${repo}/compare/${before}...${after}`].total_commits = 300;
    await assert.rejects(check(routes), /Cannot list all 300 commits/);
});

test('fails closed when the push has no previous commit', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']]);
    await assert.rejects(
        checkReleaseApproval({ api: fakeApi(routes), repo, runId: 7, environment: 'NPM Release', before: '0'.repeat(40), after }),
        /has no previous commit/,
    );
});

test('surfaces GitHub API errors', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']]);
    delete routes[`/repos/${repo}/pulls/1`];
    await assert.rejects(check(routes), /GitHub API 404/);
});

test('retries GitHub server errors', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']]);
    const compare = `/repos/${repo}/compare/${before}...${after}`;
    const api = fakeApi(routes, { [compare]: 2 });
    const result = await checkReleaseApproval({ api, repo, runId: 7, environment: 'NPM Release', before, after });
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1]);
    await assert.rejects(
        checkReleaseApproval({ api: fakeApi(routes, { [compare]: 3 }), repo, runId: 7, environment: 'NPM Release', before, after }),
        /GitHub API 502/,
    );
});

const run = (env, options = {}) =>
    execFileSync('node', [script], { env: { ...process.env, ...env }, encoding: 'utf8', ...options });

test('leaves runs that are not pushes to GitHub\'s own check', () => {
    assert.match(run({ GITHUB_EVENT_NAME: 'workflow_dispatch' }), /Not a push \(workflow_dispatch\)/);
});

const pr = (number, author, mergedBy, title = `PR ${number}`) => ({
    number,
    title,
    html_url: `https://github.com/${repo}/pull/${number}`,
    user: author && { login: author },
    merged_by: mergedBy && { login: mergedBy },
});

test('blockedApprovers lists authors and enqueuers sorted by login', () => {
    const blocked = blockedApprovers([pr(2, 'zed', 'bob'), pr(1, 'alice', 'bob')]);
    assert.deepEqual(blocked, [
        { login: 'alice', reasons: ['author of #1'] },
        { login: 'bob', reasons: ['queued #2', 'queued #1'] },
        { login: 'zed', reasons: ['author of #2'] },
    ]);
});

test('blockedApprovers dedupes logins case-insensitively and keeps the first casing', () => {
    const blocked = blockedApprovers([pr(1, 'Alice', 'alice')]);
    assert.deepEqual(blocked, [{ login: 'Alice', reasons: ['author of #1', 'queued #1'] }]);
});

test('blockedApprovers skips bots and missing users', () => {
    const blocked = blockedApprovers([pr(1, 'dependabot[bot]', 'github-merge-queue[bot]'), pr(2, null, null)]);
    assert.deepEqual(blocked, []);
});

test('blockedMrkdwn links each login with its reasons', () => {
    const blocked = [
        { login: 'alice', reasons: ['queued #5273'] },
        { login: 'bob', reasons: ['author of #1', 'queued #2'] },
    ];
    assert.equal(
        blockedMrkdwn(blocked),
        '<https://github.com/alice|alice> (queued #5273), <https://github.com/bob|bob> (author of #1, queued #2)',
    );
    assert.equal(blockedMrkdwn([]), '');
});

test('prsMrkdwn escapes Slack control characters in titles', () => {
    const out = prsMrkdwn([pr(1, 'a', 'b', 'fix <b> & "quotes"'), pr(2, 'a', 'b')]);
    assert.equal(
        out,
        `<https://github.com/${repo}/pull/1|#1> fix &lt;b&gt; &amp; "quotes"\n<https://github.com/${repo}/pull/2|#2> PR 2`,
    );
});

test('prsMrkdwn truncates to the length limit', () => {
    const prs = [pr(1, 'a', 'b', 'x'.repeat(50)), pr(2, 'a', 'b', 'y'.repeat(50)), pr(3, 'a', 'b', 'z'.repeat(50))];
    const out = prsMrkdwn(prs, 130);
    assert.equal(out.split('\n').length, 2);
    assert.match(out, /…and 2 more$/);
});

test('guardOutputs summarizes the push', () => {
    const prs = [pr(1, 'alice', 'bob'), pr(2, 'carol', 'github-merge-queue[bot]')];
    const outputs = guardOutputs(prs, blockedApprovers(prs));
    assert.equal(outputs.blocked_logins, 'alice,bob,carol');
    assert.equal(outputs.prs, '1,2');
    assert.match(outputs.prs_mrkdwn, /^<.*\|#1> PR 1\n<.*\|#2> PR 2$/);
});

test('writeOutputs writes multiline values as heredocs', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'guard-')), 'output');
    writeOutputs(file, { prs: '1,2', prs_mrkdwn: 'a\nb' });
    const text = readFileSync(file, 'utf8');
    assert.match(text, /^prs<<(ghadelimiter_[\w-]+)\n1,2\n\1\nprs_mrkdwn<<(ghadelimiter_[\w-]+)\na\nb\n\2\n$/);
});

test('checkReleaseApproval exposes the blocked list and PRs for the outputs', async () => {
    const result = await check(push([approval('alice')], [['c1', 1, 'alice', 'github-merge-queue[bot]']]));
    assert.deepEqual(result.blocked, [{ login: 'alice', reasons: ['author of #1'] }]);
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1]);
});

test('report mode warns and writes empty outputs on errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-'));
    const output = join(dir, 'output');
    const out = run({
        MODE: 'report',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: join(dir, 'missing.json'),
        GITHUB_OUTPUT: output,
    });
    assert.match(out, /::warning title=Release approval guard::/);
    assert.match(readFileSync(output, 'utf8'), /blocked_logins<<ghadelimiter_[\w-]+\n\nghadelimiter_/);
});

test('rejects an unknown mode', () => {
    const script = fileURLToPath(new URL('./guard.mjs', import.meta.url));
    assert.throws(
        () => run({ MODE: 'bogus' }, { stdio: 'pipe' }),
        (e) => /Unknown mode "bogus"/.test(e.stdout),
    );
});

test('guardOutputs lists only violating approvers in violations_mrkdwn', async () => {
    const result = await check(push([approval('alice')], [['c1', 1, 'alice', 'bob']]));
    const outputs = guardOutputs(result.pullRequests, result.blocked, result.violations);
    assert.equal(outputs.violations_mrkdwn, '<https://github.com/alice|alice> (author of #1)');
    assert.match(outputs.blocked_mrkdwn, /bob/);
    assert.equal(guardOutputs(result.pullRequests, result.blocked).violations_mrkdwn, '');
});

test('releaseRange keeps the push range when no base is set', () => {
    assert.deepEqual(releaseRange({ before, after }), { before, after });
    assert.deepEqual(releaseRange({ before, after }, '  '), { before, after });
});

test('releaseRange compares from the base when set', () => {
    assert.deepEqual(releaseRange({ before, after }, ` ${base} `), { before: base, after });
});

test('releaseRange rejects a base that is not a full commit SHA', () => {
    for (const bad of ['a..b', 'a...b', 'x?y=1', 'a b', '../pulls', 'posthog-node@5.0.0', 'v1.2.3', 'abc1234', 'e'.repeat(41), 'g'.repeat(40)]) {
        assert.throws(() => releaseRange({ before, after }, bad), /is not a full 40-character commit SHA/);
    }
});

test('releaseRange requires a base only when require-base is set', () => {
    assert.deepEqual(releaseRange({ before, after }, '', false), { before, after });
    for (const empty of ['', '  ']) {
        assert.throws(() => releaseRange({ before, after }, empty, true), /base input is empty, but require-base is set/);
    }
    assert.deepEqual(releaseRange({ before, after }, base, true), { before: base, after });
});

test('a base covers PRs from an earlier push whose release never ran', async () => {
    const prs = [
        ['c1', 1, 'alice', 'github-merge-queue[bot]'],
        ['c2', 2, 'carol', 'carol'],
    ];
    const routes = push([approval('alice')], prs, base);
    const result = await checkReleaseApproval({ api: fakeApi(routes), repo, runId: 7, environment: 'NPM Release', before: base, after });
    assert.deepEqual(result.pullRequests.map((p) => p.number), [1, 2]);
    assert.deepEqual(result.violations.map((v) => v.login), ['alice']);
});

test('a base before the last version bump fails closed on the bump commit', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']], base);
    const compare = routes[`/repos/${repo}/compare/${base}...${after}`];
    compare.commits.unshift({ sha: 'bump' });
    compare.total_commits++;
    routes[`/repos/${repo}/commits/bump/pulls`] = [];
    await assert.rejects(
        checkReleaseApproval({ api: fakeApi(routes), repo, runId: 7, environment: 'NPM Release', before: base, after }),
        /bump in the push does not belong to a merged PR/,
    );
});

const compareRoute = (status) => ({ [`/repos/${repo}/compare/${base}...${before}`]: { status } });

test('assertReleaseBase passes when the base has no PR or only unmerged PRs', async () => {
    const path = `/repos/${repo}/commits/${base}/pulls`;
    const compare = compareRoute('ahead');
    await assertReleaseBase(fakeApi({ [path]: [], ...compare }), repo, base, before);
    await assertReleaseBase(fakeApi({ [path]: [{ number: 9, merged_at: null }], ...compare }), repo, base, before);
});

test('assertReleaseBase rejects a base that belongs to a merged PR', async () => {
    const path = `/repos/${repo}/commits/${base}/pulls`;
    const api = fakeApi({ [path]: [{ number: 9, merged_at: '2026-10-01T00:00:00Z' }], ...compareRoute('ahead') });
    await assert.rejects(assertReleaseBase(api, repo, base, before), /merged PR #9/);
});

test('assertReleaseBase accepts a base at or before the push\'s before', async () => {
    const path = `/repos/${repo}/commits/${base}/pulls`;
    for (const status of ['ahead', 'identical']) {
        await assertReleaseBase(fakeApi({ [path]: [], ...compareRoute(status) }), repo, base, before);
    }
});

test('assertReleaseBase rejects a base after or beside the push\'s before', async () => {
    const path = `/repos/${repo}/commits/${base}/pulls`;
    for (const status of ['behind', 'diverged']) {
        const api = fakeApi({ [path]: [], ...compareRoute(status) });
        await assert.rejects(assertReleaseBase(api, repo, base, before), /is not at or before the push's before/);
    }
});

test('assertReleaseBase fails closed without a previous commit', async () => {
    const api = fakeApi({ [`/repos/${repo}/commits/${base}/pulls`]: [] });
    for (const missing of [undefined, '', '0'.repeat(40)]) {
        await assert.rejects(assertReleaseBase(api, repo, base, missing), /has no previous commit/);
    }
});

async function serve(routes) {
    const server = createServer((req, res) => {
        const body = routes[req.url];
        res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body ?? { message: `no route ${req.url}` }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const runAsync = (env) =>
    new Promise((resolve) =>
        execFile('node', [script], { env: { ...process.env, ...env }, encoding: 'utf8' }, (error, stdout) =>
            resolve({ code: error?.code ?? 0, stdout }),
        ),
    );

const outputValue = (text, name) => text.match(new RegExp(`${name}<<(ghadelimiter_[\\w-]+)\\n([\\s\\S]*?)\\n\\1`))[2];

async function runBoth(routes, baseValue, extraEnv = {}) {
    const server = await serve(routes);
    try {
        const dir = mkdtempSync(join(tmpdir(), 'guard-'));
        const eventPath = join(dir, 'event.json');
        writeFileSync(eventPath, JSON.stringify({ before, after }));
        const env = (mode) => ({
            MODE: mode,
            ENVIRONMENT: 'NPM Release',
            BASE: baseValue,
            ...extraEnv,
            GH_TOKEN: 't',
            GITHUB_API_URL: server.url,
            GITHUB_REPOSITORY: repo,
            GITHUB_RUN_ID: '7',
            GITHUB_EVENT_NAME: 'push',
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_OUTPUT: join(dir, `${mode}-output`),
        });
        const report = await runAsync(env('report'));
        const enforce = await runAsync(env('enforce'));
        return {
            report,
            enforce,
            reportOutput: readFileSync(join(dir, 'report-output'), 'utf8'),
            enforceOutput: existsSync(join(dir, 'enforce-output')) ? readFileSync(join(dir, 'enforce-output'), 'utf8') : '',
        };
    } finally {
        server.close();
    }
}

const baseRoutes = (prs, status = 'ahead') => ({
    ...push([approval('bob')], prs, base),
    [`/repos/${repo}/commits/${base}/pulls`]: [],
    ...compareRoute(status),
});

test('report and enforce modes write the same PRs and blocked list for the same base', async () => {
    const prs = [
        ['c1', 1, 'alice', 'github-merge-queue[bot]'],
        ['c2', 2, 'carol', 'carol'],
    ];
    const { report, enforce, reportOutput, enforceOutput } = await runBoth(baseRoutes(prs), base);
    assert.equal(report.code, 0, report.stdout);
    assert.equal(enforce.code, 0, enforce.stdout);
    assert.match(enforce.stdout, new RegExp(`Checking the PRs in ${base}\\.\\.\\.${after} \\(since base\\)`));
    for (const name of ['prs', 'blocked_logins', 'blocked_mrkdwn', 'prs_mrkdwn']) {
        assert.equal(outputValue(reportOutput, name), outputValue(enforceOutput, name), name);
    }
    assert.equal(outputValue(enforceOutput, 'prs'), '1,2');
    assert.equal(outputValue(enforceOutput, 'blocked_logins'), 'alice,carol');
});

test('a base that belongs to a merged PR fails enforce and empties report', async () => {
    const routes = baseRoutes([['c1', 1, 'alice', 'alice']]);
    routes[`/repos/${repo}/commits/${base}/pulls`] = [{ number: 9, merged_at: '2026-10-01T00:00:00Z' }];
    const { report, enforce, reportOutput } = await runBoth(routes, base);
    assert.equal(report.code, 0, report.stdout);
    assert.match(report.stdout, /::warning title=Release approval guard::.*merged PR #9/);
    assert.equal(outputValue(reportOutput, 'prs'), '');
    assert.notEqual(enforce.code, 0, enforce.stdout);
    assert.match(enforce.stdout, /::error title=Release approval guard::.*merged PR #9/);
});

test('a base that is not a full SHA fails enforce and empties report', async () => {
    for (const bad of ['a..b', 'posthog-node@5.0.0', 'abc1234']) {
        const { report, enforce, reportOutput } = await runBoth(baseRoutes([['c1', 1, 'alice', 'alice']]), bad);
        assert.equal(report.code, 0, report.stdout);
        assert.equal(outputValue(reportOutput, 'prs'), '');
        assert.notEqual(enforce.code, 0, enforce.stdout);
        assert.match(enforce.stdout, /is not a full 40-character commit SHA/);
    }
});

test('a base inside the push fails enforce and empties report instead of dropping that push\'s PRs', async () => {
    const fixBase = 'f'.repeat(40);
    const prs = [
        ['c1', 1, 'alice', 'alice'],
        ['c2', 2, 'carol', 'carol'],
    ];
    for (const status of ['behind', 'diverged']) {
        const routes = {
            ...push([approval('alice')], prs, fixBase),
            [`/repos/${repo}/commits/${fixBase}/pulls`]: [],
            [`/repos/${repo}/compare/${fixBase}...${before}`]: { status },
        };
        const { report, enforce, reportOutput } = await runBoth(routes, fixBase);
        assert.equal(report.code, 0, report.stdout);
        assert.match(report.stdout, /::warning title=Release approval guard::.*is not at or before the push's before/);
        assert.equal(outputValue(reportOutput, 'prs'), '');
        assert.equal(outputValue(reportOutput, 'blocked_logins'), '');
        assert.notEqual(enforce.code, 0, enforce.stdout);
        assert.match(enforce.stdout, /::error title=Release approval guard::.*is not at or before the push's before/);
    }
});

test('an empty base with require-base fails enforce and empties report', async () => {
    const routes = baseRoutes([['c1', 1, 'alice', 'alice']]);
    const { report, enforce, reportOutput } = await runBoth(routes, '', { REQUIRE_BASE: 'true' });
    assert.equal(report.code, 0, report.stdout);
    assert.match(report.stdout, /::warning title=Release approval guard::The base input is empty, but require-base is set/);
    assert.equal(outputValue(reportOutput, 'prs'), '');
    assert.notEqual(enforce.code, 0, enforce.stdout);
    assert.match(enforce.stdout, /::error title=Release approval guard::The base input is empty, but require-base is set/);
});

test('an empty base without require-base keeps the push range', async () => {
    const routes = push([approval('bob')], [['c1', 1, 'alice', 'alice']]);
    const { report, enforce, reportOutput, enforceOutput } = await runBoth(routes, '');
    assert.equal(report.code, 0, report.stdout);
    assert.equal(enforce.code, 0, enforce.stdout);
    assert.match(enforce.stdout, new RegExp(`Checking the PRs in ${before}\\.\\.\\.${after} \\(push range\\)`));
    assert.equal(outputValue(reportOutput, 'prs'), '1');
    assert.equal(outputValue(enforceOutput, 'prs'), '1');
});

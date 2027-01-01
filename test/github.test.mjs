import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GhError } from '../pipeline/lib/proc.mjs';
import { createGitHub, parseConcatenatedJson, classifyApiError, OutboundScanBlocked, runScanner } from '../pipeline/lib/github.mjs';
import { createFakeGh, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLANTED, makeScanner, writeScanConfig } from './helpers/outbound-scan.mjs';

const cwd = process.cwd();
const REPO = { match: '^repo view', stdoutJson: REPO_VIEW };
const ME = { match: '^api user', stdout: 'me\n' };
const MARKER = '<!-- claude-pipeline:triage -->';
const mk = (entries) => {
  const fake = createFakeGh(entries);
  return { fake, gh: createGitHub({ cwd, env: fake.env }) };
};

// ---- repo / viewer --------------------------------------------------------------------------

test('repo() parses gh repo view once and caches it', () => {
  const { fake, gh } = mk([REPO]);
  assert.deepEqual(gh.repo(), { owner: 'acme', name: 'widgets', slug: 'acme/widgets', host: 'github.com', defaultBranch: 'main', defaultBranchReported: true });
  gh.repo();
  assert.equal(fake.lines().filter((l) => l.startsWith('repo view')).length, 1);
});

test('viewer() returns the trimmed login and is cached', () => {
  const { fake, gh } = mk([REPO, ME]);
  assert.equal(gh.viewer(), 'me');
  gh.viewer();
  assert.equal(fake.calls().length, 2, 'one `repo view` and one `api user`');
});

// Failure caught (R2-B1): a login taken from gh's own host although the repository could not be read; and a report given --repo-slug failing outside one.
test('viewer() throws when the repository cannot be read; { anyHost: true } asks gh\'s own host without reading it', () => {
  const strict = mk([ME]);
  assert.throws(() => strict.gh.viewer(), GhError);
  assert.equal(strict.fake.lines().some((l) => l.startsWith('api user')), false);
  const any = mk([ME]);
  assert.equal(any.gh.viewer({ anyHost: true }), 'me');
  any.gh.viewer({ anyHost: true });
  assert.deepEqual(any.fake.lines(), ['api user -q .login']);
});

test('every method throws GhError when gh fails (an API error is never "fine")', () => {
  const { gh } = mk([{ match: '.', stderr: 'boom', code: 1 }]);
  assert.throws(() => gh.viewer(), GhError);
  assert.throws(() => gh.repo(), GhError);
  assert.throws(() => gh.listIssues({ label: 'x' }), GhError);
  assert.throws(() => gh.prLabels(1), GhError);
});

test('authStatus reports ok from the exit code and never throws', () => {
  assert.equal(mk([{ match: '^auth status', code: 0 }]).gh.authStatus().ok, true);
  const bad = mk([{ match: '^auth status', code: 1, stderr: 'You are not logged in' }]).gh.authStatus();
  assert.equal(bad.ok, false);
  assert.match(bad.message, /not logged in/);
});

// ---- PRs, labels, issues --------------------------------------------------------------------

test('prView asks for exactly the requested fields', () => {
  const { fake, gh } = mk([{ match: '^pr view 7', stdoutJson: { headRefOid: 'abc', title: 't' } }]);
  assert.deepEqual(gh.prView(7, ['headRefOid', 'title']), { headRefOid: 'abc', title: 't' });
  assert.equal(fake.lines()[0], 'pr view 7 --json headRefOid,title');
});

test('prLabels returns label names', () => {
  const { gh } = mk([{ match: '^pr view 7 --json labels', stdoutJson: { labels: [{ name: 'a' }, { name: 'b' }] } }]);
  assert.deepEqual(gh.prLabels(7), ['a', 'b']);
});

test('addLabels / removeLabels use gh pr edit; an empty list makes no call', () => {
  const { fake, gh } = mk([{ match: '^pr edit', code: 0 }]);
  gh.addLabels(5, ['needs-human', 'x']);
  gh.removeLabels(5, ['awaiting-review']);
  gh.addLabels(5, []);
  assert.deepEqual(fake.lines(), [
    'pr edit 5 --add-label needs-human --add-label x',
    'pr edit 5 --remove-label awaiting-review',
  ]);
});

test('a non-numeric PR number is rejected before any gh call', () => {
  const { fake, gh } = mk([]);
  assert.throws(() => gh.prLabels('5; rm -rf'), /PR number/);
  assert.equal(fake.calls().length, 0);
});

test('listIssues defaults to open issues and passes the label', () => {
  const { fake, gh } = mk([{ match: '^issue list', stdoutJson: [{ number: 3, title: 't', url: 'u', labels: [] }] }]);
  assert.equal(gh.listIssues({ label: 'pipeline-pause' })[0].number, 3);
  assert.equal(fake.lines()[0], 'issue list --label pipeline-pause --state open --json number,title,url,labels --limit 100');
});

test('issueCreate posts JSON on stdin and returns {number, url}', () => {
  const { fake, gh } = mk([REPO, { match: '^api -X POST repos/acme/widgets/issues ', stdoutJson: { number: 9, html_url: 'https://github.com/acme/widgets/issues/9' } }]);
  const r = gh.issueCreate({ title: 'T', body: 'B', labels: ['agent-suggestion'] });
  assert.deepEqual(r, { number: 9, url: 'https://github.com/acme/widgets/issues/9' });
  const call = fake.calls().find((c) => c.argv[0] === 'api');
  assert.ok(call.argv.includes('--input'));
  assert.deepEqual(JSON.parse(call.stdin), { title: 'T', body: 'B', labels: ['agent-suggestion'] });
});

test('listPrs filters by label and state', () => {
  const { fake, gh } = mk([{ match: '^pr list', stdoutJson: [{ number: 1 }] }]);
  assert.equal(gh.listPrs({ label: 'awaiting-review' }).length, 1);
  assert.equal(fake.lines()[0], 'pr list --label awaiting-review --state open --json number,title,headRefName,url --limit 100');
});

// ---- comments -------------------------------------------------------------------------------

test('parseConcatenatedJson handles paginated arrays glued together, slurped arrays and braces in strings', () => {
  assert.deepEqual(parseConcatenatedJson('[{"a":1}]\n[{"b":"}]["},{"c":3}]'), [{ a: 1 }, { b: '}][' }, { c: 3 }]);
  assert.deepEqual(parseConcatenatedJson('[[{"a":1}],[{"b":2}]]'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(parseConcatenatedJson('[]'), []);
  assert.deepEqual(parseConcatenatedJson(''), []);
  assert.throws(() => parseConcatenatedJson('[{"a":1}'), /truncated|unbalanced/i);
  assert.throws(() => parseConcatenatedJson('nope'), /unexpected/i);
});

test('listComments concatenates every page', () => {
  const page1 = JSON.stringify([{ id: 1, body: 'a' }, { id: 2, body: 'b' }]);
  const page2 = JSON.stringify([{ id: 3, body: 'c' }]);
  const { fake, gh } = mk([REPO, { match: 'issues/4/comments --paginate', stdout: `${page1}${page2}` }]);
  assert.deepEqual(gh.listComments(4).map((c) => c.id), [1, 2, 3]);
  assert.ok(fake.lines().includes('api repos/acme/widgets/issues/4/comments --paginate'));
});

test('pullFiles concatenates every page of pulls/N/files (gh --paginate prints one array per page)', () => {
  const page1 = JSON.stringify([{ filename: 'a.js', status: 'added' }, { filename: 'new.js', previous_filename: 'old.js', status: 'renamed' }]);
  const page2 = JSON.stringify([{ filename: 'c.js', status: 'modified' }]);
  const { fake, gh } = mk([REPO, { match: 'pulls/4/files', stdout: `${page1}${page2}` }]);
  assert.deepEqual(gh.pullFiles(4).map((f) => f.filename), ['a.js', 'new.js', 'c.js']);
  assert.equal(gh.pullFiles(4)[1].previous_filename, 'old.js');
  assert.ok(fake.lines().includes('api repos/acme/widgets/pulls/4/files?per_page=100 --paginate'));
  assert.throws(() => mk([REPO, { match: 'pulls/4/files', stdout: page1 + '[{"filename":' }]).gh.pullFiles(4), GhError);
});

const comments = (...c) => ({ match: 'issues/4/comments --paginate', stdoutJson: c });

test('upsertComment PATCHes the viewer\'s existing marker comment (the newest one)', () => {
  const { fake, gh } = mk([
    REPO, ME,
    comments(
      { id: 10, body: `${MARKER}\nold`, user: { login: 'me' } },
      { id: 12, body: `${MARKER}\nnewer`, user: { login: 'me' } },
      { id: 11, body: 'unrelated', user: { login: 'me' } },
    ),
    { match: '^api -X PATCH repos/acme/widgets/issues/comments/12 ', stdoutJson: { id: 12, html_url: 'https://x/12' } },
  ]);
  const r = gh.upsertComment(4, MARKER, `${MARKER}\nnew body`);
  assert.deepEqual(r, { id: 12, url: 'https://x/12', action: 'updated' });
  const patch = fake.calls().find((c) => c.argv.includes('PATCH'));
  assert.deepEqual(JSON.parse(patch.stdin), { body: `${MARKER}\nnew body` });
  assert.ok(!fake.lines().some((l) => l.includes('-X POST')));
});

// Failure caught (R1-B2): GH_HOST names another server than the repository's: `gh api` listed and wrote the comment there, publishing the local findings to a same-named PR.
test('gh api calls go to the repository\'s own host, not GH_HOST\'s: the listing, the login, the PATCH and the POST', () => {
  for (const [mine, method] of [[[{ id: 5, body: `${MARKER}\nold`, user: { login: 'me' } }], 'PATCH'], [[], 'POST']]) {
    const calls = [];
    const ghFn = (args, { env }) => {
      calls.push({ args, host: env?.GH_HOST });
      const reply = args[0] === 'repo' ? { ...REPO_VIEW, url: 'https://ghe.a.example/acme/widgets' } : args.includes('--paginate') ? mine : { id: 5, html_url: 'u' };
      return { code: 0, stdout: args[1] === 'user' ? 'me\n' : JSON.stringify(reply), stderr: '' };
    };
    createGitHub({ cwd, env: { GH_HOST: 'b.example' }, ghFn }).upsertComment(4, MARKER, `${MARKER}\nnew`);
    const api = calls.filter((c) => c.args[0] === 'api');
    assert.deepEqual(api.map((c) => c.host), ['ghe.a.example', 'ghe.a.example', 'ghe.a.example'], JSON.stringify(api));
    assert.ok(api.some((c) => c.args.includes(method)), method);
  }
});

// Failure caught (R2-B1): one failed `repo view` was swallowed and GH_HOST's login cached; the listing, pinned to the repository's host once it answered,
// was then filtered by that login: another author's comment was PATCHed, or a duplicate POSTed.
test('a failed repository lookup never leaves GH_HOST\'s login to pick the comment: the write throws, and the next one asks the repository\'s host', () => {
  const writes = [];
  let down = true;
  const ghFn = (args, { env }) => {
    const reply = (stdout, code = 0) => ({ code, stdout, stderr: code ? 'HTTP 502' : '' });
    if (args[0] === 'repo') {
      if (!down) return reply(JSON.stringify({ ...REPO_VIEW, url: 'https://ghe.a.example/acme/widgets' }));
      down = false;
      return reply('', 1);
    }
    if (args[1] === 'user') return reply(env.GH_HOST === 'ghe.a.example' ? 'me\n' : 'other\n');
    if (args.includes('--paginate')) return reply(JSON.stringify([{ id: 10, body: MARKER, user: { login: 'me' } }, { id: 11, body: MARKER, user: { login: 'other' } }]));
    writes.push(args.join(' '));
    return reply(JSON.stringify({ id: 10, html_url: 'u' }));
  };
  const client = () => createGitHub({ cwd, env: { GH_HOST: 'b.example' }, ghFn });
  const gh = client();
  assert.throws(() => gh.upsertComment(4, MARKER, `${MARKER}\nnew`), GhError);
  assert.deepEqual(writes, []);
  gh.upsertComment(4, MARKER, `${MARKER}\nnew`);
  assert.deepEqual(writes, ['api -X PATCH repos/acme/widgets/issues/comments/10 --input -']);
  // a login read for no repository (preflight) is not reused once the repository's host is known
  const later = client();
  assert.equal(later.viewer({ anyHost: true }), 'other');
  assert.equal(later.viewer(), 'me');
});

test('upsertComment POSTs when only ANOTHER user has a marker comment (never edit what is not ours)', () => {
  const { fake, gh } = mk([
    REPO, ME,
    comments({ id: 10, body: `${MARKER}\nforged`, user: { login: 'mallory' } }),
    { match: '^api -X POST repos/acme/widgets/issues/4/comments ', stdoutJson: { id: 99, html_url: 'https://x/99' } },
  ]);
  const r = gh.upsertComment(4, MARKER, `${MARKER}\nmine`);
  assert.deepEqual(r, { id: 99, url: 'https://x/99', action: 'created' });
  assert.ok(!fake.lines().some((l) => l.includes('PATCH')));
});

test('upsertComment only matches a comment that STARTS with the marker', () => {
  const { gh } = mk([
    REPO, ME,
    comments({ id: 10, body: `quoting ${MARKER} in the middle`, user: { login: 'me' } }),
    { match: '^api -X POST ', stdoutJson: { id: 5, html_url: 'u' } },
  ]);
  assert.equal(gh.upsertComment(4, MARKER, `${MARKER}\nx`).action, 'created');
});

test('upsertComment refuses a body that does not start with its marker (it would never be found again)', () => {
  const { fake, gh } = mk([REPO, ME]);
  assert.throws(() => gh.upsertComment(4, MARKER, 'no marker here'), /marker/);
  assert.equal(fake.calls().length, 0);
});

test('upsertComment finds the marker comment across a second page', () => {
  const page1 = JSON.stringify([{ id: 1, body: 'x', user: { login: 'me' } }]);
  const page2 = JSON.stringify([{ id: 2, body: `${MARKER}\nold`, user: { login: 'me' } }]);
  const { gh } = mk([
    REPO, ME,
    { match: 'comments --paginate', stdout: page1 + page2 },
    { match: '^api -X PATCH repos/acme/widgets/issues/comments/2 ', stdoutJson: { id: 2, html_url: 'u' } },
  ]);
  assert.equal(gh.upsertComment(4, MARKER, `${MARKER}\nnew`).action, 'updated');
});

// ---- branch protection ----------------------------------------------------------------------

test('protection: 200 returns the parsed body', () => {
  const { gh } = mk([REPO, { match: 'branches/main/protection', stdoutJson: { enforce_admins: { enabled: true } } }]);
  assert.deepEqual(gh.protection('main'), { status: 200, json: { enforce_admins: { enabled: true } } });
});

test('protection: 403 "Upgrade to GitHub Pro" is a plan problem', () => {
  const { gh } = mk([REPO, {
    match: 'protection',
    code: 1,
    stdout: '{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","status":"403"}',
    stderr: 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)',
  }]);
  const r = gh.protection('main');
  assert.equal(r.status, 403);
  assert.equal(r.reason, 'plan');
  assert.match(r.message, /Upgrade to GitHub Pro/);
});

test('protection: any other 403 is a permission problem', () => {
  const { gh } = mk([REPO, { match: 'protection', code: 1, stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' }]);
  const r = gh.protection('main');
  assert.equal(r.status, 403);
  assert.equal(r.reason, 'permission');
});

test('protection: "Branch not protected" is a 404', () => {
  const { gh } = mk([REPO, { match: 'protection', code: 1, stderr: 'gh: Branch not protected (HTTP 404)' }]);
  const r = gh.protection('main');
  assert.equal(r.status, 404);
  assert.equal(r.reason, 'not-protected');
});

test('protection: an unrecognised failure throws instead of being read as a status', () => {
  const { gh } = mk([REPO, { match: 'protection', code: 1, stderr: 'gh: Server Error (HTTP 502)' }]);
  assert.throws(() => gh.protection('main'), GhError);
});

test('classifyApiError ignores errors it does not recognise', () => {
  assert.equal(classifyApiError({ stderr: 'gh: Server Error (HTTP 502)', stdout: '' }), null);
});

test('protection: a branch containing a slash keeps its slashes in the path', () => {
  const { fake, gh } = mk([REPO, { match: 'protection', stdoutJson: {} }]);
  gh.protection('release/1.x');
  assert.ok(fake.lines().includes('api repos/acme/widgets/branches/release/1.x/protection'));
});

// ---- checks ---------------------------------------------------------------------------------

test('checks parses the JSON that gh prints while exiting 8 (pending) or 1 (failed)', () => {
  const rows = [{ name: 'ci', state: 'PENDING', bucket: 'pending', link: 'l', workflow: 'w' }];
  for (const code of [0, 1, 8]) {
    const { gh } = mk([{ match: '^pr checks 3', stdoutJson: rows, code }]);
    assert.deepEqual(gh.checks(3), rows, `exit ${code}`);
  }
});

test('checks passes --required, and throws when stdout is not JSON', () => {
  const { fake, gh } = mk([{ match: '^pr checks 3 .*--required', stdoutJson: [], code: 0 }]);
  gh.checks(3, { required: true });
  assert.equal(fake.lines()[0], 'pr checks 3 --json name,state,bucket,link,workflow --required');
  const bad = mk([{ match: '^pr checks', stderr: "no checks reported on the 'x' branch", code: 1 }]);
  assert.throws(() => bad.gh.checks(3), GhError);
});

test('a gh call that timed out is a failure even if it printed something parseable', () => {
  const gh = createGitHub({ cwd, ghFn: () => ({ code: 0, stdout: '[]', stderr: '', timedOut: true }) });
  assert.throws(() => gh.checks(3), GhError);
  assert.throws(() => gh.listIssues({ label: 'x' }), GhError);
});

test('pagePullRequests: extra variables reach gh api graphql as -f name=value', () => {
  const calls = [];
  const ghFn = (args) => {
    calls.push(args);
    if (args[0] === 'repo') return { code: 0, stdout: JSON.stringify(REPO_VIEW), stderr: '', timedOut: false };
    const data = { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '', timedOut: false };
  };
  const gh = createGitHub({ cwd, ghFn });
  gh.pagePullRequests('query { x }', () => {}, { branch: 'feat/x' });
  const gql = calls.find((a) => a[0] === 'api');
  const at = gql.indexOf('branch=feat/x');
  assert.ok(at > 0 && gql[at - 1] === '-f');
});

test('pagePullRequests: extra variables cannot override owner, name, first or after', () => {
  const calls = [];
  const ghFn = (args) => {
    calls.push(args);
    if (args[0] === 'repo') return { code: 0, stdout: JSON.stringify(REPO_VIEW), stderr: '', timedOut: false };
    const data = { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '', timedOut: false };
  };
  const gh = createGitHub({ cwd, ghFn });
  gh.pagePullRequests('query { x }', () => {}, { branch: 'feat/x', owner: 'evil', name: 'evil', first: 1, after: 'evil' });
  const gql = calls.find((a) => a[0] === 'api');
  assert.ok(gql.includes('owner=acme') && gql.includes('name=widgets'), gql.join(' '));
  assert.ok(gql.includes('branch=feat/x'));
  assert.deepEqual(gql.filter((a) => /=evil$|^first=1$|^after=/.test(a)), [], gql.join(' '));
});

// #188: a gh reply cut at the buffer limit is not gh's answer: no HTTP 404 / 422 text in it may be classified.
test('protection / updateBranch / checks: an overBuffer reply throws (its text is never classified), and the error says so', () => {
  const cut = (stderr, extra = {}) => ({ code: 1, stdout: '', stderr, timedOut: false, overBuffer: true, signal: null, ...extra });
  const mkGh = (reply) => createGitHub({ cwd, ghFn: (args) => (args[0] === 'repo' ? { code: 0, stdout: JSON.stringify(REPO_VIEW), stderr: '', timedOut: false } : reply) });
  assert.throws(() => mkGh(cut('gh: Branch not protected (HTTP 404)')).protection('main'), (e) => e instanceof GhError && e.overBuffer === true);
  assert.throws(() => mkGh(cut('gh: Not Found (HTTP 404)')).protection('main'), GhError);
  assert.throws(() => mkGh(cut('HTTP 422 expected head sha didn\'t match')).updateBranch(3, 'a'.repeat(40)), GhError);
  assert.throws(() => mkGh({ code: 0, stdout: '[]', stderr: '', timedOut: false, overBuffer: true }).checks(3), GhError);
  // sanity: the same text without the flag is still an answer
  assert.deepEqual(mkGh(cut('gh: Branch not protected (HTTP 404)', { overBuffer: false })).protection('main').reason, 'not-protected');
});

// ---- rate-limit retry of idempotent operations (#190 item 5) ----------------------------------
// ghFn is a JS function here: `script(args, n)` answers the n-th call (1-based); every call and every sleep is recorded.
const SECONDARY_LIMIT = 'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)';
const mkRetry = (answer, { env, maxMs } = {}) => {
  const calls = [];
  const waits = [];
  const logs = [];
  const ghFn = (args, opts) => {
    calls.push({ line: args.join(' '), input: opts?.input });
    if (args[0] === 'repo') return { code: 0, stdout: JSON.stringify(REPO_VIEW), stderr: '' };
    if (args.join(' ') === 'api user -q .login') return { code: 0, stdout: 'me\n', stderr: '' };
    return answer(args, calls.length, opts);
  };
  const gh = createGitHub({ cwd, env, ghFn, retry: { sleep: (ms) => waits.push(ms), log: (l) => logs.push(l), now: () => 0, ...(maxMs === undefined ? {} : { maxMs }) } });
  return { gh, calls, waits, logs };
};
const limitedReply = { code: 1, stdout: '', stderr: SECONDARY_LIMIT };
const okJson = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });

test('upsertComment: a POST that failed with a rate limit but was stored is PATCHed on the retry (one comment, no duplicate)', () => {
  const stored = [];
  let posts = 0;
  const { gh, waits } = mkRetry((args, _n, opts) => {
    const line = args.join(' ');
    if (line.includes('comments --paginate')) return okJson(stored);
    if (line.startsWith('api -X POST')) {
      posts += 1;
      stored.push({ id: 10, body: JSON.parse(opts.input).body, user: { login: 'me' } }); // the write landed...
      return limitedReply; // ...but the answer was a rate limit
    }
    if (line.startsWith('api -X PATCH')) return okJson({ id: 10, html_url: 'u' });
    throw new Error(`unexpected ${line}`);
  });
  const r = gh.upsertComment(4, MARKER, `${MARKER}\nbody`, { retry: true });
  assert.equal(r.action, 'updated');
  assert.equal(posts, 1);
  assert.equal(stored.length, 1);
  assert.deepEqual(waits, [60_000]);
});

test('upsertComment: secondary limit twice, then success: waits recorded (60 s, then the capped remainder)', () => {
  let n = 0;
  const { gh, waits, logs } = mkRetry((args) => {
    const line = args.join(' ');
    if (line.includes('comments --paginate')) return okJson([]);
    n += 1;
    return n <= 2 ? limitedReply : okJson({ id: 1, html_url: 'u' });
  });
  assert.equal(gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }).action, 'created');
  assert.deepEqual(waits, [60_000, 40_000]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /100 s retry cap/);
});

test('retry: a rate limit on a later page restarts the whole paged list; a half list is never used', () => {
  let listCalls = 0;
  const page1 = [{ id: 1, body: 'x', user: { login: 'me' } }];
  const page2 = [{ id: 2, body: `${MARKER}\nold`, user: { login: 'me' } }];
  const { gh, calls } = mkRetry((args) => {
    const line = args.join(' ');
    if (line.includes('comments --paginate')) {
      listCalls += 1;
      // gh --paginate got page 1, then the limit on page 2: non-zero exit with page 1 already on stdout
      return listCalls === 1 ? { code: 1, stdout: JSON.stringify(page1), stderr: SECONDARY_LIMIT } : okJson([...page1, ...page2]);
    }
    if (line.startsWith('api -X PATCH repos/acme/widgets/issues/comments/2 ')) return okJson({ id: 2, html_url: 'u' });
    throw new Error(`unexpected ${line}`);
  });
  assert.equal(gh.upsertComment(4, MARKER, `${MARKER}\nnew`, { retry: true }).action, 'updated');
  assert.equal(listCalls, 2);
  assert.ok(!calls.some((c) => c.line.startsWith('api -X POST')), 'the half list (page 1 only) did not make it create a duplicate');
  // and listComments itself, opted in, returns the full list
  listCalls = 0;
  assert.equal(gh.listComments(4, { retry: true }).length, 2);
});

test('retry: Retry-After is honoured and a permission 403 / timeout is one call with no sleep', () => {
  const a = mkRetry(() => ({ code: 1, stdout: '', stderr: `${SECONDARY_LIMIT}\nRetry-After: 7` }));
  let n = 0;
  const b = mkRetry(() => (++n === 1 ? { code: 1, stdout: '', stderr: `${SECONDARY_LIMIT}\nRetry-After: 7` } : okJson([])));
  assert.deepEqual(b.gh.listComments(4, { retry: true }), []);
  assert.deepEqual(b.waits, [7000]);
  void a;
  const perm = mkRetry(() => ({ code: 1, stdout: '', stderr: 'gh: Resource not accessible by integration (HTTP 403)' }));
  assert.throws(() => perm.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), GhError);
  assert.equal(perm.calls.filter((c) => c.line.includes('comments --paginate')).length, 1);
  assert.deepEqual(perm.waits, []);
  const slow = mkRetry(() => ({ code: 1, stdout: '', stderr: SECONDARY_LIMIT, timedOut: true }));
  assert.throws(() => slow.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), GhError);
  assert.equal(slow.calls.filter((c) => c.line.includes('comments --paginate')).length, 1);
  assert.deepEqual(slow.waits, []);
});

test('retry: PIPELINE_GH_RETRY_MS=0 is off; a larger value cannot exceed the default; a smaller one shortens', () => {
  const off = mkRetry(() => limitedReply, { env: { PIPELINE_GH_RETRY_MS: '0' } });
  assert.throws(() => off.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), GhError);
  assert.deepEqual(off.waits, []);
  assert.equal(off.calls.filter((c) => c.line.includes('comments --paginate')).length, 1);
  const big = mkRetry(() => limitedReply, { env: { PIPELINE_GH_RETRY_MS: '9999999' } });
  assert.throws(() => big.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), GhError);
  assert.equal(big.waits.reduce((a, b) => a + b, 0), 100_000);
  const short = mkRetry(() => limitedReply, { env: { PIPELINE_GH_RETRY_MS: '5000' } });
  assert.throws(() => short.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), GhError);
  assert.deepEqual(short.waits, [5000]);
});

test('retry: cap exceeded surfaces the last stderr', () => {
  const { gh, waits } = mkRetry(() => limitedReply);
  assert.throws(() => gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), (e) => e instanceof GhError && /secondary rate limit/.test(e.stderr));
  assert.deepEqual(waits, [60_000, 40_000]);
});

test('retry: primary limit reads gh api rate_limit; a reset beyond the cap throws at once naming it; the earliest exhausted resource counts', () => {
  const primary = { code: 1, stdout: '', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' };
  const limits = (core, graphql) => okJson({ resources: { core: { remaining: 0, reset: core }, graphql: { remaining: 0, reset: graphql } } });
  const far = mkRetry((args) => (args[1] === 'rate_limit' ? limits(3600, 7200) : primary));
  assert.throws(() => far.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }), (e) => /resets at 1970-01-01T01:00:00\.000Z/.test(e.message));
  assert.deepEqual(far.waits, []);
  // core resets in 3600 s, graphql in 30 s: the 30 s one is the earliest, it fits the cap, and the retry goes through
  let first = true;
  const near = mkRetry((args) => {
    if (args[1] === 'rate_limit') return limits(3600, 30);
    if (args.join(' ').includes('comments --paginate')) {
      if (first) { first = false; return primary; }
      return okJson([]);
    }
    return okJson({ id: 1, html_url: 'u' });
  });
  assert.equal(near.gh.upsertComment(4, MARKER, `${MARKER}\nx`, { retry: true }).action, 'created');
  assert.deepEqual(near.waits, [31_000]);
});

test('addLabels and removeLabels retry only when opted in (hold and merge paths keep no-retry, no-sleep)', () => {
  let n = 0;
  const optIn = mkRetry(() => (++n === 1 ? limitedReply : { code: 0, stdout: '', stderr: '' }));
  optIn.gh.addLabels(3, ['x'], { retry: true });
  assert.deepEqual(optIn.waits, [60_000]);
  n = 0;
  optIn.gh.removeLabels(3, ['x'], { retry: true });
  assert.equal(n, 2);
  const plain = mkRetry(() => limitedReply);
  assert.throws(() => plain.gh.addLabels(3, ['x']), GhError);
  assert.throws(() => plain.gh.removeLabels(3, ['x']), GhError);
  assert.throws(() => plain.gh.deleteLabel(3, 'x'), GhError);
  assert.throws(() => plain.gh.listComments(3), GhError);
  assert.deepEqual(plain.waits, []);
  assert.equal(plain.calls.filter((c) => !c.line.startsWith('repo') && !c.line.startsWith('api user')).length, 4);
});

test('the hold route (lib/hold.mjs restoreLabel, readTimeline) does not retry a rate-limited call and never sleeps', async () => {
  const { restoreLabel, readTimeline } = await import('../pipeline/lib/hold.mjs');
  const { gh, calls, waits } = mkRetry(() => limitedReply);
  const reason = restoreLabel(gh, 3);
  assert.match(String(reason), /rate limit/);
  assert.equal(readTimeline(gh, 3).ok, false);
  assert.deepEqual(waits, []);
  assert.equal(calls.filter((c) => !c.line.startsWith('repo') && !c.line.startsWith('api user')).length, 2, 'one call each, no retry');
});

test('a nested retrying() shares the outermost cap', () => {
  const { gh, waits } = mkRetry(() => limitedReply);
  assert.throws(() => gh.retrying(() => gh.listComments(4, { retry: true })), GhError);
  assert.equal(waits.reduce((a, b) => a + b, 0), 100_000);
});

// ---- #268: the creator issue scan ---------------------------------------------------------------------------

function scanGh(reply = { code: 0, stdout: '[]', stderr: '', timedOut: false }) {
  const calls = [];
  const ghFn = (args, opts) => {
    calls.push({ args, timeoutMs: opts.timeoutMs });
    if (args[0] === 'repo') return { code: 0, stdout: JSON.stringify(REPO_VIEW), stderr: '', timedOut: false };
    if (args[0] === 'api' && String(args[1]).includes('/issues?creator=')) return reply;
    return { code: 0, stdout: '{}', stderr: '', timedOut: false };
  };
  return { calls, gh: createGitHub({ cwd, ghFn }) };
}
const scanCall = (calls) => calls.find((c) => String(c.args[1] ?? '').includes('/issues?creator='));

test('listIssuesByCreator: per_page=100, no since by default, and a 180 s timeout for this call only', () => {
  const { calls, gh } = scanGh();
  gh.listIssuesByCreator({ creator: 'me' });
  const c = scanCall(calls);
  assert.deepEqual(c.args, ['api', 'repos/acme/widgets/issues?creator=me&state=all&per_page=100', '--paginate']);
  assert.equal(c.timeoutMs, 180_000);
  gh.listIssues({ label: 'x' });
  gh.viewer();
  const others = calls.filter((x) => x !== c);
  assert.ok(others.length >= 3 && others.every((x) => x.timeoutMs === 60_000), JSON.stringify(others.map((x) => [x.args[0], x.timeoutMs])));
});

test('listIssuesByCreator: since is URL-encoded into the query; the listing helpers elsewhere keep per_page=30', () => {
  const { calls, gh } = scanGh();
  gh.listIssuesByCreator({ creator: 'me', state: 'all', since: '2026-11-09T23:30:00Z' });
  assert.equal(scanCall(calls).args[1], 'repos/acme/widgets/issues?creator=me&state=all&per_page=100&since=2026-11-09T23%3A30%3A00Z');
  const comments = scanGh({ code: 0, stdout: '[]', stderr: '', timedOut: false });
  comments.gh.listComments(5);
  assert.ok(comments.calls.some((c) => /issues\/5\/comments$/.test(String(c.args[1]))), 'comments are untouched');
});

test('listIssuesByCreator: a 180 s timeout and a mid-pagination failure are GhErrors', () => {
  assert.throws(() => scanGh({ code: 124, stdout: '[{"number":1}]', stderr: '', timedOut: true }).gh.listIssuesByCreator({ creator: 'me' }), GhError);
  assert.throws(() => scanGh({ code: 1, stdout: '[{"number":1}]', stderr: 'HTTP 502', timedOut: false }).gh.listIssuesByCreator({ creator: 'me', since: '2026-11-09T23:30:00Z' }), GhError);
});

// #396: writeSummaryComment holds the id of its own fresh read, so the write PATCHes that id; the comments are listed once (the read), not again for the write.
test('writeSummaryComment PATCHes the id it read: no second listing of the comments; with no comment yet it creates one', async () => {
  const { writeSummaryComment, readSummaryComment } = await import('../pipeline/lib/summary-comment.mjs');
  const { MARKERS } = await import('../pipeline/lib/render.mjs');
  const listings = (fake) => fake.lines().filter((l) => l.includes('issues/4/comments --paginate')).length;
  const a = mk([
    REPO, ME,
    comments(
      { id: 10, body: `${MARKERS.summary}\nold`, user: { login: 'me' } },
      { id: 12, body: `${MARKERS.summary}\nnewer`, user: { login: 'me' } },
      { id: 13, body: `${MARKERS.summary}\nsomeone else's`, user: { login: 'other' } },
    ),
    { match: '^api -X PATCH repos/acme/widgets/issues/comments/12 ', stdoutJson: { id: 12, html_url: 'https://x/12' } },
  ]);
  const existing = readSummaryComment(a.gh, 4);
  assert.equal(listings(a.fake), 1);
  const r = writeSummaryComment(a.gh, 4, { sections: 'new sections', existing });
  assert.deepEqual([r.id, r.action], [12, 'updated']);
  assert.equal(listings(a.fake), 1, 'the write did not list the comments again');
  assert.ok(a.fake.lines().some((l) => l.includes('-X PATCH repos/acme/widgets/issues/comments/12 ')));

  const b = mk([REPO, ME, comments(), { match: '^api -X POST repos/acme/widgets/issues/4/comments ', stdoutJson: { id: 99, html_url: 'https://x/99' } }]);
  const created = writeSummaryComment(b.gh, 4, { sections: 'first' });
  assert.equal(created.action, 'created');
});

// ---- outbound text guard (lib/github.mjs): a listed repository's text goes through a machine-local scanner first ----

const scanKit = (t, mode = 'scan', { listed = 'acme/widgets' } = {}) => {
  const { fake, gh } = mk([REPO, { match: '^api -X', stdoutJson: { id: 5, number: 5, html_url: 'https://x/5' } }, { match: '^(label|pr edit)', stdout: '' }, { match: '^api graphql', stdoutJson: { data: { ok: true } } }]);
  const dir = mkdtempSync(join(tmpdir(), 'cp-outscan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scanner = makeScanner(dir, mode);
  if (listed !== null) writeScanConfig(fake.scanHome, { [listed]: { command: scanner.command } });
  const writes = () => fake.lines().filter((l) => !l.startsWith('repo view'));
  return { fake, gh, scanner, dir, writes };
};
const caught = (fn) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
};

test('blocks a comment when the scanner exits 1', (t) => {
  const { gh, scanner, writes } = scanKit(t);
  const err = caught(() => gh.createComment(7, `hello ${PLANTED}`));
  assert.ok(err instanceof OutboundScanBlocked, String(err));
  assert.deepEqual(writes(), [], 'nothing reached GitHub');
  assert.match(err.message, /scanned: body/);
  assert.match(err.message, /exited 1/);
  // the hit: neither the scanner's stdout nor the scanned text, and the masked stderr line hides the word it found
  assert.doesNotMatch(err.message, new RegExp(PLANTED));
  assert.doesNotMatch(err.message, /HIT/);
  // text travelled on stdin, never argv
  const [run] = scanner.runs();
  assert.match(run.stdin, new RegExp(`hello ${PLANTED}`));
  assert.deepEqual(run.argv, ['--flag']);
});

test('blocks a PR title-only hit', (t) => {
  const { gh, writes } = scanKit(t);
  const err = caught(() => gh.issueCreate({ title: `Re: ${PLANTED}`, body: 'all clean here', labels: ['agent-suggestion'] }));
  assert.ok(err instanceof OutboundScanBlocked, String(err));
  assert.match(err.message, /title/);
  assert.ok(!err.message.includes(PLANTED));
  assert.deepEqual(writes(), []);
});

test('fails closed when the scanner crashes (a signal, or a spawn error)', (t) => {
  const { gh, writes } = scanKit(t, 'crash');
  assert.ok(caught(() => gh.createComment(7, 'a clean comment')) instanceof OutboundScanBlocked);
  assert.deepEqual(writes(), [], 'a crashed scanner is not a pass');
  const failing = (code) => () => runScanner({ command: ['/x'], fields: [{ kind: 'body', text: 'x' }], spawnFn: () => ({ error: Object.assign(new Error('spawn'), { code }), status: null }) });
  assert.match(caught(failing('ENOENT')).message, /could not run \(ENOENT\)/);
  assert.match(caught(failing('ETIMEDOUT')).message, /timed out/);
});

test('fails closed when the slug is listed but the scanner path is missing', (t) => {
  const { gh, fake, writes } = scanKit(t, 'scan', { listed: null });
  writeScanConfig(fake.scanHome, { 'ACME/Widgets': { command: ['/no/such/scanner'] } }); // the slug match is case-insensitive
  const err = caught(() => gh.createComment(7, 'a clean comment'));
  assert.ok(err instanceof OutboundScanBlocked, String(err));
  assert.match(err.message, /scanner is missing or not executable/);
  assert.deepEqual(writes(), []);
});

test('unlisted slug posts unchanged: no scanner is spawned, and gh gets exactly the arguments and stdin it always did', (t) => {
  const { gh, scanner, writes, fake } = scanKit(t, 'scan', { listed: 'other/repo' });
  const body = `a body with ${PLANTED} that only a listed repository would refuse`;
  gh.createComment(7, body);
  assert.deepEqual(writes(), ['api -X POST repos/acme/widgets/issues/7/comments --input -']);
  assert.deepEqual(JSON.parse(fake.calls().at(-1).stdin), { body });
  assert.deepEqual(scanner.runs(), []);
});

test('an invalid scan config blocks every write, listed or not', (t) => {
  const { gh, fake, writes } = scanKit(t, 'scan', { listed: null });
  // a key that can never match a `gh repo view` name would leave a repository looking listed while nothing is scanned
  const keyed = (key) => JSON.stringify({ [key]: { command: ['/x'] } });
  for (const bad of ['{ not json', '[]', '"x"', keyed('https://github.com/acme/widgets'), keyed('acme/widgets.git'), keyed('acme/widgets '), keyed('widgets')]) {
    writeScanConfig(fake.scanHome, bad);
    const err = caught(() => gh.createComment(7, 'a clean comment'));
    assert.ok(err instanceof OutboundScanBlocked, bad);
    assert.match(err.message, /every write is blocked/);
  }
  assert.deepEqual(writes(), [], 'nothing reached GitHub');
});

test('every free-text write of a listed repository is scanned (label create, a GraphQL mutation variable); a query and the id-only stop controls are not', (t) => {
  const { gh, scanner, writes } = scanKit(t);
  assert.match(caught(() => gh.createLabel({ name: 'ok', color: 'ffffff', description: `d ${PLANTED}` })).message, /label description/);
  assert.match(caught(() => gh.graphql('mutation M($b:String!){m(input:{b:$b}){id}}', { b: PLANTED })).message, /graphql variable b/);
  assert.deepEqual(writes(), []);
  assert.equal(scanner.runs().length, 2);
  gh.graphql('query Q($o:String!){x(o:$o){id}}', { o: PLANTED }); // a read: nothing to scan
  gh.addLabels(7, ['needs-human']); // an existing label's name: not free text
  gh.updateBranch(7, 'a'.repeat(40));
  assert.equal(scanner.runs().length, 2, 'none of those reached the scanner');
  assert.equal(writes().length, 3);
});

test('dequeue, enqueue and convert-to-draft still reach gh when the scan config is invalid (a stop control never depends on the scanner)', (t) => {
  const { fake, gh, writes } = scanKit(t, 'scan', { listed: null });
  writeScanConfig(fake.scanHome, '{ not json');
  fake.setScript([REPO, { match: '^api graphql', stdoutJson: { data: { repository: { pullRequest: { id: 'PR_x' } }, dequeuePullRequest: { mergeQueueEntry: { id: 'Q' } }, enqueuePullRequest: { mergeQueueEntry: { id: 'Q', state: 'QUEUED', position: 1 } }, convertPullRequestToDraft: { pullRequest: { isDraft: true, autoMergeRequest: null } } } } }]);
  gh.dequeue(7);
  gh.enqueue(7, 'a'.repeat(40));
  assert.equal(gh.convertToDraft(7).isDraft, true);
  assert.equal(writes().filter((l) => l.startsWith('api graphql')).length, 6, 'three node-id lookups and three mutations');
  assert.ok(caught(() => gh.createComment(7, 'text')) instanceof OutboundScanBlocked, 'free text is still blocked by the invalid config');
});

test('a blocked write never echoes the scanner output, whatever punctuation wraps the hit', () => {
  const secret = 'alice@example.test';
  for (const stderr of [`found "${secret}"`, `${secret}.`, `email=${secret}`]) {
    const err = caught(() => runScanner({ command: ['/x'], fields: [{ kind: 'body', text: `mail ${secret}` }], spawnFn: () => ({ status: 1, stdout: secret, stderr }) }));
    assert.ok(err instanceof OutboundScanBlocked);
    assert.ok(!err.message.includes('alice'), err.message);
    assert.match(err.message, /exited 1/);
  }
});

test('a scanner that ignores SIGTERM is killed at the timeout and the write is blocked', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-outscan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stubborn = join(dir, 'stubborn.mjs');
  writeFileSync(stubborn, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n");
  const err = caught(() => runScanner({ command: [process.execPath, stubborn], fields: [{ kind: 'body', text: 'x' }], timeoutMs: 1500 }));
  assert.ok(err instanceof OutboundScanBlocked, String(err));
  assert.match(err.message, /timed out/);
});

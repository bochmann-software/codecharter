'use strict';

// `diff: true` on a pull request depends on what is checked out, because the
// line numbers of the range have to be those of the files in the checkout.
// actions/checkout takes the merge commit by default, not the head. The example
// used throughout: the pull request adds five lines after line 19 of A.cs
// (lines 20 to 24 on its head), then the base branch adds five lines at the top,
// so on the merge commit the same lines are 25 to 29. git runs for real; the
// calls are only recorded. Every checkout row is run for both modes.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { core, exec, io, tc, cache, github, HttpClient } from '../src/deps.js';
import { run, resolveDiffArgs, resolveCoverageGitRef, resolveCoverageDiffArgs, runCoverage } from '../src/index.js';

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const numbered = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix} ${from + i}`);
const span = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

let root;
let originUrl;
const sha = {};

// origin:
//   start --- base                      (main: five lines added on top of A.cs, B.cs changed)
//     \         \
//      \         merge = [base, head]   (what GitHub's refs/pull/N/merge holds)
//       head --'                        (the pull request: five lines added after line 19)
// plus one commit per other shape a checkout can have.
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-checkout-range-'));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const write = (file, lines) => fs.writeFileSync(path.join(origin, file), `${lines.join('\n')}\n`);
  const commit = (name, message = name) => {
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', message);
    sha[name] = git(origin, 'rev-parse', 'HEAD');
  };
  const branch = (name, from) => git(origin, 'checkout', '-q', '-b', name, from);
  const merge = (name, ...others) => {
    git(origin, 'merge', '-q', '--no-ff', '--no-edit', ...others);
    sha[name] = git(origin, 'rev-parse', 'HEAD');
  };

  const original = numbered('line', 1, 30);
  write('A.cs', original);
  write('B.cs', ['b']);
  commit('start');

  branch('head', sha.start);
  write('A.cs', [...original.slice(0, 19), ...numbered('pr', 1, 5), ...original.slice(19)]);
  commit('head');

  git(origin, 'checkout', '-q', 'main');
  write('A.cs', [...numbered('base', 1, 5), ...original]);
  write('B.cs', ['b', 'changed by the base branch only']);
  commit('base');

  branch('merge', sha.base);
  merge('merge', sha.head);

  // A workflow step committing on top of the merge commit.
  branch('onTopOfMerge', sha.merge);
  write('generated.txt', ['generated']);
  commit('onTopOfMerge');

  // The pull request got another commit after the run started.
  branch('moved', sha.head);
  write('C.cs', ['c']);
  commit('moved');
  branch('movedMerge', sha.base);
  merge('movedMerge', sha.moved);

  // The base merged into the head: the head is the *first* parent. Also the
  // shape of a pull request whose own head is a merge commit.
  branch('headWithBase', sha.head);
  merge('headWithBase', sha.base);

  // Three parents, the second being the head.
  branch('side', sha.start);
  write('D.cs', ['d']);
  commit('side');
  branch('octopus', sha.base);
  merge('octopus', sha.head, sha.side);

  // One parent; only the message claims the head as a second one.
  branch('mention', sha.base);
  write('E.cs', ['e']);
  commit('mention', `mention\n\nparent ${sha.head}`);

  // Parent lines that git does not read: after the committer. git sees a root
  // commit in both.
  const craft = (name, ...parents) => {
    const object = [
      `tree ${git(origin, 'rev-parse', `${sha.merge}^{tree}`)}`,
      'author t <t@example.com> 0 +0000',
      'committer t <t@example.com> 0 +0000',
      ...parents.map((id) => `parent ${id}`),
      '',
      name,
      '',
    ].join('\n');
    sha[name] = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      cwd: origin,
      encoding: 'utf8',
      input: object,
    }).trim();
    git(origin, 'branch', name, sha[name]);
  };
  craft('lateParents', sha.base, sha.head);
  craft('lateOption', '--upload-pack=touch injected', sha.head);

  git(origin, 'checkout', '-q', 'main');
  originUrl = pathToFileURL(origin).href;
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

let warnings;
let failures;
let calls;
let cliCalls;
let saved;
let tmp;

beforeEach(() => {
  warnings = [];
  failures = [];
  calls = [];
  cliCalls = [];
  saved = {
    warning: core.warning,
    setFailed: core.setFailed,
    exec: exec.exec,
    payload: github.context.payload,
    eventName: github.context.eventName,
    sha: github.context.sha,
  };
  core.warning = (m) => warnings.push(m);
  core.setFailed = (m) => failures.push(m);
  const real = saved.exec;
  exec.exec = (cmd, args, opts) => {
    if (cmd !== 'git') {
      cliCalls.push([cmd, ...args]);
      return 0;
    }
    calls.push(args);
    return real(cmd, args, opts);
  };
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-checkout-range-tmp-'));
  pullRequest();
});

afterEach(() => {
  core.warning = saved.warning;
  core.setFailed = saved.setFailed;
  exec.exec = saved.exec;
  github.context.payload = saved.payload;
  github.context.eventName = saved.eventName;
  github.context.sha = saved.sha;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function pullRequest({ head = sha.head, eventName = 'pull_request' } = {}) {
  github.context.eventName = eventName;
  github.context.payload = { pull_request: { number: 1, base: { sha: sha.base }, head: { sha: head } } };
}

let checkoutCount = 0;
/**
 * A checkout as actions/checkout makes it: init, fetch the one commit at
 * `fetch-depth` (0: every branch with its history), detached checkout.
 */
function checkout(commit, depth = 0) {
  const dir = path.join(root, `checkout-${++checkoutCount}`);
  git(root, 'init', '-q', dir);
  git(dir, 'remote', 'add', 'origin', originUrl);
  if (depth === 0) git(dir, 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*');
  else git(dir, 'fetch', '-q', '--no-tags', `--depth=${depth}`, 'origin', commit);
  git(dir, 'checkout', '-q', '--force', '--detach', commit);
  return dir;
}

/** The added lines per file of a `--unified=0` diff. */
function addedLines(diff) {
  const files = {};
  let file;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.slice('+++ b/'.length);
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count) (files[file] ??= []).push(...span(start, start + count - 1));
  }
  return files;
}

/** Analyze mode: the lines in the diff file the action would hand the CLI. */
async function analyzeLines(dir) {
  const args = await resolveDiffArgs('true', dir, tmp);
  assert.deepEqual(failures, []);
  assert.deepEqual(args, ['--diff', path.join(tmp, 'codecharter.diff')]);
  return addedLines(fs.readFileSync(args[1], 'utf8'));
}

/** Coverage mode: the range, and the lines the CLI makes of it (it diffs from the merge base). */
async function coverageRange(dir) {
  const { gitRef } = await resolveCoverageGitRef('true', dir);
  assert.deepEqual(failures, []);
  const [base, head] = gitRef.split('..');
  return { gitRef, lines: addedLines(git(dir, 'diff', '--unified=0', `${base}...${head}`)) };
}

const fetches = () => calls.filter((a) => a.includes('fetch')).map((a) => a.slice(2));
const linesOnDisk = (dir, numbers) => {
  const lines = fs.readFileSync(path.join(dir, 'A.cs'), 'utf8').split(/\r?\n/);
  return numbers.map((n) => lines[n - 1]);
};

// ---------------------------------------------------------------------------
// the checkout is the pull request head
// ---------------------------------------------------------------------------

test('head checked out: merge-base..head in both modes, numbered like the head', async () => {
  const dir = checkout(sha.head);
  assert.deepEqual(await analyzeLines(dir), { 'A.cs': span(20, 24) });
  const coverage = await coverageRange(dir);
  assert.equal(coverage.gitRef, `${sha.start}..${sha.head}`);
  assert.deepEqual(coverage.lines, { 'A.cs': span(20, 24) });
  assert.deepEqual(linesOnDisk(dir, span(20, 24)), numbered('pr', 1, 5));
});

test('head checked out, the head being a merge commit itself: still merge-base..head', async () => {
  pullRequest({ head: sha.headWithBase });
  const dir = checkout(sha.headWithBase);
  assert.deepEqual(await analyzeLines(dir), { 'A.cs': span(25, 29) });
  assert.equal((await coverageRange(dir)).gitRef, `${sha.base}..${sha.headWithBase}`);
});

// ---------------------------------------------------------------------------
// the checkout is the merge commit (the default of actions/checkout)
// ---------------------------------------------------------------------------

for (const [label, depth] of [
  ['full history', 0],
  ['fetch-depth 2', 2],
]) {
  test(`merge commit checked out, ${label}: first parent..HEAD in both modes, numbered like the merge`, async () => {
    const dir = checkout(sha.merge, depth);
    assert.deepEqual(await analyzeLines(dir), { 'A.cs': span(25, 29) }, 'nothing only the base changed');
    const coverage = await coverageRange(dir);
    assert.equal(coverage.gitRef, `${sha.base}..${sha.merge}`);
    assert.deepEqual(coverage.lines, { 'A.cs': span(25, 29) });
    assert.deepEqual(linesOnDisk(dir, span(25, 29)), numbered('pr', 1, 5));
    assert.deepEqual(fetches(), [], 'both parents are in the checkout');
  });
}

test('merge commit checked out, fetch-depth 1: analyze fetches the first parent and diffs it against HEAD', async () => {
  const dir = checkout(sha.merge, 1);
  // What the depth-1 case rests on: HEAD^1 does not resolve, but the commit
  // object still lists both parents.
  assert.throws(() => git(dir, 'rev-parse', '--verify', 'HEAD^1'));
  assert.match(git(dir, 'cat-file', '-p', 'HEAD'), new RegExp(`^parent ${sha.base}\nparent ${sha.head}$`, 'm'));

  assert.deepEqual(await analyzeLines(dir), { 'A.cs': span(25, 29) });
  assert.deepEqual(fetches(), [['fetch', '--no-tags', '--depth=1', 'origin', sha.base]]);
});

const shallowMergeFailure = () =>
  `Cannot gate the pull request's changed lines: the checkout holds the merge commit ${sha.merge} without the ` +
  `history back to its first parent ${sha.base}. Coverage diff mode needs it. What to do: check out with ` +
  '`fetch-depth: 2` (or `fetch-depth: 0`) on actions/checkout.';

test('merge commit checked out, fetch-depth 1: coverage fails before any test run', async () => {
  const dir = checkout(sha.merge, 1);
  await runCoverage(coverageContext(dir));
  assert.deepEqual(failures, [shallowMergeFailure()]);
  assert.deepEqual(cliCalls, [], 'the CLI (and with it the test run) never started');
});

test('merge commit at fetch-depth 1 with the first parent already fetched: coverage still fails', async () => {
  // As after an analyze step in the same job: the parent is there, the history
  // between the two is not, so the CLI's diff could not resolve the range.
  const dir = checkout(sha.merge, 1);
  await analyzeLines(dir);
  calls = [];
  assert.equal(await resolveCoverageGitRef('true', dir), null);
  assert.deepEqual(failures, [shallowMergeFailure()]);
  assert.deepEqual(fetches(), [], 'a commit that is present is not fetched again');
});

test('merge commit: affected-by receives the same range as --git-ref', async () => {
  const dir = checkout(sha.merge, 2);
  assert.deepEqual(await resolveCoverageDiffArgs({ diff: 'true', affectedBy: 'true' }, dir), [
    '--git-ref',
    `${sha.base}..${sha.merge}`,
    '--affected-by',
    `${sha.base}..${sha.merge}`,
  ]);
});

test('pull_request_target with the merge ref checked out: the merge commit row applies', async () => {
  pullRequest({ eventName: 'pull_request_target' });
  const dir = checkout(sha.merge, 2);
  assert.deepEqual(await analyzeLines(dir), { 'A.cs': span(25, 29) });
  assert.equal((await coverageRange(dir)).gitRef, `${sha.base}..${sha.merge}`);
});

// ---------------------------------------------------------------------------
// any other checkout fails the step, naming both commits
// ---------------------------------------------------------------------------

const foreignStart = (checkedOut, head) =>
  `Cannot tell which lines this pull request changed: the checked-out commit ${checkedOut} is neither the ` +
  `pull request head ${head} nor a merge commit with that head as its second parent, so the line numbers of ` +
  'the pull request would not match the files in the checkout.';

/** How the advice on a foreign checkout continues, outside `pull_request_target`. */
const REST =
  'out the head with `ref: ${{ github.event.pull_request.head.sha }}`. On a `closed` run after a squash or ' +
  'rebase merge the checkout does not hold the pull request: run on `push` instead of `closed`. If an earlier ' +
  'step committed on top of the checkout, run this action before that step, or set `diff: <base>...HEAD`, ' +
  'where `<base>` is the base branch in the checkout (such as `origin/main` with `fetch-depth: 0`). If the ' +
  'pull request got new commits after this run started, the run for those commits gates them.';

/** Runs both modes on `dir` and asserts both fail with the one message, without diffing or fetching anything. */
async function assertBothModesFail(dir, expected) {
  calls = [];
  assert.equal(await resolveDiffArgs('true', dir, tmp), null);
  assert.equal(await resolveCoverageGitRef('true', dir), null);
  await runCoverage(coverageContext(dir));
  assert.deepEqual(failures, [expected, expected, expected]);
  assert.deepEqual(cliCalls, [], 'the CLI never started');
  assert.deepEqual(
    calls.filter((a) => a.includes('diff') || a.includes('fetch')),
    []
  );
}

for (const [label, commit] of [
  ['the base branch', 'base'],
  ['a newer head (the pull request moved on)', 'moved'],
  ['the merge commit of a newer head', 'movedMerge'],
  ['a merge of the base into the head', 'headWithBase'],
  ['a commit on top of the merge commit', 'onTopOfMerge'],
  ['a merge with three parents', 'octopus'],
  ['a commit whose message only mentions the head as a parent', 'mention'],
  ['a commit with parent lines after its committer', 'lateParents'],
  ['a commit with a git option as a late parent line', 'lateOption'],
]) {
  test(`foreign checkout, ${label}: both modes fail`, async () => {
    const dir = checkout(sha[commit]);
    await assertBothModesFail(
      dir,
      `${foreignStart(sha[commit], sha.head)} What to do: keep the default checkout of actions/checkout, or check ${REST}`
    );
  });
}

test('pull_request_target with its default checkout (the default branch): both modes fail and say why', async () => {
  pullRequest({ eventName: 'pull_request_target' });
  const dir = checkout(sha.base, 1);
  await assertBothModesFail(
    dir,
    `${foreignStart(sha.base, sha.head)} A \`pull_request_target\` workflow checks out the default branch by ` +
      'default. ' +
      'What to do: run this action on the `pull_request` event. Checking out the pull request head here instead ' +
      "runs its code with this workflow's secrets."
  );
});

// git itself refuses such an object, so it is answered in place of cat-file's.
for (const [label, parent] of [
  ['a git option', '--upload-pack=touch injected'],
  ['an abbreviated id', 'abc1234'],
]) {
  test(`${label} as a parent line directly after the tree is not taken for a parent`, async () => {
    const dir = checkout(sha.merge);
    const recording = exec.exec;
    exec.exec = (cmd, args, opts) => {
      if (!args.includes('-p')) return recording(cmd, args, opts);
      const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
      opts.listeners.stdout(Buffer.from(`tree ${tree}\nparent ${parent}\nparent ${sha.head}\nauthor t\n`));
      return 0;
    };
    await assertBothModesFail(
      dir,
      `${foreignStart(sha.merge, sha.head)} What to do: keep the default checkout of actions/checkout, or check ${REST}`
    );
  });
}

test('a payload without a head sha never matches a checkout', async () => {
  github.context.payload = { pull_request: { number: 1, base: { sha: sha.base } } };
  for (const commit of [sha.merge, sha.base]) {
    failures = [];
    assert.equal(await resolveCoverageGitRef('true', checkout(commit)), null);
    assert.equal(failures.length, 1);
    assert.match(failures[0], new RegExp(`checked-out commit ${commit} is neither`));
  }
});

// ---------------------------------------------------------------------------
// the checked-out commit cannot be read
// ---------------------------------------------------------------------------

const unreadable = (dir) =>
  `Cannot tell which lines this pull request changed: the checked-out commit (HEAD) in ${dir} cannot be read, ` +
  `so it cannot be compared with the pull request head ${sha.head}. What to do: run actions/checkout into the ` +
  'workspace before this action.';

test('no repository in the workspace: both modes fail', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'empty-'));
  await assertBothModesFail(dir, unreadable(dir));
});

test('a repository without any commit: both modes fail', async () => {
  const dir = path.join(root, 'unborn');
  git(root, 'init', '-q', dir);
  await assertBothModesFail(dir, unreadable(dir));
});

test('a commit object that cannot be read: both modes fail', async () => {
  const dir = checkout(sha.merge);
  const recording = exec.exec;
  exec.exec = (cmd, args, opts) => (args.includes('cat-file') ? 128 : recording(cmd, args, opts));
  await assertBothModesFail(dir, unreadable(dir));
});

// ---------------------------------------------------------------------------
// everything else keeps its range, whatever is checked out
// ---------------------------------------------------------------------------

test('push with a merge commit checked out: before..sha as for any push', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: sha.base };
  github.context.sha = sha.merge;
  const dir = checkout(sha.merge);
  assert.deepEqual(await analyzeLines(dir), { 'A.cs': span(25, 29) });
  assert.equal((await coverageRange(dir)).gitRef, `${sha.base}..${sha.merge}`);
  assert.ok(!calls.some((a) => a.includes('HEAD^{commit}')), 'the checkout is not consulted');
});

test('merge_group: no pull request in the payload, so no range and the whole solution', async () => {
  github.context.eventName = 'merge_group';
  github.context.payload = { merge_group: { base_sha: sha.base, head_sha: sha.merge } };
  const dir = checkout(sha.merge);
  assert.deepEqual(await resolveDiffArgs('true', dir, tmp), []);
  assert.deepEqual(await resolveCoverageGitRef('true', dir), { gitRef: null, skipped: true });
  assert.equal(warnings.length, 2);
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, []);
});

test('an explicit range or a diff file is taken as given, on any checkout', async () => {
  const dir = checkout(sha.base);
  const range = `${sha.start}..${sha.head}`;
  assert.deepEqual(await resolveCoverageGitRef(range, dir), { gitRef: range, skipped: false });
  assert.deepEqual(calls, []);
  await resolveDiffArgs(range, dir, tmp);
  assert.deepEqual(calls, [['-C', dir, 'diff', '--unified=0', range]]);
  fs.writeFileSync(path.join(dir, 'given.diff'), 'patch\n');
  assert.deepEqual(await resolveDiffArgs('given.diff', dir, tmp), ['--diff', path.join(dir, 'given.diff')]);
  assert.deepEqual(failures, []);
});

// ---------------------------------------------------------------------------
// the report's file links name the commit its line numbers belong to
// ---------------------------------------------------------------------------

/** Runs `action` with the job summary and the portal captured, and returns both. */
async function published(action) {
  const before = {
    post: HttpClient.prototype.post,
    summary: core.summary,
    info: core.info,
    setOutput: core.setOutput,
    repository: process.env.GITHUB_REPOSITORY,
  };
  let summary = '';
  let payload;
  core.info = () => {};
  core.setOutput = () => {};
  Object.defineProperty(core, 'summary', {
    configurable: true,
    writable: true,
    value: {
      addRaw(text) {
        summary += text;
        return this;
      },
      async write() {},
    },
  });
  HttpClient.prototype.post = async (_url, body) => {
    payload = JSON.parse(body);
    return { message: { statusCode: 200 }, readBody: async () => '' };
  };
  process.env.GITHUB_REPOSITORY = 'acme/app';
  try {
    await action();
  } finally {
    HttpClient.prototype.post = before.post;
    Object.defineProperty(core, 'summary', { value: before.summary, configurable: true, writable: true });
    core.info = before.info;
    core.setOutput = before.setOutput;
    if (before.repository === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = before.repository;
  }
  return { summary, payload };
}

/** Analyze mode through `run()`, the CLI reporting one finding on `line` of A.cs. */
async function analyzeReport(dir, line) {
  const before = {
    env: { ...process.env },
    which: io.which,
    extractTar: tc.extractTar,
    extractZip: tc.extractZip,
    isFeatureAvailable: cache.isFeatureAvailable,
    get: HttpClient.prototype.get,
    setSecret: core.setSecret,
    exec: exec.exec,
  };
  Object.assign(process.env, {
    GITHUB_WORKSPACE: dir,
    RUNNER_TOOL_CACHE: path.join(tmp, 'tools'),
    'INPUT_API-KEY': 'KEY',
    INPUT_CACHE: 'false',
    INPUT_SOLUTION: 'App.sln',
    INPUT_DIFF: 'true',
  });
  core.setSecret = () => {};
  io.which = async () => 'dotnet';
  cache.isFeatureAvailable = () => false;
  HttpClient.prototype.get = async () => {
    const stream = Readable.from(['archive']);
    stream.statusCode = 200;
    stream.headers = {};
    return { message: stream, readBody: async () => '' };
  };
  tc.extractTar = tc.extractZip = async (_archive, into) => {
    fs.writeFileSync(path.join(into, process.platform === 'win32' ? 'codecharter.exe' : 'codecharter'), '');
    return into;
  };
  exec.exec = (cmd, args, opts) => {
    if (cmd === 'git') return before.exec(cmd, args, opts);
    const json = args.find((a) => a.startsWith('json:')).slice('json:'.length);
    const finding = { severity: 'error', ruleId: 'R1', filePath: path.join(dir, 'A.cs'), lineNumber: line };
    fs.writeFileSync(json, JSON.stringify({ violations: [finding] }));
    return 0;
  };
  try {
    return await published(run);
  } finally {
    exec.exec = before.exec;
    io.which = before.which;
    tc.extractTar = before.extractTar;
    tc.extractZip = before.extractZip;
    cache.isFeatureAvailable = before.isFeatureAvailable;
    HttpClient.prototype.get = before.get;
    core.setSecret = before.setSecret;
    for (const key of Object.keys(process.env)) if (!(key in before.env)) delete process.env[key];
    Object.assign(process.env, before.env);
  }
}

/** Coverage mode, the CLI reporting `line` of A.cs as uncovered. */
async function coverageReportOf(dir, line, diff = 'true') {
  const recording = exec.exec;
  exec.exec = (cmd, args, opts) => {
    if (cmd === 'git') return recording(cmd, args, opts);
    const report = {
      summary: { percent: 50, hasMetThreshold: false },
      uncoveredRegions: [{ relativeFile: 'A.cs', method: 'M', lines: [line] }],
    };
    fs.writeFileSync(args[args.indexOf('--output-file') + 1], JSON.stringify(report));
    return 0;
  };
  const context = coverageContext(dir);
  context.options.diff = diff;
  context.options.minDiffCoverage = '';
  try {
    return await published(() => runCoverage(context));
  } finally {
    exec.exec = recording;
  }
}

/** The commit a report's link names, and the text of the line it points to in that commit. */
function linked(dir, summary) {
  const [, commit, file, line] = /\/blob\/(\w+)\/([^#]+)#L(\d+)\)/.exec(summary);
  return { commit, text: git(dir, 'show', `${commit}:${file}`).split(/\r?\n/)[line - 1] };
}

for (const [mode, report] of [
  ['analyze', analyzeReport],
  ['coverage', coverageReportOf],
]) {
  test(`${mode}: on a merge checkout the link points to the line that holds the code`, async () => {
    const dir = checkout(sha.merge, 2);
    const { summary, payload } = await report(dir, 25);
    assert.deepEqual(failures, []);
    assert.deepEqual(linked(dir, summary), { commit: sha.merge, text: 'pr 1' });
    assert.equal(payload.headSha, sha.head, 'the check run stays on the pull request');
    assert.equal(payload.summary, summary);
  });
}

test('a workspace without a readable commit: the link falls back to the pull request head', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'no-repository-'));
  const { summary, payload } = await coverageReportOf(dir, 25, 'false');
  assert.ok(summary.includes(`/blob/${sha.head}/A.cs#L25)`), summary);
  assert.equal(payload.headSha, sha.head);
});

test('no git on the runner: the report is still published, linking the pull request head', async () => {
  const recording = exec.exec;
  exec.exec = (cmd, args, opts) => {
    if (cmd === 'git') throw new Error('Unable to locate executable file: git');
    return recording(cmd, args, opts);
  };
  const { summary } = await coverageReportOf(tmp, 25, 'false');
  assert.ok(summary.includes(`/blob/${sha.head}/A.cs#L25)`), summary);
  assert.deepEqual(failures, []);
});

/** Enough of a coverage run to reach the CLI, should the range wrongly resolve. */
function coverageContext(workspace) {
  return {
    exe: 'codecharter',
    env: {},
    workspace,
    tmp,
    portal: 'https://portal.invalid',
    apiKey: 'KEY',
    options: { root: '', diff: 'true', minDiffCoverage: '100', failOnThreshold: true, wantComment: false },
  };
}

'use strict';

// End-to-end wiring of the two publish paths, with the toolkit (download,
// extract, exec, portal, comment) stubbed and a real temp workspace: which
// payload reaches the portal, whether the opt-in badge rides along, and how the
// CLI's exit code becomes the step verdict. The pure helpers behind these paths
// are unit-tested in badge.test.js and coverage.test.js.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { core, exec, github, io, tc, cache, HttpClient } from '../src/deps.js';
import { run, runCoverage } from '../src/index.js';

function coverageReport(overrides = {}) {
  return {
    summary: {
      totalLines: 200,
      coveredLines: 199,
      percent: 99.5,
      minimumRequiredPercent: 100,
      hasMetThreshold: false,
      minimumRequiredPercentSource: 'config',
      ...(overrides.summary || {}),
    },
    testResults: overrides.testResults || [
      { project: 'A.Tests', exitCode: 0, succeeded: true, total: 10, passed: 9, failed: 0, skipped: 1 },
    ],
    uncoveredRegions: overrides.uncoveredRegions || [],
  };
}

let saved;
let posts;
let failures;
let warnings;
let outputs;
let postStatus;
let cliArgs;
let gitCalls;
let infos;
let beforeReachable;
let summaries;
let sarifLeft;
let sarifAtExec;

// Answers git like a checkout with history: every merge-base is MERGEBASE and
// every parent lookup PARENTSHA. Records the calls.
function fakeGit(args, opts) {
  gitCalls.push(args);
  if (args.includes('cat-file')) return beforeReachable ? 0 : 128;
  // The checkout stands on the pull request head.
  if (args.includes('HEAD^{commit}')) {
    opts.listeners?.stdout(Buffer.from('HEADSHA\n'));
    return 0;
  }
  const answer = args.includes('--is-shallow-repository')
    ? 'true'
    : args.includes('merge-base')
      ? 'MERGEBASE'
      : args.includes('rev-parse')
        ? 'PARENTSHA'
        : '';
  if (answer || args.includes('diff')) opts.listeners?.stdout(Buffer.from(answer ? `${answer}\n` : 'patch\n'));
  return 0;
}

beforeEach(() => {
  saved = {
    info: core.info,
    warning: core.warning,
    debug: core.debug,
    setOutput: core.setOutput,
    setFailed: core.setFailed,
    setSecret: core.setSecret,
    summary: core.summary,
    exec: exec.exec,
    which: io.which,
    extractTar: tc.extractTar,
    extractZip: tc.extractZip,
    isFeatureAvailable: cache.isFeatureAvailable,
    post: HttpClient.prototype.post,
    get: HttpClient.prototype.get,
    payload: github.context.payload,
    eventName: github.context.eventName,
    sha: github.context.sha,
    env: { ...process.env },
  };

  failures = [];
  warnings = [];
  outputs = {};
  posts = [];
  postStatus = 200;

  core.info = (m) => infos.push(m);
  core.debug = () => {};
  core.setSecret = () => {};
  core.warning = (m) => warnings.push(m);
  core.setFailed = (m) => failures.push(m);
  core.setOutput = (name, value) => {
    outputs[name] = value;
  };
  Object.defineProperty(core, 'summary', {
    configurable: true,
    writable: true,
    value: {
      addRaw(text) {
        summaries?.push(text);
        return this;
      },
      async write() {
        return this;
      },
    },
  });

  io.which = async () => '';
  HttpClient.prototype.post = async (url, body) => {
    posts.push({ url, body: JSON.parse(body) });
    return { message: { statusCode: postStatus }, readBody: async () => '' };
  };

  for (const key of Object.keys(process.env)) {
    if (key.startsWith('INPUT_')) delete process.env[key];
  }
  process.env.GITHUB_REPOSITORY = 'acme/app';
  process.env.GITHUB_REF_NAME = 'main';
  github.context.payload = { repository: { default_branch: 'main' } };
  // Pinned so the host's own event (CI runs on push and pull_request) never
  // decides which branch `diff: true` takes.
  github.context.eventName = 'workflow_dispatch';
  github.context.sha = 'PUSHSHA';
  cliArgs = null;
  gitCalls = [];
  infos = [];
  beforeReachable = true;
});

afterEach(() => {
  core.info = saved.info;
  core.warning = saved.warning;
  core.debug = saved.debug;
  core.setOutput = saved.setOutput;
  core.setFailed = saved.setFailed;
  core.setSecret = saved.setSecret;
  Object.defineProperty(core, 'summary', { value: saved.summary, configurable: true, writable: true });
  exec.exec = saved.exec;
  io.which = saved.which;
  tc.extractTar = saved.extractTar;
  tc.extractZip = saved.extractZip;
  cache.isFeatureAvailable = saved.isFeatureAvailable;
  HttpClient.prototype.post = saved.post;
  HttpClient.prototype.get = saved.get;
  github.context.payload = saved.payload;
  github.context.eventName = saved.eventName;
  github.context.sha = saved.sha;
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('INPUT_') || key.startsWith('GITHUB_')) delete process.env[key];
  }
  Object.assign(process.env, saved.env);
});

// ---------------------------------------------------------------------------
// coverage mode
// ---------------------------------------------------------------------------

// Runs coverage mode against a stubbed CLI that writes the given report and
// exits with the given code. Returns the payload posted to the portal.
async function coverageRun(report, options = {}, exitCode = 1) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wiring-'));
  exec.exec = async (cmd, args, opts) => {
    if (cmd === 'git') return fakeGit(args, opts);
    cliArgs = args;
    if (report) fs.writeFileSync(args[args.indexOf('--output-file') + 1], JSON.stringify(report));
    return exitCode;
  };
  try {
    await runCoverage({
      exe: 'codecharter',
      env: {},
      workspace: tmp,
      tmp,
      portal: 'https://portal',
      apiKey: 'KEY',
      options: { root: '', failOnThreshold: false, wantComment: false, githubToken: '', ...options },
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return posts[0]?.body;
}

test('coverage mode: posts the check payload without a badge by default', async () => {
  const payload = await coverageRun(coverageReport(), { badge: false });
  assert.equal(posts[0].url, 'https://portal/api/v1/ci/checks');
  assert.equal(payload.checkName, 'CodeCharter Coverage');
  assert.equal('badge' in payload, false, 'the property must be absent, not null');
  assert.equal(outputs['coverage-percent'], 99.5);
  assert.equal(outputs['coverage-met'], 'false');
});

test('coverage mode: badge: true attaches the coverage numbers and test counts', async () => {
  const payload = await coverageRun(coverageReport(), { badge: true });
  assert.deepEqual(payload.badge, {
    branch: 'main',
    isDefaultBranch: true,
    coverage: { percent: 99.5, requiredPercent: 100, met: false, coveredLines: 199, measurableLines: 200 },
    findings: null,
    testCounts: { total: 10, passed: 9, failed: 0, skipped: 1 },
  });
});

test('coverage mode: the badge follows the requested report path and CLI arguments', async () => {
  const payload = await coverageRun(coverageReport(), {
    badge: true,
    root: 'src',
    minCoverage: '95',
    skipTests: true,
    resultsRoot: 'artifacts',
    reportOutput: 'coverage.json',
    commentKey: 'gate',
  });
  assert.equal(payload.checkName, 'CodeCharter Coverage / gate');
  assert.ok(outputs['coverage-report-path'].endsWith('coverage.json'));
  assert.equal(payload.badge.coverage.percent, 99.5);
});

test('coverage mode: a met gate succeeds and fails nothing', async () => {
  const payload = await coverageRun(
    coverageReport({ summary: { percent: 100, coveredLines: 200, hasMetThreshold: true } }),
    { badge: true },
    0
  );
  assert.equal(payload.conclusion, 'success');
  assert.equal(payload.badge.coverage.met, true);
  assert.deepEqual(failures, []);
});

test('coverage mode: a blocking gate fails the step with an actionable message', async () => {
  await coverageRun(coverageReport(), { failOnThreshold: true }, 1);
  assert.match(failures[0], /Coverage is 99\.50%, below the required 100%/);
  assert.match(failures[0], /cover the regions listed above/);
});

test('coverage mode: failing tests, missing data and startup errors always fail', async () => {
  await coverageRun(coverageReport(), {}, 2);
  assert.match(failures[0], /tests failed or the coverage data was incomplete/);

  failures.length = 0;
  posts.length = 0;
  await coverageRun(null, {}, 3);
  assert.match(failures[0], /produced no coverage data/);

  failures.length = 0;
  posts.length = 0;
  await coverageRun(null, {}, 64);
  assert.match(failures[0], /could not start \(exit code 64\)/);
});

test('coverage mode: a terminated process is reported as such', async () => {
  await coverageRun(null, {}, null);
  assert.match(failures[0], /exit code null \(process terminated\)/);
});

test('coverage mode: warns when no .NET SDK is on the runner', async () => {
  const savedRoot = process.env.DOTNET_ROOT;
  delete process.env.DOTNET_ROOT;
  try {
    await coverageRun(coverageReport(), {}, 0);
    assert.ok(warnings.some((m) => /No \.NET SDK detected/.test(m)));
  } finally {
    if (savedRoot !== undefined) process.env.DOTNET_ROOT = savedRoot;
  }
});

test('coverage mode: falls back to the workflow-token comment when the portal declines', async () => {
  postStatus = 404;
  await coverageRun(coverageReport(), { wantComment: true, githubToken: '' }, 0);
  assert.ok(warnings.some((m) => /No github-token available/.test(m)));
});

// ---------------------------------------------------------------------------
// analyze mode
// ---------------------------------------------------------------------------

// Drives run() in analyze mode against a stubbed download/extract/CLI, and
// returns the payload posted to the portal. `report` replaces the whole JSON
// report (`null` writes none, like a CLI that stops before rendering), and
// `stderr` is what the CLI prints to its error stream.
async function analyzeRun(
  inputs = {},
  {
    violations = [{ severity: 'error' }],
    exitCode = 0,
    reportExtra = {},
    staleSarif = false,
    report = undefined,
    stderr = '',
  } = {}
) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wiring-ws-'));
  fs.writeFileSync(path.join(workspace, 'App.sln'), '');
  fs.mkdirSync(path.join(workspace, 'rules'));
  process.env.GITHUB_WORKSPACE = workspace;
  process.env['INPUT_API-KEY'] = 'KEY';
  process.env.INPUT_CACHE = 'false';
  for (const [key, value] of Object.entries(inputs)) process.env[key] = value;
  if (staleSarif) fs.writeFileSync(path.join(workspace, process.env['INPUT_SARIF-OUTPUT']), 'stale');

  cache.isFeatureAvailable = () => false;
  // The download writes the response stream to disk, so it must be a real
  // readable carrying the status code and headers the download path reads.
  HttpClient.prototype.get = async () => {
    const stream = Readable.from(['archive']);
    stream.statusCode = 200;
    stream.headers = {};
    return { message: stream, readBody: async () => '' };
  };
  const extract = async (_archive, dir) => {
    fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'codecharter.exe' : 'codecharter'), '');
    return dir;
  };
  tc.extractTar = extract;
  tc.extractZip = extract;
  exec.exec = async (cmd, args, opts) => {
    if (cmd === 'git') return fakeGit(args, opts);
    cliArgs = args;
    const jsonArg = args.find((a) => typeof a === 'string' && a.startsWith('json:'));
    if (report !== null) {
      fs.writeFileSync(jsonArg.slice('json:'.length), JSON.stringify(report ?? { violations, ...reportExtra }));
    }
    if (stderr) opts.listeners?.stderr(Buffer.from(stderr));
    const sarifArg = args.find((a) => typeof a === 'string' && a.startsWith('sarif:'));
    sarifAtExec = sarifArg ? fs.existsSync(sarifArg.slice('sarif:'.length)) : null;
    if (sarifArg) fs.writeFileSync(sarifArg.slice('sarif:'.length), '{}');
    return exitCode;
  };

  summaries = [];
  sarifLeft = null;
  sarifAtExec = null;
  try {
    await run();
    const sarifInput = process.env['INPUT_SARIF-OUTPUT'];
    if (sarifInput) sarifLeft = fs.existsSync(path.join(workspace, sarifInput));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  return posts[0]?.body;
}

test('analyze mode: posts the check payload without a badge by default', async () => {
  const payload = await analyzeRun();
  assert.equal('badge' in payload, false);
  assert.equal(outputs['findings-total'], 1);
  assert.equal(outputs['findings-error'], 1);
});

test('analyze mode: badge: true attaches the finding counts', async () => {
  const payload = await analyzeRun({ INPUT_BADGE: 'true' });
  assert.deepEqual(payload.badge, {
    branch: 'main',
    isDefaultBranch: true,
    coverage: null,
    findings: { errors: 1, warnings: 0, infos: 0 },
    testCounts: null,
  });
});

test('analyze mode: the badge counts every severity, on a feature branch', async () => {
  process.env.GITHUB_REF_NAME = 'feat/x';
  const payload = await analyzeRun(
    { INPUT_BADGE: 'true', 'INPUT_SARIF-OUTPUT': 'results.sarif', 'INPUT_COMMENT-KEY': 'main-sln' },
    { violations: [{ severity: 'error' }, { severity: 'warning' }, { severity: 'info' }, { severity: 'hint' }] }
  );
  assert.deepEqual(payload.badge.findings, { errors: 1, warnings: 1, infos: 2 });
  assert.equal(payload.badge.isDefaultBranch, false);
  assert.equal(payload.checkName, 'CodeCharter / main-sln');
  assert.ok(outputs['sarif-path'].endsWith('results.sarif'));
});

test('analyze mode: the badge is still attached when the fail-on gate trips', async () => {
  const payload = await analyzeRun({ INPUT_BADGE: 'true' }, { exitCode: 1 });
  assert.equal(payload.conclusion, 'failure');
  assert.deepEqual(payload.badge.findings, { errors: 1, warnings: 0, infos: 0 });
  assert.match(failures[0], /`fail-on: error` gate failed the build/);
});

test('analyze mode: fail-on never reports the findings without failing', async () => {
  const payload = await analyzeRun({ INPUT_BADGE: 'true', 'INPUT_FAIL-ON': 'never' }, { exitCode: 1 });
  assert.equal(payload.conclusion, 'neutral');
  assert.deepEqual(failures, []);
});

// ---------------------------------------------------------------------------
// additive `rules` / `rules-only` (CLI >= 1.6.4)
// ---------------------------------------------------------------------------

test('analyze mode: rules is passed through as --rules, additive by default (no --rules-only)', async () => {
  await analyzeRun({ INPUT_RULES: 'my-rules' });
  assert.ok(cliArgs.includes('--rules'));
  assert.ok(cliArgs.some((a) => typeof a === 'string' && a.endsWith(path.join('my-rules'))));
  assert.ok(!cliArgs.includes('--rules-only'));
});

test('analyze mode: rules-only: true adds --rules-only alongside --rules', async () => {
  await analyzeRun({ INPUT_RULES: 'my-rules', 'INPUT_RULES-ONLY': 'true' });
  assert.ok(cliArgs.includes('--rules'));
  assert.ok(cliArgs.includes('--rules-only'));
});

test('analyze mode: rules-only: true without rules fails before the CLI runs', async () => {
  await analyzeRun({ 'INPUT_RULES-ONLY': 'true' });
  assert.match(failures[0], /`rules-only: true` requires `rules` to be set/);
  assert.equal(cliArgs, null, 'the CLI must never be invoked');
  assert.deepEqual(posts, []);
});

// ---------------------------------------------------------------------------
// inconclusive runs (CLI >= 1.6.4's run.reach.isInconclusive)
// ---------------------------------------------------------------------------

test('analyze mode: an inconclusive run fails distinctly from the fail-on gate, even with real findings', async () => {
  const payload = await analyzeRun(
    {},
    {
      violations: [{ severity: 'info' }, { severity: 'info' }],
      exitCode: 2,
      reportExtra: {
        run: {
          ruleSources: [
            {
              kind: 'profile',
              identity: 'codeguard/csharp-all@1.2.0',
              declaredIdentity: 'codeguard/csharp-all@9.9.9',
              resolvedCount: 247,
              isResolved: true,
            },
          ],
          reach: {
            configured: 247,
            resolved: 247,
            evaluated: 247,
            unresolvedSources: [],
            drift: [
              {
                kind: 'version-not-satisfied',
                profile: 'codeguard/csharp-all',
                requestedSpec: '9.9.9',
                lockedVersion: '1.2.0',
              },
            ],
            coreLibraryUnresolvedProjects: [],
            isInconclusive: true,
            inconclusiveReasons: ['config-lock-drift'],
          },
        },
      },
    }
  );
  assert.match(failures[0], /inconclusive \(exit code 2\): config-lock-drift/);
  assert.match(failures[0], /codeguard\/csharp-all: config\.yml requests 9\.9\.9, the lock has 1\.2\.0/);
  assert.doesNotMatch(failures[0], /gate failed the build/);
  // The comment still renders (the report exists), calling the run out rather
  // than reading as a quiet "just some info findings, gate satisfied".
  assert.match(payload.summary, /\*\*Inconclusive run\*\* — config-lock-drift\./);
  assert.match(payload.summary, /- codeguard\/csharp-all: config\.yml requests 9\.9\.9, the lock has 1\.2\.0/);
});

const inconclusiveReport = (reasons = ['config-lock-drift']) => ({
  run: { reach: { isInconclusive: true, inconclusiveReasons: reasons } },
});

test('analyze mode: an inconclusive run with 0 findings posts a failing check, under every fail-on', async () => {
  for (const failOn of ['error', 'warn', 'info', 'never']) {
    posts = [];
    const payload = await analyzeRun(
      { 'INPUT_FAIL-ON': failOn },
      { violations: [], exitCode: 2, reportExtra: inconclusiveReport() }
    );
    assert.equal(payload.conclusion, 'failure', failOn);
    assert.equal(payload.title, 'Inconclusive: config-lock-drift', failOn);
  }
});

test('analyze mode: an inconclusive report fails the step even when the CLI exited 0', async () => {
  const payload = await analyzeRun({}, { violations: [], exitCode: 0, reportExtra: inconclusiveReport() });
  assert.equal(payload.conclusion, 'failure');
  assert.match(failures[0], /inconclusive \(exit code 0\)/);
});

test('analyze mode: an inconclusive run sends no badge even when badge: true', async () => {
  const payload = await analyzeRun(
    { INPUT_BADGE: 'true' },
    { violations: [], exitCode: 2, reportExtra: inconclusiveReport() }
  );
  assert.equal('badge' in payload, false);
});

test('analyze mode: an inconclusive run drops the SARIF file, leaves sarif-path unset and says so', async () => {
  await analyzeRun(
    { 'INPUT_SARIF-OUTPUT': 'results.sarif' },
    { violations: [], exitCode: 2, reportExtra: inconclusiveReport() }
  );
  assert.equal(sarifLeft, false);
  assert.equal('sarif-path' in outputs, false);
  assert.match(summaries.join('\n'), /SARIF file was not produced: this run was inconclusive/);
});

test('analyze mode: a conclusive run keeps the SARIF file, sarif-path and the badge', async () => {
  const payload = await analyzeRun(
    { 'INPUT_SARIF-OUTPUT': 'results.sarif', INPUT_BADGE: 'true' },
    { violations: [], exitCode: 0, reportExtra: { run: { reach: { isInconclusive: false } } } }
  );
  assert.equal(sarifLeft, true);
  assert.ok(outputs['sarif-path'].endsWith('results.sarif'));
  assert.doesNotMatch(summaries.join('\n'), /SARIF file was not produced/);
  assert.equal(payload.conclusion, 'success');
  assert.equal(payload.title, 'No findings');
  assert.ok(payload.badge);
});

test('analyze mode: the check, comment and summary of an inconclusive run say it fails regardless of fail-on', async () => {
  const payload = await analyzeRun(
    { 'INPUT_FAIL-ON': 'never' },
    { violations: [], exitCode: 0, reportExtra: inconclusiveReport() }
  );
  assert.equal(payload.conclusion, 'failure');
  assert.equal(failures.length, 1);
  assert.match(payload.summary, /Inconclusive run.* the check fails regardless of `fail-on`/);
  assert.doesNotMatch(payload.summary, /brightgreen/);
  assert.doesNotMatch(payload.summary, /does not fail the check/);
  assert.equal(outputs.inconclusive, 'true');
});

test('analyze mode: reasons without the isInconclusive flag still make the run inconclusive', async () => {
  const payload = await analyzeRun(
    {},
    { violations: [], exitCode: 2, reportExtra: { run: { reach: { inconclusiveReasons: ['no-rule-source'] } } } }
  );
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Inconclusive: no-rule-source');
});

test('analyze mode: an inconclusive run falls back to the workflow-token comment when the portal declines', async () => {
  postStatus = 404;
  await analyzeRun({ 'INPUT_GITHUB-TOKEN': '' }, { violations: [], exitCode: 2, reportExtra: inconclusiveReport() });
  assert.ok(warnings.some((m) => /No github-token available/.test(m)));
  assert.match(failures[0], /inconclusive \(exit code 2\)/);
  assert.match(summaries.join('\n'), /the check fails regardless of `fail-on`/);
});

test('analyze mode: a report without a violations array is treated as no report', async () => {
  const payload = await analyzeRun({}, { violations: null, exitCode: 0 });
  assert.equal(payload, undefined, 'no check is posted');
  assert.equal(failures.length, 1);
  assert.match(failures[0], /without producing results|failed \(exit code 0\)/);
  assert.equal('findings-total' in outputs, false);
});

test('analyze mode: a stale SARIF file is removed before the CLI runs', async () => {
  await analyzeRun({ 'INPUT_SARIF-OUTPUT': 'results.sarif' }, { violations: [], exitCode: 0, staleSarif: true });
  assert.equal(sarifAtExec, false);
  assert.equal(sarifLeft, true, 'the fresh run still writes its own file');
});

test('analyze mode: a conclusive run reports inconclusive false', async () => {
  await analyzeRun({}, { violations: [], exitCode: 0 });
  assert.equal(outputs.inconclusive, 'false');
});

test('analyze mode: a conclusive run surfaces rule-source reach in the comment', async () => {
  const payload = await analyzeRun(
    { INPUT_BADGE: 'true' },
    {
      reportExtra: {
        run: {
          ruleSources: [
            { kind: 'profile', identity: 'codeguard/csharp-all@1.2.0', resolvedCount: 247, isResolved: true },
            { kind: 'rules-directory', identity: '.codecharter/rules', resolvedCount: 7, isResolved: true },
          ],
          reach: {
            configured: 247,
            resolved: 254,
            evaluated: 254,
            unresolvedSources: [],
            drift: [],
            coreLibraryUnresolvedProjects: [],
            isInconclusive: false,
            inconclusiveReasons: [],
          },
        },
      },
    }
  );
  assert.match(
    payload.summary,
    /_Reach: 254 rule\(s\) evaluated, 247 configured — 247 from codeguard\/csharp-all@1\.2\.0, 7 from \.codecharter\/rules\._/
  );
});

test('coverage mode: a CLI 1.7.0 run with an uninstrumented module fails closed and names it', async () => {
  const payload = await coverageRun(realReport('coverage-1.7.0-uninstrumented.json'), { failOnThreshold: false }, 2);
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Coverage incomplete: 1 module(s) not instrumented');
  assert.equal(failures.length, 1);
  assert.match(failures[0], /failed closed: coverlet did not instrument 1 module\(s\)/);
  assert.match(failures[0], /never reached the gate: Lib\. What to do/);
  assert.doesNotMatch(failures[0], /fix the failing tests/);
});

test('coverage mode: an uninstrumented module with a coverlet reason quotes it', async () => {
  const report = realReport('coverage-1.7.0-uninstrumented.json');
  report.uninstrumentedModules[0].reason = 'PDB not found';
  await coverageRun(report, {}, 2);
  assert.match(failures[0], /never reached the gate: Lib \(PDB not found\)\./);
});

test('analyze mode: a real CLI 1.7.0 report passes as a conclusive run with its findings', async () => {
  const payload = await analyzeRun({}, { report: realReport('analyze-1.7.0-rules-dir.json'), exitCode: 0 });
  assert.deepEqual(failures, []);
  assert.equal(outputs['findings-total'], 4);
  assert.equal(outputs['findings-info'], 4);
  assert.equal(outputs.inconclusive, 'false');
  assert.equal(payload.conclusion, 'success');
  assert.match(payload.summary, /_Reach: 126 rule\(s\) evaluated — 126 from rules\._/);
});

test('analyze mode: a real CLI 1.7.0 run with an unresolved source fails naming why it did not resolve', async () => {
  const payload = await analyzeRun({}, { report: realReport('analyze-1.7.0-source-unresolved.json'), exitCode: 2 });
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Inconclusive: source-unresolved');
  assert.equal(outputs.inconclusive, 'true');
  assert.ok(
    failures[0].includes(
      "inconclusive (exit code 2): source-unresolved — unresolved: .codecharter/missing-rules (directory '.codecharter/missing-rules' does not exist)."
    ),
    failures[0]
  );
});

test('analyze mode: a CLI 1.7.0 run without a rule source fails as inconclusive, not as a crash', async () => {
  const stderr = fs.readFileSync(path.join(FIXTURES, 'analyze-1.7.0-no-rule-source.stderr.txt'), 'utf8');
  const payload = await analyzeRun({}, { report: null, exitCode: 2, stderr });
  assert.equal(payload, undefined, 'without a report no check is posted');
  assert.equal(outputs.inconclusive, 'true');
  assert.equal(failures.length, 1);
  assert.match(failures[0], /inconclusive \(exit code 2\): no-rule-source\. The CLI wrote no report/);
  assert.match(failures[0], /declare a `profiles:` or `rules:` entry/);
  assert.doesNotMatch(failures[0], /without producing results/);
});

test('analyze mode: a report-less inconclusive run for another reason points at the log', async () => {
  const stderr =
    'Inconclusive run: 0 rules evaluated, 0 resolved.\n  [workspace-load-failed] The workspace did not load.\n';
  await analyzeRun({}, { report: null, exitCode: 2, stderr });
  assert.match(failures[0], /inconclusive \(exit code 2\): workspace-load-failed\./);
  assert.match(failures[0], /check the CodeCharter log above/);
});

test('analyze mode: a report-less inconclusive headline without reason lines says none was reported', async () => {
  await analyzeRun({}, { report: null, exitCode: 2, stderr: 'Inconclusive run: 0 rules evaluated, 0 resolved.\n' });
  assert.match(failures[0], /inconclusive \(exit code 2\): no reason was reported\./);
});

test('analyze mode: an inconclusive run names the unevaluable rule and the project that did not load', async () => {
  const payload = await analyzeRun(
    {},
    {
      violations: [],
      exitCode: 2,
      reportExtra: {
        run: {
          reach: {
            isInconclusive: true,
            inconclusiveReasons: ['rule-unevaluable', 'project-load-failed'],
            unevaluableRules: [{ ruleId: 'x-rule', reason: 'unknown fact m.Foo' }],
            projectLoadFailures: [{ project: 'src/App/App.csproj', cause: 'restore missing' }],
          },
        },
      },
    }
  );
  assert.ok(
    failures[0].includes(
      'inconclusive (exit code 2): rule-unevaluable, project-load-failed — Project src/App/App.csproj did not ' +
        'load: restore missing; Rule x-rule could not be evaluated: unknown fact m.Foo.'
    ),
    failures[0]
  );
  assert.ok(payload.summary.includes('- Rule x-rule could not be evaluated: unknown fact m.Foo'));
});

test('analyze mode: a CLI 1.7.0 config error fails naming the file and the error', async () => {
  // Verbatim stderr of CLI 1.7.0 for a config.yml without `version`; exit code 10, no report.
  const stderr = fs.readFileSync(path.join(FIXTURES, 'analyze-1.7.0-config-error.stderr.txt'), 'utf8');
  const payload = await analyzeRun({}, { report: null, exitCode: 10, stderr });
  assert.equal(payload, undefined);
  assert.equal(failures.length, 1);
  assert.ok(
    failures[0].includes(
      'rejected its configuration (exit code 10), so nothing was analyzed and no check, comment or SARIF was ' +
        "produced: .codecharter/config.yml: config.yml(1,1): 'version' is required. Add 'version: 1' to the config file. " +
        'What to do: fix `.codecharter/config.yml` as the error says'
    ),
    failures[0]
  );
  assert.doesNotMatch(failures[0], /without producing results/);
});

test('analyze mode: a config error the CLI does not name points at the log and config.yml', async () => {
  await analyzeRun({}, { report: null, exitCode: 10, stderr: 'Something else went wrong.\n' });
  assert.match(failures[0], /The CLI did not name the error; see the CodeCharter log above\./);
  assert.match(failures[0], /fix `\.codecharter\/config\.yml`/);
});

test('analyze mode: many config errors are capped and counted', async () => {
  const stderr = Array.from({ length: 7 }, (_, i) => `Config error in .codecharter/config.yml: problem ${i}\n`).join(
    ''
  );
  await analyzeRun({}, { report: null, exitCode: 10, stderr: stderr + stderr });
  assert.match(failures[0], /problem 4; and 2 more\./);
  assert.doesNotMatch(failures[0], /problem 5/);
});

test('analyze mode: a crash without a report still fails as a crash', async () => {
  await analyzeRun({}, { report: null, exitCode: 1, stderr: 'Unhandled exception.\n' });
  assert.match(failures[0], /failed \(exit code 1\) without producing results/);
  assert.equal(outputs.inconclusive, undefined);
});

test('analyze mode: an unknown mode fails before anything runs', async () => {
  process.env['INPUT_API-KEY'] = 'KEY';
  process.env.INPUT_MODE = 'lint';
  await run();
  assert.match(failures[0], /Unknown `mode`: "lint"/);
  assert.deepEqual(posts, []);
});

// ---------------------------------------------------------------------------
// diff: true in analyze mode (exact CLI arguments)
// ---------------------------------------------------------------------------

// The analyze arguments for App.sln in the given workspace, with the temp dir
// read back from the json output the run chose.
function expectedAnalyzeArgs(workspace, tail) {
  const tmp = path.dirname(cliArgs.find((a) => a.startsWith('json:')).slice('json:'.length));
  return [
    'analyze',
    path.resolve(workspace, 'App.sln'),
    '--workspace-root',
    workspace,
    '--severity',
    'info',
    '--output',
    'github-annotations',
    '--output',
    `json:${path.join(tmp, 'results.json')}`,
    '--fail-on',
    'error',
    ...tail(tmp),
  ];
}

test('analyze mode: diff: true on a pull request passes the runner-computed diff file', async () => {
  github.context.eventName = 'pull_request';
  github.context.payload = { pull_request: { number: 7, base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } } };
  await analyzeRun({ INPUT_DIFF: 'true' });
  const workspace = process.env.GITHUB_WORKSPACE;
  assert.deepEqual(
    cliArgs,
    expectedAnalyzeArgs(workspace, (tmp) => ['--diff', path.join(tmp, 'codecharter.diff')])
  );
  assert.deepEqual(gitCalls.slice(-2), [
    ['-C', workspace, 'diff', '--unified=0', 'MERGEBASE', 'HEADSHA'],
    // The report's links name the checked-out commit.
    ['-C', workspace, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
  ]);
});

test('analyze mode: diff: true on a push diffs the pushed range', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA', repository: { default_branch: 'main' } };
  await analyzeRun({ INPUT_DIFF: 'true' });
  const workspace = process.env.GITHUB_WORKSPACE;
  assert.deepEqual(
    cliArgs,
    expectedAnalyzeArgs(workspace, (tmp) => ['--diff', path.join(tmp, 'codecharter.diff')])
  );
  assert.deepEqual(gitCalls, [
    ['-C', workspace, 'rev-parse', '--is-shallow-repository'],
    ['-C', workspace, 'fetch', '--no-tags', '--depth=1', 'origin', 'BEFORESHA'],
    ['-C', workspace, 'cat-file', '-e', 'BEFORESHA^{commit}'],
    ['-C', workspace, 'merge-base', 'BEFORESHA', 'PUSHSHA'],
    ['-C', workspace, 'diff', '--unified=0', 'MERGEBASE', 'PUSHSHA'],
    ['-C', workspace, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
  ]);
});

test('analyze mode: diff: true on another event analyzes the whole solution', async () => {
  github.context.eventName = 'schedule';
  await analyzeRun({ INPUT_DIFF: 'true' });
  assert.deepEqual(
    cliArgs,
    expectedAnalyzeArgs(process.env.GITHUB_WORKSPACE, () => [])
  );
  assert.ok(
    warnings.includes(
      '`diff: true` did not scope this run: only pull_request and push events have changed lines to compare, ' +
        'and this is a `schedule` event. Analyzing the whole solution.'
    )
  );
});

// ---------------------------------------------------------------------------
// diff gate in coverage mode
// ---------------------------------------------------------------------------

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const realReport = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));

// The coverage arguments up to the report path, for the root the run used.
function coverageHead() {
  const root = cliArgs[1];
  return ['coverage', root, '--output-file', path.join(root, 'coverage.json')];
}

test('coverage mode: diff: true on a pull request gates the merge-base..head range', async () => {
  github.context.eventName = 'pull_request';
  github.context.payload = { pull_request: { number: 7, base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } } };
  const payload = await coverageRun(
    realReport('coverage-diff-below.json'),
    { diff: 'true', minDiffCoverage: '100', failOnThreshold: true },
    1
  );
  assert.deepEqual(cliArgs, [...coverageHead(), '--git-ref', 'MERGEBASE..HEADSHA', '--min-diff-coverage', '100']);
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Diff coverage 60.00% (3/5 changed lines) is below the required minimum');
  assert.deepEqual(failures, [
    'Changed-line coverage is 60.00% (3 of 5 changed lines), below the required 100% (threshold from ' +
      '`--min-diff-coverage`). What to do: cover the changed lines listed above, or pass a lower `min-diff-coverage`.',
  ]);
});

test('coverage mode: diff: true on a push gates the pushed range', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: '0000000000000000000000000000000000000000' };
  await coverageRun(realReport('coverage-diff-met-whole-below.json'), { diff: 'true' }, 0);
  assert.deepEqual(cliArgs, [...coverageHead(), '--git-ref', 'PARENTSHA..PUSHSHA']);
});

test('coverage mode: the diff outputs carry the gate, and coverage-met the whole solution', async () => {
  await coverageRun(realReport('coverage-diff-met-whole-below.json'), { diff: 'origin/main..HEAD' }, 0);
  assert.deepEqual(cliArgs, [...coverageHead(), '--git-ref', 'origin/main..HEAD']);
  assert.equal(outputs['diff-coverage-percent'], 60);
  assert.equal(outputs['diff-coverage-met'], 'true');
  assert.equal(outputs['diff-coverage-changed-lines'], 5);
  assert.equal(outputs['diff-coverage-covered-lines'], 3);
  assert.equal(outputs['diff-coverage-uncovered-regions'], 1);
  assert.equal(outputs['coverage-percent'], 70);
  assert.equal(outputs['coverage-met'], 'false', 'whole solution: 70% of 100%, whatever hasMetThreshold says');
  assert.deepEqual(failures, []);
});

test('coverage mode: a gate over zero changed lines reports 0 lines and an empty percent', async () => {
  const payload = await coverageRun(realReport('coverage-diff-no-changed-lines.json'), { diff: 'a..b' }, 0);
  assert.equal(outputs['diff-coverage-percent'], '');
  assert.equal(outputs['diff-coverage-met'], 'true');
  assert.equal(outputs['diff-coverage-changed-lines'], 0);
  assert.equal(outputs['diff-coverage-covered-lines'], 0);
  assert.equal(payload.title, 'Diff coverage: no measurable changed lines (gate passed over 0 lines)');
  assert.match(payload.summary, /the changed-lines gate checked 0 lines and passed/);
});

test('coverage mode: without a diff gate every diff output is empty', async () => {
  await coverageRun(coverageReport(), {}, 1);
  for (const name of [
    'diff-coverage-percent',
    'diff-coverage-met',
    'diff-coverage-changed-lines',
    'diff-coverage-covered-lines',
    'diff-coverage-uncovered-regions',
  ]) {
    assert.equal(outputs[name], '', name);
  }
  assert.deepEqual(cliArgs, coverageHead());
});

test('coverage mode: fail-on-threshold: false reports a failed diff gate without failing', async () => {
  const payload = await coverageRun(
    realReport('coverage-diff-below.json'),
    { diff: 'a..b', minDiffCoverage: '100', failOnThreshold: false },
    1
  );
  assert.equal(payload.conclusion, 'neutral');
  assert.deepEqual(failures, []);
  assert.ok(
    infos.includes(
      'Changed-line coverage is 60.00% (3 of 5 changed lines), below the required 100% (threshold from ' +
        '`--min-diff-coverage`). Not failing the build (fail-on-threshold: false).'
    )
  );
});

test('coverage mode: a failed diff gate with an unknown percent and minimum says so', async () => {
  const report = realReport('coverage-diff-below.json');
  report.diffCoverage = { measurableChangedLines: 2, coveredChangedLines: 1, met: false };
  await coverageRun(report, { diff: 'a..b', failOnThreshold: true }, 1);
  assert.match(
    failures[0],
    /^Changed-line coverage is – \(1 of 2 changed lines\), below the required 100% \(threshold from `default`\)/
  );
});

test('coverage mode: a report without the diffCoverage section is flagged, not passed as a diff gate', async () => {
  await coverageRun(coverageReport({ summary: { hasMetThreshold: true, percent: 100 } }), { diff: 'a..b' }, 0);
  assert.ok(
    warnings.includes(
      'A changed-lines gate was requested (`--git-ref`), but the coverage report has no `diffCoverage` section, ' +
        'so the result below is the whole-solution gate. What to do: use a CLI with changed-line coverage ' +
        'support (`version: latest`).'
    )
  );
  assert.equal(outputs['diff-coverage-met'], '');
});

test('coverage mode: a startup failure under a diff gate names the CLI and history requirements', async () => {
  await coverageRun(null, { diff: 'a..b' }, 64);
  assert.match(failures[0], /needs a CLI that supports `coverage --git-ref` \(`version: latest`\)/);
  assert.match(failures[0], /`fetch-depth: 0`/);

  failures.length = 0;
  await coverageRun(null, {}, 64);
  assert.doesNotMatch(failures[0], /--git-ref/);
});

test('coverage mode: a misconfigured diff gate fails before the CLI runs', async () => {
  await coverageRun(coverageReport(), { diff: '', minDiffCoverage: '100' }, 0);
  assert.equal(cliArgs, null, 'the CLI never ran');
  assert.deepEqual(posts, []);
  assert.match(failures[0], /^`min-diff-coverage` is set, but `diff` is off/);
});

test('coverage mode: run() hands the diff and min-diff-coverage inputs to the CLI', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wiring-cov-'));
  process.env.GITHUB_WORKSPACE = workspace;
  process.env['INPUT_API-KEY'] = 'KEY';
  process.env.INPUT_CACHE = 'false';
  process.env.INPUT_MODE = 'coverage';
  process.env.INPUT_DIFF = 'origin/main..HEAD';
  process.env['INPUT_MIN-DIFF-COVERAGE'] = '99.5';
  process.env['INPUT_MIN-COVERAGE'] = '80';
  HttpClient.prototype.get = async () => {
    const stream = Readable.from(['archive']);
    stream.statusCode = 200;
    stream.headers = {};
    return { message: stream, readBody: async () => '' };
  };
  const extract = async (_archive, dir) => {
    fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'codecharter.exe' : 'codecharter'), '');
    return dir;
  };
  tc.extractTar = extract;
  tc.extractZip = extract;
  exec.exec = async (cmd, args, opts) => {
    if (cmd === 'git') return fakeGit(args, opts);
    cliArgs = args;
    fs.writeFileSync(args[args.indexOf('--output-file') + 1], JSON.stringify(realReport('coverage-diff-below.json')));
    return 1;
  };
  try {
    await run();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  const tmpJson = cliArgs[3];
  assert.deepEqual(cliArgs, [
    'coverage',
    path.resolve(workspace, '.'),
    '--output-file',
    tmpJson,
    '--min-coverage',
    '80',
    '--git-ref',
    'origin/main..HEAD',
    '--min-diff-coverage',
    '99.5',
  ]);
  assert.equal(path.basename(tmpJson), 'coverage.json');
  assert.match(failures[0], /^Changed-line coverage is 60\.00%/);
});

// ---------------------------------------------------------------------------
// affected-by in coverage mode
// ---------------------------------------------------------------------------

test('coverage mode: affected-by on a pull request passes the one range as --git-ref and --affected-by', async () => {
  github.context.eventName = 'pull_request';
  github.context.payload = { pull_request: { number: 7, base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } } };
  const payload = await coverageRun(
    realReport('coverage-affected-no-scope.json'),
    { diff: 'true', minDiffCoverage: '100', affectedBy: 'true', failOnThreshold: true },
    0
  );
  assert.deepEqual(cliArgs, [
    ...coverageHead(),
    '--git-ref',
    'MERGEBASE..HEADSHA',
    '--min-diff-coverage',
    '100',
    '--affected-by',
    'MERGEBASE..HEADSHA',
  ]);
  assert.equal(payload.conclusion, 'success');
  assert.match(payload.summary, /The CLI did not report which test projects it skipped/);
  assert.match(payload.summary, /affected selection reported only/);
  assert.deepEqual(failures, []);
});

test('coverage mode: without affected-by the summary has no selection block', async () => {
  const payload = await coverageRun(realReport('coverage-affected-no-scope.json'), { diff: 'a..b' }, 0);
  assert.doesNotMatch(payload.summary, /Test selection/);
  assert.match(payload.summary, /whole solution reported only/);
});

test('coverage mode: a missed overall minimum with met changed lines fails as the overall gate', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-scope-selection-below.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    1
  );
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Coverage 70.00% is below the required minimum (changed lines met)');
  assert.match(payload.summary, /Ran 1 of 3 test project\(s\)/);
  assert.deepEqual(failures, [
    'The changed lines are covered, but overall coverage is 70.00%, below the required 100% (threshold from ' +
      '`default`). What to do: cover the regions listed above, or pass a lower `min-coverage`.',
  ]);
});

test('coverage mode: fail-on-threshold: false reports a missed overall minimum without failing', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-scope-selection-below.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: false },
    1
  );
  assert.equal(payload.conclusion, 'neutral');
  assert.deepEqual(failures, []);
  assert.ok(infos.some((m) => /^The changed lines are covered, but overall coverage is 70\.00%.*Not failing/.test(m)));
});

test('coverage mode: a missed overall minimum with an unknown percent says so', async () => {
  const report = realReport('coverage-affected-scope-selection-below.json');
  report.summary.percent = null;
  report.summary.minimumRequiredPercent = null;
  await coverageRun(report, { diff: 'a..b', affectedBy: 'true', failOnThreshold: true }, 1);
  assert.match(failures[0], /overall coverage is –, below the required 100% /);
});

test('coverage mode: a failed completeness check names the changed file without coverage data', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-cross-check-failed.json'),
    { diff: 'a..b', affectedBy: 'true' },
    3
  );
  assert.equal(payload.title, 'No coverage data: a changed file has no coverage data in the selected test projects');
  assert.match(payload.summary, /Completeness check failed/);
  assert.equal(failures.length, 1);
  assert.match(
    failures[0],
    /^The `affected-by` completeness check failed: the changed file \S*src\/App\/Widget\.cs has no/
  );
});

test('coverage mode: exit 3 without a coverageScope keeps the generic no-data message', async () => {
  await coverageRun(null, { diff: 'a..b', affectedBy: 'true' }, 3);
  assert.match(failures[0], /^The coverage run produced no coverage data/);
});

test('coverage mode: a NoData report names its reason in the title and the failure message', async () => {
  const payload = await coverageRun(
    realReport('coverage-nodata-no-coverage-files.json'),
    { diff: 'a..b', affectedBy: 'true' },
    3
  );
  assert.equal(payload.title, 'No coverage data: the test run wrote no coverage files');
  assert.match(payload.summary, /\*\*Reason:\*\* the test run wrote no coverage files \(`noCoverageFiles`\)\./);
  assert.equal(failures.length, 1);
  assert.match(
    failures[0],
    /^The coverage run produced no coverage data\. Reason: the test run wrote no coverage files\. What to do:/
  );
});

test('coverage mode: a test project that failed names its reason in the failure message', async () => {
  await coverageRun(realReport('coverage-nodata-test-project-failed.json'), { diff: 'a..b', affectedBy: 'true' }, 3);
  assert.match(failures[0], /Reason: a test project failed, so no complete coverage run exists\./);
});

test('coverage mode: an escalated selection passes and says it widened to every test project', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-escalated.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    0
  );
  assert.equal(payload.conclusion, 'success');
  assert.match(payload.summary, /\*\*Selection escalated to all test projects:\*\* Common\.Core changed/);
  assert.deepEqual(failures, []);
});

test('coverage mode: an unmeasured affected project is warned about in the summary', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-unmeasured-projects.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    0
  );
  assert.match(payload.summary, /\*\*Warning:\*\* no test project measured 1 affected project\(s\): Core\.Lib\./);
  assert.deepEqual(failures, []);
});

test('coverage mode: a 0 of 0 changed-lines gate passes with a dash percent', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-zero-measured.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    0
  );
  assert.equal(payload.conclusion, 'success');
  assert.equal(payload.title, 'Diff coverage: no measurable changed lines (gate passed over 0 lines)');
  assert.match(payload.summary, /\| Changed lines \| 0 \| 0 \| – \| 100% \| yes \|/);
  assert.deepEqual(failures, []);
});

// Runs run() in coverage mode with the given inputs against a stubbed download
// and a CLI that writes the given report and exits 0.
async function coverageRunViaRun(inputs, report) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wiring-aff-'));
  process.env.GITHUB_WORKSPACE = workspace;
  process.env['INPUT_API-KEY'] = 'KEY';
  process.env.INPUT_CACHE = 'false';
  process.env.INPUT_MODE = 'coverage';
  Object.assign(process.env, inputs);
  HttpClient.prototype.get = async () => {
    const stream = Readable.from(['archive']);
    stream.statusCode = 200;
    stream.headers = {};
    return { message: stream, readBody: async () => '' };
  };
  const extract = async (_archive, dir) => {
    fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'codecharter.exe' : 'codecharter'), '');
    return dir;
  };
  tc.extractTar = extract;
  tc.extractZip = extract;
  exec.exec = async (cmd, args, opts) => {
    if (cmd === 'git') return fakeGit(args, opts);
    cliArgs = args;
    fs.writeFileSync(args[args.indexOf('--output-file') + 1], JSON.stringify(report));
    return 0;
  };
  try {
    await run();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

test('coverage mode: run() hands affected-by and fail-on-unmeasured-projects to the CLI', async () => {
  await coverageRunViaRun(
    {
      INPUT_DIFF: 'origin/main..HEAD',
      'INPUT_AFFECTED-BY': 'true',
      'INPUT_FAIL-ON-UNMEASURED-PROJECTS': 'true',
    },
    realReport('coverage-affected-no-scope.json')
  );
  assert.deepEqual(cliArgs.slice(4), [
    '--git-ref',
    'origin/main..HEAD',
    '--affected-by',
    'origin/main..HEAD',
    '--fail-on-unmeasured-projects',
  ]);
  assert.deepEqual(failures, []);
});

for (const seconds of ['1', '3600', '86400']) {
  test(`coverage mode: run() passes test-timeout ${seconds} to the CLI`, async () => {
    await coverageRunViaRun({ 'INPUT_TEST-TIMEOUT': seconds }, realReport('coverage-affected-no-scope.json'));
    assert.deepEqual(cliArgs.slice(4), ['--test-timeout', seconds]);
    assert.deepEqual(failures, []);
  });
}

test('coverage mode: run() passes no --test-timeout for an empty test-timeout', async () => {
  await coverageRunViaRun({ 'INPUT_TEST-TIMEOUT': '' }, realReport('coverage-affected-no-scope.json'));
  assert.deepEqual(cliArgs.slice(4), []);
  assert.deepEqual(failures, []);
});

test('coverage mode: test-timeout with skip-tests is passed on like results-root, without a warning of its own', async () => {
  await coverageRunViaRun({ 'INPUT_SKIP-TESTS': 'true' }, realReport('coverage-affected-no-scope.json'));
  const without = [...warnings];
  warnings = [];
  await coverageRunViaRun(
    { 'INPUT_SKIP-TESTS': 'true', 'INPUT_TEST-TIMEOUT': '60' },
    realReport('coverage-affected-no-scope.json')
  );
  assert.deepEqual(cliArgs.slice(4), ['--skip-tests', '--test-timeout', '60']);
  assert.deepEqual(warnings, without);
  assert.deepEqual(failures, []);
});

test('analyze mode: test-timeout is ignored, even an invalid one', async () => {
  await analyzeRun({ 'INPUT_TEST-TIMEOUT': 'soon' });
  assert.equal(cliArgs[0], 'analyze');
  assert.ok(!cliArgs.includes('--test-timeout'));
  assert.ok(!warnings.some((w) => w.includes('test-timeout')));
  assert.ok(!failures.some((f) => f.includes('test-timeout')));
});

test('coverage mode: run() rejects an invalid affected-by before the CLI download', async () => {
  await coverageRunViaRun({ INPUT_DIFF: 'origin/main..HEAD', 'INPUT_AFFECTED-BY': 'yes' }, {});
  assert.equal(cliArgs, null, 'the CLI never ran');
  assert.deepEqual(posts, []);
  assert.deepEqual(failures, ['Invalid `affected-by` "yes". Use `true` or `false`.']);
});

test('coverage mode: both gates met passes, the badge is skipped and the summary says so', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-gates-met.json'),
    { diff: 'a..b', affectedBy: 'true', badge: true, failOnThreshold: true },
    0
  );
  assert.equal(payload.conclusion, 'success');
  assert.equal('badge' in payload, false, 'a narrowed run sends no badge');
  assert.match(payload.summary, /\| Affected selection \| 10 \| 10 \| 100\.00% \| 100% \| yes \|/);
  assert.match(payload.summary, /coverage badge is not updated on `affected-by` runs/);
  assert.deepEqual(failures, []);
});

test('coverage mode: only the changed lines missed fails with the changed-lines message', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-gates-diff-below.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    1
  );
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Diff coverage 60.00% (3/5 changed lines) is below the required minimum');
  assert.deepEqual(failures, [
    'Changed-line coverage is 60.00% (3 of 5 changed lines), below the required 100% (threshold from `--min-diff-coverage`). ' +
      'What to do: cover the changed lines listed above, or pass a lower `min-diff-coverage`.',
  ]);
});

test('coverage mode: both gates missed fails once and names both', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-gates-both-below.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    1
  );
  assert.equal(payload.conclusion, 'failure');
  assert.equal(payload.title, 'Coverage 70.00% and changed lines 60.00% are below the required minimum');
  assert.match(payload.summary, /\| Changed lines \| 5 \| 3 \| 60\.00% \| 100% \| \*\*no\*\* \|/);
  assert.match(payload.summary, /\| Affected selection \| 10 \| 7 \| 70\.00% \| 100% \| \*\*no\*\* \|/);
  assert.deepEqual(failures, [
    'Changed-line coverage is 60.00% (3 of 5 changed lines), below the required 100%, and overall coverage is 70.00%, ' +
      'below the required 100% (threshold from `default`). What to do: cover the changed lines and the regions listed ' +
      'above, or pass lower `min-diff-coverage` and `min-coverage`.',
  ]);
});

test('coverage mode: both gates missed with fail-on-threshold: false reports without failing', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-gates-both-below.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: false },
    1
  );
  assert.equal(payload.conclusion, 'neutral');
  assert.deepEqual(failures, []);
  // Ordered substring checks (linear) instead of a regex with several `.*`.
  const inOrder = (m, ...parts) => {
    let at = 0;
    for (const part of parts) {
      const found = m.indexOf(part, at);
      if (found < 0) return false;
      at = found + part.length;
    }
    return true;
  };
  assert.ok(
    infos.some(
      (m) =>
        m.startsWith('Changed-line coverage is 60.00%') &&
        inOrder(m, 'Changed-line coverage is 60.00%', 'overall coverage is 70.00%', 'Not failing')
    )
  );
});

test('coverage mode: an unfiltered run sends the badge and says nothing about it', async () => {
  const payload = await coverageRun(realReport('coverage-diff-met-whole-below.json'), { diff: 'a..b', badge: true }, 0);
  assert.ok(payload.badge.coverage, 'an unfiltered run keeps the badge');
  assert.doesNotMatch(payload.summary, /coverage badge is not updated/);
});

test('coverage mode: a narrowed run without badge: true says nothing about the badge', async () => {
  const payload = await coverageRun(
    realReport('coverage-affected-gates-met.json'),
    { diff: 'a..b', affectedBy: 'true', badge: false },
    0
  );
  assert.equal('badge' in payload, false);
  assert.doesNotMatch(payload.summary, /coverage badge is not updated/);
});

test('analyze mode: diff: true on a push whose before is gone diffs the commit against its parent', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA', repository: { default_branch: 'main' } };
  beforeReachable = false;
  await analyzeRun({ INPUT_DIFF: 'true' });
  const workspace = process.env.GITHUB_WORKSPACE;
  assert.deepEqual(
    cliArgs,
    expectedAnalyzeArgs(workspace, (tmp) => ['--diff', path.join(tmp, 'codecharter.diff')])
  );
  assert.deepEqual(gitCalls.at(-2), ['-C', workspace, 'diff', '--unified=0', 'PARENTSHA', 'PUSHSHA']);
  assert.ok(
    warnings.includes(
      "The push's previous tip BEFORESHA is not a commit in the checkout: the push rewrote history, or the " +
        'checkout does not contain it. Comparing PUSHSHA with its parent instead.'
    )
  );
  assert.deepEqual(failures, []);
});

test('coverage mode: diff: true on a push whose before is gone gates parent..sha', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA' };
  beforeReachable = false;
  await coverageRun(realReport('coverage-diff-met-whole-below.json'), { diff: 'true', minDiffCoverage: '50' }, 0);
  assert.deepEqual(cliArgs, [...coverageHead(), '--git-ref', 'PARENTSHA..PUSHSHA', '--min-diff-coverage', '50']);
  assert.ok(
    warnings.includes(
      "The push's previous tip BEFORESHA is not a commit in the checkout: the push rewrote history, or the " +
        'checkout does not contain it. Comparing PUSHSHA with its parent instead.'
    )
  );
  assert.deepEqual(failures, []);
});

// A configuration error in the changed-lines gate must fail before the CLI is
// downloaded: every portal GET (manifest or archive) is recorded, and none may
// happen.
for (const [label, inputs, message] of [
  [
    'a diff file',
    { INPUT_DIFF: 'changes.diff' },
    /^`diff` points at the file "changes\.diff", but coverage mode gates a git ref range/,
  ],
  [
    'an invalid min-diff-coverage',
    { INPUT_DIFF: 'true', 'INPUT_MIN-DIFF-COVERAGE': '99,5' },
    /^Invalid `min-diff-coverage` "99,5"/,
  ],
  [
    'min-diff-coverage without diff',
    { 'INPUT_MIN-DIFF-COVERAGE': '100' },
    /^`min-diff-coverage` is set, but `diff` is off/,
  ],
  ...['0', '86401', '1.5', 'ten', '-5'].map((value) => [
    `test-timeout ${value}`,
    { 'INPUT_TEST-TIMEOUT': value },
    new RegExp(
      `^Invalid \\x60test-timeout\\x60 "${value.replace('.', '\\.')}": use a whole number of seconds from 1 to 86400\\.$`
    ),
  ]),
]) {
  test(`coverage mode: ${label} fails before the CLI download`, async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-wiring-cfg-'));
    fs.writeFileSync(path.join(workspace, 'changes.diff'), 'patch');
    process.env.GITHUB_WORKSPACE = workspace;
    process.env['INPUT_API-KEY'] = 'KEY';
    process.env.INPUT_MODE = 'coverage';
    for (const [key, value] of Object.entries(inputs)) process.env[key] = value;
    const downloads = [];
    HttpClient.prototype.get = async (url) => {
      downloads.push(url);
      throw new Error('no download expected');
    };
    exec.exec = async (cmd, args) => {
      cliArgs = [cmd, ...args];
      return 0;
    };
    try {
      await run();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
    assert.equal(failures.length, 1);
    assert.match(failures[0], message);
    assert.deepEqual(downloads, [], 'obtainCli never asked the portal for the CLI');
    assert.equal(cliArgs, null, 'nothing was executed');
    assert.deepEqual(posts, []);
  });
}

// ---------------------------------------------------------------------------
// no-verdict runs, and a diff-only report without --affected-by
// ---------------------------------------------------------------------------

test('coverage mode: an incomplete run (exit 2) with a reason names it in title and failure, and has no verdict outputs', async () => {
  const payload = await coverageRun(
    realReport('coverage-real-cli-1.9.0-incomplete.json'),
    { diff: 'a..b', affectedBy: 'true', failOnThreshold: true },
    2
  );
  assert.equal(payload.title, 'No coverage data: the test run wrote no coverage files');
  assert.match(failures[0], /Reason: the test run wrote no coverage files\./);
  assert.match(failures[0], /fix the cause named in the reason/);
  assert.doesNotMatch(failures[0], /failing tests shown above/);
  for (const name of ['coverage-percent', 'coverage-met', 'diff-coverage-percent', 'diff-coverage-met']) {
    assert.equal(outputs[name], '', name);
  }
});

test('coverage mode: a failed completeness check (exit 3) keeps its numbers out of the verdict outputs', async () => {
  await coverageRun(
    realReport('coverage-real-cli-1.9.0-cross-check-failed.json'),
    { diff: 'a..b', affectedBy: 'true' },
    3
  );
  for (const name of ['coverage-percent', 'coverage-met', 'diff-coverage-percent', 'diff-coverage-met']) {
    assert.equal(outputs[name], '', name);
  }
});

test('coverage mode: a plain exit 2 without a reason keeps the generic failure and title', async () => {
  const payload = await coverageRun(coverageReport(), { failOnThreshold: true }, 2);
  assert.equal(payload.title, 'Tests failed or coverage was incomplete');
  assert.doesNotMatch(failures[0], /Reason:/);
  assert.match(failures[0], /fix the failing tests shown above/);
  assert.equal(outputs['coverage-met'], '');
});

// coverage-derived-diff-only.json is derived by hand from the real 1.9.0 diff-below report:
// no gates.selection and no coverageScope, as a diff run without --affected-by writes it.
test('coverage mode: a diff-only report without affected-by fails as the changed-lines gate', async () => {
  const payload = await coverageRun(
    realReport('coverage-derived-diff-only.json'),
    { diff: 'a..b', failOnThreshold: true },
    1
  );
  assert.equal(payload.title, 'Diff coverage 25.00% (1/4 changed lines) is below the required minimum');
  assert.match(failures[0], /^Changed-line coverage is 25\.00% \(1 of 4 changed lines\)/);
  assert.doesNotMatch(payload.summary, /affected selection/);
  assert.equal(outputs['diff-coverage-met'], 'false');
});

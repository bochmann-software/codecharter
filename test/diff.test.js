'use strict';

// resolveDiffArgs turns the single `diff` input into CLI args. It branches on
// reserved keywords, file-vs-range interpretation and git success/failure, and
// reports problems through @actions/core. The action and these tests import the
// toolkit from the same src/deps.js wrappers, so overriding methods on core/exec/
// github intercepts exactly the calls resolveDiffArgs makes.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { core, exec, github } from '../src/deps.js';
import { resolveDiffArgs, resolveEventRange } from '../src/index.js';

let warnings;
let failures;
let saved;
let tmp;
let workspace;

beforeEach(() => {
  warnings = [];
  failures = [];
  saved = {
    warning: core.warning,
    setFailed: core.setFailed,
    info: core.info,
    execExec: exec.exec,
    payload: github.context.payload,
    eventName: github.context.eventName,
    sha: github.context.sha,
  };
  core.warning = (m) => warnings.push(m);
  core.setFailed = (m) => failures.push(m);
  core.info = () => {};
  github.context.payload = {};
  // Pinned so the host's own GITHUB_EVENT_NAME (a CI run is a push or a
  // pull_request itself) never decides which branch these tests take.
  github.context.eventName = 'workflow_dispatch';
  github.context.sha = 'PUSHSHA';
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-diff-test-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ws-test-'));
});

afterEach(() => {
  core.warning = saved.warning;
  core.setFailed = saved.setFailed;
  core.info = saved.info;
  exec.exec = saved.execExec;
  github.context.payload = saved.payload;
  github.context.eventName = saved.eventName;
  github.context.sha = saved.sha;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('resolveDiffArgs: empty and "false" (any case) → no diff args', async () => {
  assert.deepEqual(await resolveDiffArgs('', workspace, tmp), []);
  assert.deepEqual(await resolveDiffArgs('   ', workspace, tmp), []);
  assert.deepEqual(await resolveDiffArgs('false', workspace, tmp), []);
  assert.deepEqual(await resolveDiffArgs('FALSE', workspace, tmp), []);
});

test('resolveDiffArgs: "true" on an event without a range warns, naming the event, and disables diff', async () => {
  github.context.payload = {}; // not a PR
  github.context.eventName = 'schedule';
  const calls = [];
  exec.exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return 0;
  };
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, []);
  assert.deepEqual(warnings, [
    '`diff: true` did not scope this run: only pull_request and push events have changed lines to compare, ' +
      'and this is a `schedule` event. Analyzing the whole solution.',
  ]);
  assert.deepEqual(calls, [], 'no git command runs for an event without a range');
});

test('resolveDiffArgs: an existing file is used as-is, even when its name has ".."', async () => {
  const diffFile = path.join(workspace, 'weird..name.diff');
  fs.writeFileSync(diffFile, 'patch');
  const result = await resolveDiffArgs('weird..name.diff', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.resolve(workspace, 'weird..name.diff')]);
});

test('resolveDiffArgs: invalid value (no "..", not a file) fails with guidance', async () => {
  const result = await resolveDiffArgs('not-a-range', workspace, tmp);
  assert.equal(result, null);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /Invalid `diff` input "not-a-range"/);
});

test('resolveDiffArgs: a ref range runs git diff and writes the captured patch', async () => {
  let calledArgs;
  exec.exec = async (cmd, args, opts) => {
    calledArgs = { cmd, args };
    opts.listeners.stdout(Buffer.from('diff --git a b\n'));
    return 0;
  };
  const result = await resolveDiffArgs('main..HEAD', workspace, tmp);
  const expected = path.join(tmp, 'codecharter.diff');
  assert.deepEqual(result, ['--diff', expected]);
  assert.equal(fs.readFileSync(expected, 'utf8'), 'diff --git a b\n');
  assert.equal(calledArgs.cmd, 'git');
  assert.ok(calledArgs.args.includes('main..HEAD'));
  assert.ok(calledArgs.args.includes('--unified=0'));
  assert.equal(warnings.length, 0);
});

test('resolveDiffArgs: an empty diff still returns args but warns nothing is analyzed', async () => {
  exec.exec = async () => 0; // no stdout → empty diff
  const result = await resolveDiffArgs('main..HEAD', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.join(tmp, 'codecharter.diff')]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /resolved diff is empty/);
});

test('resolveDiffArgs: a failing git diff reports an actionable failure and returns null', async () => {
  exec.exec = async () => 1;
  const result = await resolveDiffArgs('main..HEAD', workspace, tmp);
  assert.equal(result, null);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /Could not compute the diff/);
});

test('resolveDiffArgs: "true" on a PR uses the merge-base when reachable', async () => {
  github.context.payload = {
    pull_request: { base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } },
  };
  const seen = [];
  exec.exec = async (cmd, args, opts) => {
    seen.push(args.join(' '));
    if (args.includes('HEAD^{commit}')) {
      opts.listeners.stdout(Buffer.from('HEADSHA\n'));
      return 0;
    }
    if (args.includes('merge-base')) {
      opts.listeners.stdout(Buffer.from('MERGEBASE\n'));
      return 0;
    }
    if (args.includes('diff')) {
      opts.listeners.stdout(Buffer.from('the patch\n'));
      return 0;
    }
    return 0; // fetch
  };
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.join(tmp, 'codecharter.diff')]);
  const diffCall = seen.find((s) => s.includes('diff'));
  assert.ok(diffCall.includes('MERGEBASE'), 'diff is taken from merge-base..head');
  assert.ok(diffCall.includes('HEADSHA'));
});

test('resolveDiffArgs: "true" on a PR falls back to the base tip when merge-base is unreachable', async () => {
  github.context.payload = {
    pull_request: { base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } },
  };
  let diffCall;
  exec.exec = async (cmd, args, opts) => {
    if (args.includes('HEAD^{commit}')) {
      opts.listeners.stdout(Buffer.from('HEADSHA\n'));
      return 0;
    }
    if (args.includes('merge-base')) return 1; // unreachable in a shallow clone
    if (args.includes('diff')) {
      diffCall = args.join(' ');
      opts.listeners.stdout(Buffer.from('patch\n'));
      return 0;
    }
    return 0;
  };
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.join(tmp, 'codecharter.diff')]);
  assert.ok(diffCall.includes('BASESHA'), 'falls back to the base sha');
  assert.ok(diffCall.includes('HEADSHA'));
});

// ---------------------------------------------------------------------------
// push events
// ---------------------------------------------------------------------------

// Records every git call and answers them like a checkout with history: the
// merge-base of anything is MERGEBASE, PUSHSHA~1 resolves to PARENTSHA, the
// checkout is shallow, stands on the pull request head HEADSHA, and `before` is a
// commit in it, unless the test says otherwise.
function recordGit({ parent = 'PARENTSHA', mergeBase = 'MERGEBASE', reachable = true, shallow = true } = {}) {
  const calls = [];
  exec.exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    if (args.includes('cat-file')) return reachable ? 0 : 128;
    if (args.includes('--is-shallow-repository')) {
      opts.listeners.stdout(Buffer.from(`${shallow}\n`));
      return 0;
    }
    if (args.includes('HEAD^{commit}')) {
      opts.listeners.stdout(Buffer.from('HEADSHA\n'));
      return 0;
    }
    if (args.includes('rev-parse')) {
      if (!parent) return 1;
      opts.listeners.stdout(Buffer.from(`${parent}\n`));
      return 0;
    }
    if (args.includes('merge-base')) {
      if (!mergeBase) return 1;
      opts.listeners.stdout(Buffer.from(`${mergeBase}\n`));
      return 0;
    }
    if (args.includes('diff')) {
      opts.listeners.stdout(Buffer.from('patch\n'));
      return 0;
    }
    return 0; // fetch
  };
  return calls;
}

test('resolveDiffArgs: "true" on a push diffs before..sha through the merge-base', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA' };
  const calls = recordGit();
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.join(tmp, 'codecharter.diff')]);
  assert.deepEqual(calls, [
    ['git', '-C', workspace, 'rev-parse', '--is-shallow-repository'],
    ['git', '-C', workspace, 'fetch', '--no-tags', '--depth=1', 'origin', 'BEFORESHA'],
    ['git', '-C', workspace, 'cat-file', '-e', 'BEFORESHA^{commit}'],
    ['git', '-C', workspace, 'merge-base', 'BEFORESHA', 'PUSHSHA'],
    ['git', '-C', workspace, 'diff', '--unified=0', 'MERGEBASE', 'PUSHSHA'],
  ]);
  assert.deepEqual(warnings, []);
});

test('resolveDiffArgs: "true" on a push whose before is not in the checkout diffs the commit against its parent', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA' };
  const calls = recordGit({ reachable: false });
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.join(tmp, 'codecharter.diff')]);
  assert.deepEqual(calls, [
    ['git', '-C', workspace, 'rev-parse', '--is-shallow-repository'],
    ['git', '-C', workspace, 'fetch', '--no-tags', '--depth=1', 'origin', 'BEFORESHA'],
    ['git', '-C', workspace, 'cat-file', '-e', 'BEFORESHA^{commit}'],
    ['git', '-C', workspace, 'rev-parse', '--verify', '--quiet', 'PUSHSHA~1^{commit}'],
    ['git', '-C', workspace, 'diff', '--unified=0', 'PARENTSHA', 'PUSHSHA'],
  ]);
  assert.deepEqual(warnings, [
    "The push's previous tip BEFORESHA is not a commit in the checkout: the push rewrote history, or the " +
      'checkout does not contain it. Comparing PUSHSHA with its parent instead.',
  ]);
  assert.deepEqual(failures, []);
});

test('resolveEventRange: an unreachable before without a parent names both in the skip reason', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA' };
  recordGit({ reachable: false, parent: '' });
  assert.deepEqual(await resolveEventRange(workspace), {
    skipped:
      'the pushed range is unusable (`before` BEFORESHA is not a commit in the checkout) and commit PUSHSHA ' +
      'has no parent in the checkout: it is a root commit, or the checkout is too shallow ' +
      '(use actions/checkout with fetch-depth: 0)',
  });
});

test('resolveDiffArgs: "true" on a push without a merge base diffs the commit against its parent, never the tips', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: 'BEFORESHA' };
  const calls = recordGit({ mergeBase: '' });
  await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(calls.slice(-2), [
    ['git', '-C', workspace, 'rev-parse', '--verify', '--quiet', 'PUSHSHA~1^{commit}'],
    ['git', '-C', workspace, 'diff', '--unified=0', 'PARENTSHA', 'PUSHSHA'],
  ]);
  assert.deepEqual(warnings, [
    "The push's previous tip BEFORESHA has no merge base with PUSHSHA in the checkout: the push rewrote " +
      'history, or the checkout is shallow (use actions/checkout with fetch-depth: 0 to gate the whole pushed ' +
      'range). Comparing PUSHSHA with its parent instead.',
  ]);
});

test('resolveDiffArgs: "true" on a PR fetches the base with --depth=1 only in a shallow checkout', async () => {
  github.context.payload = { pull_request: { base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } } };
  let calls = recordGit({ shallow: true });
  await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(calls.slice(1, 4), [
    ['git', '-C', workspace, 'rev-parse', '--is-shallow-repository'],
    ['git', '-C', workspace, 'fetch', '--no-tags', '--depth=1', 'origin', 'BASESHA'],
    ['git', '-C', workspace, 'merge-base', 'BASESHA', 'HEADSHA'],
  ]);

  calls = recordGit({ shallow: false });
  await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(calls.slice(1, 4), [
    ['git', '-C', workspace, 'rev-parse', '--is-shallow-repository'],
    ['git', '-C', workspace, 'fetch', '--no-tags', 'origin', 'BASESHA'],
    ['git', '-C', workspace, 'merge-base', 'BASESHA', 'HEADSHA'],
  ]);
});

test('resolveDiffArgs: an unknown shallowness fetches without --depth', async () => {
  github.context.payload = { pull_request: { base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } } };
  const calls = recordGit();
  const real = exec.exec;
  exec.exec = async (cmd, args, opts) =>
    args.includes('--is-shallow-repository') ? (calls.push(args), 129) : real(cmd, args, opts);
  await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(calls[2], ['git', '-C', workspace, 'fetch', '--no-tags', 'origin', 'BASESHA']);
});

test('resolveDiffArgs: "true" on a push with the all-zero before diffs the commit against its parent', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: '0000000000000000000000000000000000000000' };
  const calls = recordGit();
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, ['--diff', path.join(tmp, 'codecharter.diff')]);
  assert.deepEqual(calls, [
    ['git', '-C', workspace, 'rev-parse', '--verify', '--quiet', 'PUSHSHA~1^{commit}'],
    ['git', '-C', workspace, 'diff', '--unified=0', 'PARENTSHA', 'PUSHSHA'],
  ]);
  assert.deepEqual(warnings, []);
});

test('resolveDiffArgs: "true" on a push of a root commit warns why and analyzes the whole solution', async () => {
  github.context.eventName = 'push';
  github.context.payload = { before: '0000000000000000000000000000000000000000' };
  const calls = recordGit({ parent: '' });
  const result = await resolveDiffArgs('true', workspace, tmp);
  assert.deepEqual(result, []);
  assert.deepEqual(warnings, [
    '`diff: true` did not scope this run: the pushed range is unusable (`before` is the all-zero SHA) and ' +
      'commit PUSHSHA has no parent in the checkout: it is a root commit, or the checkout is too shallow ' +
      '(use actions/checkout with fetch-depth: 0). Analyzing the whole solution.',
  ]);
  assert.equal(
    calls.some((c) => c.includes('diff')),
    false,
    'no diff is computed'
  );
});

test('resolveEventRange: an empty before is treated like the all-zero SHA and says so', async () => {
  github.context.eventName = 'push';
  github.context.payload = {};
  recordGit();
  assert.deepEqual(await resolveEventRange(workspace), { base: 'PARENTSHA', head: 'PUSHSHA' });

  recordGit({ parent: '' });
  const skipped = await resolveEventRange(workspace);
  assert.match(skipped.skipped, /^the pushed range is unusable \(`before` is empty\)/);
});

test('resolveEventRange: a pull request wins over the push fields', async () => {
  github.context.eventName = 'push';
  github.context.payload = {
    before: 'BEFORESHA',
    pull_request: { base: { sha: 'BASESHA' }, head: { sha: 'HEADSHA' } },
  };
  const calls = recordGit();
  assert.deepEqual(await resolveEventRange(workspace), { base: 'MERGEBASE', head: 'HEADSHA' });
  assert.deepEqual(calls[3], ['git', '-C', workspace, 'merge-base', 'BASESHA', 'HEADSHA']);
});

test('resolveEventRange: names an unknown event when the context has none', async () => {
  github.context.eventName = undefined;
  const result = await resolveEventRange(workspace);
  assert.match(result.skipped, /this is a `unknown` event$/);
});

// ---------------------------------------------------------------------------
// source files git shows as binary
// ---------------------------------------------------------------------------

const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: workspace,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

function write(file, content) {
  const target = path.join(workspace, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const lines = (...content) => content.map((line) => `${line}\n`).join('');
const numbered = (prefix, count) => lines(...Array.from({ length: count }, (_, i) => `// ${prefix} ${i + 1}`));
const BOM = String.fromCharCode(0xfeff);
const utf16 = (content) => Buffer.from(BOM + content, 'utf16le');

function initRepository() {
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
}

function commit(message) {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').toString().trim();
}

/** Records the git subcommand arguments while git runs for real. */
function recordRealGit() {
  const calls = [];
  const real = saved.execExec;
  exec.exec = (cmd, args, opts) => {
    calls.push(args.slice(2));
    return real(cmd, args, opts);
  };
  return calls;
}

/** The added line numbers per new path of a patch, read hunk by hunk. */
function addedLines(patch) {
  const files = {};
  let file;
  let next = 0;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (!inHunk && line.startsWith('+++ ')) file = line.slice(4).replace(/\t$/, '');
    const hunk = /^@@ -\S+ \+(\d+)/.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && line.startsWith('+')) {
      (files[file] ??= []).push(next++);
    } else if (inHunk && line.startsWith(' ')) {
      next++;
    }
  }
  return files;
}

/** The header-to-section map of a patch. */
const sectionsOf = (patch) =>
  Object.fromEntries(patch.split(/(?<=\n)(?=diff --git )/).map((s) => [s.slice(0, s.indexOf('\n')), s]));

const sectionFor = (patch, name) => Object.entries(sectionsOf(patch)).find(([header]) => header.includes(name))?.[1];

// Windows takes no quote in a file name.
const QUOTED = process.platform === 'win32' ? 'Plain name.Designer.cs' : 'Say "hi".Designer.cs';

function binarySourcesRepository() {
  initRepository();
  write(
    '.gitattributes',
    lines('*.Designer.cs -diff', '*.razor -diff', '*.CSHTML -diff', 'Legacy.cs -diff', 'Crlf.cs -diff')
  );
  write('My Forms/Über uns.Designer.cs', numbered('a', 5));
  write('Old.Designer.cs', numbered('renamed', 20));
  write('Gone.Designer.cs', numbered('gone', 3));
  write(QUOTED, numbered('q', 3));
  write('Page.razor', numbered('r', 3));
  write('View.CSHTML', numbered('v', 3));
  write('Crlf.cs', 'one\r\ntwo\r\n');
  write('Legacy.cs', Buffer.from('// caf\xe9\n// two\n', 'latin1'));
  write('Wide.cs', utf16('// one\r\n// two\r\n'));
  write('image.png', Buffer.from([0x89, 0x50, 0, 1]));
  write('Plain.cs', numbered('p', 3));
  const base = commit('base');

  write('My Forms/Über uns.Designer.cs', numbered('a', 5).replace('// a 3', '// changed'));
  git('mv', 'Old.Designer.cs', 'New name.Designer.cs');
  write('New name.Designer.cs', numbered('renamed', 20).replace('// renamed 7', '// changed'));
  fs.rmSync(path.join(workspace, 'Gone.Designer.cs'));
  write(QUOTED, numbered('q', 4));
  write('Page.razor', numbered('r', 4));
  write('View.CSHTML', numbered('v', 4));
  write('Added.Designer.cs', numbered('new', 2));
  write('Crlf.cs', 'one\r\ntwo\r\nthree\r\n');
  write('Legacy.cs', Buffer.from('// caf\xe9\n// cr\xe8me\n', 'latin1'));
  write('Wide.cs', utf16('// one\r\n// two\r\n// three\r\n'));
  write('image.png', Buffer.from([0x89, 0x50, 0, 2]));
  write('Plain.cs', numbered('p', 4));
  return { base, head: commit('head') };
}

/** Checks the patch a run of resolveDiffArgs wrote for binarySourcesRepository. */
function assertBinarySourcesRead(result, base) {
  const file = path.join(tmp, 'codecharter.diff');
  assert.deepEqual(result, ['--diff', file]);
  assert.deepEqual(failures, []);
  const bytes = fs.readFileSync(file);
  const patch = bytes.toString('utf8');

  // git quotes a non-ASCII name with octal escapes and ends one holding a space with a TAB.
  const quoted = process.platform === 'win32' ? 'b/Plain name.Designer.cs' : '"b/Say \\"hi\\".Designer.cs"';
  assert.deepEqual(addedLines(patch), {
    'b/Added.Designer.cs': [1, 2],
    'b/Crlf.cs': [3],
    'b/Legacy.cs': [2],
    '"b/My Forms/\\303\\234ber uns.Designer.cs"': [3],
    'b/New name.Designer.cs': [7],
    'b/Page.razor': [4],
    'b/Plain.cs': [4],
    [quoted]: [4],
    'b/View.CSHTML': [4],
  });
  assert.match(sectionFor(patch, 'New name'), /^rename from Old\.Designer\.cs$/m);
  assert.match(sectionFor(patch, 'Wide.cs'), /^Binary files a\/Wide\.cs and b\/Wide\.cs differ$/m);
  assert.match(sectionFor(patch, 'image.png'), /^Binary files a\/image\.png and b\/image\.png differ$/m);
  assert.match(sectionFor(patch, 'Gone'), /^Binary files a\/Gone\.Designer\.cs and \/dev\/null differ$/m);
  assert.ok(!patch.includes('\0'));
  assert.ok(bytes.includes(Buffer.from('+// cr\xe8me\n', 'latin1')), "git's bytes are kept");
  assert.ok(bytes.includes(Buffer.from('+three\r\n')), 'line breaks are kept');

  // git itself takes the sections with text for a patch of the base.
  git('checkout', '-q', '--force', base);
  const skipped = ['Wide.cs', 'image.png', 'Gone.Designer.cs'].map((name) => `--exclude=${name}`);
  git('apply', '--check', '--cached', '--whitespace=nowarn', ...skipped, file);
}

test('resolveDiffArgs: an explicit range shows changed source files git calls binary as text', async () => {
  const { base, head } = binarySourcesRepository();
  const calls = recordRealGit();
  const result = await resolveDiffArgs(`${base}..${head}`, workspace, tmp);
  assert.deepEqual(
    calls.map((args) => args.slice(0, 2)),
    [
      ['diff', '--unified=0'],
      ['diff', '--numstat'],
      ['diff', '--text'],
    ]
  );
  const asked = calls[2].slice(calls[2].indexOf('--') + 1);
  assert.ok(asked.includes(':(top,literal)Old.Designer.cs'), 'both sides of a rename are asked for');
  assert.ok(asked.every((spec) => !spec.endsWith('image.png') && !spec.endsWith('Plain.cs')));
  assertBinarySourcesRead(result, base);
});

test('resolveDiffArgs: "true" shows changed source files git calls binary as text', async () => {
  const { base, head } = binarySourcesRepository();
  github.context.eventName = 'push';
  github.context.payload = { before: base };
  github.context.sha = head;
  assertBinarySourcesRead(await resolveDiffArgs('true', workspace, tmp), base);
});

test('resolveDiffArgs: binary files that are no source cause no second git call', async () => {
  initRepository();
  write('.gitattributes', '*.Designer.cs -diff\n');
  write('image.png', Buffer.from([0, 1]));
  write('Gone.Designer.cs', 'a\n');
  write('Kept.cs', 'a\n');
  const base = commit('base');
  write('image.png', Buffer.from([0, 2]));
  fs.rmSync(path.join(workspace, 'Gone.Designer.cs'));
  write('Kept.cs', 'Binary files a/x.cs and b/x.cs differ\n');
  const head = commit('head');
  const calls = recordRealGit();
  await resolveDiffArgs(`${base}..${head}`, workspace, tmp);
  assert.deepEqual(calls, [['diff', '--unified=0', `${base}..${head}`]]);
  assert.match(fs.readFileSync(path.join(tmp, 'codecharter.diff'), 'utf8'), /^Binary files a\/image\.png/m);
});

test('resolveDiffArgs: a symlink that became a binary source file is read as the new file', async (t) => {
  if (process.platform === 'win32') return t.skip('symlinks need a privilege on Windows');
  initRepository();
  write('.gitattributes', '*.Designer.cs -diff\n');
  write('Target.txt', 'x\n');
  fs.symlinkSync('Target.txt', path.join(workspace, 'Link.Designer.cs'));
  const base = commit('base');
  fs.rmSync(path.join(workspace, 'Link.Designer.cs'));
  write('Link.Designer.cs', 'a\nb\n');
  const head = commit('head');
  await resolveDiffArgs(`${base}..${head}`, workspace, tmp);
  const patch = fs.readFileSync(path.join(tmp, 'codecharter.diff'), 'utf8');
  assert.deepEqual(addedLines(patch), { 'b/Link.Designer.cs': [1, 2] });
  assert.match(patch, /^deleted file mode 120000$/m);
  assert.match(patch, /^-Target\.txt$/m);
});

/** Answers the three diff calls from the given outputs and records them. */
function answerDiffs({ patch, numstat = '', codes = {} }) {
  const calls = [];
  exec.exec = async (cmd, args, opts) => {
    const kind = args.includes('--numstat') ? 'numstat' : args.includes('--text') ? 'text' : 'patch';
    calls.push({ kind, args });
    opts.listeners.stdout(Buffer.from({ patch, numstat, text: '' }[kind]));
    return codes[kind] ?? 0;
  };
  return calls;
}

const BINARY_PATCH = 'diff --git a/A.cs b/A.cs\nindex 1..2 100644\nBinary files a/A.cs and b/A.cs differ\n';

for (const failing of ['numstat', 'text']) {
  test(`resolveDiffArgs: a failing ${failing} call for binary sources fails like the first diff`, async () => {
    answerDiffs({ patch: BINARY_PATCH, numstat: '-\t-\tA.cs\0', codes: { [failing]: 128 } });
    assert.equal(await resolveDiffArgs('a..b', workspace, tmp), null);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /Could not compute the diff.*`persist-credentials: false`/);
    assert.equal(fs.existsSync(path.join(tmp, 'codecharter.diff')), false);
  });
}

test('resolveDiffArgs: without a binary source in numstat no text diff of everything runs', async () => {
  const calls = answerDiffs({ patch: BINARY_PATCH, numstat: '1\t0\tB.cs\0-\t-\timage.png\0' });
  await resolveDiffArgs('a..b', workspace, tmp);
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['patch', 'numstat']
  );
  assert.equal(fs.readFileSync(path.join(tmp, 'codecharter.diff'), 'utf8'), BINARY_PATCH);
});

test('resolveDiffArgs: many binary sources are asked for in batches that keep a rename together', async () => {
  const name = (i) => `${'d'.repeat(200)}/${i}.cs`;
  const numstat = [
    // A renamed text file: its two path fields are not records.
    '1\t1\t\0-\t-\told.cs\0b.cs\0',
    ...Array.from({ length: 100 }, (_, i) => `-\t-\t\0${name(`old${i}`)}\0${name(`new${i}`)}\0`),
  ].join('');
  const calls = answerDiffs({ patch: BINARY_PATCH, numstat });
  await resolveDiffArgs('a..b', workspace, tmp);
  const batches = calls.filter((c) => c.kind === 'text').map((c) => c.args.slice(c.args.indexOf('--') + 1));
  assert.ok(batches.length > 1);
  for (const batch of batches) {
    assert.ok(batch.join('   ').length <= 16000);
    assert.equal(batch.length % 2, 0);
    for (let i = 0; i < batch.length; i += 2) assert.equal(batch[i].replace('/old', '/new'), batch[i + 1]);
  }
  assert.deepEqual(
    batches.flat(),
    Array.from({ length: 100 }, (_, i) => [name(`old${i}`), name(`new${i}`)])
      .flat()
      .map((p) => `:(top,literal)${p}`)
  );
});

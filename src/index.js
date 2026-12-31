import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { core, exec, io, tc, cache, github, clock, HttpClient } from './deps.js';

const MAX_COMMENT_ROWS = 100;

/**
 * Character budget for an assembled report. GitHub rejects an issue comment
 * above 65536 characters and a check-run summary above 65535; the budget stays
 * well below both so the marker line, and anything the portal wraps around the
 * body, still fit.
 */
const MAX_COMMENT_CHARS = 60000;

/** The CLI exit code of an analyze run whose `.codecharter` config is invalid. */
const CLI_EXIT_CONFIG_INVALID = 10;

/** Placeholder for a table cell whose number the report does not carry. */
const EM_DASH = '—';

/** Placeholder for a percent the report carries as null (nothing was measured). Never 0 or 100. */
const NO_PERCENT = '–';

/** The human wording of each `summary.noDataReason` the CLI can write. */
const NO_DATA_REASONS = {
  noCoverageFiles: 'the test run wrote no coverage files',
  testProjectFailed: 'a test project failed, so no complete coverage run exists',
  crossCheckFailed: 'a changed file has no coverage data in the selected test projects',
  noMeasurableLines: 'the run found no measurable lines',
};

/**
 * Escapes a value for a Markdown table cell. Line breaks collapse to spaces
 * first — a newline ends the row, and everything after it would be rendered as
 * free-form Markdown in a comment posted under the action's identity, which is
 * enough to forge rows or a verdict. Backslashes go before pipes so a value
 * containing a backslash cannot break the cell (or double-escape).
 */
function escapeCell(value) {
  return escapeInline(value);
}

/**
 * Makes report- or log-derived text render literally inside one line of a
 * comment or check summary. Line breaks collapse to spaces (no forged rows,
 * headings or verdicts). Every character with an inline Markdown or HTML
 * meaning is backslash-escaped, so a .NET exception message with backticks
 * (List`1) does not open a code span, `<T>` is not swallowed as an HTML tag
 * and identifiers keep their underscores. An `@name` mention gets a zero-width
 * space after the `@`, so text from a fork's project names or rule files can
 * never ping anyone under the action's identity. Pipes are escaped too, so the
 * result is safe in a table cell.
 */
function escapeInline(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>#|~&]/g, '\\$&')
    .replace(/(^|[^A-Za-z0-9_])@(?=[A-Za-z0-9])/g, '$1@​');
}

/**
 * Hidden marker that lets the action find and update its own comment instead of
 * posting a new one each run. It embeds a hash of a discriminator so that
 * several CodeCharter steps in the same PR (different workflows/jobs/solutions, or
 * an explicit comment-key) each keep their own comment and never overwrite each
 * other's.
 */
function commentMarker(discriminator) {
  const tag = crypto
    .createHash('sha1')
    .update(discriminator || 'default')
    .digest('hex')
    .slice(0, 12);
  return `<!-- codecharter-analysis:${tag} -->`;
}

// Platforms the portal can serve. process.platform/arch is mapped onto these;
// anything else is an explicit, friendly failure rather than a stray 4xx.
const PLATFORMS = {
  'win32:x64': 'win-x64',
  'linux:x64': 'linux-x64',
  'darwin:x64': 'osx-x64',
  'darwin:arm64': 'osx-arm64',
};

/** Resolves the portal platform token for the current runner. */
function resolvePlatform() {
  const key = `${process.platform}:${process.arch}`;
  const platform = PLATFORMS[key];
  if (!platform) {
    throw new Error(
      `CodeCharter CLI is not available for ${process.platform}/${process.arch}. ` +
        `Supported: ${Object.values(PLATFORMS).join(', ')}.`
    );
  }
  return platform;
}

/**
 * Downloads the CLI archive, returning its path and the SHA-256 the portal
 * advertised (or null). Maps the portal's auth/subscription status codes onto
 * actionable messages. Only the API key authenticates the request.
 */
async function downloadArchive(url, apiKey, destDir, isWindows) {
  const http = new HttpClient('codecharter-action');
  const res = await http.get(url, { Authorization: `Bearer ${apiKey}` });
  const status = res.message.statusCode || 0;

  if (status === 401) {
    await res.readBody();
    throw new Error(
      'API key was rejected. Generate a new one in the portal under API Keys and update the CODECHARTER_API_KEY secret.'
    );
  }
  if (status === 402) {
    await res.readBody();
    throw new Error('CodeCharter subscription is not active. Renew it in the portal.');
  }
  if (status === 404) {
    await res.readBody();
    throw new Error(`No CodeCharter CLI release matched the requested platform and version (HTTP 404): ${url}`);
  }
  if (status >= 400) {
    const body = (await res.readBody()).trim();
    throw new Error(`CLI download failed with HTTP ${status}.${body ? ' ' + body : ''}`);
  }

  const archive = path.join(destDir, isWindows ? 'codecharter.zip' : 'codecharter.tar.gz');
  await pipeline(res.message, fs.createWriteStream(archive));

  const headerSha = res.message.headers['x-codecharter-sha256'] || res.message.headers['x-codeguard-sha256'];
  const expectedSha = Array.isArray(headerSha) ? headerSha[0] : headerSha;
  return { archive, expectedSha: expectedSha ? expectedSha.toLowerCase() : null };
}

/** Throws if the archive's SHA-256 does not match the portal-supplied digest. */
async function verifySha(archive, expectedSha) {
  if (!expectedSha) {
    return;
  }
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(archive), hash);
  const actual = hash.digest('hex');
  if (actual !== expectedSha) {
    throw new Error(`SHA-256 mismatch - downloaded archive is corrupt. expected=${expectedSha} actual=${actual}`);
  }
}

/** Recursively finds the codecharter executable inside an extracted directory. */
function findExecutable(root, isWindows) {
  const names = isWindows
    ? new Set(['codecharter.exe', 'codeguard.exe', 'CodeCharter.Cli.exe', 'CodeGuard.Cli.exe'])
    : new Set(['codecharter', 'codeguard', 'CodeCharter.Cli', 'CodeGuard.Cli']);
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (names.has(entry.name)) {
        return full;
      }
    }
  }
  return null;
}

/**
 * Marker file written last into a CLI copy in the tool cache. Its presence
 * means the copy is complete: an extraction that crashed half-way, or one an
 * older action version did in place, has no marker and is never run.
 */
const CLI_COMPLETE_MARKER = '.codecharter-complete';

/**
 * Waits between publish attempts, in milliseconds: one more attempt than
 * entries is made before the run falls back to its own staging copy.
 */
const PUBLISH_BACKOFF_MS = [250, 1000, 2000];

/** Rename errors of a lock that is likely to clear by itself. */
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Restarts a folder's age (its mtime) at now; best-effort. */
function touchFolder(dir) {
  try {
    const now = new Date();
    fs.utimesSync(dir, now, now);
  } catch (err) {
    core.debug(`Could not touch ${dir}: ${err instanceof Error ? err.message : err}`);
  }
}

/** Returns the executable of a complete (marker-carrying) CLI copy, or null. */
function completeExecutable(dir, isWindows) {
  if (!fs.existsSync(path.join(dir, CLI_COMPLETE_MARKER))) return null;
  return findExecutable(dir, isWindows);
}

/** A unique sibling path of `dir`, on the same volume so a rename is atomic. */
function siblingPath(dir, label) {
  return `${dir}.${label}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

/** Renames a directory; returns the error code (or message) on failure, null on success. */
function tryRename(from, to) {
  try {
    fs.renameSync(from, to);
    return null;
  } catch (err) {
    core.debug(`Could not rename ${from} to ${to}: ${err instanceof Error ? err.message : err}`);
    return (err && err.code) || (err instanceof Error ? err.message : String(err));
  }
}

/** Leftover staging/stale copies younger than this may still be extracting or running. */
const LEFTOVER_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** Whether a process with this id runs on this machine (EPERM: it runs, as another user). */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Removes the staging and moved-aside copies of this version that jobs left
 * behind when they were killed mid-install or could not delete them. Only a
 * folder older than LEFTOVER_MIN_AGE_MS whose creating process no longer runs
 * is removed, never `keep` (this run's own copy); a folder that cannot be
 * removed (a job still runs from it) is left alone. Best-effort, never fails.
 */
async function removeLeftoverCopies(cliDir, keep, now = Date.now()) {
  const parent = path.dirname(cliDir);
  const prefix = `${path.basename(cliDir)}.`;
  const pattern = /^(?:staging|stale)-(\d+)-[0-9a-f]+$/;
  let names;
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const match = pattern.exec(name.slice(prefix.length));
    const full = path.join(parent, name);
    if (!match || full === keep) continue;
    try {
      if (now - fs.statSync(full).mtimeMs < LEFTOVER_MIN_AGE_MS) continue;
      if (processAlive(Number(match[1]))) continue;
      await io.rmRF(full);
      core.debug(`Removed the leftover CLI copy ${full}.`);
    } catch (err) {
      core.debug(`Kept the leftover CLI copy ${full}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/**
 * Moves a complete staging copy into the versioned tool-cache directory with
 * one atomic rename, so a concurrent job never sees a half-written version and
 * a copy another job is running from is never rewritten. Several self-hosted
 * runners can share one tool cache:
 *   - when another job published the same version first, its copy is used and
 *     the staging copy is discarded;
 *   - an unmarked leftover at the target (half-extracted, or installed in place
 *     by an older action version) is moved aside and replaced;
 *   - when the copy cannot be published (the leftover cannot be moved because
 *     a job runs from it, or the rename itself keeps failing), this job runs
 *     from its own staging copy and the warning names the error.
 * Afterwards, leftover copies of killed jobs are removed (removeLeftoverCopies).
 * Returns the executable to run.
 */
async function publishCli(stagingDir, cliDir, isWindows) {
  const exe = await publishOrKeep(stagingDir, cliDir, isWindows);
  await removeLeftoverCopies(cliDir, stagingDir);
  return exe;
}

async function publishOrKeep(stagingDir, cliDir, isWindows) {
  let failure;
  let blocked = false;
  for (let attempt = 0; ; attempt++) {
    failure = tryRename(stagingDir, cliDir);
    if (!failure) return findExecutable(cliDir, isWindows);

    const winner = completeExecutable(cliDir, isWindows);
    if (winner) {
      core.info('Another job installed this CodeCharter CLI version first; using its copy.');
      await io.rmRF(stagingDir);
      return winner;
    }

    const inTheWay = fs.existsSync(cliDir);
    if (inTheWay) {
      const aside = siblingPath(cliDir, 'stale');
      const asideFailure = tryRename(cliDir, aside);
      if (asideFailure && fs.existsSync(cliDir)) {
        failure = asideFailure;
        blocked = true;
        break;
      }
      // Never deleted here: on Linux and macOS the rename succeeds even while a
      // job (an older action version, which installs in place) still runs from
      // the copy, and deleting it would pull the CLI out from under that job.
      // Its age restarts now, so removeLeftoverCopies takes it after a day.
      if (!asideFailure) touchFolder(aside);
    }

    if (attempt >= PUBLISH_BACKOFF_MS.length) break;
    // A lock on a fresh copy (a virus scanner or indexer opening the new DLLs)
    // clears within moments: wait before retrying, instead of failing three
    // times in a row on the same lock.
    if (!inTheWay && TRANSIENT_RENAME_ERRORS.has(failure)) await clock.sleep(PUBLISH_BACKOFF_MS[attempt]);
  }

  const cause = blocked
    ? `The tool cache holds a CodeCharter CLI copy without a completion marker at ${cliDir} that cannot be ` +
      `moved aside (${failure}), most likely because a job is still running from it.`
    : `This run's CodeCharter CLI copy could not be moved into the tool cache at ${cliDir} (${failure}).`;
  const remedy = blocked
    ? 'What to do: delete that folder once no job uses it, so later runs share one copy again.'
    : 'What to do: check that the tool cache folder is writable and not held by a virus scanner or indexer.';
  core.warning(
    `${cause} This run uses its own copy at ${stagingDir} instead, which does not affect the analysis. ${remedy}`
  );
  return findExecutable(stagingDir, isWindows);
}

/**
 * Walks the workspace for project files when no `solution` input is given.
 * Returns workspace-relative paths, ordered shallowest-directory-first then
 * alphabetically, so the choice is deterministic regardless of filesystem
 * order. Solution files (.sln/.slnx) take precedence; .csproj is only
 * collected as a fallback when no solution file exists. Build and VCS
 * directories are skipped.
 */
function discoverSolutions(workspace) {
  const skip = new Set(['node_modules', 'bin', 'obj', '.git']);
  const solutions = [];
  const projects = [];
  const stack = [workspace];
  while (stack.length > 0) {
    const dir = stack.pop();
    // An unreadable directory (permissions, a broken symlinked mount) must not
    // abort the whole walk - skip it so a valid candidate elsewhere is still
    // found. Symlinked directories are reported as non-directories by Dirent,
    // so they are never descended and cannot cause an infinite loop.
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) stack.push(full);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      const rel = path.relative(workspace, full);
      if (ext === '.sln' || ext === '.slnx') solutions.push(rel);
      else if (ext === '.csproj') projects.push(rel);
    }
  }
  const byDepthThenName = (a, b) => {
    const depth = a.split(path.sep).length - b.split(path.sep).length;
    return depth !== 0 ? depth : a.localeCompare(b);
  };
  const chosen = solutions.length > 0 ? solutions : projects;
  return chosen.sort(byDepthThenName);
}

/**
 * Locates `.codecharter/config.yml`, with a legacy `.codeguard/config.yml`
 * fallback matching the CLI's dual-read so a repository configured before the
 * rename is still detected. Returns null when neither exists or is readable.
 */
function findConfigYml(workspace) {
  const configPath = ['.codecharter', '.codeguard']
    .map((dir) => path.join(workspace, dir, 'config.yml'))
    .find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
  if (!configPath) return null;
  try {
    return fs.readFileSync(configPath, 'utf8');
  } catch {
    // Unreadable config must not crash the run; treat it as absent so the
    // existing warning path still applies rather than masking a real gap.
    return null;
  }
}

/**
 * Returns true when `.codecharter/config.yml` declares a non-empty block- or
 * flow-list under the given top-level key (`profiles` or `rules`). We probe
 * the file directly (no YAML dependency) only to decide whether the "no rules
 * configured" warning would be a false alarm; a lenient scan is enough because
 * profile slugs and rule directory paths contain no `#` or `[`.
 */
function hasConfiguredListKey(workspace, key) {
  const text = findConfigYml(workspace);
  if (text === null) return false;

  const lines = text.split(/\r?\n/);
  const keyPattern = new RegExp(`^${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    // Strip trailing comments; a top-level key sits at column 0.
    const match = keyPattern.exec(lines[i].replace(/#.*$/, ''));
    if (!match) continue;

    const inline = match[1].trim();
    // Flow list on the same line: `profiles: [codecharter/csharp-all@latest]`.
    if (inline.startsWith('[')) return /\[\s*[^\s\]]/.test(inline);
    // Any other non-empty scalar after the key counts as configured.
    if (inline.length > 0) return true;

    // Block list: the first indented `- <item>` before the next top-level key.
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].replace(/#.*$/, '');
      if (next.trim().length === 0) continue;
      // A new column-0 key that is not a list item ends the block.
      if (/^\S/.test(next) && !next.trimStart().startsWith('-')) break;
      if (/^\s*-\s+\S/.test(next)) return true;
    }
    return false;
  }
  return false;
}

/**
 * Returns true when the repository declares at least one platform profile in
 * `.codecharter/config.yml` (a non-empty `profiles:` block- or flow-list).
 * Those profiles are one of the CLI's rule sources, resolved from the portal —
 * independent of a local `rules/` directory or the `rules:` config key.
 */
function hasConfiguredProfiles(workspace) {
  return hasConfiguredListKey(workspace, 'profiles');
}

/**
 * Returns true when the repository declares at least one rules directory
 * under `rules:` in `.codecharter/config.yml` (CLI >= 1.6.4). Those
 * directories are resolved by the CLI itself, relative to the repository
 * root — independent of the action's own `rules` input and of a local
 * `rules/` directory that is not declared this way.
 */
function hasConfiguredRulesKey(workspace) {
  return hasConfiguredListKey(workspace, 'rules');
}

/** Runs a silent git command and captures its stdout; never throws on a non-zero exit. */
async function gitCapture(args) {
  let out = '';
  const code = await exec.exec('git', args, {
    ignoreReturnCode: true,
    silent: true,
    listeners: {
      stdout: (d) => {
        out += d.toString();
      },
    },
  });
  return { code, out: out.trim() };
}

/** The id of the checked-out commit, or '' when the workspace has none that can be read. */
async function checkedOutCommit(workspace) {
  try {
    const head = await gitCapture(['-C', workspace, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    return head.code === 0 ? head.out : '';
  } catch (err) {
    // No git on the runner: actions/checkout then downloads the files without a repository.
    core.debug(`Could not read the checked-out commit: ${err}`);
    return '';
  }
}

/**
 * The two commits a report names. `headSha` is where its check run belongs: the
 * pull request head, otherwise the event's commit. `linkSha` is what its file
 * links point at: line numbers are those of the files on disk, so it is the
 * checked-out commit (on a merge checkout the head has the same code on other
 * lines when the base branch moved), and `headSha` when that cannot be read.
 */
async function reportShas(workspace) {
  const headSha = github.context.payload.pull_request?.head?.sha || github.context.sha;
  return { headSha, linkSha: (await checkedOutCommit(workspace)) || headSha };
}

/** `before` of a push that has no previous tip: a new branch, or a missing value. */
const ZERO_SHA = /^0+$/;

/** A full object id as a commit object writes it: SHA-1 or SHA-256. */
const OBJECT_ID = '(?:[0-9a-f]{40}|[0-9a-f]{64})';

/**
 * A parent line as git reads it: a full id, directly after the `tree` line or
 * another such line. git takes no `parent` line from anywhere else, and only an
 * id may reach the git commands that use it.
 */
const PARENT_LINE = new RegExp(`(?<=^tree ${OBJECT_ID}\\n(?:parent ${OBJECT_ID}\\n)*)parent (${OBJECT_ID})\\n`, 'g');

/** The parent ids of a commit object as `git cat-file -p` prints it. */
function commitParents(commit) {
  return Array.from(commit.matchAll(PARENT_LINE), (match) => match[1]);
}

/** Why a pull request has no range when the checked-out commit cannot be read. */
function unreadableCheckoutMessage(workspace, prHead) {
  return (
    'Cannot tell which lines this pull request changed: the checked-out commit (HEAD) in ' +
    `${workspace} cannot be read, so it cannot be compared with the pull request head ${prHead}. ` +
    'What to do: run actions/checkout into the workspace before this action.'
  );
}

/**
 * Why a pull request has no range when the checkout is neither its head nor a
 * merge of its head: the files on disk are not the ones the pull request's line
 * numbers belong to.
 */
function foreignCheckoutMessage(checkedOut, prHead) {
  const message =
    `Cannot tell which lines this pull request changed: the checked-out commit ${checkedOut} is neither the ` +
    `pull request head ${prHead} nor a merge commit with that head as its second parent, so the line numbers of ` +
    'the pull request would not match the files in the checkout.';
  if (github.context.eventName === 'pull_request_target') {
    return (
      `${message} A \`pull_request_target\` workflow checks out the default branch by default. What to do: run ` +
      'this action on the `pull_request` event. Checking out the pull request head here instead runs its code ' +
      "with this workflow's secrets."
    );
  }
  return (
    `${message} What to do: keep the default checkout of actions/checkout, or check out the head with ` +
    '`ref: ${{ github.event.pull_request.head.sha }}`. On a `closed` run after a squash or rebase merge the ' +
    'checkout does not hold the pull request: run on `push` instead of `closed`. If an earlier step committed on ' +
    'top of the checkout, run this action before that step, or set `diff: <base>...HEAD`, where `<base>` is the ' +
    'base branch in the checkout (such as `origin/main` with `fetch-depth: 0`). If the pull request got new ' +
    'commits after this run started, the run for those commits gates them.'
  );
}

/**
 * The range of a pull request whose checkout is not its head. The only other
 * checkout with usable line numbers is a merge of that head (the default of
 * actions/checkout on `pull_request`): what it changes against its first parent
 * is the pull request, numbered like the files on disk. The parents come from
 * the commit object, which lists them in a shallow checkout too.
 */
async function resolveMergeCommitRange(workspace, checkedOut, prHead) {
  const commit = await gitCapture(['-C', workspace, 'cat-file', '-p', checkedOut]);
  if (commit.code !== 0) return { failed: unreadableCheckoutMessage(workspace, prHead) };
  const parents = commitParents(commit.out);
  if (parents.length !== 2 || parents[1] !== prHead) {
    return { failed: foreignCheckoutMessage(checkedOut, prHead) };
  }
  const range = { base: parents[0], head: checkedOut, mergeCommit: true };
  // merge-base honors the shallow boundary, as the CLI's own diff will: a first
  // parent that is merely present (fetched on its own) does not connect.
  const mb = await gitCapture(['-C', workspace, 'merge-base', range.base, checkedOut]);
  // A first parent that connects is the merge base itself.
  if (mb.code === 0) return range;
  // Analyze mode only needs the first parent's tree. A commit that is already
  // there is left alone, as a --depth=1 fetch would cut off its history.
  const present = await gitCapture(['-C', workspace, 'cat-file', '-e', `${range.base}^{commit}`]);
  if (present.code !== 0) await fetchBestEffort(workspace, range.base);
  return { ...range, unconnected: true };
}

/**
 * The range of a pull request, chosen by what is checked out, so that its line
 * numbers are those of the files in the checkout: merge-base..head on the head
 * itself, first parent..HEAD on a merge commit of the head. Any other checkout,
 * or one that cannot be read, is `{ failed }` with the reason.
 */
async function resolvePullRequestRange(workspace, pr) {
  const base = pr.base?.sha;
  const head = pr.head?.sha;
  const checkedOut = await checkedOutCommit(workspace);
  if (!checkedOut) return { failed: unreadableCheckoutMessage(workspace, head) };
  if (checkedOut !== head) return resolveMergeCommitRange(workspace, checkedOut, head);

  await fetchBestEffort(workspace, base);
  const mb = await gitCapture(['-C', workspace, 'merge-base', base, head]);
  if (mb.code === 0 && mb.out) return { base: mb.out, head };
  // Analyze mode diffs the base tip directly; `unconnected` lets coverage mode
  // refuse a range the CLI cannot resolve.
  return { base, head, unconnected: true };
}

/**
 * Determines the commits `diff: true` compares for the triggering event. This is
 * the single place both modes take their base and head from:
 *   - pull_request (any event with a pull request): depends on the checked-out
 *     commit, see resolvePullRequestRange. On the pull request head it is the
 *     PR's base and head, with the base replaced by their merge-base when it is
 *     reachable (GitHub's "Files changed"); on a merge commit of that head it is
 *     the first parent and the merge commit; otherwise there is no range and the
 *     step fails.
 *   - push: the merge-base of `before` and the pushed sha, against the sha. On a
 *     fast-forward push that merge-base is `before` itself; after a force push it
 *     is the common ancestor, so the dropped commits are not counted as changes.
 *     When no such range can be determined - `before` empty or the all-zero SHA
 *     (a newly created branch), `before` not a commit in the checkout, or no
 *     merge-base between the two (rewritten history the checkout cannot
 *     connect, or a shallow checkout) - the pushed commit against its parent
 *     (`sha~1..sha`), with a warning for the last two cases. Tips are never
 *     compared directly on a push.
 * A push range therefore always starts at an ancestor of the head, which is
 * exactly what the CLI makes of a two-dot range (it diffs from the merge-base),
 * so analyze mode (which diffs on the runner) and coverage mode (which hands the
 * CLI the range) gate the same lines. A pull request range whose base is not
 * connected to its head in the checkout (a shallow one) is marked
 * `unconnected`: analyze mode diffs the two commits directly, while coverage
 * mode fails up front because the CLI cannot resolve that range.
 * Returns `{ base, head }`, `{ skipped }` with the reason no range exists (the
 * caller warns and falls back to the whole solution), or `{ failed }` with the
 * reason a pull request's range cannot be trusted (the caller fails the step).
 */
async function resolveEventRange(workspace) {
  const pr = github.context.payload.pull_request;
  if (pr) return resolvePullRequestRange(workspace, pr);
  if (github.context.eventName !== 'push') {
    return {
      skipped: `only pull_request and push events have changed lines to compare, and this is a \`${
        github.context.eventName || 'unknown'
      }\` event`,
    };
  }

  const head = github.context.sha;
  const before = String(github.context.payload.before || '').trim();
  let missing; // why the pushed range is unusable, for the skip reason
  let warning = ''; // said when the parent stands in for an unusable range
  if (!before) {
    missing = '`before` is empty';
  } else if (ZERO_SHA.test(before)) {
    missing = '`before` is the all-zero SHA';
  } else {
    await fetchBestEffort(workspace, before);
    const reachable = await gitCapture(['-C', workspace, 'cat-file', '-e', `${before}^{commit}`]);
    if (reachable.code !== 0) {
      missing = `\`before\` ${before} is not a commit in the checkout`;
      warning =
        `The push's previous tip ${before} is not a commit in the checkout: the push rewrote history, or the ` +
        'checkout does not contain it.';
    } else {
      const mb = await gitCapture(['-C', workspace, 'merge-base', before, head]);
      if (mb.code === 0 && mb.out) return { base: mb.out, head };
      missing = `\`before\` ${before} has no merge base with ${head} in the checkout`;
      warning =
        `The push's previous tip ${before} has no merge base with ${head} in the checkout: the push rewrote ` +
        'history, or the checkout is shallow (use actions/checkout with fetch-depth: 0 to gate the whole ' +
        'pushed range).';
    }
  }

  // The parent is an ancestor of head by definition, so no merge-base step.
  const parent = await gitCapture(['-C', workspace, 'rev-parse', '--verify', '--quiet', `${head}~1^{commit}`]);
  if (parent.code === 0 && parent.out) {
    if (warning) core.warning(`${warning} Comparing ${head} with its parent instead.`);
    return { base: parent.out, head };
  }
  return {
    skipped:
      `the pushed range is unusable (${missing}) and commit ${head} has no parent in the checkout: it is a ` +
      'root commit, or the checkout is too shallow (use actions/checkout with fetch-depth: 0)',
  };
}

/**
 * Makes a commit available best-effort. Only a checkout that is already shallow
 * is fetched with `--depth=1`: in a full clone that depth would graft the
 * fetched commit as a parentless root, make the repository shallow and break
 * every merge-base through it, so a full clone fetches the commit with its
 * history instead.
 */
async function fetchBestEffort(workspace, sha) {
  const shallow = await gitCapture(['-C', workspace, 'rev-parse', '--is-shallow-repository']);
  const depth = shallow.code === 0 && shallow.out === 'true' ? ['--depth=1'] : [];
  await exec.exec('git', ['-C', workspace, 'fetch', '--no-tags', ...depth, 'origin', sha], {
    ignoreReturnCode: true,
    silent: true,
  });
}

/** The C# and Razor sources the CLI reports findings in. */
const SOURCE_SUFFIX = /\.(?:cs|razor|cshtml)$/i;

/**
 * git's line for a binary file whose new side is such a source. The new side
 * ends the line, quoted or not; a deleted file's new side is /dev/null.
 */
const BINARY_SOURCE_LINE = /^Binary files .*\.(?:cs|razor|cshtml)"? differ$/i;

/** More context than any file has lines, so a `--text` section shows the whole new file. */
const WHOLE_FILE_CONTEXT = '--unified=1000000000';

/** Well below the longest command line Windows takes. */
const MAX_PATHSPEC_CHARS = 16000;

/** Runs a silent git command and returns its exit code and its output as raw bytes. */
async function gitBytes(args) {
  const chunks = [];
  const code = await exec.exec('git', args, {
    ignoreReturnCode: true,
    silent: true,
    listeners: {
      stdout: (d) => {
        chunks.push(d);
      },
    },
  });
  return { code, bytes: Buffer.concat(chunks) };
}

/** Splits a patch before every `diff --git` line; the parts joined are the patch. */
function patchSections(patch) {
  return patch.split(/(?<=\n)(?=diff --git )/);
}

function sectionHeader(section) {
  return section.slice(0, section.indexOf('\n'));
}

function isBinarySourceSection(section) {
  return section.split('\n').some((line) => BINARY_SOURCE_LINE.test(line));
}

/**
 * Whether a `--text` section shows lines the CLI can number. A NUL on the new
 * side means UTF-16 or UTF-32: git ends a line at every LF byte, which can sit
 * inside a character there, so such a file stays binary.
 */
function isReadableTextSection(section) {
  return !section
    .split('\n')
    .some((line) => line.startsWith('Binary files ') || (/^[+ ]/.test(line) && line.includes('\0')));
}

/**
 * The pathspecs naming the binary source files of a `git diff --numstat -z`
 * output, from the repository root and literally, in batches that fit a command
 * line. A rename keeps both paths in one batch, so git pairs them again.
 */
function binarySourceBatches(numstat) {
  const fields = numstat.split('\0');
  const batches = [];
  let length = Infinity;
  // The output ends with a NUL, so the last field is empty.
  for (let i = 0; i < fields.length - 1; i++) {
    const [added, deleted, ...name] = fields[i].split('\t');
    let paths = [name.join('\t')];
    // A rename has no name in its record: the old and the new path follow it.
    if (paths[0] === '') {
      paths = [fields[i + 1], fields[i + 2]];
      i += 2;
    }
    if (added !== '-' || deleted !== '-' || !SOURCE_SUFFIX.test(paths.at(-1))) continue;
    const pathspecs = paths.map((p) => `:(top,literal)${p}`);
    // Two quotes and a space per argument.
    const size = pathspecs.reduce((sum, p) => sum + p.length + 3, 0);
    if (length + size > MAX_PATHSPEC_CHARS) {
      batches.push([]);
      length = 0;
    }
    batches.at(-1).push(...pathspecs);
    length += size;
  }
  return batches;
}

/**
 * git prints only "Binary files differ" for a source file that an attribute
 * (`*.Designer.cs -diff`) or its content makes binary, which hides the changed
 * lines from the CLI. Such files, and only those, are diffed again with
 * `--text`, and their sections replaced, as the CLI does for its own
 * `--git-ref`. Returns the patch, or null when a git command failed.
 */
async function withBinarySourcesAsText(patch, workspace, range) {
  const sections = patchSections(patch);
  if (!sections.some(isBinarySourceSection)) return patch;

  const numstat = await gitBytes(['-C', workspace, 'diff', '--numstat', '-z', ...range]);
  if (numstat.code !== 0) return null;

  // By header line. A type change prints a deletion and then a new file under
  // one header; the new file, which comes last, is the one that counts.
  const textSections = new Map();
  for (const pathspecs of binarySourceBatches(numstat.bytes.toString('utf8'))) {
    const args = ['-C', workspace, 'diff', '--text', WHOLE_FILE_CONTEXT, ...range, '--', ...pathspecs];
    const text = await gitBytes(args);
    if (text.code !== 0) return null;
    for (const section of patchSections(text.bytes.toString('latin1'))) {
      textSections.set(sectionHeader(section), isReadableTextSection(section) ? section : '');
    }
  }

  return sections
    .map((section) => (isBinarySourceSection(section) && textSections.get(sectionHeader(section))) || section)
    .join('');
}

/**
 * Resolves the `diff` input into CLI arguments that scope the analysis to
 * changed lines. The single input is interpreted by value:
 *   - '' / 'false'        -> no diff mode (returns []).
 *   - 'true'              -> the changed lines of the triggering pull request
 *                            or push (see resolveEventRange); ignored on other
 *                            events.
 *   - an existing file    -> used as a unified diff file as-is.
 *   - a value with '..'   -> treated as a git ref range (e.g. main..HEAD).
 * The diff is always computed on the runner (git is available, ownership is
 * correct) and passed to the CLI via `--diff`, so it does not depend on the
 * CLI's working directory. Changed source files that git shows as binary are
 * included as text (see withBinarySourcesAsText). Returns an args array, or
 * null when the input is invalid or the diff could not be computed (a failure
 * is already reported).
 */
async function resolveDiffArgs(diffInput, workspace, tmp) {
  const value = (diffInput || '').trim();
  const lower = value.toLowerCase();
  if (!value || lower === 'false') return [];

  let range; // the revision arguments of every `git diff` below

  // Reserved keywords are matched before any file/range interpretation, so a
  // file literally named "true"/"false" cannot hijack the mode.
  if (lower === 'true') {
    const eventRange = await resolveEventRange(workspace);
    if (eventRange.failed) {
      core.setFailed(eventRange.failed);
      return null;
    }
    if (eventRange.skipped) {
      core.warning(`\`diff: true\` did not scope this run: ${eventRange.skipped}. Analyzing the whole solution.`);
      return [];
    }
    range = [eventRange.base, eventRange.head];
  } else {
    // An explicit value: a diff file path wins over a range interpretation, so a
    // path that contains '..' still resolves as a file rather than a git range.
    const asWorkspace = path.resolve(workspace, value);
    if (fs.existsSync(asWorkspace) && fs.statSync(asWorkspace).isFile()) {
      return ['--diff', asWorkspace];
    }
    if (value.includes('..')) {
      range = [value];
    } else {
      core.setFailed(
        `Invalid \`diff\` input "${value}". Use 'true'/'false', a git ref range (e.g. main..HEAD), ` +
          'or a path to a unified diff file.'
      );
      return null;
    }
  }

  // silent: capture the diff without echoing it (it can be large) to the log.
  const diff = await gitBytes(['-C', workspace, 'diff', '--unified=0', ...range]);
  // latin1 maps every byte to one character, so the file gets git's bytes.
  const out = diff.code === 0 ? await withBinarySourcesAsText(diff.bytes.toString('latin1'), workspace, range) : null;
  if (out === null) {
    core.setFailed(
      'Could not compute the diff for `diff` mode. Ensure the compared commits are available ' +
        '(check out enough history, e.g. `actions/checkout` with `fetch-depth: 0`). With ' +
        '`persist-credentials: false` the action cannot fetch a missing commit of a private repository.'
    );
    return null;
  }

  const diffFile = path.join(tmp, 'codecharter.diff');
  fs.writeFileSync(diffFile, out, 'latin1');
  if (!out.trim()) {
    core.warning('The resolved diff is empty; in diff mode that means nothing is analyzed.');
  }
  return ['--diff', diffFile];
}

/**
 * Checks the coverage-mode `diff` and `min-diff-coverage` inputs without
 * touching git or the network, so a configuration error fails the step before
 * the CLI is downloaded. Rejects an invalid `min-diff-coverage`, a diff file
 * (the coverage verb gates a ref range, not a file), a value that is neither
 * keyword nor range, and `min-diff-coverage` while `diff` is off (the gate it
 * asks for could never run). Returns true when the inputs are usable; otherwise
 * reports the failure and returns false.
 */
function validateCoverageDiffInputs(diffInput, minDiffInput, workspace, rangeFlags = []) {
  const minDiff = (minDiffInput || '').trim();
  if (minDiff && !isPercentInput(minDiff)) {
    core.setFailed(
      `Invalid \`min-diff-coverage\` "${minDiff}". Use a number from 0 to 100 with a dot as the decimal ` +
        'separator, e.g. `100` or `99.5`.'
    );
    return false;
  }

  const value = (diffInput || '').trim();
  const lower = value.toLowerCase();
  if (!value || lower === 'false') {
    if (rangeFlags.length) {
      core.setFailed(rangeFlagsNeedDiffMessage(rangeFlags));
      return false;
    }
    if (!minDiff) return true;
    core.setFailed(
      '`min-diff-coverage` is set, but `diff` is off, so there are no changed lines to gate. What to do: set ' +
        '`diff: true` (or a git ref range) to gate the changed lines, or remove `min-diff-coverage`.'
    );
    return false;
  }
  if (lower === 'true') return true;

  const asWorkspace = path.resolve(workspace, value);
  if (fs.existsSync(asWorkspace) && fs.statSync(asWorkspace).isFile()) {
    core.setFailed(
      `\`diff\` points at the file "${value}", but coverage mode gates a git ref range, not a diff file. ` +
        "What to do: set `diff: true` to gate the pull request's or push's changed lines, or pass a range " +
        'such as `origin/main..HEAD`.'
    );
    return false;
  }
  if (value.includes('..')) return true;
  core.setFailed(
    `Invalid \`diff\` input "${value}" for coverage mode. Use 'true'/'false' or a git ref range (e.g. origin/main..HEAD).`
  );
  return false;
}

/** True when a boolean action input is switched on ('true', any case). */
function isTrueInput(value) {
  return (value || '').trim().toLowerCase() === 'true';
}

/** The boolean coverage inputs that ride on the `--git-ref` range, keyed by their option name. */
const RANGE_FLAG_INPUTS = [
  ['affectedBy', 'affected-by'],
  ['failOnUnmeasuredProjects', 'fail-on-unmeasured-projects'],
];

/**
 * Names the coverage inputs that hand the CLI the same range as `--git-ref`
 * (`affected-by`, `fail-on-unmeasured-projects`) and are switched on.
 */
function enabledRangeFlags(options) {
  return RANGE_FLAG_INPUTS.filter(([key]) => isTrueInput(options[key])).map(([, name]) => name);
}

/**
 * Rejects a range-flag input that is neither empty nor `true`/`false` (any
 * case), so a typo such as `yes` cannot silently switch off the test
 * selection or the unmeasured-projects gate. Returns true when every value is
 * usable; otherwise fails the step and returns false.
 */
function validateRangeFlagValues(options) {
  for (const [key, name] of RANGE_FLAG_INPUTS) {
    const value = (options[key] || '').trim();
    if (value && !['true', 'false'].includes(value.toLowerCase())) {
      core.setFailed(`Invalid \`${name}\` "${value}". Use \`true\` or \`false\`.`);
      return false;
    }
  }
  return true;
}

function rangeFlagsNeedDiffMessage(flags) {
  const names = flags.map((f) => `\`${f}\``).join(' and ');
  return (
    `${names} ${flags.length > 1 ? 'need' : 'needs'} a changed-lines range, but \`diff\` is off or resolved no range. What to do: set ` +
    '`diff: true` (or a git ref range) so the CLI receives `--git-ref`, or remove the input.'
  );
}

/** Why coverage mode cannot gate a pull request range whose two commits are not connected in the checkout. */
function unconnectedRangeMessage({ base, head, mergeCommit }) {
  if (mergeCommit) {
    return (
      `Cannot gate the pull request's changed lines: the checkout holds the merge commit ${head} without the ` +
      `history back to its first parent ${base}. Coverage diff mode needs it. What to do: check out with ` +
      '`fetch-depth: 2` (or `fetch-depth: 0`) on actions/checkout.'
    );
  }
  return (
    `Cannot gate the pull request's changed lines: the merge base between base ${base} and head ${head} ` +
    'is not in the checkout. Coverage diff mode needs it. What to do: check out with `fetch-depth: 0` on ' +
    'actions/checkout.'
  );
}

/**
 * Resolves a validated coverage-mode `diff` input into the ref range the CLI
 * gates (`--git-ref`), or null after failing the step for a pull request whose
 * range cannot be trusted (see resolvePullRequestRange) or is not connected in
 * the checkout (the CLI diffs from the merge-base and would only end in a usage
 * error after the whole test run):
 *   - '' / 'false'        -> no diff gate: `{ gitRef: null, skipped: false }`.
 *   - 'true'              -> `<base>..<head>` from resolveEventRange; on an event
 *                            without a range it warns and returns
 *                            `{ gitRef: null, skipped: true }`.
 *   - a range             -> passed through unchanged.
 */
async function resolveCoverageGitRef(diffInput, workspace) {
  const value = (diffInput || '').trim();
  const lower = value.toLowerCase();
  if (!value || lower === 'false') return { gitRef: null, skipped: false };
  if (lower !== 'true') return { gitRef: value, skipped: false };

  const range = await resolveEventRange(workspace);
  if (range.failed) {
    core.setFailed(range.failed);
    return null;
  }
  if (range.skipped) {
    core.warning(`\`diff: true\` did not scope this run: ${range.skipped}. Gating whole-solution coverage instead.`);
    return { gitRef: null, skipped: true };
  }
  if (range.unconnected) {
    core.setFailed(unconnectedRangeMessage(range));
    return null;
  }
  return { gitRef: `${range.base}..${range.head}`, skipped: false };
}

/** A percent input written locale-independently: digits, an optional `.` fraction, 0 to 100. */
function isPercentInput(value) {
  return /^\d+(\.\d+)?$/.test(value) && Number(value) <= 100;
}

/** A `test-timeout` input: whole seconds from 1 to 86400 (one day), the range the CLI accepts. */
function isTestTimeoutInput(value) {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 86400;
}

/**
 * Turns the coverage-mode `diff` and `min-diff-coverage` inputs into the CLI's
 * diff-gate arguments. Returns an args array ([] when no diff gate runs), or
 * null after reporting a configuration error (see validateCoverageDiffInputs;
 * run() already checked before the download, this keeps runCoverage safe on
 * its own). A `min-diff-coverage` on an event where `diff: true` finds no range
 * is only a warning, since the same workflow gates changed lines on its pull
 * requests and pushes.
 */
async function resolveCoverageDiffArgs(options, workspace) {
  if (!validateRangeFlagValues(options)) return null;
  const rangeFlags = enabledRangeFlags(options);
  if (!validateCoverageDiffInputs(options.diff, options.minDiffCoverage, workspace, rangeFlags)) return null;
  const minDiff = (options.minDiffCoverage || '').trim();

  const resolved = await resolveCoverageGitRef(options.diff, workspace);
  if (resolved === null) return null;
  if (!resolved.gitRef) {
    if (rangeFlags.length) {
      core.setFailed(rangeFlagsNeedDiffMessage(rangeFlags));
      return null;
    }
    if (minDiff) core.warning('`min-diff-coverage` is ignored because no diff gate runs on this event.');
    return [];
  }

  const args = ['--git-ref', resolved.gitRef];
  if (minDiff) args.push('--min-diff-coverage', minDiff);
  // The CLI rejects an --affected-by range that differs from --git-ref (exit 64),
  // so both always carry the one resolved string.
  if (rangeFlags.includes('affected-by')) args.push('--affected-by', resolved.gitRef);
  if (rangeFlags.includes('fail-on-unmeasured-projects')) args.push('--fail-on-unmeasured-projects');
  return args;
}

/** Reads and parses a JSON file, or returns null if missing/invalid. */
function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Most reach-detail lines shown; the rest are counted, never silently dropped. */
const MAX_REACH_DETAIL = 20;

/** Longest single reach-detail line before it is cut. */
const MAX_REACH_DETAIL_CHARS = 300;

/** `run.reach` keys that are read on their own, so the generic detail skips them. */
const REACH_KNOWN_KEYS = new Set([
  'configured',
  'resolved',
  'evaluated',
  'unresolvedSources',
  'drift',
  'coreLibraryUnresolvedProjects',
  'isInconclusive',
  'inconclusiveReasons',
  'projectLoadFailures',
  'workspaceLoadFailures',
  'unevaluableRules',
  'ruleFaults',
]);

/** How each `ruleFaults[].kind` reads in a sentence. */
const RULE_FAULT_KINDS = {
  'item-skipped': 'threw on some elements and skipped them',
  'rule-aborted': 'threw and reported nothing',
  'engine-defect': 'hit an engine defect and reported nothing',
};

/** One line of text: line breaks and runs of whitespace collapse, long text is cut. */
function oneLine(value) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_REACH_DETAIL_CHARS ? `${text.slice(0, MAX_REACH_DETAIL_CHARS - 1)}…` : text;
}

/** A plain string, or '' for anything else. */
function text(value) {
  return typeof value === 'string' ? value : '';
}

/** "unrestoredProjects" → "unrestored projects". */
function humanizeKey(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
}

/** A reach entry of a shape this version does not know, as readable text. */
function describeEntry(entry) {
  if (entry === null || typeof entry !== 'object') return String(entry);
  return Object.entries(entry)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(', ');
}

/** Where a faulted rule failed: the first elements it skipped, e.g. "method Lib.Calc.Add (Calc.cs:7)". */
function faultElements(elements) {
  if (!Array.isArray(elements)) return '';
  const described = elements
    .filter((e) => e && typeof e === 'object')
    .map((e) => {
      const name = [text(e.namespace), text(e.name)].filter(Boolean).join('.');
      const file = text(e.filePath) ? path.basename(e.filePath.replace(/\\/g, '/')) : '';
      const where = file ? ` (${file}${Number.isFinite(e.line) ? `:${e.line}` : ''})` : '';
      return `${[text(e.kind).toLowerCase(), name].filter(Boolean).join(' ')}${where}`;
    })
    .filter(Boolean);
  const shown = described.slice(0, 3);
  const more = described.length - shown.length;
  return shown.length ? ` on ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}` : '';
}

/** One sentence per `run.reach.ruleFaults` entry (CLI >= 1.7.0). */
function describeRuleFault(f) {
  const kind = RULE_FAULT_KINDS[f.kind] || `faulted (${text(f.kind) || 'unknown kind'})`;
  const times = Number.isFinite(f.count) && f.count > 1 ? ` ${f.count} times` : '';
  const types = Array.isArray(f.exceptionTypes) && f.exceptionTypes.length ? ` (${f.exceptionTypes.join(', ')})` : '';
  const at =
    f.expression && Number.isFinite(f.expression.line)
      ? ` at rule line ${f.expression.line}${Number.isFinite(f.expression.column) ? `:${f.expression.column}` : ''}`
      : '';
  const message = text(f.message) ? `: ${f.message}` : '';
  return `Rule ${text(f.ruleId) || 'unknown'} ${kind}${times}${types}${at}${faultElements(f.elements)}${message}`;
}

/**
 * Which rule, project or workspace part made a run inconclusive, and why, from
 * the detail arrays CLI 1.7.0 adds to `run.reach`: projectLoadFailures,
 * workspaceLoadFailures, unevaluableRules and ruleFaults. Any other non-empty
 * array in `run.reach` (a reason a later CLI adds) is rendered generically from
 * its key and fields, so it is never dropped. Capped at MAX_REACH_DETAIL lines.
 */
function reachDetail(reach) {
  const list = (key) => (Array.isArray(reach[key]) ? reach[key] : []);
  const lines = [
    ...list('projectLoadFailures').map(
      (p) => `Project ${text(p && p.project) || 'unknown'} did not load: ${text(p && p.cause) || 'no cause given'}`
    ),
    ...list('workspaceLoadFailures').map((w) => `Workspace load failure: ${describeEntry(w)}`),
    ...list('unevaluableRules').map(
      (r) =>
        `Rule ${text(r && r.ruleId) || 'unknown'} could not be evaluated: ${text(r && r.reason) || 'no reason given'}`
    ),
    ...list('ruleFaults')
      .filter((f) => f && typeof f === 'object')
      .map(describeRuleFault),
  ];
  for (const [key, value] of Object.entries(reach)) {
    if (REACH_KNOWN_KEYS.has(key) || !Array.isArray(value)) continue;
    for (const entry of value) lines.push(`${humanizeKey(key)}: ${describeEntry(entry)}`);
  }
  const shown = lines.slice(0, MAX_REACH_DETAIL).map(oneLine);
  if (lines.length > shown.length) shown.push(`…and ${lines.length - shown.length} more (see the CodeCharter log)`);
  return shown;
}

/**
 * Extracts the run's rule-source reach from a JSON report (CLI >= 1.6.4):
 * `run.reach` (configured/resolved/evaluated rule counts, unresolved sources,
 * lock/pin drift, and whether the CLI judged the run inconclusive) alongside
 * `run.ruleSources` (one entry per profile or rules directory, with its own
 * resolved/shadowed counts). A report from an older CLI, or one missing
 * `run.reach`, yields null, so callers degrade to "nothing to show".
 */
function reachFromReport(report) {
  const run = report && report.run;
  const reach = run && run.reach;
  if (!reach || typeof reach !== 'object') return null;
  // The CLI defines IsInconclusive as "has at least one reason", so a report
  // carrying reasons is inconclusive even if the flag is missing.
  const reasons = Array.isArray(reach.inconclusiveReasons) ? reach.inconclusiveReasons.filter(Boolean) : [];
  return {
    isInconclusive: reach.isInconclusive === true || reasons.length > 0,
    reasons,
    configured: typeof reach.configured === 'number' ? reach.configured : undefined,
    resolved: typeof reach.resolved === 'number' ? reach.resolved : undefined,
    evaluated: typeof reach.evaluated === 'number' ? reach.evaluated : undefined,
    unresolvedSources: Array.isArray(reach.unresolvedSources) ? reach.unresolvedSources : [],
    drift: Array.isArray(reach.drift) ? reach.drift : [],
    coreLibraryUnresolvedProjects: Array.isArray(reach.coreLibraryUnresolvedProjects)
      ? reach.coreLibraryUnresolvedProjects
      : [],
    ruleSources: Array.isArray(run.ruleSources) ? run.ruleSources : [],
    detail: reachDetail(reach),
  };
}

/**
 * One line per `run.ruleSources` entry: how many rules it contributed, from
 * where — e.g. "247 from codeguard/csharp-all@1.2.0, 7 from .codecharter/rules".
 * An unresolved source (isResolved: false) is called out instead of shown with
 * a misleading count.
 */
function formatRuleSources(ruleSources) {
  if (!ruleSources || ruleSources.length === 0) return '';
  return ruleSources
    .map((s) => {
      const identity = s.identity || s.declaredIdentity || 'unknown source';
      if (s.isResolved === false) {
        const reason = unresolvedReason(s);
        return `${identity} (unresolved${reason ? `: ${reason}` : ''})`;
      }
      const count = typeof s.resolvedCount === 'number' ? s.resolvedCount : 0;
      return `${count} from ${identity}`;
    })
    .join(', ');
}

/**
 * Why a rule source did not resolve (`unresolvedReason`, CLI >= 1.7.0), without
 * its closing period, or '' when the report does not say.
 */
function unresolvedReason(source) {
  const reason = source && typeof source.unresolvedReason === 'string' ? source.unresolvedReason.trim() : '';
  return reason.replace(/\.$/, '');
}

/**
 * Each `run.reach.unresolvedSources` entry, followed by the reason its
 * `run.ruleSources` entry gives when it gives one, e.g.
 * ".codecharter/missing-rules (directory '.codecharter/missing-rules' does not exist)".
 */
function formatUnresolvedSources(reach) {
  return reach.unresolvedSources.map((name) => {
    const source = reach.ruleSources.find((s) => s && (s.identity === name || s.declaredIdentity === name));
    const reason = unresolvedReason(source);
    return reason ? `${name} (${reason})` : name;
  });
}

/**
 * Human-readable line per `run.reach.drift` entry. Only the
 * `version-not-satisfied` shape is documented today (a profile pinned in
 * config.yml no longer matches what the lockfile resolved); anything else
 * still renders, generically, from whatever fields it carries.
 */
function formatDrift(drift) {
  if (!drift || drift.length === 0) return [];
  return drift.map((d) => {
    if (d.kind === 'version-not-satisfied') {
      return `${d.profile}: config.yml requests ${d.requestedSpec}, the lock has ${d.lockedVersion}`;
    }
    const rest = Object.entries(d)
      .filter(([k]) => k !== 'kind')
      .map(([k, v]) => `${k}: ${v}`)
      .join(', ');
    return `${d.kind || 'drift'}${rest ? ` (${rest})` : ''}`;
  });
}

/**
 * Reason codes of an inconclusive run that wrote no JSON report, read from the
 * CLI's log, or null when the log does not name an inconclusive run. A run
 * with no rule source at all exits 2 before it renders any output, so its
 * report is missing; the CLI still prints the headline `Inconclusive run: ...`
 * followed by one `  [<code>] <description>` line per reason on stderr.
 * Annotation lines start with `::` and never match, nor does a `[word]` line
 * that is not indented.
 */
function inconclusiveReasonsFromLog(output) {
  if (!/^Inconclusive run:/m.test(output || '')) return null;
  // Spaces or tabs only: `\s` would also take the line break of a CRLF log or
  // a blank line, and count a non-indented `[word]` line as a reason.
  const codes = [...output.matchAll(/^[ \t]+\[([a-z0-9-]+)\]/gm)].map((m) => m[1]);
  return [...new Set(codes)];
}

const CONFIG_ERROR_PREFIX = 'Config error in ';

/**
 * The CLI's config errors from its log (`Config error in <file>: <error>`),
 * each once, for a run that exited 10 (invalid config) without a report.
 * The file is the first `: `-separated part, so an error text may contain
 * colons of its own.
 */
function configErrorsFromLog(output) {
  const seen = new Set();
  const errors = [];
  // Plain string scanning: a regular expression with two lazy groups backtracks
  // polynomially on a long line of repeated `a: a`.
  for (const raw of (output || '').split('\n')) {
    if (!raw.startsWith(CONFIG_ERROR_PREFIX)) continue;
    const rest = raw.slice(CONFIG_ERROR_PREFIX.length);
    const separator = rest.indexOf(': ', 1);
    if (separator < 0) continue;
    const file = rest.slice(0, separator).trim();
    const error = rest.slice(separator + 2).trim();
    if (!file || !error) continue;
    const line = `${file}: ${error}`;
    if (seen.has(line)) continue;
    seen.add(line);
    errors.push({ file, error });
  }
  return errors;
}

/**
 * True for a parsed report that has the `violations` array every CLI report
 * carries. Anything else (e.g. `{}`) is treated like a missing report, so it
 * can never be tallied into a passing "No findings" check.
 */
function isUsableReport(report) {
  return report !== null && typeof report === 'object' && Array.isArray(report.violations);
}

/** Counts violations by normalized severity. */
function tally(report) {
  const violations = report.violations || [];
  const counts = { total: violations.length, error: 0, warn: 0, info: 0 };
  for (const v of violations) {
    const s = (v.severity || '').toLowerCase();
    if (s === 'error') counts.error++;
    else if (s === 'warning' || s === 'warn') counts.warn++;
    else counts.info++;
  }
  return counts;
}

/** CLI severities (error|warning|info) → the action's short labels. */
function severityLabel(severity) {
  const s = (severity || '').toLowerCase();
  if (s === 'error') return 'error';
  if (s === 'warning' || s === 'warn') return 'warn';
  return 'info';
}

/** Workspace-relative, forward-slashed path (no leading slash). */
function displayPath(filePath, workspace) {
  if (!filePath) return '';
  let p = filePath;
  if (path.isAbsolute(p)) {
    const rel = path.relative(workspace, p);
    // A path outside the workspace stays as the CLI wrote it; the workspace root is `.`.
    if (rel === '') return '.';
    if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) p = rel;
    else return p.replace(/\\/g, '/');
  }
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** shields.io colour for the min-severity badge. */
function minSeverityColor(threshold) {
  const t = (threshold || '').toLowerCase();
  if (t === 'error') return 'red';
  if (t === 'warn' || t === 'warning') return 'yellow';
  if (t === 'info') return 'blue';
  return 'lightgrey';
}

/** Coloured severity badge for a table cell. */
function severityBadge(severity) {
  switch (severityLabel(severity)) {
    case 'error':
      return '![error](https://img.shields.io/badge/ERROR-d9534f?style=flat-square)';
    case 'warn':
      return '![warn](https://img.shields.io/badge/WARN-f0ad4e?style=flat-square)';
    default:
      return '![info](https://img.shields.io/badge/INFO-5bc0de?style=flat-square)';
  }
}

/** Linkified `file:line` pointing at the blob of `sha`, the commit the line number belongs to. */
function locationLink(violation, workspace, repoFull, sha) {
  const rel = displayPath(violation.filePath, workspace);
  if (!rel) return '-';
  const name = escapeInline(rel.split('/').pop());
  if (violation.lineNumber) {
    return `[${name}:${violation.lineNumber}](https://github.com/${repoFull}/blob/${sha}/${rel}#L${violation.lineNumber})`;
  }
  return `[${name}](https://github.com/${repoFull}/blob/${sha}/${rel})`;
}

/** Severity sort rank (errors first). */
function severityRank(severity) {
  const l = severityLabel(severity);
  return l === 'error' ? 0 : l === 'warn' ? 1 : 2;
}

/** shields.io colour for the fail-on badge. */
function failOnColor(failOn) {
  const f = (failOn || '').toLowerCase();
  if (f === 'error') return 'red';
  if (f === 'warn' || f === 'warning') return 'yellow';
  if (f === 'info') return 'blue';
  return 'lightgrey'; // never
}

/** shields.io fail-on badge. */
function failOnBadge(failOn) {
  const value = (failOn || 'never').toLowerCase();
  return `![fail-on](https://img.shields.io/badge/fail--on-${encodeURIComponent(value)}-${failOnColor(value)}?style=flat-square)`;
}

/**
 * Footer line that reflects the actual fail-on policy: how many findings are at
 * or above the threshold that fails the check, or that nothing blocks at all.
 */
function footerLine(failOn, counts, reach) {
  if (reach && reach.isInconclusive) {
    return '_Inconclusive run — the check fails regardless of `fail-on`, because the rule sources could not be established._';
  }
  const f = (failOn || 'never').toLowerCase();
  if (f === 'never') {
    return '_Reporting only — this run does not fail the check (`fail-on: never`)._';
  }
  let blocking;
  if (f === 'error') blocking = counts.error;
  else if (f === 'warn' || f === 'warning') blocking = counts.error + counts.warn;
  else blocking = counts.total; // info
  const label = f === 'warning' ? 'warn' : f;
  return blocking > 0
    ? `_Fix **${blocking}** finding(s) at or above \`${label}\` before merging._`
    : `_No findings at or above \`${label}\`._`;
}

/**
 * Builds the Markdown report: a badge summary, collapsible per-category
 * sections with linked locations, and a footer. Mirrors the report the
 * previous internal action posted.
 */
function buildComment(report, counts, workspace, opts) {
  const { severityThreshold, repoFull, sha, titleSuffix, failOn } = opts;
  const minBadge = `![min-severity](https://img.shields.io/badge/min--severity-${encodeURIComponent(severityThreshold)}-${minSeverityColor(severityThreshold)}?style=flat-square)`;
  const gateBadge = failOnBadge(failOn);
  const heading = titleSuffix ? `## CodeCharter Analysis — \`${titleSuffix}\`` : '## CodeCharter Analysis';
  const lines = [heading, ''];

  // Surface the run's rule-source reach (CLI >= 1.6.4) so a suspiciously clean
  // "0 findings" is not mistaken for a healthy run when it was actually
  // inconclusive (no rule source resolved, a stale lock, a pin drift, …).
  const reach = reachFromReport(report);
  if (reach) {
    if (reach.isInconclusive) {
      // Everything below comes from the report, so it is escaped for the comment.
      const reasons = reach.reasons.length ? reach.reasons.map(escapeInline).join(', ') : 'no reason was reported';
      lines.push(`**Inconclusive run** — ${reasons}.`, '');
      for (const line of formatDrift(reach.drift)) lines.push(`- ${escapeInline(line)}`);
      if (reach.unresolvedSources.length)
        lines.push(`- Unresolved: ${formatUnresolvedSources(reach).map(escapeInline).join(', ')}`);
      if (reach.coreLibraryUnresolvedProjects.length)
        lines.push(
          `- Core library not resolved for: ${reach.coreLibraryUnresolvedProjects.map(escapeInline).join(', ')}`
        );
      for (const line of reach.detail) lines.push(`- ${escapeInline(line)}`);
      lines.push('');
    } else {
      const sources = escapeInline(formatRuleSources(reach.ruleSources));
      const parts = [];
      if (reach.evaluated !== undefined) parts.push(`${reach.evaluated} rule(s) evaluated`);
      if (reach.resolved !== undefined && reach.resolved !== reach.evaluated) parts.push(`${reach.resolved} resolved`);
      if (reach.configured !== undefined && reach.configured !== reach.resolved)
        parts.push(`${reach.configured} configured`);
      if (parts.length || sources) {
        lines.push(`_Reach: ${parts.join(', ')}${parts.length && sources ? ' — ' : ''}${sources}._`, '');
      }
    }
  }

  const inconclusive = reach !== null && reach.isInconclusive;
  if (counts.total === 0) {
    // No green "issues: 0" badge for an inconclusive run: nothing was established.
    const zero = inconclusive
      ? '![issues](https://img.shields.io/badge/issues-inconclusive-lightgrey?style=flat-square)'
      : '![issues](https://img.shields.io/badge/issues-0-brightgreen?style=flat-square)';
    lines.push(`${zero} ${minBadge} ${gateBadge}`);
    if (inconclusive) lines.push('', footerLine(failOn, counts, reach));
    return lines.join('\n');
  }

  let badges = `${minBadge} ${gateBadge}`;
  if (counts.error > 0)
    badges += ` ![errors](https://img.shields.io/badge/errors-${counts.error}-red?style=flat-square)`;
  if (counts.warn > 0)
    badges += ` ![warnings](https://img.shields.io/badge/warnings-${counts.warn}-yellow?style=flat-square)`;
  if (counts.info > 0) badges += ` ![info](https://img.shields.io/badge/info-${counts.info}-blue?style=flat-square)`;
  lines.push(badges, '');

  const violations = report.violations || [];
  const categories = [...new Set(violations.map((v) => v.category || 'Uncategorized'))].sort((a, b) =>
    a.localeCompare(b)
  );

  let rendered = 0;
  let truncated = false;
  for (const category of categories) {
    if (truncated) break;
    const inCategory = violations.filter((v) => (v.category || 'Uncategorized') === category);
    const ce = inCategory.filter((v) => severityLabel(v.severity) === 'error').length;
    const cw = inCategory.filter((v) => severityLabel(v.severity) === 'warn').length;
    const ci = inCategory.filter((v) => severityLabel(v.severity) === 'info').length;
    const parts = [];
    if (ce) parts.push(`${ce} errors`);
    if (cw) parts.push(`${cw} warnings`);
    if (ci) parts.push(`${ci} info`);

    lines.push(
      '<details>',
      `<summary>${category} (${parts.join(', ')})</summary>`,
      '',
      '| Severity | Rule | Location |',
      '|----------|------|----------|'
    );
    for (const v of [...inCategory].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))) {
      if (rendered >= MAX_COMMENT_ROWS) {
        truncated = true;
        break;
      }
      const rule = escapeCell(v.ruleName);
      lines.push(`| ${severityBadge(v.severity)} | ${rule} | ${locationLink(v, workspace, repoFull, sha)} |`);
      rendered++;
    }
    lines.push('', '</details>', '');
  }

  if (truncated) {
    lines.push(
      `_Showing the first ${MAX_COMMENT_ROWS} findings; see the inline annotations on the Files changed tab for the rest._`,
      ''
    );
  }

  lines.push('---');
  lines.push(footerLine(failOn, counts, reach));
  return lines.join('\n');
}

/**
 * Flattens a `codecharter coverage` JSON report into the numbers the comment,
 * the outputs and the gate all need. Missing or malformed fields degrade to
 * "nothing measured" rather than to a passing gate.
 */
function coverageSummary(report) {
  const s = (report && report.summary) || {};
  const percent = typeof s.percent === 'number' ? s.percent : null;
  const required = typeof s.minimumRequiredPercent === 'number' ? s.minimumRequiredPercent : null;
  const diff = diffCoverageSummary(report && report.diffCoverage);
  const gates = gatesSummary(report && report.gates);
  return {
    total: Number(s.totalLines) || 0,
    covered: Number(s.coveredLines) || 0,
    percent,
    required,
    source: s.minimumRequiredPercentSource || 'default',
    met: overallVerdict(s, gates, diff, percent, required),
    // Why the run had no data (exit code 3), or null. The CLI writes one of the
    // NO_DATA_REASONS keys; any other string is kept and shown as it is.
    noDataReason: typeof s.noDataReason === 'string' ? s.noDataReason : null,
    regions: (report && report.uncoveredRegions) || [],
    projects: (report && report.testResults) || [],
    // Summed once here so the comment and the badge payload read the same
    // numbers without walking the projects twice.
    testCounts: testCountsFor(report && report.testResults),
    diff,
    gates,
    scope: coverageScopeSummary(report && report.coverageScope),
    uninstrumented: uninstrumentedModules(report),
  };
}

/**
 * The whole-solution verdict, or the affected-selection verdict under
 * `--affected-by`. The CLI states it in `gates.selection` or in
 * `summary.hasMetTotalThreshold`. Only a CLI older than both reads it from
 * `hasMetThreshold`, which under a diff gate carries the changed-lines verdict,
 * so that case is worked out from the summary's own numbers.
 */
function overallVerdict(s, gates, diff, percent, required) {
  if (gates && gates.selection) return gates.selection.met;
  if (typeof s.hasMetTotalThreshold === 'boolean') return s.hasMetTotalThreshold;
  if (diff) {
    return (
      percent !== null &&
      required !== null &&
      meetsThreshold(Number(s.coveredLines) || 0, Number(s.totalLines) || 0, required)
    );
  }
  return s.hasMetThreshold === true;
}

/**
 * One gate of the report's `gates` section (CLI >= 1.9.0): what it measured,
 * how much it covered, its percent and required minimum, and its verdict. A
 * gate without a `met` boolean counts as not met, so a malformed report fails
 * closed rather than passing.
 */
function gateSummary(g) {
  if (!g || typeof g !== 'object') return null;
  return {
    measured: Number(g.measuredLines) || 0,
    covered: Number(g.coveredLines) || 0,
    percent: typeof g.percent === 'number' ? g.percent : null,
    required: typeof g.requiredPercent === 'number' ? g.requiredPercent : null,
    met: g.met === true,
  };
}

/**
 * The report's `gates` section (CLI >= 1.9.0): the changed-lines gate (`diff`,
 * null without `--git-ref`) and the affected-selection gate (`selection`, null
 * without `--affected-by`). Null when the CLI does not write the section, in
 * which case the verdicts are read from the exit code and the summary instead.
 */
function gatesSummary(gates) {
  if (!gates || typeof gates !== 'object') return null;
  const selection = gateSummary(gates.selection);
  return {
    diff: gateSummary(gates.diff),
    selection: selection && { ...selection, unmeasuredProjects: stringList(gates.selection.unmeasuredProjects) },
  };
}

/**
 * The report's `uninstrumentedModules` (CLI >= 1.7.0): first-party modules the
 * run expected to measure that coverlet never instrumented. Any entry makes the
 * CLI fail the gate closed (exit code 2) even when every test passed, because
 * the measured percentage lacks all of those modules' lines. Older reports do
 * not carry the key and yield an empty list.
 */
function uninstrumentedModules(report) {
  const modules = report && report.uninstrumentedModules;
  if (!Array.isArray(modules)) return [];
  return modules
    .filter((m) => m && typeof m === 'object' && typeof m.module === 'string')
    .map((m) => ({
      module: m.module,
      projectFile: typeof m.projectFile === 'string' ? m.projectFile : '',
      reason: typeof m.reason === 'string' ? m.reason : '',
    }));
}

/**
 * The comment section naming the modules coverlet did not instrument, or
 * nothing when every expected module was measured.
 */
function uninstrumentedLines(summary, workspace) {
  const modules = summary.uninstrumented;
  if (modules.length === 0) return [];
  const lines = [
    `### Modules not measured (${modules.length})`,
    '',
    'Coverlet did not instrument these modules, so none of their lines reached the gate and it failed closed.',
    '',
    '| Module | Project | Reason |',
    '|--------|---------|--------|',
  ];
  for (const m of modules) {
    const project = displayPath(m.projectFile, workspace) || EM_DASH;
    lines.push(`| ${escapeCell(m.module)} | ${escapeCell(project)} | ${escapeCell(m.reason || EM_DASH)} |`);
  }
  lines.push('');
  return lines;
}

/**
 * The CLI's own threshold decision: covered/total against the required percent,
 * compared exactly (`covered * 100 >= required * total`) rather than through the
 * floored display percent, with no measurable line counting as met. The required
 * percent is scaled to an integer from its decimal notation so that, say,
 * 19999 of 20000 lines meets 99.995 exactly as the CLI's decimal arithmetic
 * says; a value without a plain decimal notation is compared in floating point.
 */
function meetsThreshold(covered, total, required) {
  if (total === 0) return true;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(required));
  if (!match) return covered * 100 >= required * total;
  const fraction = match[2] || '';
  const scale = 10n ** BigInt(fraction.length);
  return BigInt(covered) * 100n * scale >= BigInt(match[1] + fraction) * BigInt(total);
}

/**
 * Flattens the report's `diffCoverage` section (present only when the CLI ran
 * with `--git-ref`) into the numbers of the changed-lines gate, or null when
 * no diff gate ran. `percent` is null when no measurable line changed; the gate
 * then passes over zero lines, which the rendering states explicitly.
 */
function diffCoverageSummary(d) {
  if (!d || typeof d !== 'object') return null;
  return {
    gitRef: typeof d.gitRef === 'string' ? d.gitRef : '',
    changed: Number(d.measurableChangedLines) || 0,
    covered: Number(d.coveredChangedLines) || 0,
    percent: typeof d.percent === 'number' ? d.percent : null,
    required: typeof d.requiredPercent === 'number' ? d.requiredPercent : null,
    source: d.thresholdProvenance || 'default',
    met: d.met === true,
    regions: Array.isArray(d.uncoveredChangedRegions) ? d.uncoveredChangedRegions : [],
  };
}

/** Keeps the string entries of a list field, or yields [] when the field is not a list. */
function stringList(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
}

/**
 * Flattens the report's `coverageScope` section, the `--affected-by` test
 * selection in the shape of the MCP `run_coverage` result: the test projects
 * the run selected and executed, the ones it skipped, the changed file the
 * completeness cross-check found without coverage data (null when it passed),
 * and whether the selection escalated to all test projects, with the reasons.
 * Returns null when the report carries no such section: an unscoped run, or a
 * CLI that does not write it yet, which the rendering then states instead of
 * guessing a selection.
 */
function coverageScopeSummary(scope) {
  if (!scope || typeof scope !== 'object') return null;
  return {
    selected: stringList(scope.selectedSuites),
    skipped: stringList(scope.skippedSuites),
    crossCheckFailureFile: typeof scope.crossCheckFailureFile === 'string' ? scope.crossCheckFailureFile : null,
    // Set when the CLI widened the selection to every test project; the reasons say why.
    escalated: scope.escalated === true,
    escalationReasons: stringList(scope.escalationReasons),
  };
}

/**
 * Which gates of the run missed their minimum. The report's `gates` section
 * (CLI >= 1.9.0) states it directly, so both gates can fail in one run. Without
 * that section (an older CLI) the exit code and the summary are all there is:
 * exit code 1 with a missed changed-lines minimum is the changed-lines gate, and
 * exit code 1 with the changed lines met but the overall numbers short is the
 * affected selection, but only when `affectedBy` is set (only a CLI that gates
 * both can end that way); on a plain diff run exit code 1 is the changed lines. Any other
 * exit code (2 incomplete run, 3 no data) fails no gate.
 */
function failedGates(summary, exitCode, affectedBy = false) {
  // Only exit code 1 is a gate failure. Exit 2 (tests or data incomplete) and
  // exit 3 (no data) carry gate sections too, but neither decides by a gate.
  if (exitCode !== 1) return { diff: false, selection: false };
  if (summary.gates) {
    return {
      diff: summary.gates.diff !== null && !summary.gates.diff.met,
      selection: summary.gates.selection !== null && !summary.gates.selection.met,
    };
  }
  // Only an affected-by run can end on the overall numbers; on a plain diff run
  // exit code 1 is the changed-lines gate.
  return {
    diff: Boolean(summary.diff) && (!summary.diff.met || !affectedBy),
    selection: affectedBy && Boolean(summary.diff) && summary.diff.met && !summary.met,
  };
}

/** True when the affected-selection gate missed its minimum in this run. */
function selectionGateFailed(summary, exitCode, affectedBy = false) {
  return failedGates(summary, exitCode, affectedBy).selection;
}

/**
 * The test selection block of an `--affected-by` run: how many test projects
 * ran and which were skipped, from the report's `coverageScope`. Without that
 * section (a CLI that does not write it) only the projects in the test table
 * are known, so the block says the skipped ones were not reported. Empty when
 * the run was not narrowed.
 */
function affectedSelectionLines(summary, workspace, affectedBy) {
  const scope = summary.scope;
  if (!scope && !affectedBy) return [];
  const lines = ['### Test selection (`affected-by`)', ''];
  if (!scope) {
    lines.push(
      `Ran ${summary.projects.length} test project(s) selected by \`--affected-by\`. The CLI did not report ` +
        'which test projects it skipped, so the selection is shown only through the test table below.',
      ''
    );
    lines.push(...unmeasuredProjectLines(summary, workspace));
    return lines;
  }
  const total = scope.selected.length + scope.skipped.length;
  lines.push(
    scope.escalated
      ? `Ran all ${scope.selected.length} test project(s) (escalated).`
      : `Ran ${scope.selected.length} of ${total} test project(s), the ones the change affects; ` +
          `${scope.skipped.length} skipped.`,
    ''
  );
  if (scope.escalated) {
    const shownReasons = scope.escalationReasons.slice(0, MAX_COMMENT_ROWS).map(escapeInline).join('; ');
    const moreReasons =
      scope.escalationReasons.length > MAX_COMMENT_ROWS
        ? `; and ${scope.escalationReasons.length - MAX_COMMENT_ROWS} more`
        : '';
    const reasons = scope.escalationReasons.length > 0 ? `${shownReasons}${moreReasons}` : 'no reason reported';
    lines.push(`**Selection escalated to all test projects:** ${reasons}.`, '');
  }
  lines.push(...unmeasuredProjectLines(summary, workspace));
  if (scope.skipped.length > 0) {
    const shown = scope.skipped.slice(0, MAX_COMMENT_ROWS).map((name) => escapeInline(name));
    const more = scope.skipped.length > MAX_COMMENT_ROWS ? `, and ${scope.skipped.length - MAX_COMMENT_ROWS} more` : '';
    lines.push(
      '<details>',
      '<summary>Skipped test projects</summary>',
      '',
      `${shown.join(', ')}${more}`,
      '',
      '</details>',
      ''
    );
  }
  if (scope.crossCheckFailureFile) {
    lines.push(
      `**Completeness check failed:** the changed file ${escapeInline(displayPath(scope.crossCheckFailureFile, workspace))} has no ` +
        'coverage data in this selection.',
      ''
    );
  }
  return lines;
}

/**
 * The warning line for affected projects that no test project measured (the
 * selection gate's `unmeasuredProjects`), or nothing when every affected project
 * was measured. Names are capped like the skipped list. The CLI writes each as
 * an absolute project directory, shown workspace-relative.
 */
function unmeasuredProjectLines(summary, workspace) {
  const names = summary.gates && summary.gates.selection ? summary.gates.selection.unmeasuredProjects : [];
  if (names.length === 0) return [];
  const shown = names.slice(0, MAX_COMMENT_ROWS).map((name) => escapeInline(displayPath(name, workspace)));
  const more = names.length > MAX_COMMENT_ROWS ? `, and ${names.length - MAX_COMMENT_ROWS} more` : '';
  return [`**Warning:** no test project measured ${names.length} affected project(s): ${shown.join(', ')}${more}.`, ''];
}

/** The human wording of a no-data reason, or the reason itself when the CLI wrote one this action does not know. */
function noDataText(reason) {
  return NO_DATA_REASONS[reason] || reason;
}

/** The line stating why a run produced no data, or nothing when the CLI gave no reason. */
function noDataLines(summary) {
  if (!summary.noDataReason) return [];
  return [
    // The code goes into a code span, where Markdown escapes do not apply: only a backtick
    // or a line break could end it, so those are replaced.
    `**Reason:** ${escapeInline(noDataText(summary.noDataReason))} (\`${summary.noDataReason.replace(/[`\r\n]+/g, "'")}\`).`,
    '',
  ];
}

/** The count fields a project may carry, in the order the table shows them. */
const COUNT_FIELDS = ['total', 'passed', 'failed', 'skipped'];

/**
 * Sums the per-project test counts a coverage report carries (CLI >= v1.4.5).
 * Projects that report no counts at all — every report written by an older CLI,
 * and a project whose test run produced no parsable counts — are skipped, so
 * mixed reports still sum the projects that do have numbers. Returns null only
 * when no project reported anything, which the callers render as "unknown"
 * rather than as zero tests.
 */
function testCountsFor(projects) {
  const totals = { total: 0, passed: 0, failed: 0, skipped: 0 };
  let any = false;
  for (const project of projects || []) {
    if (!project || typeof project !== 'object') continue;
    const numbers = COUNT_FIELDS.filter((f) => Number.isFinite(project[f]));
    if (numbers.length === 0) continue;
    any = true;
    for (const field of numbers) totals[field] += project[field];
  }
  return any ? totals : null;
}

/** Header and separator row of the per-project test table. */
const TEST_TABLE_HEADER = [
  '| Project | Result | Tests | Passed | Failed | Skipped |',
  '|---------|--------|-------|--------|--------|---------|',
];

/**
 * Whether a project's test run did not succeed. `succeeded` is authoritative
 * when present; a report that predates it is judged by its exit code.
 */
function projectFailed(project) {
  if (typeof project.succeeded === 'boolean') return !project.succeeded;
  return Number.isFinite(project.exitCode) && project.exitCode !== 0;
}

/**
 * The Result cell for one project: a bare check mark when it passed, otherwise
 * a cross plus why it failed. The CLI's own wording ("timed out after 1800s")
 * is preferred; without it the exit code is the only fact worth showing.
 */
function projectResultCell(project) {
  if (!projectFailed(project)) return '✅';
  const reason = typeof project.failureReason === 'string' ? project.failureReason.trim() : '';
  const fallback = Number.isFinite(project.exitCode) && project.exitCode !== 0 ? `exit code ${project.exitCode}` : '';
  const detail = reason || fallback;
  return detail ? `❌ ${escapeCell(detail)}` : '❌';
}

/** One table row for a project; counts it does not report show as em-dashes. */
function projectRow(project) {
  const cells = COUNT_FIELDS.map((f) => (Number.isFinite(project[f]) ? project[f] : EM_DASH));
  return `| ${escapeCell(project.project || '(unknown)')} | ${projectResultCell(project)} | ${cells.join(' | ')} |`;
}

/**
 * Failing projects first (they are what the reader came for), then by name. The
 * sort keys are computed once per project rather than inside the comparator, so
 * the size-degradation loop can re-sort without re-deriving them each time.
 */
function sortTestProjects(projects) {
  return projects
    .map((project) => ({ project, failed: projectFailed(project), name: String(project.project || '') }))
    .sort((a, b) => (a.failed === b.failed ? a.name.localeCompare(b.name) : a.failed ? -1 : 1))
    .map((entry) => entry.project);
}

/** The closing row: the sums, or em-dashes when no project reported counts. */
function testTotalsRow(projects, counts) {
  const label = `**Σ ${projects.length} project${projects.length === 1 ? '' : 's'}**`;
  const icon = projects.some(projectFailed) ? '❌' : '✅';
  const cells = counts ? COUNT_FIELDS.map((f) => `**${counts[f]}**`) : COUNT_FIELDS.map(() => EM_DASH);
  return `| ${label} | ${icon} | ${cells.join(' | ')} |`;
}

/**
 * Renders the test results as a table: one row per test project, closed by a
 * totals row that is always present. `mode` selects how much detail survives the
 * comment's size budget — `full` shows every project, `failing` drops the
 * passing ones (noting how many), `totals` keeps only the sums. Returns an empty
 * array when the report knows of no test projects at all (a `skip-tests` run),
 * so nothing is claimed that was not measured.
 */
function testTableRows(projects, counts, mode = 'full') {
  const list = (projects || []).filter((p) => p && typeof p === 'object');
  if (list.length === 0) return [];

  const rows = [...TEST_TABLE_HEADER];
  const notes = [];
  if (mode !== 'totals') {
    const sorted = sortTestProjects(list);
    const shown = mode === 'failing' ? sorted.filter(projectFailed) : sorted;
    for (const project of shown) rows.push(projectRow(project));
    const omitted = sorted.length - shown.length;
    if (omitted > 0)
      notes.push('', `_… ${omitted} passing project(s) omitted to keep this report within GitHub's size limit._`);
  }
  rows.push(testTotalsRow(list, counts));
  return [...rows, ...notes, ''];
}

/**
 * Rounds a percentage down to two decimals, matching the number the badge shows.
 * Flooring (not rounding) is deliberate: 99.999% must never be advertised as
 * 100%. The intermediate `toFixed` absorbs binary-float error so a clean value
 * like 98.33 does not floor to 98.32.
 */
function floorPercent(percent) {
  return Math.floor(Number((percent * 100).toFixed(6))) / 100;
}

/**
 * Builds the opt-in `badge` object attached to the portal check payload. It
 * carries only aggregate numbers plus the branch they belong to, so the portal
 * can serve repository badges without storing anything else. Fields the calling
 * mode does not know stay null.
 */
function buildBadgePayload({ coverage = null, findings = null, testCounts = null } = {}) {
  const branch = process.env.GITHUB_REF_NAME || '';
  const defaultBranch = github.context.payload?.repository?.default_branch || '';
  return {
    branch,
    isDefaultBranch: branch !== '' && defaultBranch !== '' && branch === defaultBranch,
    coverage,
    findings,
    testCounts,
  };
}

/**
 * Attaches the opt-in badge object to a check payload. Without the opt-in the
 * property is absent entirely (not null), so a run that did not ask for badges
 * sends the portal no numbers to store.
 */
function withBadge(payload, wantBadge, badge) {
  return wantBadge ? { ...payload, badge: badge() } : payload;
}

/**
 * The badge payload for a coverage run; coverage stays null without data. A run
 * the CLI marks with a `noDataReason` carries real line numbers (a failed
 * completeness check still reports 100%) but no verdict, so it gets no coverage
 * badge either; nor does any other run without a verdict (`noVerdict`: exit 2 or 3).
 */
function coverageBadgePayload(summary, noVerdict = false) {
  return buildBadgePayload({
    coverage:
      noVerdict || summary.percent === null || summary.noDataReason
        ? null
        : {
            percent: floorPercent(summary.percent),
            requiredPercent: summary.required,
            met: summary.met,
            coveredLines: summary.covered,
            measurableLines: summary.total,
          },
    testCounts: summary.testCounts,
  });
}

/** The badge payload for an analysis run: finding counts by severity. */
function analysisBadgePayload(counts) {
  return buildBadgePayload({
    findings: { errors: counts.error, warnings: counts.warn, infos: counts.info },
  });
}

/** How much of the test table to keep, most detailed first. */
const TEST_TABLE_MODES = ['full', 'failing', 'totals'];

/**
 * Builds the Markdown report for a coverage run, degrading the test table until
 * the result fits the character budget: every project, then only the failing
 * ones, then the totals alone. The same body is posted as the sticky comment and
 * as the check-run summary, so one guard covers both limits. The last mode is
 * returned even if it still does not fit — there is nothing smaller to try, and
 * a body GitHub might reject beats no report at all.
 */
function buildCoverageComment(summary, workspace, opts) {
  const { titleSuffix, exitCode, affectedBy, badgeSkipped } = opts;
  const heading = titleSuffix ? `## CodeCharter Coverage — \`${titleSuffix}\`` : '## CodeCharter Coverage';

  if (exitCode === 3 || summary.percent === null || summary.noDataReason) {
    return [
      heading,
      '',
      '![coverage](https://img.shields.io/badge/coverage-no%20data-lightgrey?style=flat-square)',
      '',
      ...affectedSelectionLines(summary, workspace, affectedBy),
      ...uninstrumentedLines(summary, workspace),
      ...noDataLines(summary),
      ...badgeSkippedLines(badgeSkipped),
      '---',
      '_No coverage data was produced, so the gate could not be evaluated._',
    ].join('\n');
  }

  // Everything around the test table is the same at every detail level, so it is
  // built once and only the table is re-rendered while looking for a fit.
  const head = [
    ...coverageHeadLines(summary, heading, opts),
    ...gatesLines(summary),
    ...badgeSkippedLines(badgeSkipped),
    ...uninstrumentedLines(summary, workspace),
    ...affectedSelectionLines(summary, workspace, affectedBy),
    ...diffCoverageLines(summary.diff, workspace, opts),
  ];
  const tail = coverageRegionLines(summary, workspace, opts);

  let markdown = '';
  for (const mode of TEST_TABLE_MODES) {
    markdown = [...head, ...testTableRows(summary.projects, summary.testCounts, mode), ...tail].join('\n');
    if (markdown.length <= MAX_COMMENT_CHARS) break;
  }
  return markdown;
}

/**
 * The note that an `affected-by` run leaves the coverage badge alone: only an
 * unfiltered run updates it. Empty unless the run asked for a badge and was
 * narrowed, so the note states a real skip.
 */
function badgeSkippedLines(badgeSkipped) {
  if (!badgeSkipped) return [];
  return ['_The coverage badge is not updated on `affected-by` runs; only unfiltered runs update it._', ''];
}

/**
 * Both gates of a run that reported the `gates` section, one row each with
 * what it measured, covered, its percent and required minimum, and whether it
 * was met. A gate that did not run (null) gets no row. Empty without the section.
 */
function gatesLines(summary) {
  const gates = summary.gates;
  if (!gates) return [];
  const rows = [];
  const named = [
    ['Changed lines', gates.diff],
    ['Affected selection', gates.selection],
  ];
  for (const [label, gate] of named) {
    if (!gate) continue;
    rows.push(
      `| ${label} | ${gate.measured} | ${gate.covered} | ${gate.percent === null ? NO_PERCENT : `${gate.percent.toFixed(2)}%`} | ` +
        `${gate.required === null ? EM_DASH : `${gate.required}%`} | ${gate.met ? 'yes' : '**no**'} |`
    );
  }
  if (rows.length === 0) return [];
  return [
    '### Gates',
    '',
    '| Gate | Measured lines | Covered | Percent | Required | Met |',
    '|------|----------------|---------|---------|----------|-----|',
    ...rows,
    '',
  ];
}

/** A flat-square shields.io badge; label and message are URL-encoded. */
function shieldBadge(alt, label, message, color) {
  return `![${alt}](https://img.shields.io/badge/${encodeURIComponent(label)}-${encodeURIComponent(message)}-${color}?style=flat-square)`;
}

/**
 * Heading, coverage badges and the one-line coverage verdict. Under a diff gate
 * the overall numbers are only reported, which the line says, and a shortfall
 * shows yellow rather than red because it does not decide the run, unless the
 * run failed on exactly that shortfall (see selectionGateFailed). With
 * `--affected-by` the overall numbers cover the selected test projects only,
 * so the line names the selection instead of the whole solution.
 */
function coverageHeadLines(summary, heading, opts = {}) {
  const lines = [heading, ''];
  const shown = summary.percent.toFixed(2);
  const decided = failedGates(summary, opts.exitCode, opts.affectedBy === true).selection;
  const color = summary.met ? 'brightgreen' : summary.diff && !decided ? 'yellow' : 'red';
  let badges = shieldBadge('coverage', 'coverage', `${shown}%`, color);
  if (summary.required !== null) {
    badges += ` ${shieldBadge('required', 'required', `${summary.required}%`, 'blue')}`;
  }
  lines.push(badges, '');
  const overall = summary.scope || opts.affectedBy ? 'affected selection' : 'whole solution';
  let verdict = '';
  if (decided) verdict = `; the ${overall} missed its minimum and failed this run`;
  else if (summary.gates && summary.gates.selection && summary.gates.selection.met) {
    verdict = `; the ${overall} met its minimum`;
  } else if (summary.diff) verdict = `; ${overall} reported only, the changed-lines gate decides this run`;
  lines.push(
    `${summary.covered} of ${summary.total} measurable lines covered (threshold from \`${summary.source}\`${verdict}).`,
    ''
  );
  return lines;
}

/**
 * The changed-lines gate: its range, percent, required minimum, verdict and how
 * many changed lines it measured, followed by the changed lines left uncovered.
 * A gate over zero measurable lines passes by definition, so that case is named
 * outright instead of showing a percentage it never computed. Empty without a
 * diff gate.
 */
function diffCoverageLines(diff, workspace, opts) {
  if (!diff) return [];
  const lines = [`### Changed lines${diff.gitRef ? ` (\`${diff.gitRef}\`)` : ''}`, ''];
  const required = diff.required === null ? '' : ` ${shieldBadge('required', 'required', `${diff.required}%`, 'blue')}`;

  if (diff.changed === 0) {
    lines.push(
      `${shieldBadge('diff coverage', 'diff coverage', 'no changed lines', 'lightgrey')}${required}`,
      '',
      '**No measurable line changed**, so the changed-lines gate checked 0 lines and passed.',
      ''
    );
    return lines;
  }

  const shown = diff.percent === null ? NO_PERCENT : `${diff.percent.toFixed(2)}%`;
  lines.push(
    `${shieldBadge('diff coverage', 'diff coverage', shown, diff.met ? 'brightgreen' : 'red')}${required}`,
    ''
  );
  lines.push(
    `${diff.covered} of ${diff.changed} changed measurable lines covered (threshold from \`${diff.source}\`): ` +
      `**${diff.met ? 'met' : 'not met'}**.`,
    ''
  );
  lines.push(...regionTableLines(diff.regions, workspace, opts, 'uncovered changed region(s)'));
  return lines;
}

/**
 * Uncovered regions grouped by file with linked locations, capped at
 * MAX_COMMENT_ROWS rows. `label` names what the per-file count counts.
 */
function regionTableLines(regionList, workspace, { repoFull, sha }, label) {
  const lines = [];
  const byFile = new Map();
  for (const region of regionList) {
    const key = displayPath(region.relativeFile || region.file, workspace);
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(region);
  }

  let rendered = 0;
  let truncated = false;
  for (const [file, regions] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (truncated) break;
    lines.push(
      '<details>',
      `<summary>${escapeInline(file)} (${regions.length} ${label})</summary>`,
      '',
      '| Lines | Method | Location |',
      '|-------|--------|----------|'
    );
    for (const region of regions) {
      if (rendered >= MAX_COMMENT_ROWS) {
        truncated = true;
        break;
      }
      const numbers = region.lines || [];
      const first = numbers[0];
      const last = numbers[numbers.length - 1];
      const span = numbers.length > 1 ? `${first}-${last}` : `${first ?? '?'}`;
      const method = escapeCell(region.method);
      const link =
        repoFull && sha && first
          ? `[${escapeInline(file)}:${first}](https://github.com/${repoFull}/blob/${sha}/${file}#L${first})`
          : `${escapeInline(file)}:${first ?? '?'}`;
      lines.push(`| ${span} | ${method} | ${link} |`);
      rendered++;
    }
    lines.push('', '</details>', '');
  }

  if (truncated) {
    lines.push(
      `_Showing the first ${MAX_COMMENT_ROWS} ${label.replace('(s)', 's')}; the full report is in the job summary._`,
      ''
    );
  }
  return lines;
}

/**
 * The whole-solution uncovered regions, closed by the footer stating the gate
 * verdict. Mirrors the shape of the analysis comment so both read alike.
 */
function coverageRegionLines(summary, workspace, opts) {
  const lines = regionTableLines(summary.regions, workspace, opts, 'uncovered region(s)');
  lines.push('---');
  lines.push(coverageFooterLine(summary, opts.failOnThreshold, opts.exitCode, opts.affectedBy === true));
  return lines;
}

/**
 * Footer stating whether the run blocks the merge and what to do about it. It
 * speaks for the gate that decides the exit code: the changed-lines gate when
 * one ran, otherwise the whole-solution gate.
 */
function coverageFooterLine(summary, failOnThreshold, exitCode, affectedBy = false) {
  if (summary.uninstrumented.length > 0) {
    return '_The gate failed closed because modules were not instrumented; `fail-on-threshold` does not soften this. Fix the instrumentation listed above before merging._';
  }
  const diff = summary.diff;
  const failed = failedGates(summary, exitCode, affectedBy);
  if (failed.diff && failed.selection) {
    if (!failOnThreshold) {
      return '_The changed lines and overall coverage are below the required minimum; not failing the check (`fail-on-threshold: false`)._';
    }
    return '_The changed lines and overall coverage are below the required minimum. Cover the changed lines and the regions listed above before merging._';
  }
  if (failed.selection) {
    if (!failOnThreshold) {
      return '_The changed lines are covered, but overall coverage is below the required minimum; not failing the check (`fail-on-threshold: false`)._';
    }
    return '_The changed lines are covered, but overall coverage is below the required minimum. Cover the regions listed above before merging._';
  }
  if (diff) {
    if (diff.met) {
      return diff.changed === 0
        ? '_The changed-lines gate passed without a measurable changed line to check._'
        : '_Changed lines meet the required minimum._';
    }
    if (!failOnThreshold) {
      return '_Changed-line coverage is below the required minimum; not failing the check (`fail-on-threshold: false`)._';
    }
    return '_Cover the changed lines listed above before merging, or lower `min-diff-coverage`._';
  }
  if (summary.met) return '_Coverage meets the required minimum._';
  if (!failOnThreshold) {
    return '_Coverage is below the required minimum; not failing the check (`fail-on-threshold: false`)._';
  }
  return '_Cover the regions above before merging, or lower `coverage.minimum-percent` in `.codecharter/config.yml`._';
}

/**
 * Maps a coverage exit code to a check-run conclusion. Exit code 1 means "below
 * the threshold" for whichever gate decided the run (the changed-lines gate when
 * one ran), so `fail-on-threshold: false` softens both alike.
 */
function coverageConclusion(exitCode, failOnThreshold) {
  if (exitCode === 0) return 'success';
  if (exitCode === 1) return failOnThreshold ? 'failure' : 'neutral';
  return 'failure';
}

/** The no-data title, naming the reason when the CLI gave one. */
function noDataTitle(summary) {
  return summary.noDataReason ? `No coverage data: ${noDataText(summary.noDataReason)}` : 'No coverage data';
}

/** One-line check-run title for a coverage run, naming the gate that decided it. */
function coverageTitle(exitCode, summary, affectedBy = false) {
  if (exitCode === 2 && summary.uninstrumented.length > 0) {
    return `Coverage incomplete: ${summary.uninstrumented.length} module(s) not instrumented`;
  }
  if (exitCode === 2 && summary.noDataReason) return noDataTitle(summary);
  if (exitCode === 2) return 'Tests failed or coverage was incomplete';
  if (exitCode === 3) return noDataTitle(summary);
  if (exitCode === 64) return 'Coverage could not run (usage, config, or environment error)';
  if (summary.percent === null) return noDataTitle(summary);
  const diff = summary.diff;
  const failed = failedGates(summary, exitCode, affectedBy);
  if (failed.diff && failed.selection) {
    const changed = summary.gates.diff.percent === null ? NO_PERCENT : `${summary.gates.diff.percent.toFixed(2)}%`;
    return `Coverage ${summary.percent.toFixed(2)}% and changed lines ${changed} are below the required minimum`;
  }
  if (failed.selection) {
    return `Coverage ${summary.percent.toFixed(2)}% is below the required minimum (changed lines met)`;
  }
  if (diff) {
    if (diff.changed === 0) return 'Diff coverage: no measurable changed lines (gate passed over 0 lines)';
    const shownDiff = `${diff.percent === null ? NO_PERCENT : `${diff.percent.toFixed(2)}%`} (${diff.covered}/${diff.changed} changed lines)`;
    return diff.met ? `Diff coverage ${shownDiff}` : `Diff coverage ${shownDiff} is below the required minimum`;
  }
  const shown = `${summary.percent.toFixed(2)}%`;
  return summary.met ? `Coverage ${shown}` : `Coverage ${shown} is below the required minimum`;
}

/** Writes the report to the job summary (best effort). */
async function writeSummary(markdown) {
  try {
    await core.summary.addRaw(markdown).write();
  } catch (err) {
    core.debug(`Could not write job summary: ${err}`);
  }
}

/** Upserts the sticky PR comment keyed by its marker. Never fails the build. */
async function upsertComment(token, marker, markdown) {
  if (!token) {
    core.warning('No github-token available; skipping the PR comment.');
    return;
  }
  const pr = github.context.payload.pull_request;
  if (!pr) {
    core.info('Not a pull_request event; skipping the PR comment (annotations and job summary still apply).');
    return;
  }

  const body = `${marker}\n${markdown}`;
  try {
    const octokit = github.getOctokit(token);
    const { owner, repo } = github.context.repo;
    const existing = await octokit.paginate(octokit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: pr.number,
      per_page: 100,
    });
    const mine = existing.find((c) => typeof c.body === 'string' && c.body.startsWith(marker));
    if (mine) {
      await octokit.rest.issues.updateComment({ owner, repo, comment_id: mine.id, body });
      core.info(`Updated the CodeCharter PR comment (#${mine.id}).`);
    } else {
      await octokit.rest.issues.createComment({ owner, repo, issue_number: pr.number, body });
      core.info('Posted the CodeCharter PR comment.');
    }
  } catch (err) {
    core.warning(
      `Could not post the PR comment (the workflow needs 'permissions: pull-requests: write'): ${
        err instanceof Error ? err.message : err
      }`
    );
  }
}

/**
 * GitHub check conclusion derived from the fail-on policy and counts. An
 * inconclusive run (`reach.isInconclusive`) is always a failure, whatever the
 * counts or `fail-on` say: zero findings from a run that could not establish
 * its rule sources is not a pass, and a branch protection rule that requires
 * the App's check must not be satisfiable by it.
 */
function conclusionFor(failOn, counts, reach) {
  if (reach && reach.isInconclusive) return 'failure';
  const f = (failOn || '').toLowerCase();
  if (f === 'never') return 'neutral';
  const blocking =
    f === 'error' ? counts.error : f === 'warn' || f === 'warning' ? counts.error + counts.warn : counts.total;
  return blocking > 0 ? 'failure' : 'success';
}

/** Short check-run title summarizing the counts, or the first inconclusive reason. */
function titleFor(counts, reach) {
  if (reach && reach.isInconclusive) return `Inconclusive: ${reach.reasons[0] || 'no reason was reported'}`;
  return counts.total === 0 ? 'No findings' : `${counts.error} error, ${counts.warn} warning, ${counts.info} info`;
}

/**
 * Publishes the result as the CodeCharter App via the portal. Returns true on
 * success; false (with an info log) when the App is not installed/linked or the
 * portal is unavailable, so the caller can fall back to the workflow token.
 * Never throws.
 */
async function publishViaPortal(portal, apiKey, payload) {
  try {
    const http = new HttpClient('codecharter-action');
    const res = await http.post(`${portal}/api/v1/ci/checks`, JSON.stringify(payload), {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    });
    await res.readBody();
    const status = res.message.statusCode || 0;
    if (status >= 200 && status < 300) {
      core.info('Published results as the CodeCharter app (branded check run + comment).');
      return true;
    }
    core.info(`CodeCharter app not used (portal returned HTTP ${status}); falling back to the workflow token.`);
    return false;
  } catch (err) {
    core.info(
      `CodeCharter app publish failed (${err instanceof Error ? err.message : err}); falling back to the workflow token.`
    );
    return false;
  }
}

/**
 * Resolves a version selector (latest, v1, v1.4) to a concrete version via the
 * portal's lightweight manifest endpoint, without downloading the archive.
 * Returns the parsed manifest ({ version, sha256, ... }) or null when the
 * endpoint is unavailable (older portal that 404s the route, non-2xx, invalid
 * body, or a network error), so the caller can fall back to its old behavior.
 */
async function fetchManifest(portal, platform, version, apiKey) {
  try {
    const http = new HttpClient('codecharter-action');
    const res = await http.get(`${portal}/api/v1/cli/${platform}/${version}/manifest`, {
      Authorization: `Bearer ${apiKey}`,
    });
    const status = res.message.statusCode || 0;
    const body = await res.readBody();
    if (status < 200 || status >= 300) return null;
    const manifest = JSON.parse(body);
    return manifest && typeof manifest.version === 'string' ? manifest : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the codecharter executable, using the Actions cache to avoid
 * re-downloading the (~50 MB) CLI archive between runs. The cached directory
 * holds only the generic binary — the minted license lives elsewhere and is
 * never cached. Caching is best-effort: any cache error falls back to a fresh
 * download, so it never breaks a run.
 *
 * With caching on, the CLI lives in the runner's tool cache, which several
 * self-hosted runners on one machine may share. A complete copy there (see
 * CLI_COMPLETE_MARKER) is reused as-is and never rewritten; a new copy is
 * assembled in a per-run staging directory and published by publishCli. The
 * Actions cache entry is restored into and saved from a runner-local transit
 * directory, never from the shared tool cache. With `cache: false` the CLI is
 * downloaded into the run's own temp directory and the tool cache is untouched.
 */
async function obtainCli({ portal, platform, version, apiKey, isWindows, tmp, cacheEnabled }) {
  const cacheBase = process.env.RUNNER_TOOL_CACHE || path.join(os.homedir() || tmp, '.codecharter');

  // Exact pins (1.2.3 / v1.2.3) are immutable. For a moving selector (latest,
  // v1, v1.4) resolve the concrete version up front so the cache is keyed by the
  // actual version: an unchanged version hits the cache (no re-download), and a
  // new release misses and re-downloads immediately. Requesting that resolved
  // version from the portal (rather than the selector) also closes the race
  // where a release lands between the manifest lookup and the download. If the
  // manifest endpoint is unavailable (older portal, network), fall back to a
  // per-day key so a hit never serves a stale build for long.
  const isExact = /^v?\d+\.\d+\.\d+$/.test(version);
  let keyVersion = version; // discriminates the cache entry
  let downloadVersion = version; // version requested from the portal
  let manifestSha = null; // archive SHA-256 from the manifest, if resolved
  if (!isExact && cacheEnabled) {
    const manifest = await fetchManifest(portal, platform, version, apiKey);
    if (manifest) {
      keyVersion = manifest.version;
      downloadVersion = manifest.version;
      manifestSha = (manifest.sha256 || '').toLowerCase() || null;
      core.debug(`Resolved CLI selector "${version}" to ${keyVersion} via the manifest endpoint.`);
    } else {
      const day = new Date().toISOString().slice(0, 10);
      keyVersion = `${version}-${day}`;
      core.debug(
        `CLI manifest lookup unavailable for "${version}" (older portal or network); ` +
          'falling back to a per-day cache key.'
      );
    }
  }

  const cliDir = path.join(cacheBase, 'codecharter-cli', platform, keyVersion);
  const cacheKey = `codecharter-cli-${platform}-${keyVersion}`;

  // A complete copy in the tool cache (this runner's, or one another runner on
  // the same machine shares) is used as-is: rewriting it would break any job
  // running from it right now.
  if (cacheEnabled) {
    const installed = completeExecutable(cliDir, isWindows);
    if (installed) {
      core.info(`Using the CodeCharter CLI from the tool cache (${platform}, ${keyVersion}).`);
      // Runs that only reuse a copy still clear what killed jobs left behind.
      await removeLeftoverCopies(cliDir, null);
      return installed;
    }
  }

  // Only use the cache when the Actions cache service is actually reachable;
  // on runners without it, isFeatureAvailable() is false and we skip quietly
  // instead of emitting the library's restore/save warnings every run.
  let canCache = cacheEnabled && cache.isFeatureAvailable();
  if (cacheEnabled && !canCache) {
    core.debug('Actions cache service is not available; downloading without cache.');
  }

  // The Actions cache stores entries as a tar compressed with zstd or gzip.
  // Self-hosted runners that have neither on PATH make saveCache fail late with
  // an opaque "Failed to save" / broken-pipe error. Detect it up front and skip
  // caching with an actionable note instead of letting the save blow up.
  if (canCache) {
    const hasCompressor = (await io.which('zstd', false)) || (await io.which('gzip', false));
    if (!hasCompressor) {
      canCache = false;
      core.warning(
        'Skipping the CodeCharter CLI cache: neither `zstd` nor `gzip` was found on the runner PATH, ' +
          'and the Actions cache needs one of them to compress entries. The CLI is downloaded fresh for ' +
          'this run, which does not affect the analysis. What to do: install zstd or gzip on the runner ' +
          'to enable caching, or set `cache: false` on this action to skip caching and silence this warning.'
      );
    }
  }

  // The copy this run assembles: a fresh staging sibling of the versioned
  // tool-cache directory (published atomically below), or with `cache: false`
  // a directory of this run's own that nothing else ever sees. It is created
  // only once the CLI is at hand (restored, or downloaded and verified), and
  // removed again if assembling it fails, so a failed run leaves nothing in
  // the shared tool cache.
  const installDir = cacheEnabled ? siblingPath(cliDir, 'staging') : path.join(tmp, 'cli');

  // The Actions cache restores into, and saves from, the path it was given, so
  // that path must stay stable across runs yet belong to this runner alone.
  const transitDir = path.join(process.env.RUNNER_TEMP || tmp, 'codecharter-cli', platform, keyVersion);
  let fromCache = false;
  if (canCache) {
    await io.rmRF(transitDir);
    await io.mkdirP(transitDir);
    try {
      if ((await cache.restoreCache([transitDir], cacheKey)) && findExecutable(transitDir, isWindows)) {
        fromCache = true;
        core.info(`Using cached CodeCharter CLI (${platform}, ${keyVersion}).`);
      }
    } catch (err) {
      core.debug(`Cache restore skipped: ${err instanceof Error ? err.message : err}`);
    }
  }

  let archive = null;
  if (!fromCache) {
    core.info(`Downloading CodeCharter CLI (${platform}, ${downloadVersion}) from ${portal}`);
    const url = `${portal}/api/v1/cli/${platform}/${downloadVersion}`;
    const downloaded = await downloadArchive(url, apiKey, tmp, isWindows);
    // Prefer the manifest's SHA-256 when we resolved one: it pins the cached
    // artifact to the exact version the cache key names. Otherwise trust the
    // download's own X-CodeCharter-Sha256 header.
    await verifySha(downloaded.archive, manifestSha || downloaded.expectedSha);
    archive = downloaded.archive;
  }

  let staged;
  try {
    await io.mkdirP(installDir);
    if (archive) {
      const extractDir = canCache ? transitDir : installDir;
      if (canCache) {
        // Drop whatever a failed restore may have left behind.
        await io.rmRF(transitDir);
        await io.mkdirP(transitDir);
      }
      if (isWindows) {
        await tc.extractZip(archive, extractDir);
      } else {
        await tc.extractTar(archive, extractDir);
      }
      if (!findExecutable(extractDir, isWindows)) {
        throw new Error('Extracted archive does not contain a codecharter executable.');
      }
    }
    if (canCache) fs.cpSync(transitDir, installDir, { recursive: true });

    staged = findExecutable(installDir, isWindows);
    if (!isWindows) fs.chmodSync(staged, 0o755);
    if (cacheEnabled) {
      // Written last: only a copy carrying the marker is ever reused.
      fs.writeFileSync(
        path.join(installDir, CLI_COMPLETE_MARKER),
        JSON.stringify({ version: keyVersion, sha256: manifestSha, completedAt: new Date().toISOString() })
      );
    }
  } catch (err) {
    await io.rmRF(installDir);
    throw err;
  }

  const exe = cacheEnabled ? await publishCli(installDir, cliDir, isWindows) : staged;

  if (canCache && !fromCache) {
    try {
      await cache.saveCache([transitDir], cacheKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/reserve|already exists|already been/i.test(msg)) {
        // A concurrent run stored the same key first; benign, no action needed.
        core.debug(`Cache save skipped (another run cached it first): ${msg}`);
      } else {
        // Non-fatal: the CLI is already downloaded for this run. But the
        // actions/cache library prints an opaque "Failed to save" warning, so
        // spell out the likely cause and the fix.
        core.warning(
          `Could not save the CodeCharter CLI to the Actions cache: ${msg}. ` +
            'This does not affect the analysis - the CLI was downloaded for this run. ' +
            'On self-hosted runners this is usually a missing `gzip` on PATH (the cache uses tar+gzip). ' +
            'What to do: install gzip on the runner, or set `cache: false` on this action to skip caching and silence this warning.'
        );
      }
    }
  }
  return exe;
}

/**
 * Coverage mode: runs `codecharter coverage`, reports the uncovered regions and
 * gates on the threshold. The CLI runs the tests itself, so this path only
 * shapes arguments, renders the report and maps the exit code to a verdict.
 */
async function runCoverage(ctx) {
  const { exe, env, workspace, tmp, portal, apiKey, options } = ctx;

  // Resolved before anything runs, so a misconfigured diff gate fails fast
  // instead of after a full test run.
  const diffArgs = await resolveCoverageDiffArgs(options, workspace);
  if (diffArgs === null) return;

  const affectedBy = diffArgs.includes('--affected-by');
  const jsonPath = options.reportOutput
    ? path.resolve(workspace, options.reportOutput)
    : path.join(tmp, 'coverage.json');
  const args = ['coverage', path.resolve(workspace, options.root || '.'), '--output-file', jsonPath];
  if (options.minCoverage) args.push('--min-coverage', options.minCoverage);
  if (options.skipTests) args.push('--skip-tests');
  if (options.resultsRoot) args.push('--results-root', path.resolve(workspace, options.resultsRoot));
  if (options.testTimeout) args.push('--test-timeout', options.testTimeout);
  args.push(...diffArgs);

  const hasDotnet = (await io.which('dotnet', false)) || process.env.DOTNET_ROOT;
  if (!hasDotnet) {
    core.warning(
      'No .NET SDK detected on the runner. The coverage gate runs `dotnet test`, which needs one. ' +
        'What to do: add `- uses: actions/setup-dotnet@v4` (with your target `dotnet-version`) before this action.'
    );
  }

  const code = await exec.exec(exe, args, { env, ignoreReturnCode: true });

  const report = readJson(jsonPath);
  const summary = coverageSummary(report);
  // A run without a verdict (no data, or an exit code that is not a gate result)
  // publishes empty outputs, which is distinct from a `false` verdict.
  const noVerdict = Boolean(summary.noDataReason) || code === 2 || code === 3;
  core.setOutput('coverage-percent', noVerdict || summary.percent === null ? '' : summary.percent);
  core.setOutput('coverage-met', noVerdict ? '' : String(summary.met));
  core.setOutput('coverage-uncovered-regions', summary.regions.length);
  if (options.reportOutput) core.setOutput('coverage-report-path', jsonPath);
  setDiffCoverageOutputs(summary.diff, noVerdict);
  if (diffArgs.length > 0 && report && !summary.diff && (code === 0 || code === 1)) {
    // Without the section the result cannot show how many changed lines were
    // checked, so the verdict must not pass silently as a diff gate.
    core.warning(
      'A changed-lines gate was requested (`--git-ref`), but the coverage report has no `diffCoverage` section, ' +
        'so the result below is the whole-solution gate. What to do: use a CLI with changed-line coverage ' +
        'support (`version: latest`).'
    );
  }

  const repoFull = process.env.GITHUB_REPOSITORY || `${github.context.repo.owner}/${github.context.repo.repo}`;
  const { headSha, linkSha } = await reportShas(workspace);
  const titleSuffix = options.commentKey || options.root || '';
  const discriminator =
    options.commentKey || [process.env.GITHUB_WORKFLOW, process.env.GITHUB_JOB, 'coverage'].filter(Boolean).join(' / ');
  // A narrowed run covers only the affected test projects, so its numbers must
  // not replace the repository badge: the badge comes from unfiltered runs only.
  const badgeSkipped = Boolean(options.badge) && affectedBy;
  const markdown = buildCoverageComment(summary, workspace, {
    repoFull,
    sha: linkSha,
    titleSuffix,
    failOnThreshold: options.failOnThreshold,
    exitCode: code,
    affectedBy,
    badgeSkipped,
  });
  await writeSummary(markdown);

  const published = await publishViaPortal(
    portal,
    apiKey,
    withBadge(
      {
        repository: repoFull,
        headSha,
        pullNumber: github.context.payload.pull_request?.number ?? null,
        checkName: titleSuffix ? `CodeCharter Coverage / ${titleSuffix}` : 'CodeCharter Coverage',
        conclusion: coverageConclusion(code, options.failOnThreshold),
        title: coverageTitle(code, summary, affectedBy),
        summary: markdown,
        annotations: [],
        comment: options.wantComment,
        commentKey: discriminator,
      },
      options.badge && !affectedBy,
      () => coverageBadgePayload(summary, noVerdict)
    )
  );
  if (!published && options.wantComment) {
    await upsertComment(options.githubToken, commentMarker(discriminator), markdown);
  }

  if (code === 0) return;
  const failed = failedGates(summary, code, affectedBy);
  if (failed.diff && failed.selection) {
    const d = summary.gates.diff;
    const detail =
      `Changed-line coverage is ${d.percent === null ? NO_PERCENT : `${d.percent.toFixed(2)}%`} ` +
      `(${d.covered} of ${d.measured} changed lines), below the required ${d.required ?? 100}%, and ` +
      `overall coverage is ${summary.percent === null ? NO_PERCENT : `${summary.percent.toFixed(2)}%`}, ` +
      `below the required ${summary.required ?? 100}% (threshold from \`${summary.source}\`).`;
    if (options.failOnThreshold) {
      core.setFailed(
        `${detail} What to do: cover the changed lines and the regions listed above, or pass lower \`min-diff-coverage\` and \`min-coverage\`.`
      );
    } else {
      core.info(`${detail} Not failing the build (fail-on-threshold: false).`);
    }
    return;
  }
  if (failed.selection) {
    const detail =
      `The changed lines are covered, but overall coverage is ${summary.percent === null ? NO_PERCENT : `${summary.percent.toFixed(2)}%`}, ` +
      `below the required ${summary.required ?? 100}% (threshold from \`${summary.source}\`).`;
    if (options.failOnThreshold) {
      core.setFailed(`${detail} What to do: cover the regions listed above, or pass a lower \`min-coverage\`.`);
    } else {
      core.info(`${detail} Not failing the build (fail-on-threshold: false).`);
    }
    return;
  }
  if (code === 1 && summary.diff) {
    const d = summary.diff;
    const detail =
      `Changed-line coverage is ${d.percent === null ? NO_PERCENT : `${d.percent.toFixed(2)}%`} ` +
      `(${d.covered} of ${d.changed} changed lines), below the required ${d.required ?? 100}% ` +
      `(threshold from \`${d.source}\`).`;
    if (options.failOnThreshold) {
      core.setFailed(
        `${detail} What to do: cover the changed lines listed above, or pass a lower \`min-diff-coverage\`.`
      );
    } else {
      core.info(`${detail} Not failing the build (fail-on-threshold: false).`);
    }
    return;
  }
  if (code === 1) {
    const detail =
      `Coverage is ${summary.percent === null ? NO_PERCENT : `${summary.percent.toFixed(2)}%`}, below the required ` +
      `${summary.required ?? 100}% (threshold from \`${summary.source}\`).`;
    if (options.failOnThreshold) {
      core.setFailed(
        `${detail} What to do: cover the regions listed above, or lower \`coverage.minimum-percent\` in ` +
          '`.codecharter/config.yml` (or pass a different `min-coverage`).'
      );
    } else {
      core.info(`${detail} Not failing the build (fail-on-threshold: false).`);
    }
    return;
  }
  if (code === 2 && summary.uninstrumented.length > 0) {
    const names = summary.uninstrumented.map((m) => (m.reason ? `${m.module} (${m.reason})` : m.module)).join('; ');
    core.setFailed(
      `The coverage gate failed closed: coverlet did not instrument ${summary.uninstrumented.length} module(s) ` +
        `the run expected to measure, so their lines never reached the gate: ${names}. ` +
        "What to do: make sure each module's PDB sits next to it and its source paths exist on the runner " +
        '(deterministic builds), then re-run; see `uninstrumentedModules` in the coverage report.'
    );
    return;
  }
  if (code === 2) {
    const reason = summary.noDataReason ? ` Reason: ${noDataText(summary.noDataReason)}.` : '';
    const todo = summary.noDataReason
      ? 'What to do: fix the cause named in the reason; the gate only evaluates a complete run.'
      : 'What to do: fix the failing tests shown above; the gate only evaluates a complete run.';
    core.setFailed(
      `The coverage run failed because tests failed or the coverage data was incomplete.${reason} ${todo}`
    );
    return;
  }
  if (code === 3 && summary.scope && summary.scope.crossCheckFailureFile) {
    core.setFailed(
      `The \`affected-by\` completeness check failed: the changed file ` +
        `${displayPath(summary.scope.crossCheckFailureFile, workspace)} has no coverage data in the selected test ` +
        'projects, so this selection cannot gate it. What to do: reference its project from a test project, add ' +
        'it to `coverage.exclude` if it is not meant to be tested, or run without `affected-by`.'
    );
    return;
  }
  if (code === 3) {
    const reason = summary.noDataReason ? ` Reason: ${noDataText(summary.noDataReason)}.` : '';
    core.setFailed(
      `The coverage run produced no coverage data.${reason} What to do: make sure every test project references ` +
        '`coverlet.collector`, and that the `coverage-root` input points at the tree that contains them.'
    );
    return;
  }
  core.setFailed(
    `The coverage run could not start (exit code ${code === null ? 'null (process terminated)' : code}). ` +
      'Common causes are a missing .NET SDK, an unwritable report path, or an invalid `.codecharter` config. ' +
      (diffArgs.length > 0
        ? 'The changed-lines gate (`diff`) also needs a CLI that supports `coverage --git-ref` (`version: latest`) ' +
          'and the compared commits in the checkout (`actions/checkout` with `fetch-depth: 0`). '
        : '') +
      'Check the messages above.'
  );
}

/**
 * Publishes the changed-lines gate as step outputs. All of them are empty when
 * no diff gate ran; after a gate over zero changed lines the percent stays
 * empty while the line counts say 0, so the reach of the gate is visible.
 */
function setDiffCoverageOutputs(diff, noVerdict = false) {
  core.setOutput('diff-coverage-percent', !noVerdict && diff && diff.percent !== null ? diff.percent : '');
  core.setOutput('diff-coverage-met', !noVerdict && diff ? String(diff.met) : '');
  core.setOutput('diff-coverage-changed-lines', diff ? diff.changed : '');
  core.setOutput('diff-coverage-covered-lines', diff ? diff.covered : '');
  core.setOutput('diff-coverage-uncovered-regions', diff ? diff.regions.length : '');
}

async function run() {
  const apiKey = core.getInput('api-key', { required: true });
  core.setSecret(apiKey);

  const mode = (core.getInput('mode') || 'analyze').toLowerCase();
  if (mode !== 'analyze' && mode !== 'coverage') {
    core.setFailed(`Unknown \`mode\`: "${mode}". Valid values are \`analyze\` (default) and \`coverage\`.`);
    return;
  }

  let solution = core.getInput('solution');
  const rules = core.getInput('rules');
  const rulesOnly = (core.getInput('rules-only') || 'false').toLowerCase() === 'true';
  const requireRules = (core.getInput('require-rules') || 'false').toLowerCase() === 'true';

  // `--rules-only` without `--rules` is a CLI usage error the CLI itself turns
  // into exit code 2 ("inconclusive") — but only after the download and the
  // run. Catch it here instead, before spending either.
  if (rulesOnly && !rules.trim()) {
    core.setFailed(
      '`rules-only: true` requires `rules` to be set — it restricts the run to that ' +
        'directory and ignores `profiles:`/`rules:` from `.codecharter/config.yml`, so ' +
        'there is nothing to run against otherwise. Set `rules` to your rules directory, ' +
        'or drop `rules-only`.'
    );
    return;
  }
  const failOn = core.getInput('fail-on') || 'error';
  const severity = core.getInput('severity-threshold') || 'info';
  const version = core.getInput('version') || 'latest';
  const portal = (core.getInput('portal-base-url') || 'https://codecharter.tools').replace(/\/+$/, '');
  const githubToken = core.getInput('github-token');
  const wantComment = (core.getInput('comment') || 'true').toLowerCase() !== 'false';
  const commentKey = core.getInput('comment-key');
  const sarifOutput = core.getInput('sarif-output');
  const wantCache = (core.getInput('cache') || 'true').toLowerCase() !== 'false';
  const diffInput = core.getInput('diff');
  const baselineInput = core.getInput('baseline');
  const wantTelemetry = (core.getInput('telemetry') || 'false').toLowerCase() === 'true';
  const wantBadge = (core.getInput('badge') || 'false').toLowerCase() === 'true';

  const isWindows = process.platform === 'win32';
  const platform = resolvePlatform();
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();

  // With no explicit input, auto-discover a project to analyze: prefer a
  // solution file (.sln/.slnx), fall back to a .csproj, and pick the
  // shallowest/alphabetically-first candidate so the choice is stable.
  if (mode !== 'coverage' && !solution.trim()) {
    const candidates = discoverSolutions(workspace);
    if (candidates.length === 0) {
      core.setFailed(
        'No `solution` input was given and no .sln, .slnx, or .csproj file was found in the repository. ' +
          'What to do: set the `solution` input to a path relative to the repository root, or make sure ' +
          'the code is checked out before this step (e.g. `- uses: actions/checkout@v4`).'
      );
      return;
    }
    solution = candidates[0];
    if (candidates.length > 1) {
      // Cap the listing so a monorepo with hundreds of projects does not flood
      // the log; the chosen file is always shown first.
      const shown = candidates.slice(0, 10);
      const more = candidates.length - shown.length;
      const list = shown.join(', ') + (more > 0 ? `, and ${more} more` : '');
      core.warning(
        `Found ${candidates.length} project files; analyzing "${solution}". ` +
          `Set the \`solution\` input to choose explicitly. Candidates: ${list}.`
      );
    }
    core.info(`Auto-discovered solution: ${solution}`);
  }

  // A misconfigured timeout or changed-lines gate fails here, before the CLI download.
  const testTimeout = core.getInput('test-timeout');
  if (mode === 'coverage') {
    if (testTimeout && !isTestTimeoutInput(testTimeout)) {
      core.setFailed(`Invalid \`test-timeout\` "${testTimeout}": use a whole number of seconds from 1 to 86400.`);
      return;
    }
    const rangeFlagInputs = {
      affectedBy: core.getInput('affected-by'),
      failOnUnmeasuredProjects: core.getInput('fail-on-unmeasured-projects'),
    };
    if (
      !validateRangeFlagValues(rangeFlagInputs) ||
      !validateCoverageDiffInputs(
        diffInput,
        core.getInput('min-diff-coverage'),
        workspace,
        enabledRangeFlags(rangeFlagInputs)
      )
    ) {
      return;
    }
  }

  // Everything lives under one temp dir so the binary and the short-lived
  // license are removed together in finally, on every exit path.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codecharter-'));
  try {
    const exe = await obtainCli({
      portal,
      platform,
      version,
      apiKey,
      isWindows,
      tmp,
      cacheEnabled: wantCache && version !== 'local',
    });

    // The CLI (>= v1.0.3) mints its own short-lived (24h) license before the
    // license gate when CODECHARTER_API_KEY is set, fetching it with the API key
    // as the only credential. XDG_CONFIG_HOME (the renewer's highest-precedence
    // cache location, cross-OS) points at the ephemeral temp dir, so the minted
    // license is isolated and removed with it - no long-lived license ever
    // lands on the runner. Revoking the API key disables CI within <= 24h.
    const configDir = path.join(tmp, 'config');
    await io.mkdirP(configDir);
    const env = {
      ...process.env,
      CODECHARTER_API_KEY: apiKey,
      CODECHARTER_PORTAL_URL: portal,
      CODEGUARD_API_KEY: apiKey,
      CODEGUARD_PORTAL_URL: portal,
      XDG_CONFIG_HOME: configDir,
    };

    if (mode === 'coverage') {
      await runCoverage({
        exe,
        env,
        workspace,
        tmp,
        portal,
        apiKey,
        options: {
          root: core.getInput('coverage-root'),
          minCoverage: core.getInput('min-coverage'),
          diff: diffInput,
          minDiffCoverage: core.getInput('min-diff-coverage'),
          affectedBy: core.getInput('affected-by'),
          failOnUnmeasuredProjects: core.getInput('fail-on-unmeasured-projects'),
          skipTests: (core.getInput('skip-tests') || 'false').toLowerCase() === 'true',
          resultsRoot: core.getInput('results-root'),
          testTimeout,
          failOnThreshold: (core.getInput('fail-on-threshold') || 'true').toLowerCase() !== 'false',
          reportOutput: core.getInput('coverage-report'),
          badge: wantBadge,
          wantComment,
          commentKey,
          githubToken,
        },
      });
      return;
    }

    // One analyze run, several outputs (CLI >= v1.0.6): github-annotations to
    // stdout for inline PR annotations, json to a temp file for the comment and
    // findings outputs, and optionally sarif to the workspace for Code Scanning.
    const jsonPath = path.join(tmp, 'results.json');
    const sarifPath = sarifOutput && sarifOutput.trim() ? path.resolve(workspace, sarifOutput.trim()) : null;

    const args = [
      'analyze',
      // resolve (not join) so an absolute `solution` is used as-is instead of
      // being appended to the workspace, which would produce a doubled path
      // like `<workspace>\C:\...\App.sln`. Relative inputs resolve against the
      // workspace exactly as before.
      path.resolve(workspace, solution),
      '--workspace-root',
      workspace,
      '--severity',
      severity,
      '--output',
      'github-annotations',
      '--output',
      `json:${jsonPath}`,
    ];
    if (sarifPath) {
      // Never let a SARIF from an earlier run survive: if the CLI crashes or the
      // run is inconclusive, a stale file at this path (self-hosted runners keep
      // their workspace) could otherwise be uploaded as this run's result.
      fs.rmSync(sarifPath, { force: true });
      args.push('--output', `sarif:${sarifPath}`);
    }
    if (rules && rules.trim()) {
      // Same absolute-vs-relative handling as the solution path above. With a
      // CLI >= 1.6.4 this ADDS to whatever `.codecharter/config.yml` already
      // resolves (`profiles:` and `rules:`); `--rules-only` (guarded above to
      // require `rules`) restores the pre-1.6.4 exclusive behavior.
      args.push('--rules', path.resolve(workspace, rules.trim()));
      if (rulesOnly) args.push('--rules-only');
    } else {
      // No explicit `rules` input: the CLI resolves rules itself, from
      // `.codecharter/config.yml` — a `profiles:` list (resolved from the
      // portal) and/or a `rules:` list of local directories (CLI >= 1.6.4,
      // paths relative to the repo root). A CLI < 1.6.4 additionally probes an
      // undeclared `rules/` directory in the repo root implicitly; that
      // implicit lookup (and the bundled-samples fallback) is gone from 1.6.4
      // on, so an undeclared `rules/` directory is no longer picked up there —
      // it must be declared under `rules:` in config.yml instead. We check the
      // repo-root `rules/` directory anyway (best-effort for older/pinned
      // CLIs) alongside both config keys, so the warning fires only when there
      // is genuinely no rule source we can see, and `require-rules` refuses
      // only that case.
      const localRules = path.join(workspace, 'rules');
      const hasLocalRules = fs.existsSync(localRules) && fs.statSync(localRules).isDirectory();
      const hasProfiles = hasConfiguredProfiles(workspace);
      const hasRulesKey = hasConfiguredRulesKey(workspace);
      if (!hasLocalRules && !hasProfiles && !hasRulesKey) {
        const detail =
          'No `rules` input was set, no `rules/` directory exists in the repository root, and ' +
          '`.codecharter/config.yml` declares neither `profiles:` nor `rules:`, so CodeCharter has no ' +
          'rule source to run against. What to do: add a platform profile to `.codecharter/config.yml` ' +
          'under `profiles:`, declare a rules directory there under `rules:` (CLI >= 1.6.4), or point ' +
          'the `rules` input at your rules directory.';
        if (requireRules) {
          core.setFailed(detail + ' This step has `require-rules: true`, which forbids running with no rule source.');
          return;
        }
        core.warning(detail);
      }
    }
    if (failOn !== 'never') {
      args.push('--fail-on', failOn);
    }

    // Diff mode: scope findings (and the fail-on gate) to changed lines only.
    // A null result means the input was invalid or the diff failed; the helper
    // already called setFailed, so stop here.
    const diffArgs = await resolveDiffArgs(diffInput, workspace, tmp);
    if (diffArgs === null) return;
    args.push(...diffArgs);

    // Baseline mode: gate only on findings not already recorded in the baseline.
    // The CLI handles a missing file (warns, analyzes everything) and a corrupt
    // file (exits 2); we just resolve the path (absolute as-is, relative against
    // the workspace) and pass it through. Composes with diff mode.
    if (baselineInput && baselineInput.trim()) {
      args.push('--baseline', path.resolve(workspace, baselineInput.trim()));
    }

    // Opt-in telemetry: pass --telemetry so the run sends one anonymous usage
    // event (tool name, latency bucket, per-rule finding counts, hashed workspace
    // id) using the license the CLI already mints from the api-key. Off by
    // default; no source, paths, or code are ever sent.
    if (wantTelemetry) {
      args.push('--telemetry');
    }

    // CodeCharter loads the solution through MSBuild and locates a .NET SDK via
    // Microsoft.Build.Locator; without one it aborts. Warn early (advisory
    // only - the SDK may be discoverable via DOTNET_ROOT without being on PATH).
    const hasDotnet = (await io.which('dotnet', false)) || process.env.DOTNET_ROOT;
    if (!hasDotnet) {
      core.warning(
        'No .NET SDK detected on the runner. CodeCharter needs one to analyze the solution. ' +
          'What to do: add `- uses: actions/setup-dotnet@v4` (with your target `dotnet-version`) ' +
          'before this action if the analysis fails. See the action README, section "Requirements".'
      );
    }

    // Capture output so a missing-SDK crash can be turned into an actionable
    // message; exec still streams everything (including annotations) to the log.
    let output = '';
    const append = (data) => {
      output += data.toString();
    };
    const code = await exec.exec(exe, args, {
      env,
      ignoreReturnCode: true,
      listeners: { stdout: append, stderr: append },
    });

    // Report findings regardless of the exit code, so they still surface when
    // fail-on trips the gate (a non-zero exit with real findings).
    const parsed = readJson(jsonPath);
    const report = isUsableReport(parsed) ? parsed : null;
    const reach = report ? reachFromReport(report) : null;
    const inconclusive = reach !== null && reach.isInconclusive;
    if (report) {
      const counts = tally(report);
      core.setOutput('findings-total', counts.total);
      core.setOutput('findings-error', counts.error);
      core.setOutput('findings-warn', counts.warn);
      core.setOutput('findings-info', counts.info);
      core.setOutput('inconclusive', inconclusive ? 'true' : 'false');

      // An inconclusive run (CLI >= 1.6.4) cannot vouch for its rule sources, so
      // its SARIF must not reach Code Scanning: uploaded under the main category
      // it would close every open alert the run failed to re-evaluate. The file
      // is removed and `sarif-path` is left unset, so no upload step can pick it up.
      const sarifSkipped = Boolean(sarifPath) && inconclusive;
      if (sarifSkipped) fs.rmSync(sarifPath, { force: true });
      else if (sarifPath) core.setOutput('sarif-path', sarifPath);

      const repoFull = process.env.GITHUB_REPOSITORY || `${github.context.repo.owner}/${github.context.repo.repo}`;
      const { headSha, linkSha } = await reportShas(workspace);
      // Discriminate this run's comment so multiple CodeCharter steps in one PR
      // (different workflows/jobs/solutions, or an explicit comment-key) keep
      // separate comments. Stable across re-runs of the same logical job.
      // Use a workspace-relative, slash-normalized solution path so the marker
      // does not embed an absolute runner path: on self-hosted runners the same
      // job can land in different working directories (e.g. C:\runners\1 vs
      // C:\runners\3), which would otherwise yield a different marker each run
      // and post a duplicate comment instead of updating the existing one.
      const solutionKey = path.relative(workspace, path.resolve(workspace, solution)).split(path.sep).join('/');
      const discriminator =
        commentKey || [process.env.GITHUB_WORKFLOW, process.env.GITHUB_JOB, solutionKey].filter(Boolean).join(' / ');
      const titleSuffix = commentKey || solution;
      const markdown = buildComment(report, counts, workspace, {
        severityThreshold: severity,
        repoFull,
        sha: linkSha,
        titleSuffix,
        failOn,
      });
      await writeSummary(
        sarifSkipped
          ? `${markdown}\n\n> The SARIF file was not produced: this run was inconclusive, and uploading it would ` +
              'close open Code Scanning alerts the run could not re-evaluate.\n'
          : markdown
      );

      // Prefer publishing as the CodeCharter App via the portal: a branded check
      // run + comment, no GitHub token on the runner and no pull-requests: write
      // needed. Fall back to the workflow-token comment when the App is not
      // installed/linked or the portal is unavailable, so repos without the App
      // keep working unchanged.
      const published = await publishViaPortal(
        portal,
        apiKey,
        withBadge(
          {
            repository: repoFull,
            headSha,
            pullNumber: github.context.payload.pull_request?.number ?? null,
            checkName: titleSuffix ? `CodeCharter / ${titleSuffix}` : 'CodeCharter',
            conclusion: conclusionFor(failOn, counts, reach),
            title: titleFor(counts, reach),
            summary: markdown,
            annotations: [],
            comment: wantComment,
            commentKey: discriminator,
          },
          // No badge for an inconclusive run: its counts are not a result.
          wantBadge && !inconclusive,
          () => analysisBadgePayload(counts)
        )
      );

      if (!published && wantComment) {
        await upsertComment(githubToken, commentMarker(discriminator), markdown);
      }
    }

    // An inconclusive report, or none usable, fails the step even on exit code 0; the
    // inconclusive case matches the failing check run it produced above.
    // Without a report, the log still tells an inconclusive run (no rule
    // source at all) apart from a crash.
    const logReasons = report ? null : inconclusiveReasonsFromLog(output);
    if (logReasons) core.setOutput('inconclusive', 'true');
    if (code !== 0 || inconclusive || !report) {
      if (/Path to dotnet executable is not set|Microsoft\.Build\.Locator|MSBuildLocator/i.test(output)) {
        core.error(
          'CodeCharter could not find a .NET SDK on the runner (needed to load the solution via MSBuild). ' +
            'What to do: add a setup step before this action, e.g.:\n' +
            '      - uses: actions/setup-dotnet@v4\n' +
            "        with:\n          dotnet-version: '9.0.x'\n" +
            'See the action README, section "Requirements".'
        );
      } else if (
        /Lösungsdatei nicht gefunden|[Ss]olution file (was )?not found|could not (find|locate).{0,40}\.(sln|slnx|csproj)|\.(sln|slnx|csproj)["']?\s*(was )?not found/i.test(
          output
        )
      ) {
        core.error(
          `CodeCharter could not find the project file at the resolved path. The "solution" input was ` +
            `"${solution}". What to do:\n` +
            '      - Give a path RELATIVE to the repository root (e.g. `solution: samples/Samples.sln`), ' +
            'not an absolute path and not prefixed with ${{ github.workspace }}.\n' +
            '      - Or leave `solution` empty to auto-discover the first .sln/.slnx (or .csproj) in the repo.\n' +
            '      - Make sure the code is checked out before this step (actions/checkout) so the file exists.\n' +
            'See the action README, section "Inputs".'
        );
      }

      // An inconclusive run (CLI >= 1.6.4, exit code 2) is neither the fail-on
      // gate tripping on findings nor a crash: no rule source resolved, or a
      // declared one failed to (stale lock, config pin drift, …). Report it as
      // its own failure mode, independent of `fail-on`/`fail-on: never`, so it
      // is never mistaken for "0 findings, gate satisfied".
      if (logReasons) {
        const noSource = logReasons.includes('no-rule-source');
        core.setFailed(
          `CodeCharter's run was inconclusive (exit code ${code}): ` +
            `${logReasons.length ? logReasons.join(', ') : 'no reason was reported'}. The CLI wrote no report, so ` +
            'no check, comment or SARIF was produced. ' +
            (noSource
              ? 'No rule source resolved, so nothing was checked. What to do: declare a `profiles:` or `rules:` ' +
                'entry in `.codecharter/config.yml`, or set the `rules` input.'
              : 'What to do: check the CodeCharter log above for the specific cause.') +
            ' See the action README, section "Rules resolution".'
        );
      } else if (inconclusive) {
        const reasons = reach.reasons.length ? reach.reasons.join(', ') : 'no reason was reported';
        const driftDetail = [
          ...formatDrift(reach.drift),
          ...formatUnresolvedSources(reach).map((u) => `unresolved: ${u}`),
          ...reach.detail,
        ].join('; ');
        core.setFailed(
          `CodeCharter's run was inconclusive (exit code ${code}): ${reasons}` +
            `${driftDetail ? ` — ${driftDetail}` : ''}. This is independent of \`fail-on\` — the CLI could ` +
            'not establish that its rule sources actually resolved. What to do: check the CodeCharter log ' +
            'above for the specific cause (e.g. a stale `codecharter.lock.json` needing `codecharter ' +
            'update`, a config pin drift, or no resolvable rule source at all). See the action README, ' +
            'section "Rules resolution".'
        );
      } else if (failOn === 'never' && report) {
        core.info(`CodeCharter found ${tally(report).total} finding(s); not failing the build (fail-on: never).`);
      } else if (report) {
        // A report exists: the non-zero exit is the fail-on gate tripping on
        // findings, not a crash. Say so and how to change the threshold.
        const c = tally(report);
        core.setFailed(
          `CodeCharter found ${c.error} error / ${c.warn} warning / ${c.info} info finding(s) and the ` +
            `\`fail-on: ${failOn}\` gate failed the build. What to do: fix the findings above, or relax ` +
            '`fail-on` (`warn`, `info`, or `never`) to stop them from failing the build.'
        );
      } else if (code === CLI_EXIT_CONFIG_INVALID) {
        // The CLI rejected its configuration before analyzing anything; its
        // stderr names the file and the error.
        const errors = configErrorsFromLog(output);
        const files = [...new Set(errors.map((e) => e.file))];
        const shown = errors.slice(0, 5).map((e) => `${e.file}: ${e.error.replace(/\.$/, '')}`);
        const more = errors.length - shown.length;
        core.setFailed(
          `CodeCharter rejected its configuration (exit code ${code}), so nothing was analyzed and no check, ` +
            'comment or SARIF was produced' +
            (shown.length
              ? `: ${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}. `
              : '. The CLI did not name the error; see the CodeCharter log above. ') +
            `What to do: fix ${files.length ? files.map((f) => `\`${f}\``).join(', ') : '`.codecharter/config.yml`'} ` +
            'as the error says (a `.codecharter/config.local.yml` next to it is read too), then re-run.'
        );
      } else {
        // No report: a real failure (crash, missing SDK, bad solution path,
        // license or download error). The specific cause was already surfaced
        // by the branches above when recognized; otherwise point at the log.
        const shown = code === null ? 'null (the CodeCharter process was terminated)' : code;
        core.setFailed(
          `CodeCharter failed (exit code ${shown}) without producing results. ` +
            'Check the messages above for the cause - common ones are a missing .NET SDK, ' +
            'an invalid `solution` path, or a license/download error.'
        );
      }
    }
  } finally {
    await io.rmRF(tmp);
  }
}

/**
 * True when this module is the process entry point (node dist/index.js on the
 * runner) rather than being imported from a test, so `run()` starts only in the
 * former case.
 *
 * A plain `import.meta.url === pathToFileURL(process.argv[1]).href` string
 * compare is too fragile: on a runner whose work directory is reached through a
 * junction/symlink (some self-hosted Windows runners expose the same tree as
 * both `C:\runner-cache\...` and `C:\github-runner\...`), Node resolves
 * `import.meta.url` to the realpath while `process.argv[1]` keeps the
 * unresolved path, so the two differ and the action silently no-ops — passing
 * the check without ever analyzing anything. Windows also varies the
 * drive-letter case between the two.
 *
 * So: take the fast exact-URL path first (the common Linux/macOS case, and a
 * safe fallback if realpath ever throws), then compare the canonical realpaths,
 * case-insensitively on Windows where the filesystem is case-insensitive.
 */
function isMainModule(moduleUrl, entryArg) {
  if (!entryArg) return false;
  if (moduleUrl === pathToFileURL(entryArg).href) return true;
  try {
    const self = fs.realpathSync(fileURLToPath(moduleUrl));
    const entry = fs.realpathSync(entryArg);
    return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  run().catch((err) => core.setFailed(err instanceof Error ? err.message : String(err)));
}

// Exported for unit tests. The pure helpers carry the action's logic (severity
// mapping, path normalization, comment rendering, gate decisions); exporting
// them lets the tests exercise every branch and edge case without spinning up
// the whole action.
export {
  escapeInline,
  run,
  runCoverage,
  coverageSummary,
  diffCoverageSummary,
  meetsThreshold,
  resolveEventRange,
  resolveCoverageGitRef,
  resolveCoverageDiffArgs,
  enabledRangeFlags,
  validateRangeFlagValues,
  coverageScopeSummary,
  failedGates,
  selectionGateFailed,
  affectedSelectionLines,
  validateCoverageDiffInputs,
  isPercentInput,
  testCountsFor,
  testTableRows,
  projectFailed,
  projectResultCell,
  sortTestProjects,
  floorPercent,
  buildBadgePayload,
  withBadge,
  coverageBadgePayload,
  analysisBadgePayload,
  buildCoverageComment,
  coverageFooterLine,
  coverageConclusion,
  coverageTitle,
  uninstrumentedModules,
  isMainModule,
  commentMarker,
  resolvePlatform,
  downloadArchive,
  verifySha,
  findExecutable,
  completeExecutable,
  publishCli,
  removeLeftoverCopies,
  CLI_COMPLETE_MARKER,
  discoverSolutions,
  hasConfiguredProfiles,
  hasConfiguredRulesKey,
  reachFromReport,
  inconclusiveReasonsFromLog,
  configErrorsFromLog,
  formatRuleSources,
  formatDrift,
  formatUnresolvedSources,
  reachDetail,
  resolveDiffArgs,
  fetchManifest,
  obtainCli,
  publishViaPortal,
  upsertComment,
  writeSummary,
  readJson,
  tally,
  severityLabel,
  displayPath,
  minSeverityColor,
  severityBadge,
  locationLink,
  severityRank,
  failOnColor,
  failOnBadge,
  footerLine,
  buildComment,
  conclusionFor,
  titleFor,
  PLATFORMS,
  MAX_COMMENT_ROWS,
  MAX_COMMENT_CHARS,
};

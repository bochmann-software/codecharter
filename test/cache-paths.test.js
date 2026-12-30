// The Actions cache resolves the directory it saves through @actions/glob, whose minimatch version is set by the
// `overrides` entry of package.json. The other tests stub the cache, so a version without the API that
// @actions/glob calls would only show up as "Could not save the CodeCharter CLI to the Actions cache".

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as glob from '@actions/glob';

test('the path lookup of the Actions cache finds the directory to save', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-cache-')));
  // The lookup asks minimatch about the children of the directory, so it must not be empty.
  fs.writeFileSync(path.join(dir, 'codecharter'), '');
  try {
    const globber = await glob.create(dir, { implicitDescendants: false });
    assert.deepEqual(await globber.glob(), [dir]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

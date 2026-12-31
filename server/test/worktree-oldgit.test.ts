import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { tempRepo, write } from './gitRepo.ts';

// git 2.16 has no `git worktree remove`: a wrapper that reports that version and
// passes everything else to the real git
const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-oldgit-'));
fs.writeFileSync(path.join(data, 'git'), `#!/bin/sh\nif [ "$1" = --version ]; then echo "git version 2.16.6"; exit 0; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${data}${path.delimiter}${process.env.PATH}`;
process.env.STUDIO_DATA = data;
process.env.STUDIO_DB = path.join(data, 'studio.db');

const { buildBlocker } = await import('../src/worktrees.ts');

describe.skipIf(process.platform === 'win32')('Build in worktree with an old git', () => {
  it('is blocked, naming the git version it needs', async () => {
    const r = tempRepo();
    write(r.dir, 'openspec/changes/foo/proposal.md', '# Why\n');
    r.sh('add', '.');
    r.sh('commit', '-q', '-m', 'propose foo');
    expect(await buildBlocker(r.dir, 'foo')).toMatch(/git 2\.17 or later/);
  });
});

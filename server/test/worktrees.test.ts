import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempRepo, write } from './gitRepo.ts';

const { worktreeOf, worktreesOf } = await import('../src/worktrees.ts');

/** A repo whose main branch has the committed change `foo`. */
function repoWithChange(change = 'foo') {
  const r = tempRepo();
  write(r.dir, `openspec/changes/${change}/proposal.md`, '# Why\n');
  r.sh('add', '.');
  r.sh('commit', '-q', '-m', `propose ${change}`);
  return r;
}

describe('worktree registry', () => {
  it('adopts a worktree created by hand in the .worktrees/<c> layout', async () => {
    const r = repoWithChange();
    r.sh('worktree', 'add', '-q', '-b', 'change/foo', '.worktrees/foo');
    const wt = path.join(r.dir, '.worktrees', 'foo');
    expect(await worktreesOf(r.dir)).toEqual([expect.objectContaining({ change: 'foo', path: wt, status: 'active', base: 'main' })]);
    expect(worktreeOf(wt)).toEqual({ repo: r.dir, change: 'foo' });
  });

  it('marks a known worktree whose folder was deleted by hand as missing', async () => {
    const r = repoWithChange();
    r.sh('worktree', 'add', '-q', '-b', 'change/foo', '.worktrees/foo');
    await worktreesOf(r.dir);
    fs.rmSync(path.join(r.dir, '.worktrees', 'foo'), { recursive: true, force: true });
    expect((await worktreesOf(r.dir)).map((w) => [w.change, w.status])).toEqual([['foo', 'missing']]);
  });

  it.each([
    ['a branch not named change/<c>', (r: ReturnType<typeof repoWithChange>) => r.sh('worktree', 'add', '-q', '-b', 'feature/foo', '.worktrees/foo')],
    ['a folder outside .worktrees/', (r: ReturnType<typeof repoWithChange>) => r.sh('worktree', 'add', '-q', '-b', 'change/foo', 'elsewhere/foo')],
    ['a worktree without the change', (r: ReturnType<typeof repoWithChange>) => r.sh('worktree', 'add', '-q', '-b', 'change/bar', '.worktrees/bar')],
  ])('ignores %s', async (_label, setup) => {
    const r = repoWithChange();
    setup(r);
    expect(await worktreesOf(r.dir)).toEqual([]);
  });
});

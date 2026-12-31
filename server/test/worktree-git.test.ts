import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { addWorktree, deleteMergedBranch, versionSupportsWorktreeRemove, ensureWorktreeExclude, listWorktrees, mergeState, parseWorktreeList, pruneWorktrees, removeWorktree } from '../src/git.ts';
import { sh, tempRepo, write } from './gitRepo.ts';


describe('listWorktrees', () => {
  it('parses porcelain output into path, branch, locked and prunable', () => {
    const out = [
      'worktree /r', 'HEAD 1111', 'branch refs/heads/main', '',
      'worktree /r/.worktrees/foo', 'HEAD 2222', 'branch refs/heads/change/foo', 'locked', '',
      'worktree /r/.worktrees/det', 'HEAD 3333', 'detached', '',
      'worktree /r/.worktrees/gone', 'HEAD 4444', 'branch refs/heads/change/gone', 'prunable gitdir file points to non-existent location', '',
    ].join('\n');
    expect(parseWorktreeList(out)).toEqual([
      { path: '/r', branch: 'main', locked: false, prunable: false },
      { path: '/r/.worktrees/foo', branch: 'change/foo', locked: true, prunable: false },
      { path: '/r/.worktrees/det', branch: null, locked: false, prunable: false },
      { path: '/r/.worktrees/gone', branch: 'change/gone', locked: false, prunable: true },
    ]);
  });
});

const exclude = (dir: string) => fs.readFileSync(path.join(dir, '.git/info/exclude'), 'utf8');

describe('ensureWorktreeExclude', () => {
  it('adds .worktrees/ to the local exclude file', async () => {
    const r = tempRepo();
    expect(await ensureWorktreeExclude(r.dir)).toMatchObject({ ok: true, added: true });
    expect(exclude(r.dir).split('\n')).toContain('.worktrees/');
  });

  it('leaves the exclude file unchanged on a second call', async () => {
    const r = tempRepo();
    await ensureWorktreeExclude(r.dir);
    const once = exclude(r.dir);
    expect(await ensureWorktreeExclude(r.dir)).toMatchObject({ ok: true, added: false });
    expect(exclude(r.dir)).toBe(once);
  });

  it('never touches .gitignore', async () => {
    const r = tempRepo();
    fs.writeFileSync(path.join(r.dir, '.gitignore'), 'node_modules/\n');
    await ensureWorktreeExclude(r.dir);
    expect(fs.readFileSync(path.join(r.dir, '.gitignore'), 'utf8')).toBe('node_modules/\n');
  });
});

describe('addWorktree', () => {
  it('creates .worktrees/<c> on a new branch change/<c> from HEAD', async () => {
    const r = tempRepo();
    const res = await addWorktree(r.dir, 'foo');
    expect(res.ok).toBe(true);
    expect(res.path).toBe(path.join(r.dir, '.worktrees', 'foo'));
    expect(await listWorktrees(r.dir)).toContainEqual({ path: path.join(r.dir, '.worktrees', 'foo'), branch: 'change/foo', locked: false, prunable: false });
    expect(sh(res.path!, 'rev-parse', 'HEAD')).toBe(r.sh('rev-parse', 'main'));
  });

  it.each([
    ['an invalid change name', 'bad..name', () => {}, 'not a valid'],
    ['an existing branch', 'foo', (d: string) => sh(d, 'branch', 'change/foo'), 'change/foo already exists'],
    ['an existing folder', 'foo', (d: string) => fs.mkdirSync(path.join(d, '.worktrees', 'foo'), { recursive: true }), '.worktrees/foo already exists'],
  ])('refuses %s without creating anything', async (_label, change, setup, message) => {
    const r = tempRepo();
    setup(r.dir);
    const before = r.sh('branch', '--list');
    const res = await addWorktree(r.dir, change);
    expect(res.ok).toBe(false);
    expect(res.output).toContain(message);
    expect(r.sh('branch', '--list')).toBe(before);
  });
});

/** A repo with `change/foo` checked out in `.worktrees/foo`, carrying one commit that adds src/a.ts. */
async function builtBranch() {
  const r = tempRepo();
  const wt = (await addWorktree(r.dir, 'foo')).path!;
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src/a.ts'), 'export const a = 1;\n');
  sh(wt, 'add', '.');
  sh(wt, 'commit', '-q', '-m', 'build foo');
  return { ...r, wt };
}
/** Move main on with an unrelated commit, so a merge can't fast-forward. */
const advanceMain = (dir: string) => {
  fs.writeFileSync(path.join(dir, 'other.txt'), 'other\n');
  sh(dir, 'add', 'other.txt');
  sh(dir, 'commit', '-q', '-m', 'other work');
};

describe('mergeState', () => {
  it('counts a merge commit as merged', async () => {
    const r = await builtBranch();
    advanceMain(r.dir);
    r.sh('merge', '-q', '--no-ff', '-m', 'merge foo', 'change/foo');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
  });

  it('does not count a branch without commits as merged', async () => {
    const r = tempRepo();
    await addWorktree(r.dir, 'foo');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(false);
  });

  it('counts a fast-forward as merged', async () => {
    const r = await builtBranch();
    r.sh('merge', '-q', '--ff-only', 'change/foo');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
  });

  it('counts a squash merge as merged', async () => {
    const r = await builtBranch();
    advanceMain(r.dir);
    r.sh('merge', '-q', '--squash', 'change/foo');
    r.sh('commit', '-q', '-m', 'foo (squashed)');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
  });

  it('still counts a squash merge after the base branch moved the files the branch changed', async () => {
    const r = await builtBranch();
    r.sh('merge', '-q', '--squash', 'change/foo');
    r.sh('commit', '-q', '-m', 'foo (squashed)');
    // what Archive on main does to the change's folder
    r.sh('mv', 'src', 'archived-src');
    r.sh('commit', '-q', '-m', 'archive foo');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
  });

  it('sees a merge that happens after it last answered', async () => {
    const r = await builtBranch();
    advanceMain(r.dir);
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(false);
    r.sh('merge', '-q', '--squash', 'change/foo');
    r.sh('commit', '-q', '-m', 'foo (squashed)');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
  });

  it('sees new commits on the branch after it last answered', async () => {
    const r = await builtBranch();
    r.sh('merge', '-q', '--squash', 'change/foo');
    r.sh('commit', '-q', '-m', 'foo (squashed)');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
    write(r.wt, 'src/b.ts', 'more\n');
    sh(r.wt, 'add', '.');
    sh(r.wt, 'commit', '-q', '-m', 'more work');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(false);
  });

  it('counts a rebase merge as merged', async () => {
    const r = await builtBranch();
    advanceMain(r.dir);
    r.sh('cherry-pick', 'change/foo'); // what a "rebase and merge" PR leaves on main
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(true);
  });

  it('does not count a merge that only exists on the remote', async () => {
    const r = await builtBranch();
    advanceMain(r.dir);
    // the remote's main has the merge; the local main was never updated
    r.sh('switch', '-q', '--detach', 'main');
    r.sh('merge', '-q', '--no-ff', '-m', 'merge foo', 'change/foo');
    r.sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
    r.sh('switch', '-q', 'main');
    expect(await mergeState(r.dir, 'foo', 'main')).toBe(false);
  });
});

describe('removeWorktree', () => {
  it('removes a clean worktree', async () => {
    const r = await builtBranch();
    expect(await removeWorktree(r.dir, 'foo')).toMatchObject({ ok: true });
    expect(fs.existsSync(r.wt)).toBe(false);
    expect((await listWorktrees(r.dir)).map((w) => w.path)).toEqual([r.dir]);
  });

  it('refuses a dirty worktree and lists its uncommitted files', async () => {
    const r = await builtBranch();
    fs.writeFileSync(path.join(r.wt, 'src/a.ts'), 'edited\n');
    fs.writeFileSync(path.join(r.wt, 'new.txt'), 'untracked\n');
    const res = await removeWorktree(r.dir, 'foo');
    expect(res.ok).toBe(false);
    expect(res.dirty.map((f) => f.path).sort()).toEqual(['new.txt', 'src/a.ts']);
    expect(fs.existsSync(path.join(r.wt, 'src/a.ts'))).toBe(true);
  });
});

describe('deleteMergedBranch', () => {
  it('deletes a branch merged with a merge commit', async () => {
    const r = await builtBranch();
    r.sh('merge', '-q', '--no-ff', '-m', 'merge foo', 'change/foo');
    await removeWorktree(r.dir, 'foo');
    expect(await deleteMergedBranch(r.dir, 'foo')).toMatchObject({ ok: true });
    expect(r.sh('branch', '--list', 'change/foo')).toBe('');
  });

  it("passes git's refusal through after a squash merge", async () => {
    const r = await builtBranch();
    r.sh('merge', '-q', '--squash', 'change/foo');
    r.sh('commit', '-q', '-m', 'foo (squashed)');
    await removeWorktree(r.dir, 'foo');
    const res = await deleteMergedBranch(r.dir, 'foo');
    expect(res.ok).toBe(false);
    expect(res.output).toContain('not fully merged');
    expect(r.sh('branch', '--list', 'change/foo')).toContain('change/foo');
  });
});

describe('pruneWorktrees', () => {
  it("drops git's record of a worktree whose folder was deleted by hand", async () => {
    const r = await builtBranch();
    fs.rmSync(r.wt, { recursive: true, force: true });
    expect(await pruneWorktrees(r.dir)).toMatchObject({ ok: true });
    expect((await listWorktrees(r.dir)).map((w) => w.path)).toEqual([r.dir]);
  });
});


describe('git version for worktree remove', () => {
  it.each([
    ['git version 2.39.3 (Apple Git-145)', true],
    ['git version 2.17.0', true],
    ['git version 2.16.6', false],
    ['git version 1.9.1', false],
    ['git version 3.0.0.windows.1', true],
    ['not git', false],
  ])('%s → %s', (out, ok) => {
    expect(versionSupportsWorktreeRemove(out)).toBe(ok);
  });
});

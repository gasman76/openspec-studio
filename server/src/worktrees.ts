// A change's worktree: git lists which worktrees exist (the source of truth), the
// `worktrees` table adds what git doesn't record (the base branch, Verify's time).
// A worktree's checkout id is its absolute path, the same kind of id as a repo's
// (ADR-0001), so sessions, events and watchers work for it unchanged.

import fs from 'node:fs';
import path from 'node:path';
import type { ChangeSummary, RepoWorktree } from '../../shared/protocol.ts';
import { type WorktreeRow, worktrees } from './db.ts';
import { changeDir, nextTask, readDoc, taskCounts } from './openspec.ts';
import { gitInfo, gitSupportsWorktreeRemove, git, listWorktrees, mergeState, pendingFiles, scopePaths, worktreeBranch, worktreeDir } from './git.ts';

export type WorktreeStatus = 'active' | 'missing';
export interface Worktree extends WorktreeRow { status: WorktreeStatus }

const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

/**
 * The repo's change worktrees. Adopts any git worktree at `.worktrees/<c>` on the
 * branch `change/<c>` that holds `openspec/changes/<c>/`; a known worktree git no
 * longer lists (or lists as prunable) is `missing`.
 */
export async function worktreesOf(repoAbs: string): Promise<Worktree[]> {
  const listed = await listWorktrees(repoAbs);
  const live = new Map<string, true>();
  let base: string | null | undefined;
  for (const e of listed) {
    if (e.prunable) continue;
    const p = real(e.path);
    if (path.dirname(p) !== path.join(repoAbs, '.worktrees')) continue;
    const change = path.basename(p);
    if (e.branch !== worktreeBranch(change)) continue;
    if (!fs.existsSync(path.join(p, 'openspec', 'changes', change))) continue;
    live.set(p, true);
    if (!worktrees.get(repoAbs, change)) {
      base ??= (await gitInfo(repoAbs)).base;
      worktrees.put({ repo: repoAbs, change, path: p, base: base ?? 'main', createdAt: new Date().toISOString(), verifiedAt: null });
    }
  }
  return worktrees.list(repoAbs).map((w) => ({ ...w, status: live.has(w.path) ? 'active' : 'missing' }));
}

/** `{ repo, change }` when `id` is a known worktree's checkout id; null for a repo's own id. */
export function worktreeOf(id: string): { repo: string; change: string } | null {
  const w = worktrees.byPath(id);
  return w ? { repo: w.repo, change: w.change } : null;
}

/** Added to Build in a worktree: ignored files (node_modules, .env) are not there. */
export const worktreeHint = (change: string) =>
  `You are in a fresh git worktree at .worktrees/${change}; install the project's dependencies before running tests.`;

/**
 * Why Build in worktree can't run for `change` right now, or null when it can. The
 * change must move safely: main checkout on the base branch, its files committed,
 * and neither its branch nor its folder taken.
 */
export async function buildBlocker(abs: string, change: string): Promise<string | null> {
  if (!(await gitSupportsWorktreeRemove())) return 'Build in worktree needs git 2.17 or later.';
  const info = await gitInfo(abs);
  if (!info.repo) return 'This folder is not a git repository.';
  if (!info.onBase) return `The main checkout must be on the base branch${info.base ? ` (${info.base})` : ''}, not ${info.branch ?? 'a detached HEAD'}.`;
  if ((await pendingFiles(abs, scopePaths({ change }))).length) return `Commit the files of ${change} first: a worktree starts from the last commit.`;
  const branch = worktreeBranch(change);
  if ((await git(abs, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok) return `The branch ${branch} already exists.`;
  if (fs.existsSync(worktreeDir(abs, change))) return `.worktrees/${change} already exists.`;
  return null;
}

/** The repo's worktrees as the browser sees them: one tab each, with its merge state. */
export async function worktreeList(repoAbs: string): Promise<RepoWorktree[]> {
  return Promise.all((await worktreesOf(repoAbs)).map(async (w) => ({
    change: w.change, id: w.path, status: w.status, base: w.base, verifiedAt: w.verifiedAt,
    merged: await mergeState(repoAbs, w.change, w.base),
  })));
}

/**
 * The board while a change builds in a worktree: its progress comes from the
 * worktree's tasks.md (main's copy is out of date), it reads as Building, and as
 * done once its branch is merged into the local base branch (Archive then runs on main).
 */
export function overlayWorktrees(changes: ChangeSummary[], list: RepoWorktree[]): ChangeSummary[] {
  const byChange = new Map(list.map((w) => [w.change, w]));
  return changes.map((c) => {
    const w = byChange.get(c.name);
    if (!w) return c;
    const { change: _, ...worktree } = w;
    const tasks = w.status === 'active' ? readDoc(path.join(changeDir(w.id, c.name), 'tasks.md')) : null;
    const counts = tasks === null ? null : taskCounts(tasks);
    return {
      ...c, worktree,
      ...(counts && tasks !== null ? { completedTasks: counts.completed, totalTasks: counts.total, nextTask: nextTask(tasks) } : {}),
      stage: w.merged ? 'done' : 'applying',
    };
  });
}

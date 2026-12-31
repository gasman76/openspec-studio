// What Studio knows about a repo's git state. Read-only here: Studio never
// changes git on its own (see the commit/branch helpers for the explicit actions).

import fs from 'node:fs';
import path from 'node:path';
import type { GitInfo } from '../../shared/protocol.ts';
import { runCmd } from './proc.ts';

// no pager, no prompts, no translated messages; paths as-is (-z everywhere)
// read the environment per call, not once at import, so later changes (e.g. an identity set by tests) apply
const env = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });

export const git = (cwd: string, args: string[], timeout = 15_000) =>
  runCmd('git', ['-c', 'core.quotepath=off', ...args], { cwd, timeout, env: env() });

/** Branches a change should not land on directly. */
const BASE_NAMES = ['main', 'master'];

/** The branch name from `git status --porcelain=v2 --branch` output; null when detached. */
export function parseBranch(statusV2: string): string | null {
  const head = statusV2.split('\n').find((l) => l.startsWith('# branch.head '))?.slice('# branch.head '.length).trim();
  return !head || head === '(detached)' ? null : head;
}

export async function gitInfo(abs: string): Promise<GitInfo> {
  const st = await git(abs, ['status', '--porcelain=v2', '--branch', '--untracked-files=no']);
  if (!st.ok) return { repo: false, branch: null, base: null, onBase: false };
  const branch = parseBranch(st.stdout);
  // the remote's default branch when known (origin/HEAD), else main/master if it exists
  let base: string | null = null;
  const remote = await git(abs, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (remote.ok && remote.stdout.trim()) base = remote.stdout.trim().replace(/^origin\//, '');
  else {
    for (const b of BASE_NAMES) {
      if (b === branch || (await git(abs, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])).ok) { base = b; break; }
    }
  }
  return { repo: true, branch, base, onBase: !!branch && (branch === base || (!base && BASE_NAMES.includes(branch))) };
}

// ---- worktrees (read-only) ---------------------------------------------------------

/** `git worktree remove` exists since git 2.17. */
export function versionSupportsWorktreeRemove(versionOutput: string): boolean {
  const m = /git version (\d+)\.(\d+)/.exec(versionOutput);
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 2 || (major === 2 && minor >= 17);
}

let worktreeRemoveSupport: Promise<boolean> | null = null;
/** Whether the installed git can remove worktrees; asked once per process. */
export function gitSupportsWorktreeRemove(): Promise<boolean> {
  worktreeRemoveSupport ??= runCmd('git', ['--version'], { cwd: process.cwd(), timeout: 15_000, env: env() })
    .then((r) => r.ok && versionSupportsWorktreeRemove(r.stdout));
  return worktreeRemoveSupport;
}

export interface WorktreeEntry { path: string; branch: string | null; locked: boolean; prunable: boolean }

/** `git worktree list --porcelain` → one entry per worktree; `branch` is null when detached. */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length), branch: null, locked: false, prunable: false };
      entries.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith('branch ')) cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
  }
  return entries;
}

export async function listWorktrees(abs: string): Promise<WorktreeEntry[]> {
  const r = await git(abs, ['worktree', 'list', '--porcelain']);
  return r.ok ? parseWorktreeList(r.stdout) : [];
}

/**
 * Has `change/<change>` been merged into the local `base` (ADR-0003)? Read-only,
 * local refs only; never fetches.
 */
export async function mergeState(abs: string, change: string, base: string): Promise<boolean> {
  const branch = `refs/heads/${worktreeBranch(change)}`, baseRef = `refs/heads/${base}`;
  const tip = await revParse(abs, branch);
  const baseTip = await revParse(abs, baseRef);
  if (!tip || !baseTip) return false;
  // the board asks on every refresh: answer again only when either branch moved
  const key = `${abs}\0${change}\0${base}`;
  const hit = mergeCache.get(key);
  if (hit?.tip === tip && hit.baseTip === baseTip) return hit.merged;
  const merged = await detectMerge(abs, branch, baseRef, tip);
  mergeCache.set(key, { tip, baseTip, merged });
  return merged;
}

const mergeCache = new Map<string, { tip: string; baseTip: string; merged: boolean }>();

async function detectMerge(abs: string, branch: string, baseRef: string, tip: string): Promise<boolean> {
  // a branch still at the commit it was created from built nothing, even though its tip
  // is trivially an ancestor of base (which would otherwise look like a fast-forward)
  if (tip === (await branchStart(abs, branch))) return false;
  // 1. merge commit or fast-forward
  if ((await git(abs, ['merge-base', '--is-ancestor', branch, baseRef])).ok) return true;
  // 2. squash or rebase: the branch has commits since it forked, and some base commit
  //    since then has every file the branch changed as the branch has it (not only
  //    base's tip: archiving on base later moves the change's folder)
  const fork = await git(abs, ['merge-base', baseRef, branch]);
  if (!fork.ok) return false;
  const forkSha = fork.stdout.trim();
  const ahead = await git(abs, ['rev-list', '--count', `${forkSha}..${branch}`]);
  if (!ahead.ok || Number(ahead.stdout.trim()) === 0) return false;
  const changed = await git(abs, ['diff', '--name-only', '-z', '--no-renames', forkSha, branch]);
  const files = changed.ok ? changed.stdout.split('\0').filter(Boolean) : [];
  if (!files.length) return false;
  const commits = await git(abs, ['rev-list', `--max-count=${MERGE_SEARCH_COMMITS}`, `${forkSha}..${baseRef}`]);
  for (const c of commits.ok ? commits.stdout.split('\n').filter(Boolean) : []) {
    if ((await git(abs, ['--literal-pathspecs', 'diff', '--quiet', '--no-renames', c, branch, '--', ...files])).ok) return true;
  }
  return false;
}

/** How many base commits since the fork the content check looks at, newest first (ADR-0003). */
const MERGE_SEARCH_COMMITS = 200;

async function revParse(abs: string, ref: string): Promise<string | null> {
  const r = await git(abs, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.ok ? r.stdout.trim() : null;
}

/** The commit a branch was created from: its oldest reflog entry (null without a reflog). */
async function branchStart(abs: string, ref: string): Promise<string | null> {
  const r = await git(abs, ['reflog', 'show', '--format=%H', ref, '--']);
  const lines = r.ok ? r.stdout.trim().split('\n').filter(Boolean) : [];
  return lines.at(-1) ?? null;
}

// ---- explicit actions (each one a button the user clicked and confirmed) ----------

/** The repo's `info/exclude`, resolved through git so it works from any checkout. */
async function excludeFile(abs: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  // relative to `abs` unless git prints an absolute path (--path-format needs git 2.31)
  const r = await git(abs, ['rev-parse', '--git-path', 'info/exclude']);
  return r.ok ? { ok: true, path: path.resolve(abs, r.stdout.trim()) } : { ok: false, error: r.stderr.trim() };
}
const readExclude = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const listsWorktrees = (text: string) => text.split(/\r?\n/).some((l) => l.trim() === '.worktrees/' || l.trim() === '/.worktrees/');

/** Does the local exclude file already list `.worktrees/`? */
export async function worktreeExcludeListed(abs: string): Promise<boolean> {
  const file = await excludeFile(abs);
  return file.ok && listsWorktrees(readExclude(file.path));
}

/**
 * Make git ignore `.worktrees/` locally: `info/exclude` is never committed, unlike
 * `.gitignore`, which Studio does not touch. Resolved through git so it works from
 * any checkout of the repo.
 */
export async function ensureWorktreeExclude(abs: string): Promise<{ ok: boolean; added: boolean; output: string }> {
  const file = await excludeFile(abs);
  if (!file.ok) return { ok: false, added: false, output: file.error };
  try {
    const text = readExclude(file.path);
    if (listsWorktrees(text)) return { ok: true, added: false, output: '' };
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    fs.appendFileSync(file.path, `${text && !text.endsWith('\n') ? '\n' : ''}.worktrees/\n`);
    return { ok: true, added: true, output: `Added .worktrees/ to ${file.path}` };
  } catch (e) {
    return { ok: false, added: false, output: (e as Error).message };
  }
}

export interface PendingFile { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed' }

/** `git status --porcelain=v1 -z` entries; a rename also carries its old path, which is committed too. */
export function parseStatusZ(out: string): (PendingFile & { from?: string })[] {
  const parts = out.split('\0');
  const files: (PendingFile & { from?: string })[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2), p = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') { files.push({ path: p, status: 'renamed', from: parts[++i] }); continue; }
    const status = xy === '??' || xy.includes('A') ? 'added' : xy.includes('D') ? 'deleted' : 'modified';
    files.push({ path: p, status });
  }
  return files;
}

/** Uncommitted files under `paths` (repo-relative), untracked ones included. */
export async function pendingFiles(abs: string, paths: string[]) {
  const r = await git(abs, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths]);
  return r.ok ? parseStatusZ(r.stdout) : [];
}

/** What a change's commit holds: its folder; after archiving, also the main specs it updated. */
export function scopePaths(scope: { change: string } | { archived: string; change: string }): string[] {
  if ('archived' in scope) return [`openspec/changes/archive/${scope.archived}`, `openspec/changes/${scope.change}`, 'openspec/specs'];
  return [`openspec/changes/${scope.change}`];
}

/**
 * Commit exactly these files (the ones the user saw in the dialog), and nothing
 * else: files staged elsewhere in the repo stay staged and out of this commit.
 */
export async function commitFiles(abs: string, files: (PendingFile & { from?: string })[], message: string) {
  const paths = [...new Set(files.flatMap((f) => (f.from ? [f.path, f.from] : [f.path])))];
  if (!paths.length) return { ok: false, output: 'Nothing to commit.', commit: null };
  const add = await git(abs, ['add', '-A', '--', ...paths]);
  if (!add.ok) return { ok: false, output: add.stderr.trim(), commit: null };
  // hooks may run (lint, tests): give them time
  const c = await git(abs, ['commit', '-q', '-m', message, '--', ...paths], 120_000);
  if (!c.ok) return { ok: false, output: `${c.stdout}\n${c.stderr}`.trim(), commit: null };
  const sha = await git(abs, ['rev-parse', '--short', 'HEAD']);
  return { ok: true, output: c.stdout.trim(), commit: sha.stdout.trim() };
}

export const worktreeBranch = (change: string) => `change/${change}`;
export const worktreeDir = (abs: string, change: string) => path.join(abs, '.worktrees', change);

/** Create `<repo>/.worktrees/<change>` on a new branch `change/<change>` from the current commit. */
export async function addWorktree(abs: string, change: string): Promise<{ ok: boolean; output: string; path?: string }> {
  const branch = worktreeBranch(change);
  const dir = worktreeDir(abs, change);
  if (change.includes('/') || !(await git(abs, ['check-ref-format', '--branch', branch])).ok) {
    return { ok: false, output: `"${branch}" is not a valid branch name.` };
  }
  if ((await git(abs, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok) {
    return { ok: false, output: `Branch ${branch} already exists.` };
  }
  if (fs.existsSync(dir)) return { ok: false, output: `.worktrees/${change} already exists.` };
  const r = await git(abs, ['worktree', 'add', '-b', branch, dir, 'HEAD'], 120_000);
  if (!r.ok) return { ok: false, output: r.stderr.trim() };
  return { ok: true, output: `${r.stdout}${r.stderr}`.trim(), path: dir };
}

/** `git worktree remove` without `--force`: a dirty or locked worktree stays. */
export async function removeWorktree(abs: string, change: string): Promise<{ ok: boolean; output: string; dirty: PendingFile[] }> {
  const dir = worktreeDir(abs, change);
  const r = await git(abs, ['worktree', 'remove', dir], 60_000);
  if (r.ok) return { ok: true, output: `${r.stdout}${r.stderr}`.trim(), dirty: [] };
  const dirty = fs.existsSync(dir) ? (await pendingFiles(dir, [])).map((f) => ({ path: f.path, status: f.status })) : [];
  return { ok: false, output: r.stderr.trim(), dirty };
}

/** `git branch -d change/<change>`: git refuses an unmerged branch (e.g. after a squash), and its message is passed on. */
export async function deleteMergedBranch(abs: string, change: string): Promise<{ ok: boolean; output: string }> {
  const r = await git(abs, ['branch', '-d', worktreeBranch(change)]);
  return { ok: r.ok, output: (r.ok ? r.stdout : r.stderr).trim() };
}

/** `git worktree prune`: forget worktrees whose folders are gone. */
export async function pruneWorktrees(abs: string): Promise<{ ok: boolean; output: string }> {
  const r = await git(abs, ['worktree', 'prune']);
  return { ok: r.ok, output: `${r.stdout}${r.stderr}`.trim() };
}

/** Create a branch from the current HEAD and switch to it; uncommitted work comes along. */
export async function createBranch(abs: string, name: string) {
  const fmt = await git(abs, ['check-ref-format', '--branch', name]);
  if (!fmt.ok) return { ok: false, output: `"${name}" is not a valid branch name.` };
  if ((await git(abs, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).ok) {
    return { ok: false, output: `Branch ${name} already exists. Switch to it in your git client (git switch ${name}).` };
  }
  const r = await git(abs, ['switch', '-c', name]);
  return { ok: r.ok, output: (r.ok ? r.stdout || r.stderr : r.stderr).trim() };
}

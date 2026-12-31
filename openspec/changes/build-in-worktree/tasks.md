## 1. Git helpers (server/src/git.ts)

- [ ] 1.1 Add `listWorktrees(abs)`: parse `git worktree list --porcelain` into `{ path, branch, locked, prunable }`. Test against fixture output, including detached and prunable entries.
- [ ] 1.2 Add `ensureWorktreeExclude(abs)`: resolve `git rev-parse --git-path info/exclude` and append `.worktrees/` only when it is missing. Test it on a temp repo: adds once, stays unchanged on the second call, and `.gitignore` is untouched.
- [ ] 1.3 Add `addWorktree(abs, change)`: check the ref format, refuse when the branch `change/<c>` or the folder `.worktrees/<c>` exists, then run `git worktree add -b change/<c> .worktrees/<c> HEAD`. Test success and each refusal on a temp repo.
- [ ] 1.4 Add `mergeState(abs, change, base)` following ADR-0003: the ancestry check, and the content check over the branch's changed files when it has commits since its fork point. Test merge commit, fast-forward, squash, rebase, no commits, and "merged only on remote" (unmerged locally).
- [ ] 1.5 Add `removeWorktree(abs, change)`: no `--force`; on refusal, return the worktree's `git status --porcelain` files. Add `deleteMergedBranch(abs, change)` with `git branch -d`, passing git's message through. Add `pruneWorktrees(abs)`. Test clean, dirty, squash-refused delete, and the missing-folder prune.
- [ ] 1.6 Add `gitSupportsWorktreeRemove()` (git ≥ 2.17), cached per process. Unit-test the version parsing.

## 2. Registry and checkout ids (server)

- [ ] 2.1 Add the `worktrees(repo, change, path, base, created_at, verified_at)` table with `CREATE TABLE IF NOT EXISTS` and a small accessor in `server/src/db.ts`. Test that an existing DB opens unchanged.
- [ ] 2.2 Add `server/src/worktrees.ts`: `worktreesOf(repoAbs)` merges `listWorktrees` with the table, adopts `.worktrees/<c>` on `change/<c>` containing the change, and marks rows git no longer lists as `missing`. `worktreeOf(id)` maps a checkout id to `{ repo, change }`. Test adoption of a hand-made worktree, the missing state, and ignoring non-matching worktrees.
- [ ] 2.3 Guard routes that must not run in a worktree: propose action, `/api/review/*`, `/api/comments`, `/api/git/branch`, `/api/git/commit`. Each returns 409 for a worktree id. Test each.
- [ ] 2.4 In `/api/action`, refuse `apply`/`verify` on the main id for a change that has a worktree (409, naming the tab). For a worktree id, append the dependency hint to apply, set `verified_at` when a verify turn ends, and clear it when an apply starts. Test the prompt text and the flag lifecycle.

## 3. Worktree endpoints (server/src/index.ts)

- [ ] 3.1 `POST /api/worktrees { repo, change }`: preconditions (on the base branch, no pending change files, git support), exclude, add, insert the row, and log each step in the main tab. Return the new checkout id. Test success, each precondition failure, and a git failure with no retry.
- [ ] 3.2 `DELETE /api/worktrees { repo, change, deleteBranch }`: stop the session, remove, and only then clear `events`/`sessions`/row. Optionally delete the branch when merged. Prune for a missing worktree. Log in the main tab. Test the dirty refusal (tab data kept), the clean path, and branch-delete refusal.
- [ ] 3.3 `/api/changes` for the main id: add `worktree: { id, status, verifiedAt, merged } | null` to each `ChangeSummary` (in `shared/protocol.ts`), override task counts and `nextTask` from the worktree's `tasks.md`, and set `merged` from `mergeState` against the stored base. Test the overlay with 3/5 in the worktree vs 0/5 on main.
- [ ] 3.4 `/api/git` for a worktree id returns the worktree's branch and `worktree: true`, so the client can apply the archive guard. Test it.

## 4. Web store: several checkouts per repo (web/src/store.ts)

- [ ] 4.1 Keep session state and events per checkout id instead of only for the selected repo. Subscribe to the main id and every worktree id of the selected repo. Route WebSocket messages by id, not by "is the selected repo". Test the reducer with interleaved events from two ids.
- [ ] 4.2 Add `checkout` (the selected tab) to the store. Make `startAgent`, `sendPrompt`, `cancelTurn`, `stopAgent`, permission/elicitation answers and `runAction` target the selected checkout. Agent choice stays in `agent:<id>`.
- [ ] 4.3 Add `buildInWorktree(change)`: call `POST /api/worktrees`, write `agent:<wt-id>` from the main tab's agent, select the tab, start the session, and send apply. Add `removeWorktree(change, deleteBranch)`.
- [ ] 4.4 Make notifications name the change of the tab that raised them.

## 5. Web UI

- [ ] 5.1 Tab bar in the agent column (shown only when the repo has worktrees). Status markers: busy, waiting for you, error, Ready to merge, not started. Each tab renders the existing `AgentPanel` bound to its checkout id. Tab menu with Remove worktree.
- [ ] 5.2 Build in worktree button next to Build. Disabled with the blocking reason when preconditions fail. A confirmation dialog lists the exclude edit (when needed) and the worktree creation.
- [ ] 5.3 Board (`RepoRail`): "in worktree" badge, progress from the overlay, Ready to merge, and the "update `<base>` locally" hint. Opening a change selects its tab. For a change in a worktree, the main tab's Build/Verify become "Open worktree tab".
- [ ] 5.4 Remove worktree dialog: the branch-delete checkbox only when merged, the dirty-file list on refusal, git's message on a branch-delete refusal. A missing worktree's tab offers only Remove.
- [ ] 5.5 Hide New change, review send, Create branch and Commit in worktree tabs.
- [ ] 5.6 Archive guard dialog before sending archive in a worktree tab or when `onBase` is false. "Archive anyway" proceeds; cancel sends nothing. No dialog on the base branch.

## 6. Acceptance and docs

- [ ] 6.1 End-to-end check on the demo repo (`npm run demo-repo`): build one change in a worktree while proposing another on main, verify, squash-merge locally, archive on main, and remove the worktree with branch deletion.
- [ ] 6.2 README: rewrite the "Branches and commits" step table (merge first, then archive on the base branch). Add a "Building in a worktree" section covering the flow, the dependency hint, tool excludes for `.worktrees/`, and the git ≥ 2.17 requirement. Update the "What Studio adds" and "your repo" rows (git changes now also happen on Build in worktree and Remove worktree).
- [ ] 6.3 Run `npm test`, lint and `openspec validate build-in-worktree --type change --strict`, and fix any findings.

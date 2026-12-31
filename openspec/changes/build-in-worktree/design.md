## Context

The proposal explains the motivation. This section describes how the code works today, which constrains the design.

- **One key for everything.** Every server structure is keyed by a *repo id*, the absolute real path of a checkout:
  - `Hub.sessions` (`server/src/acp/hub.ts`): one `AgentSession` per id, with that path as `cwd`;
  - the SQLite tables `sessions(repo, agent)` and `events(repo, seq)` (`server/src/db.ts`);
  - WebSocket `subscribers` and the chokidar watchers on `<id>/openspec` (`server/src/index.ts`);
  - every REST route, through `repoOf()`, which calls `repoPath()`.
- **`repoPath()` accepts any directory inside a registered folder** (`server/src/workspace.ts`). A **worktree** at `<repo>/.worktrees/<change>` is inside the repo's folder, so it is *already* a valid id.
- **Repo discovery never descends into a repo and skips hidden folders**, so `.worktrees/*` never shows up as a repo.
- **The web store follows one selected repo** (`web/src/store.ts`). It drops any WebSocket message whose `repo` is not the selected one, and remembers the agent picked for each id in `localStorage` (`agent:<id>`).
- **git access.** `server/src/git.ts` holds the read-only `gitInfo` (branch and **base branch**), refreshed on focus, file changes and turn ends. It also holds the git actions the user starts with a button: `createBranch` and `commitFiles`.
- **There are no ADRs** (`adr/` does not exist), so no earlier decision constrains this design.

```
 Container view: what exists today and what this change adds (+)

 +---------+   HTTP/WS    +---------------------- Node server ----------------------+
 | Browser | <----------> | REST routes --> repoPath(id) --> openspec CLI, git      |
 | (React) |  id = path   | WS fan-out per id                                       |
 |         |              | Hub: AgentSession per id ---- ACP/stdio ---> agent proc |
 | store   |              |                                    cwd = id             |
 | + tabs  |              | chokidar per id on <id>/openspec                        |
 +---------+              | + Worktrees: registry, create/remove, merge check       |
                          +------+---------------------------------------+----------+
                                 |                                       |
                                 v                                       v
                  +--------------------------+         +----------------------------------+
                  | SQLite studio.db         |         | git repo                         |
                  | sessions, events  per id |         |   main checkout     (id = repo)  |
                  | comments, rounds per     |         |   .worktrees/<change> (id = wt)  |
                  |   (repo, change)         |         |   .git/info/exclude              |
                  | + worktrees (metadata)   |         |   .git/worktrees/* (git's own)   |
                  +--------------------------+         +----------------------------------+
```

## Goals / Non-Goals

**Goals:**
- Build a change in its own **worktree**, in an agent session running in parallel with the **main tab**, reusing the per-id machinery as it is.
- Keep git as the source of truth for which **worktrees** exist. Studio stores only what git can't tell it: the **base branch** used, the agent, and when Verify last ran.
- Keep to Studio's git principle. Every action that changes the repo is a user-confirmed button and is logged. Read-only queries are allowed in the background, as `gitInfo` already does.

**Non-Goals:**
- Drafting or review rounds inside a **worktree**.
- Merging, fetching, pulling or pushing.
- Copying ignored files (`.env`, `node_modules`) into a **worktree**.
- Starting every worktree session automatically when Studio starts. A session resumes when its tab is opened, like the **main tab** today.
- Limiting how many sessions run in parallel.

## Decisions

### D1. A worktree is addressed by its own path, the same kind of id as a repo
The **checkout id** of a **worktree tab** is the worktree's absolute real path. It is sent wherever a repo id goes today: in WebSocket messages, `/api/action`, `/api/changes` and `/api/git`. So the `Hub`, the `sessions` and `events` tables, the watchers and agent resume need **no schema or key change**.

`repoPath()` keeps accepting these paths. In addition, a new `worktreeOf(id)` returns `{ repo, change }` for an id registered as a **worktree**. Routes that must not run in a **worktree** use it to refuse:
- propose and review (`/api/review/*`, `/api/comments`);
- Create branch;
- Commit (which stays a **main tab** action for the artifacts).

- *Alternative: a composite key `(repo, worktree)` in every table and message.* It is more explicit, but needs a migration of `sessions`/`events`, protocol changes in every message, and touches every route, all for the same result. Rejected.
- *Alternative: register each worktree as a separate repo in the rail.* The user already rejected this for the tab layout.

### D2. Registry: git lists the worktrees, a small table adds metadata
`git worktree list --porcelain` is the source of truth. Studio adopts an entry as a **worktree** when its path is `<repo>/.worktrees/<change>`, its branch is `change/<change>`, and `openspec/changes/<change>/` exists in it. That also adopts worktrees created by hand in this layout.

A new table, `worktrees(repo, change, path, base, created_at, verified_at)`, holds what git doesn't record:
- `base`: the **base branch** at creation. Merge detection checks against it.
- `verified_at`: drives **Ready to merge**.

A row whose worktree git no longer lists, for example after `rm -rf`, is shown as *missing*. Its tab offers only **Remove worktree**, which runs `git worktree prune` (a clicked action) and deletes the row, transcript and session.
- *Alternative: a DB-only registry.* It would go out of date as soon as the user touches git directly. Rejected.

### D3. Build in worktree is a server-side action that ends in the existing apply
`POST /api/worktrees { repo, change }`:
1. Checks the preconditions. The main checkout must be on the **base branch** (`gitInfo().onBase`). `pendingFiles(scopePaths({ change }))` must be empty. The branch `change/<change>` and the folder `.worktrees/<change>` must not exist.
2. If `.git/info/exclude` lacks `.worktrees/`, appends it. The path comes from `git rev-parse --git-path info/exclude`, so it works from any checkout.
3. Runs `git worktree add -b change/<change> .worktrees/<change> HEAD`.
4. Inserts the `worktrees` row and logs each step in the **main tab**.

The browser then opens the **worktree tab**, starts its session with the **main tab**'s agent (by writing `agent:<wt-id>` to localStorage the first time), and sends the existing `apply` action with `repo = <wt-id>`.

`/api/action` adds one sentence to the apply prompt when `worktreeOf(id)` is set: *"You are in a fresh git worktree at .worktrees/<change>; install the project's dependencies before running tests."*

A read-only `GET /api/worktrees/check { repo, change }` runs the same precondition checks and reports whether the exclude line is still missing. The **Build in worktree** button uses it to show its blocking reason, and the confirmation uses it to list only the steps that will run. The action is offered on the board card next to Build (for a change ready to build) and in every card's ⋯ menu.

If git fails, the server shows the error and keeps what is already done. Example: the exclude line was written but `worktree add` failed. The exclude line is harmless, so it stays.
- *Alternative: the browser calls `/api/git/*` steps one by one.* That splits one confirmed action into several requests that could each fail halfway. Rejected.

### D4. The board overlays progress from the worktree
`/api/changes` for the repo adds `worktree: { id, status, verifiedAt, merged } | null` to each `ChangeSummary` that has an adopted **worktree**. For those changes, `completedTasks`, `totalTasks` and `nextTask` are read from the worktree's `tasks.md`. The parser is the one `nextTask` already uses, so the openspec CLI does not run a second time per worktree. The change's stage becomes *Building* (a new "in worktree" badge), or *Ready to merge* when `verified_at` is set. `/api/action` sets `verified_at` when a `verify` turn ends in the worktree, and clears it when an `apply` starts there. A rebuild therefore drops the state again.

`/api/changes` also returns the repo's worktrees as a separate list, `worktrees: [{ change, id, status, base, verifiedAt, merged }]`. The tabs come from this list, not from the active changes, because the recommended order archives a change on the **base branch** before its worktree is removed: the change leaves the board while its tab must stay until **Remove worktree**.

`verified_at` is set only when the Verify turn finishes successfully (`end_turn`); a cancelled or failed Verify leaves it unset.

The browser subscribes to every **checkout id** of the selected repo: the main one plus each **worktree**. It keeps separate session state and events for each id. Its `artifacts_changed` from a worktree id refreshes the board.

On the **main tab**, the lifecycle actions Build and Verify for a change in a **worktree** are replaced by *Open worktree tab*. The server refuses them for the main id with 409, so a second client can't start them there either.

### D5. Tabs are driven by session state; nothing new on the server
Each tab's dot comes from its `SessionState`:

| dot | condition |
|---|---|
| busy | `status = busy` |
| waiting for you | `pendingInteractions > 0` |
| error | `status = error` |
| Ready to merge | the D4 status |
| merged | D6 reports the branch merged; **Remove worktree** is shown prominently |
| missing | git no longer lists the worktree (D2); only **Remove worktree** is offered |
| not started | no session runs for the tab |

The tab's agent picker is the existing panel bound to the tab's id. Since the store keys agent choice by id, a tab keeps its own agent automatically. Notifications ("The agent needs your decision", turn end) name the tab's change.

### D6. Merge detection runs locally and needs no click
`mergeState(repo, change)` runs on the existing `gitInfo` triggers (focus, file changes, turn ends). It returns `merged` when either of these holds:
1. `git merge-base --is-ancestor change/<c> <base>` succeeds. This catches fast-forward and merge commits.
2. The branch has at least one commit since its fork point (`git merge-base <base> change/<c>`), and for some commit `C` of the **base branch** since that fork point, `git diff --quiet C change/<c> -- <files the branch changed>` shows no difference. Commits are tried newest first, at most 200. This catches squash and rebase merges: at some point the **base branch** held everything the branch changed, as the branch has it. Comparing with any such commit, not only the tip, keeps the merge visible after Archive on the **base branch** moves the change's folder.

A branch still at the commit it was created from counts as not merged, even though its tip is trivially an ancestor of the **base branch**. Studio finds that commit in the branch's oldest reflog entry ("Created from HEAD"). Without a reflog (`core.logAllRefUpdates` off, or entries expired after 90 days) such an empty branch would read as merged; that only enables an offer.

The board asks on every refresh, so the answer is kept per worktree together with the branch's and the **base branch**'s tips, and computed again only when either moves.

Only the local **base branch** ref is read. If the merge hasn't been pulled yet, it isn't detected, and the UI says *"merged on the remote? Update <base> locally"* next to **Ready to merge**.

When the state is `merged`, the **worktree tab** shows **Remove worktree** prominently and the **main tab** offers *Archive*. The Archive runs on the **base branch**; that change's main-side card now reads its own, updated copy.
- *Alternative: `git cherry` only.* It handles rebases but not squashes. Rejected as the only signal.
- *Alternative: a manual "I merged this" button.* It isn't needed while detection works. It is deferred and noted under Risks as a fallback.

### D7. Remove worktree: stop, remove, then clean up
`DELETE /api/worktrees { repo, change, deleteBranch }`:
1. Stops the tab's agent with `hub.stop(wtId)`. The process holds the folder open, which matters on Windows.
2. Runs `git worktree remove .worktrees/<c>` with no `--force`. On refusal, the server returns `git status --porcelain` of the worktree as a file list. The row, `sessions` and `events` stay, so reopening the tab resumes the session.
3. On success, clears `events` and `sessions` for `wtId` and deletes the row.
4. If `deleteBranch` is set and D6 reports `merged`, runs `git branch -d change/<c>`. After a squash merge git refuses, and its message is shown. The worktree is removed anyway.

Each step is logged in the **main tab**, because the **worktree tab** is closing.

The **main tab** may have no agent session when these steps are logged. Starting a new session used to clear a tab's whole transcript, which erased them. A new session now drops only the previous session's turns, up to the agent's last activity, and keeps the notices Studio logged after it.

### D8. Archive guard on the client, as a confirmation dialog
Before sending `archive`, the client checks the target checkout. If it is a **worktree id**, or `gitInfo` shows `onBase = false`, a dialog explains that archiving off the **base branch** makes parallel changes conflict in `openspec/specs/`, and offers *Archive anyway*. The server doesn't block it: the user chose a warning, not a block.

```
 Dynamic view: one change, start to finish

 user      main tab (id=repo)        server                    worktree tab (id=wt)
  |  Build in worktree --> POST /api/worktrees
  |                          | exclude, worktree add, row
  |                          |----- open tab, start(agent of main) -->|
  |                          |<---- action apply (+dependency hint) --|  agent builds
  |  draft next change ...   |                                       |  tasks tick -> board
  |                          |<---- action verify -------------------|  verified_at set
  |                          |      tab: Ready to merge              |
  |  git: PR, merge, pull    |                                       |
  |                          | mergeState = merged (D6)              |
  |  Archive (main tab) ---->|  on base branch, no warning           |
  |  Remove worktree ------->| DELETE /api/worktrees: stop, remove,  |
  |                          | clear events/sessions, branch -d      x  tab closes
```

## Risks / Trade-offs

- **[The main agent can still read and write `.worktrees/`, since it is inside its `cwd`]** → The sandbox is unchanged. This is documented, and agents rarely wander into hidden folders. A later change could add `.worktrees` to the main session's denied paths.
- **[Tools in the main checkout (tsc, biome, vitest, grep) may scan `.worktrees/`]** → The README worktree section shows typical excludes. Studio doesn't edit the project's tool config.
- **[False positive in D6 signal 2, if the base branch happens to contain identical edits]** → Signal 2 requires branch commits, and the outcome is only an *offer* (Archive or Remove), never an automatic action. A false positive costs one ignored button.
- **[False negative in D6 for a squash or rebase merge more than 200 base commits back]** → **Remove worktree** is always available from the tab menu. If this shows up in practice, add a manual "Mark as merged".
- **[Many parallel agents and dependency installs]** → This is by user choice. Each tab shows its own usage.
- **[Paths as ids go out of date when a repo moves]** → This is already true for repos today. A row whose worktree git doesn't list shows as *missing* (D2), and Remove cleans it up.
- **[Locked worktrees (`git worktree lock`)]** → `remove` refuses and git's message is shown. Studio never unlocks.

## Migration Plan

- **Additive only:** one new table, `worktrees`, created with `CREATE TABLE IF NOT EXISTS`. Existing `sessions` and `events` rows are untouched and keep working for the **main tab**.
- **Rollback:** older Studio versions ignore the table. A worktree session left behind is just an unknown id in `sessions`/`events`, which the older version never shows. The **worktrees** themselves are ordinary git worktrees the user can remove with `git worktree remove`.
- **Requirement:** git ≥ 2.17. Without `worktree remove` support, **Build in worktree** is hidden and the reason is shown on hover.
- **README:** "A branch per change" becomes merge first, then archive on the **base branch**. A new "Building in a worktree" section covers the flow, the dependency hint and tool excludes.

## Open Questions

None. Two questions were resolved with the user:
- **Commit in a worktree tab.** There is no Commit button in a **worktree tab**. Code and `tasks.md` ticks are committed from the user's git client.
- **Starting a worktree tab's session.** A **worktree tab**'s session isn't started when the repo is selected. Its dot shows "not started" until the tab is opened, and then it resumes.

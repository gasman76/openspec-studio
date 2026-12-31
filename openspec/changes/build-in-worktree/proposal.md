## Why

Studio runs one agent session per repo, in the repo's own checkout. While a change builds there, you can't draft the next change or build a second one in parallel. Building a change in its own git **worktree**, with its own agent session, lets changes build side by side and leaves the **base branch** free for drafting.

## What Changes

- **Base branch.** The repo's **base branch** is the one Studio already detects: origin's default branch, otherwise `main`/`master`. Wherever this proposal says "main", it means the **base branch**.
- **Build in worktree.** This is a new action on a change that is ready to build.
  - It is offered only when:
    - the main checkout is on the **base branch**;
    - the change's folder has no uncommitted files;
    - neither the branch `change/<name>` nor the folder `.worktrees/<name>` exists yet.
  - After you confirm, Studio creates the worktree from the current commit at `<repo>/.worktrees/<name>`, on the new branch `change/<name>`. The first time, it also adds `.worktrees/` to `.git/info/exclude`, which is local and never committed. The confirmation dialog lists both steps.
  - Each step is logged. If git fails, Studio shows the error and doesn't retry.
  - Drafting and review rounds stay on the **base branch**. A **worktree** is used only for Build and Verify.
- **Agent session tabs.** The agent panel gets one **main tab** plus one **worktree tab** for each active **worktree**.
  - Each tab is its own agent session, working in its own checkout, with its own transcript and its own agent picker.
  - A new **worktree tab** starts with the agent selected in the **main tab**.
  - Sessions keep running when their tab isn't selected, resume after Studio restarts, and have no limit on how many run in parallel.
  - Each tab shows its status, at least *busy* and *waiting for you*.
- **The board while a change is in a worktree.**
  - The change's card says it is building in a **worktree**, and reads task progress from the **worktree**'s copy, not from the outdated copy on the **base branch**.
  - Opening the change selects its **worktree tab**.
  - The change's Build and Verify actions run only in its **worktree tab**, never on the **base branch**.
- **Dependencies are the agent's job.** Build in a **worktree tab** tells the agent it is in a fresh **worktree** and should install dependencies before running tests. Studio does not copy `.env` or other ignored files.
- **Ready to merge.**
  - When a Verify turn finishes in a **worktree tab**, the tab shows **Ready to merge**. You merge with your git tools or a pull request; Studio never merges.
  - Studio checks the local **base branch** for the merge, so it sees the merge only after you have updated that branch locally. It never fetches on its own.
  - Once it sees the merge, it offers Archive in the **main tab**. Detection has to handle squash and rebase merges as well as ordinary merges.
- **Remove worktree.** This is always available from the tab's menu, and shown prominently once the merge is detected.
  - It stops the tab's agent, then runs `git worktree remove` without `--force`.
  - If git refuses because of modified or untracked files, Studio lists them. The tab stays and its session can be resumed.
  - Only after the removal succeeds are the tab's transcript and session deleted.
  - When the branch is merged, a checkbox also deletes `change/<name>` with `git branch -d`. Git may refuse after a squash merge; Studio then shows git's message.
  - Review rounds and comments on the **base branch** are not affected.
- **Archive guard.** Starting Archive on any branch other than the **base branch** shows a warning you have to confirm. This covers ordinary branches and **worktrees**. The warning explains that changes archived on separate branches conflict in `openspec/specs/`. You can still proceed.
- **Changed recommendation (docs).** The README stops recommending archiving on the change's branch before merging. Instead it advises: merge first, then archive on the **base branch**, never on a branch or **worktree**. It also documents the worktree workflow.
- **No BREAKING changes.** Repos without worktrees behave as they do today, apart from the new archive warning when you're off the **base branch**.

## Capabilities

### New Capabilities
- `worktree-builds`: the lifecycle of a change's **worktree**:
  - **Build in worktree**, with its preconditions, location, branch name, local exclude and error handling;
  - routing a change's Build and Verify to its **worktree tab**;
  - progress on the board while the change is in a **worktree**;
  - the dependency hint;
  - **Ready to merge**;
  - detecting the merge and offering Archive on the **base branch**;
  - **Remove worktree**: never forced, lists dirty files, ordered so a refusal keeps the tab, and optionally deletes the branch.
- `agent-session-tabs`: the agent panel's **main tab** and **worktree tabs**:
  - one independent session per tab, with its own checkout, transcript and agent picker (a new tab inherits the **main tab**'s agent);
  - background running, no limit, resume after restart;
  - status shown per tab;
  - selecting a tab when a change is opened on the board;
  - discarding a tab when its **worktree** is removed.
- `archive-guard`: the confirmation warning before Archive runs anywhere other than the **base branch**.

### Modified Capabilities
- None. No specs exist yet in `openspec/specs/`.

## Impact

- **Server**
  - `server/src/git.ts`: new actions, each confirmed by you and logged: create a **worktree** (plus the exclude entry), remove a **worktree**, delete a merged branch. Also new read-only queries: list worktrees, and check whether a branch has been merged into the **base branch**.
  - `server/src/acp/hub.ts`: goes from one session per repo to one per checkout (the repo or a **worktree**).
  - `server/src/workspace.ts`: maps a **worktree** path to its repo. Worktrees never appear as separate repos.
  - `server/src/index.ts`: subscriptions, file watching and lifecycle routing per checkout. The HTTP API moves to a new `server/src/app.ts`, which starts nothing when imported, so routes can be tested directly; `index.ts` keeps the listener, the WebSocket and shutdown.
  - `server/src/worktrees.ts` (new): the worktree registry, the Build preconditions, and the board overlay.
  - New endpoints: `POST`/`DELETE /api/worktrees` and the read-only `GET /api/worktrees/check`; `/api/changes` also lists the repo's worktrees.
  - SQLite `sessions` and `events`: hold rows per checkout. Existing rows keep working. `comments` and `rounds` stay keyed by repo and change. A new session keeps the notices Studio logged since the agent's last activity, instead of clearing the whole transcript.
- **Web**
  - `App.tsx` and `AgentPanel`: the tab bar.
  - `RepoRail`: the in-worktree state, **Ready to merge** and the Archive cue on the board.
  - New dialogs: **Build in worktree**, **Remove worktree**, and the archive warning.
- **Docs**: README "Branches and commits" rewritten, plus a new worktree workflow section.
- **Requirements**: git ≥ 2.17 (for `git worktree remove`). No new packages.

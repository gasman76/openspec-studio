# Council Notes: proposal.md

## Author Summary
The draft covered all eight decisions the user confirmed in explore mode:
- build-only worktrees at `.worktrees/<change>` on `change/<name>`;
- agent-panel tabs, each with its own session and picker;
- the agent handles dependencies;
- verify in the worktree, then Ready to merge, then archive on main;
- a warning before archiving off main;
- Remove worktree is never forced.

It proposed three capabilities (`worktree-builds`, `parallel-agent-sessions`, `archive-guard`) and an Impact list by file.

## Reviewer Challenges
- Merge detection as described misses squash and rebase merges, and pull requests merged on the remote but not yet pulled. `git branch -d` refuses after a squash merge.
- Nothing says what happens to the change's outdated copy on main. Build or Verify could run twice.
- "main" and "base branch" are not defined.
- The Build in worktree preconditions are vague: main checkout on another branch, uncommitted change files, the branch or folder already existing.
- Automatic git queries and the edit to `.git/info/exclude` may conflict with "Studio never runs git on its own".
- Main's watcher and the repo scan would pick up `.worktrees/`.
- In Remove worktree, the order of stopping the agent and deleting the transcript is unclear when git refuses.
- What "Ready to merge" requires is undefined.
- Conformance: the Why section has 3 sentences, bolding is inconsistent, and there is no BREAKING statement.
- Too much implementation detail (the HOW). The README guidance sits inside a testable capability. The capability name overlaps with another one.

## Resolutions
- Accepted: merge detection is local only, after the user updates the base branch; it must handle squash and rebase; a refused `branch -d` shows git's message.
- Accepted: a change's Build and Verify run only in its worktree tab.
- Accepted: "base branch" is defined once, as what `gitInfo` already detects, and used throughout.
- Accepted: the Build in worktree preconditions are stated explicitly, with no automatic retry.
- Accepted in part: the exclude write is listed in the confirmation dialog and logged. Read-only queries need no click: `gitInfo` already runs them that way.
- Rejected: the watcher and scan concern. Verified in code: the watcher only watches `<repo>/openspec` (`server/src/index.ts`), and the scan never descends into a repo and skips hidden folders (`server/src/workspace.ts`).
- Accepted: Remove worktree keeps the tab and session when git refuses. The transcript is deleted only after a successful removal.
- Accepted: Ready to merge appears after a Verify turn finishes in the worktree tab. Studio does not judge whether Verify passed.
- Accepted: Why is now 2 sentences, bolding is consistent, and there is an explicit "No BREAKING changes" bullet. The README reversal is named as a changed recommendation.
- Accepted: the literal command, hint text, tab mockup and migration details were removed. The README guidance moved out of `archive-guard`. The capability was renamed to `agent-session-tabs` and owns tab selection.
- Rejected: a fully defined set of status dot states. The proposal commits to *busy* and *waiting for you*; the rest is left to specs.
- Deferred to design: worktrees created or deleted outside Studio (adopt, prune, orphaned tabs); resuming when the agent is gone or the repo has moved; locked worktrees; which tab receives each git log line.

## Remaining Risks
- Merge detection after a squash merge needs a content-based signal. The design has to pick one that doesn't give false positives.
- Tools run in the main checkout that ignore `.git/info/exclude` may still scan `.worktrees/`.
- Many parallel sessions and dependency installs cost tokens and disk. There is no limit, by the user's choice.

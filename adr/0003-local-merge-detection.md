# ADR-0003: Detect merged change branches locally, by ancestry or content, without fetching

- Status: accepted
- Date: 2026-12-31
- Supersedes: none
- Change: `build-in-worktree`

## Context and Problem Statement

After a worktree build, the user merges `change/<name>` with their own tools, usually through a PR that may squash or rebase. Studio has to notice the merge so it can offer to archive the change on the base branch (see ADR-0002) and remove the worktree.

Studio never changes git state without a click. Read-only queries, such as the branch shown in the header, already run in the background.

## Considered Options

- **Local ancestry or content check.** The branch counts as merged when either holds:
  - its tip is an ancestor of the local base branch;
  - it has commits since its fork point, and every file it changed is identical on the local base branch.

  Only local refs are read; Studio never fetches.
- **Ancestry only** (`git branch --merged`). This misses squash and rebase merges, which most PR workflows use.
- **Patch equivalence** (`git cherry`). This catches rebases but not squashes.
- **Fetch the remote and check there.** It would notice merges sooner, but Studio would contact the remote without a click.
- **A manual "I merged this" button.** It is always correct, but costs a step every time.

## Decision Outcome

Chosen option: **"local ancestry or content check"**. It covers merge commits, fast-forwards, squash merges and rebase merges. It also stays within Studio's rule of no git network access and no state changes without a click. The result only ever enables an offer (Archive, Remove worktree), so a rare false positive costs one ignored button and nothing runs by itself.

### Consequences

- Good: works for the common PR merge strategies with no configuration.
- Good: read-only, on the same triggers as today's git refresh (focus, file changes, turn ends).
- Bad: a merge on the remote is seen only after the user updates the local base branch. The UI shows a hint for this.
- Bad: false negative when the base branch later changes the same files again. Remove worktree stays available from the tab menu. A manual "mark as merged" is the fallback if this turns out to matter.
- Bad: false positive if the base branch independently gets identical edits. This is unlikely, and only enables an offer.

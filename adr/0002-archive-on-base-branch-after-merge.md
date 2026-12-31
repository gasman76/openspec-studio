# ADR-0002: Archive a change on the base branch after its implementation is merged

- Status: accepted
- Date: 2026-12-31
- Supersedes: none
- Change: `build-in-worktree`

## Context and Problem Statement

OpenSpec's archive step moves a change into `openspec/changes/archive/` and writes its delta specs into the main specs under `openspec/specs/`. Studio's README used to recommend archiving on the change's branch *before* merging, so that the code and the main spec update land in one PR.

With `build-in-worktree`, several changes are built in parallel. When each archives on its own branch, the main specs they touch conflict at merge time. The project's `openspec-git-discipline` skill already instructs agents to archive only on `main` after the merge, which contradicts the README.

## Considered Options

- **Archive on the base branch after the merge; warn otherwise.** Studio shows a confirmation warning before archiving in a worktree or on any branch other than the base branch, and the user may proceed.
- **Archive on the base branch after the merge; block otherwise.** Archive is disabled off the base branch.
- **Archive on the branch before merging** (the earlier README advice).
- **Advice only.** The README recommends it, but Studio doesn't intervene.

## Decision Outcome

Chosen option: **"archive on the base branch after the merge; warn otherwise"**. Changes are archived one at a time against the current base branch, so main-spec updates no longer conflict between parallel changes, and Studio agrees with the agents' git-discipline rule. The user chose a warning over a block, so that people who knowingly archive on a branch, for example for a single-PR workflow, can still do it.

### Consequences

- Good: no main-spec conflicts between parallel worktree builds that follow the advice.
- Good: Studio's UI, its README and the agents' skill give the same guidance.
- Bad: one change ends in two PRs or commits: the code (merged from the branch), then the archive on the base branch.
- Bad: a warning can be clicked through, and the agent's skill may then refuse anyway, which feels inconsistent to that user.
- Follow-up: the README's "Branches and commits" table is rewritten to merge first, then archive.

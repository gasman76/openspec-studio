# worktree-builds Specification

## Purpose
A change can be built in its own git worktree at `.worktrees/<name>` on the branch `change/<name>`, leaving the main checkout on the base branch free for drafting. This capability covers creating that worktree safely, building and verifying only there, showing its progress and Ready to merge on the board, detecting the merge locally, and removing the worktree without ever forcing.

## Requirements

### Requirement: Build in worktree is offered only for a change that can safely move
Studio SHALL offer Build in worktree for an active change only when:
- the main checkout is on the base branch;
- the change's folder has no uncommitted or untracked files;
- the branch `change/<name>` doesn't exist;
- the path `<repo>/.worktrees/<name>` doesn't exist;
- the installed git supports `git worktree remove` (git 2.17 or later).

When Studio doesn't offer the action, it SHALL show the reason that blocks it.

#### Scenario: Ready change on the base branch
- **GIVEN** the main checkout is on the base branch `main`
- **AND** the change `foo` has its proposal, specs and tasks committed and no uncommitted files
- **WHEN** the user opens `foo`
- **THEN** Build in worktree is available

#### Scenario: Main checkout on another branch
- **GIVEN** the main checkout is on the branch `change/bar`
- **WHEN** the user opens the change `foo`
- **THEN** Build in worktree is unavailable
- **AND** the reason says the main checkout must be on the base branch

#### Scenario: Uncommitted change files
- **GIVEN** `openspec/changes/foo/tasks.md` has uncommitted edits
- **WHEN** the user opens `foo`
- **THEN** Build in worktree is unavailable
- **AND** the reason says the change's files must be committed first

#### Scenario: Branch already exists
- **GIVEN** the branch `change/foo` already exists
- **WHEN** the user opens `foo`
- **THEN** Build in worktree is unavailable
- **AND** the reason names the existing branch

### Requirement: Build in worktree creates the worktree after confirmation
When the user confirms Build in worktree for change `<name>`, Studio SHALL:
- ensure `.git/info/exclude` lists `.worktrees/`;
- create a worktree at `<repo>/.worktrees/<name>` on a new branch `change/<name>` from the current commit;
- open the change's worktree tab and start the Build there.

The confirmation SHALL list these git steps. Studio SHALL log each one in the main tab and SHALL NOT edit `.gitignore`.

#### Scenario: First worktree in a repo
- **GIVEN** `.git/info/exclude` does not contain `.worktrees/`
- **WHEN** the user confirms Build in worktree for `foo`
- **THEN** `.git/info/exclude` contains `.worktrees/`
- **AND** `<repo>/.worktrees/foo` is a worktree on branch `change/foo`
- **AND** the main tab logs both steps
- **AND** `.gitignore` is unchanged

#### Scenario: Build starts in the new tab
- **WHEN** the user confirms Build in worktree for `foo`
- **THEN** a worktree tab for `foo` is selected
- **AND** a Build turn for `foo` runs in that tab with the worktree as its working directory

#### Scenario: git fails
- **GIVEN** creating the worktree fails, for example because the disk is full
- **WHEN** the user confirms Build in worktree
- **THEN** Studio shows git's error message
- **AND** no worktree tab is opened
- **AND** Studio does not retry

### Requirement: The Build prompt in a worktree asks the agent to install dependencies
When a Build turn starts in a worktree tab, the prompt Studio sends SHALL tell the agent that it is in a fresh git worktree and must install the project's dependencies before running tests.

Studio SHALL NOT copy ignored files, such as `.env` or `node_modules`, into a worktree.

#### Scenario: Build prompt in a worktree
- **WHEN** a Build turn for `foo` starts in its worktree tab
- **THEN** the prompt mentions `.worktrees/foo` and installing dependencies

#### Scenario: Build prompt on the base branch
- **WHEN** a Build turn starts in the main tab
- **THEN** the prompt has no worktree hint

#### Scenario: Ignored files are not copied
- **GIVEN** the main checkout has a `.env` file that git ignores
- **WHEN** Build in worktree creates `.worktrees/foo`
- **THEN** `.worktrees/foo/.env` does not exist

### Requirement: A change in a worktree builds and verifies only there
While a change has a worktree:
- the board SHALL mark the change as building in a worktree;
- the board SHALL show task progress read from the worktree's copy of `tasks.md`;
- opening the change SHALL select its worktree tab;
- Studio SHALL refuse Build and Verify for that change in the main checkout.

#### Scenario: Progress comes from the worktree
- **GIVEN** `foo` builds in a worktree, and that worktree's `tasks.md` has 3 of 5 tasks checked
- **AND** the base branch's copy has 0 of 5 checked
- **WHEN** the board is shown
- **THEN** the card for `foo` shows 3/5 and an "in worktree" marker

#### Scenario: Build on main is refused
- **GIVEN** `foo` has a worktree
- **WHEN** a Build or Verify for `foo` is requested for the main checkout
- **THEN** Studio refuses it and points to the worktree tab of `foo`

### Requirement: Ready to merge after Verify
When a Verify turn finishes successfully in a worktree tab, that tab and the change's board card SHALL show Ready to merge. A cancelled or failed Verify turn SHALL NOT. A later Build turn in the same worktree SHALL clear it.

Studio SHALL NOT merge, fetch, pull or push.

#### Scenario: Verify finishes
- **WHEN** a Verify turn for `foo` ends in its worktree tab
- **THEN** the tab and the card for `foo` show Ready to merge

#### Scenario: Verify cancelled
- **WHEN** a Verify turn for `foo` is cancelled in its worktree tab
- **THEN** Ready to merge is not shown

#### Scenario: Rebuild after Verify
- **GIVEN** `foo` shows Ready to merge
- **WHEN** a Build turn starts in the worktree tab of `foo`
- **THEN** Ready to merge is no longer shown

### Requirement: Studio detects a merged worktree branch locally
Studio SHALL treat `change/<name>` as merged in either case:
- its tip is an ancestor of the local base branch;
- it has commits since it forked, and a commit of the local base branch since that fork has every file it changed with the same content.

Studio SHALL use only local refs and SHALL NOT fetch. Once the branch is merged, the main tab SHALL offer Archive and the worktree tab SHALL show Remove worktree prominently.

#### Scenario: Merge commit
- **GIVEN** `change/foo` was merged into local `main` with a merge commit
- **WHEN** Studio refreshes git state
- **THEN** `foo` counts as merged
- **AND** the main tab offers Archive for `foo`

#### Scenario: Squash merge
- **GIVEN** the changes of `change/foo` were squash-merged into local `main` as one new commit
- **WHEN** Studio refreshes git state
- **THEN** `foo` counts as merged

#### Scenario: Squash merge, then archived on the base branch
- **GIVEN** the changes of `change/foo` were squash-merged into local `main`
- **AND** `foo` was then archived on `main`, which moved `openspec/changes/foo/`
- **WHEN** Studio refreshes git state
- **THEN** `foo` still counts as merged

#### Scenario: Merged on the remote only
- **GIVEN** `change/foo` was merged on the remote
- **AND** local `main` has not been updated
- **WHEN** Studio refreshes git state
- **THEN** `foo` does not count as merged
- **AND** the worktree tab hints to update `main` locally

#### Scenario: Branch without commits
- **GIVEN** `change/foo` has no commits since it forked
- **WHEN** Studio refreshes git state
- **THEN** `foo` does not count as merged

### Requirement: Remove worktree never forces
Remove worktree SHALL be available in every worktree tab's menu. It SHALL stop the tab's agent and remove the worktree without `--force`. Only after the removal succeeds SHALL it delete the tab's transcript and session.

If git refuses, Studio SHALL list the dirty files and keep the tab and its session. A merged branch MAY also be deleted with `git branch -d`. Review history SHALL NOT be affected.

#### Scenario: Clean removal after merge
- **GIVEN** `foo` is merged and its worktree has no uncommitted files
- **WHEN** the user confirms Remove worktree with "also delete branch" ticked
- **THEN** `.worktrees/foo` no longer exists, the branch `change/foo` is deleted, and the tab is closed
- **AND** the review rounds of `foo` are still listed

#### Scenario: Dirty worktree
- **GIVEN** `.worktrees/foo/src/a.ts` has uncommitted edits
- **WHEN** the user confirms Remove worktree
- **THEN** the worktree still exists
- **AND** Studio lists `src/a.ts`
- **AND** the worktree tab stays, with its transcript

#### Scenario: Branch delete refused after squash merge
- **GIVEN** `foo` was squash-merged and its worktree is clean
- **WHEN** the user confirms Remove worktree with "also delete branch" ticked
- **THEN** the worktree is removed
- **AND** Studio shows git's refusal to delete `change/foo`

#### Scenario: Branch delete not offered before merge
- **GIVEN** `change/foo` is not merged
- **WHEN** the user opens Remove worktree
- **THEN** the dialog has no option to delete the branch

### Requirement: Worktrees changed outside Studio are reconciled
Studio SHALL adopt a git worktree as a change's worktree when all of these hold:
- its path is `<repo>/.worktrees/<name>`;
- its branch is `change/<name>`;
- it contains `openspec/changes/<name>/`.

When Studio knows of a worktree that git no longer lists, its tab SHALL show it as missing and offer only Remove worktree. In that case, Remove worktree SHALL prune git's record of the worktree and delete the transcript and session.

#### Scenario: Worktree created by hand
- **GIVEN** the user ran `git worktree add -b change/foo .worktrees/foo` in a terminal
- **WHEN** Studio refreshes the repo
- **THEN** a worktree tab for `foo` exists

#### Scenario: Worktree folder deleted by hand
- **GIVEN** `foo` has a worktree tab, and the user deleted `.worktrees/foo` in a terminal
- **WHEN** Studio refreshes the repo
- **THEN** the tab for `foo` shows the worktree as missing
- **AND** Remove worktree is the only action offered there

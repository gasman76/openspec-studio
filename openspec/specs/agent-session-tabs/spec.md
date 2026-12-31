# agent-session-tabs Specification

## Purpose
The agent panel shows one tab per checkout of the selected repo: a main tab for the main checkout and a worktree tab for each change built in its own git worktree. Each tab is an independent agent session with its own working directory, transcript and agent choice, so changes can be drafted and built side by side.

## Requirements

### Requirement: The agent panel has a main tab and one tab per worktree
For the selected repo, the agent panel SHALL show a main tab for the main checkout. It SHALL also show one worktree tab for each of the repo's worktrees, labelled with the change name.

When the repo has no worktrees, the agent panel SHALL look and behave as it did before this change.

#### Scenario: Two worktrees
- **GIVEN** the repo has worktrees for `foo` and `baz`
- **WHEN** the user selects the repo
- **THEN** the agent panel shows the tabs `main`, `foo` and `baz`

#### Scenario: No worktrees
- **GIVEN** the repo has no worktrees
- **WHEN** the user selects the repo
- **THEN** the agent panel shows no tab bar

### Requirement: Each tab is an independent agent session
Each tab SHALL have its own agent session, transcript, agent picker and session options. The session's working directory SHALL be the tab's checkout: the main checkout for the main tab, the worktree for a worktree tab.

Turns, permission requests and questions SHALL appear only in the tab whose session produced them.

#### Scenario: Parallel turns
- **GIVEN** a Build turn is running in the worktree tab `foo`
- **WHEN** the user starts a Propose turn in the main tab
- **THEN** both turns run at the same time
- **AND** each transcript shows only its own turn

#### Scenario: Working directory
- **WHEN** the agent in the worktree tab `foo` writes `src/a.ts`
- **THEN** the file is written to `<repo>/.worktrees/foo/src/a.ts`

### Requirement: A worktree tab starts with the main tab's agent and keeps its own choice
A new worktree tab SHALL start with the agent selected in the main tab at the moment the worktree is created. After that, changing the agent in one tab SHALL NOT change the agent of any other tab.

#### Scenario: Inherited agent
- **GIVEN** the main tab uses Claude
- **WHEN** Build in worktree creates the tab `foo`
- **THEN** the tab `foo` uses Claude

#### Scenario: Independent choice
- **GIVEN** the tabs `main` and `foo` both use Claude
- **WHEN** the user switches the tab `foo` to Codex
- **THEN** the main tab still uses Claude

### Requirement: Sessions run in the background and resume
A tab's session SHALL keep running while another tab or another repo is selected. Studio SHALL NOT limit how many tab sessions run at once.

After a Studio restart, a worktree tab's session SHALL NOT start until its tab is opened. When it does start, it SHALL resume the previous agent session when the agent supports resuming.

#### Scenario: Switching tabs during a turn
- **GIVEN** a Build turn is running in the tab `foo`
- **WHEN** the user selects the main tab and later selects `foo` again
- **THEN** the turn kept running
- **AND** the transcript of `foo` shows everything it produced meanwhile

#### Scenario: Resume after restart
- **GIVEN** the tab `foo` had an agent session and Studio was restarted
- **WHEN** the user opens the tab `foo`
- **THEN** the previous session of `foo` resumes, with its transcript

### Requirement: Each tab shows its status
Each tab SHALL show a status marker:
- *busy* while a turn runs;
- *waiting for you* while a permission request or question is open;
- *error* when its agent failed;
- *Ready to merge* when its change is ready to merge;
- *not started* when no session runs.

A desktop notification raised by a tab's session SHALL name that tab's change.

#### Scenario: Waiting in the background
- **GIVEN** the main tab is selected
- **WHEN** the agent in the tab `foo` asks for a permission
- **THEN** the tab `foo` shows *waiting for you*
- **AND** the notification names `foo`

#### Scenario: Not started after restart
- **GIVEN** Studio was restarted
- **WHEN** the user selects the repo
- **THEN** the tab `foo` shows *not started*

### Requirement: Opening a change selects its tab
Opening a change on the board SHALL select the change's worktree tab if it has one, and the main tab otherwise.

#### Scenario: Change in a worktree
- **GIVEN** `foo` has a worktree and the main tab is selected
- **WHEN** the user opens `foo` on the board
- **THEN** the worktree tab `foo` is selected

#### Scenario: Change on the base branch
- **GIVEN** the worktree tab `foo` is selected
- **WHEN** the user opens the change `bar`, which has no worktree
- **THEN** the main tab is selected

### Requirement: Worktree tabs offer no repo-level actions
A worktree tab SHALL NOT offer New change, review rounds, Create branch or Commit. Those actions SHALL stay in the main tab.

#### Scenario: Commit in a worktree tab
- **WHEN** the worktree tab `foo` is selected
- **THEN** no Commit action is offered for `foo`

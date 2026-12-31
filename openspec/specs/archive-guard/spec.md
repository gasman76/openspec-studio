# archive-guard Specification

## Purpose
Archiving updates the main specs in `openspec/specs/`, and changes archived on separate branches conflict there. Studio warns before Archive runs anywhere other than the base branch, so archiving happens on the base branch after the change is merged, while still letting the user proceed.

## Requirements

### Requirement: Archiving off the base branch asks for confirmation
When Archive is requested in a worktree, or in a checkout on a branch other than the base branch, Studio SHALL first show a warning. The warning SHALL say that archiving belongs on the base branch after the merge, because changes archived on separate branches conflict in `openspec/specs/`. Archive SHALL run only if the user confirms.

#### Scenario: Archive on a feature branch
- **GIVEN** the main checkout is on the branch `change/foo`
- **WHEN** the user clicks Archive for `foo`
- **THEN** the warning is shown
- **AND** no archive turn has started

#### Scenario: Confirmed anyway
- **GIVEN** the warning is shown for `foo`
- **WHEN** the user chooses to archive anyway
- **THEN** the archive turn for `foo` starts

#### Scenario: Cancelled
- **GIVEN** the warning is shown for `foo`
- **WHEN** the user cancels
- **THEN** no archive turn starts

#### Scenario: Archive in a worktree tab
- **WHEN** the user requests Archive for `foo` in the worktree tab `foo`
- **THEN** the warning is shown

#### Scenario: Archive on the base branch
- **GIVEN** the main checkout is on the base branch `main`
- **WHEN** the user clicks Archive for `foo`
- **THEN** the archive turn starts without a warning

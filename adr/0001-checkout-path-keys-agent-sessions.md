# ADR-0001: A checkout's absolute path keys its agent session, transcript and API scope

- Status: accepted
- Date: 2026-12-31
- Supersedes: none
- Change: `build-in-worktree`

## Context and Problem Statement

Studio keyed everything by a *repo id*, the absolute real path of a repository:
- the live agent session (`Hub`);
- the stored session and transcript (`sessions`, `events`);
- the WebSocket fan-out and file watcher;
- every REST route.

That allowed one agent per repo. The change `build-in-worktree` needs several agents at once in one repo, one per git worktree. Studio needs a way to address each of them.

## Considered Options

- **Checkout path as the key.** Any checkout, whether the main checkout or a worktree under `<repo>/.worktrees/`, is addressed by its absolute real path, the same kind of id as a repo. A lookup (`worktreeOf`) says whether an id is a worktree and which repo and change it belongs to.
- **Composite key `(repo, worktree)`.** Every table, protocol message and route gets a second key part.
- **Worktrees as separate repos in the rail.** Each worktree is discovered and listed as its own repo.

## Decision Outcome

Chosen option: **"checkout path as the key"**. A worktree path already passes `repoPath()`, because it lies inside a registered folder. That means sessions, transcripts, watchers, agent resume and per-id agent choice work for worktrees without a schema migration or protocol change. The composite key gives the same result at the cost of migrating `sessions`/`events` and changing every message. Separate repos in the rail were rejected for the tab layout the user chose.

### Consequences

- Good: no data migration. Existing rows keep working for the main checkout, and older Studio versions simply ignore worktree rows.
- Good: future per-checkout features (another kind of isolated checkout, per-checkout settings) follow the same pattern.
- Bad: an id no longer always means "a repo". Routes that must not run in a worktree (propose, review, Create branch, Commit) have to check `worktreeOf` explicitly, and forgetting it is a silent bug.
- Bad: path-based keys break when a repo or worktree moves on disk, as repo ids already do today. Studio shows a worktree git no longer lists as missing.
- Follow-up: comments and review rounds stay keyed by `(repo, change)` on the main checkout's id. If review ever moves into worktrees, this ADR needs revisiting.

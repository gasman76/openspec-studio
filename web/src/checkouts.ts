// Agent state per checkout: the repo's main checkout and each change's worktree
// (one tab each). Every tab keeps its own session and transcript, also while
// another tab is shown, so messages are routed by checkout id.

import type { ChangeSummary, ChangeWorktree, GitInfo, LifecycleAction, LoggedEvent, RepoWorktree, ServerMsg, SessionState } from '../../shared/protocol.ts';

export interface Checkout { session: SessionState | null; events: LoggedEvent[] }
export type Checkouts = Record<string, Checkout>;

// The server replays at most this many events (db.ts events.list); keep the live
// transcript to the same window so a long session doesn't slow the page down.
export const MAX_EVENTS = 2000;
const appendEvent = (list: LoggedEvent[], e: LoggedEvent) => (list.length >= MAX_EVENTS ? [...list.slice(list.length - MAX_EVENTS + 1), e] : [...list, e]);

/** Apply a session, replay or event message to the checkout it belongs to; others are left alone. */
export function reduceCheckouts(cs: Checkouts, m: ServerMsg): Checkouts {
  if (m.type !== 'session' && m.type !== 'replay' && m.type !== 'event') return cs;
  const c = cs[m.repo];
  if (!c) return cs;
  const next: Checkout = m.type === 'session' ? { ...c, session: m.session }
    : m.type === 'replay' ? { ...c, events: m.entries }
    : { ...c, events: appendEvent(c.events, m.entry) };
  return { ...cs, [m.repo]: next };
}

/** A worktree tab: the repo's worktree and the change it builds (GET /api/changes `worktrees`). */
export type WorktreeTab = RepoWorktree;

/** The tab a change opens in: its worktree's, else the main tab (the repo id). */
export const tabFor = (changes: ChangeSummary[], repo: string, change: string): string =>
  changes.find((c) => c.name === change)?.worktree?.id ?? repo;

export type TabStatus = 'not-started' | 'busy' | 'waiting' | 'error' | 'ready-to-merge' | 'merged' | 'missing' | 'idle';

/** The marker a tab shows. A decision you owe the agent outranks everything else. */
export function tabStatus(c: Checkout | undefined, worktree?: ChangeWorktree | null): TabStatus {
  if (worktree?.status === 'missing') return 'missing';
  const s = c?.session;
  if (s && s.pendingInteractions > 0) return 'waiting';
  if (s?.status === 'busy' || s?.status === 'starting') return 'busy';
  if (s?.status === 'error') return 'error';
  if (worktree?.merged) return 'merged';
  if (worktree?.verifiedAt) return 'ready-to-merge';
  if (!s || s.status === 'exited') return 'not-started';
  return 'idle';
}

/** What a notification from this checkout is called: the change for a worktree tab, else the repo. */
export const checkoutName = (worktrees: RepoWorktree[], repoName: string | undefined, id: string): string | undefined =>
  worktrees.find((w) => w.id === id)?.change ?? repoName;

/**
 * Which tab runs a lifecycle step. Build and Verify of a change in a worktree run
 * only there; Archive stays in that change's worktree tab when it is the one shown
 * (the archive guard then warns); everything else is repo-level, in the main tab.
 */
export function actionTarget(changes: ChangeSummary[], repo: string, selected: string | null, action: LifecycleAction, change?: string): string {
  const wt = change ? changes.find((c) => c.name === change)?.worktree?.id : undefined;
  if ((action === 'apply' || action === 'verify') && wt) return wt;
  if (action === 'archive' && wt && selected === wt) return wt;
  return repo;
}

/** Archive belongs on the base branch after the merge: warn in a worktree or on any other branch. */
export const archiveNeedsWarning = (target: string, repo: string, git: GitInfo | null): boolean =>
  target !== repo || (!!git?.repo && !git.onBase);

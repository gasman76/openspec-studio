import { describe, expect, it } from 'vitest';
import type { AgentEvent, ChangeSummary, ChangeWorktree, LoggedEvent, ServerMsg, SessionState } from '../../shared/protocol.ts';
import { actionTarget, archiveNeedsWarning, type Checkout, type Checkouts, checkoutName, type TabStatus, reduceCheckouts, tabFor, tabStatus } from '../src/checkouts.ts';

const MAIN = '/r', WT = '/r/.worktrees/foo';
let seq = 0;
const entry = (event: AgentEvent): LoggedEvent => ({ seq: ++seq, at: '2026-12-31T00:00:00Z', event });
const say = (repo: string, text: string): ServerMsg => ({ type: 'event', repo, entry: entry({ kind: 'notice', level: 'info', text }) });
const texts = (cs: Checkouts, id: string) => cs[id].events.map((e) => (e.event as { text: string }).text);
const session = (repo: string, status: SessionState['status']): SessionState =>
  ({ repo, agent: 'claude', status, sessionId: 's', configOptions: [], pendingInteractions: 0, context: null });

const empty = (): Checkouts => ({ [MAIN]: { session: null, events: [] }, [WT]: { session: null, events: [] } });
const run = (cs: Checkouts, ...ms: ServerMsg[]) => ms.reduce(reduceCheckouts, cs);

describe('reduceCheckouts', () => {
  it('keeps each checkout its own transcript when events interleave', () => {
    const cs = run(empty(), say(MAIN, 'm1'), say(WT, 'w1'), say(MAIN, 'm2'), say(WT, 'w2'));
    expect(texts(cs, MAIN)).toEqual(['m1', 'm2']);
    expect(texts(cs, WT)).toEqual(['w1', 'w2']);
  });

  it('keeps each checkout its own session', () => {
    const cs = run(empty(), { type: 'session', repo: WT, session: session(WT, 'busy') }, { type: 'session', repo: MAIN, session: session(MAIN, 'ready') });
    expect(cs[WT].session?.status).toBe('busy');
    expect(cs[MAIN].session?.status).toBe('ready');
  });

  it("replaces only the replayed checkout's transcript", () => {
    const cs = run(empty(), say(MAIN, 'm1'), say(WT, 'old'), { type: 'replay', repo: WT, entries: [entry({ kind: 'notice', level: 'info', text: 'w-replayed' })] });
    expect(texts(cs, WT)).toEqual(['w-replayed']);
    expect(texts(cs, MAIN)).toEqual(['m1']);
  });

  it('ignores messages for a checkout it does not follow', () => {
    const cs = empty();
    expect(run(cs, say('/elsewhere', 'x'))).toBe(cs);
  });
});

const wt = (over: Partial<ChangeWorktree> = {}): ChangeWorktree => ({ id: WT, status: 'active', base: 'main', verifiedAt: null, merged: false, ...over });
const change = (name: string, worktree: ChangeWorktree | null = null) => ({ name, worktree } as ChangeSummary);

describe('worktree tabs', () => {
  it("opens a change in a worktree in that worktree's tab", () => {
    expect(tabFor([change('foo', wt())], MAIN, 'foo')).toBe(WT);
  });

  it('opens a change without a worktree in the main tab', () => {
    expect(tabFor([change('foo', wt()), change('bar')], MAIN, 'bar')).toBe(MAIN);
  });
});

describe('tabStatus', () => {
  const with_ = (status: SessionState['status'], pendingInteractions = 0) => ({ session: { ...session(WT, status), pendingInteractions }, events: [] });
  it.each([
    ['not started', { session: null, events: [] }, wt(), 'not-started'],
    ['busy', with_('busy'), wt(), 'busy'],
    ['waiting for you', with_('busy', 1), wt(), 'waiting'],
    ['error', with_('error'), wt(), 'error'],
    ['ready to merge', with_('ready'), wt({ verifiedAt: '2026-12-31' }), 'ready-to-merge'],
    ['merged', with_('ready'), wt({ verifiedAt: '2026-12-31', merged: true }), 'merged'],
    ['missing', { session: null, events: [] }, wt({ status: 'missing' }), 'missing'],
    ['idle', with_('ready'), wt(), 'idle'],
  ] as [string, Checkout, ChangeWorktree, TabStatus][])('%s', (_label, checkout, worktree, expected) => {
    expect(tabStatus(checkout, worktree)).toBe(expected);
  });
});

describe('checkoutName', () => {
  it("names a worktree tab by its change, also once that change is archived", () => {
    expect(checkoutName([{ ...wt(), change: 'foo' }], 'my-repo', WT)).toBe('foo');
  });

  it('names the main tab by the repo', () => {
    expect(checkoutName([{ ...wt(), change: 'foo' }], 'my-repo', MAIN)).toBe('my-repo');
  });
});

describe('actionTarget', () => {
  const cs = [change('foo', wt()), change('bar')];
  it.each([
    ['Build of a change in a worktree runs in its tab', 'apply', 'foo', MAIN, WT],
    ['Verify of a change in a worktree runs in its tab', 'verify', 'foo', MAIN, WT],
    ['Build of a change without a worktree runs in the main tab', 'apply', 'bar', WT, MAIN],
    ['Propose runs in the main tab', 'propose', undefined, WT, MAIN],
    ['Sync specs runs in the main tab', 'sync', 'foo', WT, MAIN],
    ["Archive from the change's worktree tab stays there", 'archive', 'foo', WT, WT],
    ['Archive from the main tab runs in the main tab', 'archive', 'foo', MAIN, MAIN],
  ] as const)('%s', (_label, action, name, selected, expected) => {
    expect(actionTarget(cs, MAIN, selected, action, name)).toBe(expected);
  });
});

describe('archiveNeedsWarning', () => {
  const git = (onBase: boolean) => ({ repo: true, branch: onBase ? 'main' : 'change/foo', base: 'main', onBase });
  it('warns in a worktree', () => expect(archiveNeedsWarning(WT, MAIN, git(true))).toBe(true));
  it('warns on a branch other than the base branch', () => expect(archiveNeedsWarning(MAIN, MAIN, git(false))).toBe(true));
  it('does not warn on the base branch', () => expect(archiveNeedsWarning(MAIN, MAIN, git(true))).toBe(false));
  it('does not warn outside git', () => expect(archiveNeedsWarning(MAIN, MAIN, { repo: false, branch: null, base: null, onBase: false })).toBe(false));
});

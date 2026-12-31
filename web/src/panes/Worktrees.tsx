// Worktrees in the UI: the agent column's tabs (main + one per worktree), Build in
// worktree with its confirmation, and Remove worktree. Every git step here is a
// button the user confirmed; the server logs each one in the main tab.

import { useEffect, useState } from 'react';
import { AlertTriangle, Check, Circle, FolderGit2, GitBranch, GitMerge, MoreHorizontal, Trash2 } from 'lucide-react';
import type { ChangeSummary, GitPendingFile } from '../../../shared/protocol.ts';
import { api, type RemoveWorktreeResult } from '../lib/api.ts';
import { type TabStatus, tabStatus, type WorktreeTab } from '../checkouts.ts';
import { buildInWorktree, removeWorktree, selectCheckout, useStore } from '../store.ts';
import { Button, cx, Dialog, IconButton, Menu, MenuItem, Spinner } from '../lib/ui.tsx';
import { AgentPanel } from './AgentPanel.tsx';

const MARK: Record<TabStatus, { label: string; node: React.ReactNode }> = {
  'not-started': { label: 'Not started', node: <Circle size={8} className="text-muted" /> },
  idle: { label: 'Ready', node: <span className="h-2 w-2 rounded-full bg-ok" /> },
  busy: { label: 'Working', node: <Spinner className="h-2.5 w-2.5" /> },
  waiting: { label: 'Waiting for you', node: <span className="h-2 w-2 animate-pulse rounded-full bg-warn" /> },
  error: { label: 'Error', node: <span className="h-2 w-2 rounded-full bg-bad" /> },
  'ready-to-merge': { label: 'Ready to merge', node: <GitMerge size={11} className="text-ok" /> },
  merged: { label: 'Merged', node: <Check size={11} strokeWidth={3} className="text-ok" /> },
  missing: { label: 'Worktree missing', node: <AlertTriangle size={11} className="text-bad" /> },
};

let openRemove: (change: string) => void = () => {};

function Tab({ id, label, status, tab }: { id: string; label: string; status: TabStatus; tab?: WorktreeTab }) {
  const selected = useStore((s) => s.checkout === id);
  const m = MARK[status];
  return (
    <div
      className={cx('group flex shrink-0 items-center gap-1.5 rounded-t-lg border border-b-0 pl-2.5 text-[12.5px]',
        tab ? 'pr-0.5' : 'pr-2.5', selected ? 'border-line bg-surface font-medium text-fg' : 'border-transparent text-muted hover:text-fg')}>
      <button type="button" role="tab" aria-selected={selected} onClick={() => selectCheckout(id)} className="flex min-w-0 items-center gap-1.5 py-1.5"
        title={`${tab ? `.worktrees/${tab.change} on change/${tab.change}` : 'The main checkout'} · ${m.label}`}>
        <span className="flex w-3 justify-center" role="img" aria-label={m.label}>{m.node}</span>
        <span className="max-w-[10rem] truncate">{label}</span>
      </button>
      {tab && (
        <Menu align="right" trigger={(t) => <IconButton title="Worktree actions" onClick={t} className="h-6 w-6 opacity-60 group-hover:opacity-100"><MoreHorizontal size={13} /></IconButton>}>
          {(close) => <MenuItem icon={<Trash2 />} danger onClick={() => { openRemove(tab.change); close(); }}>Remove worktree…</MenuItem>}
        </Menu>
      )}
    </div>
  );
}

/** Main tab plus one per worktree; hidden while the repo has no worktree. */
function AgentTabs({ tabs }: { tabs: WorktreeTab[] }) {
  const { repo, checkouts } = useStore();
  if (!repo || !tabs.length) return null;
  return (
    <div role="tablist" aria-label="Agent sessions" className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-l border-line bg-bg px-2 pt-1.5">
      <Tab id={repo} label="main" status={tabStatus(checkouts[repo])} />
      {tabs.map((t) => <Tab key={t.id} id={t.id} label={t.change} status={tabStatus(checkouts[t.id], t)} tab={t} />)}
    </div>
  );
}

/** What a worktree tab says above its transcript: Ready to merge, merged, or nothing. */
function WorktreeBanner({ tab }: { tab: WorktreeTab }) {
  if (tab.merged) {
    return (
      <div className="flex items-center gap-2 border-b border-l border-ok/30 bg-ok-soft px-3 py-2 text-[12.5px]">
        <Check size={14} className="shrink-0 text-ok" />
        <span className="min-w-0 flex-1">Merged into <b className="font-mono font-medium">{tab.base}</b>. Archive it in the main tab, then remove this worktree.</span>
        <Button size="sm" variant="primary" onClick={() => openRemove(tab.change)}><Trash2 size={13} /> Remove worktree</Button>
      </div>
    );
  }
  if (!tab.verifiedAt) return null;
  return (
    <div className="border-b border-l border-ok/30 bg-ok-soft px-3 py-2 text-[12.5px]">
      <div className="flex items-center gap-1.5 font-medium text-ok"><GitMerge size={14} /> Ready to merge</div>
      <p className="mt-0.5 text-fg-2">
        Merge <b className="font-mono font-medium">change/{tab.change}</b> with your git tools or a pull request; Studio never merges.
        {' '}Merged on the remote? Update <b className="font-mono font-medium">{tab.base}</b> locally so Studio sees it.
      </p>
    </div>
  );
}

/** A worktree git no longer knows (e.g. its folder was deleted): only Remove is offered. */
function MissingWorktree({ tab }: { tab: WorktreeTab }) {
  return (
    <aside className="flex h-full flex-col items-center justify-center gap-3 border-l border-line bg-surface px-6 text-center">
      <AlertTriangle size={22} className="text-bad" />
      <p className="text-[13px] text-fg-2">
        The worktree of <b>{tab.change}</b> is missing: git no longer lists <code className="font-mono text-xs">.worktrees/{tab.change}</code>.
      </p>
      <Button variant="danger" onClick={() => openRemove(tab.change)}><Trash2 size={14} /> Remove worktree</Button>
      <p className="text-[11px] text-muted">Prunes git's record of it and deletes this tab's transcript. The branch change/{tab.change} stays.</p>
    </aside>
  );
}

const FILE_MARK: Record<GitPendingFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };

function RemoveWorktreeDialog({ change, onClose }: { change: string | null; onClose: () => void }) {
  const tab = useStore((s) => s.worktrees.find((t) => t.change === change));
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<RemoveWorktreeResult | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset for each change the dialog opens for
  useEffect(() => { setDeleteBranch(false); setResult(null); setWorking(false); }, [change]);
  if (!change) return null;
  const merged = !!tab?.merged || (result?.ok === true && !!result.branch);
  const done = result?.ok === true;
  const go = async () => {
    setWorking(true);
    const r = await removeWorktree(change, merged && deleteBranch);
    setWorking(false);
    if (!r) return;
    // a clean removal just closes; a refusal (or git keeping the branch) is shown
    if (r.ok && (!r.branch || r.branch.ok)) onClose();
    else setResult(r);
  };
  return (
    <Dialog open onClose={() => !working && onClose()} title={`Remove the worktree of ${change}`}
      footer={done ? <Button onClick={onClose}>Close</Button> : <>
        <Button variant="ghost" disabled={working} onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={working} onClick={go}>{working ? <Spinner /> : <Trash2 size={14} />} Remove worktree</Button>
      </>}>
      {done ? (
        <div className="text-[13px] text-fg-2">
          <p>The worktree is removed.</p>
          {result.branch && !result.branch.ok && (
            <>
              <p className="mt-2">git kept the branch <b className="font-mono">change/{change}</b>:</p>
              <pre className="mt-1 whitespace-pre-wrap rounded-lg bg-surface-2 p-2 font-mono text-[11.5px]">{result.branch.output}</pre>
              <p className="mt-1 text-[12px] text-muted">After a squash merge git can't tell it is merged. Delete it in your git client with <code className="font-mono">git branch -D change/{change}</code> if you are sure.</p>
            </>
          )}
        </div>
      ) : (
        <>
          <p className="text-[13px] text-fg-2">
            {tab?.status === 'missing'
              ? <>Prunes git's record of <code className="font-mono text-xs">.worktrees/{change}</code>, then deletes this tab's transcript and session.</>
              : <>Stops this tab's agent and runs <code className="font-mono text-xs">git worktree remove .worktrees/{change}</code>, never forced: uncommitted work keeps it. Then the tab's transcript and session are deleted.</>}
            {' '}Review rounds and comments stay.
          </p>
          {merged && tab?.status !== 'missing' && (
            <label className="mt-3 flex cursor-pointer items-start gap-2 text-[13px]">
              <input type="checkbox" className="mt-0.5" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} />
              <span>Also delete the branch <b className="font-mono font-medium">change/{change}</b><span className="block text-[11.5px] text-muted">git branch -d: git refuses if it can't see the merge</span></span>
            </label>
          )}
          {result && !result.ok && (
            <div className="mt-3 rounded-xl border border-bad/30 bg-bad-soft p-3 text-[12.5px]">
              <p className="font-medium text-bad">git kept the worktree.</p>
              {result.dirty.length > 0 ? (
                <>
                  <p className="mt-1 text-fg-2">These files are not committed. Commit or discard them in <code className="font-mono">.worktrees/{change}</code>, then try again:</p>
                  <ul className="mt-1.5 max-h-40 overflow-y-auto rounded-lg bg-surface px-2 py-1 font-mono text-[11.5px]">
                    {result.dirty.map((f) => <li key={f.path}><span className="mr-2 font-semibold">{FILE_MARK[f.status]}</span>{f.path}</li>)}
                  </ul>
                </>
              ) : <pre className="mt-1 whitespace-pre-wrap font-mono text-[11.5px]">{result.error}</pre>}
              <p className="mt-1.5 text-[11.5px] text-muted">The tab and its session stay.</p>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}

/** The agent column: tabs when the repo has worktrees, the selected tab's panel, and Remove worktree. */
export function AgentColumn() {
  const { repo, worktrees: tabs, checkout } = useStore();
  const [removing, setRemoving] = useState<string | null>(null);
  openRemove = setRemoving;
  const tab = tabs.find((t) => t.id === checkout);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <AgentTabs tabs={tabs} />
      {tab && <WorktreeBanner tab={tab} />}
      <div className="min-h-0 flex-1">
        {tab?.status === 'missing' ? <MissingWorktree tab={tab} /> : <AgentPanel key={repo ? checkout ?? repo : 'none'} />}
      </div>
      <RemoveWorktreeDialog change={removing} onClose={() => setRemoving(null)} />
    </div>
  );
}

/** Whether Build in worktree can run for a change now, as the server sees it (null while asking). */
function useBuildCheck(change: string | null) {
  const repo = useStore((s) => s.repo);
  const branch = useStore((s) => s.git?.branch);
  const lastModified = useStore((s) => s.changes.find((c) => c.name === change)?.lastModified);
  const [check, setCheck] = useState<{ blocker: string | null; needsExclude: boolean } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check when the change's files or the branch change
  useEffect(() => {
    setCheck(null);
    if (!repo || !change) return;
    let live = true;
    api.checkWorktree(repo, change).then((r) => { if (live) setCheck(r); }).catch(() => {});
    return () => { live = false; };
  }, [repo, change, lastModified, branch]);
  return check;
}

/** "In worktree" next to Build: disabled with the reason when the change can't move yet. */
export function BuildInWorktreeButton({ c, onOpen }: { c: ChangeSummary; onOpen: (change: string) => void }) {
  const check = useBuildCheck(c.name);
  return (
    <Button size="sm" disabled={!check || !!check.blocker} onClick={() => onOpen(c.name)}
      title={check?.blocker ?? (check ? `Build ${c.name} in its own git worktree, with its own agent tab, so the main checkout stays free` : 'Checking…')}>
      <FolderGit2 size={13} /> In worktree
    </Button>
  );
}

/** The confirmation: lists the git steps, or says what blocks them. */
export function BuildInWorktreeDialog({ change, onClose }: { change: string | null; onClose: () => void }) {
  const agentLabel = useStore((s) => {
    const id = s.checkout === s.repo ? s.agent : (localStorage.getItem(`agent:${s.repo}`) || s.defaultAgent);
    return s.agents.find((a) => a.id === id)?.label ?? id;
  });
  const check = useBuildCheck(change);
  const [working, setWorking] = useState(false);
  if (!change) return null;
  const go = async () => {
    setWorking(true);
    const ok = await buildInWorktree(change);
    setWorking(false);
    if (ok) onClose();
  };
  return (
    <Dialog open onClose={() => !working && onClose()} title={`Build ${change} in a worktree`}
      footer={<>
        <Button variant="ghost" disabled={working} onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={working || !check || !!check.blocker} onClick={go}>{working ? <Spinner /> : <FolderGit2 size={14} />} Create worktree and build</Button>
      </>}>
      {!check ? <p className="flex items-center gap-2 text-[13px] text-muted"><Spinner /> Checking…</p>
        : check.blocker ? (
          <p className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn-soft px-3 py-2 text-[13px]">
            <AlertTriangle size={15} className="mt-px shrink-0 text-warn" /><span>{check.blocker}</span>
          </p>
        ) : <>
          <p className="text-[13px] text-fg-2">Studio runs these git steps, and logs each one in the main tab:</p>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-[12.5px]">
            {check.needsExclude && (
              <li>Add <code className="font-mono">.worktrees/</code> to <code className="font-mono">.git/info/exclude</code>: local to this clone, never committed. <span className="text-muted">.gitignore is not touched.</span></li>
            )}
            <li><code className="font-mono">git worktree add -b change/{change} .worktrees/{change} HEAD</code>: a new branch from the current commit.</li>
          </ol>
          <p className="mt-3 flex items-start gap-1.5 text-[12.5px] text-muted">
            <GitBranch size={13} className="mt-px shrink-0" />
            <span>Then a <b className="text-fg-2">{change}</b> tab opens with {agentLabel} and starts Build there. The agent installs dependencies first: ignored files such as <code className="font-mono">.env</code> or <code className="font-mono">node_modules</code> are not copied. Drafting and review stay in the main tab.</span>
          </p>
        </>}
    </Dialog>
  );
}

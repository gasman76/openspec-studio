// The HTTP API and the state it shares with the WebSocket side (agent hub,
// subscribers, watchers). Importing this module starts nothing: index.ts listens.

import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import type { WebSocket } from 'ws';
import chokidar, { type FSWatcher } from 'chokidar';
import type { ArchivedChange, ServerMsg } from '../../shared/protocol.ts';
import { agents, DEFAULT_AGENT, getAgent } from './agents.ts';
import { comments, events, rounds, sessions, worktrees } from './db.ts';
import { Hub } from './acp/hub.ts';
import * as openspec from './openspec.ts';
import { hasOpenSpec, safeResolve, STUDIO_DIR, STUDIO_VERSION } from './repos.ts';
import { addRoot, browse, findRepos, removeRoot, repoPath, reviewInRepo, roots, setReviewInRepo } from './workspace.ts';
import { changeSchema, bundledInstalled, installSchemas, listSchemas, proposePrompt, projectSchema, schemaExists, schemaKind, setChangeSchema } from './workflows.ts';
import { syncTaskMarkers } from './tasks/sync.ts';
import { importRecords, readReviewFile, REVIEW_FILE, writeReviewFile } from './review/repoFile.ts';
import { randomUUID } from 'node:crypto';
import { updateInfo } from './updates.ts';
import { addWorktree, commitFiles, createBranch, deleteMergedBranch, ensureWorktreeExclude, gitInfo, mergeState, pendingFiles, pruneWorktrees, removeWorktree, scopePaths, worktreeBranch, worktreeExcludeListed } from './git.ts';
import { buildBlocker, overlayWorktrees, worktreeHint, worktreeList, worktreeOf } from './worktrees.ts';
import { allowedHostnames, hostAllowed, mutationAllowed } from './security.ts';
import { closeRound, createComment, patchComment, sendReview } from './review/service.ts';
import { gitBranchBody, gitCommitBody, settingsBody, actionBody, changeBody, commentCreate, commentPatch, initBody, installSchemasBody, parseOr400, removeWorktreeBody, retargetBody, rootBody } from './schemas.ts';
import type { z } from 'zod';

// ---- realtime fan-out --------------------------------------------------------
export const subscribers = new Map<string, Set<WebSocket>>(); // repo -> sockets
export const send = (ws: WebSocket, m: ServerMsg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
export const broadcast = (repo: string, m: ServerMsg) => subscribers.get(repo)?.forEach((ws) => { send(ws, m); });

export const hub = new Hub({
  onEvent: (repo, entry) => broadcast(repo, { type: 'event', repo, entry }),
  onState: (repo, session) => { broadcast(repo, { type: 'session', repo, session }); syncWatcher(repo); },
});

// watch <repo>/openspec while anyone looks at the repo or an agent runs there
export const watchers = new Map<string, FSWatcher>();
export const debounce = new Map<string, NodeJS.Timeout>();
export function syncWatcher(repo: string) {
  const want = (subscribers.get(repo)?.size ?? 0) > 0 || !!hub.get(repo);
  const abs = repoPath(repo);
  if (want && abs && !watchers.has(repo)) {
    // WSL: inotify is unreliable on Windows drives (/mnt/c), so poll there
    const poll = abs.startsWith('/mnt/');
    const w = chokidar.watch(path.join(abs, 'openspec'), {
      ignoreInitial: true, depth: 8, awaitWriteFinish: { stabilityThreshold: 150 },
      ignored: (p: string) => path.basename(p) === REVIEW_FILE, // Studio writes it itself
      usePolling: poll, interval: 700, binaryInterval: 2000,
    });
    w.on('all', (_ev, file) => {
      clearTimeout(debounce.get(repo));
      debounce.set(repo, setTimeout(() => broadcast(repo, { type: 'artifacts_changed', repo, path: path.relative(abs, file) }), 250));
    });
    watchers.set(repo, w);
  } else if (!want && watchers.has(repo)) {
    watchers.get(repo)!.close();
    watchers.delete(repo);
  }
}
/** Keep the repo's copy of a change's review history current (repos that opted in). */
function exportReview(repo: string, change: string) {
  const abs = repoPath(repo);
  if (!abs || !reviewInRepo(repo)) return;
  try { writeReviewFile(openspec.changeDir(abs, change), change, comments.list(repo, change), rounds.list(repo, change)); }
  catch (e) { console.warn(`review export for ${change} failed:`, (e as Error).message); }
}
export const reviewChanged = (repo: string, change: string) => {
  exportReview(repo, change);
  broadcast(repo, { type: 'review_changed', repo, change });
};

// ---- HTTP API ------------------------------------------------------------------
export const app = new Hono();

const ALLOWED = allowedHostnames();

// DNS rebinding: only answer requests addressed to a host we serve (everything, incl. static files)
app.use('*', async (c, next) => {
  if (!hostAllowed(c.req.header('host'), ALLOWED)) return c.text('forbidden host', 403);
  await next();
});

// CSRF: mutating requests must be same-origin (and POSTs JSON)
app.use('/api/*', async (c, next) => {
  if (!mutationAllowed(c.req.method, c.req.header('host'), c.req.header('origin'), c.req.header('content-type'), ALLOWED)) {
    return c.json({ error: 'forbidden' }, 403);
  }
  await next();
});
app.onError((e, c) => c.json({ error: e.message }, ((e as any).status ?? 500) as 500));

const repoOf = (c: Context, name?: string) => {
  const repo = name ?? c.req.query('repo') ?? '';
  const abs = repoPath(repo);
  if (!abs) throw Object.assign(new Error('repo not found'), { status: 404 });
  return { repo, abs };
};
/** Repo-level actions (drafting, review, branch, commit) belong to the main tab, never a worktree's. */
const mainOnly = (repo: string) => {
  const w = worktreeOf(repo);
  if (w) throw Object.assign(new Error(`Not available in the worktree of ${w.change}: use the main tab.`), { status: 409 });
};
const body = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> => {
  const raw = await c.req.json().catch(() => { throw Object.assign(new Error('invalid request: body is not JSON'), { status: 400 }); });
  return parseOr400(schema, raw);
};
const validChange = (abs: string, change: unknown): change is string =>
  typeof change === 'string' && /^[\w.-]+$/.test(change) && fs.existsSync(openspec.changeDir(abs, change));

app.get('/api/config', (c) => c.json({
  defaultAgent: DEFAULT_AGENT, platform: process.platform, version: STUDIO_VERSION,
  agents: agents().map(({ id, label, openspecTool }) => ({ id, label, openspecTool })),
}));

// branch and friends; read-only (git actions are separate POSTs). With ?change= or
// ?archived=, also the uncommitted files that change's commit would hold.
type GitScope = { change: string } | { archived: string; change: string };
const gitScope = (abs: string, q: { change?: string; archived?: string }): GitScope | null => {
  if (q.archived) {
    if (!/^[\w.-]+$/.test(q.archived) || !fs.existsSync(openspec.archivedDir(abs, q.archived))) return null;
    return { archived: q.archived, change: openspec.archivedChangeName(q.archived) };
  }
  return validChange(abs, q.change) ? { change: q.change } : null;
};
app.get('/api/git', async (c) => {
  const { repo, abs } = repoOf(c);
  const info = await gitInfo(abs);
  const scope = info.repo ? gitScope(abs, { change: c.req.query('change'), archived: c.req.query('archived') }) : null;
  return c.json({ ...info, worktree: !!worktreeOf(repo), pending: scope ? (await pendingFiles(abs, scopePaths(scope))).map(({ path, status }) => ({ path, status })) : [] });
});
const agentBusy = (repo: string) => hub.get(repo)?.status === 'busy';
/** Studio drives OpenSpec 2.x only: 1.x gets the upgrade message instead of a broken run. */
const v2Only = async (abs: string) => openspec.supportedVersion(await openspec.cliVersion(abs));

// "Create branch change/<name>": from the current HEAD, the change's files come along
app.post('/api/git/branch', async (c) => {
  const b = await body(c, gitBranchBody);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  if (agentBusy(repo)) return c.json({ error: 'The agent is still working. Wait for it to finish first.' }, 409);
  const name = `change/${b.change}`;
  const r = await createBranch(abs, name);
  if (!r.ok) return c.json({ error: r.output }, 409);
  hub.emit(repo, { kind: 'notice', level: 'info', text: `git switch -c ${name}` });
  return c.json(await gitInfo(abs));
});

// "Commit": exactly the files the user saw, and only files of that change's scope
app.post('/api/git/commit', async (c) => {
  const b = await body(c, gitCommitBody);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  const scope = gitScope(abs, b);
  if (!scope) return c.json({ error: 'unknown change' }, 400);
  if (agentBusy(repo)) return c.json({ error: 'The agent is still working. Wait for it to finish first.' }, 409);
  const pending = await pendingFiles(abs, scopePaths(scope));
  const wanted = new Set(b.files);
  const files = pending.filter((f) => wanted.has(f.path));
  if (!files.length) return c.json({ error: 'Nothing to commit: those files have no changes any more.' }, 409);
  const r = await commitFiles(abs, files, b.message);
  if (!r.ok) {
    hub.emit(repo, { kind: 'notice', level: 'error', text: `git commit failed\n${r.output}` });
    return c.json({ error: r.output || 'git commit failed' }, 500);
  }
  hub.emit(repo, { kind: 'notice', level: 'info', text: `git commit ${r.commit}: ${b.message.split('\n')[0]} (${files.length} file${files.length === 1 ? '' : 's'})` });
  return c.json({ commit: r.commit, files: files.length });
});

// ---- worktrees: Build in worktree and Remove worktree (buttons the user confirmed)
// can Build in worktree run for this change (and does it need the exclude edit)? Read-only.
app.get('/api/worktrees/check', async (c) => {
  const { repo, abs } = repoOf(c);
  const change = c.req.query('change');
  if (!validChange(abs, change)) return c.json({ error: 'unknown change' }, 400);
  const blocker = worktreeOf(repo) ? 'Build in worktree runs from the main tab.' : await buildBlocker(abs, change);
  return c.json({ blocker, needsExclude: !(await worktreeExcludeListed(abs)) });
});

app.post('/api/worktrees', async (c) => {
  const b = await body(c, changeBody);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  const blocker = await buildBlocker(abs, b.change);
  if (blocker) return c.json({ error: blocker }, 409);
  const log = (level: 'info' | 'error', text: string) => hub.emit(repo, { kind: 'notice', level, text });
  const ex = await ensureWorktreeExclude(abs);
  if (!ex.ok) { log('error', `Adding .worktrees/ to .git/info/exclude failed\n${ex.output}`); return c.json({ error: ex.output }, 500); }
  if (ex.added) log('info', ex.output);
  const add = await addWorktree(abs, b.change);
  if (!add.ok) { log('error', `git worktree add failed\n${add.output}`); return c.json({ error: add.output }, 500); }
  log('info', `git worktree add -b ${worktreeBranch(b.change)} .worktrees/${b.change} HEAD`);
  const info = await gitInfo(abs);
  worktrees.put({ repo, change: b.change, path: add.path!, base: info.base ?? info.branch ?? 'main', createdAt: new Date().toISOString(), verifiedAt: null });
  broadcast(repo, { type: 'artifacts_changed', repo, path: `changes/${b.change}/tasks.md` });
  return c.json({ id: add.path });
});

// stop the tab's agent, remove without --force, and only then forget the tab
app.delete('/api/worktrees', async (c) => {
  const b = await body(c, removeWorktreeBody);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  const row = worktrees.get(repo, b.change);
  if (!row) return c.json({ error: `${b.change} has no worktree` }, 404);
  const log = (level: 'info' | 'error', text: string) => hub.emit(repo, { kind: 'notice', level, text });
  hub.stop(row.path);
  // merged? asked before removing, while the branch is certainly still there
  const merged = b.deleteBranch ? await mergeState(abs, b.change, row.base) : false;
  if (fs.existsSync(row.path)) {
    const rm = await removeWorktree(abs, b.change);
    if (!rm.ok) {
      log('error', `git worktree remove .worktrees/${b.change} refused\n${rm.output}`);
      return c.json({ error: rm.output, dirty: rm.dirty }, 409);
    }
    log('info', `git worktree remove .worktrees/${b.change}`);
  } else {
    // deleted by hand: only git's record is left
    const pr = await pruneWorktrees(abs);
    if (!pr.ok) { log('error', `git worktree prune failed\n${pr.output}`); return c.json({ error: pr.output }, 500); }
    log('info', 'git worktree prune');
  }
  events.clear(row.path);
  sessions.clearAll(row.path);
  worktrees.delete(repo, b.change);
  let branch: { ok: boolean; output: string } | undefined;
  if (merged) {
    branch = await deleteMergedBranch(abs, b.change);
    log(branch.ok ? 'info' : 'error', `git branch -d ${worktreeBranch(b.change)}${branch.output ? `\n${branch.output}` : ''}`);
  }
  broadcast(repo, { type: 'artifacts_changed', repo, path: `changes/${b.change}/tasks.md` });
  return c.json(branch ? { ok: true, branch } : { ok: true });
});

// a newer Studio on npm (checked at most once a day, see updates.ts)
app.get('/api/update', async (c) => c.json(await updateInfo()));

const listRepos = async (refresh = false) => {
  const { repos, truncated } = await findRepos(refresh);
  return {
    roots: roots().map((r) => ({ ...r, truncated: truncated.includes(r.path) })),
    repos: repos.map((r) => ({ ...r, openspec: hasOpenSpec(r.id), session: hub.get(r.id)?.state() ?? null })),
  };
};
app.get('/api/repos', async (c) => c.json(await listRepos(c.req.query('refresh') === '1')));

// folders the studio works in, chosen in the UI
app.post('/api/roots', async (c) => {
  const b = await body(c, rootBody);
  try { addRoot(b.path); } catch (e: any) { return c.json({ error: e.message }, 400); }
  return c.json(await listRepos(true));
});
app.delete('/api/roots', async (c) => {
  const b = await body(c, rootBody);
  // stop agents in repos that are no longer reachable
  removeRoot(b.path);
  for (const id of hub.repos()) if (!repoPath(id)) hub.stop(id);
  return c.json(await listRepos());
});
app.get('/api/browse', (c) => {
  try { return c.json(browse(c.req.query('path'))); } catch (e: any) { return c.json({ error: e.message }, 400); }
});

app.post('/api/init', async (c) => {
  const b = await body(c, initBody);
  const { repo, abs } = repoOf(c, b.repo);
  const agent = getAgent(b.agent);
  if (!agent?.openspecTool) return c.json({ error: 'agent has no OpenSpec integration' }, 400);
  if (hasOpenSpec(abs)) return c.json({ error: 'already initialized' }, 409);
  if (!await v2Only(abs)) return c.json({ error: `OpenSpec 2.x is required (found ${await openspec.cliVersion(abs)}). Update: npm install -g @fission-ai/openspec@latest` }, 409);
  const r = await openspec.init(abs, agent.openspecTool);
  hub.emit(repo, { kind: 'notice', level: r.ok ? 'info' : 'error', text: `openspec init --tools ${agent.openspecTool} --scope project\n${r.out.trim()}` });
  return c.json({ ok: r.ok, output: r.out }, r.ok ? 200 : 500);
});

app.get('/api/changes', async (c) => {
  const { repo, abs } = repoOf(c);
  // schemas first: the change list maps each change's schema to Studio behaviour
  const schemas = await listSchemas(abs);
  const kinds = new Map(schemas.map((s) => [s.name, s.kind]));
  const [active, archived] = await Promise.all([
    openspec.listChanges(abs, (ch) => comments.list(repo, ch), (name) => (name ? kinds.get(name) ?? schemaKind(abs, name) : null)),
    openspec.listArchived(abs),
  ]);
  const wts = worktreeOf(repo) ? [] : await worktreeList(abs);
  return c.json({
    active: overlayWorktrees(active, wts), worktrees: wts, archived, specs: openspec.listSpecs(abs), workflows: openspec.installedWorkflows(abs), reviewInRepo: reviewInRepo(repo),
    schemas, projectSchema: projectSchema(abs), openspecVersion: await openspec.cliVersion(abs), bundledInstalled: bundledInstalled(),
  });
});

// the schemas Studio ships, copied to the machine-wide user schema dir
app.post('/api/workflows/install', async (c) => {
  const b = await body(c, installSchemasBody);
  const { repo, abs } = repoOf(c, b.repo);
  const r = await installSchemas({ repoAbs: abs, force: b.force });
  const conflicts = r.installed.filter((s) => s.status === 'conflict');
  hub.emit(repo, {
    kind: 'notice', level: conflicts.length ? 'error' : 'info',
    text: `Workflow schemas in ${r.target}\n${r.installed.map((s) => `- ${s.name}: ${s.status}`).join('\n')}`,
  });
  return c.json(r);
});

// switch a change's schema while it holds nothing but its metadata
app.post('/api/changes/schema', async (c) => {
  const b = await body(c, retargetBody);
  const { repo, abs } = repoOf(c, b.repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  if (!(await schemaExists(abs, b.schema))) return c.json({ error: `unknown schema: ${b.schema}` }, 400);
  if (hub.get(repo)?.status === 'busy') return c.json({ error: 'The agent is still working. Wait for it to finish first.' }, 409);
  const r = setChangeSchema(abs, b.change, b.schema);
  if (!r.ok) return c.json({ error: r.error }, 409);
  hub.emit(repo, { kind: 'notice', level: 'info', text: `${b.change} now uses the ${b.schema} schema.` });
  broadcast(repo, { type: 'artifacts_changed', repo, path: `changes/${b.change}/.openspec.yaml` });
  return c.json({ ok: true, schema: b.schema });
});

// TODO markers → tasks.md checkboxes (hybrid schemas); safe to call any time
app.post('/api/changes/sync', async (c) => {
  const b = await body(c, changeBody);
  const { repo, abs } = repoOf(c, b.repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  const schema = changeSchema(abs, b.change);
  const r = await syncTaskMarkers(abs, b.change, {
    kind: schema ? schemaKind(abs, schema) : null,
    busy: hub.get(repo)?.status === 'busy',
    runningRound: !!rounds.running(repo),
  });
  if (r.changed) {
    hub.emit(repo, { kind: 'notice', level: 'info', text: `Marked ${r.changed} task${r.changed === 1 ? '' : 's'} done from TODO markers in ${b.change}.` });
    broadcast(repo, { type: 'artifacts_changed', repo, path: `changes/${b.change}/tasks.md` });
  }
  return c.json(r);
});

app.get('/api/file', (c) => {
  const { abs } = repoOf(c);
  const base = path.join(abs, 'openspec');
  const file = fs.existsSync(base) ? safeResolve(base, c.req.query('path') ?? '') : null;
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return c.json({ error: 'file not found' }, 404);
  const content = openspec.readDoc(file);
  if (content === null) return c.json({ error: `file is larger than ${openspec.MAX_DOC_BYTES} bytes` }, 413);
  return c.json({ content });
});

/** Record (or clear) a worktree's Verify, and refresh the main tab's board. */
function worktreeVerified(wt: { repo: string; change: string }, at: string | null) {
  worktrees.setVerified(wt.repo, wt.change, at);
  broadcast(wt.repo, { type: 'artifacts_changed', repo: wt.repo, path: `changes/${wt.change}/tasks.md` });
}

// lifecycle buttons: the server owns the agent-specific command syntax
app.post('/api/action', async (c) => {
  const b = await body(c, actionBody);
  const { repo, abs } = repoOf(c, b.repo);
  if (b.action === 'propose') mainOnly(repo);
  // a change in a worktree builds and verifies only there
  if ((b.action === 'apply' || b.action === 'verify') && b.change && !worktreeOf(repo) && worktrees.get(repo, b.change)) {
    return c.json({ error: `${b.change} is built in its own worktree: run ${b.action === 'apply' ? 'Build' : 'Verify'} in the worktree tab of ${b.change}.` }, 409);
  }
  const s = hub.get(repo);
  if (!s) return c.json({ error: 'no agent session' }, 409);
  const { action } = b;
  if (!await v2Only(abs)) return c.json({ error: `OpenSpec 2.x is required (found ${await openspec.cliVersion(abs)}). Update: npm install -g @fission-ai/openspec@latest` }, 409);
  const needsChange = ['update', 'apply', 'verify', 'sync', 'archive'].includes(action);
  if (needsChange && !validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  const text = (b.text ?? '').trim();
  if (action === 'propose' && !text) return c.json({ error: 'describe the change' }, 400);
  if (action === 'propose' && b.schema && !(await schemaExists(abs, b.schema))) return c.json({ error: `unknown schema: ${b.schema}` }, 400);
  // a new change names its workflow schema; the propose skill turns that into --schema
  const wt = worktreeOf(repo);
  const promptText = action === 'propose' ? proposePrompt(text, b.schema ?? null)
    : action === 'apply' && wt ? [text, worktreeHint(wt.change)].filter(Boolean).join(' ')
    : text;
  const args = [needsChange ? b.change : '', promptText].filter(Boolean).join(' ');
  const label = `${action[0].toUpperCase()}${action.slice(1)}${needsChange ? ` · ${b.change}` : ''}`;
  // a new lifecycle step supersedes a review that is waiting for Continue
  const open = rounds.running(repo);
  if (open && closeRound(repo, abs, open.change)) reviewChanged(repo, open.change);
  // Ready to merge: set when Verify ends in the worktree, dropped again by a rebuild
  if (wt && action === 'apply') worktreeVerified(wt, null);
  const turn = s.prompt(s.agent.command(action, args, abs), label);
  if (wt && action === 'verify') {
    turn.then((r) => { if (r.stopReason === 'end_turn') worktreeVerified(wt, new Date().toISOString()); }).catch(() => {});
  }
  if (action === 'apply' && b.change) {
    // a hybrid schema leaves the coding to a human: after the hints land, their
    // marker flips become task progress
    turn.then(async () => {
      const schema = changeSchema(abs, b.change!);
      const r = await syncTaskMarkers(abs, b.change!, { kind: schema ? schemaKind(abs, schema) : null });
      if (r.changed) {
        hub.emit(repo, { kind: 'notice', level: 'info', text: `Marked ${r.changed} task${r.changed === 1 ? '' : 's'} done from TODO markers in ${b.change}.` });
        broadcast(repo, { type: 'artifacts_changed', repo, path: `changes/${b.change}/tasks.md` });
      }
    }).catch(() => {});
  } else {
    turn.catch(() => {});
  }
  return c.json({ ok: true });
});

// archived change: its artifacts plus the comments and review rounds kept under its old name
app.get('/api/archived', (c) => {
  const { repo, abs } = repoOf(c);
  const name = c.req.query('name') ?? '';
  if (!/^[\w.-]+$/.test(name) || !fs.existsSync(openspec.archivedDir(abs, name))) return c.json({ error: 'archived change not found' }, 404);
  const change = openspec.archivedChangeName(name);
  // the history that moved with the change wins; otherwise look it up by name in Studio's
  // database, unless a new active change took the same name (then it is that change's)
  const fromFile = readReviewFile(openspec.archivedDir(abs, name), repo);
  const historyHidden = !fromFile && fs.existsSync(openspec.changeDir(abs, change));
  const body: ArchivedChange = {
    name, change, files: openspec.archivedFiles(abs, name), historyHidden,
    comments: fromFile?.comments ?? (historyHidden ? [] : comments.list(repo, change)),
    rounds: fromFile?.rounds ?? (historyHidden ? [] : rounds.list(repo, change)),
  };
  return c.json(body);
});

// per-repo settings
app.post('/api/settings', async (c) => {
  const b = await body(c, settingsBody);
  const { repo, abs } = repoOf(c, b.repo);
  setReviewInRepo(repo, b.reviewInRepo);
  // turning it on writes the history that already exists
  if (b.reviewInRepo) for (const ch of fs.existsSync(path.join(abs, 'openspec', 'changes')) ? fs.readdirSync(path.join(abs, 'openspec', 'changes')) : []) {
    if (ch !== 'archive' && validChange(abs, ch)) exportReview(repo, ch);
  }
  return c.json({ reviewInRepo: reviewInRepo(repo) });
});

// ---- review API
app.get('/api/review', (c) => {
  const { repo, abs } = repoOf(c);
  const change = c.req.query('change');
  if (!validChange(abs, change)) return c.json({ comments: [], rounds: [] });
  // a change reviewed elsewhere (e.g. a teammate's branch) brings its history in the repo
  if (!comments.list(repo, change).length && !rounds.list(repo, change).length) {
    const file = readReviewFile(openspec.changeDir(abs, change), repo);
    if (file) {
      const rec = importRecords(file, change, { comment: (id) => !!comments.get(id), round: (id) => !!rounds.get(id) }, () => randomUUID().slice(0, 8));
      for (const cm of rec.comments) comments.put(cm);
      for (const r of rec.rounds) rounds.put(r, {});
    }
  }
  return c.json({ comments: comments.list(repo, change), rounds: rounds.list(repo, change) });
});

app.post('/api/comments', async (c) => {
  const b = await body(c, commentCreate);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  const cm = createComment(repo, b.change, b);
  reviewChanged(repo, b.change);
  return c.json(cm);
});

app.patch('/api/comments/:id', async (c) => {
  const cm = comments.get(c.req.param('id'));
  if (!cm) return c.json({ error: 'not found' }, 404);
  const b = await body(c, commentPatch);
  const next = patchComment(cm, b);
  if (!next) return c.json({ error: 'comment is in a running review' }, 409);
  reviewChanged(cm.repo, cm.change);
  return c.json(next);
});

app.delete('/api/comments/:id', (c) => {
  const cm = comments.get(c.req.param('id'));
  if (!cm) return c.json({ error: 'not found' }, 404);
  if (cm.status === 'sent') return c.json({ error: 'comment is in a running review' }, 409);
  comments.delete(cm.id);
  reviewChanged(cm.repo, cm.change);
  return c.json({ ok: true });
});

app.post('/api/review/send', async (c) => {
  const b = await body(c, changeBody);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  const s = hub.get(repo);
  if (s?.status !== 'ready') return c.json({ error: s ? 'agent is busy' : 'connect an agent first' }, 409);
  const round = await sendReview(s, repo, abs, b.change, () => reviewChanged(repo, b.change));
  return c.json(round);
});

app.post('/api/review/close', async (c) => {
  const b = await body(c, changeBody);
  const { repo, abs } = repoOf(c, b.repo);
  mainOnly(repo);
  if (!validChange(abs, b.change)) return c.json({ error: 'unknown change' }, 400);
  if (hub.get(repo)?.status === 'busy') return c.json({ error: 'agent is still working' }, 409);
  if (!closeRound(repo, abs, b.change)) return c.json({ error: 'no open review round' }, 409);
  reviewChanged(repo, b.change);
  return c.json({ ok: true });
});

// ---- static (production build) ------------------------------------------------
export const WEB_DIST = path.join(STUDIO_DIR, 'web', 'dist');
if (fs.existsSync(WEB_DIST)) {
  // absolute: the npm package's `openspec-studio` command runs from any folder (or drive)
  app.use('/*', serveStatic({ root: WEB_DIST }));
  app.get('*', serveStatic({ path: path.join(WEB_DIST, 'index.html') }));
}


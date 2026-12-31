import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sh, tempRepo, write } from './gitRepo.ts';

// isolated config and database: the routes read the folder list and tables
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-routes-'));
process.env.STUDIO_DATA = data;
process.env.STUDIO_DB = path.join(data, 'studio.db');
// the agent process is the boundary: a fake ACP agent that echoes its prompt
fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify([
  { id: 'fake', label: 'Fake', cmd: process.execPath, args: [path.join(import.meta.dirname, 'fixtures', 'fake-agent.mjs')], style: 'slash' },
]));
const bin = path.join(data, 'openspec');
// and so is the openspec CLI: version 2, and (while main has it) the change foo with 0 of 5 tasks done
fs.writeFileSync(bin, `#!/bin/sh
case "$1" in
  --version) echo 2.0.0 ;;
  list) if [ -d openspec/changes/foo ]; then echo '{"changes":[{"name":"foo","completedTasks":0,"totalTasks":5,"lastModified":"x","status":"in-progress"}]}'; else echo '{"changes":[]}'; fi ;;
  *) echo '{"changes":[]}' ;;
esac
`, { mode: 0o755 });
process.env.OPENSPEC_BIN = bin;
const { app, hub } = await import('../src/app.ts');
const { getAgent } = await import('../src/agents.ts');
const { events, sessions, worktrees } = await import('../src/db.ts');
const { addRoot } = await import('../src/workspace.ts');
const { addWorktree } = await import('../src/git.ts');
const { worktreesOf } = await import('../src/worktrees.ts');

afterAll(() => hub.stopAll());

const HOST = 'localhost:3940';
const call = (method: string, url: string, body?: unknown) => app.request(url, {
  method,
  headers: { host: HOST, origin: `http://${HOST}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** A repo with the committed change `foo`, built in `.worktrees/foo`. */
async function repoBuildingFoo() {
  const r = tempRepo();
  write(r.dir, 'openspec/changes/foo/proposal.md', '# Why\n');
  r.sh('add', '.');
  r.sh('commit', '-q', '-m', 'propose foo');
  addRoot(r.dir);
  const wt = (await addWorktree(r.dir, 'foo')).path!;
  await worktreesOf(r.dir);
  return { ...r, wt };
}

describe('routes that stay in the main tab', () => {
  it.each([
    ['POST', '/api/action', (wt: string) => ({ repo: wt, action: 'propose', text: 'a new idea' })],
    ['POST', '/api/review/send', (wt: string) => ({ repo: wt, change: 'foo' })],
    ['POST', '/api/review/close', (wt: string) => ({ repo: wt, change: 'foo' })],
    ['POST', '/api/comments', (wt: string) => ({ repo: wt, change: 'foo', body: 'hm' })],
    ['POST', '/api/git/branch', (wt: string) => ({ repo: wt, change: 'foo' })],
    ['POST', '/api/git/commit', (wt: string) => ({ repo: wt, change: 'foo', files: ['openspec/changes/foo/tasks.md'], message: 'x' })],
  ])('%s %s refuses a worktree id', async (method, url, bodyFor) => {
    const r = await repoBuildingFoo();
    const res = await call(method, url, bodyFor(r.wt));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/worktree/i);
  });

  it('still accepts the same request for the main id', async () => {
    const r = await repoBuildingFoo();
    const res = await call('POST', '/api/comments', { repo: r.dir, change: 'foo', body: 'hm' });
    expect(res.status).toBe(200);
  });
});

describe('lifecycle actions for a change in a worktree', () => {
  it.each(['apply', 'verify'])('refuses %s for the main id and points to the worktree tab', async (action) => {
    const r = await repoBuildingFoo();
    const res = await call('POST', '/api/action', { repo: r.dir, action, change: 'foo' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/worktree tab of foo/);
  });

  it('tells the agent in a worktree to install dependencies before Build', async () => {
    const r = await repoBuildingFoo();
    await hub.start(r.wt, r.wt, getAgent('fake')!, false);
    expect((await call('POST', '/api/action', { repo: r.wt, action: 'apply', change: 'foo' })).status).toBe(200);
    const prompt = await turnPrompt(r.wt);
    expect(prompt).toContain('.worktrees/foo');
    expect(prompt).toMatch(/install the project's dependencies before running tests/);
  });

  it('sends Build on the main tab without the worktree hint', async () => {
    const r = await repoBuildingFoo();
    write(r.dir, 'openspec/changes/bar/proposal.md', '# Why\n');
    await hub.start(r.dir, r.dir, getAgent('fake')!, false);
    await call('POST', '/api/action', { repo: r.dir, action: 'apply', change: 'bar' });
    expect(await turnPrompt(r.dir)).not.toContain('worktree');
  });

  it('marks the worktree verified when a Verify turn ends there', async () => {
    const r = await repoBuildingFoo();
    await hub.start(r.wt, r.wt, getAgent('fake')!, false);
    await call('POST', '/api/action', { repo: r.wt, action: 'verify', change: 'foo' });
    await turnPrompt(r.wt);
    await until(() => !!worktrees.get(r.dir, 'foo')?.verifiedAt);
  });

  it('does not mark the worktree verified when the Verify turn is cancelled', async () => {
    const r = await repoBuildingFoo();
    await hub.start(r.wt, r.wt, getAgent('fake')!, false);
    await call('POST', '/api/action', { repo: r.wt, action: 'verify', change: 'foo', text: '[stop:cancelled]' });
    await turnPrompt(r.wt);
    await new Promise((res) => setTimeout(res, 100));
    expect(worktrees.get(r.dir, 'foo')?.verifiedAt).toBeNull();
  });

  it('clears the verified mark when a Build starts there', async () => {
    const r = await repoBuildingFoo();
    worktrees.setVerified(r.dir, 'foo', '2026-12-31T00:00:00Z');
    await hub.start(r.wt, r.wt, getAgent('fake')!, false);
    await call('POST', '/api/action', { repo: r.wt, action: 'apply', change: 'foo' });
    expect(worktrees.get(r.dir, 'foo')?.verifiedAt).toBeNull();
  });
});

/** The prompt of the turn that just ran in `id`, once it ended. */
async function turnPrompt(id: string) {
  for (let i = 0; i < 100; i++) {
    const log = events.list(id).map((e) => e.event);
    if (log.some((e) => e.kind === 'turn_end')) return log.filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text).join('\n');
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`no turn ended in ${id}`);
}

async function until(ok: () => boolean) {
  for (let i = 0; i < 100; i++) { if (ok()) return; await new Promise((res) => setTimeout(res, 20)); }
  throw new Error('condition never held');
}

/** A repo on main with the committed change `foo`, not yet in a worktree. */
function repoWithFoo() {
  const r = tempRepo();
  write(r.dir, 'openspec/changes/foo/proposal.md', '# Why\n');
  r.sh('add', '.');
  r.sh('commit', '-q', '-m', 'propose foo');
  addRoot(r.dir);
  return r;
}
const notices = (id: string) => events.list(id).map((e) => e.event).filter((e) => e.kind === 'notice').map((e) => (e as { text: string }).text);

describe('POST /api/worktrees', () => {
  it('creates the worktree on change/<c> and returns its checkout id', async () => {
    const r = repoWithFoo();
    const res = await call('POST', '/api/worktrees', { repo: r.dir, change: 'foo' });
    expect(res.status).toBe(200);
    const wt = path.join(r.dir, '.worktrees', 'foo');
    expect(await res.json()).toEqual({ id: wt });
    expect(r.sh('-C', wt, 'branch', '--show-current')).toBe('change/foo');
    expect(worktrees.get(r.dir, 'foo')).toMatchObject({ path: wt, base: 'main', verifiedAt: null });
  });

  it('logs the exclude edit and the worktree creation in the main tab', async () => {
    const r = repoWithFoo();
    await call('POST', '/api/worktrees', { repo: r.dir, change: 'foo' });
    expect(notices(r.dir)).toEqual([expect.stringContaining('.worktrees/ to'), 'git worktree add -b change/foo .worktrees/foo HEAD']);
  });

  it("keeps those log lines when the main tab's agent starts a new session afterwards", async () => {
    const r = repoWithFoo();
    await call('POST', '/api/worktrees', { repo: r.dir, change: 'foo' });
    await hub.start(r.dir, r.dir, getAgent('fake')!, false);
    expect(notices(r.dir)).toContain('git worktree add -b change/foo .worktrees/foo HEAD');
  });

  it("still starts a new session's transcript without the previous session's turns", async () => {
    const r = repoWithFoo();
    await hub.start(r.dir, r.dir, getAgent('fake')!, false);
    await call('POST', '/api/action', { repo: r.dir, action: 'apply', change: 'foo' });
    await turnPrompt(r.dir);
    await hub.start(r.dir, r.dir, getAgent('fake')!, false);
    expect(events.list(r.dir).map((e) => e.event.kind)).not.toContain('user');
  });

  it.each([
    ['the main checkout is not on the base branch', (r: ReturnType<typeof repoWithFoo>) => r.sh('switch', '-q', '-c', 'change/bar'), /must be on the base branch/],
    ["the change's files are not committed", (r: ReturnType<typeof repoWithFoo>) => write(r.dir, 'openspec/changes/foo/tasks.md', '- [ ] 1.1 x\n'), /commit .*foo.* first/i],
    ['the branch change/<c> exists', (r: ReturnType<typeof repoWithFoo>) => r.sh('branch', 'change/foo'), /change\/foo already exists/],
    ['the folder .worktrees/<c> exists', (r: ReturnType<typeof repoWithFoo>) => fs.mkdirSync(path.join(r.dir, '.worktrees', 'foo'), { recursive: true }), /\.worktrees\/foo already exists/],
  ])('refuses when %s, and creates nothing', async (_label, setup, reason) => {
    const r = repoWithFoo();
    setup(r);
    const res = await call('POST', '/api/worktrees', { repo: r.dir, change: 'foo' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(reason);
    expect(worktrees.get(r.dir, 'foo')).toBeNull();
    expect(fs.existsSync(path.join(r.dir, '.worktrees', 'foo', 'openspec'))).toBe(false);
  });

  it("shows git's error when creating the worktree fails, and does not retry", async () => {
    const r = repoWithFoo();
    // a stale lock on the new branch's ref: git refuses to create it
    fs.mkdirSync(path.join(r.dir, '.git/refs/heads/change'), { recursive: true });
    fs.writeFileSync(path.join(r.dir, '.git/refs/heads/change/foo.lock'), '');
    const res = await call('POST', '/api/worktrees', { repo: r.dir, change: 'foo' });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/lock/);
    expect(worktrees.get(r.dir, 'foo')).toBeNull();
    expect(notices(r.dir).filter((t) => t.startsWith('git worktree add failed'))).toHaveLength(1);
  });
});

describe('GET /api/worktrees/check', () => {
  it('offers Build in worktree for a committed change on the base branch, with the exclude edit still to do', async () => {
    const r = repoWithFoo();
    const res = await call('GET', `/api/worktrees/check?repo=${encodeURIComponent(r.dir)}&change=foo`);
    expect(await res.json()).toEqual({ blocker: null, needsExclude: true });
  });

  it('gives the reason that blocks it', async () => {
    const r = repoWithFoo();
    r.sh('switch', '-q', '-c', 'change/bar');
    const res = await call('GET', `/api/worktrees/check?repo=${encodeURIComponent(r.dir)}&change=foo`);
    expect((await res.json()).blocker).toMatch(/must be on the base branch/);
  });
});

/** `repoBuildingFoo`, with a transcript and a stored session in the worktree tab. */
async function builtFooWithTab() {
  const r = await repoBuildingFoo();
  events.append(r.wt, { kind: 'notice', level: 'info', text: 'built' });
  sessions.set(r.wt, 'fake', 'sess-1');
  return r;
}
const remove = (repo: string, deleteBranch = false) => call('DELETE', '/api/worktrees', { repo, change: 'foo', deleteBranch });

describe('DELETE /api/worktrees', () => {
  it("removes a clean worktree, then deletes the tab's transcript and session", async () => {
    const r = await builtFooWithTab();
    const res = await remove(r.dir);
    expect(res.status).toBe(200);
    expect(fs.existsSync(r.wt)).toBe(false);
    expect(events.list(r.wt)).toEqual([]);
    expect(sessions.get(r.wt, 'fake')).toBeNull();
    expect(worktrees.get(r.dir, 'foo')).toBeNull();
  });

  it('refuses a dirty worktree, lists its files and keeps the tab', async () => {
    const r = await builtFooWithTab();
    write(r.wt, 'src/a.ts', 'wip\n');
    const res = await remove(r.dir);
    expect(res.status).toBe(409);
    expect((await res.json()).dirty).toEqual([{ path: 'src/a.ts', status: 'added' }]);
    expect(fs.existsSync(r.wt)).toBe(true);
    expect(events.list(r.wt)).not.toEqual([]);
    expect(sessions.get(r.wt, 'fake')).toBe('sess-1');
    expect(worktrees.get(r.dir, 'foo')).not.toBeNull();
  });

  it('also deletes the branch once it is merged, when asked', async () => {
    const r = await builtFooWithTab();
    commitIn(r.wt, 'src/a.ts');
    r.sh('merge', '-q', '--no-ff', '-m', 'merge foo', 'change/foo');
    const res = await remove(r.dir, true);
    expect(await res.json()).toEqual({ ok: true, branch: { ok: true, output: expect.stringContaining('change/foo') } });
    expect(r.sh('branch', '--list', 'change/foo')).toBe('');
  });

  it("removes the worktree and shows git's refusal to delete a squash-merged branch", async () => {
    const r = await builtFooWithTab();
    commitIn(r.wt, 'src/a.ts');
    r.sh('merge', '-q', '--squash', 'change/foo');
    r.sh('commit', '-q', '-m', 'foo (squashed)');
    const res = await remove(r.dir, true);
    expect(res.status).toBe(200);
    expect((await res.json()).branch).toEqual({ ok: false, output: expect.stringContaining('not fully merged') });
    expect(fs.existsSync(r.wt)).toBe(false);
  });

  it('keeps an unmerged branch even when asked to delete it', async () => {
    const r = await builtFooWithTab();
    commitIn(r.wt, 'src/a.ts');
    await remove(r.dir, true);
    expect(r.sh('branch', '--list', 'change/foo')).toContain('change/foo');
  });

  it("prunes a worktree whose folder is gone, and deletes the tab's data", async () => {
    const r = await builtFooWithTab();
    fs.rmSync(r.wt, { recursive: true, force: true });
    expect((await remove(r.dir)).status).toBe(200);
    expect(r.sh('worktree', 'list', '--porcelain')).not.toContain('.worktrees/foo');
    expect(events.list(r.wt)).toEqual([]);
    expect(worktrees.get(r.dir, 'foo')).toBeNull();
  });

  it('logs the removal in the main tab', async () => {
    const r = await builtFooWithTab();
    await remove(r.dir);
    expect(notices(r.dir)).toContain('git worktree remove .worktrees/foo');
  });
});

/** Commit a new file in a checkout. */
function commitIn(dir: string, rel: string) {
  write(dir, rel, `${rel}\n`);
  sh(dir, 'add', rel);
  sh(dir, 'commit', '-q', '-m', `add ${rel}`);
}

const TASKS = (done: number) => Array.from({ length: 5 }, (_, i) => `- [${i < done ? 'x' : ' '}] 1.${i + 1} step ${i + 1}`).join('\n') + '\n';
const changesOf = async (repo: string) => (await call('GET', `/api/changes?repo=${encodeURIComponent(repo)}`)).json();
const changes = async (repo: string) => (await changesOf(repo)).active as any[];

describe('GET /api/changes with a change in a worktree', () => {
  it("reads task progress from the worktree's tasks.md", async () => {
    const r = await repoBuildingFoo();
    write(r.dir, 'openspec/changes/foo/tasks.md', TASKS(0));
    write(r.wt, 'openspec/changes/foo/tasks.md', TASKS(3));
    const [foo] = await changes(r.dir);
    expect(foo).toMatchObject({ name: 'foo', completedTasks: 3, totalTasks: 5, nextTask: '1.4 step 4', stage: 'applying' });
    expect(foo.worktree).toEqual({ id: r.wt, status: 'active', base: 'main', verifiedAt: null, merged: false });
  });

  it('keeps listing the worktree after the change is archived on main', async () => {
    const r = await repoBuildingFoo();
    // what archiving on main does to the change's folder
    fs.renameSync(path.join(r.dir, 'openspec/changes/foo'), path.join(r.dir, 'openspec/changes/archived-foo'));
    const body = await changesOf(r.dir);
    expect(body.active).toEqual([]);
    expect(body.worktrees).toEqual([{ change: 'foo', id: r.wt, status: 'active', base: 'main', verifiedAt: null, merged: false }]);
  });

  it('reads as done once change/<c> is merged into the local base branch', async () => {
    const r = await repoBuildingFoo();
    write(r.wt, 'openspec/changes/foo/tasks.md', TASKS(5));
    sh(r.wt, 'add', '.');
    sh(r.wt, 'commit', '-q', '-m', 'build foo');
    r.sh('merge', '-q', '--no-ff', '-m', 'merge foo', 'change/foo');
    const [foo] = await changes(r.dir);
    expect(foo.stage).toBe('done');
    expect(foo.worktree.merged).toBe(true);
  });
});

describe('GET /api/git', () => {
  it("returns a worktree's own branch, flagged as a worktree", async () => {
    const r = await repoBuildingFoo();
    const info = await (await call('GET', `/api/git?repo=${encodeURIComponent(r.wt)}`)).json();
    expect(info).toMatchObject({ branch: 'change/foo', onBase: false, worktree: true });
  });

  it('does not flag the main checkout', async () => {
    const r = await repoBuildingFoo();
    const info = await (await call('GET', `/api/git?repo=${encodeURIComponent(r.dir)}`)).json();
    expect(info).toMatchObject({ branch: 'main', onBase: true, worktree: false });
  });
});

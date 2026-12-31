import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { serve } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { getAgent } from './agents.ts';
import { db, events, migrateRepoIds, rounds } from './db.ts';
import { STUDIO_DIR, STUDIO_VERSION } from './repos.ts';
import { repoPath, roots, seedRoots } from './workspace.ts';
import { updateInfo } from './updates.ts';
import { allowedHostnames, requestAllowed } from './security.ts';
import { closeStaleRounds, onTurnEnd } from './review/service.ts';
import { clientMsg, describeIssues } from './schemas.ts';

// Older versions identified repos by their path relative to a single REPOS_ROOT
// (default: two levels above this folder). Move that data to absolute ids, and
// keep that root as a folder so existing repos stay listed.
const LEGACY_ROOT = path.resolve(process.env.REPOS_ROOT || path.join(STUDIO_DIR, '..', '..'));
seedRoots(migrateRepoIds(LEGACY_ROOT, {
  exists: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  real: (p) => { try { return fs.realpathSync.native(p); } catch { return p; } },
  join: (a, b) => path.join(a, b),
}));

const { app, debounce, hub, reviewChanged, send, subscribers, syncWatcher, watchers, WEB_DIST } = await import('./app.ts');
const ALLOWED = allowedHostnames();

const PORT = Number(process.env.PORT || 3940);
const HOST = process.env.HOST || '127.0.0.1'; // the agent can run code: keep this local

// ---- WebSocket -----------------------------------------------------------------
const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
  const folders = roots().map((r) => r.path).join(', ') || 'none yet, add one in the UI';
  if (fs.existsSync(WEB_DIST)) console.log(`OpenSpec Studio ${STUDIO_VERSION}: open http://${HOST}:${PORT}  (folders: ${folders})`);
  else console.log(`openspec-studio api on http://${HOST}:${PORT}  (folders: ${folders})`);
});
updateInfo().then((u) => { if (u.newer) console.log(`OpenSpec Studio ${u.latest} is available (you have ${u.current}). Update: ${u.command}`); }).catch(() => {});
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`Port ${PORT} is already in use (is Studio already running?). Pick another one: --port <n> or PORT=<n>.`);
  process.exit(1);
});

const wss = new WebSocketServer({
  server: server as any,
  path: '/ws',
  verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }) => requestAllowed(req.headers.host, origin, ALLOWED),
});

wss.on('connection', (ws) => {
  const mine = new Set<string>();
  const sub = (repo: string) => {
    if (!subscribers.has(repo)) subscribers.set(repo, new Set());
    subscribers.get(repo)!.add(ws);
    mine.add(repo);
    syncWatcher(repo);
  };

  ws.on('message', async (raw) => {
    let json: unknown;
    try { json = JSON.parse(String(raw)); } catch { return send(ws, { type: 'error', message: 'invalid message: not JSON' }); }
    const parsed = clientMsg.safeParse(json);
    if (!parsed.success) return send(ws, { type: 'error', message: `invalid message: ${describeIssues(parsed.error)}` });
    const m = parsed.data;
    const abs = repoPath(m.repo);
    if (!abs) return send(ws, { type: 'error', message: 'repo not found' });
    const s = hub.get(m.repo);
    try {
      switch (m.type) {
        case 'subscribe':
          sub(m.repo);
          send(ws, { type: 'session', repo: m.repo, session: s?.state() ?? null });
          send(ws, { type: 'replay', repo: m.repo, entries: events.list(m.repo) });
          break;
        case 'start': {
          const agent = getAgent(m.agent);
          if (!agent) return send(ws, { type: 'error', message: `unknown agent ${m.agent}` });
          sub(m.repo);
          await hub.start(m.repo, abs, agent, m.resume !== false);
          send(ws, { type: 'replay', repo: m.repo, entries: events.list(m.repo) });
          break;
        }
        case 'stop': hub.stop(m.repo); break;
        case 'prompt': {
          // free-form turns (e.g. "Continue") may finish an interrupted review round
          const res = await s?.prompt(m.text);
          const ch = res && onTurnEnd(m.repo, abs, res.stopReason, res.reply);
          if (ch) reviewChanged(m.repo, ch);
          break;
        }
        case 'cancel': s?.cancel(); break;
        case 'permission': s?.answerPermission(m.id, m.optionId, m.label ?? (m.optionId ? 'answered' : 'cancelled')); break;
        case 'elicitation': s?.answerElicitation(m.id, m.action, m.content); break;
        case 'set_config': await s?.setConfig(m.configId, m.value); break;
      }
    } catch (e: any) {
      send(ws, { type: 'error', message: String(e?.message || e) });
    }
  });

  ws.on('close', () => {
    for (const repo of mine) { subscribers.get(repo)?.delete(ws); syncWatcher(repo); }
  });
});

closeStaleRounds(repoPath, rounds.repos());

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  hub.stopAll();
  for (const t of debounce.values()) clearTimeout(t);
  for (const ws of wss.clients) ws.terminate();
  wss.close();
  server.close();
  // chokidar polling (WSL /mnt/*) keeps timers alive until closed
  await Promise.allSettled([...watchers.values()].map((w) => w.close()));
  try { db.close(); } catch { /* already closed */ } // checkpoints the WAL
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

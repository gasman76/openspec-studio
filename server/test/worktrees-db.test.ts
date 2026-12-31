import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

// a database written by the previous Studio version: no worktrees table yet
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-db-'));
const file = path.join(dir, 'studio.db');
const old = new DatabaseSync(file);
old.exec(`
  CREATE TABLE sessions (repo TEXT NOT NULL, agent TEXT NOT NULL, acp_session_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (repo, agent));
  CREATE TABLE events (repo TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (repo, seq));
  INSERT INTO sessions VALUES ('/r', 'claude', 's-1', '2026-01-01');
  INSERT INTO events VALUES ('/r', 1, '2026-01-01', '{"kind":"notice","level":"info","text":"hi"}');
`);
old.close();
process.env.STUDIO_DB = file;
const { db, events, sessions, worktrees } = await import('../src/db.ts');

describe('worktrees table', () => {
  it('opens a database from before worktrees with its sessions and events intact', () => {
    expect(sessions.get('/r', 'claude')).toBe('s-1');
    expect(events.list('/r').map((e) => e.event)).toEqual([{ kind: 'notice', level: 'info', text: 'hi' }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'worktrees'").get()).toBeTruthy();
  });

  it('stores a worktree and finds it by repo and by path', () => {
    const row = { repo: '/r', change: 'foo', path: '/r/.worktrees/foo', base: 'main', createdAt: '2026-12-31T00:00:00Z', verifiedAt: null };
    worktrees.put(row);
    expect(worktrees.list('/r')).toEqual([row]);
    expect(worktrees.byPath('/r/.worktrees/foo')).toEqual(row);
  });

  it('sets and clears the verified time', () => {
    worktrees.put({ repo: '/v', change: 'foo', path: '/v/.worktrees/foo', base: 'main', createdAt: 'x', verifiedAt: null });
    worktrees.setVerified('/v', 'foo', '2026-12-31T01:00:00Z');
    expect(worktrees.get('/v', 'foo')?.verifiedAt).toBe('2026-12-31T01:00:00Z');
    worktrees.setVerified('/v', 'foo', null);
    expect(worktrees.get('/v', 'foo')?.verifiedAt).toBeNull();
  });

  it('deletes a worktree row', () => {
    worktrees.put({ repo: '/d', change: 'foo', path: '/d/.worktrees/foo', base: 'main', createdAt: 'x', verifiedAt: null });
    worktrees.delete('/d', 'foo');
    expect(worktrees.get('/d', 'foo')).toBeNull();
  });
});

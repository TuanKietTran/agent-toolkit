// SQLite persistence for the coordinator. Secrets are stored only as SHA-256 digests.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const secret = (prefix: string, bytes = 32) => prefix + randomBytes(bytes).toString('base64url');

const schema = `
CREATE TABLE IF NOT EXISTS web_sessions(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_codes(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pairs(code TEXT PRIMARY KEY, secret TEXT NOT NULL UNIQUE, name TEXT NOT NULL, platform TEXT NOT NULL,
  status TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS machines(id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
  created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS envs(id TEXT PRIMARY KEY, machine TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE, dir TEXT NOT NULL,
  info TEXT NOT NULL, instance TEXT NOT NULL, seen INTEGER NOT NULL, last_n INTEGER NOT NULL DEFAULT 0, UNIQUE(machine, dir));
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, env TEXT NOT NULL REFERENCES envs(id) ON DELETE CASCADE, agent TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '',
  spawn TEXT NOT NULL, mode TEXT NOT NULL, provider_session TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_session ON events(session, seq);
CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL, request TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS commands(id INTEGER PRIMARY KEY AUTOINCREMENT, env TEXT NOT NULL REFERENCES envs(id) ON DELETE CASCADE,
  session TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
`;

export class Store {
  private db: DatabaseSync;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'remote.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    this.db.exec(schema);
  }
  all<T = any>(sql: string, ...args: SQLInputValue[]): T[] { return this.db.prepare(sql).all(...args) as T[]; }
  get<T = any>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.db.prepare(sql).get(...args) as T | undefined; }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /** One-time sign-in code, used by the "open on phone" link and the `login-link` command. */
  loginCode(ttlMs = 10 * 60_000): string {
    const code = secret('', 18);
    this.run('DELETE FROM login_codes WHERE expires<?', Date.now());
    this.run('INSERT INTO login_codes(hash,expires) VALUES(?,?)', hash(code), Date.now() + ttlMs);
    return code;
  }
  close() { this.db.close(); }
}

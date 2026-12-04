'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

let db;

function open(file = config.dbFile) {
  if (db) return db;
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  // WAL + synchronous=NORMAL: 기록마다 디스크 동기화(fsync)를 하지 않아 짧은 저장이 많을 때 서버가 멈추지 않음 (WAL 에서는 데이터가 깨지지 않음)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate();
  return db;
}

function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const dir = path.join(__dirname, 'migrations');
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name));
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    db.exec('BEGIN');
    try {
      db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, new Date().toISOString());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

function get() {
  if (!db) open();
  return db;
}

const one = (sql, ...p) => get().prepare(sql).get(...p);
const all = (sql, ...p) => get().prepare(sql).all(...p);
const run = (sql, ...p) => get().prepare(sql).run(...p);

/** BEGIN IMMEDIATE 트랜잭션: 예산 예약 등 원자적 처리에 사용 */
function tx(fn) {
  const d = get();
  d.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

const J = (v, fallback) => {
  if (v == null || v === '') return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};
const S = (v) => JSON.stringify(v ?? null);
const now = () => new Date().toISOString();

function close() {
  if (db) { db.close(); db = undefined; }
}

module.exports = { open, get, one, all, run, tx, J, S, now, close };

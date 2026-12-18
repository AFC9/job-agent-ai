import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { getConfig } from '../config.js';
import { ensureDir } from '../core/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function toSqliteQuery(sql, params = []) {
  const ordered = [];
  const translated = sql.replace(/\$(\d+)/g, (_, numStr) => {
    const idx = Number(numStr) - 1;
    let val = params[idx];
    if (typeof val === 'boolean') val = val ? 1 : 0;
    else if (val instanceof Date) val = val.toISOString();
    else if (val !== null && typeof val === 'object') val = JSON.stringify(val);
    ordered.push(val);
    return '?';
  });
  return { sql: translated, params: ordered };
}

class SqliteClient {
  constructor(dbPath) {
    ensureDir(path.dirname(dbPath));
    this.dialect = 'sqlite';
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  async query(sql, params = []) {
    const { sql: qSql, params: qParams } = toSqliteQuery(sql, params);
    const stmt = this.db.prepare(qSql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(qSql) || /\bRETURNING\b/i.test(qSql)) {
      const rows = stmt.all(...qParams);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...qParams);
    return { rows: [], rowCount: Number(info.changes || 0) };
  }

  async execRaw(sql) {
    this.db.exec(sql);
  }

  async close() {
    this.db.close();
  }
}

class PostgresClient {
  constructor(connectionString) {
    this.dialect = 'postgres';
    this.pool = new pg.Pool({ connectionString });
  }

  async query(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return { rows: res.rows, rowCount: res.rowCount };
  }

  async execRaw(sql) {
    await this.pool.query(sql);
  }

  async close() {
    await this.pool.end();
  }
}

let singletonClient = null;
let singletonKey = '';
let migratedKey = '';

export async function getDb(overrideUrl = null) {
  const cfg = getConfig();
  const dbUrl = overrideUrl ?? cfg.db?.databaseUrl ?? '';
  const sqlitePath = cfg.db?.sqlitePath || path.join(cfg.dataDir, 'volatile.db');
  const key = dbUrl ? `pg:${dbUrl}` : `sqlite:${sqlitePath}`;

  if (singletonClient && singletonKey === key) {
    if (migratedKey !== key) {
      await runMigrations(singletonClient);
      migratedKey = key;
    }
    return singletonClient;
  }

  if (singletonClient) {
    await singletonClient.close().catch(() => {});
  }

  singletonClient = dbUrl.startsWith('postgres')
    ? new PostgresClient(dbUrl)
    : new SqliteClient(sqlitePath);
  singletonKey = key;

  await runMigrations(singletonClient);
  migratedKey = key;
  return singletonClient;
}

export async function closeDb() {
  if (singletonClient) {
    await singletonClient.close().catch(() => {});
    singletonClient = null;
    singletonKey = '';
    migratedKey = '';
  }
}

export async function runMigrations(client) {
  const dialectDir = client.dialect === 'postgres' ? 'postgres' : 'sqlite';
  const migrationsDir = path.join(__dirname, 'migrations', dialectDir);

  if (client.dialect === 'postgres') {
    await client.execRaw(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  } else {
    await client.execRaw(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
  }

  const appliedRes = await client.query('SELECT version FROM schema_migrations');
  const applied = new Set(appliedRes.rows.map((r) => r.version));

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const newlyApplied = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await client.execRaw('BEGIN;');
    try {
      await client.execRaw(sql);
      await client.query('INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)', [
        file,
        new Date().toISOString(),
      ]);
      await client.execRaw('COMMIT;');
      newlyApplied.push(file);
    } catch (err) {
      await client.execRaw('ROLLBACK;').catch(() => {});
      throw new Error(`Migration ${file} failed: ${err.message}`);
    }
  }

  return { dialect: client.dialect, applied: newlyApplied, total: files.length };
}

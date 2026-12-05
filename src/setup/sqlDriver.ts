import mysql2, {type Pool, type PoolOptions} from 'mysql2/promise';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export interface SqlDriver {
  readonly driver: 'sqlite' | 'mysql';
  init(): Promise<void> | void;
  exec(sql: string): Promise<void> | void;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> | T[];
  queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T | null> | (T | null);
  execute(
    sql: string,
    params?: unknown[]
  ): Promise<{lastInsertRowid: number; changes: number}> | {lastInsertRowid: number; changes: number};
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
  ping(): Promise<boolean> | boolean;
  hasMigration(name: string): Promise<boolean> | boolean;
  close(): Promise<void> | void;
}

export class SqliteSqlDriver implements SqlDriver {
  readonly driver = 'sqlite' as const;
  private db: DatabaseSync;
  private dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  getRawDatabase(): DatabaseSync {
    return this.db;
  }

  init(): void {
    // SQLite init is synchronous in constructor
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    const stmt = this.db.prepare(sql);
    return stmt.all(...(params as any[])) as T[];
  }

  queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | null {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...(params as any[]));
    return (row !== undefined ? row : null) as T | null;
  }

  execute(
    sql: string,
    params: unknown[] = []
  ): {lastInsertRowid: number; changes: number} {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...(params as any[]));
    return {
      lastInsertRowid: Number(res.lastInsertRowid ?? 0),
      changes: Number(res.changes ?? 0),
    };
  }

  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    this.db.exec('BEGIN TRANSACTION;');
    try {
      const res = await fn();
      this.db.exec('COMMIT;');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {}
      throw err;
    }
  }

  ping(): boolean {
    const row = this.queryOne<{ok: number}>('SELECT 1 AS ok');
    return row?.ok === 1;
  }

  hasMigration(name: string): boolean {
    const row = this.queryOne<{cnt: number}>(
      'SELECT COUNT(*) AS cnt FROM schema_migrations WHERE name = ?',
      [name]
    );
    return Number(row?.cnt || 0) > 0;
  }

  close(): void {
    try {
      this.db.close();
    } catch {}
  }
}

function splitSqlStatements(sql: string): string[] {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export class MysqlSqlDriver implements SqlDriver {
  readonly driver = 'mysql' as const;
  private pool: Pool;

  constructor(
    mysqlUrlOrOptions: string | PoolOptions,
    testPoolInstance?: Pool
  ) {
    if (testPoolInstance) {
      this.pool = testPoolInstance;
    } else if (typeof mysqlUrlOrOptions === 'string') {
      this.pool = mysql2.createPool({
        uri: mysqlUrlOrOptions,
        connectTimeout: 3000,
        waitForConnections: true,
        connectionLimit: 5,
        queueLimit: 0,
      });
    } else {
      this.pool = mysql2.createPool({
        connectTimeout: 3000,
        ...mysqlUrlOrOptions,
      });
    }
  }

  async init(): Promise<void> {
    const conn = await this.pool.getConnection();
    try {
      await conn.ping();
    } finally {
      conn.release();
    }
  }

  async exec(sql: string): Promise<void> {
    const statements = splitSqlStatements(sql);
    for (const stmt of statements) {
      await this.pool.query(stmt);
    }
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> {
    const [rows] = await this.pool.execute(sql, params as any[]);
    return rows as T[];
  }

  async queryOne<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  async execute(
    sql: string,
    params: unknown[] = []
  ): Promise<{lastInsertRowid: number; changes: number}> {
    const [res] = await this.pool.execute(sql, params as any[]);
    const header = res as mysql2.ResultSetHeader;
    return {
      lastInsertRowid: Number(header.insertId || 0),
      changes: Number(header.affectedRows || 0),
    };
  }

  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    try {
      const res = await fn();
      await conn.commit();
      conn.release();
      return res;
    } catch (err) {
      await conn.rollback();
      conn.release();
      throw err;
    }
  }

  async ping(): Promise<boolean> {
    try {
      const row = await this.queryOne<{ok: number}>('SELECT 1 AS ok');
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  async hasMigration(name: string): Promise<boolean> {
    try {
      const row = await this.queryOne<{cnt: number}>(
        'SELECT COUNT(*) AS cnt FROM schema_migrations WHERE name = ?',
        [name]
      );
      return Number(row?.cnt || 0) > 0;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    try {
      await this.pool.end();
    } catch {}
  }
}

export function resolveMigrationDir(workspaceRoot: string): string {
  const candidates = [
    path.join(workspaceRoot, 'migrations'),
    path.resolve(process.cwd(), 'migrations'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error('Migrations directory not found.');
  }
  return found;
}

export function listDriverMigrationFiles(
  workspaceRoot: string,
  driver: 'sqlite' | 'mysql'
): Array<{name: string; fullPath: string}> {
  const dir = resolveMigrationDir(workspaceRoot);
  const suffix = `.${driver}.sql`;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .sort((a, b) => a.localeCompare(b));
  return files.map((name) => ({name, fullPath: path.join(dir, name)}));
}

export async function applyDriverMigrations(
  driver: SqlDriver,
  workspaceRoot: string
): Promise<string[]> {
  const files = listDriverMigrationFiles(workspaceRoot, driver.driver);
  const applied: string[] = [];
  const now = new Date().toISOString();
  const insertMigrationSql =
    driver.driver === 'sqlite'
      ? 'INSERT OR IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)'
      : 'INSERT IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)';

  for (const file of files) {
    let alreadyApplied = false;
    try {
      alreadyApplied = await driver.hasMigration(file.name);
    } catch {
      alreadyApplied = false;
    }
    if (!alreadyApplied) {
      const sql = fs.readFileSync(file.fullPath, 'utf8');
      await driver.exec(sql);
      await driver.execute(insertMigrationSql, [file.name, now]);
    }
    applied.push(file.name);
  }
  return applied;
}

export function applySqliteMigrationsSync(
  driver: SqliteSqlDriver,
  workspaceRoot: string
): string[] {
  const files = listDriverMigrationFiles(workspaceRoot, 'sqlite');
  const applied: string[] = [];
  const now = new Date().toISOString();

  for (const file of files) {
    let alreadyApplied = false;
    try {
      alreadyApplied = driver.hasMigration(file.name);
    } catch {
      alreadyApplied = false;
    }
    if (!alreadyApplied) {
      const sql = fs.readFileSync(file.fullPath, 'utf8');
      driver.exec(sql);
      driver.execute(
        'INSERT OR IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)',
        [file.name, now]
      );
    }
    applied.push(file.name);
  }
  return applied;
}

export async function ensureAppSecret(
  driver: SqlDriver,
  name: string,
  generateValue: () => string
): Promise<{value: string; created: boolean}> {
  const existing = await driver.queryOne<{value: string}>(
    'SELECT value FROM app_secrets WHERE name = ?',
    [name]
  );
  if (existing?.value) {
    return {value: String(existing.value), created: false};
  }

  const candidate = generateValue();
  const createdAt = new Date().toISOString();
  const insertSql =
    driver.driver === 'sqlite'
      ? 'INSERT OR IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)'
      : 'INSERT IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)';

  let insertedChanges = 0;
  try {
    const res = await driver.execute(insertSql, [name, candidate, createdAt]);
    insertedChanges = res.changes;
  } catch {
    // Concurrent unique constraint error: fall through and read the winning row.
  }

  const winner = await driver.queryOne<{value: string}>(
    'SELECT value FROM app_secrets WHERE name = ?',
    [name]
  );
  if (!winner?.value) {
    throw new Error(`Could not persist or read secret "${name}" from app_secrets.`);
  }
  return {
    value: String(winner.value),
    created: insertedChanges > 0 && winner.value === candidate,
  };
}

export function ensureAppSecretSync(
  driver: SqliteSqlDriver,
  name: string,
  generateValue: () => string
): {value: string; created: boolean} {
  const existing = driver.queryOne<{value: string}>(
    'SELECT value FROM app_secrets WHERE name = ?',
    [name]
  );
  if (existing?.value) {
    return {value: String(existing.value), created: false};
  }

  const candidate = generateValue();
  const createdAt = new Date().toISOString();
  let insertedChanges = 0;
  try {
    const res = driver.execute(
      'INSERT OR IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)',
      [name, candidate, createdAt]
    );
    insertedChanges = res.changes;
  } catch {
    // Concurrent unique constraint error: fall through and read the winning row.
  }

  const winner = driver.queryOne<{value: string}>(
    'SELECT value FROM app_secrets WHERE name = ?',
    [name]
  );
  if (!winner?.value) {
    throw new Error(`Could not persist or read secret "${name}" from app_secrets.`);
  }
  return {
    value: String(winner.value),
    created: insertedChanges > 0 && winner.value === candidate,
  };
}

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.join(__dirname, '..', 'data', 'job_manager.sqlite');

export const db = new DatabaseSync(process.env.JOB_MANAGER_DB || dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    command TEXT NOT NULL,
    description TEXT DEFAULT '',
    job_type TEXT NOT NULL DEFAULT 'shell',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS jobnets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS jobnet_nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jobnet_id INTEGER NOT NULL REFERENCES jobnets(id) ON DELETE CASCADE,
    job_id INTEGER NOT NULL REFERENCES jobs(id)
  );

  CREATE TABLE IF NOT EXISTS jobnet_edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jobnet_id INTEGER NOT NULL REFERENCES jobnets(id) ON DELETE CASCADE,
    from_node_id INTEGER NOT NULL REFERENCES jobnet_nodes(id) ON DELETE CASCADE,
    to_node_id INTEGER NOT NULL REFERENCES jobnet_nodes(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jobnet_id INTEGER NOT NULL,
    jobnet_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    started_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    ended_at TEXT
  );

  CREATE TABLE IF NOT EXISTS run_nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    node_id INTEGER NOT NULL,
    job_name TEXT NOT NULL,
    job_type TEXT NOT NULL DEFAULT 'shell',
    command TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',
    exit_code INTEGER,
    stdout TEXT DEFAULT '',
    stderr TEXT DEFAULT '',
    started_at TEXT,
    ended_at TEXT
  );

  CREATE TABLE IF NOT EXISTS run_edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    from_node_id INTEGER NOT NULL,
    to_node_id INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobnet_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jobnet_id INTEGER NOT NULL REFERENCES jobnets(id) ON DELETE CASCADE,
    cron_expr TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_fired_key TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
`);

// CREATE TABLE IF NOT EXISTS は既存DBに列を追加しないため、必要な列を手動で足す
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}
ensureColumn('jobnet_nodes', 'pos_x', 'pos_x REAL');
ensureColumn('jobnet_nodes', 'pos_y', 'pos_y REAL');
ensureColumn('run_nodes', 'pos_x', 'pos_x REAL');
ensureColumn('run_nodes', 'pos_y', 'pos_y REAL');
ensureColumn('jobs', 'job_type', "job_type TEXT NOT NULL DEFAULT 'shell'");
ensureColumn('run_nodes', 'job_type', "job_type TEXT NOT NULL DEFAULT 'shell'");
ensureColumn('runs', 'trigger', "trigger TEXT NOT NULL DEFAULT 'manual'");

// サーバ再起動時、実行中のまま残っている run は中断扱いに補正する
const staleRuns = db.prepare(`SELECT id FROM runs WHERE status = 'running'`).all();
for (const { id } of staleRuns) {
  db.prepare(`UPDATE runs SET status = 'aborted', ended_at = datetime('now','localtime') WHERE id = ?`).run(id);
  db.prepare(`UPDATE run_nodes SET status = 'aborted', ended_at = datetime('now','localtime') WHERE run_id = ? AND status IN ('running','waiting')`).run(id);
}

for (const table of ['jobs', 'jobnets']) {
  for (const col of ['webhook','email']) ensureColumn(table, col, col + " TEXT NOT NULL DEFAULT ''");
}
for (const col of ['retries','retry_delay','timeout']) ensureColumn('jobs', col, col + ' INTEGER NOT NULL DEFAULT 0');
ensureColumn('jobs','child_id','child_id INTEGER REFERENCES jobnets(id)');
for (const table of ['jobnet_edges','run_edges']) {
  ensureColumn(table,'rule',"rule TEXT NOT NULL DEFAULT 'success'");
  ensureColumn(table,'code','code INTEGER');
}
ensureColumn('run_nodes','attempts','attempts INTEGER NOT NULL DEFAULT 0');
ensureColumn('run_nodes','child_run','child_run INTEGER');

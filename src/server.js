import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import { startRun, hasCycle, abortRun } from './executor.js';
import { startScheduler } from './scheduler.js';
import { parseCron, nextRun } from './cron.js';
import { JOB_TYPES } from '../public/js/job-types.js';

const VALID_JOB_TYPES = new Set(JOB_TYPES.map((t) => t.id));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---- jobs ----

app.get('/api/jobs', (req, res) => {
  res.json(db.prepare('SELECT * FROM jobs ORDER BY id DESC').all());
});

function save(table, req, res, fields, afterSave) {
  const id = Number(req.params.id);
  const old = req.params.id ? db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) : {};
  if (!old) return res.status(404).json({error:'対象がありません'});
  const {webhook='', email=''} = {...old,...req.body};
  if (typeof webhook !== 'string' || (webhook && (!URL.canParse(webhook) || !/^https?:\/\//i.test(webhook))) ||
      typeof email !== 'string' || (email && !/^[^\s@,;<>:]+@[^\s@,;<>:]+\.[^\s@,;<>:]+$/.test(email))) {
    return res.status(400).json({error:'通知先を確認してください'});
  }
  const data = {...fields, webhook, email};
  const columns = Object.keys(data);
  db.exec('BEGIN');
  try {
    let key = id;
    if (req.params.id) {
      db.prepare(`UPDATE ${table} SET ${columns.map(c=>c+'=?')}, updated_at=datetime('now','localtime') WHERE id=?`)
        .run(...Object.values(data),id);
    } else {
      key = Number(db.prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.map(()=>'?')})`)
        .run(...Object.values(data)).lastInsertRowid);
    }
    afterSave?.(key);
    const links = db.prepare(`SELECT jobnet_id,child_id FROM jobnet_nodes JOIN jobs ON jobs.id=job_id WHERE child_id IS NOT NULL`).all();
    if (hasCycle(db.prepare('SELECT id FROM jobnets').all().map(r=>r.id), links.map(r=>[r.jobnet_id,r.child_id]))) {
      throw new Error('ジョブネットの呼び出しが循環しています');
    }
    db.exec('COMMIT');
    res.json(db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(key));
  } catch (err) {
    db.exec('ROLLBACK');
    res.status(400).json({error:err.message});
  }
}

function saveJob(req,res) {
  const old = req.params.id ? db.prepare('SELECT * FROM jobs WHERE id=?').get(Number(req.params.id)) : {};
  const {name, command='', description='', job_type='shell', retries=0, retry_delay=0, timeout=0, child_id=null} = {...old,...req.body};
  if (!name?.trim() || !VALID_JOB_TYPES.has(job_type) ||
      (child_id === null ? !command.trim() : !Number.isSafeInteger(child_id)) ||
      ![retries,retry_delay,timeout].every(n=>Number.isInteger(n) && n>=0 && n<=2147483) || retries>100) {
    return res.status(400).json({error:'ジョブ名、実行内容、再試行・時間設定を確認してください'});
  }
  save('jobs',req,res,{name:name.trim(),command:child_id ? '' : command,description,job_type,retries,retry_delay,timeout,child_id});
}
app.post('/api/jobs',saveJob);
app.put('/api/jobs/:id',saveJob);

app.delete('/api/jobs/:id', (req, res) => {
  const inUse = db.prepare('SELECT COUNT(*) as c FROM jobnet_nodes WHERE job_id = ?').get(Number(req.params.id));
  if (inUse.c > 0) {
    return res.status(400).json({ error: 'このジョブはジョブネットで使用中のため削除できません' });
  }
  db.prepare('DELETE FROM jobs WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---- jobnets ----

// 他の *_at 列(datetime('now','localtime'))と表示形式を揃えるため、UTCではなくローカル時刻の
// "YYYY-MM-DD HH:MM:SS" 文字列にする。
function formatLocal(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function nextRunForJobnet(jobnetId) {
  const rows = db.prepare(`SELECT cron_expr FROM jobnet_schedules WHERE jobnet_id = ? AND enabled = 1`).all(jobnetId);
  let best = null;
  for (const row of rows) {
    let parsed;
    try {
      parsed = parseCron(row.cron_expr);
    } catch {
      continue;
    }
    const next = nextRun(parsed);
    if (next && (!best || next < best)) best = next;
  }
  return best ? formatLocal(best) : null;
}

app.get('/api/jobnets', (req, res) => {
  const rows = db.prepare('SELECT * FROM jobnets ORDER BY id DESC').all();
  res.json(rows.map((r) => ({ ...r, next_run: nextRunForJobnet(r.id) })));
});

app.get('/api/jobnets/:id', (req, res) => {
  const jobnet = db.prepare('SELECT * FROM jobnets WHERE id = ?').get(Number(req.params.id));
  if (!jobnet) return res.status(404).json({ error: 'not found' });
  const nodes = db.prepare(`
    SELECT jn.id as node_id, jn.job_id, j.name as job_name, j.command as command, j.job_type as job_type, jn.pos_x, jn.pos_y
    FROM jobnet_nodes jn JOIN jobs j ON j.id = jn.job_id
    WHERE jn.jobnet_id = ? ORDER BY jn.id
  `).all(jobnet.id);
  const edges = db.prepare('SELECT from_node_id, to_node_id, rule, code FROM jobnet_edges WHERE jobnet_id = ?').all(jobnet.id);
  res.json({ ...jobnet, nodes, edges });
});

// nodesは [{temp_id, job_id}]、edgesは [{from: temp_id, to: temp_id}] で受け取り、
// jobnet_nodes.id のグローバルな衝突を避けるためサーバ側で新規idを採番してから保存する。
function saveJobnetGraph(jobnetId, nodes, edges) {
  db.prepare('DELETE FROM jobnet_nodes WHERE jobnet_id = ?').run(jobnetId);
  db.prepare('DELETE FROM jobnet_edges WHERE jobnet_id = ?').run(jobnetId);

  const insertNode = db.prepare('INSERT INTO jobnet_nodes (jobnet_id, job_id, pos_x, pos_y) VALUES (?, ?, ?, ?)');
  const tempToReal = new Map();
  for (const n of nodes) {
    const result = insertNode.run(jobnetId, n.job_id, n.pos_x ?? null, n.pos_y ?? null);
    tempToReal.set(n.temp_id, Number(result.lastInsertRowid));
  }

  const insertEdge = db.prepare('INSERT INTO jobnet_edges (jobnet_id, from_node_id, to_node_id, rule, code) VALUES (?, ?, ?, ?, ?)');
  for (const e of edges) {
    const from = tempToReal.get(e.from);
    const to = tempToReal.get(e.to);
    if (from == null || to == null) continue;
    insertEdge.run(jobnetId, from, to, e.rule ?? 'success', e.rule === 'code' ? e.code : null);
  }
}

function validateGraph(nodes, edges) {
  if (nodes.length === 0) return 'ノードを1つ以上追加してください';
  const tempIds = nodes.map((n) => n.temp_id);
  if (new Set(tempIds).size !== tempIds.length) return 'ノードの識別子が重複しています';
  // 循環検出は一時idのままグラフ構造を見るだけなので、一時idをそのまま使って判定する
  for (const e of edges) {
    if (!tempIds.includes(e.from) || !tempIds.includes(e.to) ||
        !['success','failed','always','code'].includes(e.rule ?? 'success') ||
        (e.rule === 'code' && !Number.isSafeInteger(e.code))) return '先行関係または終了コードが不正です';
  }
  const edgePairs = edges.map((e) => [e.from, e.to]);
  if (hasCycle(tempIds, edgePairs)) return 'ジョブネットに循環があります';
  return null;
}

function saveNet(req,res) {
  const { name, description = '', nodes = [], edges = [] } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name は必須です' });
  const graphError = validateGraph(nodes, edges);
  if (graphError) return res.status(400).json({ error: graphError });

  save('jobnets',req,res,{name:name.trim(),description}, id => saveJobnetGraph(id,nodes,edges));
}
app.post('/api/jobnets',saveNet);
app.put('/api/jobnets/:id',saveNet);

app.delete('/api/jobnets/:id', (req, res) => {
  if (db.prepare('SELECT 1 FROM jobs WHERE child_id=?').get(Number(req.params.id))) {
    return res.status(400).json({error:'呼び出し先として使用中です'});
  }
  db.prepare('DELETE FROM jobnets WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/jobnets/:id/run', (req, res) => {
  try {
    const runId = startRun(Number(req.params.id), 'manual');
    res.json({ run_id: runId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- schedules ----

app.get('/api/jobnets/:id/schedules', (req, res) => {
  const jobnetId = Number(req.params.id);
  const rows = db.prepare('SELECT * FROM jobnet_schedules WHERE jobnet_id = ? ORDER BY id').all(jobnetId);
  res.json(rows.map((r) => ({ ...r, next_run: r.enabled ? safeNextRun(r.cron_expr) : null })));
});

function safeNextRun(cronExpr) {
  try {
    const n = nextRun(parseCron(cronExpr));
    return n ? formatLocal(n) : null;
  } catch {
    return null;
  }
}

app.post('/api/jobnets/:id/schedules', (req, res) => {
  const jobnetId = Number(req.params.id);
  const jobnet = db.prepare('SELECT id FROM jobnets WHERE id = ?').get(jobnetId);
  if (!jobnet) return res.status(404).json({ error: 'not found' });

  const { cron_expr, enabled = true } = req.body;
  if (!cron_expr?.trim()) return res.status(400).json({ error: 'cron_expr は必須です' });
  try {
    parseCron(cron_expr);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const result = db.prepare(
    'INSERT INTO jobnet_schedules (jobnet_id, cron_expr, enabled) VALUES (?, ?, ?)'
  ).run(jobnetId, cron_expr.trim(), enabled ? 1 : 0);
  const row = db.prepare('SELECT * FROM jobnet_schedules WHERE id = ?').get(Number(result.lastInsertRowid));
  res.json({ ...row, next_run: row.enabled ? safeNextRun(row.cron_expr) : null });
});

app.put('/api/schedules/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM jobnet_schedules WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'not found' });

  const cron_expr = req.body.cron_expr ?? existing.cron_expr;
  const enabled = req.body.enabled ?? !!existing.enabled;
  if (!cron_expr?.trim()) return res.status(400).json({ error: 'cron_expr は必須です' });
  try {
    parseCron(cron_expr);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  db.prepare('UPDATE jobnet_schedules SET cron_expr = ?, enabled = ? WHERE id = ?')
    .run(cron_expr.trim(), enabled ? 1 : 0, id);
  const row = db.prepare('SELECT * FROM jobnet_schedules WHERE id = ?').get(id);
  res.json({ ...row, next_run: row.enabled ? safeNextRun(row.cron_expr) : null });
});

app.delete('/api/schedules/:id', (req, res) => {
  db.prepare('DELETE FROM jobnet_schedules WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---- runs ----

app.get('/api/runs', (req, res) => {
  const {name,from,to,status,trigger,page='1'} = req.query;
  const where = [], args = [];
  for (const [condition,value] of [['instr(lower(jobnet_name),lower(?))>0',name],
      ['started_at>=?',from],['started_at<=?',to && to+' 23:59:59'],['status=?',status],['trigger=?',trigger]]) {
    if (value) { where.push(condition); args.push(String(value)); }
  }
  const sql = ' FROM runs' + (where.length ? ' WHERE '+where.join(' AND ') : '');
  const total = db.prepare('SELECT count(*) AS count'+sql).get(...args).count;
  const current = Math.max(1,Math.min(Math.ceil(total/50),parseInt(page,10)||1));
  res.set('X-Total',String(total)).set('X-Page',String(current));
  res.json(db.prepare('SELECT *'+sql+' ORDER BY id DESC LIMIT 50 OFFSET ?').all(...args,(current-1)*50));
});

app.post('/api/runs/:id/abort', (req, res) => {
  try {
    abortRun(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/runs/:id', (req, res) => {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(Number(req.params.id));
  if (!run) return res.status(404).json({ error: 'not found' });
  const nodes = db.prepare('SELECT * FROM run_nodes WHERE run_id = ? ORDER BY node_id').all(run.id);
  const edges = db.prepare('SELECT from_node_id, to_node_id, rule, code FROM run_edges WHERE run_id = ?').all(run.id);
  res.json({ ...run, nodes, edges });
});

const PORT = Number(process.env.JOB_MANAGER_PORT ?? 3131);
const HOST = '127.0.0.1';
export const server = app.listen(PORT, HOST, () => {
  console.log(`job-manager listening on http://${HOST}:${server.address().port}`);
  if (PORT) startScheduler();
});

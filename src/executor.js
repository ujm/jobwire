import { notify } from './notify.js';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { db } from './db.js';

const MAX_LOG_BYTES = 100_000;

function appendCapped(current, chunk) {
  const next = current + chunk;
  if (next.length > MAX_LOG_BYTES) {
    return next.slice(next.length - MAX_LOG_BYTES);
  }
  return next;
}

// jobnet定義からDAGの循環を検出する。循環があればtrueを返す。
export function hasCycle(nodeIds, edges) {
  const adj = new Map(nodeIds.map((id) => [id, []]));
  for (const [from, to] of edges) adj.get(from)?.push(to);

  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map(nodeIds.map((id) => [id, WHITE]));

  function visit(id) {
    color.set(id, GRAY);
    for (const next of adj.get(id) ?? []) {
      if (color.get(next) === GRAY) return true;
      if (color.get(next) === WHITE && visit(next)) return true;
    }
    color.set(id, BLACK);
    return false;
  }

  for (const id of nodeIds) {
    if (color.get(id) === WHITE && visit(id)) return true;
  }
  return false;
}

// 各ノードの層(layer)を求める。レイアウト・スケジューリング両方で使う。
export function computeLayers(nodeIds, edges) {
  const preds = new Map(nodeIds.map((id) => [id, []]));
  const succs = new Map(nodeIds.map((id) => [id, []]));
  for (const [from, to] of edges) {
    preds.get(to)?.push(from);
    succs.get(from)?.push(to);
  }
  const layer = new Map();
  function layerOf(id) {
    if (layer.has(id)) return layer.get(id);
    const ps = preds.get(id) ?? [];
    const value = ps.length === 0 ? 0 : Math.max(...ps.map(layerOf)) + 1;
    layer.set(id, value);
    return value;
  }
  for (const id of nodeIds) layerOf(id);
  return { layer, preds, succs };
}

const activeRuns = new Map();

export function isJobnetRunning(jobnetId) {
  return !!db.prepare(`SELECT 1 FROM runs WHERE jobnet_id = ? AND status = 'running'`).get(jobnetId);
}

export function startRun(jobnetId, trigger = 'manual', ancestors = []) {
  if (ancestors.includes(jobnetId)) throw new Error('循環呼び出し');
  const jobnet = db.prepare('SELECT * FROM jobnets WHERE id = ?').get(jobnetId);
  if (!jobnet) throw new Error('jobnet not found');

  const nodes = db.prepare(`
    SELECT j.*, jn.id as node_id, j.name as job_name, jn.pos_x, jn.pos_y
    FROM jobnet_nodes jn JOIN jobs j ON j.id = jn.job_id
    WHERE jn.jobnet_id = ?
  `).all(jobnetId);
  const edgeRows = db.prepare('SELECT from_node_id, to_node_id, rule, code FROM jobnet_edges WHERE jobnet_id = ?').all(jobnetId);

  if (nodes.length === 0) throw new Error('ジョブネットにノードがありません');

  const runInsert = db.prepare(`
    INSERT INTO runs (jobnet_id, jobnet_name, status, trigger, started_at)
    VALUES (?, ?, 'running', ?, datetime('now','localtime'))
  `).run(jobnetId, jobnet.name, trigger);
  const runId = Number(runInsert.lastInsertRowid);

  const insertNode = db.prepare(`
    INSERT INTO run_nodes (run_id, node_id, job_name, job_type, command, status, pos_x, pos_y) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)
  `);
  for (const n of nodes) insertNode.run(runId, n.node_id, n.job_name, n.job_type, n.command, n.pos_x ?? null, n.pos_y ?? null);

  const insertEdge = db.prepare(`
    INSERT INTO run_edges (run_id, from_node_id, to_node_id, rule, code) VALUES (?, ?, ?, ?, ?)
  `);
  for (const e of edgeRows) insertEdge.run(runId, e.from_node_id, e.to_node_id, e.rule, e.code);

  const nodeIds = nodes.map((n) => n.node_id);
  const edges = edgeRows.map((e) => [e.from_node_id, e.to_node_id]);
  const controller = new AbortController();
  const { signal } = controller;
  const state = { controller };
  activeRuns.set(runId, state);
  const tasks = new Map();
  const { layer } = computeLayers(nodeIds, edges);
  nodes.sort((a,b) => layer.get(a.node_id) - layer.get(b.node_id));
  for (const node of nodes) {
    const inputs = edgeRows.filter(e => e.to_node_id === node.node_id);
    const task = Promise.all(inputs.map(e => tasks.get(e.from_node_id))).then(results => {
      if (signal.aborted) return;
      if (!inputs.every((edge,i) => matches(edge, results[i]))) {
        db.prepare("UPDATE run_nodes SET status='skipped' WHERE run_id=? AND node_id=?").run(runId,node.node_id);
        return {status:'skipped'};
      }
      return execute(node, runId, signal, [...ancestors,jobnetId]);
    });
    tasks.set(node.node_id, task);
  }
  state.done = Promise.all(tasks.values()).then(results => {
    if (signal.aborted) return 'aborted';
    const status = results.some(r => r.status === 'failed') ? 'failed' : 'success';
    db.prepare("UPDATE runs SET status=?, ended_at=datetime('now','localtime') WHERE id=?").run(status,runId);
    activeRuns.delete(runId);
    if (status === 'failed') notify(jobnet, `実行 #${runId} ジョブネット異常終了: ${jobnet.name}`);
    return status;
  });
  return runId;
}

function matches(edge, result) {
  if (result.status === 'skipped') return false;
  if (edge.rule === 'code') return result.code === edge.code;
  return edge.rule === 'always' || result.status === edge.rule;
}

async function execute(node, runId, signal, ancestors) {
  const ids = [runId,node.node_id];
  let stdout = '', stderr = '', code;
  for (let attempt = 1; attempt <= node.retries + 1; attempt++) {
    db.prepare(`UPDATE run_nodes SET status='running', attempts=?, started_at=coalesce(started_at,datetime('now','localtime'))
      WHERE run_id=? AND node_id=?`).run(attempt,...ids);
    const control = new AbortController();
    const stop = () => control.abort('cancel');
    signal.addEventListener('abort',stop);
    const timer = node.timeout ? setTimeout(() => control.abort('timeout'),node.timeout*1000) : null;
    try {
      if (node.child_id) {
        const child = startRun(node.child_id,'nested',ancestors);
        db.prepare('UPDATE run_nodes SET child_run=? WHERE run_id=? AND node_id=?').run(child,...ids);
        control.signal.onabort = () => { if (activeRuns.has(child)) abortRun(child); };
        code = (await activeRuns.get(child).done) === 'success' ? 0 : 1;
        stdout = appendCapped(stdout, '子実行 #' + child + '\n');
      } else {
        code = await shell(node.command, control.signal,
          data => stdout = appendCapped(stdout,data),
          data => stderr = appendCapped(stderr,data));
      }
    } catch (error) {
      stderr = appendCapped(stderr,String(error));
      code = -1;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
    }
    if (signal.aborted) return;
    if (control.signal.aborted) {
      stderr = appendCapped(stderr,'タイムアウト\n');
      code = -1;
    }
    if (code === 0 || attempt > node.retries) break;
    stderr = appendCapped(stderr,`試行 ${attempt} 失敗 (code=${code})、再試行します\n`);
    await delay(node.retry_delay*1000,null,{signal}).catch(() => {});
    if (signal.aborted) return;
  }
  const status = code === 0 ? 'success' : 'failed';
  db.prepare(`UPDATE run_nodes SET status=?, exit_code=?, stdout=?, stderr=?, ended_at=datetime('now','localtime')
    WHERE run_id=? AND node_id=?`).run(status,code,stdout,stderr,...ids);
  if (code !== 0) notify(node,`実行 #${runId} ジョブ異常終了: ${node.job_name} (code=${code})`);
  return {status,code};
}

function shell(command, signal, output, error) {
  return new Promise(resolve => {
    const child = spawn(command,{shell:true,detached:true});
    child.stdout.on('data',output);
    child.stderr.on('data',error);
    child.on('error',err => error(String(err)));
    let fallback;
    function terminate(kind) {
      if (!child.pid) return;
      try { process.kill(-child.pid,kind); } catch { /* already exited */ }
    }
    signal.onabort = () => {
      if (signal.reason === 'timeout') return terminate('SIGKILL');
      terminate('SIGTERM');
      fallback = setTimeout(() => terminate('SIGKILL'),3000);
    };
    child.on('close',code => {
      clearTimeout(fallback);
      resolve(code ?? -1);
    });
  });
}

export function abortRun(runId) {
  const state = activeRuns.get(runId);
  if (!state) throw new Error('実行中のrunではありません');
  activeRuns.delete(runId);
  state.controller.abort();
  db.prepare("UPDATE runs SET status='aborted', ended_at=datetime('now','localtime') WHERE id=?").run(runId);
  db.prepare(`UPDATE run_nodes SET status='aborted', ended_at=datetime('now','localtime')
    WHERE run_id=? AND status IN ('running','waiting')`).run(runId);
}

// サンプルデータ投入スクリプト。 `node src/seed.js` で実行する。
import { db } from './db.js';

function insertJob(name, command, description = '') {
  const r = db.prepare('INSERT INTO jobs (name, command, description) VALUES (?, ?, ?)').run(name, command, description);
  return Number(r.lastInsertRowid);
}

function insertJobnet(name, description, jobIdsByLabel, edgesByLabel) {
  const jn = db.prepare('INSERT INTO jobnets (name, description) VALUES (?, ?)').run(name, description);
  const jobnetId = Number(jn.lastInsertRowid);

  const nodeIdByLabel = {};
  const insertNode = db.prepare('INSERT INTO jobnet_nodes (jobnet_id, job_id) VALUES (?, ?)');
  for (const [label, jobId] of Object.entries(jobIdsByLabel)) {
    const r = insertNode.run(jobnetId, jobId);
    nodeIdByLabel[label] = Number(r.lastInsertRowid);
  }

  const insertEdge = db.prepare('INSERT INTO jobnet_edges (jobnet_id, from_node_id, to_node_id) VALUES (?, ?, ?)');
  for (const [from, to] of edgesByLabel) {
    insertEdge.run(jobnetId, nodeIdByLabel[from], nodeIdByLabel[to]);
  }
  return jobnetId;
}

const start = insertJob('開始', "echo '処理を開始します'");
const fetchA = insertJob('データ取得A', "sleep 2 && echo 'Aのデータ取得 完了'");
const fetchB = insertJob('データ取得B', "sleep 3 && echo 'Bのデータ取得 完了'");
const aggregate = insertJob('集計', "sleep 1 && echo '集計 完了'");
const notify = insertJob('完了通知', "echo '処理が完了しました'");

insertJobnet(
  '日次バッチ（並列あり）',
  '開始後にA/Bを並列実行し、両方完了してから集計・通知する正常系サンプル',
  { start, fetchA, fetchB, aggregate, notify },
  [
    ['start', 'fetchA'],
    ['start', 'fetchB'],
    ['fetchA', 'aggregate'],
    ['fetchB', 'aggregate'],
    ['aggregate', 'notify'],
  ]
);

const ok = insertJob('前処理', "echo '前処理OK'");
const failing = insertJob('検証（失敗する）', 'exit 1');
const afterFail = insertJob('後続処理', "echo 'ここは実行されないはず'");

insertJobnet(
  '異常系サンプル（途中で失敗）',
  '途中のジョブが異常終了し、後続が未実行になることを確認するサンプル',
  { ok, failing, afterFail },
  [
    ['ok', 'failing'],
    ['failing', 'afterFail'],
  ]
);

console.log('サンプルデータを投入しました。');

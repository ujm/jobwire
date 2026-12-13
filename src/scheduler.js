import { db } from './db.js';
import { startRun, isJobnetRunning } from './executor.js';
import { parseCron, matches, minuteKey } from './cron.js';

const TICK_MS = 15_000;

// サーバ起動中は過去に遡って取りこぼし分を実行しない(未来分のみ対象)。
function tick() {
  const now = new Date();
  const key = minuteKey(now);

  const rows = db.prepare(`
    SELECT id, jobnet_id, cron_expr, last_fired_key FROM jobnet_schedules WHERE enabled = 1
  `).all();

  for (const row of rows) {
    if (row.last_fired_key === key) continue;
    let parsed;
    try {
      parsed = parseCron(row.cron_expr);
    } catch {
      continue; // 壊れたcron式は無視する(1件の不正がループ全体を止めない)
    }
    if (!matches(parsed, now)) continue;

    // 二重発火防止: 先にlast_fired_keyを更新してからstartRunする
    db.prepare(`UPDATE jobnet_schedules SET last_fired_key = ? WHERE id = ?`).run(key, row.id);

    if (isJobnetRunning(row.jobnet_id)) continue; // 前回実行がまだ走っている場合はスキップ

    try {
      startRun(row.jobnet_id, 'schedule');
    } catch {
      // ジョブネットが空/削除済みなどの場合は無視する
    }
  }
}

let timer = null;

export function startScheduler() {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
}

export function stopScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

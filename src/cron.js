// 5フィールドcron式のパース・判定・次回実行時刻計算。
// サーバのローカル時刻(JST)基準で評価する。
// フィールド: 分 時 日 月 曜日(0=日)
// 対応記法: * , n , a-b , a,b , */n , a-b/n

const FIELD_RANGES = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 6],  // day of week
];

function parseField(spec, [min, max]) {
  const values = new Set();
  for (const part of spec.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`不正なcronフィールドです: "${part}"`);
    const [, range, stepStr] = m;
    const step = stepStr ? Number(stepStr) : 1;
    if (step <= 0) throw new Error(`stepは正の整数にしてください: "${part}"`);

    let lo = min, hi = max;
    if (range !== '*') {
      if (range.includes('-')) {
        [lo, hi] = range.split('-').map(Number);
      } else {
        lo = hi = Number(range);
      }
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(`値が範囲外です(${min}-${max}): "${part}"`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expr) {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('cron式は「分 時 日 月 曜日」の5フィールドで指定してください');
  }
  const [minute, hour, dom, month, dow] = fields.map((f, i) => parseField(f, FIELD_RANGES[i]));
  const domRestricted = fields[2] !== '*';
  const dowRestricted = fields[4] !== '*';
  return { minute, hour, dom, month, dow, domRestricted, dowRestricted, raw: expr.trim() };
}

export function matches(parsed, date) {
  if (!parsed.minute.has(date.getMinutes())) return false;
  if (!parsed.hour.has(date.getHours())) return false;
  if (!parsed.month.has(date.getMonth() + 1)) return false;

  const domOk = parsed.dom.has(date.getDate());
  const dowOk = parsed.dow.has(date.getDay());
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

const MAX_MINUTES_AHEAD = 366 * 24 * 60;

// from以降(厳密に後)で最初にマッチする分の開始時刻を返す。見つからなければnull。
export function nextRun(parsed, from = new Date()) {
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < MAX_MINUTES_AHEAD; i++) {
    if (matches(parsed, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

export function minuteKey(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

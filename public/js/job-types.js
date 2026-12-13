// ジョブ種別の定義。public/icons/jobnet/ のアイコンと対応する。
// 実行時は種別に関わらずすべて command をシェル実行するが、種別は一覧・グラフ上での見分けに使う。

export const JOB_TYPES = [
  { id: 'shell', label: 'シェル実行', icon: '/icons/jobnet/shell.svg' },
  { id: 'file', label: 'ファイル操作', icon: '/icons/jobnet/file.svg' },
  { id: 'database', label: 'データベース処理', icon: '/icons/jobnet/database.svg' },
  { id: 'mail', label: 'メール送信', icon: '/icons/jobnet/mail.svg' },
  { id: 'archive', label: 'アーカイブ作成', icon: '/icons/jobnet/archive.svg' },
  { id: 'download', label: 'ダウンロード', icon: '/icons/jobnet/download.svg' },
  { id: 'move', label: 'ファイル移動', icon: '/icons/jobnet/move.svg' },
  { id: 'save', label: '保存/バックアップ', icon: '/icons/jobnet/save.svg' },
  { id: 'connect', label: '外部接続', icon: '/icons/jobnet/connect.svg' },
  { id: 'select', label: 'データ抽出', icon: '/icons/jobnet/select.svg' },
  { id: 'add', label: 'データ追加', icon: '/icons/jobnet/add.svg' },
  { id: 'delete', label: 'データ削除', icon: '/icons/jobnet/delete.svg' },
];

const BY_ID = new Map(JOB_TYPES.map((t) => [t.id, t]));
const DEFAULT_TYPE = JOB_TYPES[0];

export function jobTypeOf(id) {
  return BY_ID.get(id) ?? DEFAULT_TYPE;
}

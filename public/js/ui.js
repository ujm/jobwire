// ページ共通のUI部品。ネイティブの alert()/confirm() は使わず、
// 自前のモーダルで確認を取る(操作感の統一と、見た目をデザインに合わせるため)。

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// message を表示し、確認/キャンセルを選ばせる。Promise<boolean> を返す。
export function confirmModal(message, opts = {}) {
  const { confirmLabel = 'OK', cancelLabel = 'キャンセル', danger = false } = opts;
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-box" role="alertdialog" aria-modal="true">
        <p class="modal-message"></p>
        <div class="row modal-actions">
          <span class="spacer"></span>
          <button type="button" class="secondary modal-cancel">${escapeHtml(cancelLabel)}</button>
          <button type="button" class="modal-confirm${danger ? ' danger' : ''}">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `;
    overlay.querySelector('.modal-message').textContent = message;
    document.body.appendChild(overlay);

    function close(result) {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(result);
    }
    function onKey(e) {
      if (e.key === 'Escape') close(false);
    }
    overlay.querySelector('.modal-confirm').addEventListener('click', () => close(true));
    overlay.querySelector('.modal-cancel').addEventListener('click', () => close(false));
    overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) close(false); });
    document.addEventListener('keydown', onKey);
    overlay.querySelector('.modal-confirm').focus();
  });
}

// runs.trigger ('manual' | 'schedule') を表すタグHTMLを返す。
export function triggerTag(trigger) {
  if (trigger === 'nested') return '<span class="trigger-tag">ネスト</span>';
  const schedule = trigger === 'schedule';
  return `<span class="trigger-tag${schedule ? ' trigger-schedule' : ''}">${schedule ? '定期' : '手動'}</span>`;
}

// confirmModal より自由な内容を表示する汎用モーダル。呼び出し側が innerHtml を渡し、
// 返り値の box 内でイベントを配線する。close() はEscape/背景クリックでも呼ばれる。
export function openModal(innerHtml, { wide = false } = {}) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `<div class="modal-box${wide ? ' wide' : ''}" role="dialog" aria-modal="true">${innerHtml}</div>`;
  document.body.appendChild(overlay);

  function close() {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  }
  function onKey(e) { if (e.key === 'Escape') close(); }
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', onKey);

  return { box: overlay.querySelector('.modal-box'), close };
}

// エラーなどの短いメッセージをトースト表示する(自動で消える)。
export function toast(message, { duration = 4000, danger = true } = {}) {
  const el = document.createElement('div');
  el.className = `toast${danger ? ' toast-danger' : ''}`;
  el.textContent = message;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 200);
  }, duration);
}

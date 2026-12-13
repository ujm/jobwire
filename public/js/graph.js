// ジョブネットのグラフ描画。
// - GraphCanvas: ノードのドラッグ移動・ポートからのドラッグで先行関係を作る、インタラクティブなキャンバス。
//   ジョブネット編集(jobnets.html)と実行監視(run.html、readonly)の両方で使う。
//   元に戻す/やり直し、ズーム、ミニマップ、選択中ノードの情報取得、右クリックメニューを持つ。
// - computeLayout: 座標が未設定のノードを自動整列するためのレイヤーレイアウト。

export const STATUS_LABEL = {
  waiting: '実行待ち',
  running: '実行中',
  success: '正常終了',
  failed: '異常終了',
  skipped: '未実行',
  aborted: '中断',
};

export const STATUS_COLOR = {
  waiting: '#9ca3af',
  running: '#3b82f6',
  success: '#22c55e',
  failed: '#ef4444',
  skipped: '#d1d5db',
  aborted: '#f59e0b',
};

export const BOX_W = 160;
export const BOX_H = 56;
const GRID = 20;
const PAD = 30;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2;
const MINIMAP_W = 140;
const MINIMAP_H = 100;

function snap(v) {
  return Math.round(v / GRID) * GRID;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// 座標未設定のノードを、先行関係から求めた層(layer)に沿って自動整列する
export function computeLayout(nodes, edges) {
  const ids = nodes.map((n) => n.id);
  const preds = new Map(ids.map((id) => [id, []]));
  for (const e of edges) preds.get(e.to)?.push(e.from);

  const layer = new Map();
  function layerOf(id) {
    if (layer.has(id)) return layer.get(id);
    const ps = preds.get(id) ?? [];
    const value = ps.length === 0 ? 0 : Math.max(...ps.map(layerOf)) + 1;
    layer.set(id, value);
    return value;
  }
  for (const id of ids) layerOf(id);

  const byLayer = new Map();
  for (const id of ids) {
    const l = layer.get(id);
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l).push(id);
  }

  const pos = new Map();
  for (const [l, idsInLayer] of byLayer) {
    idsInLayer.sort((a, b) => a - b);
    idsInLayer.forEach((id, i) => {
      pos.set(id, {
        x: PAD + l * (BOX_W + 90),
        y: PAD + i * (BOX_H + 26),
      });
    });
  }
  return pos;
}

// 循環検出(クライアント側。先行関係を作る操作をその場で拒否するために使う)
function hasCycle(ids, edges) {
  const adj = new Map(ids.map((id) => [id, []]));
  for (const e of edges) adj.get(e.from)?.push(e.to);
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map(ids.map((id) => [id, WHITE]));
  function visit(id) {
    color.set(id, GRAY);
    for (const next of adj.get(id) ?? []) {
      if (color.get(next) === GRAY) return true;
      if (color.get(next) === WHITE && visit(next)) return true;
    }
    color.set(id, BLACK);
    return false;
  }
  for (const id of ids) {
    if (color.get(id) === WHITE && visit(id)) return true;
  }
  return false;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function edgePath(fx, fy, tx, ty) {
  const x1 = fx + BOX_W, y1 = fy + BOX_H / 2;
  const x2 = tx, y2 = ty + BOX_H / 2;
  const midX = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
}

export class GraphCanvas {
  // opts: {
  //   interactive, statusOf(id), onNodeClick(id), onNodeDblClick(jobId), onChange(),
  //   errorMessage(text), onSelectionChange(info|null), onHistoryChange({canUndo,canRedo}),
  //   onZoomChange(zoom), onSave(),
  // }
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = opts;
    this.nodes = new Map(); // id -> {id, job_id, label, icon, x, y}
    this.edges = []; // {from, to}
    this.selected = null; // {type:'node'|'edge', id or index}
    this.nodeEls = new Map(); // id -> {g, rect, fillRect, badge}
    this.edgeEls = new Map(); // edgeKey -> {path, delBtn}
    this.zoom = 1;
    this._logicalW = 400;
    this._logicalH = 240;
    this.undoStack = [];
    this.redoStack = [];

    this.container.innerHTML = '';
    this.container.style.position = 'relative';

    this.scrollEl = document.createElement('div');
    this.scrollEl.className = 'graph-scroll';
    this.container.appendChild(this.scrollEl);

    this.svg = svgEl('svg');
    this.svg.classList.add('graph-svg');
    this._buildDefs();
    this.scrollEl.appendChild(this.svg);

    if (opts.interactive) {
      document.addEventListener('keydown', this._onKeyDown.bind(this));
    }
    this.scrollEl.addEventListener('scroll', () => this._renderMinimap());
  }

  _buildDefs() {
    const defs = svgEl('defs');
    const marker = svgEl('marker', {
      id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5,
      markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
    });
    marker.appendChild(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#94a3b8' }));
    defs.appendChild(marker);
    this.svg.appendChild(defs);
  }

  // nodes: [{id, job_id, label, icon, x, y}] x/y may be null → auto layout
  // edges: [{from, to}]
  setData(nodes, edges) {
    const missingPos = nodes.some((n) => n.x == null || n.y == null);
    let layout = null;
    if (missingPos) layout = computeLayout(nodes.map((n) => ({ id: n.id })), edges);

    this.nodes.clear();
    for (const n of nodes) {
      const p = (n.x == null || n.y == null) ? layout.get(n.id) : { x: n.x, y: n.y };
      this.nodes.set(n.id, { id: n.id, job_id: n.job_id, label: n.label, icon: n.icon, x: p?.x ?? PAD, y: p?.y ?? PAD });
    }
    this.edges = edges.map((e) => ({ ...e }));
    this.selected = null;
    this.zoom = 1;
    this.undoStack = [];
    this.redoStack = [];
    this.opts.onHistoryChange?.({ canUndo: false, canRedo: false });
    this._renderAll();
  }

  getData() {
    return {
      nodes: [...this.nodes.values()].map((n) => ({ id: n.id, job_id: n.job_id, x: n.x, y: n.y })),
      edges: this.edges.map((e) => ({ ...e })),
    };
  }

  // 実行監視用: 全体再構築せずステータス色だけ更新する
  updateStatuses(statusOf) {
    this.opts.statusOf = statusOf;
    for (const [id, els] of this.nodeEls) {
      const status = statusOf(id) ?? 'waiting';
      const color = STATUS_COLOR[status] ?? '#9ca3af';
      els.rect.setAttribute('stroke', color);
      els.fillRect.setAttribute('fill', status === 'waiting' ? '#fff' : color);
      els.fillRect.setAttribute('fill-opacity', status === 'waiting' ? '0' : '0.12');
      els.badge.textContent = STATUS_LABEL[status] ?? status;
      els.badge.setAttribute('fill', color);
      els.rect.classList.toggle('pulse', status === 'running');
    }
    this._renderMinimap();
  }

  // ---- 履歴(元に戻す/やり直し) ----

  _snapshot() {
    return {
      nodes: [...this.nodes.values()].map((n) => ({ ...n })),
      edges: this.edges.map((e) => ({ ...e })),
    };
  }

  _restore(snap) {
    this.nodes = new Map(snap.nodes.map((n) => [n.id, { ...n }]));
    this.edges = snap.edges.map((e) => ({ ...e }));
    this.selected = null;
    this._renderAll();
  }

  _recordHistory() {
    this.undoStack.push(this._snapshot());
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
    this.opts.onHistoryChange?.({ canUndo: true, canRedo: false });
  }

  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  undo() {
    if (!this.canUndo()) return;
    this.redoStack.push(this._snapshot());
    this._restore(this.undoStack.pop());
    this.opts.onChange?.();
    this.opts.onHistoryChange?.({ canUndo: this.canUndo(), canRedo: this.canRedo() });
  }

  redo() {
    if (!this.canRedo()) return;
    this.undoStack.push(this._snapshot());
    this._restore(this.redoStack.pop());
    this.opts.onChange?.();
    this.opts.onHistoryChange?.({ canUndo: this.canUndo(), canRedo: this.canRedo() });
  }

  // ---- ズーム ----

  _setZoom(z) {
    this.zoom = clamp(Math.round(z * 100) / 100, ZOOM_MIN, ZOOM_MAX);
    this._resizeCanvas();
    this.opts.onZoomChange?.(this.zoom);
  }

  getZoom() { return this.zoom; }
  zoomIn() { this._setZoom(this.zoom + 0.1); }
  zoomOut() { this._setZoom(this.zoom - 0.1); }
  zoomReset() { this._setZoom(1); }

  zoomToFit() {
    if (this.nodes.size === 0) { this._setZoom(1); return; }
    const availW = Math.max(50, this.scrollEl.clientWidth - 20);
    const availH = Math.max(50, this.scrollEl.clientHeight - 20);
    const z = Math.min(availW / this._logicalW, availH / this._logicalH, ZOOM_MAX);
    this._setZoom(Math.max(ZOOM_MIN, z));
  }

  // ---- 自動整列 ----

  autoLayout() {
    if (this.nodes.size === 0) return;
    this._recordHistory();
    const ids = [...this.nodes.keys()];
    const layout = computeLayout(ids.map((id) => ({ id })), this.edges);
    for (const [id, n] of this.nodes) {
      const p = layout.get(id);
      if (p) { n.x = p.x; n.y = p.y; }
    }
    this.selected = null;
    this._renderAll();
    this.opts.onChange?.();
  }

  // ---- 選択中の情報(右パネル用) ----

  clearSelection() {
    this._setSelected(null);
  }

  getSelectionInfo() {
    if (!this.selected) return null;
    if (this.selected.type === 'node') {
      const n = this.nodes.get(this.selected.id);
      if (!n) return null;
      const predecessors = this.edges.filter((e) => e.to === n.id).map((e) => this.nodes.get(e.from)?.label).filter(Boolean);
      const successors = this.edges.filter((e) => e.from === n.id).map((e) => this.nodes.get(e.to)?.label).filter(Boolean);
      return { type: 'node', id: n.id, job_id: n.job_id, label: n.label, icon: n.icon, predecessors, successors };
    }
    if (this.selected.type === 'edge') {
      const e = this.edges[this.selected.index];
      if (!e) return null;
      return { type: 'edge', rule:e.rule, code:e.code, from: this.nodes.get(e.from)?.label, to: this.nodes.get(e.to)?.label };
    }
    return null;
  }

  setCondition(rule, code) {
    if (this.selected?.type !== 'edge') return;
    this._recordHistory();
    Object.assign(this.edges[this.selected.index], {rule,code});
    this.opts.onChange?.();
  }

  addNode(job) {
    this._recordHistory();
    const id = (this._nextId = (this._nextId ?? Math.max(0, ...this.nodes.keys())) + 1);
    const count = this.nodes.size;
    const x = snap(PAD + (count % 4) * (BOX_W + 60));
    const y = snap(PAD + Math.floor(count / 4) * (BOX_H + 60));
    this.nodes.set(id, { id, job_id: job.id, label: job.name, icon: job.icon, x, y });
    this._renderAll();
    this.opts.onChange?.();
    return id;
  }

  removeSelected() {
    if (!this.selected) return;
    this._recordHistory();
    if (this.selected.type === 'node') {
      const id = this.selected.id;
      this.nodes.delete(id);
      this.edges = this.edges.filter((e) => e.from !== id && e.to !== id);
    } else if (this.selected.type === 'edge') {
      this.edges.splice(this.selected.index, 1);
    }
    this.selected = null;
    this._renderAll();
    this.opts.onChange?.();
  }

  _onKeyDown(e) {
    const tag = document.activeElement?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable;
    const mod = e.ctrlKey || e.metaKey;

    if (mod && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      this.opts.onSave?.();
      return;
    }
    if (typing) return;
    if (mod && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) this.redo(); else this.undo();
      return;
    }
    if (mod && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault();
      this.redo();
      return;
    }
    if (e.key !== 'Delete' && e.key !== 'Backspace') return;
    if (!this.selected) return;
    e.preventDefault();
    this.removeSelected();
  }

  _svgPoint(clientX, clientY) {
    const ctm = this.svg.getScreenCTM().inverse();
    const pt = this.svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const p = pt.matrixTransform(ctm);
    return { x: p.x, y: p.y };
  }

  _nodeAt(x, y, excludeId = null) {
    for (const n of this.nodes.values()) {
      if (n.id === excludeId) continue;
      if (x >= n.x && x <= n.x + BOX_W && y >= n.y && y <= n.y + BOX_H) return n;
    }
    return null;
  }

  _resizeCanvas() {
    const maxX = Math.max(400, ...[...this.nodes.values()].map((n) => n.x + BOX_W));
    const maxY = Math.max(240, ...[...this.nodes.values()].map((n) => n.y + BOX_H));
    this._logicalW = maxX + PAD;
    this._logicalH = maxY + PAD;
    this.svg.setAttribute('viewBox', `0 0 ${this._logicalW} ${this._logicalH}`);
    this.svg.setAttribute('width', this._logicalW * this.zoom);
    this.svg.setAttribute('height', this._logicalH * this.zoom);
    this._renderMinimap();
  }

  // ---- ミニマップ ----

  _ensureMinimap() {
    if (this.minimapEl) return;
    const wrap = document.createElement('div');
    wrap.className = 'graph-minimap';
    const svg = svgEl('svg', { width: MINIMAP_W, height: MINIMAP_H });
    wrap.appendChild(svg);
    this.container.appendChild(wrap);
    this.minimapEl = wrap;
    this.minimapSvg = svg;

    const navigateTo = (ev) => {
      const rect = svg.getBoundingClientRect();
      const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
      const scale = this._minimapScale || 1;
      const logicalX = mx / scale, logicalY = my / scale;
      this.scrollEl.scrollLeft = logicalX * this.zoom - this.scrollEl.clientWidth / 2;
      this.scrollEl.scrollTop = logicalY * this.zoom - this.scrollEl.clientHeight / 2;
    };
    svg.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      navigateTo(ev);
      const onMove = (mv) => navigateTo(mv);
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  _renderMinimap() {
    if (!this.scrollEl) return;
    const needsMinimap = this.nodes.size > 0 && (
      this._logicalW * this.zoom > this.scrollEl.clientWidth + 1 ||
      this._logicalH * this.zoom > this.scrollEl.clientHeight + 1
    );
    if (!needsMinimap) {
      if (this.minimapEl) this.minimapEl.style.display = 'none';
      return;
    }
    this._ensureMinimap();
    this.minimapEl.style.display = '';
    const scale = Math.min(MINIMAP_W / this._logicalW, MINIMAP_H / this._logicalH);
    this._minimapScale = scale;
    this.minimapSvg.innerHTML = '';
    for (const n of this.nodes.values()) {
      const status = this.opts.statusOf?.(n.id) ?? 'waiting';
      const color = STATUS_COLOR[status] ?? '#9ca3af';
      this.minimapSvg.appendChild(svgEl('rect', {
        x: n.x * scale, y: n.y * scale,
        width: Math.max(2, BOX_W * scale), height: Math.max(2, BOX_H * scale),
        rx: 1, fill: color,
      }));
    }
    const vx = (this.scrollEl.scrollLeft / this.zoom) * scale;
    const vy = (this.scrollEl.scrollTop / this.zoom) * scale;
    const vw = (this.scrollEl.clientWidth / this.zoom) * scale;
    const vh = (this.scrollEl.clientHeight / this.zoom) * scale;
    this.minimapSvg.appendChild(svgEl('rect', {
      x: clamp(vx, 0, MINIMAP_W), y: clamp(vy, 0, MINIMAP_H),
      width: Math.max(1, vw), height: Math.max(1, vh),
      fill: 'none', stroke: '#3b82f6', 'stroke-width': 1.5,
    }));
  }

  _edgeKey(from, to) {
    return `${from}->${to}`;
  }

  _updateEdgePath(edgeEl, from, to) {
    const a = this.nodes.get(from);
    const b = this.nodes.get(to);
    if (!a || !b) return;
    edgeEl.path.setAttribute('d', edgePath(a.x, a.y, b.x, b.y));
    edgeEl.delBtn.setAttribute('cx', (a.x + BOX_W + b.x) / 2);
    edgeEl.delBtn.setAttribute('cy', (a.y + BOX_H / 2 + b.y + BOX_H / 2) / 2);
  }

  _updateConnectedEdges(nodeId) {
    for (const e of this.edges) {
      if (e.from !== nodeId && e.to !== nodeId) continue;
      const els = this.edgeEls.get(this._edgeKey(e.from, e.to));
      if (els) this._updateEdgePath(els, e.from, e.to);
    }
  }

  _setSelected(sel) {
    this.selected = sel;
    for (const [id, els] of this.nodeEls) {
      els.rect.setAttribute('stroke-width', sel?.type === 'node' && sel.id === id ? 4 : 3);
    }
    this.edgeEls.forEach((els, key) => {
      const isSel = sel?.type === 'edge' && this._edgeKey(this.edges[sel.index]?.from, this.edges[sel.index]?.to) === key;
      els.path.setAttribute('stroke', isSel ? '#ef4444' : '#94a3b8');
      els.path.setAttribute('stroke-width', isSel ? 3 : 2);
    });
    this.opts.onSelectionChange?.(this.getSelectionInfo());
  }

  _renderAll() {
    this._closeContextMenu();
    // defsを残して中身を作り直す
    while (this.svg.lastChild && this.svg.lastChild.tagName !== 'defs') {
      this.svg.removeChild(this.svg.lastChild);
    }
    this.nodeEls.clear();
    this.edgeEls.clear();
    this._resizeCanvas();

    const edgeLayer = svgEl('g');
    const nodeLayer = svgEl('g');
    this.svg.appendChild(edgeLayer);
    this.svg.appendChild(nodeLayer);

    for (const e of this.edges) this._renderEdge(edgeLayer, e);
    for (const n of this.nodes.values()) this._renderNode(nodeLayer, n);
    this._setSelected(this.selected);
  }

  _renderEdge(layer, e) {
    const a = this.nodes.get(e.from);
    const b = this.nodes.get(e.to);
    if (!a || !b) return;
    const g = svgEl('g');
    const path = svgEl('path', {
      d: edgePath(a.x, a.y, b.x, b.y),
      fill: 'none', stroke: '#94a3b8', 'stroke-width': 2,
      'marker-end': 'url(#arrow)',
    });
    g.appendChild(path);

    let delBtn = null;
    if (this.opts.interactive) {
      path.style.cursor = 'pointer';
      path.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        const idx = this.edges.indexOf(e);
        this._setSelected({ type: 'edge', index: idx });
      });
      path.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const idx = this.edges.indexOf(e);
        this._showContextMenu(ev, { type: 'edge', index: idx });
      });
      delBtn = svgEl('circle', {
        r: 8, fill: '#ef4444', opacity: 0, class: 'edge-delete-btn',
        cx: (a.x + BOX_W + b.x) / 2, cy: (a.y + BOX_H / 2 + b.y + BOX_H / 2) / 2,
      });
      const delX = svgEl('text', {
        'text-anchor': 'middle', 'dominant-baseline': 'central',
        fill: '#fff', 'font-size': 10, 'pointer-events': 'none',
      });
      delX.textContent = '×';
      g.appendChild(delBtn);
      g.appendChild(delX);
      const sync = () => {
        delX.setAttribute('x', delBtn.getAttribute('cx'));
        delX.setAttribute('y', delBtn.getAttribute('cy'));
      };
      const mo = new MutationObserver(sync);
      mo.observe(delBtn, { attributes: true, attributeFilter: ['cx', 'cy'] });
      delBtn.style.cursor = 'pointer';
      g.addEventListener('mouseenter', () => delBtn.setAttribute('opacity', 1));
      g.addEventListener('mouseleave', () => delBtn.setAttribute('opacity', 0));
      delBtn.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        const idx = this.edges.indexOf(e);
        this._setSelected({ type: 'edge', index: idx });
        this.removeSelected();
      });
      sync();
    }

    layer.appendChild(g);
    this.edgeEls.set(this._edgeKey(e.from, e.to), { path, delBtn, group: g });
  }

  _renderNode(layer, n) {
    const status = this.opts.statusOf?.(n.id) ?? 'waiting';
    const color = STATUS_COLOR[status] ?? '#9ca3af';
    const g = svgEl('g', { transform: `translate(${n.x}, ${n.y})`, class: 'graph-node' });

    const fillRect = svgEl('rect', {
      width: BOX_W, height: BOX_H, rx: 8,
      fill: status === 'waiting' ? '#fff' : color,
      'fill-opacity': status === 'waiting' ? 0 : 0.12,
    });
    const rect = svgEl('rect', {
      width: BOX_W, height: BOX_H, rx: 8,
      fill: 'none', stroke: color, 'stroke-width': 3,
    });
    g.appendChild(fillRect);
    g.appendChild(rect);

    const textX = n.icon ? 36 : 10;
    if (n.icon) {
      const icon = svgEl('image', { href: n.icon, x: 8, y: 8, width: 20, height: 20 });
      g.appendChild(icon);
    }

    const label = svgEl('text', { x: textX, y: 22, 'font-size': 13, 'font-weight': 600, fill: '#1e293b' });
    label.textContent = truncate(n.label ?? '', n.icon ? 14 : 18);
    g.appendChild(label);

    const badge = svgEl('text', { x: textX, y: 42, 'font-size': 11, fill: color });
    badge.textContent = STATUS_LABEL[status] ?? status;
    g.appendChild(badge);

    this.nodeEls.set(n.id, { g, rect, fillRect, badge });

    if (this.opts.interactive) {
      g.style.cursor = 'move';
      g.addEventListener('pointerdown', (ev) => this._startNodeDrag(ev, n));
      g.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        if (n.job_id != null) this.opts.onNodeDblClick?.(n.job_id);
      });
      g.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._showContextMenu(ev, { type: 'node', id: n.id });
      });

      const delBtn = svgEl('circle', { cx: BOX_W, cy: 0, r: 9, fill: '#ef4444', opacity: 0, class: 'node-delete-btn' });
      const delX = svgEl('text', {
        x: BOX_W, y: 0, 'text-anchor': 'middle', 'dominant-baseline': 'central',
        fill: '#fff', 'font-size': 11, 'pointer-events': 'none',
      });
      delX.textContent = '×';
      g.appendChild(delBtn);
      g.appendChild(delX);
      g.addEventListener('mouseenter', () => delBtn.setAttribute('opacity', 1));
      g.addEventListener('mouseleave', () => delBtn.setAttribute('opacity', 0));
      delBtn.style.cursor = 'pointer';
      delBtn.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        this._setSelected({ type: 'node', id: n.id });
        this.removeSelected();
      });

      // 出力ポート: ここからドラッグして先行関係(エッジ)を作る
      const port = svgEl('circle', {
        cx: BOX_W, cy: BOX_H / 2, r: 7, fill: '#3b82f6', stroke: '#fff', 'stroke-width': 2, class: 'node-port',
      });
      port.style.cursor = 'crosshair';
      port.addEventListener('pointerdown', (ev) => this._startEdgeDrag(ev, n));
      g.appendChild(port);
    } else if (this.opts.onNodeClick) {
      g.style.cursor = 'pointer';
      g.addEventListener('pointerdown', () => this.opts.onNodeClick(n.id));
    }

    layer.appendChild(g);
  }

  _startNodeDrag(ev, n) {
    ev.stopPropagation();
    ev.preventDefault();
    this._setSelected({ type: 'node', id: n.id });
    const preDrag = this._snapshot();
    const startPt = this._svgPoint(ev.clientX, ev.clientY);
    const startX = n.x, startY = n.y;
    const els = this.nodeEls.get(n.id);
    let moved = false;

    const onMove = (mv) => {
      const p = this._svgPoint(mv.clientX, mv.clientY);
      n.x = startX + (p.x - startPt.x);
      n.y = startY + (p.y - startPt.y);
      moved = true;
      els.g.setAttribute('transform', `translate(${n.x}, ${n.y})`);
      this._updateConnectedEdges(n.id);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) {
        n.x = snap(Math.max(0, n.x));
        n.y = snap(Math.max(0, n.y));
        els.g.setAttribute('transform', `translate(${n.x}, ${n.y})`);
        this._updateConnectedEdges(n.id);
        this.undoStack.push(preDrag);
        if (this.undoStack.length > 50) this.undoStack.shift();
        this.redoStack = [];
        this.opts.onHistoryChange?.({ canUndo: true, canRedo: false });
        this._resizeCanvas();
        this.opts.onChange?.();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  _startEdgeDrag(ev, fromNode) {
    ev.stopPropagation();
    ev.preventDefault();
    const temp = svgEl('path', {
      fill: 'none', stroke: '#3b82f6', 'stroke-width': 2, 'stroke-dasharray': '6 4',
    });
    this.svg.appendChild(temp);

    const onMove = (mv) => {
      const p = this._svgPoint(mv.clientX, mv.clientY);
      const x1 = fromNode.x + BOX_W, y1 = fromNode.y + BOX_H / 2;
      temp.setAttribute('d', `M ${x1} ${y1} L ${p.x} ${p.y}`);
    };
    const onUp = (up) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      temp.remove();
      const p = this._svgPoint(up.clientX, up.clientY);
      const target = this._nodeAt(p.x, p.y, fromNode.id);
      if (!target) return;
      this._tryAddEdge(fromNode.id, target.id);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  _tryAddEdge(from, to) {
    if (from === to) return;
    if (this.edges.some((e) => e.from === from && e.to === to)) return;
    const ids = [...this.nodes.keys()];
    if (hasCycle(ids, [...this.edges, { from, to }])) {
      this.opts.errorMessage?.('この先行関係を追加すると循環してしまうため追加できません');
      return;
    }
    this._recordHistory();
    this.edges.push({ from, to });
    this._renderAll();
    this.opts.onChange?.();
  }

  // ---- 右クリックメニュー ----

  _showContextMenu(ev, sel) {
    this._closeContextMenu();
    this._setSelected(sel);
    const items = [];
    if (sel.type === 'node') {
      const n = this.nodes.get(sel.id);
      if (n?.job_id != null) {
        items.push({ label: '共有ジョブを編集', action: () => this.opts.onNodeDblClick?.(n.job_id) });
      }
      items.push({ label: '配置を削除', danger: true, action: () => this.removeSelected() });
    } else if (sel.type === 'edge') {
      items.push({ label: '先行関係を削除', danger: true, action: () => this.removeSelected() });
    }
    if (items.length === 0) return;

    const menu = document.createElement('div');
    menu.className = 'graph-context-menu';
    menu.innerHTML = items.map((it, i) => `<button type="button" data-i="${i}"${it.danger ? ' class="danger"' : ''}>${it.label}</button>`).join('');
    menu.style.left = `${ev.clientX}px`;
    menu.style.top = `${ev.clientY}px`;
    document.body.appendChild(menu);
    menu.querySelectorAll('button').forEach((b, i) => b.addEventListener('click', () => {
      items[i].action();
      this._closeContextMenu();
    }));

    this._ctxMenu = menu;
    this._ctxCloser = (e) => { if (!menu.contains(e.target)) this._closeContextMenu(); };
    this._ctxEscCloser = (e) => { if (e.key === 'Escape') this._closeContextMenu(); };
    setTimeout(() => {
      document.addEventListener('pointerdown', this._ctxCloser);
      document.addEventListener('keydown', this._ctxEscCloser);
    }, 0);
  }

  _closeContextMenu() {
    if (this._ctxMenu) { this._ctxMenu.remove(); this._ctxMenu = null; }
    if (this._ctxCloser) { document.removeEventListener('pointerdown', this._ctxCloser); this._ctxCloser = null; }
    if (this._ctxEscCloser) { document.removeEventListener('keydown', this._ctxEscCloser); this._ctxEscCloser = null; }
  }
}

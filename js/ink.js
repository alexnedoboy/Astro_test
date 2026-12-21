// ── Рукописные пометки поверх карты (Лаборатория, настройка labInk) ──────────
// Карандаш рисует, палец — как раньше (тапы/подсказки): отдельного режима нет.
// Мышью рисуется, только когда инструмент «взведён» кнопкой панели (для десктопа).
//
// Штрих хранится не в пикселях, а в полярных координатах viewBox карты:
// [угол°, радиус]. Зодиак зафиксирован (0° Овна всегда на месте), поэтому угол —
// это эклиптическая долгота с постоянным сдвигом, а viewBox (740×740) от размера
// экрана не зависит. Слои:
//   natal   — пометки натала в геометрии одиночной карты. В биколесе (транзиты,
//             прогрессии, дирекции, соляр-наложение) натал ужат во внутренний круг —
//             радиус пересчитывается кусочно-линейно (inner 0..196 → 0..128,
//             кольцо глифов 196..260 → 128..196), кольцо знаков не трогается.
//   moment  — штрих по внешнему кольцу биколеса или по одиночной карте не-натала
//             (прогрессии/соляр отдельно): привязан к режиму+виду+дню момента
//             и виден только на этот день.
//   syn:*   — синастрия: свой слой на каждый вид (A/Б/биколесо/композит/Дэвисон).
// Хранение — localStorage, ключ по кейсу (прототип; синхронизации пока нет).

const NS = 'http://www.w3.org/2000/svg';
const CX = 370, CY = 370;
const R_IN = 196, R_ZIN = 260, BW_IN = 128, BW_DIV = 196;
const LS_PREFIX = 'ink:';
const COLORS = ['#d9363e', '#2a5bd7', '#1f9d55', '#f2b705'];
const TOOLS = {
  pencil: { w: 2.6, opacity: 1 },
  marker: { w: 15,  opacity: 0.32 },
};

let host = null, getCtx = null, enabled = false;
let tool = 'pencil', color = COLORS[0], armed = false;   // armed — мышь тоже рисует
let visible = true;
let cache = { key: null, strokes: [] };
const undoStack = [];   // { key, op: 'add'|'del', strokes }
let drag = null;        // текущий штрих
let penActiveUntil = 0; // защита от ладони: касания пальцем во время пера игнорируются
let toolbar = null;

// ── Геометрия ────────────────────────────────────────────────────────────────
const toPolar = (x, y) => {
  const dx = x - CX, dy = y - CY;
  return [Math.round(((Math.atan2(dy, dx) * 180 / Math.PI) + 360) % 360 * 10) / 10,
          Math.round(Math.hypot(dx, dy) * 10) / 10];
};
const fromPolar = (a, r) => {
  const t = a * Math.PI / 180;
  return [CX + r * Math.cos(t), CY + r * Math.sin(t)];
};
// одиночная → биколесо (натальная часть)
const rSingleToBw = r => r <= R_IN ? r * BW_IN / R_IN
  : r <= R_ZIN ? BW_IN + (r - R_IN) * (BW_DIV - BW_IN) / (R_ZIN - R_IN) : r;
const rBwToSingle = r => r <= BW_IN ? r * R_IN / BW_IN
  : r <= BW_DIV ? R_IN + (r - BW_IN) * (R_ZIN - R_IN) / (BW_DIV - BW_IN) : r;
const inOuterBand = r => r > BW_DIV && r < R_ZIN;

// Рамер — Дуглас — Пекер: штрих в сотни байт, а не килобайты
function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1];
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
  let max = 0, idx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    // замкнутый штрих (обвод кружком): концы совпадают — меряем расстояние до точки
    const d = len < 1e-6 ? Math.hypot(pts[i][0] - ax, pts[i][1] - ay)
      : Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / len;
    if (d > max) { max = d; idx = i; }
  }
  if (max <= eps) return [pts[0], pts[pts.length - 1]];
  return simplify(pts.slice(0, idx + 1), eps).slice(0, -1).concat(simplify(pts.slice(idx), eps));
}

// Сглаженный путь: квадратичные кривые через середины отрезков
function pathD(xy) {
  if (!xy.length) return '';
  if (xy.length === 1) { const [x, y] = xy[0]; return `M${x} ${y}l0.01 0`; }
  let d = `M${xy[0][0].toFixed(1)} ${xy[0][1].toFixed(1)}`;
  for (let i = 1; i < xy.length - 1; i++) {
    const [x, y] = xy[i], [nx, ny] = xy[i + 1];
    d += `Q${x.toFixed(1)} ${y.toFixed(1)} ${((x + nx) / 2).toFixed(1)} ${((y + ny) / 2).toFixed(1)}`;
  }
  const [lx, ly] = xy[xy.length - 1];
  return d + `L${lx.toFixed(1)} ${ly.toFixed(1)}`;
}

// ── Хранение ─────────────────────────────────────────────────────────────────
function load(key) {
  if (cache.key === key) return cache.strokes;
  let strokes = [];
  try { strokes = JSON.parse(localStorage.getItem(LS_PREFIX + key) || '[]'); } catch {}
  cache = { key, strokes: Array.isArray(strokes) ? strokes : [] };
  return cache.strokes;
}
function save(key, strokes) {
  cache = { key, strokes };
  try {
    if (strokes.length) localStorage.setItem(LS_PREFIX + key, JSON.stringify(strokes));
    else localStorage.removeItem(LS_PREFIX + key);
  } catch {}
}

// Какие штрихи видны в текущем виде и как их радиус перевести в экран
function visibleStrokes(ctx) {
  // одиночная не-натальная карта (прогрессии/соляр отдельно): натала на экране нет —
  // натальные пометки не показываем, только свои (к моменту)
  return load(ctx.caseKey).filter(s => s.layer === ctx.natalLayer
    ? ctx.layout !== 'other' : s.layer === 'moment' ? s.moment === ctx.momentKey : false);
}
const screenR = (s, ctx) =>
  (s.layer === 'natal' && ctx.layout === 'biwheel') ? rSingleToBw : (r => r);

// ── Рендер ───────────────────────────────────────────────────────────────────
function svgEl() { return host?.querySelector(':scope > svg') || null; }

function strokeNode(s, rMap) {
  const t = TOOLS[s.tool] || TOOLS.pencil;
  const xy = s.pts.map(([a, r]) => fromPolar(a, rMap(r)));
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', pathD(xy));
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', s.color);
  p.setAttribute('stroke-width', (s.w ?? t.w).toFixed(2));
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  if (t.opacity < 1) { p.setAttribute('stroke-opacity', t.opacity); p.style.mixBlendMode = 'multiply'; }
  return p;
}

function redraw() {
  const svg = svgEl();
  if (!svg) return;
  svg.querySelector(':scope > g.ink-layer')?.remove();
  const ctx = enabled && visible ? getCtx?.() : null;
  if (!ctx) return;
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', 'ink-layer');
  g.setAttribute('pointer-events', 'none');
  for (const s of visibleStrokes(ctx)) g.appendChild(strokeNode(s, screenR(s, ctx)));
  svg.appendChild(g);
  syncToolbar();
}

// ── Ввод ─────────────────────────────────────────────────────────────────────
function svgPoint(svg, e) {
  const m = svg.getScreenCTM();
  if (!m) return null;
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
  return [p.x, p.y];
}

const isEraser = e => tool === 'eraser' || (e.pointerType === 'pen' && (e.buttons & 32));
const drawsWith = e => e.pointerType === 'pen' || (e.pointerType === 'mouse' && armed && e.button === 0);

function onDown(e) {
  if (!enabled) return;
  if (e.pointerType === 'touch' && performance.now() < penActiveUntil) {
    e.preventDefault(); e.stopPropagation(); return;   // ладонь
  }
  if (!drawsWith(e)) return;
  const svg = svgEl(), ctx = getCtx?.();
  if (!svg || !ctx) return;
  e.preventDefault(); e.stopPropagation();
  if (!visible) { visible = true; redraw(); }
  try { host.setPointerCapture(e.pointerId); } catch {}
  const pt = svgPoint(svg, e);
  if (!pt) return;
  if (e.pointerType === 'pen') penActiveUntil = performance.now() + 600;
  if (isEraser(e)) {
    drag = { erase: true, id: e.pointerId, ctx, removed: [] };
    eraseAt(pt);
    return;
  }
  const live = strokeNode({ pts: [], color, tool }, r => r);
  drag = { id: e.pointerId, ctx, xy: [pt], pressure: [e.pressure || 0.5], node: live };
  let g = svg.querySelector(':scope > g.ink-layer');
  if (!g) { redraw(); g = svg.querySelector(':scope > g.ink-layer'); }
  g?.appendChild(live);
}

function onMove(e) {
  if (!drag || e.pointerId !== drag.id) return;
  e.preventDefault();
  if (e.pointerType === 'pen') penActiveUntil = performance.now() + 600;
  const co = e.getCoalescedEvents?.();
  const evs = co?.length ? co : [e];
  const svg = svgEl();
  if (!svg) return;
  for (const ce of evs) {
    const pt = svgPoint(svg, ce);
    if (!pt) continue;
    if (drag.erase) { eraseAt(pt); continue; }
    drag.xy.push(pt);
    drag.pressure.push(ce.pressure || 0.5);
  }
  if (!drag.erase) drag.node.setAttribute('d', pathD(drag.xy));
}

function onUp(e) {
  if (!drag || e.pointerId !== drag.id) return;
  e.preventDefault();
  const d = drag; drag = null;
  if (d.erase) {
    if (d.removed.length) undoStack.push({ key: d.ctx.caseKey, op: 'del', strokes: d.removed });
    syncToolbar();
    return;
  }
  const ctx = d.ctx;
  const xy = simplify(d.xy, 0.5);
  let polar = xy.map(([x, y]) => toPolar(x, y));
  // слой: в биколесе штрих по внешнему кольцу (транзит/прогрессия/…) — к моменту
  let layer = ctx.natalLayer;
  if (ctx.natalLayer === 'natal') {
    if (ctx.layout === 'biwheel') {
      const outer = polar.filter(([, r]) => inOuterBand(r)).length;
      if (outer / polar.length > 0.25) layer = 'moment';
      else polar = polar.map(([a, r]) => [a, Math.round(rBwToSingle(r) * 10) / 10]);
    } else if (ctx.layout === 'other') layer = 'moment';
  }
  // нажим чуть меняет толщину карандаша (весь штрих — одной толщиной)
  const avgP = d.pressure.reduce((s, v) => s + v, 0) / d.pressure.length;
  const w = tool === 'pencil' ? TOOLS.pencil.w * (0.6 + avgP * 0.9) : TOOLS[tool].w;
  const s = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
              layer, tool, color, w: Math.round(w * 100) / 100, pts: polar };
  if (layer === 'moment') s.moment = ctx.momentKey;
  const strokes = load(ctx.caseKey).concat(s);
  save(ctx.caseKey, strokes);
  undoStack.push({ key: ctx.caseKey, op: 'add', strokes: [s] });
  redraw();
}

function eraseAt([x, y]) {
  const ctx = drag.ctx;
  const all = load(ctx.caseKey);
  const hit = visibleStrokes(ctx).filter(s => {
    const rMap = screenR(s, ctx), tol = 8 + (s.w || 2) / 2;
    const xy = s.pts.map(([a, r]) => fromPolar(a, rMap(r)));
    for (let i = 0; i < xy.length; i++) {
      const [ax, ay] = xy[i], [bx, by] = xy[Math.min(i + 1, xy.length - 1)];
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
      if (Math.hypot(x - ax - t * dx, y - ay - t * dy) < tol) return true;
    }
    return false;
  });
  if (!hit.length) return;
  const ids = new Set(hit.map(s => s.id));
  drag.removed.push(...hit);
  save(ctx.caseKey, all.filter(s => !ids.has(s.id)));
  redraw();
}

// ── Панель инструментов ──────────────────────────────────────────────────────
function undo() {
  const ctx = getCtx?.();
  if (!ctx) return;
  for (let i = undoStack.length - 1; i >= 0; i--) {
    const u = undoStack[i];
    if (u.key !== ctx.caseKey) continue;
    undoStack.splice(i, 1);
    const all = load(u.key);
    if (u.op === 'add') {
      const ids = new Set(u.strokes.map(s => s.id));
      save(u.key, all.filter(s => !ids.has(s.id)));
    } else save(u.key, all.concat(u.strokes));
    redraw();
    return;
  }
}

function clearView(confirmText) {
  const ctx = getCtx?.();
  if (!ctx) return;
  const vis = visibleStrokes(ctx);
  if (!vis.length || !confirm(confirmText)) return;
  const ids = new Set(vis.map(s => s.id));
  save(ctx.caseKey, load(ctx.caseKey).filter(s => !ids.has(s.id)));
  undoStack.push({ key: ctx.caseKey, op: 'del', strokes: vis });
  redraw();
}

function buildToolbar(tr) {
  const bar = document.createElement('div');
  bar.id = 'ink-toolbar';
  const btn = (act, label, titleKey) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.ink = act; b.innerHTML = label;
    b.title = tr(titleKey);
    return b;
  };
  bar.append(
    btn('pencil', '✎', 'inkPencil'),
    btn('marker', '<span class="ink-marker-ico"></span>', 'inkMarker'),
    btn('eraser', '⌫', 'inkEraser'),
    btn('color', '<span class="ink-color-dot"></span>', 'inkColor'),
    btn('undo', '↶', 'inkUndo'),
    btn('eye', '◉', 'inkToggle'),
    btn('clear', '✕', 'inkClear'),
  );
  bar.addEventListener('pointerdown', e => e.stopPropagation());
  bar.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    const act = b.dataset.ink;
    if (act === 'pencil' || act === 'marker' || act === 'eraser') {
      // повторный клик по активному инструменту снимает «взвод» мыши
      if (tool === act && armed) armed = false;
      else { tool = act; armed = true; }
      if (act === 'marker' && color === COLORS[0]) color = COLORS[3];
      if (act === 'pencil' && color === COLORS[3]) color = COLORS[0];
    } else if (act === 'color') {
      color = COLORS[(COLORS.indexOf(color) + 1) % COLORS.length];
    } else if (act === 'undo') undo();
    else if (act === 'eye') { visible = !visible; redraw(); }
    else if (act === 'clear') clearView(tr('inkClearConfirm'));
    syncToolbar();
  });
  return bar;
}

function syncToolbar() {
  if (!toolbar) return;
  for (const b of toolbar.querySelectorAll('[data-ink]')) {
    const a = b.dataset.ink;
    if (a === 'pencil' || a === 'marker' || a === 'eraser') {
      b.classList.toggle('active', tool === a);
      b.classList.toggle('armed', tool === a && armed);
    }
  }
  toolbar.querySelector('.ink-color-dot').style.background = color;
  toolbar.querySelector('[data-ink="eye"]').classList.toggle('off', !visible);
  const ctx = enabled ? getCtx?.() : null;
  const has = ctx ? visibleStrokes(ctx).length > 0 : false;
  toolbar.querySelector('[data-ink="clear"]').disabled = !has;
  toolbar.querySelector('[data-ink="undo"]').disabled =
    !ctx || !undoStack.some(u => u.key === ctx.caseKey);
}

// ── API ──────────────────────────────────────────────────────────────────────
// hostEl — контейнер, чей единственный ребёнок-SVG пересоздаётся при каждой
// отрисовке карты; toolbarParent — куда поставить панель; getContext() →
// { caseKey, layout: 'single'|'biwheel'|'other', natalLayer, momentKey } | null.
export function initInk({ hostEl, toolbarParent, getContext, tr }) {
  host = hostEl; getCtx = getContext;
  // каждая перерисовка карты заменяет SVG — вернуть слой в новый
  new MutationObserver(() => { if (enabled) redraw(); }).observe(host, { childList: true });
  host.addEventListener('pointerdown', onDown, { capture: true });
  host.addEventListener('pointermove', onMove, { capture: true });
  host.addEventListener('pointerup', onUp, { capture: true });
  host.addEventListener('pointercancel', onUp, { capture: true });
  // долгое касание пером не должно открывать меню/лупу
  host.addEventListener('contextmenu', e => { if (enabled && performance.now() < penActiveUntil) e.preventDefault(); });
  toolbar = buildToolbar(tr);
  toolbarParent.appendChild(toolbar);
}

export function setInkEnabled(v) {
  enabled = !!v;
  document.body.classList.toggle('lab-ink', enabled);
  if (!enabled) { armed = false; drag = null; }
  redraw();   // выключено — redraw только снимет слой
}

export const refreshInk = () => { if (enabled) redraw(); };

// ── Рукописные пометки поверх карты и таймлайна (Лаборатория, настройка labInk) ──
// Карандаш рисует, палец — как раньше (тапы, подсказки, прокрутка): отдельного
// режима нет. Мышью рисуется, только когда инструмент «взведён» кнопкой панели.
//
// Поверхности (surface) — карта и натальный таймлайн. Обе пересобирают свой SVG
// целиком при каждой отрисовке, поэтому слой пометок вставляется заново
// (MutationObserver на неподвижном контейнере), а штрих хранится не в пикселях,
// а в «смысловых» координатах поверхности:
//
// Карта — полярные координаты viewBox [угол°, радиус]. Зодиак зафиксирован
// (0° Овна всегда на месте), поэтому угол — эклиптическая долгота с постоянным
// сдвигом, а viewBox (740×740) от размера экрана не зависит. Слои:
//   natal   — пометки натала в геометрии одиночной карты. В биколесе натал ужат во
//             внутренний круг — радиус пересчитывается кусочно-линейно (inner
//             0..196 → 0..128, кольцо глифов 196..260 → 128..196), кольцо знаков —
//             как есть. На одиночной не-натальной карте натальных пометок нет.
//   moment  — штрих по внешнему кольцу биколеса или по одиночной не-натальной
//             карте: привязан к режиму+виду+дню момента.
//   syn:*   — синастрия: свой слой на каждый вид.
//
// Таймлайн — точка [JD, индекс секции, доля высоты секции]: x = дата, y = строка
// (транзитная строка натальной планеты, её раскрытая быстрая часть, секции
// прогрессий/дирекций/неба). Секции и масштаб даёт сам renderTimeline (svg.__ink),
// поэтому смена масштаба, ширины окна, раскрытие строк и прокрутка штрих не сдвигают.
// Строка скрыта — скрыт и штрих. На масштабе намного мельче того, где рисовали,
// штрих превращается в метку-прямоугольник на его датах (кружок, нарисованный
// на 1Y, на 10Y сжался бы в чёрточку).
//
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
const TL_MARK_RATIO = 0.3;   // масштаб мельче исходного в столько раз → метка вместо штриха

let enabled = false;
let tool = 'pencil', color = COLORS[0], armed = false;   // armed — мышь тоже рисует
let visible = true;
let cache = { key: null, strokes: [] };
const undoStack = [];   // { key, op: 'add'|'del', strokes }
let drag = null;        // текущий штрих
let penActiveUntil = 0; // защита от ладони: касания пальцем во время пера игнорируются
let toolbar = null, trFn = s => s;
const surfaces = [];

// ── Геометрия карты ──────────────────────────────────────────────────────────
const round1 = v => Math.round(v * 10) / 10;
const toPolar = (x, y) => {
  const dx = x - CX, dy = y - CY;
  return [round1(((Math.atan2(dy, dx) * 180 / Math.PI) + 360) % 360), round1(Math.hypot(dx, dy))];
};
const fromPolar = (a, r) => {
  const t = a * Math.PI / 180;
  return [CX + r * Math.cos(t), CY + r * Math.sin(t)];
};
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
const surfOf = s => s.surface || 'chart';

// ── Поверхность «карта» ──────────────────────────────────────────────────────
const chartSurface = {
  name: 'chart',
  svg() { return this.host?.querySelector(':scope > svg') || null; },
  visible(s, ctx) {
    // одиночная не-натальная карта (прогрессии/соляр отдельно): натала на экране нет
    return s.layer === ctx.natalLayer ? ctx.layout !== 'other'
      : s.layer === 'moment' ? s.moment === ctx.momentKey : false;
  },
  // → массив отрезков в координатах svg
  segments(s, ctx) {
    const rMap = (s.layer === 'natal' && ctx.layout === 'biwheel') ? rSingleToBw : (r => r);
    return [s.pts.map(([a, r]) => fromPolar(a, rMap(r)))];
  },
  encode(xy, ctx) {
    let polar = xy.map(([x, y]) => toPolar(x, y));
    // слой: в биколесе штрих по внешнему кольцу (транзит/прогрессия/…) — к моменту
    let layer = ctx.natalLayer;
    if (ctx.natalLayer === 'natal') {
      if (ctx.layout === 'biwheel') {
        const outer = polar.filter(([, r]) => inOuterBand(r)).length;
        if (outer / polar.length > 0.25) layer = 'moment';
        else polar = polar.map(([a, r]) => [a, round1(rBwToSingle(r))]);
      } else if (ctx.layout === 'other') layer = 'moment';
    }
    const s = { layer, pts: polar };
    if (layer === 'moment') s.moment = ctx.momentKey;
    return s;
  },
};

// ── Поверхность «таймлайн» ───────────────────────────────────────────────────
// ctx.geom = { jdStart, ppd (px/день), secs: { key: {y, h} } }
function tlSecAt(geom, y) {
  for (const [k, sec] of Object.entries(geom.secs))
    if (y >= sec.y && y < sec.y + sec.h) return k;
  return null;
}
const tlSurface = {
  name: 'tl',
  svg() { return this.host?.querySelector('#tl-svg-right') || null; },
  visible(s) { return true; },
  segments(s, ctx) {
    const g = ctx.geom, segs = [];
    let cur = [];
    for (const [jd, si, f] of s.pts) {
      const sec = g.secs[s.secs[si]];
      if (!sec) { if (cur.length) segs.push(cur); cur = []; continue; }
      cur.push([(jd - g.jdStart) * g.ppd, sec.y + f * sec.h]);
    }
    if (cur.length) segs.push(cur);
    return segs;
  },
  // масштаб сильно мельче исходного → прямоугольная метка на датах штриха
  asMark(s, ctx) { return ctx.geom.ppd / (s.ppd || ctx.geom.ppd) < TL_MARK_RATIO; },
  encode(xy, ctx) {
    const g = ctx.geom, secs = [], pts = [];
    for (const [x, y] of xy) {
      const k = tlSecAt(g, y);
      if (!k) continue;
      let si = secs.indexOf(k);
      if (si < 0) { secs.push(k); si = secs.length - 1; }
      const sec = g.secs[k];
      pts.push([Math.round((g.jdStart + x / g.ppd) * 100) / 100, si,
                Math.round((y - sec.y) / sec.h * 1000) / 1000]);
    }
    if (!pts.length) return null;
    return { surface: 'tl', layer: 'tl', ppd: Math.round(g.ppd * 1e4) / 1e4, secs, pts };
  },
};

// ── Рендер ───────────────────────────────────────────────────────────────────
function styleStroke(p, s) {
  const t = TOOLS[s.tool] || TOOLS.pencil;
  p.setAttribute('stroke', s.color);
  p.setAttribute('stroke-width', (s.w ?? t.w).toFixed(2));
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  if (t.opacity < 1) { p.setAttribute('stroke-opacity', t.opacity); p.style.mixBlendMode = 'multiply'; }
}

function strokeNodes(surf, s, ctx) {
  const segs = surf.segments(s, ctx).filter(sg => sg.length);
  if (!segs.length) return [];
  if (surf.asMark?.(s, ctx)) {
    const all = segs.flat();
    const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
    let x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
    if (x2 - x1 < 8) { const c = (x1 + x2) / 2; x1 = c - 4; x2 = c + 4; }
    if (y2 - y1 < 8) { const c = (y1 + y2) / 2; y1 = c - 4; y2 = c + 4; }
    const r = document.createElementNS(NS, 'rect');
    Object.entries({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, rx: 3,
      fill: s.color, 'fill-opacity': 0.18, stroke: s.color, 'stroke-width': 1.5 })
      .forEach(([k, v]) => r.setAttribute(k, v));
    return [r];
  }
  return segs.map(sg => {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', pathD(sg));
    p.setAttribute('fill', 'none');
    styleStroke(p, s);
    return p;
  });
}

function visibleOn(surf, ctx) {
  return load(ctx.caseKey).filter(s => surfOf(s) === surf.name && surf.visible(s, ctx));
}

function redrawSurface(surf) {
  const svg = surf.svg();
  if (!svg) return;
  svg.querySelector(':scope > g.ink-layer')?.remove();
  const ctx = enabled && visible ? surf.getCtx() : null;
  if (!ctx) return;
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', 'ink-layer');
  g.setAttribute('pointer-events', 'none');
  for (const s of visibleOn(surf, ctx)) for (const n of strokeNodes(surf, s, ctx)) g.appendChild(n);
  svg.appendChild(g);
}

function redraw() {
  for (const s of surfaces) redrawSurface(s);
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

// клик, который браузер сам досылает после штриха, не должен нажать полосу/планету
function swallowNextClick() {
  const stop = ev => { ev.stopPropagation(); ev.preventDefault(); };
  window.addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 120);
}

// ── Прокрутка пальцем на поверхности со своей прокруткой (таймлайн) ──────────
// Safari на iPad отдаёт жест пера браузерной прокрутке и обрывает штрих
// (pointercancel через пару пикселей). Поэтому там, где есть скролл, браузерная
// прокрутка выключена (touch-action: none, styles.css), а палец двигает
// прокручиваемые контейнеры сам — с инерцией, как нативно.
let pan = null, panRaf = 0;
function scrollerFor(el, stopAt, axis) {
  for (let n = el; n && n !== stopAt.parentElement; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (axis === 'x' && /(auto|scroll)/.test(cs.overflowX) && n.scrollWidth > n.clientWidth) return n;
    if (axis === 'y' && /(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight) return n;
  }
  return null;
}
function panStart(surf, e) {
  cancelAnimationFrame(panRaf);
  pan = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), vx: 0, vy: 0, moved: 0,
          sx: scrollerFor(e.target, surf.host, 'x'), sy: scrollerFor(e.target, surf.host, 'y') };
}
function panMove(e) {
  const now = performance.now(), dt = Math.max(now - pan.t, 1);
  const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
  if (pan.sx) pan.sx.scrollLeft -= dx;
  if (pan.sy) pan.sy.scrollTop -= dy;
  pan.vx = 0.8 * (dx / dt) + 0.2 * pan.vx;
  pan.vy = 0.8 * (dy / dt) + 0.2 * pan.vy;
  pan.moved += Math.abs(dx) + Math.abs(dy);
  pan.x = e.clientX; pan.y = e.clientY; pan.t = now;
}
function panEnd() {
  const p = pan; pan = null;
  if (p.moved > 8) swallowNextClick();   // протащили — это не тап по полосе
  if (performance.now() - p.t > 80) return;   // остановили палец перед отпусканием
  let { vx, vy } = p, last = performance.now();
  const step = now => {
    const dt = now - last; last = now;
    if (p.sx) p.sx.scrollLeft -= vx * dt;
    if (p.sy) p.sy.scrollTop -= vy * dt;
    const k = Math.pow(0.995, dt);   // затухание
    vx *= k; vy *= k;
    if (Math.abs(vx) + Math.abs(vy) > 0.02) panRaf = requestAnimationFrame(step);
  };
  panRaf = requestAnimationFrame(step);
}

function onDown(surf, e) {
  if (!enabled) return;
  if (e.pointerType === 'touch' && performance.now() < penActiveUntil) {
    e.preventDefault(); e.stopPropagation(); return;   // ладонь
  }
  if (surf.pan && e.pointerType === 'touch') {
    if (!pan) panStart(surf, e);   // второй палец не перехватывает прокрутку
    return;                        // тап пальцем проходит дальше как обычно
  }
  cancelAnimationFrame(panRaf);
  if (!drawsWith(e)) return;
  const svg = surf.svg(), ctx = surf.getCtx();
  if (!svg || !ctx || !svg.contains(e.target)) return;
  e.preventDefault(); e.stopPropagation();
  if (!visible) { visible = true; redraw(); }
  try { surf.host.setPointerCapture(e.pointerId); } catch {}
  const pt = svgPoint(svg, e);
  if (!pt) return;
  if (e.pointerType === 'pen') penActiveUntil = performance.now() + 600;
  if (isEraser(e)) {
    drag = { surf, erase: true, id: e.pointerId, ctx, svg, removed: [], moved: false };
    eraseAt(pt);
    return;
  }
  const live = document.createElementNS(NS, 'path');
  live.setAttribute('fill', 'none');
  styleStroke(live, { tool, color });
  drag = { surf, id: e.pointerId, ctx, svg, xy: [pt], pressure: [e.pressure || 0.5], node: live };
  let g = svg.querySelector(':scope > g.ink-layer');
  if (!g) { redrawSurface(surf); g = svg.querySelector(':scope > g.ink-layer'); }
  g?.appendChild(live);
}

function onMove(e) {
  if (pan && e.pointerId === pan.id) { e.preventDefault(); panMove(e); return; }
  if (!drag || e.pointerId !== drag.id) return;
  e.preventDefault();
  if (e.pointerType === 'pen') penActiveUntil = performance.now() + 600;
  const co = e.getCoalescedEvents?.();
  const evs = co?.length ? co : [e];
  for (const ce of evs) {
    const pt = svgPoint(drag.svg, ce);
    if (!pt) continue;
    if (drag.erase) { eraseAt(pt); continue; }
    drag.xy.push(pt);
    drag.pressure.push(ce.pressure || 0.5);
  }
  if (!drag.erase) drag.node.setAttribute('d', pathD(drag.xy));
}

function onUp(e) {
  if (pan && e.pointerId === pan.id) { panEnd(); return; }
  if (!drag || e.pointerId !== drag.id) return;
  e.preventDefault();
  const d = drag; drag = null;
  if (d.erase) {
    if (d.removed.length) { undoStack.push({ key: d.ctx.caseKey, op: 'del', strokes: d.removed }); swallowNextClick(); }
    syncToolbar();
    return;
  }
  // касание без движения — это тап (перейти на дату, открыть подсказку), а не штрих
  const xs = d.xy.map(p => p[0]), ys = d.xy.map(p => p[1]);
  const m = d.svg.getScreenCTM()?.a || 1;
  if ((Math.max(...xs) - Math.min(...xs)) * m < 5 && (Math.max(...ys) - Math.min(...ys)) * m < 5) {
    d.node.remove();
    return;
  }
  swallowNextClick();
  const enc = d.surf.encode(simplify(d.xy, 0.5), d.ctx);
  if (!enc) { d.node.remove(); return; }
  // нажим чуть меняет толщину карандаша (весь штрих — одной толщиной)
  const avgP = d.pressure.reduce((s, v) => s + v, 0) / d.pressure.length;
  const w = tool === 'pencil' ? TOOLS.pencil.w * (0.6 + avgP * 0.9) : TOOLS[tool].w;
  const s = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
              tool, color, w: Math.round(w * 100) / 100, ...enc };
  save(d.ctx.caseKey, load(d.ctx.caseKey).concat(s));
  undoStack.push({ key: d.ctx.caseKey, op: 'add', strokes: [s] });
  redrawSurface(d.surf);
  syncToolbar();
}

function eraseAt([x, y]) {
  const { surf, ctx } = drag;
  const hit = visibleOn(surf, ctx).filter(s => {
    const tol = 8 + (s.w || 2) / 2;
    return surf.segments(s, ctx).some(xy => {
      for (let i = 0; i < xy.length; i++) {
        const [ax, ay] = xy[i], [bx, by] = xy[Math.min(i + 1, xy.length - 1)];
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        if (Math.hypot(x - ax - t * dx, y - ay - t * dy) < tol) return true;
      }
      return false;
    });
  });
  if (!hit.length) return;
  const ids = new Set(hit.map(s => s.id));
  drag.removed.push(...hit);
  save(ctx.caseKey, load(ctx.caseKey).filter(s => !ids.has(s.id)));
  redrawSurface(surf);
}

// ── Панель инструментов ──────────────────────────────────────────────────────
const anyCtx = () => { for (const s of surfaces) { const c = s.getCtx(); if (c) return c; } return null; };

function undo() {
  const ctx = anyCtx();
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

// всё видимое сейчас: на карте (этот вид) и на таймлайне
function visibleAll() {
  const out = [];
  for (const surf of surfaces) { const c = surf.getCtx(); if (c) out.push(...visibleOn(surf, c)); }
  return out;
}

function clearVisible() {
  const ctx = anyCtx();
  const vis = visibleAll();
  if (!ctx || !vis.length || !confirm(trFn('inkClearConfirm'))) return;
  const ids = new Set(vis.map(s => s.id));
  save(ctx.caseKey, load(ctx.caseKey).filter(s => !ids.has(s.id)));
  undoStack.push({ key: ctx.caseKey, op: 'del', strokes: vis });
  redraw();
}

function buildToolbar() {
  const bar = document.createElement('div');
  bar.id = 'ink-toolbar';
  const btn = (act, label, titleKey) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.ink = act; b.innerHTML = label;
    b.title = trFn(titleKey);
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
    else if (act === 'clear') clearVisible();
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
  const ctx = enabled ? anyCtx() : null;
  toolbar.querySelector('[data-ink="clear"]').disabled = !ctx || !visibleAll().length;
  toolbar.querySelector('[data-ink="undo"]').disabled =
    !ctx || !undoStack.some(u => u.key === ctx.caseKey);
}

// ── API ──────────────────────────────────────────────────────────────────────
function attach(surf, hostEl, getContext, { pan: withPan = false } = {}) {
  surf.host = hostEl; surf.getCtx = () => getContext() || null;
  surf.pan = withPan;
  surfaces.push(surf);
  // каждая перерисовка заменяет SVG — вернуть слой в новый
  new MutationObserver(() => { if (enabled) { redrawSurface(surf); syncToolbar(); } })
    .observe(hostEl, { childList: true });
  hostEl.addEventListener('pointerdown', e => onDown(surf, e), { capture: true });
  hostEl.addEventListener('pointermove', onMove, { capture: true });
  hostEl.addEventListener('pointerup', onUp, { capture: true });
  hostEl.addEventListener('pointercancel', onUp, { capture: true });
  // iPad Safari: перо по умолчанию прокручивает страницу — гасим только касания
  // стилуса (touchType 'stylus'), палец прокручивает как прежде
  hostEl.addEventListener('touchstart', e => {
    if (enabled && [...e.changedTouches].some(t => t.touchType === 'stylus')) e.preventDefault();
  }, { passive: false, capture: true });
  hostEl.addEventListener('touchmove', e => {
    if (enabled && drag && [...e.changedTouches].some(t => t.touchType === 'stylus')) e.preventDefault();
  }, { passive: false, capture: true });
  // долгое касание пером не должно открывать меню/лупу
  hostEl.addEventListener('contextmenu', e => { if (enabled && performance.now() < penActiveUntil) e.preventDefault(); });
}

// chartHost — контейнер, чей единственный ребёнок-SVG пересоздаётся при каждой
// отрисовке карты; getContext() → { caseKey, layout: 'single'|'biwheel'|'other',
// natalLayer, momentKey } | null. tlHost — контейнер таймлайна (#tl-svg-right
// внутри), getTlContext() → { caseKey, geom } | null.
export function initInk({ hostEl, toolbarParent, getContext, tlHostEl, getTlContext, tr }) {
  trFn = tr || trFn;
  attach(chartSurface, hostEl, getContext);
  if (tlHostEl && getTlContext) attach(tlSurface, tlHostEl, getTlContext, { pan: true });
  toolbar = buildToolbar();
  toolbarParent.appendChild(toolbar);
}

export function setInkEnabled(v) {
  enabled = !!v;
  document.body.classList.toggle('lab-ink', enabled);
  if (!enabled) { armed = false; drag = null; }
  redraw();   // выключено — redraw только снимет слои
}

export const refreshInk = () => { if (enabled) redraw(); };

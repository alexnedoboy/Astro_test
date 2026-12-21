// js/timeline-calc.js — расчёты таймлайна (фаза 1+ распила).
// Чистые вычисления без DOM: транзитные периоды (медленные и быстрые),
// возвращения, события прогрессий и дирекций, раскладка дорожек (computeTlLayout).
// Разделяемое состояние (swe, tlYearScale, expandedRows, hiddenTPlants,
// moonBandCollapsed) читается из леджера js/state.js. Оркестрация и рендер
// (computeAndRenderTimeline, renderTimeline) остаются в index.html.

import { PLANETS, SIGNS, ROMAN, COLORS, T_ASPECTS, TL,
         SLOW_IDS, FAST_IDS, TL_ANGLE_ID, getTransitOrb } from './constants.js?v=8';
import { safeCalcUt, findHouse, angDiff } from './astro-core.js?v=1';
import { getSetting } from './settings.js?v=3';

// Профиль орбисов транзитов (тот же словарь, что в index.html для натала)
const ORB_PROFILES = { tight: 0.75, std: 1, wide: 1.25 };
function transitOrbFactor() { return ORB_PROFILES[getSetting('orbProfileTransit')] ?? 1; }

// Псевдо-аспект «возвращение» (☌ к собственной натальной позиции)
const RETURN_ASP = { angle: 0, color: '#cc7700', symbol: '↩', type: 'return' };

function computeProgressedEvents(natalPlanets, cusps, birthJD, jdStart, jdEnd) {
  if (!birthJD) return [];
  const flags = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const DAYS  = Math.ceil(jdEnd - jdStart) + 2;

  // Precompute progressed longitudes for every real-time day
  const progLons = new Map();
  for (const p of PLANETS) progLons.set(p.id, new Float64Array(DAYS));
  for (let i = 0; i < DAYS; i++) {
    const ageInYears   = (jdStart + i - birthJD) / 365.25;
    const progressedJD = birthJD + ageInYears;
    for (const p of PLANETS) {
      if (!progLons.has(p.id)) continue;
      const r = safeCalcUt(progressedJD, p.id, flags);
      if (!r) { progLons.delete(p.id); continue; }   // тело недоступно на эту эпоху (Хирон < 1800)
      progLons.get(p.id)[i] = ((r[0] % 360) + 360) % 360;
    }
  }

  const events = []; // { planetId, type, jd, exactJD, label, color }
  const plById = new Map(PLANETS.map(p => [p.id, p]));

  // Extrapolate the true exact date when the minimum is at the window boundary.
  // orbFn(i) returns the orb in degrees at day i.
  // bestI is the index with minimum orb found in the scan.
  const orbExact = (orbFn, bestI) => {
    if (bestI >= DAYS - 2) {
      // Orb still decreasing at end → exact date is after window
      const d1 = orbFn(DAYS - 2), d2 = orbFn(DAYS - 1);
      const rate = d2 - d1; // negative = decreasing
      if (rate < -1e-9) return jdStart + (DAYS - 1) + d2 / (-rate);
    } else if (bestI <= 1) {
      // Orb was decreasing before window → exact date is before window
      const d0 = orbFn(0), d1 = orbFn(1);
      const rate = d1 - d0; // positive = now increasing = was exact before window
      if (rate > 1e-9) return jdStart - d0 / rate;
    }
    return jdStart + bestI; // minimum inside window — no extrapolation needed
  };

  // 1. Sign changes — all planets; label: plGlyph + → + signGlyph
  for (const p of PLANETS) {
    const lons = progLons.get(p.id);
    if (!lons) continue;
    for (let i = 1; i < DAYS; i++) {
      if (Math.floor(lons[i-1] / 30) !== Math.floor(lons[i] / 30)) {
        const newSign = Math.floor(lons[i] / 30);
        events.push({ planetId: p.id, type: 'sign', jd: jdStart + i,
          label: p.glyph + '→' + SIGNS[newSign], color: '#777' });
      }
    }
  }

  // 2. House changes — all planets; label: plGlyph + → + romanNumeral
  //    (космограмма — натал без домов: секция пропускается)
  if (cusps) for (const p of PLANETS) {
    const lons = progLons.get(p.id);
    if (!lons) continue;
    for (let i = 1; i < DAYS; i++) {
      const h0 = findHouse(lons[i-1], cusps);
      const h1 = findHouse(lons[i],   cusps);
      if (h0 !== h1) {
        events.push({ planetId: p.id, type: 'house', jd: jdStart + i,
          label: p.glyph + '→' + ROMAN[h1-1], color: '#2244bb' });
      }
    }
  }

  // 3. Exact aspects — Sun, Mercury, Venus, Mars only (Moon excluded)
  // State-machine scan: shows bar whenever orb < limit, even if exact date is outside window.
  // Orb: 2° if Sun (id=0) or Moon (id=1) is involved, else 1°
  const PROG_ASPECTS = [
    { angle: 0,   color: '#2244bb', symbol: '☌' },
    { angle: 60,  color: COLORS.tlSoft, symbol: '✶' },
    { angle: 90,  color: COLORS.tlHard, symbol: '□' },
    { angle: 120, color: COLORS.tlSoft, symbol: '△' },
    { angle: 180, color: COLORS.tlHard, symbol: '☍' },
  ];
  for (const pid of [0, 2, 3, 4]) {
    const pl   = plById.get(pid);
    const lons = progLons.get(pid);
    for (const na of natalPlanets) {
      const progOrb = (pid === 0 || na.id === 0 || na.id === 1) ? 2.0 : 1.0;
      for (const asp of PROG_ASPECTS) {
        let inPeriod = false, iS = 0, bestI = 0, bestD = Infinity;
        const flushPN = iE => {
          const exactJD = orbExact(j => Math.abs(angDiff(lons[j], na.longitude) - asp.angle), bestI);
          events.push({ planetId: pid, type: 'aspect', jd: jdStart + bestI, exactJD,
            startJD: jdStart + iS, endJD: jdStart + iE,
            label: pl.glyph + asp.symbol + na.glyph, color: asp.color });
          inPeriod = false; bestI = 0; bestD = Infinity;
        };
        for (let i = 0; i < DAYS; i++) {
          const d = Math.abs(angDiff(lons[i], na.longitude) - asp.angle);
          if (d < progOrb) {
            if (!inPeriod) { inPeriod = true; iS = i; }
            if (d < bestD) { bestD = d; bestI = i; }
          } else if (inPeriod) { flushPN(i - 1); }
        }
        if (inPeriod) flushPN(DAYS - 1);
      }
    }
  }

  // 4. Progressed → progressed aspects (at least one planet id ≤ 4 = fast)
  // Same state-machine: bar shown as soon as orb < 1°, even if exact date is outside window.
  const PROG_ORB_PP = 1.0;
  for (let pi = 0; pi < PLANETS.length; pi++) {
    for (let pj = pi + 1; pj < PLANETS.length; pj++) {
      const p1 = PLANETS[pi], p2 = PLANETS[pj];
      // Moon is handled separately in the moon band — exclude from here entirely
      if (p1.id === 1 || p2.id === 1) continue;
      // At least one must be a fast non-Moon planet (Sun/Mercury/Venus/Mars)
      const FAST_NO_MOON = [0, 2, 3, 4];
      if (!FAST_NO_MOON.includes(p1.id) && !FAST_NO_MOON.includes(p2.id)) continue;
      const l1 = progLons.get(p1.id), l2 = progLons.get(p2.id);
      if (!l1 || !l2) continue;
      for (const asp of PROG_ASPECTS) {
        let inPeriod = false, iS = 0, bestI = 0, bestD = Infinity;
        const flushPP = iE => {
          const exactJD = orbExact(j => Math.abs(angDiff(l1[j], l2[j]) - asp.angle), bestI);
          events.push({ type: 'aspect', jd: jdStart + bestI, exactJD,
            startJD: jdStart + iS, endJD: jdStart + iE,
            label: 'p' + p1.glyph + asp.symbol + 'p' + p2.glyph, color: asp.color });
          inPeriod = false; bestI = 0; bestD = Infinity;
        };
        for (let i = 0; i < DAYS; i++) {
          const d = Math.abs(angDiff(l1[i], l2[i]) - asp.angle);
          if (d < PROG_ORB_PP) {
            if (!inPeriod) { inPeriod = true; iS = i; }
            if (d < bestD) { bestD = d; bestI = i; }
          } else if (inPeriod) { flushPP(i - 1); }
        }
        if (inPeriod) flushPP(DAYS - 1);
      }
    }
  }

  // 5. Progressed Moon → natal planets + progressed planets (Moon band, orb 1°)
  const moonLons = progLons.get(1);
  if (moonLons) {
    // 5a. Moon → natal
    for (const na of natalPlanets) {
      for (const asp of PROG_ASPECTS) {
        let inPeriod = false, iS = 0, bestI = 0, bestD = Infinity;
        const flushMoon = iE => {
          const exactJD = orbExact(j => Math.abs(angDiff(moonLons[j], na.longitude) - asp.angle), bestI);
          events.push({ type: 'moon_aspect', jd: jdStart + bestI, exactJD,
            startJD: jdStart + iS, endJD: jdStart + iE,
            label: '☽\uFE0E' + asp.symbol + na.glyph, color: asp.color });
          inPeriod = false; bestI = 0; bestD = Infinity;
        };
        for (let i = 0; i < DAYS; i++) {
          const d = Math.abs(angDiff(moonLons[i], na.longitude) - asp.angle);
          if (d < 1.0) {
            if (!inPeriod) { inPeriod = true; iS = i; }
            if (d < bestD) { bestD = d; bestI = i; }
          } else if (inPeriod) { flushMoon(i - 1); }
        }
        if (inPeriod) flushMoon(DAYS - 1);
      }
    }

    // 5b. Moon → progressed planets (skip Moon↔Moon)
    for (const p2 of PLANETS) {
      if (p2.id === 1) continue; // skip self
      const l2 = progLons.get(p2.id);
      if (!l2) continue;
      for (const asp of PROG_ASPECTS) {
        let inPeriod = false, iS = 0, bestI = 0, bestD = Infinity;
        const flushMoonP = iE => {
          const exactJD = orbExact(j => Math.abs(angDiff(moonLons[j], l2[j]) - asp.angle), bestI);
          events.push({ type: 'moon_aspect', jd: jdStart + bestI, exactJD,
            startJD: jdStart + iS, endJD: jdStart + iE,
            label: 'p☽\uFE0E' + asp.symbol + 'p' + p2.glyph, color: asp.color });
          inPeriod = false; bestI = 0; bestD = Infinity;
        };
        for (let i = 0; i < DAYS; i++) {
          const d = Math.abs(angDiff(moonLons[i], l2[i]) - asp.angle);
          if (d < 1.0) {
            if (!inPeriod) { inPeriod = true; iS = i; }
            if (d < bestD) { bestD = d; bestI = i; }
          } else if (inPeriod) { flushMoonP(i - 1); }
        }
        if (inPeriod) flushMoonP(DAYS - 1);
      }
    }

  }

  // 6. Progressed Moon / Sun phases — every 45°; label: ☽ phaseSymbol ☉
  const moonL = progLons.get(1);
  const sunL  = progLons.get(0);
  const PHASES = [
    { angle:   0, symbol: '☌', color: '#2244bb' },
    { angle:  45, symbol: '∠', color: '#997700' },
    { angle:  90, symbol: '□', color: COLORS.tlHard },
    { angle: 135, symbol: '∠', color: '#997700' },
    { angle: 180, symbol: '☍', color: COLORS.tlHard },
    { angle: 225, symbol: '∠', color: '#997700' },
    { angle: 270, symbol: '□', color: COLORS.tlHard },
    { angle: 315, symbol: '∠', color: '#997700' },
  ];
  for (const ph of PHASES) {
    for (let i = 1; i < DAYS - 1; i++) {
      const elong = j => ((moonL[j] - sunL[j]) % 360 + 360) % 360;
      const dist  = (e, a) => { const d = Math.abs(e - a); return Math.min(d, 360 - d); };
      const d0 = dist(elong(i-1), ph.angle);
      const d1 = dist(elong(i),   ph.angle);
      const d2 = dist(elong(i+1), ph.angle);
      if (d1 < d0 && d1 < d2 && d1 < 0.6) {
        events.push({ planetId: 1, type: 'phase', jd: jdStart + i,
          label: '☽\uFE0E' + ph.symbol + '☉\uFE0E', color: ph.color });
      }
    }
  }

  return events;
}

function computeDirectionEvents(natalPlanets, natalCusps, birthJD, jdStart, jdEnd) {
  if (!birthJD || !natalCusps) return [];
  const DAYS   = Math.ceil(jdEnd - jdStart) + 2;
  const plById = new Map(PLANETS.map(p => [p.id, p]));

  const arcAt  = i => (jdStart + i - birthJD) / 365.25;
  const dirLon = (natalLon, i) => ((natalLon + arcAt(i)) % 360 + 360) % 360;

  const events = [];

  const DIR_ASP = [
    { angle: 0,   color: '#2244bb', symbol: '☌\uFE0E' },
    { angle: 60,  color: COLORS.tlSoft, symbol: '✶' },
    { angle: 90,  color: COLORS.tlHard, symbol: '□' },
    { angle: 120, color: COLORS.tlSoft, symbol: '△' },
    { angle: 180, color: COLORS.tlHard, symbol: '☍\uFE0E' },
  ];

  // 1. Aspects: all directed planets → all natal planets
  for (const dirPl of PLANETS) {
    const natalDirLon = natalPlanets.find(p => p.id === dirPl.id)?.longitude;
    if (natalDirLon == null) continue;
    for (const na of natalPlanets) {
      const natPl = plById.get(na.id);
      if (!natPl) continue;
      const orbLimit = (dirPl.id === 0 || dirPl.id === 1 || na.id === 0 || na.id === 1) ? 2.0 : 1.0;
      for (const asp of DIR_ASP) {
        for (let i = 1; i < DAYS - 1; i++) {
          const orb = j => Math.abs(angDiff(dirLon(natalDirLon, j), na.longitude) - asp.angle);
          const d0 = orb(i-1), d1 = orb(i), d2 = orb(i+1);
          if (d1 < d0 && d1 < d2 && d1 < orbLimit) {
            events.push({ type: 'dir_aspect', jd: jdStart + i,
              label: dirPl.glyph + asp.symbol + natPl.glyph, color: asp.color });
          }
        }
      }
    }
  }

  // 2. Sign changes of directed planets
  for (const p of PLANETS) {
    const natalLon = natalPlanets.find(pl => pl.id === p.id)?.longitude;
    if (natalLon == null) continue;
    for (let i = 1; i < DAYS; i++) {
      const s0 = Math.floor(dirLon(natalLon, i-1) / 30);
      const s1 = Math.floor(dirLon(natalLon, i)   / 30);
      if (s0 !== s1)
        events.push({ type: 'dir_sign', jd: jdStart + i,
          label: p.glyph + '→' + SIGNS[s1 % 12], color: '#777' });
    }
  }

  // 3. Sign changes of directed cusps — emit pairs (1/7, 2/8, … 6/12) as one event
  for (let ci = 0; ci < 6; ci++) {
    const natalCusp = natalCusps[ci];
    for (let i = 1; i < DAYS; i++) {
      const s0 = Math.floor(dirLon(natalCusp, i-1) / 30);
      const s1 = Math.floor(dirLon(natalCusp, i)   / 30);
      if (s0 !== s1) {
        const s1opp = (s1 + 6) % 12;
        events.push({ type: 'dir_cusp_sign', jd: jdStart + i,
          label: ROMAN[ci] + '/' + ROMAN[ci+6] + '→' + SIGNS[s1 % 12] + SIGNS[s1opp], color: '#555' });
      }
    }
  }

  // 4. Directed cusps ☌ natal planets
  for (let ci = 0; ci < 12; ci++) {
    const natalCusp = natalCusps[ci];
    for (const na of natalPlanets) {
      const natPl = plById.get(na.id);
      if (!natPl) continue;
      const orbLimit = (na.id === 0 || na.id === 1) ? 2.0 : 1.0;
      for (let i = 1; i < DAYS - 1; i++) {
        const orb = j => Math.abs(angDiff(dirLon(natalCusp, j), na.longitude));
        const d0 = orb(i-1), d1 = orb(i), d2 = orb(i+1);
        if (d1 < d0 && d1 < d2 && d1 < orbLimit)
          events.push({ type: 'dir_cusp_planet', jd: jdStart + i,
            label: ROMAN[ci] + '☌\uFE0E' + natPl.glyph, color: '#2244bb' });
      }
    }
  }

  // 5. Directed planets ☌ natal cusps
  for (const dirPl of PLANETS) {
    const natalDirLon = natalPlanets.find(p => p.id === dirPl.id)?.longitude;
    if (natalDirLon == null) continue;
    const orbLimit = (dirPl.id === 0 || dirPl.id === 1) ? 2.0 : 1.0;
    for (let ci = 0; ci < 12; ci++) {
      const natCusp = natalCusps[ci];
      for (let i = 1; i < DAYS - 1; i++) {
        const orb = j => Math.abs(angDiff(dirLon(natalDirLon, j), natCusp));
        const d0 = orb(i-1), d1 = orb(i), d2 = orb(i+1);
        if (d1 < d0 && d1 < d2 && d1 < orbLimit)
          events.push({ type: 'dir_planet_cusp', jd: jdStart + i,
            label: dirPl.glyph + '☌\uFE0E' + ROMAN[ci], color: '#8833bb' });
      }
    }
  }

  return events;
}

// opts.sourceIds / opts.aspectAngles — необязательное сужение расчёта (виджет
// «Ассистент»: запрос про один транзит не должен считать все восемь медленных).
// Пусто/не задано — прежнее поведение таймлайна.
// Орбис «почти аспекта»: транзит без точного касания показывается на таймлайне
// (бледной полосой), если планета подошла ближе этого и развернулась.
const NEAR_MISS_ORB = 1;

function computeTransits(natalPlanets, jdWindowStart, jdWindowEnd, angleTargets = [], opts = {}) {
  const now     = new Date();
  const jdToday = swe.julday(now.getUTCFullYear(), now.getUTCMonth() + 1,
    now.getUTCDate(), now.getUTCHours() + now.getUTCMinutes() / 60);
  const jdStart = jdWindowStart ?? jdToday - 182;
  const jdEnd   = jdWindowEnd   ?? jdToday + 183;
  const flags   = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const DAYS    = Math.ceil(jdEnd - jdStart) + 2;

  // Mars is timeline-worthy only against angular cusps (fast elsewhere)
  // Тела, недоступные на эту эпоху (Хирон < 1800), отбрасываем целиком.
  const baseIds = angleTargets.length ? [...SLOW_IDS, 4] : SLOW_IDS;
  const transitIds = (opts.sourceIds ? baseIds.filter(id => opts.sourceIds.includes(id)) : baseIds)
    .filter(id => safeCalcUt(jdStart, id, flags));

  // Precompute slow planet longitudes for every day
  const slowLons = {};
  for (const id of transitIds) {
    slowLons[id] = new Float64Array(DAYS);
    for (let i = 0; i < DAYS; i++) {
      const r = safeCalcUt(jdStart + i, id, flags);
      slowLons[id][i] = r ? (((r[0] % 360) + 360) % 360) : slowLons[id][i - 1] ?? 0;
    }
  }

  // Find retrograde/direct station days between two exact aspect dates
  const stationsBetween = (lons, jd1, jd2) => {
    const d1 = Math.max(1, Math.round(jd1 - jdStart));
    const d2 = Math.min(DAYS - 2, Math.round(jd2 - jdStart));
    const result = [];
    for (let d = d1 + 1; d < d2; d++) {
      const sp = ((lons[d]   - lons[d-1] + 540) % 360) - 180;
      const sn = ((lons[d+1] - lons[d]   + 540) % 360) - 180;
      if (sp !== 0 && sn !== 0 && sp * sn < 0)
        result.push({ jd: jdStart + d, type: sn > 0 ? 'D' : 'R' });
    }
    return result;
  };

  const periods = [];

  for (const id of transitIds) {
    const tPlanet  = PLANETS.find(p => p.id === id);
    const lons     = slowLons[id];
    const orbLimit = getTransitOrb(id) * transitOrbFactor();
    const targets  = id === 4 ? angleTargets : [...natalPlanets, ...angleTargets];

    for (const na of targets) {
      // Angular cusps and Node / Lilith (transiting OR natal) → only conjunctions
      let aspects = (na.isAngle || id === 10 || id === 12 || na.id === 10 || na.id === 12)
        ? T_ASPECTS.filter(a => a.angle === 0)
        : T_ASPECTS;
      if (opts.aspectAngles) aspects = aspects.filter(a => opts.aspectAngles.includes(a.angle));
      for (const asp of aspects) {
        let inPeriod = false, pStart = 0;
        let prevDiff = Infinity, wasDecreasing = false;
        let curMinDay = -1, curMinDiff = Infinity;
        let localMinima = [];   // { day, diff } collected within current period

        const closePeriod = (endIdx) => {
          // flush last pending local minimum
          if (wasDecreasing && curMinDay >= 0)
            localMinima.push({ day: curMinDay, diff: curMinDiff });
          const exactJDs = refineExactAspects(localMinima, id, na.longitude, asp.angle, jdStart, flags);
          // Станции R/D внутри многократного транзита (≥2 точных касаний): разворот
          // транзитной планеты в орбисе — сам по себе событийная точка. Берём весь период,
          // не только промежутки между точностями: разворот после последнего касания,
          // ещё в орбисе, тоже значим.
          const stations = exactJDs.length > 1
            ? stationsBetween(lons, jdStart + pStart - 1, jdStart + endIdx + 1) : [];
          // Несостоявшийся аспект: медленная планета развернулась (станция) в пределах
          // NEAR_MISS_ORB, не дойдя до точности. Минимум у края окна не считается —
          // там точность может быть просто за окном.
          let nearMiss = null;
          if (!exactJDs.length && SLOW_IDS.includes(id)) {
            for (const m of localMinima)
              if (m.day > 0 && m.day < DAYS - 1 && m.diff <= NEAR_MISS_ORB
                  && (!nearMiss || m.diff < nearMiss.orb))
                nearMiss = { jd: jdStart + m.day, orb: m.diff };
          }
          periods.push({ tPlanet, na, asp,
            startJD: jdStart + pStart, endJD: jdStart + endIdx, exactJDs, stations,
            ...(nearMiss && { nearMiss }) });
          inPeriod = false; prevDiff = Infinity; wasDecreasing = false;
          curMinDay = -1; curMinDiff = Infinity; localMinima = [];
        };

        for (let i = 0; i < DAYS; i++) {
          const diff = Math.abs(angDiff(lons[i], na.longitude) - asp.angle);
          if (diff <= orbLimit) {
            if (!inPeriod) {
              inPeriod = true; pStart = i;
              prevDiff = diff; wasDecreasing = false;
              curMinDay = i; curMinDiff = diff;
            } else {
              if (diff < prevDiff) {
                wasDecreasing = true;
                curMinDay = i; curMinDiff = diff;
              } else if (diff > prevDiff + 0.005 && wasDecreasing) {
                // local minimum was at curMinDay
                localMinima.push({ day: curMinDay, diff: curMinDiff });
                wasDecreasing = false;
              }
              prevDiff = diff;
            }
          } else if (inPeriod) {
            closePeriod(i - 1);
          }
        }
        if (inPeriod) closePeriod(DAYS - 1);
      }
    }
  }

  return { periods, jdStart, jdEnd, jdToday };
}

// ── «Небо»: общий фон таймлайна ───────────────────────────────────────────────
// Ретроградность ☿♀♂ с теневыми периодами и затмения — мунданные события, одни для
// всех; на таймлайне это фон для личных транзитов. Затмение «касается» натала,
// если натальная точка на его оси (☌ или ☍ точке затмения) в пределах ECL_ORB.
const SKY_RETRO_IDS = [2, 3, 4];
const ECL_ORB = 3;

function computeSkyBackground(jdWindowStart, jdWindowEnd, natalPoints = []) {
  const flags = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  // Запас по краям: у Марса тень + ретро + тень ≈ 7 месяцев.
  const PAD = 220;
  const j0 = jdWindowStart - PAD;
  const N  = Math.ceil(jdWindowEnd - jdWindowStart) + 2 * PAD;
  const signOf = lon => Math.floor((((lon % 360) + 360) % 360) / 30);

  const retros = [];
  for (const pid of SKY_RETRO_IDS) {
    const U = new Float64Array(N), V = new Float64Array(N);   // развёрнутая долгота, скорость
    for (let i = 0; i < N; i++) {
      const r = safeCalcUt(j0 + i, pid, flags);
      if (!r) return { retros: [], eclipses: [] };
      let lon = r[0];
      if (i) { const prev = U[i - 1]; lon += Math.round((prev - lon) / 360) * 360; }
      U[i] = lon; V[i] = r[3];
    }
    // точка смены знака скорости между i-1 и i (линейная интерполяция)
    const cross = i => (i - 1) + V[i - 1] / (V[i - 1] - V[i]);
    const at = t => { const i = Math.floor(t), f = t - i; return U[i] + (U[Math.min(i + 1, N - 1)] - U[i]) * f; };
    let iR = -1;
    for (let i = 1; i < N; i++) {
      if (V[i - 1] > 0 && V[i] <= 0) iR = i;
      else if (V[i - 1] < 0 && V[i] >= 0 && iR > 0) {
        const tR = cross(iR), tD = cross(i);
        const lonR = at(tR), lonD = at(tD);
        // Тень до: с момента, когда планета впервые проходит градус будущей станции D.
        let tS = null;
        for (let k = iR; k > 0; k--)
          if (U[k - 1] <= lonD) { tS = (k - 1) + (lonD - U[k - 1]) / (U[k] - U[k - 1]); break; }
        // Тень после: пока не выйдет за градус станции R.
        let tE = null;
        for (let k = i; k < N; k++)
          if (U[k] >= lonR) { tE = (k - 1) + (lonR - U[k - 1]) / (U[k] - U[k - 1]); break; }
        iR = -1;
        if (tS == null || tE == null) continue;
        const rec = { pid,
          rStart: j0 + tR, rEnd: j0 + tD, shStart: j0 + tS, shEnd: j0 + tE,
          lonR: ((lonR % 360) + 360) % 360, lonD: ((lonD % 360) + 360) % 360,
          signR: signOf(lonR), signD: signOf(lonD) };
        if (rec.shEnd >= jdWindowStart && rec.shStart <= jdWindowEnd) retros.push(rec);
      }
    }
  }

  const eclipses = [];
  const hitsOf = lon => {
    const hits = [];
    for (const np of natalPoints) {
      const d = angDiff(lon, np.longitude);
      if (d <= ECL_ORB) hits.push({ ...np, asp: 0, orb: d });
      else if (180 - d <= ECL_ORB) hits.push({ ...np, asp: 180, orb: 180 - d });
    }
    return hits.sort((a, b) => a.orb - b.orb);
  };
  const scan = (kind, find, typeOf) => {
    let t = jdWindowStart;
    for (let guard = 0; guard < 200; guard++) {
      const r = find(t);
      if (!r || !r.tret?.[0] || r.tret[0] > jdWindowEnd) break;
      const jd = r.tret[0];
      const sun = safeCalcUt(jd, 0, flags);
      if (sun) {
        const lon = kind === 'solar' ? sun[0] : (sun[0] + 180) % 360;
        eclipses.push({ kind, type: typeOf(r.retFlag), jd, lon, hits: hitsOf(lon) });
      }
      t = jd + 20;
    }
  };
  const ECL = { TOTAL: 4, ANNULAR: 8, PARTIAL: 16, HYBRID: 32, PENUMBRAL: 64 };
  scan('solar', t => swe.sol_eclipse_when_glob(t, 2, 0, 0),
    f => f & ECL.HYBRID ? 'hybrid' : f & ECL.TOTAL ? 'total' : f & ECL.ANNULAR ? 'annular' : 'partial');
  scan('lunar', t => swe.lun_eclipse_when(t, 2, 0, 0),
    f => f & ECL.TOTAL ? 'total' : f & ECL.PARTIAL ? 'partial' : 'penumbral');
  eclipses.sort((a, b) => a.jd - b.jd);

  return { retros, eclipses };
}

// Refine each daily local minimum to sub-day precision and filter non-perfecting aspects.
// Returns array of Julian Dates where the aspect truly perfects (diff < EXACT_THRESH).
function refineExactAspects(localMinima, planetId, natalLon, aspAngle, jdStart, flags) {
  const EXACT_THRESH = 0.1;  // 6 arc-minutes — aspect must reach within this to be "exact"
  // Pre-filter: daily step is 1 day; Jupiter moves ~0.3°/day so the daily minimum can
  // be up to ~0.15° away from the true closest approach. Use 0.5° as a loose gate so we
  // always run the hourly refinement scan for anything that got close, and rely on the
  // post-scan EXACT_THRESH check to reject truly non-perfecting aspects.
  const REFINE_GATE = 0.5;
  const exactJDs = [];
  for (const { day, diff } of localMinima) {
    if (diff > REFINE_GATE) continue;  // too far even after hourly refinement
    // Hourly scan ±1 day around the minimum to find true closest approach
    const jdCenter = jdStart + day;
    let minD = Infinity, minJD = jdCenter;
    for (let h = -24; h <= 24; h++) {
      const jd  = jdCenter + h / 24;
      const r   = swe.calc_ut(jd, planetId, flags);
      const lon = ((r[0] % 360) + 360) % 360;
      const d   = Math.abs(angDiff(lon, natalLon) - aspAngle);
      if (d < minD) { minD = d; minJD = jd; }
    }
    if (minD < EXACT_THRESH) exactJDs.push(minJD);
  }
  return exactJDs;
}

// Compute transits of fast planets (Sun/Mercury/Venus/Mars) to one natal planet.
// Uses same algorithm as computeTransits but for FAST_IDS and a single natal planet.
function computeFastTransits(natalPlanet, jdStart, jdEnd) {
  const flags  = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const DAYS   = Math.ceil(jdEnd - jdStart) + 2;
  const periods = [];

  // Node/Lilith natal → conjunctions only; otherwise all T_ASPECTS
  const aspects = (natalPlanet.id === 10 || natalPlanet.id === 12)
    ? T_ASPECTS.filter(a => a.angle === 0)
    : T_ASPECTS;

  for (const id of FAST_IDS) {
    const tPlanet  = PLANETS.find(p => p.id === id);
    const orbLimit = getTransitOrb(id) * transitOrbFactor();
    const lons     = new Float64Array(DAYS);
    for (let i = 0; i < DAYS; i++) {
      const r = swe.calc_ut(jdStart + i, id, flags);
      lons[i] = ((r[0] % 360) + 360) % 360;
    }

    for (const asp of aspects) {
      let inPeriod = false, pStart = 0;
      let prevDiff = Infinity, wasDecreasing = false;
      let curMinDay = -1, curMinDiff = Infinity;
      let localMinima = [];

      const closePeriod = (endIdx) => {
        if (wasDecreasing && curMinDay >= 0)
          localMinima.push({ day: curMinDay, diff: curMinDiff });
        const exactJDs = refineExactAspects(localMinima, id, natalPlanet.longitude, asp.angle, jdStart, flags);
        periods.push({ tPlanet, na: natalPlanet, asp,
          startJD: jdStart + pStart, endJD: jdStart + endIdx, exactJDs });
        inPeriod = false; prevDiff = Infinity; wasDecreasing = false;
        curMinDay = -1; curMinDiff = Infinity; localMinima = [];
      };

      for (let i = 0; i < DAYS; i++) {
        const diff = Math.abs(angDiff(lons[i], natalPlanet.longitude) - asp.angle);
        if (diff <= orbLimit) {
          if (!inPeriod) {
            inPeriod = true; pStart = i;
            prevDiff = diff; wasDecreasing = false;
            curMinDay = i; curMinDiff = diff;
          } else {
            if (diff < prevDiff) {
              wasDecreasing = true; curMinDay = i; curMinDiff = diff;
            } else if (diff > prevDiff + 0.005 && wasDecreasing) {
              localMinima.push({ day: curMinDay, diff: curMinDiff });
              wasDecreasing = false;
            }
            prevDiff = diff;
          }
        } else if (inPeriod) {
          closePeriod(i - 1);
        }
      }
      if (inPeriod) closePeriod(DAYS - 1);
    }
  }
  return periods;
}

function computeReturnPeriods(natalPlanets, jdStart, jdEnd) {
  const flags  = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const DAYS   = Math.ceil(jdEnd - jdStart) + 2;
  const ORB    = 1.0;
  const periods = [];

  for (const id of FAST_IDS) {
    const natalPl = natalPlanets.find(p => p.id === id);
    if (!natalPl) continue;
    const tPlanet = PLANETS.find(p => p.id === id);
    const lons    = new Float64Array(DAYS);
    for (let i = 0; i < DAYS; i++) {
      const r = swe.calc_ut(jdStart + i, id, flags);
      lons[i] = ((r[0] % 360) + 360) % 360;
    }

    let inPeriod = false, pStart = 0;
    let prevDiff = Infinity, wasDecreasing = false;
    let curMinDay = -1, curMinDiff = Infinity;
    let localMinima = [];

    const closePeriod = endIdx => {
      if (wasDecreasing && curMinDay >= 0)
        localMinima.push({ day: curMinDay, diff: curMinDiff });
      if (localMinima.length) {
        // Fast planets move ~1°/day so daily minimum may be 0.3-0.7° — too large for
        // refineExactAspects (EXACT_THRESH=0.1°). Use our own hourly scan instead.
        const best = localMinima.reduce((a, b) => a.diff < b.diff ? a : b);
        let minD = Infinity, minJD = jdStart + best.day;
        for (let h = -24; h <= 24; h++) {
          const jd  = jdStart + best.day + h / 24;
          const r   = swe.calc_ut(jd, id, flags);
          const lon = ((r[0] % 360) + 360) % 360;
          const d   = Math.abs(angDiff(lon, natalPl.longitude));
          if (d < minD) { minD = d; minJD = jd; }
        }
        if (minD < 0.5) // planet genuinely returns to within 0.5° of natal
          periods.push({ tPlanet, na: natalPl, asp: RETURN_ASP,
            startJD: jdStart + pStart, endJD: jdStart + endIdx, exactJDs: [minJD] });
      }
      inPeriod = false; prevDiff = Infinity; wasDecreasing = false;
      curMinDay = -1; curMinDiff = Infinity; localMinima = [];
    };

    for (let i = 0; i < DAYS; i++) {
      const diff = Math.abs(angDiff(lons[i], natalPl.longitude));
      if (diff <= ORB) {
        if (!inPeriod) {
          inPeriod = true; pStart = i;
          prevDiff = diff; wasDecreasing = false;
          curMinDay = i; curMinDiff = diff;
        } else {
          if (diff < prevDiff) { wasDecreasing = true; curMinDay = i; curMinDiff = diff; }
          else if (diff > prevDiff + 0.005 && wasDecreasing) {
            localMinima.push({ day: curMinDay, diff: curMinDiff });
            wasDecreasing = false;
          }
          prevDiff = diff;
        }
      } else if (inPeriod) { closePeriod(i - 1); }
    }
    if (inPeriod) closePeriod(DAYS - 1);
  }
  return periods;
}

// ── computeTlLayout ───────────────────────────────────────────────────────────
// Pure layout computation: distributes periods into rows/lanes and calculates
// section heights. Returns layout data used by renderTimeline.
function computeTlLayout(periods, progEvents, dirEvents, sky = null) {
  const { HDR_H, SUB_H } = TL;

  // ── Filter and group transit periods by natal planet ────────────────────
  const byNatal = {};
  for (const p of periods) {
    if (!p.exactJDs?.length && !p.nearMiss) continue;
    if (hiddenTPlants.has(p.tPlanet.id)) continue;
    if (tlYearScale && p.asp.type === 'return' && [0,2,3,4].includes(p.tPlanet.id)) continue;
    if (tlYearScale && p.na.isAngle && p.tPlanet.id === 4) continue;
    (byNatal[p.na.id] ??= []).push(p);
  }

  // Series-aware bin packing: all periods of same (planet+aspect) stay on same lane,
  // but different series share a lane when their intervals don't overlap.
  const packSeries = (ps, gap = 1) => {
    const seriesMap = new Map();
    for (const p of ps) {
      const key = `${p.tPlanet.id}-${p.asp.angle}`;
      if (!seriesMap.has(key)) seriesMap.set(key, []);
      seriesMap.get(key).push(p);
    }
    const seriesList = [...seriesMap.values()]
      .sort((a, b) => Math.min(...a.map(p => p.startJD)) - Math.min(...b.map(p => p.startJD)));
    // laneIntervals[lane] = [{start, end}, ...]
    const laneIntervals = [];
    for (const seriesPs of seriesList) {
      let placed = false;
      for (let lane = 0; lane < laneIntervals.length; lane++) {
        const hasConflict = seriesPs.some(p =>
          laneIntervals[lane].some(iv => p.startJD <= iv.end + gap && p.endJD >= iv.start - gap)
        );
        if (!hasConflict) {
          for (const p of seriesPs) { p.sub = lane; }
          for (const p of seriesPs) laneIntervals[lane].push({ start: p.startJD, end: p.endJD });
          placed = true;
          break;
        }
      }
      if (!placed) {
        const lane = laneIntervals.length;
        laneIntervals.push(seriesPs.map(p => ({ start: p.startJD, end: p.endJD })));
        for (const p of seriesPs) p.sub = lane;
      }
    }
    return { ps, nSubs: Math.max(laneIntervals.length, 1) };
  };

  // Greedy lane packing: reuse a lane as soon as the previous transit ended + gap days
  const packRows = (ps, gap = 1) => {
    const sorted = [...ps].sort((a, b) => a.startJD - b.startJD);
    const laneEnds = [];
    for (const p of sorted) {
      let placed = false;
      for (let s = 0; s < laneEnds.length; s++) {
        if (p.startJD > laneEnds[s] + gap) { p.sub = s; laneEnds[s] = p.endJD; placed = true; break; }
      }
      if (!placed) { p.sub = laneEnds.length; laneEnds.push(p.endJD); }
    }
    return { ps: sorted, nSubs: Math.max(laneEnds.length, 1) };
  };

  // ── Transit rows (one section per natal planet that has transits) ────────
  // Angular cusp row (As/Ic/Ds/Mc conjunctions) goes last
  const rowSrc = byNatal[TL_ANGLE_ID]?.length
    ? [...PLANETS, { id: TL_ANGLE_ID, glyph: 'As' }]
    : PLANETS;
  const rows = rowSrc
    .filter(pl => byNatal[pl.id]?.length)
    .map(pl => {
      const { ps, nSubs } = packSeries(byNatal[pl.id], tlYearScale ? 7 : 1);
      const slowH = nSubs * SUB_H + 20;
      const isExpanded = pl.id !== TL_ANGLE_ID && expandedRows.has(pl.id);
      let fastPs = [], fastNSubs = 0, fastH = 0;
      if (isExpanded) {
        const cached = fastCache[pl.id];
        if (cached) {
          const fp = packRows(cached);
          fastPs = fp.ps; fastNSubs = fp.nSubs;
          fastH = fastNSubs * SUB_H + 20;
        } else {
          fastH = 22;
        }
      }
      return { pl, natalPl: byNatal[pl.id][0].na,
               ps, nSubs, slowH, fastPs, fastNSubs, fastH, isExpanded,
               h: slowH + fastH };
    });

  // ── Progressed events layout ─────────────────────────────────────────────
  const progAspects  = progEvents.filter(e => e.type === 'aspect');
  const progMoonAsps = progEvents.filter(e => e.type === 'moon_aspect');
  const progPoints   = progEvents.filter(e => e.type !== 'aspect' && e.type !== 'moon_aspect');

  const greedyPack = arr => {
    const sorted = [...arr].sort((a, b) => a.startJD - b.startJD);
    const ends = [];
    for (const p of sorted) {
      let placed = false;
      for (let s = 0; s < ends.length; s++) {
        if (p.startJD > ends[s] + 1) { p.sub = s; ends[s] = p.endJD; placed = true; break; }
      }
      if (!placed) { p.sub = ends.length; ends.push(p.endJD); }
    }
    return sorted.length ? Math.max(...sorted.map(p => p.sub + 1)) : 0;
  };

  const nProgAspSubs     = greedyPack(progAspects);
  const nMoonAspSubs     = greedyPack(progMoonAsps);
  const PROG_ASP_H       = nProgAspSubs > 0 ? nProgAspSubs * SUB_H + 10 : 0;
  const PROG_MOON_FULL_H = nMoonAspSubs > 0 ? nMoonAspSubs * SUB_H + 10 : 0;
  const PROG_MOON_H      = PROG_MOON_FULL_H > 0 ? (moonBandCollapsed ? 16 : PROG_MOON_FULL_H) : 0;
  const PROG_TICK_H      = progPoints.length > 0 ? 28 : 0;
  const PROG_SECTION_H   = PROG_ASP_H + PROG_MOON_H + PROG_TICK_H;
  const DIR_TICK_H       = dirEvents.length > 0 ? 48 : 0;

  // «Небо»: дорожка на каждую из ☿♀♂, у которой в окне есть ретро, + ряд затмений.
  const skyLanes = sky ? SKY_RETRO_IDS.filter(id => sky.retros.some(r => r.pid === id)) : [];
  const SKY_LANE_H = 17, SKY_ECL_H = sky?.eclipses.length ? (tlYearScale ? 16 : 38) : 0;   // на 10Y без подписей
  const SKY_H = (skyLanes.length || SKY_ECL_H) ? skyLanes.length * SKY_LANE_H + SKY_ECL_H + 4 : 0;
  const SKY_Y = HDR_H + PROG_SECTION_H + DIR_TICK_H;

  // Assign y-positions to each transit row
  let y = SKY_Y + SKY_H;
  for (const r of rows) { r.y = y; y += r.h; }
  const TL_H = y + 4;

  return {
    rows, TL_H,
    progAspects, progMoonAsps, progPoints,
    PROG_ASP_H, PROG_MOON_H, PROG_TICK_H, PROG_SECTION_H,
    DIR_TICK_H,
    moonBandY: HDR_H + PROG_ASP_H,
    SKY_Y, SKY_H, SKY_LANE_H, SKY_ECL_H, skyLanes,
  };
}

// ── События натала: транзиты к наталу + ингрессы + станции ────────────────────
// Питает виджет «События» в натальных кейсах (в хораре — свой computeHoraryEvents:
// там события мунданные, в окнах знаков септенера). Окно всегда календарное,
// состав транзитных планет зависит от диапазона: месяц — все (включая Луну),
// год и 2 года — медленные + Марс, 10 лет — только высшие. Луна в месяце и Марс
// в году/2 годах отключаемы (opts.moon / opts.mars) — они дают больше всего строк.
const NAT_EV_IDS = {
  '1M':  PLANETS.map(p => p.id),
  '1Y':  [...SLOW_IDS, 4],
  '2Y':  [...SLOW_IDS, 4],
  '10Y': [7, 8, 9],
};
// Планета, которую переключает чип диапазона (null — переключать нечего)
const NAT_EV_TOGGLE = { '1M': 1, '1Y': 4, '2Y': 4, '10Y': null };
// Шаг сканирования по планете: Луна 2ч, быстрые 12ч, медленные 2 суток.
// Достаточно мелкий, чтобы между отсчётами не пряталось два пересечения.
const natEvStep = id => id === 1 ? 1 / 12 : ([0, 2, 3, 4].includes(id) ? 0.5 : 2);
const NAT_EV_NO_STATION = [0, 1, 10, 12];   // Солнце/Луна не ретроградят, Узел и Лилит — средние
const NAT_EV_NO_STATION_RANGES = ['10Y'];   // на декаде из мунданного оставляем только ингрессы

// Календарное окно вокруг jd0 в локальном времени карты (utcOff — часы).
// Месяц: 1-е … 1-е следующего; год/2 года: 1 января … 1 января; 10 лет — декада.
function natEvWindow(jd0, range, utcOff = 0) {
  const off = (utcOff || 0) / 24;
  const d   = new Date((jd0 + off - 2440587.5) * 86400000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const jdOf = (yy, mm, dd) => Date.UTC(yy, mm, dd) / 86400000 + 2440587.5 - off;
  if (range === '1M')  return { jdStart: jdOf(y, m, 1), jdEnd: jdOf(y, m + 1, 1) };
  if (range === '2Y')  return { jdStart: jdOf(y, 0, 1), jdEnd: jdOf(y + 2, 0, 1) };
  if (range === '10Y') {
    const ds = Math.floor(y / 10) * 10;
    return { jdStart: jdOf(ds, 0, 1), jdEnd: jdOf(ds + 10, 0, 1) };
  }
  return { jdStart: jdOf(y, 0, 1), jdEnd: jdOf(y + 1, 0, 1) };
}

// Возвращает отсортированный массив { jd, kind, label, color?, pos }.
function computeNatalEvents(natalPlanets, cusps, jd0, range, utcOff = 0, opts = {}) {
  const flags = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const { jdStart, jdEnd } = natEvWindow(jd0, range, utcOff);
  const off = NAT_EV_TOGGLE[range];
  const ids = (NAT_EV_IDS[range] ?? NAT_EV_IDS['1Y'])
    .filter(id => id !== off || (off === 1 ? opts.moon !== false : opts.mars !== false));
  const withStations = !NAT_EV_NO_STATION_RANGES.includes(range);

  // Цели: натальные планеты (все аспекты) + куспиды домов (только ☌)
  const targets = [
    ...natalPlanets.map(p => ({ id: p.id, glyph: p.glyph, longitude: p.longitude })),
    ...(cusps || []).map((lon, i) => ({ id: -1, glyph: ROMAN[i], longitude: lon, isCusp: true })),
  ];

  const events = [];
  for (const id of ids) {
    const tp = PLANETS.find(p => p.id === id);
    if (!tp) continue;
    const st = natEvStep(id);
    const n  = Math.ceil((jdEnd - jdStart) / st);
    const jds = new Float64Array(n + 1), lons = new Float64Array(n + 1), spds = new Float64Array(n + 1);
    let ok = true;
    for (let k = 0; k <= n; k++) {
      const jd = Math.min(jdStart + k * st, jdEnd);
      const r  = safeCalcUt(jd, id, flags);
      if (!r) { ok = false; break; }      // тело недоступно на эту эпоху (Хирон < 1800)
      jds[k] = jd; lons[k] = ((r[0] % 360) + 360) % 360; spds[k] = r[3];
    }
    if (!ok) continue;
    const lonAt = jd => { const r = safeCalcUt(jd, id, flags); return r ? (((r[0] % 360) + 360) % 360) : 0; };

    // ингрессы в знак
    for (let k = 1; k <= n; k++) {
      const s0 = Math.floor(lons[k - 1] / 30);
      if (Math.floor(lons[k] / 30) === s0) continue;
      let a = jds[k - 1], b = jds[k];
      for (let q = 0; q < 22; q++) {
        const m = (a + b) / 2;
        if (Math.floor(lonAt(m) / 30) === s0) a = m; else b = m;
      }
      const jd = (a + b) / 2;
      events.push({ jd, kind: 'ingress', pos: null,
        label: `${tp.glyph} → ${SIGNS[Math.floor(lons[k] / 30)]}` });
    }

    // станции R/D — по смене знака скорости
    if (withStations && !NAT_EV_NO_STATION.includes(id)) {
      for (let k = 1; k <= n; k++) {
        const s0 = Math.sign(spds[k - 1]);
        if (!s0 || !spds[k] || Math.sign(spds[k]) === s0) continue;
        let a = jds[k - 1], b = jds[k];
        for (let q = 0; q < 22; q++) {
          const m = (a + b) / 2, r = safeCalcUt(m, id, flags);
          if (!r || Math.sign(r[3]) === s0) a = m; else b = m;
        }
        const jd = (a + b) / 2;
        events.push({ jd, kind: 'station', pos: lonAt(jd),
          label: `${tp.glyph} ${spds[k] < 0 ? 'R' : 'D'}` });
      }
    }

    // точные аспекты к натальным точкам
    for (const t of targets) {
      const aspects = (t.isCusp || id === 10 || id === 12 || t.id === 10 || t.id === 12)
        ? T_ASPECTS.filter(a => a.angle === 0) : T_ASPECTS;
      const L = t.longitude;
      // f-функции: ноль в точном аспекте, непрерывны в его окрестности
      const sepOf = lon => ((lon - L + 540) % 360) - 180;   // 0 = ☌
      for (const asp of aspects) {
        const fOf = asp.angle === 0 ? sepOf
          : asp.angle === 180 ? (lon => ((lon - L + 360) % 360) - 180)
          : (lon => Math.abs(sepOf(lon)) - asp.angle);
        let prev = fOf(lons[0]);
        for (let k = 1; k <= n; k++) {
          const v = fOf(lons[k]);
          if (prev !== 0 && v !== 0 && Math.sign(v) !== Math.sign(prev) && Math.abs(v - prev) < 90) {
            let a = jds[k - 1], b = jds[k], fa = prev;
            for (let q = 0; q < 22; q++) {
              const m = (a + b) / 2, fm = fOf(lonAt(m));
              if (Math.sign(fm) === Math.sign(fa)) { a = m; fa = fm; } else b = m;
            }
            const jd = (a + b) / 2;
            events.push({ jd, kind: 'aspect', color: asp.color, pos: lonAt(jd),
              label: `${tp.glyph} ${asp.symbol} ${t.glyph}` });
          }
          prev = v;
        }
      }
    }
  }

  events.sort((x, y) => x.jd - y.jd);
  return { events, jdStart, jdEnd };
}

/* ── События за большие окна (ассистент, timeline.events) ──────────────────────
   Таймлайновые computeProgressedEvents / computeDirectionEvents сканируют каждые
   реальные сутки — на окне в 1–11 лет это нормально, на всю жизнь — десятки секунд.
   Здесь те же наборы событий, посчитанные по-другому:
     дирекции — аналитически (дуга = возраст в годах, момент события решается формулой);
     прогрессии — шагом по ЭФЕМЕРИДНОМУ времени (сутки эфемерид = год жизни, вся жизнь ≈
     90 суток), момент пересечения — интерполяцией между отсчётами.
   Результат — структурные события { type, jd, planetId?, planet2Id?, natalId?, angle?,
   sign?, house?, cusp?, retro? }; подписи строит потребитель. */

const LIFE_ASPECTS = [0, 60, 90, 120, 180];
const wrap180 = d => ((d % 360) + 540) % 360 - 180;
const norm360 = d => ((d % 360) + 360) % 360;

// Все дуги arc ∈ [a0, a1], при которых (x + arc) ≡ y (mod 360)
function arcsTo(x, y, a0, a1) {
  const out = [];
  // arc = 0 — момент рождения: дирекция совпадает с наталом, это не событие
  for (let arc = norm360(y - x); arc <= a1; arc += 360) if (arc >= a0 && arc > 1e-6) out.push(arc);
  return out;
}

// Символические дирекции 1°/год: те же виды событий, что computeDirectionEvents
function computeDirectionLife(natalPlanets, cusps, birthJD, jdStart, jdEnd) {
  const a0 = Math.max(0, (jdStart - birthJD) / 365.25);
  const a1 = (jdEnd - birthJD) / 365.25;
  if (a1 <= a0) return [];
  const jdOf = arc => birthJD + arc * 365.25;
  const ev = [];
  for (const p of natalPlanets) {
    for (let s = 0; s < 12; s++)
      for (const arc of arcsTo(p.longitude, s * 30, a0, a1))
        ev.push({ type: 'dir_sign', jd: jdOf(arc), planetId: p.id, sign: s });
    for (const q of natalPlanets)
      for (const A of LIFE_ASPECTS) {
        const ys = A === 0 || A === 180 ? [q.longitude + A] : [q.longitude + A, q.longitude - A];
        for (const y of ys)
          for (const arc of arcsTo(p.longitude, y, a0, a1))
            ev.push({ type: 'dir_aspect', jd: jdOf(arc), planetId: p.id, natalId: q.id, angle: A });
      }
    if (cusps) for (let c = 0; c < 12; c++)
      for (const arc of arcsTo(p.longitude, cusps[c], a0, a1))
        ev.push({ type: 'dir_planet_cusp', jd: jdOf(arc), planetId: p.id, cusp: c });
  }
  if (cusps) for (let c = 0; c < 12; c++) {
    // смена знака — парами I/VII … VI/XII, как в таймлайне
    if (c < 6) for (let s = 0; s < 12; s++)
      for (const arc of arcsTo(cusps[c], s * 30, a0, a1))
        ev.push({ type: 'dir_cusp_sign', jd: jdOf(arc), cusp: c, sign: s });
    for (const q of natalPlanets)
      for (const arc of arcsTo(cusps[c], q.longitude, a0, a1))
        ev.push({ type: 'dir_cusp_planet', jd: jdOf(arc), cusp: c, natalId: q.id });
  }
  return ev.sort((x, y) => x.jd - y.jd);
}

// Вторичные прогрессии: те же наборы, что computeProgressedEvents (аспекты к наталу —
// Солнце/Меркурий/Венера/Марс; прогр.↔прогр. — хотя бы одна из них, без Луны;
// Луна — к наталу и к прогрессивным; ингрессии в знаки и дома; фазы через 45°).
function computeProgressedLife(natalPlanets, cusps, birthJD, jdStart, jdEnd) {
  const flags = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const e0 = birthJD + Math.max(0, jdStart - birthJD) / 365.25;
  const e1 = birthJD + (jdEnd - birthJD) / 365.25;
  if (e1 <= e0) return [];
  const STEP = 0.02;                               // ≈ 7 реальных суток; Луна ≈ 0.26° за шаг
  const n = Math.ceil((e1 - e0) / STEP) + 1;
  const tAt = i => Math.min(e0 + i * STEP, e1);
  const realJD = t => birthJD + (t - birthJD) * 365.25;

  const ids = natalPlanets.filter(p => p.id >= 0).map(p => p.id);
  const lon = new Map();
  for (const id of ids) {
    const a = new Float64Array(n);
    let ok = true;
    for (let i = 0; i < n; i++) {
      const r = safeCalcUt(tAt(i), id, flags);
      if (!r) { ok = false; break; }
      a[i] = norm360(r[0]);
    }
    if (ok) lon.set(id, a);
  }
  // Долгота между отсчётами i-1 и i (доля f) — линейно по кратчайшей дуге
  const lerp = (a, i, f) => norm360(a[i - 1] + wrap180(a[i] - a[i - 1]) * f);
  const tFrac = (i, f) => tAt(i - 1) + (tAt(i) - tAt(i - 1)) * f;
  // Доля f ∈ [0,1], где key(f) меняется с key(0) — бисекция без новых вызовов эфемерид
  const bisect = keyAt => {
    const k0 = keyAt(0); let lo = 0, hi = 1;
    for (let q = 0; q < 24; q++) { const m = (lo + hi) / 2; if (keyAt(m) === k0) lo = m; else hi = m; }
    return (lo + hi) / 2;
  };
  // Корень непрерывной g(f) на [0,1] (знак меняется) — бисекция
  const root = g => {
    let lo = 0, hi = 1, glo = g(0);
    for (let q = 0; q < 24; q++) { const m = (lo + hi) / 2, gm = g(m); if (Math.sign(gm) === Math.sign(glo)) { lo = m; glo = gm; } else hi = m; }
    return (lo + hi) / 2;
  };
  const ev = [];
  const push = (i, f, e) => ev.push({ ...e, jd: realJD(tFrac(i, f)) });

  // Ингрессии в знаки и натальные дома
  for (const [id, a] of lon) {
    for (let i = 1; i < n; i++) {
      const retro = wrap180(a[i] - a[i - 1]) < 0;
      const s0 = Math.floor(a[i - 1] / 30), s1 = Math.floor(a[i] / 30);
      if (s0 !== s1) push(i, bisect(f => Math.floor(lerp(a, i, f) / 30)), { type: 'sign', planetId: id, sign: s1, retro });
      if (cusps) {
        const h0 = findHouse(a[i - 1], cusps), h1 = findHouse(a[i], cusps);
        if (h0 !== h1) push(i, bisect(f => findHouse(lerp(a, i, f), cusps)), { type: 'house', planetId: id, house: h1, retro });
      }
    }
  }

  // Точный аспект: ноль функции «отклонение от угла A» (как в computeHoraryEvents)
  const aspFn = (A, l1, l2) => A === 0 ? wrap180(l1 - l2)
    : A === 180 ? wrap180(l1 - l2 - 180)
    : Math.abs(wrap180(l1 - l2)) - A;
  const scanAsp = (a1, a2Fixed, a2, emit) => {
    for (const A of LIFE_ASPECTS) {
      const g = (i, f) => aspFn(A, lerp(a1, i, f), a2 ? lerp(a2, i, f) : a2Fixed);
      let prev = g(1, 0);
      for (let i = 1; i < n; i++) {
        const cur = g(i, 1);
        if (prev !== 0 && cur !== 0 && Math.sign(prev) !== Math.sign(cur) && Math.abs(cur - prev) < 90)
          push(i, root(f => g(i, f)), emit(A));
        prev = cur;
      }
    }
  };
  const FAST = [0, 2, 3, 4];
  for (const pid of FAST) {
    const a = lon.get(pid); if (!a) continue;
    for (const q of natalPlanets)
      scanAsp(a, q.longitude, null, A => ({ type: 'aspect', planetId: pid, natalId: q.id, angle: A }));
  }
  const pids = [...lon.keys()].filter(id => id !== 1);
  for (let x = 0; x < pids.length; x++) for (let y = x + 1; y < pids.length; y++) {
    const p1 = pids[x], p2 = pids[y];
    if (!FAST.includes(p1) && !FAST.includes(p2)) continue;
    scanAsp(lon.get(p1), 0, lon.get(p2), A => ({ type: 'aspect', planetId: p1, planet2Id: p2, angle: A }));
  }
  const moon = lon.get(1);
  if (moon) {
    for (const q of natalPlanets)
      scanAsp(moon, q.longitude, null, A => ({ type: 'moon_aspect', planetId: 1, natalId: q.id, angle: A }));
    for (const id of pids)
      scanAsp(moon, 0, lon.get(id), A => ({ type: 'moon_aspect', planetId: 1, planet2Id: id, angle: A }));
    // Фазы: элонгация Луны от Солнца растёт монотонно — ловим переход через k·45°
    const sun = lon.get(0);
    if (sun) {
      const el = (i, f) => norm360(lerp(moon, i, f) - lerp(sun, i, f));
      for (let i = 1; i < n; i++) {
        const k0 = Math.floor(el(i, 0) / 45), k1 = Math.floor(el(i, 1) / 45);
        if (k0 !== k1) push(i, bisect(f => Math.floor(el(i, f) / 45)), { type: 'phase', planetId: 1, angle: k1 * 45 });
      }
    }
  }
  return ev.sort((x, y) => x.jd - y.jd);
}

// Транзитные ингрессии: входы планет в знаки и (если есть куспиды) в натальные дома.
// Скан с шагом по скорости планеты, момент пересечения — бисекцией до ~минуты.
// Ретроградный вход (планета пятится в предыдущий знак/дом) помечается retro.
// Шаг скана по скорости: за шаг планета не успевает пересечь границу дважды
// (у медленных разворот у границы занимает недели).
const INGRESS_STEP = id => id === 1 ? 0.25 : [0, 2, 3, 4].includes(id) ? 2 : [5, 6].includes(id) ? 5 : 10;

function computeTransitIngresses(ids, cusps, jdStart, jdEnd, { signs = true, houses = true } = {}) {
  const flags = (swe.SEFLG_SWIEPH ?? 2) | (swe.SEFLG_SPEED ?? 256);
  const lonAt = (id, jd) => { const r = safeCalcUt(jd, id, flags); return r ? norm360(r[0]) : null; };
  const keys = [];
  if (signs) keys.push(['sign', l => Math.floor(l / 30)]);
  if (houses && cusps) keys.push(['house', l => findHouse(l, cusps)]);
  const ev = [];
  for (const id of ids) {
    const step = INGRESS_STEP(id);
    let jdPrev = jdStart, lonPrev = lonAt(id, jdStart);
    if (lonPrev == null) continue;
    for (let jd = jdStart + step; jd <= jdEnd + 1e-9; jd += step) {
      const l = lonAt(id, jd);
      if (l == null) break;
      for (const [type, keyOf] of keys) {
        const k0 = keyOf(lonPrev), k1 = keyOf(l);
        if (k0 === k1) continue;
        let a = jdPrev, b = jd;
        while (b - a > 1 / 1440) {   // до минуты
          const m = (a + b) / 2;
          if (keyOf(lonAt(id, m)) === k0) a = m; else b = m;
        }
        ev.push({ type, planetId: id, jd: (a + b) / 2, [type]: k1, retro: wrap180(l - lonPrev) < 0 });
      }
      jdPrev = jd; lonPrev = l;
    }
  }
  return ev.sort((x, y) => x.jd - y.jd);
}

export { computeDirectionLife, computeProgressedLife, computeTransitIngresses };
export { computeTransits, computeFastTransits, computeReturnPeriods,
         computeProgressedEvents, computeDirectionEvents, computeTlLayout,
         computeNatalEvents, natEvWindow, NAT_EV_TOGGLE, computeSkyBackground,
         transitOrbFactor };

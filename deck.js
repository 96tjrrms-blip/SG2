// ===== 복공 단계 현황 =====
// pipe_settings key: '_deck_{siteId}', colors column =
//   { outline:[[x,y]...], dir:'down'|'up'|'right'|'left', splits:[0.25,0.5,0.75],
//     stages:[{id,name,status,date,memo, progress(작업중 복공%), progDir, works:[{x,y,icon,text,r(작업범위 반경, 0=점)}], route:[[x,y]...]}] }
// 정거장 외곽(outline)을 한 번 그리고, dir 방향으로 splits 비율에서 잘라 단계별 구역을 만든다.
// 표시 ON/OFF는 접속마다 기본 ON, 단계 데이터는 Supabase 공유

const DECK_STATUS = {
  done: { label: '복공완료', icon: '✅', stroke: '#7a1f14' },
  wip:  { label: '작업중',   icon: '🚧', stroke: '#c2410c' },
  plan: { label: '예정',     icon: '⬜', stroke: '#64748b' },
};
// 노면복공 1사이클 공종 (단계마다 ①→④ 순서로 진행)
const DECK_STEPS = [
  { short: '줄파기',      full: '줄파기 (지장물 확인)' },
  { short: 'H-Pile',      full: 'H-Pile 천공 및 항타' },
  { short: '복공작업',    full: '복공작업 (주형보·매달기전용보·브레이싱)' },
  { short: '차수공사',    full: '차수공 천공 · 차수약액 주입' },
];
const DECK_CIRCLED = ['①', '②', '③', '④'];
// 전체 공사 흐름
const DECK_PHASES = ['노면복공', '본굴착·구조물', '2차 공사'];
const DECK_DIRS = { down: '위 → 아래', up: '아래 → 위', right: '왼쪽 → 오른쪽', left: '오른쪽 → 왼쪽' };

const _deckData   = {};   // siteId → data
const _deckLoaded = {};   // siteId → true (로드 완료) / 'loading'
let _deckEdit     = false;
let _deckMode     = 'split'; // 'outline' | 'split'
let _deckDraft    = null;    // 편집 중 사본
let _deckSelId    = null;
let _deckPinnedId = null;
let _deckDrag     = null;    // 드래그 대상 { type: 's'(경계) | 'v'(외곽 꼭짓점), k }
let _deckDragged  = false;
let _deckHistory  = [];      // 외곽 수정 되돌리기용 스냅샷

function _deckSite() { return window.currentDashSite || '115st'; }

function _deckEvenSplits(n) { return Array.from({ length: n - 1 }, (_, i) => (i + 1) / n); }

function _deckDefault() {
  return {
    outline: [], dir: 'down', splits: _deckEvenSplits(4),
    stages: [
      { id: 'd1', name: '1단계', status: 'done', date: '', memo: '', photos: [] },
      { id: 'd2', name: '2단계', status: 'done', date: '', memo: '', photos: [] },
      { id: 'd3', name: '3단계', status: 'wip',  date: '', memo: '', photos: [] },
      { id: 'd4', name: '4단계', status: 'plan', date: '', memo: '', photos: [] },
    ],
  };
}

function _deckNormalize(d) {
  if (!d || !Array.isArray(d.stages) || !d.stages.length) return _deckDefault();
  if (!Array.isArray(d.outline)) d.outline = [];
  if (!Array.isArray(d.points)) d.points = [];
  if (!DECK_DIRS[d.dir]) d.dir = 'down';
  if (!Array.isArray(d.splits) || d.splits.length !== d.stages.length - 1) d.splits = _deckEvenSplits(d.stages.length);
  if (![1, 2, 3].includes(d.phase)) d.phase = 1;
  d.stages.forEach(s => { if (!Array.isArray(s.photos)) s.photos = []; });
  return d;
}

// 단계 s의 k번째 공종(0~3) 상태: 'done' | 'now' | 'todo'
// 공종(step 1~4)에 점검 기록이 하나라도 입력됐는지 — 동시 진행 공종 판별용
function _deckStepTouched(st, step) {
  const filled = rec => Object.values(rec?.values || {}).some(v => v !== '' && v != null);
  const c = st.checks || {};
  if (filled(c[step])) return true; // 예전 형식 checks[step]
  if (Object.values(c).some(byStep => filled(byStep?.[step]))) return true;
  const data = typeof _deckSite === 'function' ? _getDeckData(_deckSite()) : null;
  return (data?.points || []).some(p => p.sid === st.id && p.step === step);
}

// 작업중 단계: 지정한 현재 공종 이전은 완료, 현재 공종과 점검이 입력된 이후 공종은 진행중
function _deckStepState(st, k) {
  if (st.status === 'done') return 'done';
  if (st.status !== 'wip') return 'todo';
  const cur = (+st.step || 1) - 1;
  if (k < cur) return 'done';
  return k === cur || _deckStepTouched(st, k + 1) ? 'now' : 'todo';
}
// 진행중인 공종 번호(0~3) 목록
function _deckNowSteps(st) {
  return DECK_STEPS.map((_, k) => k).filter(k => _deckStepState(st, k) === 'now');
}
// "① 줄파기" / 동시 진행이면 "① 줄파기·② H-Pile"
function _deckStepLabel(st) {
  const ks = st.status === 'wip' ? _deckNowSteps(st) : [];
  return (ks.length ? ks : [(+st.step || 1) - 1]).map(k => `${DECK_CIRCLED[k]} ${DECK_STEPS[k].short}`).join('·');
}
// "③ 복공작업중(45%)" — %는 복공작업이 진행중일 때만
function _deckStepText(st) {
  const pct = _deckStepState(st, 2) === 'now' && +st.progress > 0 ? `(${st.progress}%)` : '';
  return `${_deckStepLabel(st)}중${pct}`;
}

function _getDeckData(siteId) {
  if (_deckData[siteId]) return _deckData[siteId];
  try {
    const raw = JSON.parse(localStorage.getItem(`sg2_deck_${siteId}`) || 'null');
    if (raw) return _deckNormalize(raw);
  } catch {}
  return _deckDefault();
}

async function _loadDeckForSite(siteId) {
  if (_deckLoaded[siteId]) return;
  _deckLoaded[siteId] = 'loading';
  try {
    const rows = await fetchAllPipeSettings();
    const raw = rows[`_deck_${siteId}`]?.colors;
    if (raw) {
      _deckData[siteId] = _deckNormalize(raw);
      try { localStorage.setItem(`sg2_deck_${siteId}`, JSON.stringify(_deckData[siteId])); } catch {}
    }
  } catch (e) { console.error('복공 단계 로드 오류:', e); }
  _deckLoaded[siteId] = true;
  if (siteId === _deckSite() && typeof renderAllPipes === 'function') renderAllPipes();
}

async function _saveDeckData(siteId, data) {
  _deckData[siteId] = data;
  try { localStorage.setItem(`sg2_deck_${siteId}`, JSON.stringify(data)); } catch {}
  await upsertPipeSettings(`_deck_${siteId}`, { colors: data });
}

// 페이지를 열 때마다 항상 표시 상태로 시작 (숨기기는 이번 접속 동안만 유지)
let _deckShown = true;
function _deckVisible() { return _deckShown; }

// 복공현황과 천공위치 표시는 동시에 켜지지 않음 (boring.js setBoringShown과 연동)
window.setDeckShown = function(on, fromBoring) {
  _deckShown = on;
  if (on && !fromBoring && window._boringShown && typeof setBoringShown === 'function') {
    setBoringShown(false); // → setDeckShown(true, true)로 다시 들어와 렌더
    return;
  }
  renderAllPipes();
};

window.toggleDeckVisible = function() { setDeckShown(!_deckShown); };

function _updateDeckBtn() {
  const btn = document.getElementById('deck-toggle-btn');
  if (btn) btn.textContent = _deckVisible() ? '🟫 복공현황 숨기기' : '🟫 복공현황 표시';
}

// ── 기하 ──────────────────────────────────────────────────────
function _deckEsc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _deckCentroid(pts) {
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}

// 축(axis 0=x, 1=y) 기준 반평면 클리핑 (Sutherland–Hodgman)
function _deckClip(pts, axis, val, keepGreater) {
  const inside = p => keepGreater ? p[axis] >= val : p[axis] <= val;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const ia = inside(a), ib = inside(b);
    if (ia) out.push(a);
    if (ia !== ib) {
      const t = (val - a[axis]) / (b[axis] - a[axis]);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

function _deckAxis(data) {
  const axis = data.dir === 'down' || data.dir === 'up' ? 1 : 0;
  const vals = data.outline.map(p => p[axis]);
  const min = Math.min(...vals), max = Math.max(...vals);
  return { axis, min, max, span: max - min || 1, rev: data.dir === 'up' || data.dir === 'left' };
}

// 비율 t(0~1) → 좌표값, 좌표값 → 비율
function _deckTtoV(ax, t) { return ax.rev ? ax.max - t * ax.span : ax.min + t * ax.span; }
function _deckVtoT(ax, v) { return ax.rev ? (ax.max - v) / ax.span : (v - ax.min) / ax.span; }

function _deckStrips(data) {
  if (data.outline.length < 3) return [];
  const ax = _deckAxis(data);
  const bounds = [0, ...data.splits, 1];
  return data.stages.map((stage, i) => {
    const a = _deckTtoV(ax, bounds[i]), b = _deckTtoV(ax, bounds[i + 1]);
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const pts = _deckClip(_deckClip(data.outline, ax.axis, lo, true), ax.axis, hi, false);
    return { stage, pts };
  }).filter(s => s.pts.length >= 3);
}

function _deckPointIn(pts, x, y) {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}

// ── 렌더 ──────────────────────────────────────────────────────
let _deckHoverId = null;
let _deckTipShown = false;

function _deckGeom() {
  const W = Math.max(24, _mapNatW / 32); // 복공판 1장 = 2000×750 비율
  return { W, H: W * 0.375, depth: Math.max(10, _mapNatW / 110), sw: Math.max(3, _mapNatW / 350) };
}

function _deckEl(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}
function _deckPts(pts) { return pts.map(p => p.join(',')).join(' '); }

// p: id 접두사 (기본층/맨앞층이 같은 문서에 있어 id 충돌 방지)
function _deckDefs(svg, p) {
  const { W, H } = _deckGeom();
  const g = W * 0.012, e = H * 0.16, t = W * 0.03;
  const blur = Math.max(4, _mapNatW / 260);
  const tones = [['#e8664f', '#c94332'], ['#de5a44', '#bd3b2b'], ['#ef7058', '#cf4a37']];
  const defs = _deckEl('defs', {});
  defs.innerHTML = `
    ${tones.map(([a, b], i) => `
    <linearGradient id="${p}tone${i}" x1="0" y1="0" x2="0.25" y2="1">
      <stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/>
    </linearGradient>`).join('')}
    <linearGradient id="${p}side" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#8f2b1e"/><stop offset="1" stop-color="#3a0d08"/>
    </linearGradient>
    <pattern id="${p}tex" width="${t}" height="${t}" patternUnits="userSpaceOnUse">
      <line x1="${t * 0.15}" y1="${t * 0.45}" x2="${t * 0.45}" y2="${t * 0.15}" stroke="#a83322" stroke-width="${t * 0.14}" stroke-linecap="round"/>
      <line x1="${t * 0.55}" y1="${t * 0.55}" x2="${t * 0.85}" y2="${t * 0.85}" stroke="#a83322" stroke-width="${t * 0.14}" stroke-linecap="round"/>
    </pattern>
    <pattern id="${p}detail" width="${W}" height="${H}" patternUnits="userSpaceOnUse">
      <rect x="${g * 2}" y="${g * 2}" width="${W - 4 * g}" height="${H - 4 * g - e}" fill="url(#${p}tex)" opacity="0.55"/>
      <rect x="${g}" y="${H - g - e}" width="${W - 2 * g}" height="${e}" fill="#8a2619"/>
      <line x1="${g * 2}" y1="${g * 1.6}" x2="${W - g * 2}" y2="${g * 1.6}" stroke="#ffc2ae" stroke-width="${g * 1.2}" opacity="0.85"/>
      <line x1="${g * 1.6}" y1="${g * 2}" x2="${g * 1.6}" y2="${H - g - e}" stroke="#ffab94" stroke-width="${g}" opacity="0.6"/>
      <circle cx="${W * 0.06}" cy="${(H - e) / 2}" r="${W * 0.016}" fill="#5a160e"/>
      <circle cx="${W * 0.94}" cy="${(H - e) / 2}" r="${W * 0.016}" fill="#5a160e"/>
    </pattern>
    <pattern id="${p}wip" width="${W / 3}" height="${W / 3}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="${W / 3}" height="${W / 3}" fill="#fdba74"/>
      <rect width="${W / 6}" height="${W / 3}" fill="#f97316"/>
    </pattern>
    <pattern id="${p}plan" width="${W / 4}" height="${W / 4}" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
      <rect width="${W / 4}" height="${W / 4}" fill="#64748b"/>
      <rect width="${W / 16}" height="${W / 4}" fill="#e2e8f0"/>
    </pattern>
    <filter id="${p}shadow" x="-20%" y="-20%" width="140%" height="160%">
      <feGaussianBlur stdDeviation="${blur}"/>
    </filter>`;
  svg.appendChild(defs);
}

// 복공판(옆면 두께 + 판 + 가장자리)을 pts 모양으로 g에 그림
function _deckDrawPlates(g, p, pts, key) {
  const { W, H, depth, sw } = _deckGeom();
  // 옆면 (두께) — 윗면이 뒤쪽 면을 덮음
  pts.forEach((a, i) => {
    const b = pts[(i + 1) % pts.length];
    g.appendChild(_deckEl('polygon', {
      points: _deckPts([a, b, [b[0], b[1] + depth], [a[0], a[1] + depth]]),
      fill: `url(#${p}side)`,
    }));
  });

  // 윗면: 복공판을 한 장씩 깔고 구역 모양으로 자름 (판마다 색조 약간 다르게)
  const clipId = `${p}clip-${key}`;
  const clip = _deckEl('clipPath', { id: clipId });
  clip.appendChild(_deckEl('polygon', { points: _deckPts(pts) }));
  g.appendChild(clip);
  const top = _deckEl('g', { 'clip-path': `url(#${clipId})` });
  const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
  const x0 = Math.floor(Math.min(...xs) / W) * W, x1 = Math.max(...xs);
  const y0 = Math.floor(Math.min(...ys) / H) * H, y1 = Math.max(...ys);
  const gap = W * 0.012;
  top.appendChild(_deckEl('rect', { x: x0, y: y0, width: x1 - x0 + W, height: y1 - y0 + H, fill: '#4a120b' }));
  for (let y = y0; y < y1; y += H) {
    for (let x = x0; x < x1; x += W) {
      const k = Math.abs(((x / W) * 73856093) ^ ((y / H) * 19349663)) % 3;
      top.appendChild(_deckEl('rect', {
        x: x + gap, y: y + gap, width: W - 2 * gap, height: H - 2 * gap, rx: gap, fill: `url(#${p}tone${k})`,
      }));
    }
  }
  top.appendChild(_deckEl('rect', { x: x0, y: y0, width: x1 - x0 + W, height: y1 - y0 + H, fill: `url(#${p}detail)` }));
  g.appendChild(top);

  // 가장자리 하이라이트 (어두운 테두리 대신 은은한 밝은 선)
  g.appendChild(_deckEl('polygon', {
    points: _deckPts(pts), fill: 'none', stroke: 'rgba(255,200,180,0.7)',
    'stroke-width': sw * 0.6, 'stroke-linejoin': 'round',
  }));
}

// 작업중 단계 안에서 복공이 덮인 부분 (진행 방향으로 progress% 만큼)
function _deckCoverPts(st, pts) {
  const pr = Math.max(0, Math.min(100, +st.progress || 0)) / 100;
  if (!pr) return [];
  const dir = st.progDir || 'right';
  const axis = dir === 'right' || dir === 'left' ? 0 : 1;
  const vals = pts.map(q => q[axis]);
  const min = Math.min(...vals), max = Math.max(...vals);
  return dir === 'left' || dir === 'up'
    ? _deckClip(pts, axis, max - pr * (max - min), true)
    : _deckClip(pts, axis, min + pr * (max - min), false);
}

// 단계 구역 하나 그리기 → { shadow, g }
function _deckDrawStrip(svg, p, { stage: st, pts }) {
  const { W, H, depth, sw } = _deckGeom();
  const g = _deckEl('g', { class: 'deck-stage' });
  g.dataset.id = st.id;
  g.dataset.status = st.status;
  let shadow = null;

  if (st.status === 'done') {
    shadow = _deckEl('polygon', {
      points: _deckPts(pts.map(q => [q[0] + depth * 0.7, q[1] + depth * 1.6])),
      fill: '#000', opacity: '0.45', filter: `url(#${p}shadow)`, class: 'deck-shadow',
    });
    svg.appendChild(shadow);

    _deckDrawPlates(g, p, pts, st.id);
  } else if (st.status === 'wip') {
    // 작업중: 공사구역 표시처럼 항상 선명하게
    g.classList.add('deck-active');
    g.appendChild(_deckEl('polygon', { points: _deckPts(pts), fill: 'rgba(251,146,60,0.22)' }));
    // 이미 복공이 덮인 부분
    const cov = _deckCoverPts(st, pts);
    if (cov.length >= 3) _deckDrawPlates(g, p, cov, `${st.id}-cov`);
    g.appendChild(_deckEl('polygon', {
      points: _deckPts(pts), fill: 'none',
      stroke: '#f97316', 'stroke-width': sw * 1.5, 'stroke-linejoin': 'round',
      'stroke-dasharray': `${_mapNatW / 80} ${_mapNatW / 120}`,
    }));
  } else {
    g.appendChild(_deckEl('polygon', {
      points: _deckPts(pts), fill: `url(#${p}plan)`,
      stroke: '#f8fafc', 'stroke-width': sw * 0.8, 'stroke-linejoin': 'round',
      'stroke-dasharray': `${_mapNatW / 90} ${_mapNatW / 140}`,
    }));
  }
  svg.appendChild(g);
  return { shadow, g };
}

function _deckCurrentStrips() {
  return _deckStrips(_deckEdit ? _deckDraft : _getDeckData(_deckSite()));
}

// renderAllPipes()에서 배관보다 먼저 호출
function renderDeckStages() {
  const svg = document.getElementById('map-svg');
  const siteId = _deckSite();
  _renderDeckSummary(null);
  _updateDeckBtn();
  if (!svg) return;
  if (!_deckLoaded[siteId]) _loadDeckForSite(siteId);
  if (!_deckEdit && !_deckVisible()) { _setDeckHover(null); return; }

  const data = _deckEdit ? _deckDraft : _getDeckData(siteId);
  const strips = _deckStrips(data);
  if (!strips.length && !_deckEdit) { _setDeckHover(null); return; }

  _deckDefs(svg, 'deckb-');
  const { sw } = _deckGeom();
  const fs = Math.max(16, _mapNatW / 110);

  // 아래쪽(앞쪽) 구역이 뒤쪽 구역의 옆면을 덮도록 y 순으로 그림
  const ordered = [...strips].sort((a, b) =>
    Math.max(...a.pts.map(q => q[1])) - Math.max(...b.pts.map(q => q[1])));

  ordered.forEach(strip => {
    const { g } = _deckDrawStrip(svg, 'deckb-', strip);
    if (!_deckEdit) return;
    g.classList.add(strip.stage.id === _deckSelId ? 'deck-selected' : 'deck-dim');
    // 편집 중에만 단계 이름 표시
    const meta = DECK_STATUS[strip.stage.status] || DECK_STATUS.plan;
    const [cx, cy] = _deckCentroid(strip.pts);
    const t = _deckEl('text', {
      class: 'deck-label', x: cx, y: cy + fs * 0.35, 'text-anchor': 'middle',
      fill: meta.stroke, 'font-size': fs, 'font-weight': '800',
      'paint-order': 'stroke', stroke: '#fff', 'stroke-width': fs * 0.28,
    });
    t.textContent = `${strip.stage.name} ${meta.label}`;
    svg.appendChild(t);
  });

  // 작업 범위 원: 구역 위, 배관 아래 (이 함수는 배관보다 먼저 그려짐)
  _deckDrawWorkAreas(svg, _deckEdit ? data.stages : strips.map(s => s.stage));

  if (_deckEdit) {
    _renderDeckEditOverlay(svg, data, sw);
    _deckArrowDefs(svg, 'deckb-');
    const taken = [];
    data.stages.forEach(st => _deckDrawDetails(svg, 'deckb-', st, taken));
    if (typeof _deckDrawPoints === 'function') _deckDrawPoints(svg, data);
    if (_deckMode === 'work') {
      const r = Math.max(6, _mapNatW / 220);
      (_deckSel()?.route || []).forEach(q => svg.appendChild(_deckEl('circle', { cx: q[0], cy: q[1], r, fill: '#fff', stroke: '#0891b2', 'stroke-width': sw })));
    }
    // 작업 범위 반경 핸들 (드래그로 원 크기 조절)
    if (_deckMode === 'work' && _deckTool === 'work') {
      const hr = Math.max(7, _mapNatW / 180);
      data.stages.forEach(st => (st.works || []).forEach(w => {
        const [hx, hy] = _deckWorkHandle(w);
        if (!(+w.r > 0)) svg.appendChild(_deckEl('line', { x1: w.x, y1: w.y, x2: hx, y2: hy, stroke: '#ea580c', 'stroke-width': sw * 0.6, 'stroke-dasharray': `${sw} ${sw}` }));
        svg.appendChild(_deckEl('circle', { cx: hx, cy: hy, r: hr, fill: '#fff', stroke: '#ea580c', 'stroke-width': sw }));
        const t = _deckEl('text', { x: hx, y: hy + hr * 0.45, 'text-anchor': 'middle', fill: '#ea580c', 'font-size': hr * 1.3, 'font-weight': '900' });
        t.textContent = '↔';
        svg.appendChild(t);
      }));
    }
    _setDeckHover(null);
  }
  else { _renderDeckSummary(data); _applyDeckHover(); }
}

const DECK_WORK_ICONS = { '⛏️': '터파기 중', '🏗️': '장비 작업 중', '🔩': '복공 설치 중', '👷': '인력 작업 중', '🚧': '작업 중' };

function _deckArrowDefs(svg, p) {
  const { sw } = _deckGeom();
  const defs = _deckEl('defs', {});
  defs.innerHTML = `
    <marker id="${p}arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="${sw * 1.1}" markerHeight="${sw * 1.1}"
      markerUnits="userSpaceOnUse" orient="auto">
      <path d="M1,1 L9,5 L1,9 z" fill="#0e7490" stroke="#fff" stroke-width="1"/>
    </marker>
    <marker id="${p}callout-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="#ea580c"/>
    </marker>`;
  svg.appendChild(defs);
}

// 단계의 점검루트 + 작업 표시 그룹
// taken: 이미 놓인 말풍선 사각형 목록 (단계끼리 말풍선이 겹치지 않도록 공유)
function _deckDrawDetails(svg, p, st, taken = []) {
  const route = st.route || [], works = st.works || [];
  if (route.length < 2 && !works.length) return null;
  const { sw } = _deckGeom();
  const lw = sw * 1.3;
  const fs = Math.max(16, _mapNatW / 120);
  const g = _deckEl('g', { class: 'deck-detail' });
  g.dataset.id = st.id;

  if (route.length >= 2) {
    const pts = _deckPts(route);
    g.appendChild(_deckEl('polyline', { points: pts, fill: 'none', stroke: '#fff', 'stroke-width': lw * 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: '0.9' }));
    const line = _deckEl('polyline', {
      points: pts, fill: 'none', stroke: '#0891b2', 'stroke-width': lw, 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
      'stroke-dasharray': `${lw * 3} ${lw * 2}`, class: 'deck-route',
    });
    line.style.setProperty('--deck-dash', `${lw * 5}px`);
    g.appendChild(line);

    // 진행 방향 화살표: 경로를 따라 일정 간격으로 배치 (마지막 지점에도 하나)
    const a = lw * 1.8; // 화살표 크기
    const step = lw * 14;
    const arrow = (x, y, ang) => {
      const pa = _deckEl('path', {
        d: `M${a},0 L${-a * 0.8},${-a * 0.9} L${-a * 0.35},0 L${-a * 0.8},${a * 0.9} Z`,
        fill: '#0e7490', stroke: '#fff', 'stroke-width': lw * 0.35, 'stroke-linejoin': 'round',
        transform: `translate(${x},${y}) rotate(${ang})`, class: 'deck-route-arrow',
      });
      g.appendChild(pa);
    };
    let carry = step / 2;
    for (let i = 0; i < route.length - 1; i++) {
      const [x1, y1] = route[i], [x2, y2] = route[i + 1];
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (!len) continue;
      const ang = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
      let d = carry;
      for (; d < len - a; d += step) arrow(x1 + (x2 - x1) * d / len, y1 + (y2 - y1) * d / len, ang);
      carry = Math.max(0, d - len);
    }
    const [ex1, ey1] = route[route.length - 2], [ex2, ey2] = route[route.length - 1];
    arrow(ex2, ey2, Math.atan2(ey2 - ey1, ex2 - ex1) * 180 / Math.PI);
    const [sx, sy] = route[0];
    g.appendChild(_deckEl('circle', { cx: sx, cy: sy, r: lw * 1.4, fill: '#16a34a', stroke: '#fff', 'stroke-width': lw * 0.5 }));
    const t = _deckEl('text', { x: sx, y: sy - lw * 2.2, 'text-anchor': 'middle', fill: '#0e7490', 'font-size': fs * 0.8, 'font-weight': '800', 'paint-order': 'stroke', stroke: '#fff', 'stroke-width': fs * 0.25 });
    t.textContent = '🧭 점검 시작';
    g.appendChild(t);
  }

  const obstacles = works.length ? _deckObstacles() : [];
  works.forEach(w => {
    const label = `${w.icon || '🚧'} ${w.text || ''}`.trim();
    const tw = _deckTextW(svg, label, fs) + fs;
    const th = fs * 1.6;
    const r = +w.r > 0 ? +w.r : 0;
    // 말풍선: 원(또는 점) 바깥에서 배관·밸브·라벨과 겹치지 않는 자리를 고름
    const box = _deckPlaceCallout(w.x, w.y, r, tw, th, obstacles, taken);
    taken.push([box.L, box.T, box.L + tw, box.T + th]);
    const bcx = box.L + tw / 2, bcy = box.T + th / 2;
    const ang = Math.atan2(bcy - w.y, bcx - w.x);
    const sx = w.x + Math.cos(ang) * r, sy = w.y + Math.sin(ang) * r;
    const ex = Math.min(Math.max(sx, box.L), box.L + tw), ey = Math.min(Math.max(sy, box.T), box.T + th);
    g.appendChild(_deckEl('line', { x1: sx, y1: sy, x2: ex, y2: ey, stroke: '#c2410c', 'stroke-width': lw * 0.5 }));
    g.appendChild(_deckEl('circle', { cx: sx, cy: sy, r: lw * (r ? 0.6 : 0.9), fill: '#ea580c', stroke: '#fff', 'stroke-width': lw * 0.4 }));
    g.appendChild(_deckEl('rect', { x: box.L, y: box.T, width: tw, height: th, rx: th / 2, fill: '#fff', stroke: '#ea580c', 'stroke-width': lw * 0.5 }));
    const t = _deckEl('text', { x: bcx, y: box.T + th * 0.68, 'text-anchor': 'middle', fill: '#9a3412', 'font-size': fs, 'font-weight': '800' });
    t.textContent = label;
    g.appendChild(t);
  });
  svg.appendChild(g);
  return g;
}

// 작업 범위 원 — 배관보다 아래층(map-svg, 배관 그리기 전)에 그려 배관을 가리지 않음
function _deckDrawWorkAreas(svg, stages) {
  const { sw } = _deckGeom();
  stages.forEach(st => (st.works || []).forEach(w => {
    if (!(+w.r > 0)) return;
    const g = _deckEl('g', { class: 'deck-detail deck-work-area' });
    g.dataset.id = st.id;
    g.style.pointerEvents = 'none';
    g.appendChild(_deckEl('circle', {
      cx: w.x, cy: w.y, r: +w.r, fill: '#f97316', 'fill-opacity': '0.16',
      stroke: '#ea580c', 'stroke-width': sw, 'stroke-opacity': '0.85', 'stroke-dasharray': `${sw * 4} ${sw * 3}`,
    }));
    svg.appendChild(g);
  }));
}

// 편집 시 작업 범위 반경 조절 핸들 위치 (반경 0이면 작업 표시 오른쪽에 둠)
function _deckWorkHandleOff() { return Math.max(20, _mapNatW / 60); }
function _deckWorkHandle(w) { return [w.x + (+w.r > 0 ? +w.r : _deckWorkHandleOff()), w.y]; }

// 글자 실제 폭 (렌더 안 된 상태면 어림값)
function _deckTextW(svg, str, fs) {
  const m = _deckEl('text', { 'font-size': fs, 'font-weight': '800', visibility: 'hidden' });
  m.textContent = str;
  svg.appendChild(m);
  let w = 0;
  try { w = m.getComputedTextLength(); } catch {}
  m.remove();
  return w || str.length * fs * 0.62;
}

// 말풍선이 피해야 할 것들: [x1,y1,x2,y2,여유폭] 선분 목록 (점은 길이 0 선분)
function _deckObstacles() {
  const out = [];
  const site = typeof _filterBySite === 'function' ? _filterBySite : a => a;
  const addLine = (pts, hw) => {
    for (let i = 0; i < (pts || []).length - 1; i++) out.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], hw]);
  };
  const pipeHw = Math.max(6, _mapNatW / 150);
  if (typeof PIPELINE_SEGMENTS !== 'undefined') site(PIPELINE_SEGMENTS).forEach(s => addLine(s.points, pipeHw));
  if (typeof _peData === 'function') {
    const cd = _peData(window.currentDashSite || '115st');
    const cHw = Math.max(16, _mapNatW / 50) / 2;
    (cd.segments || []).forEach(s => addLine(s.points, cHw));
    (cd.valves || []).forEach(v => out.push([v.x, v.y, v.x, v.y, Math.max(22, _mapNatW / 32) * 2]));
  }
  if (typeof VALVE_POSITIONS !== 'undefined') {
    const vr = Math.max(14, _mapNatW / 45);
    site(VALVE_POSITIONS).forEach(v => out.push([v.x, v.y, v.x, v.y, vr]));
  }
  if (typeof MAP_LABELS !== 'undefined') {
    const lf = Math.max(14, _mapNatW / 90);
    site(MAP_LABELS).forEach(l => {
      const half = (l.text || '').length * lf * 0.5;
      out.push([l.x - half, l.y, l.x + half, l.y, lf * 0.8]);
    });
  }
  return out;
}

// 선분이 사각형(L,T,R,B)과 만나는지 (Liang–Barsky)
function _deckSegHitsRect(x1, y1, x2, y2, L, T, R, B) {
  const dx = x2 - x1, dy = y2 - y1;
  const p = [-dx, dx, -dy, dy], q = [x1 - L, R - x1, y1 - T, B - y1];
  let t0 = 0, t1 = 1;
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return false; continue; }
    const t = q[i] / p[i];
    if (p[i] < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else          { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return true;
}

// 원(cx,cy,r) 바깥에 bw×bh 말풍선을 둘 자리 → { L, T }. 위쪽부터 시계·반시계로 번갈아 시도
const _DECK_CALLOUT_ANGS = [-90, -60, -120, -30, -150, 0, 180, 30, 150, 60, 120, 90];
function _deckPlaceCallout(cx, cy, r, bw, bh, obstacles, taken) {
  const gap = bh * 0.8;
  let best = null, bestScore = Infinity;
  [r + gap, r + gap * 2.5, r + gap * 4.5].forEach((dist, di) => {
    _DECK_CALLOUT_ANGS.forEach((deg, ai) => {
      const ux = Math.cos(deg * Math.PI / 180), uy = Math.sin(deg * Math.PI / 180);
      // 말풍선이 원에서 바깥쪽으로 뻗도록 중심을 반 크기만큼 더 밀어냄
      const bcx = cx + ux * (dist + bw / 2 * Math.abs(ux)), bcy = cy + uy * (dist + bh / 2 * Math.abs(uy));
      const L = bcx - bw / 2, T = bcy - bh / 2, R = L + bw, B = T + bh;
      let hits = 0;
      obstacles.forEach(([x1, y1, x2, y2, hw]) => { if (_deckSegHitsRect(x1, y1, x2, y2, L - hw, T - hw, R + hw, B + hw)) hits++; });
      taken.forEach(([l, t, rr, b]) => { if (L < rr && R > l && T < b && B > t) hits++; });
      // 자기 작업 범위 원과 겹치면 감점
      const nx = Math.min(Math.max(cx, L), R), ny = Math.min(Math.max(cy, T), B);
      if (r && Math.hypot(nx - cx, ny - cy) < r) hits++;
      const out = L < 0 || T < 0 || R > _mapNatW || B > _mapNatH;
      const score = (out ? 1e6 : 0) + hits * 1000 + di * 20 + ai;
      if (score < bestScore) { bestScore = score; best = { L, T }; }
    });
  });
  return best;
}

// 작업중 단계 상시 라벨 ("🚧 3단계 작업중") — 배관/밸브 위에 그림
function renderDeckLabels() {
  // 천공 마커(overlay-svg)보다 위 층에 그려야 가려지지 않음
  const svg = _deckLayerSvg('deck-label-svg');
  if (!svg) return;
  svg.innerHTML = '';
  svg.setAttribute('viewBox', `0 0 ${_mapNatW} ${_mapNatH}`);
  _syncDeckFrontTransform();
  if (_deckEdit || !_deckVisible()) return;
  const fs = Math.max(18, _mapNatW / 100);
  // 점검루트·작업 표시: 기본으로 항상 표시, 다른 단계에 커서를 올렸을 때만 숨김
  _deckArrowDefs(svg, 'deckl-');
  const taken = [];
  _deckCurrentStrips().forEach(({ stage: st }) => {
    const g = _deckDrawDetails(svg, 'deckl-', st, taken);
    if (g && _deckHoverId && st.id !== _deckHoverId) g.classList.add('off');
  });
  if (typeof _deckDrawPoints === 'function') _deckDrawPoints(svg, _getDeckData(_deckSite()));
  // 라벨은 구역 가운데를 가리지 않도록 정거장 외곽 왼쪽 바깥에 두고 화살표로 가리킴
  // 공간이 부족하면 두 줄로 줄바꿈 → 그래도 부족하면 글씨 축소, 지도 밖으로는 안 나가게
  const outline = _getDeckData(_deckSite()).outline;
  const oMinX = Math.min(...outline.map(q => q[0]));
  _deckCurrentStrips().filter(s => s.stage.status === 'wip').forEach(({ stage: st, pts }) => {
    const cy = _deckCentroid(pts)[1];
    // 한 줄: "🚧 3단계 ③ 복공작업중(45%)", 공간이 부족하면 "🚧 3단계" / "③ 복공작업중(45%)" 두 줄
    const l1 = `🚧 ${st.name}`;
    const badge = typeof _deckCheckBadge === 'function' ? _deckCheckBadge(_getDeckData(_deckSite()), st, +st.step || 1) : '';
    const l2 = _deckStepText(st) + (badge && badge !== DECK_LV_ICON.ok ? ` ${badge}` : '');
    const margin = fs * 0.4;
    let gap = fs * 2.5;
    // 실제 글자 폭으로 박스 크기 계산 (한글은 폭이 넓어 글자 수 어림값이 맞지 않음)
    const measure = (str, f) => {
      const m = _deckEl('text', { 'font-size': f, 'font-weight': '800', visibility: 'hidden' });
      m.textContent = str;
      svg.appendChild(m);
      const w = m.getComputedTextLength();
      m.remove();
      return w;
    };
    const widthOf = (lines, f) => Math.max(...lines.map(l => measure(l, f))) + f * 1.2;
    const avail = () => oMinX - gap - margin;

    let f = fs;
    let lines = [`${l1} ${l2}`];
    if (widthOf(lines, f) > avail() && l2) lines = [l1, l2];
    if (widthOf(lines, f) > avail()) gap = fs * 1.2;
    if (widthOf(lines, f) > avail()) f = Math.max(fs * 0.6, fs * avail() / widthOf(lines, fs));

    const tw = widthOf(lines, f);
    const lh = f * 1.25;
    const th = lines.length * lh + f * 0.5;
    const boxX = Math.max(margin, oMinX - gap - tw);
    const tailX = boxX + tw;
    const tipX = _deckEdgeXAt(pts, cy)[0];

    const g = _deckEl('g', { class: 'deck-callout' });
    if (tipX - tailX > f * 0.5) {
      g.appendChild(_deckEl('line', {
        x1: tailX, y1: cy, x2: tipX - f * 0.2, y2: cy,
        stroke: '#ea580c', 'stroke-width': f * 0.18, 'marker-end': 'url(#deckl-callout-arrow)',
      }));
    }
    g.appendChild(_deckEl('rect', {
      x: boxX, y: cy - th / 2, width: tw, height: th, rx: Math.min(th / 2, f * 0.8),
      fill: '#fff7ed', stroke: '#ea580c', 'stroke-width': f * 0.12,
    }));
    const t = _deckEl('text', {
      class: 'deck-label', 'text-anchor': 'middle',
      fill: '#c2410c', 'font-size': f, 'font-weight': '800',
    });
    lines.forEach((line, i) => {
      const ts = _deckEl('tspan', { x: boxX + tw / 2, y: cy - th / 2 + f * 0.25 + lh * i + f * 0.95 });
      ts.textContent = line;
      t.appendChild(ts);
    });
    g.appendChild(t);
    svg.appendChild(g);
  });
}

// 수평선 y와 다각형이 만나는 가장 왼쪽/오른쪽 x
function _deckEdgeXAt(pts, y) {
  const xs = [];
  pts.forEach((a, i) => {
    const b = pts[(i + 1) % pts.length];
    if ((a[1] - y) * (b[1] - y) <= 0 && a[1] !== b[1]) xs.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]));
  });
  if (!xs.length) xs.push(...pts.map(q => q[0]));
  return [Math.min(...xs), Math.max(...xs)];
}

// ── 호버: 좌표로 판정 (마커/배관 위에서도 동작) ─────────────────
function _setDeckHover(id) {
  if (id === _deckHoverId) return;
  _deckHoverId = id;
  _applyDeckHover();
}

function _applyDeckHover() {
  const strip = _deckHoverId ? _deckCurrentStrips().find(s => s.stage.id === _deckHoverId) : null;
  if (_deckHoverId && !strip) _deckHoverId = null;
  document.querySelectorAll('#map-svg .deck-stage').forEach(g => {
    const on = g.dataset.id === _deckHoverId;
    g.classList.toggle('deck-hover', on && g.dataset.status !== 'done');
    g.classList.toggle('deck-hidden', on && g.dataset.status === 'done');
  });
  _renderDeckFront(strip && strip.stage.status === 'done' ? strip : null);
  document.querySelectorAll('#deck-label-svg .deck-detail, #map-svg .deck-work-area').forEach(g =>
    g.classList.toggle('off', !!_deckHoverId && g.dataset.id !== _deckHoverId));
  if (strip) { _showDeckTooltip(strip.stage); _showDeckPhotoPanel(strip.stage); _deckTipShown = true; }
  else if (_deckTipShown) { _hidePipeTooltip(); _hideDeckPhotoPanel(); _deckTipShown = false; }
}

// 복공완료 구역을 배관·천공 마커보다 위(맨 앞)에 띄우는 층
function _deckLayerSvg(id) {
  let el = document.getElementById(id);
  if (!el) {
    const mc = document.getElementById('map-container');
    if (!mc) return null;
    el = _deckEl('svg', { id, class: 'deck-layer-svg' });
    mc.appendChild(el);
  }
  return el;
}
function _deckFrontSvg() { return _deckLayerSvg('deck-front-svg'); }

// 지도 줌/이동을 따라가도록 변환 동기화
function _syncDeckFrontTransform() {
  const z = document.getElementById('map-zoomable');
  if (!z) return;
  document.querySelectorAll('.deck-layer-svg').forEach(el => {
    el.style.height = z.offsetHeight + 'px';
    el.style.transform = z.style.transform || '';
  });
}

function _renderDeckFront(strip) {
  const fsvg = _deckFrontSvg();
  if (!fsvg) return;
  fsvg.innerHTML = '';
  if (!strip) { fsvg.style.display = 'none'; return; }
  fsvg.setAttribute('viewBox', `0 0 ${_mapNatW} ${_mapNatH}`);
  fsvg.style.display = '';
  _syncDeckFrontTransform();
  _deckDefs(fsvg, 'deckf-');
  const { shadow, g } = _deckDrawStrip(fsvg, 'deckf-', strip);
  g.classList.add('deck-front');
  g.style.setProperty('--deck-lift', `${-_deckGeom().depth * 0.8}px`);
  if (shadow) shadow.classList.add('deck-front-shadow');

  // 구역 안에 들어오는 배관선만 복공 위에 반투명으로 비춤
  const clipId = 'deckf-pipeclip';
  const clip = _deckEl('clipPath', { id: clipId });
  clip.appendChild(_deckEl('polygon', { points: _deckPts(strip.pts) }));
  fsvg.appendChild(clip);
  const pipes = _deckEl('g', { class: 'deck-front-pipes', 'clip-path': `url(#${clipId})` });
  document.querySelectorAll('#map-svg polyline').forEach(pl => {
    if (pl.closest('.deck-stage') || pl.classList.contains('pipe-hit') || pl.classList.contains('pipe-preview')) return;
    const c = pl.cloneNode(false);
    c.removeAttribute('filter');
    pipes.appendChild(c);
  });
  fsvg.appendChild(pipes);
}

// 화면 좌표 → 지도 원본 좌표 (줌 변환 포함)
function _deckEvtNat(e) {
  const img = document.getElementById('map-img');
  if (!img || !img.clientWidth) return null;
  const r = img.getBoundingClientRect();
  return [(e.clientX - r.left) * (_mapNatW / r.width), (e.clientY - r.top) * (_mapNatH / r.height)];
}

function _deckHitAt(e) {
  const xy = _deckEvtNat(e);
  if (!xy) return null;
  return _deckCurrentStrips().find(s => _deckPointIn(s.pts, xy[0], xy[1])) || null;
}

function _deckPointAt(e) {
  const xy = _deckEvtNat(e);
  return xy && typeof _deckNearPoint === 'function' ? _deckNearPoint(xy[0], xy[1]) : null;
}

(function _bindDeckHover() {
  const mc = document.getElementById('map-container');
  if (!mc) return;
  mc.addEventListener('mousemove', e => {
    if (_deckEdit || !_deckVisible()) return;
    if (e.target.closest('#deck-summary')) { if (_deckHoverId !== _deckPinnedId) _setDeckHover(_deckPinnedId); return; }
    // 지도 안으로 커서가 들어오면 펼쳐둔 공정 현황을 접음 (진행바에 다시 올리면 :hover로 펼쳐짐)
    if (!_deckSummaryPinned) document.getElementById('deck-summary')?.classList.remove('open');
    const pt = _deckPointAt(e);
    if (pt) { _deckShowPointTooltip(pt); _deckTipShown = true; mc.style.cursor = 'pointer'; return; }
    if (mc.style.cursor === 'pointer') { mc.style.cursor = ''; if (_deckTipShown) _applyDeckHover(); }
    const hit = _deckHitAt(e);
    const id = hit ? hit.stage.id : _deckPinnedId;
    if (id !== _deckHoverId) _setDeckHover(id);
    // 복공완료 구역 위에선 배관 툴팁 대신 복공 툴팁 유지
    else if (hit && hit.stage.status === 'done') _showDeckTooltip(hit.stage);
  }, { passive: true });
  mc.addEventListener('mouseleave', e => {
    if (_deckEdit) return;
    const panel = document.getElementById('deck-photo-panel');
    if (panel && panel.style.display !== 'none' &&
        (panel === e.relatedTarget || panel.contains(e.relatedTarget))) return;
    _setDeckHover(_deckPinnedId);
  });
  // 터치 기기: 탭으로 고정/해제
  mc.addEventListener('click', e => {
    if (_deckEdit || !_deckVisible()) return;
    if (e.target.closest('.pipe-group,.custom-valve-group,.boring-marker,.parking-marker,button,#pipe-popup,#deck-summary')) return;
    const pt = _deckPointAt(e);
    if (pt) { _deckOpenPoint(pt.id); return; }
    const hit = _deckHitAt(e);
    _deckPinnedId = hit && hit.stage.id !== _deckPinnedId ? hit.stage.id : null;
    _setDeckHover(_deckPinnedId);
  });
  document.addEventListener('map-zoom-changed', _syncDeckFrontTransform);

  // 사진 패널: 패널→지도 복귀는 지도 mousemove가 처리; 패널→외부면 패널 숨김
  document.addEventListener('mouseover', e => {
    const panel = document.getElementById('deck-photo-panel');
    if (!panel || panel.style.display === 'none') return;
    if (!panel.contains(e.target) && !mc.contains(e.target)) {
      _hideDeckPhotoPanel();
      _setDeckHover(_deckPinnedId);
    }
  }, { passive: true });
})();

function _renderDeckEditOverlay(svg, data, sw) {
  const o = data.outline;
  const r = Math.max(8, _mapNatW / 180);
  // 외곽선
  if (o.length >= 2) {
    svg.appendChild(_deckEl(o.length >= 3 ? 'polygon' : 'polyline', {
      points: _deckPts(o), fill: 'none', stroke: '#0f172a', 'stroke-width': sw,
      'stroke-dasharray': `${_mapNatW / 80} ${_mapNatW / 120}`, 'pointer-events': 'none',
    }));
  }
  if (_deckMode === 'work') return;
  // 외곽 꼭짓점 손잡이 (드래그로 이동)
  const isOutline = _deckMode === 'outline';
  o.forEach((p, i) => svg.appendChild(_deckEl('circle', {
    cx: p[0], cy: p[1], r: isOutline ? r : r * 0.8,
    fill: _deckDrag?.type === 'v' && _deckDrag.k === i ? '#2563eb' : '#fff',
    stroke: '#0f172a', 'stroke-width': sw,
  })));
  if (isOutline) return;
  // 경계선 + 드래그 손잡이
  if (o.length < 3) return;
  const ax = _deckAxis(data);
  const other = 1 - ax.axis;
  const ov = o.map(p => p[other]);
  const lo = Math.min(...ov) - r * 2, hi = Math.max(...ov) + r * 2;
  data.splits.forEach((s, k) => {
    const v = _deckTtoV(ax, s);
    const p1 = ax.axis === 1 ? [lo, v] : [v, lo];
    const p2 = ax.axis === 1 ? [hi, v] : [v, hi];
    svg.appendChild(_deckEl('line', {
      x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1],
      stroke: _deckDrag?.type === 's' && _deckDrag.k === k ? '#2563eb' : '#0f172a', 'stroke-width': sw * 1.4,
      'stroke-dasharray': `${sw * 4} ${sw * 2}`,
    }));
    [p1, p2].forEach(p => svg.appendChild(_deckEl('circle', {
      cx: p[0], cy: p[1], r: r * 1.2, fill: '#2563eb', stroke: '#fff', 'stroke-width': sw,
    })));
  });
}

// 오늘 날짜 "2026.10.18(일)" — 매트릭스 제목 옆에 표시, 날짜가 바뀌면 자동 갱신
function _deckTodayText() {
  const d = new Date();
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}` +
    `(${'일월화수목금토'[d.getDay()]})`;
}
setInterval(() => {
  const t = _deckTodayText();
  document.querySelectorAll('.deck-today').forEach(el => { if (el.textContent !== t) el.textContent = t; });
}, 60 * 1000);

// 공정 현황 고정(핀): 접속할 때마다 고정 상태로 시작, 해제는 이 화면을 연 동안에만 유지
// (저장하지 않음 → 다른 사용자·다음 접속에 영향 없음)
let _deckSummaryPinned = true;
window._deckToggleSummaryPin = function() {
  _deckSummaryPinned = !_deckSummaryPinned;
  const el = document.getElementById('deck-summary');
  if (!el) return;
  el.classList.toggle('pinned', _deckSummaryPinned);
  el.classList.toggle('open', _deckSummaryPinned);
  const btn = el.querySelector('.deck-pin');
  if (btn) {
    btn.classList.toggle('on', _deckSummaryPinned);
    btn.title = _deckSummaryPinned ? '고정 해제 (지도에 커서를 올리면 접혀요)' : '펼친 상태로 고정';
  }
};

function _renderDeckSummary(data) {
  const mc = document.getElementById('map-container');
  if (!mc) return;
  let el = document.getElementById('deck-summary');
  if (!data || data.outline.length < 3) { if (el) el.style.display = 'none'; return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'deck-summary';
    el.className = 'deck-summary open' + (_deckSummaryPinned ? ' pinned' : '');
    mc.appendChild(el);
  }
  // A. 전체 공사 흐름: 노면복공 ▶ 본굴착·구조물 ▶ 2차 공사
  const done = data.stages.filter(s => s.status === 'done').length;
  const phase = data.phase || 1;
  const bar = DECK_PHASES.map((name, i) => {
    const n = i + 1;
    const cls = n < phase ? 'is-done' : n === phase ? 'is-now' : 'is-todo';
    const sub = n === 1 && n === phase ? ` <b>${done}/${data.stages.length}단계</b>` : '';
    return `<span class="deck-phase ${cls}">${n < phase ? '✓' : n === phase ? '●' : '○'} ${name}${sub}</span>`;
  }).join('<span class="deck-phase-sep">▶</span>');

  // C. 단계 × 공종 진행 매트릭스 (호버 시 표시)
  const mark = { done: '<span class="m-done">✓</span>', now: '<span class="m-now">◐</span>', todo: '<span class="m-todo">○</span>' };
  const rows = data.stages.map(st =>
    `<tr><th>${_deckEsc(st.name)}</th>${DECK_STEPS.map((_, k) => {
      const ss = _deckStepState(st, k);
      const pct = ss === 'now' && k === 2 && +st.progress > 0 ? `<small>${st.progress}%</small>` : '';
      const badge = typeof _deckCheckBadge === 'function' ? _deckCheckBadge(data, st, k + 1) : '';
      const cs = st.pipes?.length && typeof _deckCheckSummary === 'function' ? _deckCheckSummary(data, st, k + 1) : null;
      const cnt = cs ? `<small class="deck-cnt${cs.complete ? ' all' : ''}">점검 ${cs.done}/${cs.total}</small>` : '';
      return `<td class="deck-cell" onclick="_deckOpenCheck('${st.id}', ${k + 1})" title="${_deckEsc(st.name)} ${DECK_STEPS[k].short} 점검">` +
        `${mark[ss]}${badge ? `<i class="deck-badge">${badge}</i>` : ''}${pct}${cnt}</td>`;
    }).join('')}</tr>`).join('');
  const matrix = `<div class="deck-matrix">
    <div class="deck-matrix-title">노면복공 공정 현황<span class="deck-today-wrap">📅 <span class="deck-today">${_deckTodayText()}</span> 기준</span></div>
    <table><thead><tr><th></th>${DECK_STEPS.map((s, k) => `<th title="${_deckEsc(s.full)}">${DECK_CIRCLED[k]}<br>${s.short}</th>`).join('')}</tr></thead>
    <tbody>${rows}</tbody></table>
    <div class="deck-matrix-legend">✓ 완료 · ◐ 진행중 · ○ 예정 &nbsp;|&nbsp; 점검: 🟢 이상없음 · ⚠️ 확인필요 · 🔴 기준미달<br>칸을 누르면 점검 항목을 보고 입력할 수 있어요</div>
  </div>`;

  const pin = `<button class="deck-pin${_deckSummaryPinned ? ' on' : ''}" title="${_deckSummaryPinned ? '고정 해제 (지도에 커서를 올리면 접혀요)' : '펼친 상태로 고정'}"` +
    ` onclick="event.stopPropagation(); _deckToggleSummaryPin()">📌</button>`;
  el.innerHTML = `<div class="deck-phase-bar" onclick="this.parentNode.classList.toggle('open')">${bar}${pin}</div>${matrix}`;
  el.style.display = '';
}

function _showDeckTooltip(st, e) {
  const tt = document.getElementById('map-pipe-tooltip');
  if (!tt) return;
  const meta = DECK_STATUS[st.status] || DECK_STATUS.plan;
  tt.innerHTML = `<strong style="color:#fff">${_deckEsc(st.name)}</strong> ` +
    (st.status === 'wip'
      ? `<span style="color:#fdba74">${meta.icon} ${_deckStepText(st)}</span>`
      : `<span style="color:${st.status === 'done' ? '#86efac' : '#cbd5e1'}">${meta.icon} ${meta.label}</span>`) +
    (st.status === 'done' && st.date ? `<br><span style="color:#cbd5e1">${_deckEsc(st.date)}</span>` : '');
  tt.style.display = 'block';
  if (e) { tt.style.left = (e.clientX + 14) + 'px'; tt.style.top = (e.clientY - 42) + 'px'; }
}

// ── 복공 사진 패널 ─────────────────────────────────────────────
function _showDeckPhotoPanel(st) {
  const panel = document.getElementById('deck-photo-panel');
  const inner = document.getElementById('deck-photo-panel-inner');
  if (!panel || !inner) return;

  const mc = document.getElementById('map-container');
  if (mc) {
    const r = mc.getBoundingClientRect();
    panel.style.top   = (r.top  + 8) + 'px';
    panel.style.right = (window.innerWidth - r.right + 8) + 'px';
  }

  const em     = window._editMode;
  const meta   = DECK_STATUS[st.status] || DECK_STATUS.plan;
  const photos = st.photos || [];

  const titleHtml = `
    <div style="padding:10px 12px 8px;border-bottom:1px solid #e2e8f0">
      <div style="font-size:13px;font-weight:700;color:#0d2b5e">${_deckEsc(st.name)}</div>
      <div style="font-size:11px;margin-top:2px;color:${st.status==='done'?'#16a34a':st.status==='wip'?'#c2410c':'#64748b'}">
        ${meta.icon} ${st.status==='wip' ? _deckStepText(st) : meta.label}${st.date?' · '+_deckEsc(st.date):''}
      </div>
    </div>`;

  let photosHtml = '';
  if (photos.length) {
    photosHtml = `<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:8px">`;
    photos.forEach((p, i) => {
      const url = typeof p === 'string' ? p : p.url;
      photosHtml += `
        <div style="position:relative;aspect-ratio:1;border-radius:6px;overflow:hidden;background:#f1f5f9">
          <img src="${_deckEsc(url)}" style="width:100%;height:100%;object-fit:cover;display:block;cursor:pointer"
            onclick="openLightbox('${_deckEsc(url)}')">
          ${em ? `<button onclick="event.stopPropagation();window._deckUnlinkPhoto('${_deckEsc(st.id)}',${i})"
            style="position:absolute;top:3px;right:3px;width:20px;height:20px;border-radius:50%;border:none;
            background:rgba(239,68,68,0.88);color:#fff;font-size:11px;cursor:pointer;line-height:1;padding:0">✕</button>` : ''}
        </div>`;
    });
    photosHtml += '</div>';
  } else {
    photosHtml = `<div style="padding:14px;text-align:center;color:#94a3b8;font-size:12px">사진 없음</div>`;
  }

  const addBtn = em ? `
    <div style="padding:0 8px 8px">
      <button onclick="window._deckOpenPhotoPicker('${_deckEsc(st.id)}')"
        style="width:100%;padding:7px;border-radius:6px;border:1.5px dashed #94a3b8;background:#f8fafc;
        color:#64748b;font-size:12px;cursor:pointer;box-sizing:border-box">
        📷 현장사진에서 추가
      </button>
    </div>` : '';

  inner.innerHTML = titleHtml + photosHtml + addBtn;
  panel.style.display = 'block';
}

function _hideDeckPhotoPanel() {
  const panel = document.getElementById('deck-photo-panel');
  if (panel) panel.style.display = 'none';
}

window._deckOpenPhotoPicker = async function(stageId) {
  const siteId = _deckSite();
  const data   = _getDeckData(siteId);
  const stage  = data.stages.find(s => s.id === stageId);
  if (!stage) return;

  const modal = document.getElementById('deck-pick-modal');
  const inner = document.getElementById('deck-pick-modal-inner');
  if (!modal || !inner) return;

  inner.innerHTML = '<div style="text-align:center;padding:24px;color:#64748b">사진 로딩 중…</div>';
  modal.style.display = 'flex';

  const allPhotos  = await listConstrPhotos(siteId).catch(() => []);
  const linkedUrls = new Set((stage.photos || []).map(p => typeof p === 'string' ? p : p.url));

  if (!allPhotos.length) {
    inner.innerHTML = `<div style="text-align:center;padding:24px;color:#94a3b8">
      현장사진 탭에 사진을 먼저 업로드해주세요.</div>`;
    return;
  }

  const gridItems = allPhotos.map(p => {
    const sel = linkedUrls.has(p.url);
    return `<div data-path="${_deckEsc(p.path)}" data-url="${_deckEsc(p.url)}" data-sel="${sel?'1':'0'}"
      onclick="window._deckPickToggle(this)"
      style="position:relative;aspect-ratio:1;border-radius:8px;overflow:hidden;cursor:pointer;
        border:3px solid ${sel?'#0d2b5e':'transparent'};box-sizing:border-box">
      <img src="${_deckEsc(p.url)}" style="width:100%;height:100%;object-fit:cover;display:block">
      ${sel?`<div style="position:absolute;top:4px;right:4px;width:20px;height:20px;border-radius:50%;
        background:#0d2b5e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px">✓</div>`:''}
    </div>`;
  }).join('');

  inner.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
      <h3 style="margin:0;font-size:15px;color:#0d2b5e">현장사진에서 선택</h3>
      <button onclick="document.getElementById('deck-pick-modal').style.display='none'"
        style="background:none;border:none;font-size:20px;cursor:pointer;color:#6b7280;line-height:1">✕</button>
    </div>
    <p style="font-size:12px;color:#64748b;margin:0 0 12px">클릭하여 선택·해제 — 선택한 사진이 복공 호버에 표시됩니다</p>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:16px">
      ${gridItems}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px">
      <button onclick="document.getElementById('deck-pick-modal').style.display='none'"
        style="padding:8px 16px;border-radius:7px;border:1px solid #cbd5e1;background:#fff;color:#374151;font-size:13px;cursor:pointer">취소</button>
      <button onclick="window._deckSavePickedPhotos('${_deckEsc(stageId)}')"
        style="padding:8px 18px;border-radius:7px;border:none;background:#0d2b5e;color:#fff;font-size:13px;font-weight:600;cursor:pointer">확인</button>
    </div>`;
};

window._deckPickToggle = function(el) {
  const sel = el.dataset.sel === '1';
  el.dataset.sel = sel ? '0' : '1';
  el.style.border = sel ? '3px solid transparent' : '3px solid #0d2b5e';
  const check = el.querySelector('div');
  if (sel && check) { check.remove(); }
  else if (!sel) {
    const c = document.createElement('div');
    c.style.cssText = 'position:absolute;top:4px;right:4px;width:20px;height:20px;border-radius:50%;' +
      'background:#0d2b5e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px';
    c.textContent = '✓';
    el.appendChild(c);
  }
};

window._deckSavePickedPhotos = async function(stageId) {
  const siteId = _deckSite();
  const data   = _getDeckData(siteId);
  const stage  = data.stages.find(s => s.id === stageId);
  if (!stage) return;

  const selected = [];
  document.querySelectorAll('#deck-pick-modal-inner [data-path]').forEach(el => {
    if (el.dataset.sel === '1') selected.push({ path: el.dataset.path, url: el.dataset.url });
  });
  stage.photos = selected;

  await _saveDeckData(siteId, data);
  document.getElementById('deck-pick-modal').style.display = 'none';
  _showDeckPhotoPanel(stage);
};

window._deckUnlinkPhoto = async function(stageId, idx) {
  const siteId = _deckSite();
  const data   = _getDeckData(siteId);
  const stage  = data.stages.find(s => s.id === stageId);
  if (!stage || !stage.photos) return;
  stage.photos.splice(idx, 1);
  await _saveDeckData(siteId, data);
  _showDeckPhotoPanel(stage);
};

// ── 편집 ──────────────────────────────────────────────────────
window.startDeckEdit = function() {
  if (typeof mapZoomReset === 'function') mapZoomReset();
  _deckDraft = JSON.parse(JSON.stringify(_getDeckData(_deckSite())));
  _deckSelId = _deckDraft.stages[0]?.id || null;
  _deckMode = _deckDraft.outline.length >= 3 ? 'split' : 'outline';
  _deckHistory = [];
  _deckEdit = true;
  _deckPinnedId = null;
  _setDeckHover(null);
  document.getElementById('zone-toggle-bar').style.display = 'none';
  document.getElementById('deck-edit-bar').style.display  = 'flex';
  document.getElementById('zone-click-overlay').style.display = 'block';
  _renderDeckEditBar();
  renderAllPipes();
};

window.cancelDeckEdit = function() {
  if (!_deckEdit) return;
  _deckEdit = false;
  _deckDraft = null;
  _deckDrag = null;
  document.getElementById('zone-toggle-bar').style.display = 'flex';
  document.getElementById('deck-edit-bar').style.display  = 'none';
  document.getElementById('zone-click-overlay').style.display = 'none';
  renderAllPipes();
};

window.saveDeckEdit = async function() {
  const siteId = _deckSite();
  if (_deckDraft.outline.length > 0 && _deckDraft.outline.length < 3) {
    alert('정거장 외곽은 꼭짓점 3개 이상 필요합니다.'); return;
  }
  try {
    await _saveDeckData(siteId, _deckNormalize(_deckDraft));
  } catch (e) { alert('복공 단계 저장 실패: ' + e.message); return; }
  cancelDeckEdit();
  setDeckShown(true);
};

window.deleteDeckAll = async function() {
  if (!confirm('이 현장의 복공 현황(외곽·단계·상태)을 모두 삭제할까요?\n삭제 후에는 되돌릴 수 없습니다.')) return;
  const siteId = _deckSite();
  try {
    await _saveDeckData(siteId, _deckDefault());
  } catch (e) { alert('복공 현황 삭제 실패: ' + e.message); return; }
  cancelDeckEdit();
};

function _deckSel() { return _deckDraft?.stages.find(s => s.id === _deckSelId); }

function _renderDeckEditBar() {
  if (!_deckDraft) return;
  const sel = document.getElementById('deck-stage-sel');
  sel.innerHTML = _deckDraft.stages.map(s =>
    `<option value="${s.id}"${s.id === _deckSelId ? ' selected' : ''}>${_deckEsc(s.name)}</option>`).join('');
  const st = _deckSel();
  document.getElementById('deck-status-sel').value = st?.status || 'plan';
  document.getElementById('deck-date-input').value = st?.date || '';
  document.getElementById('deck-memo-input').value = st?.memo || '';
  document.getElementById('deck-dir-sel').value = _deckDraft.dir;
  const isOutline = _deckMode === 'outline', isWork = _deckMode === 'work';
  document.getElementById('deck-mode-outline').classList.toggle('deck-mode-on', isOutline);
  document.getElementById('deck-mode-split').classList.toggle('deck-mode-on', _deckMode === 'split');
  document.getElementById('deck-mode-work').classList.toggle('deck-mode-on', isWork);
  document.getElementById('deck-outline-tools').style.display = isOutline ? 'flex' : 'none';
  document.getElementById('deck-work-tools').style.display = isWork ? 'flex' : 'none';
  document.getElementById('deck-tool-work').classList.toggle('deck-mode-on', _deckTool === 'work');
  document.getElementById('deck-tool-route').classList.toggle('deck-mode-on', _deckTool === 'route');
  document.getElementById('deck-tool-point').classList.toggle('deck-mode-on', _deckTool === 'point');
  const isWip = st?.status === 'wip';
  document.getElementById('deck-prog-tools').style.display = isWip ? 'flex' : 'none';
  document.getElementById('deck-step-sel').value = String(+st?.step || 1);
  document.getElementById('deck-phase-sel').value = String(_deckDraft.phase || 1);
  document.getElementById('deck-prog-input').value = +st?.progress || 0;
  document.getElementById('deck-prog-label').textContent = `${+st?.progress || 0}%`;
  document.getElementById('deck-prog-dir').value = st?.progDir || 'right';
  const list = document.getElementById('deck-work-list');
  // 모든 단계의 작업 표시 (선택 단계와 상관없이 삭제 가능)
  list.innerHTML = _deckDraft.stages.flatMap(s => (s.works || []).map((w, k) =>
    `<span class="deck-work-chip">${_deckEsc(`[${s.name}] ${w.icon || ''} ${w.text || ''}`)}` +
    `<button onclick="_deckDeleteWork('${s.id}', ${k})" title="삭제">✕</button></span>`)).join('') ||
    '<span style="font-size:11px;color:#94a3b8">작업 표시 없음</span>';
  document.getElementById('deck-hint').textContent = isOutline
    ? `① 빈 곳 클릭: 꼭짓점 추가 · 꼭짓점 드래그: 이동 · 꼭짓점 우클릭: 삭제 (현재 ${_deckDraft.outline.length}개)`
    : isWork
    ? (_deckTool === 'work'
      ? `③ [${st?.name || ''}] 지도 클릭: 작업 표시 추가 · 드래그: 이동 · ↔ 핸들 드래그: 작업 범위(원) · 핸들 우클릭: 범위 해제 · ✕ 또는 우클릭: 삭제`
      : _deckTool === 'point'
      ? '③ 지도 클릭: 점검 포인트 기록(이격거리·케이싱·점검자) · 기존 포인트 클릭: 수정/삭제'
      : `③ [${st?.name || ''}] 지도 클릭: 점검루트 지점 추가(순서대로) · 드래그: 이동 · 우클릭: 삭제`)
    : '② 파란 경계선 드래그: 단계 크기 조절 · 흰 꼭짓점 드래그: 외곽 수정 · 구역 클릭: 단계 선택';
}

let _deckTool = 'work'; // ③ 모드: 'work'(작업 표시) | 'route'(점검루트)

window._deckSetTool = function(tool) { _deckTool = tool; _renderDeckEditBar(); renderAllPipes(); };

// 작업 표시 삭제는 저장 버튼을 기다리지 않고 바로 DB에 반영 (다른 편집 중인 내용은 건드리지 않음)
async function _deckRemoveWork(sid, k, ask) {
  const st = _deckDraft?.stages.find(s => s.id === sid);
  const w = st?.works?.[k];
  if (!w) return;
  if (ask && !confirm(`[${st.name}] '${w.icon || ''} ${w.text || ''}' 작업 표시를 삭제할까요?`)) return;
  st.works.splice(k, 1);
  _renderDeckEditBar();
  renderAllPipes();
  const siteId = _deckSite();
  const saved = JSON.parse(JSON.stringify(_getDeckData(siteId)));
  const ss = saved.stages.find(s => s.id === sid);
  if (!ss) return;
  ss.works = (ss.works || []).filter(o => !(o.x === w.x && o.y === w.y && o.text === w.text && o.icon === w.icon));
  try { await _saveDeckData(siteId, saved); }
  catch (e) { alert('작업 표시 삭제 저장 실패: ' + e.message); }
}

window._deckDeleteWork = function(sid, k) { _deckRemoveWork(sid, k, true); };

window._deckClearRoute = function() {
  const st = _deckSel();
  if (!st || !(st.route || []).length || !confirm(`${st.name} 점검루트를 지울까요?`)) return;
  st.route = [];
  renderAllPipes();
};

window._deckSetProgress = function(v) {
  const st = _deckSel();
  if (!st) return;
  st.progress = Math.round(+v);
  document.getElementById('deck-prog-label').textContent = `${st.progress}%`;
  renderAllPipes();
};

window._deckSetMode = function(mode) {
  if (mode !== 'outline' && _deckDraft.outline.length < 3) { alert('먼저 정거장 외곽을 꼭짓점 3개 이상으로 그려주세요.'); return; }
  _deckMode = mode;
  if (mode === 'work' && _deckSel()?.status !== 'wip') {
    const wip = _deckDraft.stages.find(s => s.status === 'wip');
    if (wip) _deckSelId = wip.id;
  }
  _renderDeckEditBar();
  renderAllPipes();
};

window._deckSelectStage = function(id) { _deckSelId = id; _renderDeckEditBar(); renderAllPipes(); };

window._deckSetField = function(field, value) {
  const st = _deckSel();
  if (!st) return;
  st[field] = field === 'step' ? +value : value;
  if (field === 'status') _renderDeckEditBar();
  renderAllPipes();
};

window._deckSetPhase = function(v) { _deckDraft.phase = +v; renderAllPipes(); };

window._deckSetDir = function(dir) { _deckDraft.dir = dir; renderAllPipes(); };

window._deckAddStage = function() {
  const n = _deckDraft.stages.length + 1;
  const name = (prompt('단계 이름', `${n}단계`) || '').trim();
  if (!name) return;
  const st = { id: 'd' + Date.now(), name, status: 'plan', date: '', memo: '' };
  _deckDraft.stages.push(st);
  _deckDraft.splits = _deckEvenSplits(_deckDraft.stages.length);
  _deckSelId = st.id;
  _renderDeckEditBar();
  renderAllPipes();
};

window._deckDeleteStage = function() {
  const st = _deckSel();
  if (!st) return;
  if (_deckDraft.stages.length <= 1) { alert('단계는 1개 이상 필요합니다.'); return; }
  if (!confirm(`'${st.name}' 단계를 삭제할까요? (경계는 균등하게 다시 나뉩니다)`)) return;
  _deckDraft.stages = _deckDraft.stages.filter(s => s.id !== st.id);
  _deckDraft.splits = _deckEvenSplits(_deckDraft.stages.length);
  _deckSelId = _deckDraft.stages[0].id;
  _renderDeckEditBar();
  renderAllPipes();
};

window._deckEvenOut = function() {
  _deckDraft.splits = _deckEvenSplits(_deckDraft.stages.length);
  renderAllPipes();
};

function _deckSnapshot() { _deckHistory.push(JSON.stringify(_deckDraft.outline)); }

window._deckUndoPoint = function() {
  if (_deckHistory.length) _deckDraft.outline = JSON.parse(_deckHistory.pop());
  else _deckDraft.outline.pop();
  _renderDeckEditBar(); renderAllPipes();
};
window._deckClearOutline = function() { _deckSnapshot(); _deckDraft.outline = []; _renderDeckEditBar(); renderAllPipes(); };

// 새 꼭짓점을 둘레가 가장 적게 늘어나는 변 사이에 끼워 넣음 (외곽 3개 미만이면 끝에 추가)
function _deckInsertVertex(x, y) {
  const o = _deckDraft.outline;
  if (o.length < 3) { o.push([x, y]); return; }
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let best = 0, bestCost = Infinity;
  o.forEach((a, i) => {
    const b = o[(i + 1) % o.length];
    const cost = d(a, [x, y]) + d([x, y], b) - d(a, b);
    if (cost < bestCost) { bestCost = cost; best = i; }
  });
  o.splice(best + 1, 0, [x, y]);
}

// 작업 표시(모든 단계) / 루트 지점(선택 단계) 근처 → { type:'w'|'r', k, sid }
function _deckNearDetail(x, y) {
  if (!_deckDraft) return null;
  const thr = Math.max(14, _mapNatW / 90);
  let hit = null, bestD = thr;
  _deckDraft.stages.forEach(s => (s.works || []).forEach((w, k) => {
    const d = Math.hypot(w.x - x, w.y - y);
    if (d < bestD) { bestD = d; hit = { type: 'w', k, sid: s.id }; }
    // 반경 핸들 (작업 표시 도구일 때만 보임)
    if (_deckTool === 'work') {
      const [hx, hy] = _deckWorkHandle(w);
      const dh = Math.hypot(hx - x, hy - y);
      if (dh < bestD) { bestD = dh; hit = { type: 'wr', k, sid: s.id }; }
    }
  }));
  const st = _deckSel();
  (st?.route || []).forEach((q, k) => {
    const d = Math.hypot(q[0] - x, q[1] - y);
    if (d < bestD) { bestD = d; hit = { type: 'r', k, sid: st.id }; }
  });
  return hit;
}
function _deckStageById(sid) { return _deckDraft.stages.find(s => s.id === sid); }

function _deckNearVertex(x, y) {
  const thr = Math.max(14, _mapNatW / 90);
  let best = -1, bestD = thr;
  _deckDraft.outline.forEach((p, i) => { const d = Math.hypot(p[0] - x, p[1] - y); if (d < bestD) { bestD = d; best = i; } });
  return best;
}

// 화면 좌표 → 지도 원본 좌표 (편집 시작 때 줌 초기화됨)
function _deckEvtXY(e) {
  const img  = document.getElementById('map-img');
  const rect = img.getBoundingClientRect();
  return [(e.clientX - rect.left) * (_mapNatW / img.clientWidth),
          (e.clientY - rect.top)  * (_mapNatH / img.clientHeight)];
}

// _onZoneOverlayClick에서 호출 → true면 처리 완료
function _onDeckMapClick(x, y) {
  if (!_deckEdit) return false;
  if (_deckDragged) { _deckDragged = false; return true; }
  if (_deckMode === 'outline') {
    if (_deckNearVertex(x, y) >= 0) return true;
    _deckSnapshot();
    _deckInsertVertex(x, y);
  } else if (_deckMode === 'work' && _deckTool === 'point') {
    const near = _deckNearPoint(x, y);
    _deckOpenPoint(near ? near.id : null, x, y);
    return true;
  } else if (_deckMode === 'work') {
    const st = _deckSel();
    if (!st || _deckNearDetail(x, y)) return true;
    if (_deckTool === 'route') {
      (st.route = st.route || []).push([Math.round(x), Math.round(y)]);
    } else {
      const icon = document.getElementById('deck-work-icon').value;
      const text = (prompt('작업 내용', DECK_WORK_ICONS[icon] || '작업 중') || '').trim();
      if (!text) return true;
      (st.works = st.works || []).push({ x: Math.round(x), y: Math.round(y), icon, text });
    }
  } else {
    const hit = _deckStrips(_deckDraft).find(s => _deckPointIn(s.pts, x, y));
    if (hit) _deckSelId = hit.stage.id;
  }
  _renderDeckEditBar();
  renderAllPipes();
  return true;
}

// 경계선 / 외곽 꼭짓점 드래그
(function _bindDeckDrag() {
  const ov = document.getElementById('zone-click-overlay');
  if (!ov) return;
  let raf = 0;
  ov.addEventListener('pointerdown', e => {
    if (!_deckEdit || e.button === 2) return;
    const [x, y] = _deckEvtXY(e);
    let target = null;
    if (_deckMode === 'work') {
      target = _deckNearDetail(x, y);
      if (!target) return;
      _deckDrag = target; _deckDragged = false;
      ov.setPointerCapture(e.pointerId); e.preventDefault();
      return;
    }
    // 단계 나누기 모드: 경계선 우선
    if (_deckMode === 'split' && _deckDraft.outline.length >= 3) {
      const ax = _deckAxis(_deckDraft);
      const t = _deckVtoT(ax, ax.axis === 1 ? y : x);
      let bestD = Math.max(14, _mapNatW / 90) / ax.span;
      _deckDraft.splits.forEach((s, k) => { const d = Math.abs(s - t); if (d < bestD) { bestD = d; target = { type: 's', k }; } });
    }
    if (!target) {
      const v = _deckNearVertex(x, y);
      if (v >= 0) { _deckSnapshot(); target = { type: 'v', k: v }; }
    }
    if (!target) return;
    _deckDrag = target;
    _deckDragged = false;
    ov.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  ov.addEventListener('pointermove', e => {
    if (!_deckDrag) return;
    const [x, y] = _deckEvtXY(e);
    if (_deckDrag.type === 'v') {
      _deckDraft.outline[_deckDrag.k] = [Math.round(x), Math.round(y)];
    } else if (_deckDrag.type === 'w') {
      Object.assign(_deckStageById(_deckDrag.sid).works[_deckDrag.k], { x: Math.round(x), y: Math.round(y) });
    } else if (_deckDrag.type === 'wr') {
      // 핸들을 중심 가까이로 가져오면 범위 해제(점 표시로 돌아감)
      const w = _deckStageById(_deckDrag.sid).works[_deckDrag.k];
      const d = Math.round(Math.hypot(x - w.x, y - w.y));
      w.r = d < _deckWorkHandleOff() * 0.6 ? 0 : d;
    } else if (_deckDrag.type === 'r') {
      _deckStageById(_deckDrag.sid).route[_deckDrag.k] = [Math.round(x), Math.round(y)];
    } else {
      const ax = _deckAxis(_deckDraft);
      const sp = _deckDraft.splits, k = _deckDrag.k;
      const min = (sp[k - 1] ?? 0) + 0.03, max = (sp[k + 1] ?? 1) - 0.03;
      sp[k] = Math.min(max, Math.max(min, _deckVtoT(ax, ax.axis === 1 ? y : x)));
    }
    _deckDragged = true;
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderAllPipes(); });
  });
  const end = () => {
    if (!_deckDrag) return;
    if (_deckDrag.type === 'v' && !_deckDragged) _deckHistory.pop(); // 클릭만 했으면 스냅샷 취소
    _deckDrag = null;
    renderAllPipes();
  };
  ov.addEventListener('pointerup', end);
  ov.addEventListener('pointercancel', end);
  // 외곽 모드: 꼭짓점 우클릭 삭제
  ov.addEventListener('contextmenu', e => {
    if (!_deckEdit) return;
    if (_deckMode === 'work') {
      e.preventDefault();
      const [wx, wy] = _deckEvtXY(e);
      const hit = _deckNearDetail(wx, wy);
      if (!hit) return;
      if (hit.type === 'w') { _deckRemoveWork(hit.sid, hit.k, true); return; }
      if (hit.type === 'wr') {
        _deckStageById(hit.sid).works[hit.k].r = 0;
        renderAllPipes();
        return;
      }
      _deckStageById(hit.sid).route.splice(hit.k, 1);
      _renderDeckEditBar();
      renderAllPipes();
      return;
    }
    if (_deckMode !== 'outline') return;
    e.preventDefault();
    const [x, y] = _deckEvtXY(e);
    const v = _deckNearVertex(x, y);
    if (v < 0) return;
    _deckSnapshot();
    _deckDraft.outline.splice(v, 1);
    _renderDeckEditBar();
    renderAllPipes();
  });
})();

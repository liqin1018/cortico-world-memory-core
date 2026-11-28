/* 记忆地图前端：无框架、无依赖，数据全部来自本机 /api/*。 */

const $ = (sel, root = document) => root.querySelector(sel);

const KINDS = [
  { id: 'fact', label: '事实', css: '--k-fact' },
  { id: 'self', label: '她自己', css: '--k-self' },
  { id: 'episode', label: '经历', css: '--k-episode' },
  { id: 'promise', label: '承诺', css: '--k-promise' },
  { id: 'note', label: '临时', css: '--k-note' },
];

/** 原文页一次渲染多少条。7 天窗口实测稳定在 1000 条上下，全量拼 DOM 会卡。 */
const TURNS_PAGE = 200;

const S = {
  snap: null,
  view: 'graph',
  query: '',
  kinds: new Set(),
  minWeight: 0,
  range: 'all',
  tag: null,
  selected: null,
  editing: false,
  sort: { key: 'createdAt', dir: -1 },
  docs: null,
  docsLoading: false,
  docSel: null,
  docText: null,
  showLabels: true,
  starfield: localStorage.getItem('mcore-stars') === '1',
  inspCollapsed: (localStorage.getItem('mcore-insp') ?? 'off') === 'off',
  status: 'active', // active | all | retired
  scope: null,
  maintenance: null,
  health: null,
  withArchive: localStorage.getItem('mcore-archive') === '1',
  archive: null,
  archiveQ: '',
  turnsLimit: TURNS_PAGE,
};

/** 视图清单：加一个视图只要在这里加名字，HTML 里加 tab 和容器。 */
const VIEWS = ['galaxy', 'graph', 'timeline', 'table', 'turns', 'docs', 'health'];

const el = {
  search: $('#search'),
  searchClear: $('#search-clear'),
  metrics: $('#metrics'),
  rail: $('#rail'),
  inspector: $('#inspector'),
  inspBody: $('#insp-body'),
  inspStub: $('#insp-stub'),
  statusCount: $('#status-count'),
  statusSite: $('#status-site'),
  brandSub: $('#brand-sub'),
  modal: $('#modal'),
  modalTitle: $('#modal-title'),
  modalBody: $('#modal-body'),
  modalFoot: $('#modal-foot'),
  toast: $('#toast'),
  menu: $('#menu'),
};

const narrowFilters = matchMedia('(max-width: 980px)');
const narrowInspector = matchMedia('(max-width: 899px)');
const atlasPage = document.body.classList.contains('atlas-app');
if (atlasPage) S.inspCollapsed = narrowInspector.matches;

/* ── 小工具 ─────────────────────────────────────────── */

const pad = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

function kindOf(id) {
  return KINDS.find((k) => k.id === id) ?? { id, label: id, css: '--ink-dim' };
}

function color(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
}

let PALETTE = null;
function palette() {
  if (PALETTE) return PALETTE;
  PALETTE = {
    ink: color('--ink'),
    line: color('--line-strong'),
    paper: color('--paper-2'),
    kinds: Object.fromEntries(KINDS.map((k) => [k.id, color(k.css)])),
  };
  return PALETTE;
}
function invalidatePalette() {
  PALETTE = null;
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dayKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayLabel(key) {
  const today = dayKey(new Date().toISOString());
  const yesterday = dayKey(new Date(Date.now() - 86400000).toISOString());
  if (key === today) return '今天';
  if (key === yesterday) return '昨天';
  const [y, m, d] = key.split('-');
  const date = new Date(Number(y), Number(m) - 1, Number(d));
  const week = '日一二三四五六'[date.getDay()];
  return `${m} 月 ${d} 日 · 周${week}`;
}

function relative(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.round(diff / 3600_000)} 小时前`;
  const days = Math.round(diff / 86400_000);
  return days < 30 ? `${days} 天前` : `${Math.round(days / 30)} 个月前`;
}

function tokens(q) {
  return String(q ?? '')
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function matches(text, toks) {
  if (!toks.length) return true;
  const hay = text.toLowerCase();
  return toks.every((t) => hay.includes(t));
}

function highlight(text, q) {
  const toks = tokens(q).filter((t) => t.length > 0);
  let html = esc(text);
  if (!toks.length) return html;
  const pattern = toks
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  try {
    html = html.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
  } catch {
    /* 正则出错就原样 */
  }
  return html;
}

function toast(msg, isErr = false) {
  el.toast.textContent = msg;
  el.toast.classList.toggle('err', isErr);
  el.toast.setAttribute('role', isErr ? 'alert' : 'status');
  el.toast.setAttribute('aria-live', isErr ? 'assertive' : 'polite');
  el.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.toast.hidden = true;
  }, isErr ? 4200 : 1900);
}

/** 带撤销按钮的提示条：10 秒内点一下，把刚才删的整包灌回来。 */
function toastUndo(msg, onUndo, ms = 10000) {
  el.toast.innerHTML = `<span>${esc(msg)}</span><button type="button" class="toast-undo">撤销</button>`;
  el.toast.classList.remove('err');
  el.toast.setAttribute('role', 'status');
  el.toast.setAttribute('aria-live', 'polite');
  el.toast.hidden = false;
  clearTimeout(toast._t);
  el.toast.querySelector('.toast-undo')?.addEventListener('click', async () => {
    el.toast.hidden = true;
    clearTimeout(toast._t);
    await onUndo();
  });
  toast._t = setTimeout(() => {
    el.toast.hidden = true;
  }, ms);
}

/**
 * 彻底删除：先把要删的摆出来确认，删完 10 秒内可撤销。
 * 撤销走 /api/import（只加不覆盖），所以不会把后来新写的记忆冲掉。
 */
async function purgeWithUndo(ids) {
  const victims = ids.map((id) => cards().find((c) => c.id === id)).filter(Boolean);
  if (!victims.length) return 0;
  const preview = victims.slice(0, 5).map((c) => `· ${c.text.slice(0, 40)}`).join('\n');
  const more = victims.length > 5 ? `\n…还有 ${victims.length - 5} 条` : '';
  if (!confirm(`彻底删除这 ${victims.length} 条？\n\n${preview}${more}\n\n删了之后 10 秒内可以撤销。`)) return 0;
  const res = await api('/api/purge', { method: 'POST', body: JSON.stringify({ ids }) });
  const removed = Number(res.removed ?? 0);
  toastUndo(`删了 ${removed} 条`, async () => {
    try {
      await api('/api/import', { method: 'POST', body: JSON.stringify({ cards: victims }) });
      await load();
      toast('已撤销');
    } catch (err) {
      toast(`撤销失败：${err.message}`, true);
    }
  });
  return removed;
}

// 服务端把一次性令牌写进首页的 meta，写接口靠它认「这是自己发的页面」
const TOKEN = document.querySelector('meta[name="mcore-token"]')?.content ?? '';

async function api(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { 'x-mcore-token': TOKEN } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      const body = await res.json();
      if (body && body.error) msg = body.error;
    } catch {
      /* 非 JSON */
    }
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  const type = res.headers.get('content-type') ?? '';
  return type.includes('application/json') ? res.json() : res.text();
}

/* ── 主题 ───────────────────────────────────────────── */

function readThemeHandoff() {
  const hash = location.hash.replace(/^#/, '');
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const raw = params.get('cortico-theme');
  if (!raw) return null;
  try {
    const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(b64));
    return json && json.palette ? json : null;
  } catch {
    return null;
  }
}

function applyTheme() {
  invalidatePalette();
  const root = document.documentElement;
  // 调试/截图用：?theme=light|dark|auto 直接定死
  const forced = new URLSearchParams(location.search).get('theme');
  const saved = forced ?? localStorage.getItem('mcore-mode') ?? 'auto';
  // 用户手动选过就听用户的：宿主主题快照不再覆盖，否则按钮点了没反应
  const handoff = saved === 'auto' ? readThemeHandoff() : null;
  if (handoff) {
    root.dataset.mode = handoff.appearance === 'light' ? 'light' : 'dark';
    for (const [key, value] of Object.entries(handoff.palette)) {
      if (/^#[0-9a-f]{3,8}$/i.test(String(value))) root.style.setProperty(`--${key}`, value);
    }
    return;
  }
  root.dataset.mode = saved === 'light' ? 'light' : saved === 'dark' ? 'dark' : 'auto';
}

/** 现在屏幕上到底是什么样：auto 和宿主快照都折算成 light / dark。 */
function currentAppearance() {
  const mode = document.documentElement.dataset.mode;
  if (mode === 'light' || mode === 'dark') return mode;
  return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

$('#btn-theme').addEventListener('click', () => {
  // 按「屏幕上现在是什么」翻面：每次都一定看得见变化，
  // 不会出现「本来是浅色，点了先跳到 auto 还是浅色，以为坏了」。
  const next = currentAppearance() === 'light' ? 'dark' : 'light';
  localStorage.setItem('mcore-mode', next);
  document.documentElement.removeAttribute('style');
  applyTheme();
  render();
  toast(next === 'light' ? '浅色' : '深色');
});

/* ── 数据与筛选 ─────────────────────────────────────── */

async function load({ quiet = false } = {}) {
  const busy = () => S.editing || !el.modal.hidden || (immersiveAtlas() && el.inspector.contains(document.activeElement));
  if (quiet && busy()) return;
  try {
    const snap = await api('/api/snapshot');
    if (quiet && busy()) return;
    S.snap = snap;
    render();
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('mcore:snapshot', { detail: snap }));
    }
  } catch (err) {
    toast(`读不到数据：${err.message}`, true);
  }
}

function cards() {
  return S.snap?.cards ?? [];
}

function isRetired(c) {
  return c.status === 'retired';
}

function liveCards() {
  return cards().filter((c) => !isRetired(c));
}

function filtered() {
  const toks = tokens(S.query);
  const cutoff = S.range === 'all' ? 0 : Date.now() - Number(S.range) * 86400000;
  return cards().filter((c) => {
    if (S.status === 'active' && isRetired(c)) return false;
    if (S.status === 'retired' && !isRetired(c)) return false;
    if (S.scope && (c.scope ?? 'main') !== S.scope) return false;
    if (S.kinds.size && !S.kinds.has(c.kind)) return false;
    if (c.weight < S.minWeight) return false;
    if (cutoff && Date.parse(c.createdAt) < cutoff) return false;
    if (S.tag && !c.tags.includes(S.tag)) return false;
    if (toks.length && !matches(`${c.text} ${c.tags.join(' ')}`, toks)) return false;
    return true;
  });
}

function selectedCard() {
  if (!S.selected) return null;
  return cards().find((c) => c.id === S.selected) ?? null;
}

/* ── 右栏折叠 ───────────────────────────────────────── */

function applyInspState() {
  const off = inspectorCollapsed();
  document.body.dataset.insp = off ? 'off' : 'on';
  const badge = $('#stub-count');
  if (badge) badge.textContent = String(filtered().length);
  const details = $('#btn-details');
  if (details) {
    const story = immersiveAtlas();
    const name = story ? (atlasFiltered() ? '筛选结果' : '观察记录') : '详情';
    if (story) $('#story-inspector-name').textContent = name;
    details.setAttribute('aria-expanded', String(!off));
    details.title = off ? name : story ? '关闭浮层' : '关闭详情';
    details.setAttribute('aria-label', off ? `打开${name}` : details.title);
  }
}

function setInspCollapsed(off) {
  if (immersiveAtlas()) storyInspCollapsed = off;
  else {
    S.inspCollapsed = off;
    localStorage.setItem('mcore-insp', off ? 'off' : 'on');
  }
  if (!off && narrowFilters.matches) setFiltersOpen(false);
  applyInspState();
}

function setFiltersOpen(open) {
  const next = Boolean(open) && (atlasPage || narrowFilters.matches);
  if (next && narrowInspector.matches) setInspCollapsed(true);
  $('#atlas-filter')?.setAttribute('aria-expanded', String(next));
  document.body.dataset.filters = next ? 'open' : 'closed';
  const btn = $('#btn-filters');
  if (btn) {
    btn.setAttribute('aria-expanded', String(next));
    btn.setAttribute('aria-label', next ? '关闭筛选' : '打开筛选');
    btn.title = next ? '关闭筛选' : '筛选';
  }
}

function selectCard(id, { scroll = false, trigger = document.activeElement } = {}) {
  if (immersiveAtlas() && !el.inspector.contains(trigger)) storyReturnFocus = trigger;
  if (atlasPage && !S.selected && id) atlasResultsScroll = el.inspBody.scrollTop;
  S.selected = id ?? null;
  S.editing = false;
  if (id && narrowFilters.matches) setFiltersOpen(false);
  setInspCollapsed(!id && !atlasPage);
  renderStage();
  renderInspector();
  renderStatus();
  if (atlasPage) el.inspBody.scrollTop = id ? 0 : atlasResultsScroll;
  if (immersiveAtlas()) $('#story-inspector-close').focus({ preventScroll: true });
  if (scroll && id) {
    document.querySelector(`.tl-item[data-id="${id}"], tr[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

function bindInspCollapse() {
  const btn = $('#btn-insp-collapse');
  if (btn) btn.addEventListener('click', () => setInspCollapsed(true));
}

function closeStoryInspector() {
  S.selected = null;
  S.editing = false;
  setInspCollapsed(true);
  orbitAtlas?.update(null, Boolean(S.query));
  const target = storyReturnFocus;
  (target?.getClientRects().length ? target : $('#btn-details')).focus({ preventScroll: true });
  storyReturnFocus = null;
}

function toggleInspector() {
  if (immersiveAtlas() && !inspectorCollapsed()) return closeStoryInspector();
  setInspCollapsed(!inspectorCollapsed());
  if (!inspectorCollapsed()) {
    renderInspector();
    if (immersiveAtlas()) {
      storyReturnFocus = $('#btn-details');
      $('#story-inspector-close').focus({ preventScroll: true });
    }
  }
}

/* ── 顶栏指标 ───────────────────────────────────────── */

function renderMetrics() {
  const st = S.snap?.stats;
  if (!st) {
    el.metrics.innerHTML = '';
    return;
  }
  const max = Math.max(1, ...st.byDay.map((d) => d.n));
  const spark = st.byDay
    .map((d, i) => `<i class="${i === st.byDay.length - 1 ? 'today' : ''}" style="height:${Math.max(2, (d.n / max) * 28)}px" title="${d.day} · ${d.n} 条"></i>`)
    .join('');
  const items = [
    { label: '记忆', value: st.total, unit: '条' },
    { label: '未完成承诺', value: st.openPromises, unit: st.overdue ? `含逾期 ${st.overdue}` : '条', tone: st.overdue ? 'warn' : '' },
    { label: '今天新增', value: st.todayNew, unit: '条' },
    { label: '近 7 天', value: st.weekNew, unit: '条' },
    { label: '平均权重', value: st.avgWeight.toFixed(2), unit: '' },
    { label: '对话原文', value: (S.snap.turns ?? []).length, unit: S.snap.archive?.days ? `行 · 归档 ${S.snap.archive.days} 天` : '行' },
    { label: '工作区文件', value: S.snap.docs?.count ?? 0, unit: '个', tone: S.snap.docs?.enabled ? '' : '' },
  ];
  el.metrics.innerHTML =
    items
      .map(
        (m) =>
          `<div class="metric ${m.tone ?? ''}"><span class="label">${m.label}</span><span class="value">${esc(String(m.value))}${
            m.unit ? `<small>${esc(m.unit)}</small>` : ''
          }</span></div>`,
      )
      .join('') + `<div class="spark" title="近 14 天新增">${spark}</div>`;
}

/* ── 左栏筛选 ───────────────────────────────────────── */

function renderRail() {
  const st0 = S.snap?.stats;
  // 类型计数跟着「状态」走：看已退休时，数字也是已退休的
  const all = cards().filter((c) =>
    S.status === 'active' ? !isRetired(c) : S.status === 'retired' ? isRetired(c) : true,
  );
  const counts = {};
  for (const c of all) counts[c.kind] = (counts[c.kind] || 0) + 1;
  const tagCount = new Map();
  for (const c of all) for (const t of c.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  const topTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
  const st = S.snap?.state;
  const pro = S.snap?.proactive;

  el.rail.innerHTML = `
    <section>
      <h3>状态</h3>
      <div class="seg" id="status-seg">
        ${[
          ['active', '在用'],
          ['all', '全部'],
          ['retired', `已退休${st0?.retired ? `<span class="n">${st0.retired}</span>` : ''}`],
        ]
          .map(([v, label]) => `<button data-status="${v}" class="${S.status === v ? 'on' : ''}">${label}</button>`)
          .join('')}
      </div>
      <div class="hint">已退休的不参与检索，可随时恢复</div>
    </section>

    <section>
      <h3>类型</h3>
      <div class="chip-list">
        ${KINDS.map(
          (k) =>
            `<button class="chip ${S.kinds.has(k.id) ? 'on' : ''}" data-kind="${k.id}">
               <span class="dot" style="background:var(${k.css})"></span>${k.label}
               <span class="n">${counts[k.id] ?? 0}</span>
             </button>`,
        ).join('')}
      </div>
      <div class="hint">点一下只看这类，再点取消</div>
    </section>

    ${
      (st0?.scopes ?? []).length > 1
        ? `<section>
            <h3>记忆域</h3>
            <div class="chip-list">
              ${(st0?.scopes ?? [])
                .map(
                  (x) =>
                    `<button class="chip ${S.scope === x.scope ? 'on' : ''}" data-scope="${esc(x.scope)}">${esc(
                      x.scope === 'main' ? '自己写的' : x.scope === 'import' ? '旧插件导入' : x.scope,
                    )}<span class="n">${x.n}</span></button>`,
                )
                .join('')}
            </div>
            <div class="hint">${S.scope ? '只看这一域，点一下取消' : '按记忆来源分开看'}</div>
          </section>`
        : ''
    }

    <section>
      <h3>权重下限</h3>
      <div class="field">
        <input id="w-range" type="range" min="0" max="1" step="0.05" value="${S.minWeight}" />
        <div class="row" style="justify-content:space-between;font-size:11px;color:var(--ink-dim)">
          <span>全部</span><b id="w-value" style="color:var(--ink-soft)">≥ ${S.minWeight.toFixed(2)}</b><span>重要</span>
        </div>
      </div>
    </section>

    <section>
      <h3>时间</h3>
      <div class="seg" id="range-seg">
        ${[
          ['all', '全部'],
          ['7', '7 天'],
          ['30', '30 天'],
          ['90', '90 天'],
        ]
          .map(([v, label]) => `<button data-range="${v}" class="${S.range === v ? 'on' : ''}">${label}</button>`)
          .join('')}
      </div>
    </section>

    <section>
      <h3>标签 ${S.tag ? `<button class="chip-btn" id="tag-clear" style="float:right">清除</button>` : ''}</h3>
      <div class="chip-list">
        ${topTags.length
          ? topTags
              .map(([t, n]) => `<button class="chip ${S.tag === t ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)}<span class="n">${n}</span></button>`)
              .join('')
          : '<span class="hint">还没有标签</span>'}
      </div>
    </section>

    <section>
      <h3>她此刻</h3>
      <div class="status-card">
        <div class="line"><span>精力</span><b>${Math.round(st?.energy ?? 0)}</b></div>
        <div class="meter"><i style="width:${clamp(st?.energy ?? 0, 0, 100)}%"></i></div>
        <div class="line"><span>心情</span><b>${Math.round(st?.mood ?? 0)}</b></div>
        <div class="meter"><i style="width:${clamp(st?.mood ?? 0, 0, 100)}%;background:var(--warn)"></i></div>
        <div class="line"><span>在做</span><b>${esc(st?.activity ?? '—')}</b></div>
        <div class="line"><span>在哪</span><b>${esc(st?.location || '—')}</b></div>
        <div class="line"><span>主动开口</span><b>${pro?.enabled ? `今天 ${pro.count}/${pro.cap || '∞'}` : '关'}</b></div>
        <div class="line"><span>下次</span><b>${pro?.dueAt ? fmtTime(pro.dueAt) : '未安排'}</b></div>
      </div>
    </section>
  `;

  const w = $('#w-range', el.rail);
  if (w) {
    w.addEventListener('input', () => {
      S.minWeight = Number(w.value);
      $('#w-value', el.rail).textContent = `≥ ${S.minWeight.toFixed(2)}`;
      renderStage();
      renderStatus();
    });
  }
}

el.rail.addEventListener('click', (event) => {
  const done = () => {
    render();
    setFiltersOpen(false);
  };
  const kindBtn = event.target.closest('[data-kind]');
  if (kindBtn) {
    const id = kindBtn.dataset.kind;
    if (S.kinds.has(id)) S.kinds.delete(id);
    else S.kinds.add(id);
    done();
    return;
  }
  const tagBtn = event.target.closest('[data-tag]');
  if (tagBtn) {
    const t = tagBtn.dataset.tag;
    S.tag = S.tag === t ? null : t;
    done();
    return;
  }
  if (event.target.id === 'tag-clear') {
    S.tag = null;
    done();
    return;
  }
  const rangeBtn = event.target.closest('[data-range]');
  if (rangeBtn) {
    S.range = rangeBtn.dataset.range;
    done();
    return;
  }
  const statusBtn = event.target.closest('[data-status]');
  if (statusBtn) {
    S.status = statusBtn.dataset.status;
    done();
    return;
  }
  const scopeBtn = event.target.closest('[data-scope]');
  if (scopeBtn) {
    S.scope = S.scope === scopeBtn.dataset.scope ? null : scopeBtn.dataset.scope;
    done();
  }
});

/* ── 图谱 ───────────────────────────────────────────── */

class Graph {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.nodes = [];
    this.links = [];
    this.view = { x: 0, y: 0, k: 1 };
    this.alpha = 1;
    this.hover = null;
    this.dragNode = null;
    this.panning = false;
    this.last = null;
    this.frame = 0;
    this.fitted = false;
    this.onSelect = null;
    this.bind();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.resize();
  }

  bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      const p = this.toWorld(e);
      const hit = this.pick(p);
      c.setPointerCapture(e.pointerId);
      if (hit) {
        this.dragNode = hit;
        hit.vx = 0;
        hit.vy = 0;
        hit.dragging = true;
      } else {
        this.panning = true;
        this.last = { x: e.clientX, y: e.clientY };
      }
      c.classList.add('dragging');
    });
    c.addEventListener('pointermove', (e) => {
      const p = this.toWorld(e);
      if (this.dragNode) {
        this.dragNode.x = p.x;
        this.dragNode.y = p.y;
        this.alpha = Math.max(this.alpha, 0.35);
        this.kick();
        return;
      }
      if (this.panning && this.last) {
        this.view.x += e.clientX - this.last.x;
        this.view.y += e.clientY - this.last.y;
        this.last = { x: e.clientX, y: e.clientY };
        this.draw();
        return;
      }
      const hit = this.pick(p);
      const id = hit ? hit.id : null;
      if (id !== this.hover) {
        this.hover = id;
        this.draw();
        c.style.cursor = hit ? 'pointer' : 'grab';
      }
    });
    const end = () => {
      if (this.dragNode) {
        if (this.onSelect && !this.dragMoved) this.onSelect(this.dragNode.id);
        this.dragNode.dragging = false;
        this.dragNode = null;
      }
      this.panning = false;
      this.last = null;
      c.classList.remove('dragging');
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('click', (e) => {
      const hit = this.pick(this.toWorld(e));
      if (!hit && this.onSelect) this.onSelect(null);
    });
    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const before = this.toWorld(e);
        const k = clamp(this.view.k * (e.deltaY < 0 ? 1.12 : 0.89), 0.18, 5);
        this.view.k = k;
        const rect = c.getBoundingClientRect();
        this.view.x = e.clientX - rect.left - before.x * k;
        this.view.y = e.clientY - rect.top - before.y * k;
        this.draw();
      },
      { passive: false },
    );
    c.addEventListener('dblclick', () => this.fit());
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    // 右栏收起/展开会改变舞台宽度：把画面中心钉住，别让节点跑到左边去
    if (this.w && this.h) {
      this.view.x += (w - this.w) / 2;
      this.view.y += (h - this.h) / 2;
    }
    this.w = w;
    this.h = h;
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  toWorld(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - rect.left - this.view.x) / this.view.k, y: (e.clientY - rect.top - this.view.y) / this.view.k };
  }

  pick(p) {
    let best = null;
    let bestD = Infinity;
    for (const n of this.nodes) {
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d <= n.r + 6 / this.view.k && d < bestD) {
        best = n;
        bestD = d;
      }
    }
    return best;
  }

  setData(cards) {
    const wasEmpty = this.nodes.length === 0;
    const prev = new Map(this.nodes.map((n) => [n.id, n]));
    const nodes = cards.map((card, i) => {
      const old = prev.get(card.id);
      const angle = i * 2.399963;
      const radius = 40 + Math.sqrt(i) * 46;
      return {
        id: card.id,
        card,
        r: 5 + card.weight * 9,
        x: old ? old.x : Math.cos(angle) * radius,
        y: old ? old.y : Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
      };
    });
    const index = new Map(nodes.map((n) => [n.id, n]));
    const links = [];
    const byTag = new Map();
    for (const n of nodes) {
      for (const t of n.card.tags) {
        if (!byTag.has(t)) byTag.set(t, []);
        byTag.get(t).push(n);
      }
    }
    for (const [tag, group] of byTag) {
      if (group.length < 2) continue;
      for (let i = 1; i < group.length && i <= 5; i += 1) {
        links.push({ a: group[0], b: group[i], w: 1, tag });
      }
    }
    // 版本链：新卡 supersedes 旧卡。这条边比标签共现更有信息量，所以优先级更高——
    // 两卡之间如果已经有标签边，就把它升级成版本链，不再画第二条重合的线。
    // 方向按时间流：旧 → 新，箭头指向新卡。
    const pairKey = (x, y) => (x.id < y.id ? `${x.id}|${y.id}` : `${y.id}|${x.id}`);
    const seen = new Map(links.map((l) => [pairKey(l.a, l.b), l]));
    for (const n of nodes) {
      for (const oldId of n.card.supersedes ?? []) {
        const target = index.get(oldId);
        if (!target) continue;
        const key = pairKey(target, n);
        const exist = seen.get(key);
        if (exist) {
          exist.kind = 'supersede';
          exist.w = 1.2;
          exist.a = target;
          exist.b = n;
        } else {
          const l = { a: target, b: n, w: 1.2, tag: null, kind: 'supersede' };
          links.push(l);
          seen.set(key, l);
        }
      }
    }
    // 没有标签连线的节点，按同一天挂到最近的一个节点上，避免孤岛
    const linked = new Set(links.flatMap((l) => [l.a.id, l.b.id]));
    for (const n of nodes) {
      if (linked.has(n.id)) continue;
      const same = nodes
        .filter((m) => m.id !== n.id && dayKey(m.card.createdAt) === dayKey(n.card.createdAt))
        .sort((a, b) => Math.hypot(a.x - n.x, a.y - n.y) - Math.hypot(b.x - n.x, b.y - n.y))[0];
      if (same) links.push({ a: n, b: same, w: 0.25, tag: null });
    }
    this.nodes = nodes;
    this.links = links.map((l) => ({ ...l, a: index.get(l.a.id), b: index.get(l.b.id) })).filter((l) => l.a && l.b);
    this.alpha = 1;
    this.kick();
    if (wasEmpty) {
      this.fit();
      this.fitted = true;
    }
  }

  kick() {
    if (this.frame) return;
    const loop = () => {
      this.frame = 0;
      const active = this.alpha > 0.02 || this.dragNode;
      if (active) {
        this.tick();
        this.draw();
        this.frame = requestAnimationFrame(loop);
      } else {
        this.draw();
      }
    };
    this.frame = requestAnimationFrame(loop);
  }

  tick() {
    const nodes = this.nodes;
    const links = this.links;
    if (nodes.length > 800) {
      this.alpha *= 0.9;
      return;
    }
    const REP = 5200;
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j += 1) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = (Math.random() - 0.5) * 2;
          dy = (Math.random() - 0.5) * 2;
          d2 = dx * dx + dy * dy;
        }
        const d = Math.sqrt(d2);
        const f = (REP * (0.6 + a.card.weight * 0.8)) / Math.max(900, d2);
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }
    for (const l of links) {
      const dx = l.b.x - l.a.x;
      const dy = l.b.y - l.a.y;
      const d = Math.hypot(dx, dy) || 1;
      const target = 60 + 40 * (1 - l.w);
      const f = (d - target) * 0.012 * (0.6 + l.w);
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      l.a.vx += fx;
      l.a.vy += fy;
      l.b.vx -= fx;
      l.b.vy -= fy;
    }
    const focusId = this.hover ?? null;
    for (const n of nodes) {
      n.vx -= n.x * 0.0016;
      n.vy -= n.y * 0.0016;
      if (n === this.dragNode) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx *= 0.86;
      n.vy *= 0.86;
      n.x += n.vx;
      n.y += n.vy;
    }
    if (focusId) {
      const focus = nodes.find((n) => n.id === focusId);
      if (focus) {
        focus.vx *= 0.4;
        focus.vy *= 0.4;
      }
    }
    this.alpha *= 0.972;
  }

  fit() {
    if (!this.nodes.length) {
      this.view = { x: this.w / 2, y: this.h / 2, k: 1 };
      this.draw();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of this.nodes) {
      minX = Math.min(minX, n.x - n.r);
      maxX = Math.max(maxX, n.x + n.r);
      minY = Math.min(minY, n.y - n.r);
      maxY = Math.max(maxY, n.y + n.r);
    }
    const padPx = 70;
    const k = clamp(Math.min((this.w - padPx * 2) / Math.max(1, maxX - minX), (this.h - padPx * 2) / Math.max(1, maxY - minY)), 0.2, 1.8);
    this.view.k = k;
    this.view.x = this.w / 2 - ((minX + maxX) / 2) * k;
    this.view.y = this.h / 2 - ((minY + maxY) / 2) * k;
    this.draw();
  }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.nodes.length) return;
    const { x, y, k } = this.view;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(k, k);

    const hoverNeighbors = new Set();
    if (this.hover) {
      for (const l of this.links) {
        if (l.a.id === this.hover) hoverNeighbors.add(l.b.id);
        if (l.b.id === this.hover) hoverNeighbors.add(l.a.id);
      }
    }
    // 版本链两端的节点一定要带标签，否则「被取代的是什么」看不出来
    const chainIds = new Set();
    for (const l of this.links) {
      if (l.kind !== 'supersede') continue;
      chainIds.add(l.a.id);
      chainIds.add(l.b.id);
    }

    const P = palette();
    const ink = P.ink;
    const line = P.line;
    for (const l of this.links) {
      const dim = this.hover && l.a.id !== this.hover && l.b.id !== this.hover;
      const sup = l.kind === 'supersede';
      ctx.strokeStyle = sup ? ink : line;
      // 星图模式把连线压到几乎看不见：留一点结构，不抢光点
      ctx.globalAlpha = this.stars
        ? dim ? 0.03 : sup ? 0.22 : 0.05
        : dim ? 0.07 : sup ? 0.45 : 0.16 + l.w * 0.22;
      ctx.lineWidth = (sup ? 1.5 : 0.8 + l.w * 1.1) / k;
      ctx.setLineDash(sup ? [4 / k, 3 / k] : []);
      ctx.beginPath();
      ctx.moveTo(l.a.x, l.a.y);
      ctx.lineTo(l.b.x, l.b.y);
      ctx.stroke();
      if (sup) {
        // 箭头指向新卡：这条线读作「旧的那条演进成了它」
        const ang = Math.atan2(l.b.y - l.a.y, l.b.x - l.a.x);
        const r = l.b.r + 3 / k;
        const tipX = l.b.x - Math.cos(ang) * r;
        const tipY = l.b.y - Math.sin(ang) * r;
        const size = 5 / k;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - Math.cos(ang - 0.42) * size, tipY - Math.sin(ang - 0.42) * size);
        ctx.lineTo(tipX - Math.cos(ang + 0.42) * size, tipY - Math.sin(ang + 0.42) * size);
        ctx.closePath();
        ctx.fillStyle = ink;
        ctx.fill();
      }
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    for (const n of this.nodes) {
      const c = P.kinds[n.card.kind] ?? ink;
      const isSel = n.card.id === S.selected;
      const isHover = n.card.id === this.hover;
      const dim = this.hover && !isHover && !hoverNeighbors.has(n.card.id) && !isSel;
      // 被版本链补进来的旧卡已经退休，压暗一档，别让人以为它还在用
      const retired = n.card.status === 'retired';
      const baseAlpha = dim ? 0.28 : retired ? 0.5 : 1;
      ctx.globalAlpha = baseAlpha;
      // 星图皮肤：三层递减的光晕代替实心圆，远看就是一片星云
      if (this.stars) {
        for (let ring = 3; ring >= 1; ring -= 1) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.r * (1 + ring * 0.85), 0, Math.PI * 2);
          ctx.globalAlpha = baseAlpha * (0.1 / ring);
          ctx.fillStyle = c;
          ctx.fill();
        }
        ctx.globalAlpha = baseAlpha;
      }
      if (isSel || isHover) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + 5 / k, 0, Math.PI * 2);
        ctx.fillStyle = c;
        ctx.globalAlpha = 0.16;
        ctx.fill();
        ctx.globalAlpha = baseAlpha;
      }
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fillStyle = c;
      ctx.fill();
      if (isSel) {
        ctx.strokeStyle = ink;
        ctx.lineWidth = 1.6 / k;
        ctx.stroke();
      }
      const showLabel =
        isSel || isHover
        || (S.showLabels && (chainIds.has(n.card.id) || k > 1.32 || this.nodes.length <= 16));
      if (showLabel) {
        ctx.globalAlpha = dim ? 0.3 : retired ? 0.55 : 0.95;
        const size = Math.max(9.5, 11.5 / k);
        ctx.font = `${size}px -apple-system, "PingFang SC", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        const label = n.card.text.slice(0, 14) + (n.card.text.length > 14 ? '…' : '');
        ctx.lineWidth = 3 / k;
        ctx.strokeStyle = P.paper;
        ctx.strokeText(label, n.x, n.y + n.r + 4 / k);
        ctx.fillStyle = ink;
        ctx.fillText(label, n.x, n.y + n.r + 4 / k);
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }
}

let atlasResultsScroll = 0;
let orbitAtlas, orbitLoading = false, orbitFailed = false, orbitSignature = '';
let storyInspCollapsed = true, storyReturnFocus;
const immersiveAtlas = () => atlasPage && S.view === 'galaxy';
const inspectorCollapsed = () => immersiveAtlas() ? storyInspCollapsed : S.inspCollapsed;
const libraryView = () => ['galaxy','table','graph','timeline'].includes(S.view);

function chooseAtlasKind(kind) {
  const clear = !kind || (S.kinds.size === 1 && S.kinds.has(kind));
  S.kinds.clear();
  if (!clear) S.kinds.add(kind);
  S.selected = null; S.editing = false;
  render();
}

function renderAtlas() {
  const list = filtered();
  const canvas = $('#orbit-galaxy');
  const empty = $('#galaxy-empty');
  canvas.hidden = orbitFailed;
  orbitAtlas?.setActive(!orbitFailed);
  if (!orbitAtlas && !orbitLoading && !orbitFailed) {
    orbitLoading = true;
    import('./starfield/atlas.js').then(({ createOrbitAtlas }) => {
      orbitAtlas = createOrbitAtlas(canvas, $('#orbit-label'), {
        kinds: KINDS,
        onSelect: id => selectCard(id, { trigger: canvas }),
        onZoom: scale => { $('#atlas-scale').textContent = `${scale.toFixed(2)}×`; },
        onLost: () => { orbitFailed = true; renderStage(); },
      });
      renderStage();
    }).catch(() => { orbitFailed = true; renderStage(); });
  }
  const nodes = [];
  for (const kind of KINDS) {
    const group = list.filter(card => card.kind === kind.id).sort((left,right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    for (const card of group) {
      const last = Math.max(Date.parse(card.lastUsedAt) || 0, Date.parse(card.lastPrimedAt) || 0);
      nodes.push({ id: card.id, cluster: card.kind, title: card.text, tags: card.tags, weight: card.weight,
        days: last ? Math.max(0, Math.floor((Date.now()-last)/86400000)) : 3650, related: [...(card.supersedes ?? []), ...(card.summaryOf ?? [])] });
    }
  }
  const signature = JSON.stringify(nodes);
  if (orbitAtlas && signature !== orbitSignature) { orbitAtlas.setCards(nodes); orbitSignature = signature; }
  orbitAtlas?.update(S.selected, Boolean(S.query));
  const ready = orbitAtlas && !orbitFailed;
  empty.hidden = Boolean(nodes.length && ready);
  empty.textContent = !ready ? (orbitFailed ? '此设备无法绘制星图，请切换「列表」。' : '正在加载记忆星河…') : nodes.length ? '' : '这里没有匹配的记忆，可清除筛选或新建记忆。';
  $('#atlas-count').textContent = `符合条件 ${list.length} 条　·　图上展示 ${ready ? nodes.length : 0} 条`;
}

let graph = null;

function renderGraph() {
  const canvas = $('#graph');
  if (!graph) graph = new Graph(canvas);
  graph.onSelect = (id) => selectCard(id);
  graph.showLabels = S.showLabels;
  graph.stars = S.starfield;
  syncStarBtn();
  const base = filtered();
  // 版本链的另一头通常是已退休的旧卡，默认筛选看不到——补进图里，边才画得出来
  const list = withSuperseded(base);
  $('#graph-empty').hidden = base.length > 0;
  graph.draw();
  // 结构变化才重排；只改选中不重排
  const signature = list.map((c) => c.id).join(',');
  if (signature !== graph.signature) {
    graph.signature = signature;
    graph.setData(list);
  } else {
    graph.nodes = graph.nodes.filter((n) => list.some((c) => c.id === n.id));
    graph.kick();
  }
  renderLegend();
}

function renderLegend() {
  const box = $('#graph-legend');
  const counts = {};
  for (const c of filtered()) counts[c.kind] = (counts[c.kind] || 0) + 1;
  const hasChain = withSuperseded(filtered()).some((c) => (c.supersedes ?? []).length);
  box.innerHTML =
    '<span style="color:var(--ink-dim)">大小＝权重</span>' +
    KINDS.filter((k) => counts[k.id]).map((k) => `<span><i style="background:var(${k.css})"></i>${k.label} ${counts[k.id]}</span>`).join('') +
    (hasChain ? '<span style="color:var(--ink-dim)">虚线箭头＝被新版本接替</span>' : '');
}

/** 把被在用卡 supersedes 掉的旧卡补进图。它们默认已退休、不在筛选结果里，
 *  但版本链恰恰是这个视图最该看得见的关系。 */
function withSuperseded(list) {
  const ids = new Set(list.map((c) => c.id));
  const extra = [];
  for (const c of list) {
    for (const oldId of c.supersedes ?? []) {
      if (ids.has(oldId)) continue;
      const old = cards().find((x) => x.id === oldId);
      if (!old) continue;
      ids.add(oldId);
      extra.push(old);
    }
  }
  return extra.length ? [...list, ...extra] : list;
}

$('#graph-fit').addEventListener('click', () => graph?.fit());
$('#graph-relayout').addEventListener('click', () => {
  if (!graph) return;
  graph.fitted = false;
  graph.nodes.forEach((n, i) => {
    const angle = i * 2.399963;
    const radius = 40 + Math.sqrt(i) * 46;
    n.x = Math.cos(angle) * radius;
    n.y = Math.sin(angle) * radius;
    n.vx = 0;
    n.vy = 0;
  });
  graph.alpha = 1;
  graph.kick();
  setTimeout(() => graph?.fit(), 700);
});
$('#graph-labels').addEventListener('change', (e) => {
  S.showLabels = e.target.checked;
  if (graph) graph.showLabels = S.showLabels;
  graph?.draw();
});

/** 星图只是画法，不动数据和交互；偏好记在本地。 */
function syncStarBtn() {
  const btn = $('#graph-stars');
  if (!btn) return;
  btn.classList.toggle('on', S.starfield);
  btn.textContent = S.starfield ? '星图' : '图谱';
}
$('#graph-stars').addEventListener('click', () => {
  S.starfield = !S.starfield;
  localStorage.setItem('mcore-stars', S.starfield ? '1' : '0');
  if (graph) graph.stars = S.starfield;
  syncStarBtn();
  graph?.draw();
});

/* ── 时间线 ─────────────────────────────────────────── */

function renderTimeline() {
  const host = $('#view-timeline');
  const list = filtered().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!list.length) {
    host.innerHTML = '<div class="empty"><p>这个条件下没有记忆。</p><p class="dim">放宽筛选，或者清空搜索。</p></div>';
    return;
  }
  const groups = new Map();
  for (const c of list) {
    const key = dayKey(c.createdAt);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  host.innerHTML = [...groups.entries()]
    .map(
      ([key, items]) => `
      <div class="day-group">
        <div class="day-head"><b>${dayLabel(key)}</b><span>${items.length} 条</span></div>
        ${items
          .map((c) => {
            const k = kindOf(c.kind);
            return `<div class="tl-item ${S.selected === c.id ? 'sel' : ''} ${isRetired(c) ? 'retired' : ''}" data-id="${c.id}">
              <span class="tl-dot" style="background:var(${k.css})"></span>
              <div class="tl-body">
                <div class="tl-text">${highlight(c.text, S.query)}</div>
                <div class="tl-meta">
                  <span>${k.label}</span>
                  ${c.dueAt ? `<span>· ${c.done ? '已完成' : '截止'} ${fmtTime(c.dueAt)}</span>` : ''}
                  ${c.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
                </div>
              </div>
              <div class="tl-right" title="${fmtTime(c.createdAt)}">
                ${fmtTime(c.createdAt).slice(6)}
                <div class="wbar"><i style="width:${Math.round(c.weight * 100)}%"></i></div>
              </div>
            </div>`;
          })
          .join('')}
      </div>`,
    )
    .join('');
}

/* ── 列表 ───────────────────────────────────────────── */

const COLS = [
  { key: 'kind', label: '类型', width: '76px' },
  { key: 'text', label: '内容' },
  { key: 'weight', label: '权重', width: '92px' },
  { key: 'source', label: '来源', width: '132px' },
  { key: 'tags', label: '标签', width: '120px' },
  { key: 'createdAt', label: '记于', width: '82px' },
  { key: 'uses', label: '用过', width: '48px' },
];

/* 空列不占地方：全库没标签、没人被用过的时候，这两列先不出现 */
function activeCols() {
  const all = liveCards();
  const hasTags = all.some((c) => c.tags.length > 0);
  const hasUses = all.some((c) => (c.uses || 0) > 0);
  return COLS.filter((c) => (c.key === 'tags' ? hasTags : c.key === 'uses' ? hasUses : true));
}

function renderTable() {
  const host = $('#view-table');
  const cols = activeCols();
  const { key, dir } = S.sort;
  const list = filtered().sort((a, b) => {
    const va = key === 'tags' ? a.tags.join(',') : a[key] ?? '';
    const vb = key === 'tags' ? b.tags.join(',') : b[key] ?? '';
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb)) * dir;
  });
  host.innerHTML = `
    <table class="grid" style="min-width:${cols.reduce((n, c) => n + (parseInt(c.width, 10) || 0), 0) + 280}px">
      <thead><tr>
        ${cols
          .map(
            (c) =>
              `<th style="${c.width ? `width:${c.width}` : ''}" data-sort="${c.key}">${c.label}${
                key === c.key ? `<span class="arrow">${dir > 0 ? '↑' : '↓'}</span>` : ''
              }</th>`,
          )
          .join('')}
      </tr></thead>
      <tbody>
        ${
          list.length
            ? list
                .map((c) => {
                  const k = kindOf(c.kind);
                  return `<tr data-id="${c.id}" class="${S.selected === c.id ? 'sel' : ''} ${c.done ? 'done' : ''} ${
                    isRetired(c) ? 'retired' : ''
                  }">
                    <td class="nowrap"><span class="kind-pill"><i style="background:var(${k.css})"></i>${k.label}</span></td>
                    <td class="text">${highlight(c.text, S.query)}</td>
                    <td class="nowrap"><span class="wt" title="权重 ${c.weight.toFixed(2)}"><i class="wt-bar"><b style="width:${Math.round(
                      c.weight * 100,
                    )}%"></b></i><em>${c.weight.toFixed(2)}</em></span></td>
                    <td class="nowrap src" title="${esc(sourceLabel(c.source))}">${esc(sourceShort(c.source))}</td>
                    ${
                      cols.some((x) => x.key === 'tags')
                        ? `<td><div class="tag-list">${c.tags
                            .slice(0, 4)
                            .map((t) => `<span class="tag">${esc(t)}</span>`)
                            .join('')}</div></td>`
                        : ''
                    }
                    <td class="nowrap time" title="${fmtTime(c.createdAt)}">${relative(c.createdAt)}</td>
                    ${cols.some((x) => x.key === 'uses') ? `<td class="nowrap time">${c.uses || 0}</td>` : ''}
                  </tr>`;
                })
                .join('')
            : `<tr><td colspan="${cols.length}" style="padding:28px;text-align:center;color:var(--ink-dim)">没有符合条件的记忆</td></tr>`
        }
      </tbody>
    </table>`;
}

/* ── 对话原文 ───────────────────────────────────────── */

const chat = { owner: true, fish: false, rows: new Map(), before: undefined, fetching: false, revision: 0, error: '', selected: new Set(), removing: false };

async function loadFish(older = false) {
  if (chat.fetching || !chat.fish || (older && !chat.before)) return;
  chat.fetching = true;
  const revision = chat.revision;
  chat.error = '';
  try {
    const page = await api('/api/turns/fish' + (older ? `?before=${chat.before}` : ''));
    if (revision !== chat.revision) return;
    if (older || chat.before === undefined) chat.before = page.before;
    for (const row of page.rows) chat.rows.set(row.cursor, { ...row, fish: true });
  } catch (err) { chat.error = `读取鱼的回复失败：${err.message}`; }
  finally { chat.fetching = false; if (S.view === 'turns') renderTurns(); }
}

function turnRow(turn) {
  const role = turn.fish ? 'fish' : 'owner';
  const speaker = turn.fish ? '鱼' : '主人';
  const key = `${role}:${turn.cursor}`;
  const time = fmtTime(turn.ts).slice(6);
  return `<div class="chat-line ${role}"><label class="chat-check"><input type="checkbox" data-turn="${key}" aria-label="选择${speaker} ${time} 的发言" ${chat.selected.has(key) ? 'checked' : ''}></label><div class="chat-bubble"><header><b>${speaker}</b><time>${time}</time>${turn.fish ? '' : `<span>${esc(shortSender(turn.sender))}${turn.archive ? ' · 归档' : ''}</span>`}</header><p>${highlight(turn.text, S.query)}</p></div></div>`;
}

async function ensureArchive(query) {
  if (!chat.owner || !S.withArchive || !query || S.archiveQ === query) return;
  S.archiveQ = query;
  try {
    const rows = await api(`/api/archive?q=${encodeURIComponent(query)}&days=${S.snap?.archive?.retention || 3650}&limit=40`);
    if (S.archiveQ !== query) return;
    S.archive = rows;
  } catch (err) {
    if (S.archiveQ !== query) return;
    S.archive = [];
    toast(`翻归档失败：${err.message}`, true);
  }
  if (S.view === 'turns') renderTurns();
}

function renderTurns() {
  const host = $('#view-turns');
  const query = tokens(S.query);
  const archive = chat.owner && S.withArchive && Boolean(S.query);
  const ownerRows = chat.owner ? (S.snap?.turns ?? []).filter(turn => matches(turn.text, query)) : [];
  const combined = new Map(ownerRows.map(turn => [`owner:${turn.cursor}`, turn]));
  if (archive && S.archiveQ === S.query) for (const turn of S.archive ?? []) if (!combined.has(`owner:${turn.cursor}`)) combined.set(`owner:${turn.cursor}`, { ...turn, archive: true });
  if (chat.fish) for (const turn of chat.rows.values()) if (matches(turn.text, query)) combined.set(`fish:${turn.cursor}`, turn);
  const rows = [...combined.values()].sort((a,b) => Date.parse(b.ts) - Date.parse(a.ts) || b.cursor - a.cursor);
  const groups = new Map();
  for (const turn of rows.slice(0, S.turnsLimit)) {
    const day = dayKey(turn.ts);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(turn);
  }
  const fetching = chat.fish && chat.fetching || archive && (S.archiveQ !== S.query || !S.archive);
  const empty = !chat.owner && !chat.fish ? '请选择要查看的说话人。' : fetching ? '正在读取对话…' : S.query ? '已加载的记录中没有匹配的对话。' : '还没有可回看的发言。';
  host.innerHTML = `<div class="turns-wrap"><div class="chat-tools">
    <label><input type="checkbox" id="turn-owner" ${chat.owner ? 'checked' : ''}>主人说的</label>
    <label><input type="checkbox" id="turn-fish" ${chat.fish ? 'checked' : ''}>鱼说的</label>
    <label><input type="checkbox" id="turns-archive" ${chat.owner && S.withArchive ? 'checked' : ''}>含主人归档</label>
    <button class="btn" id="turn-remove" ${!chat.selected.size || chat.removing ? 'disabled' : ''}>删除所选（${chat.selected.size}）</button>
    <p class="chat-note">最近发言在上：鱼在左，主人在右。主人一侧显示已保存的原文；搜索时可勾选归档。鱼的回复只供回看。</p></div>
    ${[...groups].map(([day, items]) => {
      const fishCount = items.filter(turn => turn.fish).length;
      return `<section class="day-group"><div class="day-head"><b>${dayLabel(day)}</b><span>当前显示：${[chat.owner && `主人 ${items.length - fishCount} 条`, chat.fish && `鱼 ${fishCount} 条`].filter(Boolean).join(' · ')}</span></div>${items.map(turnRow).join('')}</section>`;
    }).join('') || `<p class="chat-empty" role="status">${empty}</p>`}
    ${rows.length > S.turnsLimit ? '<button class="btn" id="turns-more">显示更多对话</button>' : ''}
    ${chat.fish && chat.error ? `<p role="status">${esc(chat.error)}</p><button class="btn" id="fish-retry">重试读取</button>` : ''}
    ${chat.fish && chat.before ? `<button class="btn" id="fish-older" ${chat.fetching ? 'disabled' : ''}>加载更早的鱼回复</button>` : ''}</div>`;
  if (archive && S.archiveQ !== S.query) void ensureArchive(S.query);
  if (chat.fish && chat.before === undefined && !chat.fetching && !chat.error) void loadFish();
}

async function removeSelectedTurns() {
  if (!chat.selected.size || chat.removing) return;
  const owner = [], fish = [];
  for (const key of chat.selected) { const [role, id] = key.split(':'); (role === 'fish' ? fish : owner).push(Number(id)); }
  const dialog = document.createElement('dialog');
  dialog.className = 'turn-dialog';
  dialog.setAttribute('aria-labelledby', 'turn-dialog-title');
  dialog.innerHTML = `<form method="dialog"><h2 id="turn-dialog-title">处理所选记录？</h2><p>从记忆核心删除 <b>${owner.length}</b> 条主人原文；从本页隐藏 <b>${fish.length}</b> 条鱼回复。</p><p>不删除宿主聊天记录，也不更改已生成的记忆卡。主人原文删除后不能在本页撤销。</p><footer><button class="btn" value="cancel" autofocus>取消</button><button class="btn" value="confirm">确认${owner.length ? '删除' : '隐藏'}</button></footer></form>`;
  document.body.append(dialog);
  dialog.showModal();
  await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
  const confirmed = dialog.returnValue === 'confirm';
  dialog.remove();
  if (!confirmed) { $('#turn-remove')?.focus(); return; }
  chat.removing = true;
  try {
    const result = await api('/api/turns/remove', { method: 'POST', body: JSON.stringify({ owner, fish }) });
    chat.revision++;
    chat.selected.clear();
    for (const id of fish) chat.rows.delete(id);
    S.archiveQ = ''; S.archive = null;
    await load();
    toast(`已删除 ${result.removed} 条主人原文，隐藏 ${result.hidden} 条鱼回复。`);
  } catch (err) { toast(`处理失败：${err.message}`, true); }
  finally { chat.removing = false; if (S.view === 'turns') renderTurns(); }
}

function shortSender(key) {
  const raw = String(key ?? '');
  // qq-official 的私聊/群/频道前缀一样，只看第一段会全变成「qq-official.」
  if (raw.startsWith('qq-official.')) {
    const kind = raw.startsWith('qq-official.c2c') ? 'QQ 官方私聊'
      : raw.startsWith('qq-official.group') ? 'QQ 群'
        : raw.startsWith('qq-official.channel') ? 'QQ 频道' : 'QQ 官方';
    const tail = raw.slice(raw.indexOf(':') + 1).slice(-4);
    return raw.includes(':') && tail ? `${kind} · ${tail}` : kind;
  }
  const base = raw.split(/[.:]/)[0];
  const map = { starpost: '星邮', qq: 'QQ', private: 'QQ 私聊', 'desktop-pet': '桌宠' };
  return map[base] ?? (raw || '—').slice(0, 12);
}

/* ── 工作区文件 ─────────────────────────────────────── */

async function ensureDocs() {
  if (S.docs || S.docsLoading) return;
  S.docsLoading = true;
  try {
    const data = await api('/api/docs');
    S.docs = data;
  } catch (err) {
    S.docs = { roots: [], files: [] };
    toast(`读不到文件列表：${err.message}`, true);
  } finally {
    S.docsLoading = false;
    if (S.view === 'docs') renderDocs();
  }
}

function renderDocs() {
  const host = $('#view-docs');
  if (!S.snap?.docs?.enabled) {
    host.innerHTML = '<div class="docs-wrap"><div class="empty"><p>没有开启工作区检索。</p><p class="dim">在插件设置里打开「连工作区笔记一起搜」，设好目录。</p></div></div>';
    return;
  }
  if (!S.docs) {
    host.innerHTML = '<div class="docs-wrap"><div class="empty"><p>正在读目录…</p></div></div>';
    ensureDocs();
    return;
  }
  const toks = tokens(S.query);
  const files = S.docs.files.filter((f) => matches(f.rel, toks));
  host.innerHTML = `<div class="docs-wrap">
    <div class="hint" style="margin-bottom:10px;color:var(--ink-dim);font-size:11px">
      ${S.docs.roots.length} 个目录 · ${S.docs.files.length} 个文件（只读，点开看内容）
    </div>
    ${
      files.length
        ? files
            .map(
              (f) => `<div class="doc-item ${S.docSel === f.path ? 'sel' : ''}" data-path="${esc(f.path)}">
                <div><div class="name">${highlight(f.rel, S.query)}</div><div class="path">${fmtTime(new Date(f.mtimeMs).toISOString())} 改过</div></div>
                <div class="size">${f.chars} 字</div>
              </div>`,
            )
            .join('')
        : '<div class="empty" style="position:static;padding:30px"><p>没有匹配的文件。</p></div>'
    }
  </div>`;
}

async function openDoc(path) {
  S.docSel = path;
  S.docText = null;
  setInspCollapsed(false);
  renderDocs();
  renderInspector();
  try {
    const doc = await api(`/api/doc?path=${encodeURIComponent(path)}`);
    S.docText = doc;
    renderInspector();
  } catch (err) {
    toast(`打不开：${err.message}`, true);
  }
}

/* ── 详情栏 ─────────────────────────────────────────── */

function renderInspector() {
  if (S.view === 'docs' && S.docSel) return renderDocInspector();
  const card = selectedCard();
  if (!card) return atlasPage && libraryView() ? renderAtlasOverview() : renderOverview();
  const k = kindOf(card.kind);
  const related = relatedTo(card);
  el.inspBody.innerHTML = `
    ${atlasPage ? `<button class="atlas-return" id="atlas-return">← 返回${atlasFiltered() ? '搜索与筛选结果' : '观察记录'}</button>` : ''}
    <div class="insp-head">
      <span class="card-kind"><i style="background:var(${k.css})"></i>${k.label}</span>
      ${isRetired(card) ? '<span class="card-kind retired">已退休</span>' : ''}
      <div style="display:flex;gap:4px">
        ${isRetired(card) ? '' : `<button class="btn tiny ghost" id="btn-edit">${S.editing ? '取消' : '编辑'}</button>`}
        <button class="icon-btn tiny" id="btn-copy" title="复制内容" aria-label="复制内容">⧉</button>
        <button class="icon-btn tiny" id="btn-insp-collapse" title="收起右栏 (I)" aria-label="收起右栏">›</button>
      </div>
    </div>
    ${
      S.editing
        ? `<div class="editor">
            <textarea id="edit-text"></textarea>
            <div class="row">
              <div><div class="label">类型</div>
                <select id="edit-kind">${KINDS.map((x) => `<option value="${x.id}" ${x.id === card.kind ? 'selected' : ''}>${x.label}</option>`).join('')}</select>
              </div>
              <div><div class="label">权重 <b id="edit-weight-val">${card.weight.toFixed(2)}</b></div>
                <input id="edit-weight" type="range" min="0" max="1" step="0.05" value="${card.weight}" />
              </div>
            </div>
            <div><div class="label">标签（逗号分隔，最多 8 个）</div><input id="edit-tags" type="text" value="${esc(card.tags.join(', '))}" /></div>
            <div><div class="label">截止（承诺用，可留空）</div><input id="edit-due" type="datetime-local" value="${card.dueAt ? toLocalInput(card.dueAt) : ''}" /></div>
            <div class="row">
              <button class="btn primary" id="btn-save">保存</button>
              ${card.kind === 'promise' ? `<button class="btn" id="btn-done">${card.done ? '标为未完成' : '标为完成'}</button>` : ''}
            </div>
          </div>`
        : `<div class="card-text">${highlight(card.text, S.query)}</div>`
    }
    ${atlasPage && !S.editing ? `<section class="atlas-source"><small>记录时附近的主人原话</small>${card.src?.text ? `<blockquote>${esc(card.src.text)}</blockquote>` : `<p>${card.src ? '未保存原话摘录。' : '这条记忆没有可核对的原文。'}</p>`}${card.src ? '<button class="btn tiny" id="atlas-context">核对原文上下文</button>' : ''}</section>` : ''}
    <div class="card-meta">
      <div class="kv"><span>记于</span><b>${fmtTime(card.createdAt)} · ${relative(card.createdAt)}</b></div>
      <div class="kv"><span>权重</span><b>${card.weight.toFixed(2)}</b></div>
      ${card.keepLongTerm === true ? '<div class="kv"><span>保留策略</span><b>长期保留 · 不进冷层</b></div>' : ''}
      <div class="kv"><span>来源</span><b>${esc(sourceLabel(card.source))}</b></div>
      <div class="kv"><span>被想起</span><b>${card.uses || 0} 次${card.lastUsedAt ? ` · 最近 ${relative(card.lastUsedAt)}` : ''}</b></div>
      ${card.dueAt ? `<div class="kv"><span>${card.done ? '已完成' : '截止'}</span><b>${fmtTime(card.dueAt)}</b></div>` : ''}
      <div class="kv"><span>编号</span><b style="font-family:var(--mono);font-size:11px">${card.id.slice(0, 8)}</b></div>
    </div>
    <div class="card-actions">
      <button class="btn tiny" id="btn-ask">相关记忆</button>
      ${isRetired(card) ? '' : `<button class="btn tiny" id="btn-keep">${card.keepLongTerm === true ? '取消长期保留' : '长期保留'}</button>`}
      <details class="atlas-more"><summary>更多操作</summary>
      ${
        isRetired(card)
          ? `<button class="btn tiny" id="btn-restore">恢复这条</button>`
          : `<button class="btn tiny" id="btn-retire">退休</button>`
      }
      <button class="btn tiny danger" id="btn-purge">彻底删除</button></details>
    </div>
    ${summarySourcesHtml(card)}
    ${lineageHtml(card)}
    ${
      related.length
        ? `<div class="related"><h3>相关的 ${related.length} 条</h3>${related
            .map(
              (r) => `<button class="related-item" data-goto="${r.card.id}">${esc(r.card.text.slice(0, 46))}${
                r.card.text.length > 46 ? '…' : ''
              }<span class="why">${esc(r.why)}</span></button>`,
            )
            .join('')}</div>`
        : ''
    }
  `;

  $('#atlas-return')?.addEventListener('click', () => selectCard(null));
  $('#atlas-context')?.addEventListener('click', () => openSourceContext(card));
  if (S.editing) {
    $('#edit-text').value = card.text;
    $('#edit-weight').addEventListener('input', (e) => {
      $('#edit-weight-val').textContent = Number(e.target.value).toFixed(2);
    });
    $('#btn-save').addEventListener('click', () => saveCard(card));
    const doneBtn = $('#btn-done');
    if (doneBtn) doneBtn.addEventListener('click', () => patchCard(card.id, { done: !card.done }, card.done ? '已标为未完成' : '已标为完成'));
  }
  $('#btn-edit')?.addEventListener('click', () => {
    S.editing = !S.editing;
    renderInspector();
  });
  $('#btn-keep')?.addEventListener('click', () => {
    const keepLongTerm = card.keepLongTerm !== true;
    void patchCard(card.id, { keepLongTerm }, keepLongTerm ? '已设为长期保留，不再沉到冷层' : '已取消长期保留，不会删除这条记忆');
  });
  $('#btn-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(card.text);
      toast('已复制');
    } catch {
      toast('复制失败，浏览器不给剪贴板权限', true);
    }
  });
  // 详情栏也能直接删：二次确认 + 10 秒撤销，和回收站里是同一套
  const purgeBtn = $('#btn-purge');
  if (purgeBtn) {
    purgeBtn.addEventListener('click', async () => {
      const n = await purgeWithUndo([card.id]);
      if (n) await load();
    });
  }
  const retireBtn = $('#btn-retire');
  if (retireBtn) {
    retireBtn.addEventListener('click', async () => {
      try {
        await api(`/api/cards/${card.id}/retire`, { method: 'POST', body: '{}' });
        toast('已退休：不再参与检索，可在「已退休」里恢复');
        await load();
        renderInspector();
      } catch (err) {
        toast(`操作失败：${err.message}`, true);
      }
    });
  }
  const restoreBtn = $('#btn-restore');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', async () => {
      try {
        await api(`/api/cards/${card.id}/restore`, { method: 'POST', body: '{}' });
        toast('已恢复');
        await load();
        renderInspector();
      } catch (err) {
        toast(`操作失败：${err.message}`, true);
      }
    });
  }
  $('#btn-ask').addEventListener('click', () => {
    S.query = card.tags[0] ?? card.text.slice(0, 4);
    el.search.value = S.query;
    render();
  });
  el.inspector.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => selectCard(btn.dataset.goto));
  });
  bindInspCollapse();
}

function renderDocInspector() {
  const doc = S.docText;
  el.inspBody.innerHTML = `
    <div class="insp-head">
      <span class="card-kind">文件</span>
      <div style="display:flex;gap:4px">
        <button class="icon-btn tiny" id="btn-insp-collapse" title="收起右栏 (I)" aria-label="收起右栏">›</button>
        <button class="icon-btn tiny" id="doc-close" title="关闭" aria-label="关闭文件详情">×</button>
      </div>
    </div>
    ${doc ? `<div class="card-text" style="max-height:60vh;overflow:auto;font-size:12.5px">${esc(doc.text)}</div>
      <div class="card-meta"><div class="kv"><span>路径</span><b style="font-size:10.5px;word-break:break-all">${esc(doc.rel)}</b></div></div>`
      : '<div class="card-text" style="color:var(--ink-dim)">正在读…</div>'}
  `;
  bindInspCollapse();
  $('#doc-close').addEventListener('click', () => {
    S.docSel = null;
    S.docText = null;
    setInspCollapsed(true);
    render();
  });
}

async function openSourceContext(card) {
  openModal('记录时附近的主人原文', '<p role="status" id="source-reading">正在核对对应记录…</p>', '<button class="btn" id="source-return">返回记忆档案</button>');
  $('#source-return').onclick = closeModal;
  const pending = $('#source-reading');
  try {
    const rows = await api(`/api/source-context?card=${encodeURIComponent(card.id)}`);
    if (!pending.isConnected) return;
    el.modalBody.innerHTML = rows.length ? `<p class="dim">同一来源、同一天、前后半小时内已保存的主人发言。高亮的是写卡时附近的那句，并非整张卡的证明。</p>${rows.map(row => `<div class="atlas-quote ${row.cursor === card.src.cursor ? 'anchor' : ''}"><small>${fmtTime(row.ts)}${row.cursor === card.src.cursor ? ' · 对应原文' : ''}</small><p>${esc(row.text)}</p></div>`).join('')}` : '<p>对应原文已删除或不可用。没有用相似的聊天代替。</p>';
  } catch { if (pending.isConnected) pending.textContent = '暂时无法读取原文，请稍后重试。'; }
}

function atlasFiltered() {
  return Boolean(S.query.trim() || S.kinds.size || S.scope || S.tag || S.minWeight || S.range !== 'all' || S.status !== 'active');
}

function renderAtlasOverview() {
  const list = filtered();
  const searching = atlasFiltered();
  const section = (title, rows) => rows.length ? `<section class="atlas-group"><h3>${title}</h3>${rows.map(card => `<button data-atlas-card="${esc(card.id)}"><small>${kindOf(card.kind).label} · ${fmtTime(card.createdAt)}</small><span>${highlight(card.text, S.query)}</span></button>`).join('')}</section>` : '';
  const recent = [...list].sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  const recallTime = card => Math.max(Date.parse(card.lastUsedAt) || 0, Date.parse(card.lastPrimedAt) || 0);
  const groups = searching ? section(`符合条件 · ${list.length} 条`, recent) : [
    section('长期保留', recent.filter(card => card.keepLongTerm).slice(0,1)),
    section('最近被想起', list.filter(recallTime).sort((a,b) => recallTime(b)-recallTime(a)).slice(0,2)),
    section('待完成的承诺', list.filter(card => card.kind === 'promise' && !card.done).sort((a,b) => (a.dueAt || '9999').localeCompare(b.dueAt || '9999')).slice(0,1)),
    section('最近记下', recent.slice(0,3)),
  ].join('');
  el.inspBody.innerHTML = `<div class="atlas-read-head"><small>FIELD JOURNAL</small><h2>${searching ? '搜索与筛选结果' : '观察记录'}</h2><button class="icon-btn" id="btn-insp-collapse" aria-label="收起阅读栏">›</button></div>${groups || '<p class="dim">暂无记录。可以换个关键词，或点「新记忆」。</p>'}`;
  bindInspCollapse();
  el.inspBody.querySelectorAll('[data-atlas-card]').forEach(button => button.onclick = () => selectCard(button.dataset.atlasCard));
}

function renderOverview() {
  const st = S.snap?.stats;
  const list = filtered();
  const kindRows = KINDS.map((k) => ({ ...k, n: st?.byKind?.[k.id] ?? 0 }));
  const maxKind = Math.max(1, ...kindRows.map((k) => k.n));
  const recent = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 7);
  const plans = S.snap?.plans ?? [];
  el.inspBody.innerHTML = `
    <div class="insp-head">
      <h3 style="margin:0">概览</h3>
      <button class="icon-btn tiny" id="btn-insp-collapse" title="收起右栏 (I)" aria-label="收起右栏">›</button>
    </div>
    <div class="dist">
      ${kindRows
        .map(
          (k) => `<div class="row"><span>${k.label}</span>
            <span class="track"><i style="width:${(k.n / maxKind) * 100}%;background:var(${k.css})"></i></span>
            <b>${k.n}</b></div>`,
        )
        .join('')}
    </div>
    <div style="margin-top:16px"><h3>最近记下</h3>
      <div class="recent-list">
        ${recent.length ? recent.map((c) => `<button data-goto="${c.id}">${esc(c.text.slice(0, 34))}</button>`).join('') : '<span class="hint">还没有</span>'}
      </div>
    </div>
    <div style="margin-top:16px"><h3>今天的安排</h3>
      <div class="recent-list">
        ${plans.length
          ? plans.map((p) => `<div class="line" style="display:flex;justify-content:space-between;font-size:12px;padding:3px 8px;color:${p.done ? 'var(--ink-dim)' : 'var(--ink-soft)'}"><span>${esc(p.time)} ${esc(p.title)}</span>${p.done ? '<span>✓</span>' : ''}</div>`).join('')
          : '<span class="hint">空</span>'}
      </div>
    </div>
    <div style="margin-top:16px">
      <h3>她的状态</h3>
      <div class="status-card">
        <div class="line"><span>精力</span><b>${Math.round(S.snap?.state?.energy ?? 0)}</b></div>
        <input id="ov-energy" type="range" min="0" max="100" value="${Math.round(S.snap?.state?.energy ?? 0)}" />
        <div class="line"><span>心情</span><b>${Math.round(S.snap?.state?.mood ?? 0)}</b></div>
        <input id="ov-mood" type="range" min="0" max="100" value="${Math.round(S.snap?.state?.mood ?? 0)}" />
        <div class="line"><span>在做</span><b>${esc(S.snap?.state?.activity ?? '')}</b></div>
        <input id="ov-activity" type="text" value="${esc(S.snap?.state?.activity ?? '')}" style="background:var(--sheet-2);border:1px solid var(--line);border-radius:6px;padding:4px 7px" />
        <button class="btn tiny" id="ov-save" style="margin-top:4px">保存状态</button>
      </div>
    </div>
    <div class="hint" style="margin-top:16px">点节点或列表里的任意一条看详情。选中后用 <kbd>E</kbd> 直接改。</div>
  `;
  el.inspector.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => selectCard(btn.dataset.goto));
  });
  bindInspCollapse();
  $('#ov-save').addEventListener('click', async () => {
    try {
      await api('/api/state', {
        method: 'POST',
        body: JSON.stringify({
          energy: Number($('#ov-energy').value),
          mood: Number($('#ov-mood').value),
          activity: $('#ov-activity').value,
        }),
      });
      toast('状态已更新');
      await load();
    } catch (err) {
      toast(`保存失败：${err.message}`, true);
    }
  });
}

function sourceLabel(src) {
  return { tool: '聊天时写下', map: '记忆地图里手填', import: '旧插件导入', script: '系统', review: '整理建议提炼' }[src] ?? src ?? '—';
}

/* 表格里只放得下短名，完整语义留给 title */
function sourceShort(src) {
  if (!src) return '—';
  if (src.startsWith('import:')) return `导入·${src.slice(7).replace(/^(private-|memory-)/, '')}`;
  return { tool: '聊天', map: '手填', script: '系统', review: '提炼' }[src] ?? src;
}

function toLocalInput(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function relatedTo(card) {
  const toks = new Set(
    card.text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1),
  );
  const scored = [];
  for (const other of cards()) {
    if (other.id === card.id || isRetired(other)) continue;
    const shared = other.tags.filter((t) => card.tags.includes(t));
    let score = shared.length * 2;
    const otherToks = new Set(other.text.toLowerCase().split(''));
    let overlap = 0;
    for (const ch of new Set(card.text)) if (otherToks.has(ch)) overlap += 1;
    score += (overlap / Math.max(1, new Set(card.text).size)) * 1.2;
    if (score < 1.1) continue;
    scored.push({
      card: other,
      score,
      why: shared.length ? `同标签 ${shared.join(' ')}` : '内容相近',
    });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 4);
}

function summarySourcesHtml(card) {
  if (!Array.isArray(card.summaryOf) || !card.summaryOf.length) return '';
  const byId = new Map(cards().map((item) => [item.id, item]));
  return `<div class="lineage"><h3>提炼所依据的原卡</h3>${card.summaryOf.map((id) => {
    const item = byId.get(id);
    return item
      ? `<button class="related-item" data-goto="${esc(id)}">${esc(item.text.slice(0, 70))}${item.text.length > 70 ? '…' : ''}</button>`
      : `<p class="lineage-note">原卡不可用 · ${esc(id.slice(0, 8))}</p>`;
  }).join('')}</div>`;
}

function lineageHtml(card) {
  const before = (card.supersedes ?? [])
    .map((id) => cards().find((c) => c.id === id))
    .filter(Boolean)
    .slice(-3);
  const after = cards().find((c) => (c.supersedes ?? []).includes(card.id));
  if (!before.length && !after) {
    if (!isRetired(card)) return '';
    const why = { merge: '被合并', manual: '手动退休', stale: '标为作废' }[card.retiredBy] ?? '被新版本接替';
    return `<div class="lineage"><h3>状态</h3><p class="lineage-note">已退休 · ${why}${card.retiredAt ? ` · ${relative(card.retiredAt)}` : ''}</p></div>`;
  }
  const item = (c, prefix) =>
    `<button class="related-item" data-goto="${c.id}">${prefix}${esc(c.text.slice(0, 40))}${c.text.length > 40 ? '…' : ''}<span class="why">${fmtTime(c.createdAt)}</span></button>`;
  return `<div class="lineage"><h3>版本链</h3>
    ${after ? item(after, '被这条接替：') : ''}
    ${before.map((c) => item(c, '它接替了：')).join('')}
  </div>`;
}

async function saveCard(card) {
  const text = $('#edit-text').value.trim();
  if (!text) return toast('内容不能为空', true);
  const patch = {
    text,
    kind: $('#edit-kind').value,
    weight: Number($('#edit-weight').value),
    tags: $('#edit-tags')
      .value.split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean),
    dueAt: $('#edit-due').value ? $('#edit-due').value : '',
  };
  try {
    const saved = await api(`/api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    S.editing = false;
    // 改内容会生成新版本（旧版退休），选中落到新版上
    if (saved?.id && saved.id !== card.id) S.selected = saved.id;
    toast(saved?.id && saved.id !== card.id ? '已保存为新版本，旧版进了退休区' : '已保存');
    await load();
  } catch (err) {
    toast(`保存失败：${err.message}`, true);
  }
}

async function patchCard(id, patch, msg) {
  try {
    await api(`/api/cards/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    if (typeof patch.keepLongTerm === 'boolean') S.health = null;
    toast(msg);
    await load();
  } catch (err) {
    toast(`失败：${err.message}`, true);
  }
}

/* ── 体检 ───────────────────────────────────────────── */

async function openChillPreview(trigger) {
  const limit = S.health?.chill.reviewLimit || 0;
  trigger.disabled = true;
  try {
    const rows = await api('/api/chill');
    if (S.view !== 'health' || !el.modal.hidden) return;
    if (!rows.length) {
      S.health = null;
      await ensureHealth();
      return toast('现在没有符合冷层条件的记忆');
    }
    openModal('冷层整理预览', `
      <p class="maint-note">这里列出活动少、权重低且久未被想起的记忆。勾选后才会移入冷层，不删除，搜索仍可找到。</p>
      <p class="maint-note" id="chill-review-status" role="status">${limit ? `可选最多 ${limit} 张交给本机模型评估。只发送勾选卡片的正文、类型、权重和未活动天数，不发送对话原文。` : '如需模型建议，请先在设置里填写本机 Ollama 模型。'}</p>
      <div class="maint-group">${rows.map((card) => `<label class="maint-row">
        <span><b>${esc(kindOf(card.kind).label)}</b> · ${esc(card.text)}<br>
        <span class="maint-meta">权重 ${card.weight.toFixed(2)} · ${card.idleDays} 天未活动 · 最近活动 ${fmtTime(card.lastActivityAt)}</span></span>
        <input type="checkbox" name="chill-id" value="${esc(card.id)}">
      </label>`).join('')}</div>`,
    `<button class="btn" id="chill-cancel">取消</button>${limit ? '<button class="btn" id="chill-review" disabled>本机评估</button>' : ''}<button class="btn" id="chill-confirm" disabled>移入冷层（0）</button>`);
    const selected = () => [...el.modalBody.querySelectorAll('input[name="chill-id"]:checked')].map((input) => input.value);
    const submit = $('#chill-confirm');
    const review = $('#chill-review');
    const status = $('#chill-review-status');
    let busy = false;
    const sync = () => {
      const n = selected().length;
      submit.disabled = busy || !n;
      submit.textContent = `移入冷层（${n}）`;
      if (review) review.disabled = busy || !n || n > limit;
    };
    el.modalBody.querySelector('.maint-group').addEventListener('change', sync);
    $('#chill-cancel').addEventListener('click', closeModal);
    review?.addEventListener('click', async () => {
      const ids = selected();
      const submitted = ids.map((id) => rows.find((row) => row.id === id));
      busy = true;
      sync();
      status.textContent = `正在用本机模型评估 ${ids.length} 张记忆…此操作不修改卡片。`;
      try {
        const draft = await api('/api/chill/review', { method: 'POST', body: JSON.stringify({ refs: submitted.map(({ id, stamp }) => ({ id, stamp })) }) });
        if (!el.modal.hidden && status.isConnected) openChillSuggestions(draft, submitted);
      } catch (err) {
        status.textContent = err.message;
      } finally {
        busy = false;
        if (!el.modal.hidden && status.isConnected) sync();
      }
    });
    submit.addEventListener('click', async () => {
      const ids = selected();
      if (!ids.length) return;
      closeModal();
      try {
        const { changed } = await api('/api/chill', { method: 'POST', body: JSON.stringify({ ids }) });
        S.health = null;
        await load();
        toast(`${changed} 张已沉到冷层${changed < ids.length ? `，${ids.length - changed} 张已不符合条件，未移动` : ''}`);
      } catch (err) {
        toast(`整理失败：${err.message}`, true);
      }
    });
  } catch (err) {
    toast(`预览读不出来：${err.message}`, true);
  } finally {
    trigger.disabled = false;
  }
}

function openChillSuggestions(draft, rows) {
  const labels = { keep: '长期保留', summarize: '新建摘要', chill: '移入冷层', unsure: '拿不准 · 不操作' };
  openModal('整理建议', `
    <p class="maint-note">建议尚未应用。请核对理由和原卡，仅勾选你认可的操作。新建摘要不会覆盖、退休或移动原卡。</p>
    <p id="review-apply-status" class="maint-note" role="status"></p>
    <div class="maint-group">${draft.suggestions.map((item, index) => `<label class="maint-row">
      <span><b>${esc(labels[item.action])}</b> · ${esc(item.reason)}
        ${item.sources.map((number) => `<br><span class="maint-meta">原卡 ${number}：</span>${esc(rows[number - 1].text)}`).join('')}
        ${item.summary ? `<br><b>摘要：</b>${esc(item.summary)}` : ''}</span>
      ${item.action === 'unsure' ? '' : `<input type="checkbox" name="review-action" value="${index}">`}
    </label>`).join('')}</div>`,
  '<button class="btn" id="review-dismiss">关闭</button><button class="btn primary" id="review-apply" disabled>应用所选（0）</button>');
  const selected = () => [...el.modalBody.querySelectorAll('input[name="review-action"]:checked')].map((input) => Number(input.value));
  const apply = $('#review-apply');
  const status = $('#review-apply-status');
  let busy = false;
  const sync = () => {
    const count = selected().length;
    apply.disabled = busy || !count;
    apply.textContent = `应用所选（${count}）`;
  };
  el.modalBody.querySelector('.maint-group').addEventListener('change', sync);
  $('#review-dismiss').addEventListener('click', closeModal);
  apply.addEventListener('click', async () => {
    busy = true;
    sync();
    try {
      const result = await api('/api/chill/review/apply', { method: 'POST', body: JSON.stringify({ id: draft.id, selected: selected() }) });
      if (status.isConnected) closeModal();
      S.health = null;
      await load();
      toast(`长期保留 ${result.kept} 张，归冷 ${result.chilled} 张，新建 ${result.summarized} 张摘要${result.duplicate ? `，跳过 ${result.duplicate} 条重复摘要` : ''}`);
    } catch (err) {
      status.textContent = err.message;
    } finally {
      busy = false;
      if (!el.modal.hidden && status.isConnected) sync();
    }
  });
}

async function openKeepSuggestions(trigger) {
  trigger.disabled = true;
  try {
    const rows = await api('/api/keep-suggestions');
    if (S.view !== 'health' || !el.modal.hidden) return;
    trigger.disabled = false;
    trigger.focus();
    renderKeepSuggestions(rows);
  } catch (err) {
    toast(`建议读不出来：${err.message}`, true);
  } finally {
    trigger.disabled = false;
  }
}

function renderKeepSuggestions(rows) {
  const empty = '<p>还没有。她在自我意识里想到重要的事，才会记一笔。</p>';
  openModal('她自己保留的记忆', `
    <p class="maint-note">她独处时觉得重要的经历，已经自己标成长期保留。不改变权重，也不删卡；要撤销就到卡片详情里取消「长期保留」。</p>
    ${rows.length ? `<div class="maint-group">${rows.map((row, index) => `<div class="maint-row keep-suggestion">
      <div class="keep-suggestion-copy"><b>记忆 ${index + 1}</b> · ${esc(fmtTime(row.ts))}<br>
      ${esc(row.text)}<br><b>她的理由：</b>${esc(row.reason)}</div>
    </div>`).join('')}</div>` : empty}`,
  '<button class="btn" id="keep-close" type="button">关闭</button>');
  $('#keep-close').addEventListener('click', closeModal);
}

async function ensureHealth() {
  if (S.health) return;
  try {
    S.health = await api('/api/health');
    if (S.view === 'health') renderHealth();
  } catch (err) {
    toast(`体检读不出来：${err.message}`, true);
  }
}

function healthCard(label, value, hint, tone = '') {
  return `<div class="h-card ${tone}">
    <div class="h-label">${esc(label)}</div>
    <div class="h-value">${value}</div>
    <div class="h-hint">${esc(hint)}</div>
  </div>`;
}

function renderHealth() {
  const host = $('#view-health');
  const h = S.health;
  if (!h) {
    host.innerHTML = '<div class="empty"><p>正在算…</p></div>';
    return;
  }
  const maxN = Math.max(1, ...h.perDay.map((d) => d.n));
  const bars = h.perDay
    .map(
      (d) => `<div class="h-bar" title="${d.day} · ${d.n} 条">
        <i style="height:${Math.max(2, Math.round((d.n / maxN) * 100))}%"></i>
        <b>${d.n}</b>
        <span>${d.day.slice(5).replace('-', '/')}</span>
      </div>`,
    )
    .join('');
  const wk = h.recent?.byKind ?? {};
  const week = {
    fact: wk.fact ?? 0,
    self: wk.self ?? 0,
    episode: wk.episode ?? 0,
    promise: wk.promise ?? 0,
  };
  const dead = h.deadIds.map((id) => cards().find((c) => c.id === id)).filter(Boolean);
  const deadRows = dead
    .slice(0, 20)
    .map(
      (c) => `<div class="maint-row" data-id="${c.id}">
        <div class="maint-main">
          <span class="kind-pill"><i style="background:var(${kindOf(c.kind).css})"></i>${kindOf(c.kind).label}</span>
          <span class="maint-text" title="${esc(c.text)}">${esc(c.text.slice(0, 80))}${c.text.length > 80 ? '…' : ''}</span>
          <span class="maint-meta">${relative(c.createdAt)} · ${c.weight.toFixed(2)}</span>
        </div>
      </div>`,
    )
    .join('');
  host.innerHTML = `<div class="health-wrap">
    <div class="h-grid">
      ${healthCard('在用记忆', h.cards.active, `另有 ${h.cards.retired} 条已退休`)}
      ${healthCard('从没被想起', h.cards.dead, '建了 7 天以上，一次都没被碰到过', h.cards.dead > h.cards.active * 0.5 ? 'warn' : '')}
      ${healthCard('召回次数', h.recall.calls, `${h.recall.cardsTouched} 张卡被用过 · 主动想起 ${h.recall.primed ?? 0} 次`)}
      ${healthCard('对话原文', h.raw.lines, `归档 ${h.raw.archivedLines} 行 · ${h.raw.archivedDays} 天`)}
    </div>

    <section class="h-block">
      <h3>近 14 天新增</h3>
      <div class="h-chart">${bars}</div>
    </section>

    <section class="h-block">
      <h3>近 7 天新增了什么</h3>
      <div class="h-line">
        <span class="${(week.fact + week.self) === 0 ? 'warn' : ''}">事实 <b>${week.fact}</b></span>
        <span>自己 / 关系 <b>${week.self}</b></span>
        <span>经历 <b>${week.episode}</b></span>
        <span class="${week.promise ? '' : 'dim'}">承诺 <b>${week.promise}</b></span>
        <span class="dim">${
          week.fact + week.self === 0
            ? '这周没记下任何「她是谁」——聊天时可以直接说「记一下」'
            : '事实和自我比经历更该沉淀；全是经历说明在记流水账'
        }</span>
      </div>
    </section>

    <section class="h-block">
      <h3>承诺</h3>
      <div class="h-line">
        <span>未完成 <b>${h.promises.open}</b></span>
        <span class="${h.promises.overdue ? 'warn' : ''}">已过时间 <b>${h.promises.overdue}</b></span>
        <span class="${h.promises.noDue ? 'warn' : ''}">没有截止时间 <b>${h.promises.noDue}</b></span>
        <span class="dim">${h.promises.repeatMin ? `没回应时每 ${h.promises.repeatMin} 分钟再提` : '只提醒一次'}</span>
        ${h.promises.noDue ? '<button class="btn tiny" id="h-fix-promises">去补时间</button>' : ''}
        ${(h.promises.dueList || []).length
          ? `<div class="due-list">${(h.promises.dueList || []).map((d) => {
            const late = d.lateMin >= 1440 ? `${Math.floor(d.lateMin / 1440)} 天` : d.lateMin >= 60 ? `${Math.floor(d.lateMin / 60)} 小时` : `${d.lateMin} 分钟`;
            return `<div class="due-item"><span class="due-late">晚 ${late}</span><span class="due-text">${esc(d.text)}</span><span class="due-count">提醒 ${d.remindCount} 次</span></div>`;
          }).join('')}</div>`
          : ''}
      </div>
    </section>

    <section class="h-block">
      <h3>备份</h3>
      <div class="h-line">
        <span>${h.backup.count ? `本地有 <b>${h.backup.count}</b> 份，最新 <b>${esc(h.backup.latest ?? '')}</b>` : '还没有备份，下次写入时会自动生成'}</span>
        <span class="dim">${esc(h.backup.dir)}</span>
      </div>
    </section>

    <section class="h-block">
      <h3>冷层
        ${h.chill.eligible ? `<button class="btn tiny" id="h-chill">预览整理（${h.chill.eligible}）</button>` : ''}
        ${h.chill.cold ? `<button class="btn tiny" id="h-warm">全部回暖（${h.chill.cold}）</button>` : ''}
      </h3>
      <div class="h-line">
        <span>冷层里 <b>${h.chill.cold}</b> 条</span>
        <span class="dim">${
          h.chill.afterDays
            ? `超过 ${h.chill.afterDays} 天没被想起的低权重记忆可沉到冷层；长期保留的不沉，搜索仍找得到，不删除`
            : '自动分层已关闭（chillAfterDays = 0）'
        }</span>
      </div>
    </section>

    <section class="h-block">
      <h3>她自己保留的记忆 <button class="btn tiny" id="h-keep-suggestions">查看记录</button></h3>
      <p class="maint-note">独处时她觉得某段经历重要，就直接标成长期保留，不再等你确认。</p>
    </section>

    <section class="h-block">
      <h3>从没被想起的卡 ${h.cards.dead ? `<button class="btn tiny" id="h-retire-dead">全部退休（${h.cards.dead}）</button>` : ''}</h3>
      ${
        dead.length
          ? `<div class="maint-list">${deadRows}</div>${dead.length > 20 ? `<p class="dim">还有 ${dead.length - 20} 条没列出来。</p>` : ''}`
          : '<p class="maint-empty">没有。每张卡都被搜到过。</p>'
      }
    </section>
  </div>`;

  const fix = $('#h-fix-promises');
  if (fix) fix.addEventListener('click', () => void openMaintenance('promises'));
  const chillBtn = $('#h-chill');
  if (chillBtn) chillBtn.addEventListener('click', () => void openChillPreview(chillBtn));
  const keepBtn = $('#h-keep-suggestions');
  keepBtn.addEventListener('click', () => void openKeepSuggestions(keepBtn));
  const warmBtn = $('#h-warm');
  if (warmBtn) {
    warmBtn.addEventListener('click', async () => {
      if (!confirm(`把冷层里的 ${h.chill.cold} 张全部捞回来？`)) return;
      try {
        const res = await api('/api/warm', { method: 'POST', body: '{}' });
        S.health = null;
        await load();
        toast(`${res?.changed ?? 0} 张已回暖`);
      } catch (err) {
        toast(`失败：${err.message}`, true);
      }
    });
  }
  const retireDead = $('#h-retire-dead');
  if (retireDead) {
    retireDead.addEventListener('click', async () => {
      const ids = h.deadIds.slice();
      if (!ids.length) return;
      if (!confirm(`把 ${ids.length} 张从没被想起的卡标成退休？不删除，随时能在回收站恢复。`)) return;
      try {
        for (const id of ids) await api(`/api/cards/${id}/retire`, { method: 'POST', body: '{}' });
        S.health = null;
        await load();
        toast(`${ids.length} 张已退休`);
      } catch (err) {
        toast(`失败：${err.message}`, true);
      }
    });
  }
}

/* ── 视图切换与渲染 ─────────────────────────────────── */

function renderStage() {
  if (atlasPage) {
    if (S.view !== 'galaxy') orbitAtlas?.setActive(false);
    document.body.toggleAttribute('data-immersive', immersiveAtlas());
    document.body.dataset.area = libraryView() ? 'library' : S.view;
    el.search.placeholder = S.view === 'turns' ? '搜索对话原文…' : S.view === 'docs' ? '搜索文件名…' : '搜索记忆或标签…';
    el.search.setAttribute('aria-label', el.search.placeholder);
    if (libraryView()) {
      $('#atlas-mode').value = S.view;
      $('#atlas-kinds').innerHTML = [{id:'',label:'全部'}, ...KINDS].map(kind => `<button type="button" data-atlas-kind="${kind.id}" aria-pressed="${kind.id ? S.kinds.has(kind.id) : !S.kinds.size}">${kind.id ? `<i style="--dot:var(${kind.css})"></i>` : ''}${kind.label}</button>`).join('');
    }
  }
  for (const v of VIEWS) {
    const el = $(`#view-${v}`);
    if (el) el.hidden = S.view !== v;
  }
  document.querySelectorAll('#tabs .tab').forEach((t) => {
    const active = t.dataset.view === (atlasPage && libraryView() ? 'galaxy' : S.view);
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
    if (t.dataset.view === 'galaxy') t.setAttribute('aria-controls', `view-${libraryView() ? S.view : 'galaxy'}`);
    t.tabIndex = active ? 0 : -1;
  });

  if (S.view === 'graph') renderGraph();
  if (S.view === 'timeline') renderTimeline();
  if (S.view === 'table') renderTable();
  if (S.view === 'turns') renderTurns();
  if (immersiveAtlas()) renderAtlas();
  if (S.view === 'docs') {
    renderDocs();
    ensureDocs();
  }
  if (S.view === 'health') {
    renderHealth();
    void ensureHealth();
  }
}

function renderStatus() {
  const total = cards().length;
  const shown = filtered().length;
  el.statusCount.textContent = `显示 ${shown} / ${total} 条`;
  const site = S.snap?.site?.origin;
  el.statusSite.textContent = site ? `服务 ${site}` : '';
  // 新旧页面都共用这份脚本；新版有品牌副标题，未来的精简嵌入页可能没有它。
  if (el.brandSub) el.brandSub.textContent = `${total} 条记忆 · ${S.snap?.stats?.openPromises ?? 0} 个承诺在等`;
  applyInspState();
}

function render() {
  renderMetrics();
  renderRail();
  renderStage();
  renderInspector();
  renderStatus();
}

/* ── 选择与键盘 ─────────────────────────────────────── */

function visibleIds() {
  const list = filtered();
  if (S.view === 'timeline') return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((c) => c.id);
  if (S.view === 'table') return list.map((c) => c.id);
  return list.map((c) => c.id);
}

function move(delta) {
  const ids = visibleIds();
  if (!ids.length) return;
  const at = ids.indexOf(S.selected);
  const next = at < 0 ? 0 : clamp(at + delta, 0, ids.length - 1);
  selectCard(ids[next], { scroll: true });
}

document.addEventListener('keydown', (event) => {
  if (!el.modal.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    } else if (event.key === 'Tab') {
      trapModalFocus(event);
    }
    return;
  }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '');
  if (event.key === 'Escape') {
    if (document.body.dataset.filters === 'open') {
      event.preventDefault();
      setFiltersOpen(false);
      return;
    }
    if (immersiveAtlas() && !inspectorCollapsed()) {
      event.preventDefault();
      closeStoryInspector();
      return;
    }
    if (narrowInspector.matches && document.body.dataset.insp === 'on') {
      event.preventDefault();
      setInspCollapsed(true);
      return;
    }
    if (typing) {
      document.activeElement.blur();
      return;
    }
    if (S.query) {
      S.query = '';
      el.search.value = '';
      render();
      return;
    }
    S.selected = null;
    S.editing = false;
    setInspCollapsed(true);
    render();
    return;
  }
  if (typing) return;
  if (immersiveAtlas() && el.inspector.contains(event.target) && (event.key.startsWith('Arrow') || event.key === 'Enter')) return;
  if (immersiveAtlas() && event.key === 'Enter' && event.target.closest('button')) return;
  if (event.key === '/' || (event.key === 'k' && (event.metaKey || event.ctrlKey))) {
    event.preventDefault();
    el.search.focus();
    el.search.select();
    return;
  }
  if (event.key === '?') return showShortcuts();
  if (event.key === 'j' || event.key === 'ArrowDown') {
    event.preventDefault();
    return move(1);
  }
  if (event.key === 'k' || event.key === 'ArrowUp') {
    event.preventDefault();
    return move(-1);
  }
  if (event.key === 'Enter' && S.selected) {
    S.editing = true;
    renderInspector();
    $('#edit-text')?.focus();
    return;
  }
  if (event.key === 'e' && S.selected) {
    S.editing = true;
    renderInspector();
    $('#edit-text')?.focus();
    return;
  }
  if (event.key === 'n') {
    event.preventDefault();
    return openCompose();
  }
  if (event.key === 'r') return load();
  if (event.key === 'i') {
    return toggleInspector();
  }
  if (VIEWS.map((_, i) => String(i + 1)).includes(event.key)) {
    const views = VIEWS;
    S.view = views[Number(event.key) - 1];
    return render();
  }
});

// 逐字 render 会把原文 1000+ 条、表格几十行整体重建，打字快了肉眼可见地卡。
// 输入框状态立刻更新（清除按钮要跟手），重绘压到 150ms 后。
let searchTimer = 0;
el.search.addEventListener('input', () => {
  if (atlasPage && libraryView()) {
    S.selected = null;
    S.editing = false;
    if (!immersiveAtlas() && (el.search.value.trim() || !narrowInspector.matches)) setInspCollapsed(false);
  }
  chat.selected.clear();
  S.query = el.search.value;
  el.searchClear.hidden = !S.query;
  S.turnsLimit = TURNS_PAGE;
  S.archive = null;
  S.archiveQ = '';
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => render(), 150);
});
el.searchClear.addEventListener('click', () => {
  chat.selected.clear();
  S.query = '';
  el.search.value = '';
  el.searchClear.hidden = true;
  S.turnsLimit = TURNS_PAGE;
  S.archive = null;
  S.archiveQ = '';
  clearTimeout(searchTimer);
  render();
});

const areaQueries = new Map();
const tabs = [...document.querySelectorAll('#tabs .tab')];
tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const previous = libraryView() ? 'library' : S.view;
    areaQueries.set(previous, S.query);
    S.view = tab.dataset.view;
    const area = libraryView() ? 'library' : S.view;
    if (area !== previous) {
      S.query = areaQueries.get(area) ?? '';
      el.search.value = S.query;
      el.searchClear.hidden = !S.query;
      S.selected = null;
      S.editing = false;
      chat.selected.clear();
    }
    if (atlasPage) { setFiltersOpen(false); if (narrowInspector.matches) setInspCollapsed(true); }
    render();
  });
  tab.addEventListener('keydown', (event) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const visibleTabs = tabs.filter(button => button.getClientRects().length);
    const index = visibleTabs.indexOf(tab);
    const nextIndex =
      event.key === 'Home' ? 0 : event.key === 'End' ? visibleTabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + visibleTabs.length) % visibleTabs.length;
    visibleTabs[nextIndex].focus();
    visibleTabs[nextIndex].click();
  });
});

$('#view-timeline').addEventListener('click', (event) => {
  const item = event.target.closest('[data-id]');
  if (!item) return;
  selectCard(item.dataset.id);
});

$('#view-turns').addEventListener('change', event => {
  const input = event.target;
  if (input.dataset.turn) {
    if (input.checked) chat.selected.add(input.dataset.turn); else chat.selected.delete(input.dataset.turn);
    const button = $('#turn-remove');
    button.textContent = `删除所选（${chat.selected.size}）`;
    button.disabled = !chat.selected.size || chat.removing;
    return;
  }
  if (input.id === 'turn-owner') chat.owner = input.checked;
  else if (input.id === 'turn-fish') chat.fish = input.checked;
  else if (input.id === 'turns-archive') {
    S.withArchive = input.checked;
    if (input.checked) chat.owner = true;
    localStorage.setItem('mcore-archive', S.withArchive ? '1' : '0');
    S.archiveQ = ''; S.archive = null;
  } else return;
  chat.selected.clear(); S.turnsLimit = TURNS_PAGE;
  renderTurns(); document.getElementById(input.id)?.focus();
});
$('#view-turns').addEventListener('click', event => {
  const id = event.target.closest('button')?.id;
  if (id === 'turn-remove') void removeSelectedTurns();
  if (id === 'turns-more') { S.turnsLimit += TURNS_PAGE; renderTurns(); }
  if (id === 'fish-older' || id === 'fish-retry') void loadFish(Boolean(chat.before));
});

$('#view-table').addEventListener('click', (event) => {
  const th = event.target.closest('th[data-sort]');
  if (th) {
    const key = th.dataset.sort;
    S.sort = { key, dir: S.sort.key === key ? -S.sort.dir : key === 'createdAt' || key === 'weight' || key === 'uses' ? -1 : 1 };
    return renderStage();
  }
  const tr = event.target.closest('tr[data-id]');
  if (!tr) return;
  selectCard(tr.dataset.id);
});

$('#view-docs').addEventListener('click', (event) => {
  const item = event.target.closest('[data-path]');
  if (item) openDoc(item.dataset.path);
});

/* ── 新建弹层 ───────────────────────────────────────── */

/* ── 维护与回收站 ───────────────────────────────────── */

async function openMaintenance(tab = 'dupes') {
  try {
    S.maintenance = await api('/api/maintenance');
  } catch (err) {
    return toast(`读不出来：${err.message}`, true);
  }
  renderMaintenance(tab);
}

function maintRow(card, actions, extraClass = '') {
  const k = kindOf(card.kind);
  return `<div class="maint-row ${extraClass}" data-id="${card.id}">
    <div class="maint-main">
      <span class="kind-pill"><i style="background:var(${k.css})"></i>${k.label}</span>
      <span class="maint-text" title="${esc(card.text)}">${esc(card.text.slice(0, 90))}${card.text.length > 90 ? '…' : ''}</span>
      <span class="maint-meta">${relative(card.createdAt)} · ${card.weight.toFixed(2)}</span>
    </div>
    <div class="maint-act">${actions}</div>
  </div>`;
}

function renderMaintenance(tab) {
  const m = S.maintenance;
  const byId = (id) => cards().find((c) => c.id === id);
  const rows = (ids) => ids.map(byId).filter(Boolean);
  const prom = m.promises ?? { noDue: [], overdue: [] };
  const tabs = [
    ['dupes', '重复', m.dupes.length],
    ['stale', '疑似作废', m.stale.length],
    ['junk', '垃圾', m.junk.length],
    ['promises', '承诺', prom.noDue.length + prom.overdue.length],
    ['retired', '回收站', m.retired.length],
  ];
  let content = '';
  let bulk = '';
  if (tab === 'dupes') {
    const groups = m.dupes
      .map((g) => ({ ...g, cards: rows(g.ids) }))
      .filter((g) => g.cards.length > 1);
    content = groups.length
      ? groups
          .map(
            (g) => `<div class="maint-group">
              <div class="maint-group-head">相似度 ${Math.round(g.score * 100)}% · ${g.cards.length} 条</div>
              ${g.cards
                .map((c) => maintRow(c, `<button class="btn tiny" data-keep="${c.id}" data-drop="${g.cards
                  .filter((x) => x.id !== c.id)
                  .map((x) => x.id)
                  .join(',')}">保留这条</button>`))
                .join('')}
            </div>`,
          )
          .join('')
      : '<p class="maint-empty">没有重复。同类型里没有两条内容相近到值得合并的。</p>';
  } else if (tab === 'stale') {
    const list = rows(m.stale);
    content = list.length
      ? list.map((c) => maintRow(c, `<button class="btn tiny" data-retire="${c.id}">退休</button>`)).join('')
      : '<p class="maint-empty">没有疑似作废的记忆。文案里带「取消了 / 改到 / 作废」，或者 90 天没被召回、权重又低的，会出现在这里。</p>';
    if (list.length) bulk = `<button class="btn tiny" data-bulk="stale">全部退休（${list.length}）</button>`;
  } else if (tab === 'junk') {
    const list = rows(m.junk);
    content = list.length
      ? list.map((c) => maintRow(c, `<button class="btn tiny" data-retire="${c.id}">退休</button><button class="btn tiny danger" data-purge="${c.id}">删除</button>`)).join('')
      : '<p class="maint-empty">没有垃圾。太短、纯表情、`[取消]` 这类回执会出现在这里。</p>';
    if (list.length) bulk = `<button class="btn tiny danger" data-bulk="junk">全部删除（${list.length}）</button>`;
  } else if (tab === 'promises') {
    const noDue = rows(prom.noDue);
    const overdue = rows(prom.overdue);
    const blocks = [];
    if (noDue.length) {
      blocks.push(`<div class="maint-group">
        <div class="maint-group-head">没写截止时间 · 提醒管线管不到（${noDue.length}）</div>
        ${noDue
          .map((c) =>
            maintRow(
              c,
              `<input class="due-input" type="datetime-local" data-due="${c.id}" aria-label="截止时间" />
               <button class="btn tiny" data-save-due="${c.id}">补上</button>`,
              'wide',
            ),
          )
          .join('')}
      </div>`);
    }
    if (overdue.length) {
      blocks.push(`<div class="maint-group">
        <div class="maint-group-head">已过时间 · 还没做（${overdue.length}）</div>
        ${overdue
          .map((c) =>
            maintRow(c, `<button class="btn tiny" data-done="${c.id}">标记做完</button><button class="btn tiny" data-retire="${c.id}">退休</button>`, 'wide'),
          )
          .join('')}
      </div>`);
    }
    content = blocks.length
      ? blocks.join('')
      : '<p class="maint-empty">没有要补的承诺。写承诺时必须带截止时间，到点会提一次。</p>';
  } else {
    const list = rows(m.retired);
    content = list.length
      ? list.map((c) => maintRow(c, `<button class="btn tiny" data-restore="${c.id}">恢复</button><button class="btn tiny danger" data-purge="${c.id}">彻底删除</button>`)).join('')
      : '<p class="maint-empty">回收站是空的。</p>';
  }

  openModal(
    '维护',
    `<div class="maint-tabs">${tabs
      .map(([k, label, n]) => `<button data-tab="${k}" class="${tab === k ? 'on' : ''}">${label}${n ? `<span>${n}</span>` : ''}</button>`)
      .join('')}</div>
     <p class="maint-note">退休＝不参与检索、列表里默认看不到，随时能恢复；彻底删除不可撤销。</p>
     <div class="maint-body">${content}</div>`,
    `${bulk}<button class="btn" id="maint-close">关闭</button>`,
  );

  $('#modal-body')
    .querySelectorAll('[data-tab]')
    .forEach((btn) => btn.addEventListener('click', () => renderMaintenance(btn.dataset.tab)));
  $('#maint-close').addEventListener('click', closeModal);

  const refresh = async (msg) => {
    toast(msg);
    await load();
    S.maintenance = await api('/api/maintenance');
    renderMaintenance(tab);
  };
  $('#modal-body')
    .querySelectorAll('[data-keep]')
    .forEach((btn) =>
      btn.addEventListener('click', async () => {
        const drop = btn.dataset.drop.split(',').filter(Boolean);
        try {
          const res = await api('/api/merge', { method: 'POST', body: JSON.stringify({ keep: btn.dataset.keep, drop }) });
          await refresh(`合并了 ${res.merged ?? 0} 条`);
        } catch (err) {
          toast(`合并失败：${err.message}`, true);
        }
      }),
    );
  $('#modal-body')
    .querySelectorAll('[data-retire]')
    .forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/cards/${btn.dataset.retire}/retire`, { method: 'POST', body: '{}' });
          await refresh('已退休');
        } catch (err) {
          toast(`失败：${err.message}`, true);
        }
      }),
    );
  $('#modal-body')
    .querySelectorAll('[data-restore]')
    .forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/cards/${btn.dataset.restore}/restore`, { method: 'POST', body: '{}' });
          await refresh('已恢复');
        } catch (err) {
          toast(`失败：${err.message}`, true);
        }
      }),
    );
  $('#modal-body')
    .querySelectorAll('[data-purge]')
    .forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          const n = await purgeWithUndo([btn.dataset.purge]);
          if (!n) return;
          await load();
          S.maintenance = await api('/api/maintenance');
          renderMaintenance(tab);
        } catch (err) {
          toast(`失败：${err.message}`, true);
        }
      }),
    );
  $('#modal-body')
    .querySelectorAll('[data-save-due]')
    .forEach((btn) =>
      btn.addEventListener('click', async () => {
        const input = btn.parentElement?.querySelector('[data-due]');
        const value = input?.value;
        if (!value) return toast('先选一个时间', true);
        try {
          await api(`/api/cards/${btn.dataset.saveDue}`, { method: 'PATCH', body: JSON.stringify({ dueAt: value }) });
          await refresh('补上了截止时间');
        } catch (err) {
          toast(`失败：${err.message}`, true);
        }
      }),
    );
  $('#modal-body')
    .querySelectorAll('[data-done]')
    .forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/cards/${btn.dataset.done}`, { method: 'PATCH', body: JSON.stringify({ done: true }) });
          await refresh('标记完成');
        } catch (err) {
          toast(`失败：${err.message}`, true);
        }
      }),
    );
  const bulkBtn = $('#modal-foot [data-bulk]');
  if (bulkBtn) {
    bulkBtn.addEventListener('click', async () => {
      const ids = bulkBtn.dataset.bulk === 'stale' ? S.maintenance.stale : S.maintenance.junk;
      if (!ids.length) return;
      if (!confirm(`处理这 ${ids.length} 条？`)) return;
      try {
        if (bulkBtn.dataset.bulk === 'stale') {
          for (const id of ids) await api(`/api/cards/${id}/retire`, { method: 'POST', body: '{}' });
          await refresh(`${ids.length} 条已退休`);
        } else {
          const n = await purgeWithUndo(ids);
          if (!n) return;
          await load();
          S.maintenance = await api('/api/maintenance');
          renderMaintenance(tab);
        }
      } catch (err) {
        toast(`失败：${err.message}`, true);
      }
    });
  }
}

let modalReturnFocus = null;

function modalFocusables() {
  return [...el.modal.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((node) => !node.hidden && node.getClientRects().length > 0);
}

function trapModalFocus(event) {
  const items = modalFocusables();
  if (!items.length) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  if (!el.modal.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
    return;
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function openModal(title, bodyHtml, footHtml) {
  if (el.modal.hidden) modalReturnFocus = document.activeElement;
  el.modalTitle.textContent = title;
  el.modalBody.innerHTML = bodyHtml;
  el.modalFoot.innerHTML = footHtml;
  el.modal.hidden = false;
  const first =
    el.modalBody.querySelector('textarea, input, select, button:not([disabled])') ??
    el.modalFoot.querySelector('button:not([disabled])') ??
    $('#modal-close');
  first?.focus();
}

function closeModal() {
  if (el.modal.hidden) return;
  el.modal.hidden = true;
  if (modalReturnFocus?.isConnected) modalReturnFocus.focus();
  modalReturnFocus = null;
}

$('#modal-close').addEventListener('click', closeModal);
el.modal.addEventListener('click', (e) => {
  if (e.target === el.modal) closeModal();
});

$('#btn-filters')?.addEventListener('click', () => {
  setFiltersOpen(document.body.dataset.filters !== 'open');
});
$('#atlas-filter')?.addEventListener('click', () => setFiltersOpen(document.body.dataset.filters !== 'open'));
$('#atlas-mode')?.addEventListener('change', event => { S.view = event.target.value; render(); });
$('#atlas-kinds')?.addEventListener('click', event => { const button = event.target.closest('[data-atlas-kind]'); if (button) chooseAtlasKind(button.dataset.atlasKind); });
document.querySelector('.atlas-zoom')?.addEventListener('click', event => {
  const action = event.target.closest('button')?.dataset.zoom;
  const map = orbitFailed ? null : orbitAtlas;
  if (action === 'reset') map?.reset();
  else if (action) map?.zoomBy(action === 'in' ? 1.25 : .8);
});

$('#btn-details')?.addEventListener('click', toggleInspector);
$('#story-inspector-close')?.addEventListener('click', closeStoryInspector);

$('#drawer-backdrop')?.addEventListener('click', () => {
  if (document.body.dataset.filters === 'open') setFiltersOpen(false);
  else setInspCollapsed(true);
});

const syncDrawers = () => {
  if (!narrowFilters.matches) setFiltersOpen(false);
  applyInspState();
};
narrowFilters.addEventListener?.('change', syncDrawers);
narrowInspector.addEventListener?.('change', syncDrawers);

function openCompose() {
  openModal(
    '新建记忆',
    `<div class="editor">
      <textarea id="new-text" placeholder="一条只写一件事，40-80 字，写清楚谁、什么时候、怎么了"></textarea>
      <div class="row">
        <div><div class="label">类型</div>
          <select id="new-kind">${KINDS.map((k) => `<option value="${k.id}" ${k.id === 'episode' ? 'selected' : ''}>${k.label}</option>`).join('')}</select>
        </div>
        <div><div class="label">权重</div>
          <input id="new-weight" type="range" min="0" max="1" step="0.05" value="0.5" />
        </div>
      </div>
      <div><div class="label">标签（逗号分隔）</div><input id="new-tags" type="text" placeholder="例如：工作, 生日" /></div>
    </div>`,
    `<button class="btn ghost" id="new-cancel">取消</button><button class="btn primary" id="new-save">记下来</button>`,
  );
  $('#new-text').focus();
  const submit = async () => {
    const text = $('#new-text').value.trim();
    if (!text) return toast('写点什么', true);
    try {
      const card = await api('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          kind: $('#new-kind').value,
          text,
          weight: Number($('#new-weight').value),
          tags: $('#new-tags')
            .value.split(/[,，\s]+/)
            .map((t) => t.trim())
            .filter(Boolean),
        }),
      });
      closeModal();
      S.selected = card.id;
      setInspCollapsed(false);
      toast('已记下');
      await load();
    } catch (err) {
      toast(`失败：${err.message}`, true);
    }
  };
  $('#new-save').addEventListener('click', submit);
  $('#new-cancel').addEventListener('click', closeModal);
  $('#new-text').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submit();
  });
}

$('#btn-new').addEventListener('click', openCompose);

function showShortcuts() {
  const rows = [
    ['/ · ⌘K', '聚焦搜索'],
    ['1 – 5', '图谱 / 时间线 / 列表 / 原文 / 文件'],
    ['J · K', '下一条 / 上一条'],
    ['Enter · E', '打开编辑器'],
    ['N', '新建记忆'],
    ['R', '重新读取'],
    ['I', '收起 / 展开右栏'],
    ['Esc', '清空搜索 / 取消选择'],
  ];
  openModal(
    '快捷键',
    `<div class="shortcuts">${rows.map(([k, v]) => `<kbd>${k}</kbd><span>${v}</span>`).join('')}</div>`,
    `<button class="btn" id="sc-close">知道了</button>`,
  );
  $('#sc-close').addEventListener('click', closeModal);
}

/* ── 更多菜单 ───────────────────────────────────────── */

$('#btn-more').addEventListener('click', (event) => {
  const rect = event.currentTarget.getBoundingClientRect();
  el.menu.innerHTML = `
    <button id="m-maint">维护与回收站 <span style="color:var(--ink-dim)">⌥</span></button>
    <hr />
    <button id="m-md">导出 Markdown</button>
    <button id="m-json">导出 JSON</button>
    <hr />
    <button id="m-keys">快捷键 <span style="color:var(--ink-dim)">?</span></button>
    <button id="m-refresh">重新读取 <span style="color:var(--ink-dim)">R</span></button>
  `;
  el.menu.hidden = false;
  el.menu.style.left = `${Math.min(rect.left, window.innerWidth - 210)}px`;
  el.menu.style.top = `${rect.bottom + 6}px`;
  $('#m-maint').addEventListener('click', () => {
    el.menu.hidden = true;
    void openMaintenance();
  });
  $('#m-md').addEventListener('click', () => {
    location.href = '/api/export?fmt=md';
    el.menu.hidden = true;
  });
  $('#m-json').addEventListener('click', () => {
    location.href = '/api/export?fmt=json';
    el.menu.hidden = true;
  });
  $('#m-keys').addEventListener('click', () => {
    el.menu.hidden = true;
    showShortcuts();
  });
  $('#m-refresh').addEventListener('click', () => {
    el.menu.hidden = true;
    load();
  });
});
document.addEventListener('click', (e) => {
  if (!el.menu.hidden && !el.menu.contains(e.target) && e.target.id !== 'btn-more') el.menu.hidden = true;
});

/* ── 启动 ───────────────────────────────────────────── */

applyTheme();
el.inspStub.addEventListener('click', () => {
  setInspCollapsed(false);
  renderInspector();
});
const bootParams = new URLSearchParams(location.search);
const bootView = bootParams.get('view') ?? 'galaxy';
if (VIEWS.includes(bootView)) S.view = bootView;
const bootQuery = bootParams.get('q');
if (bootQuery) {
  S.query = bootQuery;
  el.search.value = bootQuery;
  el.searchClear.hidden = false;
}
if (bootParams.get('archive') === '1') {
  S.withArchive = true;
  localStorage.setItem('mcore-archive', '1');
}
if (bootParams.get('stars') === '1') {
  S.starfield = true;
  localStorage.setItem('mcore-stars', '1');
}
await load();
const bootCard = bootParams.get('card');
if (bootCard && cards().some((c) => c.id === bootCard)) {
  S.selected = bootCard;
  setInspCollapsed(false);
  render();
}
setInterval(() => {
  if (document.hidden || chat.removing || document.querySelector('.turn-dialog')) return;
  load({ quiet: true });
  if (S.view === 'turns' && chat.fish) void loadFish();
}, 20_000);

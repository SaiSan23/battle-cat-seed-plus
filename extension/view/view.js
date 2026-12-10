import { buildEventUrl } from '../lib/godfat.js';
import { parseRollTable, guaranteedSize } from '../lib/parser.js';
import { mergeBanners } from '../lib/merge.js';
import { mapWithLimit } from '../lib/concurrency.js';
import { shortBannerName, bannerDateRange } from '../lib/banner-names.js';
import { cacheKey, cacheGet, cacheSet, clearCache, purgeOldCaches } from '../lib/cache.js';
import { planRoutes, MAX_TARGETS } from '../lib/route.js';
import { actualRarity } from '../lib/rarity.js';
import { loadCatList } from '../lib/catlist-loader.js';
import { godfatFetch } from '../lib/godfat-fetch.js';
import { loadOwned, saveOwned, fetchOCode } from '../lib/owned.js';
import { groupState, rangeIndices } from '../lib/multiselect.js';

// 外開連結圖示（Feather 風 stroke，內嵌 SVG，CSP 安全）
const GF_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M14 4h6v6"/><path d="M20 4 10 14"/>' +
  '<path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/></svg>';

const CONCURRENCY = 5;
const qp = new URLSearchParams(location.search);
const seed = Number(qp.get('seed'));
const count = Number(qp.get('count')) || 100;
const lang = qp.get('lang') || 'tw';
const last = qp.get('last') || undefined; // 影響 1A 是否為重複稀有
const eventIds = (qp.get('events') || '').split(',').filter(Boolean);

document.querySelector('#seed-label').textContent = `（種子 ${seed}）`;
document.querySelector('#count').value = count;

const hidden = new Set(); // 被隱藏的 bannerId
let currentEntries = []; // 目前已載入的 entries（供開關重繪，不需重抓）
const routeTargets = new Map(); // id -> { id, kind, label, accept:Set<'bid|pos'> }
let lastPlanResult = null; // 最近一次規劃結果

// 逐卡池「強制保證」（模擬用，localStorage 持久化）：''＝原生——不帶 force_guaranteed，
// godfat 會依該場次遊戲資料的必中旗標（guaranteed→11、step_up→15）自動填保證欄；
// 7/11/15＝force_guaranteed 覆蓋，僅在想模擬「這場沒有的必中」時使用。
const GU_SIZES = ['2', '7', '11', '15']; // godfat force_guaranteed 支援值；批次與逐卡池下拉皆由此產生
const GU_KEY = 'bcsp:gu-force';
localStorage.removeItem('bcsp:gu-values'); // 舊版鍵：值來自「照名稱猜必中」的錯誤預設，直接淘汰
purgeOldCaches(); // 舊命名空間（v4 以前）孤兒鍵主動釋放
let guValues = new Map();
try { guValues = new Map(Object.entries(JSON.parse(localStorage.getItem(GU_KEY) || '{}'))); } catch { /* 壞值 → 空 */ }
function saveGu() { localStorage.setItem(GU_KEY, JSON.stringify(Object.fromEntries(guValues))); }
function guFor(id) { return guValues.get(id) ?? ''; }
// popup 帶入 godfat 頁的 force_guaranteed（格式「event:size」）：只當初始值，不蓋使用者已存的設定
{
  const [fev, fsize] = (qp.get('force') || '').split(':');
  if (fev && GU_SIZES.includes(fsize) && eventIds.includes(fev) && !guValues.has(fev)) {
    guValues.set(fev, fsize);
    saveGu();
  }
}

// 顯示模式：'both'（圖文並茂，預設）、'text'（純文字）、'image'（純圖片）
const DISPLAY_KEY = 'bcsp:view-display';
let displayMode = localStorage.getItem(DISPLAY_KEY) || 'both';
const displaySel = document.querySelector('#display-mode');
if (displaySel) {
  displaySel.value = displayMode;
  displaySel.addEventListener('change', () => {
    displayMode = displaySel.value;
    localStorage.setItem(DISPLAY_KEY, displayMode);
    renderTable(currentEntries);
  });
}

const ICON_BASE = 'https://battlecatsinfo.github.io/img/u';
function catAvatarHtml(name) {
  if (displayMode === 'text') return '';
  const id = catIdOf(name);
  if (id == null) return '';
  const src = `${ICON_BASE}/${id - 1}/0.png`;
  return `<img class="cell-avatar" loading="lazy" src="${src}" alt="" onerror="this.style.display='none'">`;
}

// 擁有清單（bcsp:owned，使用者資料）：未擁有標示、格子選單標記、godfat 連結帶 o 共用
const MARK_KEY = 'bcsp:mark-unowned';
let ownedData = loadOwned();
document.querySelector('#owned-page').href = `../owned/owned.html?lang=${encodeURIComponent(lang)}`;
const markCb = document.querySelector('#mark-unowned');
markCb.checked = localStorage.getItem(MARK_KEY) === '1';
markCb.addEventListener('change', () => {
  localStorage.setItem(MARK_KEY, markCb.checked ? '1' : '0');
  applyOwnedMarks();
});
// 清單頁在別分頁改了清單 → 同步重套（storage 事件跨分頁同源觸發）
window.addEventListener('storage', (ev) => {
  if (ev.key === 'bcsp:owned') { ownedData = loadOwned(); applyOwnedMarks(); updateAddUnowned(); }
});

function catIdOf(name) { return catMap?.get(name)?.id ?? null; }

// godfat 外連帶擁有清單（原站套 owned 底色）；清單空或無短碼則不帶
function ownedO() { return ownedData.ids.size && ownedData.oCode ? ownedData.oCode : undefined; }

// 未擁有標示：渲染後補套 class（同 applyFind 模式）——不動 cellHtml，catMap 晚到也能補
function applyOwnedMarks() {
  const on = markCb.checked && !!catMap && ownedData.ids.size > 0;
  document.querySelector('#owned-empty-hint').hidden = !(markCb.checked && ownedData.ids.size === 0);
  for (const td of document.querySelectorAll('#grid tbody td[data-n]')) {
    const id = catIdOf(td.getAttribute('data-n'));
    td.classList.toggle('unowned', on && id != null && !ownedData.ids.has(id));
  }
}

// /cats 對照表（貓名→實際稀有度＋id）：每日快取一次；未載入/失敗為 null，
// 稀有度判定退回 rarity.js 名單法。godfat 底色是固定 score 區間，機率特殊的
// 卡池（限定池 6470、超國王祭 6770 等）光靠 class 換算必錯，故以此表為準。
let catMap = null;

function makeEntry(id, name, parsed, cached) {
  const date = bannerDateRange(name);
  return {
    banner: { id, name, short: shortBannerName(name), date, start: date.split('~')[0] || '' },
    parsed,
    cached,
  };
}

async function fetchBanner(id, useCount, force) {
  // 快取一池一份、就大不就小：需求 ≤ 快取 count → 直接沿用（顯示端裁切，縮小抽數不重抓）
  const key = cacheKey({ seed, event: id, force, last });
  const hit = cacheGet(key);
  if (hit && hit.count >= useCount) return makeEntry(id, hit.name, hit.parsed, true);

  try {
    // force 為空字串時不傳 forceGuaranteed（原生：godfat 依場次必中旗標自動填保證欄）
    const forceGuaranteed = force ? Number(force) : undefined;
    const url = buildEventUrl({ seed, event: id, count: useCount, lang, last, forceGuaranteed });
    const res = await godfatFetch(url); // 被 Cloudflare 擋時改由 godfat 分頁代抓
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const parsed = parseRollTable(doc);
    if (parsed.cells.size === 0) {
      throw new Error('未解析到任何抽卡結果（可能 godfat 頁面結構變更）');
    }
    const name = doc.querySelector('#event_select option[selected]')?.textContent.trim() || id;
    cacheSet(key, { name, count: useCount, parsed });
    return makeEntry(id, name, parsed, false);
  } catch (err) {
    if (hit) return makeEntry(id, hit.name, hit.parsed, true); // 調大失敗 → 先用較小的舊快取頂著
    throw err;
  }
}

function currentParams() {
  // 上限對齊 godfat 的 TrackMaxCount=999（root.rb）；下限 10 維持工具自身的合理值
  const useCount = Math.max(10, Math.min(999, Number(document.querySelector('#count').value) || 100));
  return { useCount };
}

function renderError(id, message) {
  const { useCount } = currentParams();
  const forceGuaranteed = Number(guFor(id)) || undefined;
  const div = document.createElement('div');
  div.className = 'err';
  div.innerHTML =
    `卡池 ${id} 載入失敗：${message} ` +
    `<a href="${buildEventUrl({ seed, event: id, count: useCount, lang, last, forceGuaranteed, o: ownedO() })}" target="_blank">在 godfat 開啟</a>`;
  document.querySelector('#errors').appendChild(div);
}

function esc(s) {
  return String(s).replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

let lastVisibleShorts = []; // 目前可見卡池的簡稱（欄順序），供 Find 矩陣表頭使用

function renderTable(entries) {
  const merged = mergeBanners(entries);
  const visible = entries.filter((e) => !hidden.has(e.banner.id));
  lastVisibleShorts = visible.map((e) => e.banner.short);
  const showB = document.querySelector('#show-b').checked;
  const sub = showB ? 2 : 1; // 每卡池子欄數
  const table = document.querySelector('#grid');
  const { useCount } = currentParams();

  // 單格：某位置（如 12B）× 卡池 → <td>；無資料回空格
  function cellHtml(pos, e, bi) {
    const c = merged.byPos.get(pos)?.get(e.banner.id);
    if (!c) return '<td></td>';
    // 重複稀有：主格顯示天然結果（與 godfat 一致）。重抽格只在「以重複狀態抵達」時觸發
    // （前一隻與本格天然同名），故降為附註：重抽實得＋換軌落點（帶 R 字尾＝落點仍處重複狀態）。
    const cls = [c.rarity];
    if (c.isNext) cls.push('next');
    if (c.dupe) cls.push('dupe');
    if (pos.endsWith('B')) cls.push('btrack');
    if (displayMode === 'image') cls.push('img-only');
    const mainName = c.name;
    const avatar = catAvatarHtml(mainName);
    // 換軌方向：落點在 A 軌＝回溯 ↩（B→A）、B 軌＝前進 ↪（A→B），與 godfat 的 <-/-> 對應
    const dir = (to) => (/^\d+A/.test(to) ? '↩' : '↪');
    const dupeTo = c.dupe?.to ? ` ${dir(c.dupe.to)} ${esc(c.dupe.to)}` : '';
    const dupeAvatar = c.dupe ? catAvatarHtml(c.dupe.name) : '';
    const dupeNote = c.dupe ? `<div class="dupe-note">${dupeAvatar}重複→ ${esc(c.dupe.name)}${dupeTo}</div>` : '';
    const guarTo = c.guaranteed?.to ? ` ${dir(c.guaranteed.to)} ${esc(c.guaranteed.to)}` : '';
    const guarAvatar = c.guaranteed ? catAvatarHtml(c.guaranteed.name) : '';
    let guar = c.guaranteed ? `<div class="guar">${guarAvatar}保證: ${esc(c.guaranteed.name)}${guarTo}</div>` : '';
    if (c.dupeGuaranteed) {
      const dgTo = c.dupeGuaranteed.to ? ` ${dir(c.dupeGuaranteed.to)} ${esc(c.dupeGuaranteed.to)}` : '';
      const dgAvatar = catAvatarHtml(c.dupeGuaranteed.name);
      guar += `<div class="guar">${dgAvatar}保證(撞名): ${esc(c.dupeGuaranteed.name)}${dgTo}</div>`;
    }
    const title = c.dupe
      ? ` title="${esc(mainName)}（前一隻同為 ${esc(c.name)} 時視為重複，改抽 ${esc(c.dupe.name)}${c.dupe.to ? `，下一抽 ${esc(c.dupe.to)}` : ''}）"`
      : (displayMode === 'image' ? ` title="${esc(mainName)}"` : '');
    const rr = c.rarity;
    if (routeTargets.has(`cell:${e.banner.id}|${pos}`)) cls.push('target');
    const gn = c.guaranteed?.name || '';
    const dgn = c.dupeGuaranteed?.name || '';
    return (
      `<td class="${cls.join(' ')}"${title} data-r="${esc(rr)}" data-n="${esc(mainName)}"` +
      ` data-gn="${esc(gn)}" data-dgn="${esc(dgn)}"` +
      ` data-pos="${esc(pos)}" data-bi="${bi}" data-bid="${esc(e.banner.id)}">` +
      `<span class="cell-main">${avatar}<span class="cell-name">${esc(mainName)}</span></span>${dupeNote}${guar}</td>`
    );
  }

  // 第 1 列：位置（跨表頭列）＋日期（相鄰相同者跨欄合併，colspan × 子欄數）
  const dateRow = [`<th class="pos" rowspan="${showB ? 3 : 2}">位置</th>`];
  for (let i = 0; i < visible.length; ) {
    const d = visible[i].banner.date;
    let span = 1;
    while (i + span < visible.length && visible[i + span].banner.date === d) span++;
    dateRow.push(`<th class="date" colspan="${span * sub}">${esc(d) || '—'}</th>`);
    i += span;
  }

  // 第 2 列：簡稱（colspan=子欄數，title 掛完整名稱）＋在 godfat 開啟
  const nameRow = [];
  for (const e of visible) {
    const link = buildEventUrl({ seed, event: e.banner.id, count: useCount, lang, last,
      forceGuaranteed: Number(guFor(e.banner.id)) || undefined, o: ownedO() });
    nameRow.push(
      `<th colspan="${sub}" title="${esc(e.banner.name)}">${esc(e.banner.short)}` +
        `<a class="gf" href="${link}" target="_blank" title="在 godfat 開啟此卡池">${GF_ICON}</a></th>`
    );
  }

  // 表頭：B 軌開啟時多第 3 列 A/B 子標；最後一列掛 .hend 供底線
  const headRows = [`<tr>${dateRow.join('')}</tr>`];
  if (showB) {
    headRows.push(`<tr>${nameRow.join('')}</tr>`);
    const abRow = visible.map(() => '<th class="ab">A</th><th class="ab btrack">B</th>').join('');
    headRows.push(`<tr class="hend">${abRow}</tr>`);
  } else {
    headRows.push(`<tr class="hend">${nameRow.join('')}</tr>`);
  }

  const out = [`<thead>${headRows.join('')}</thead>`];
  const body = [];
  for (const n of merged.numbers) {
    if (n > useCount) break; // 快取可能大於目前顯示抽數（就大不就小）→ 裁切顯示
    const posLabel = showB ? String(n) : `${n}A`;
    const tds = [`<td class="pos">${posLabel}</td>`];
    for (let bi = 0; bi < visible.length; bi++) {
      const e = visible[bi];
      tds.push(cellHtml(`${n}A`, e, bi));
      if (showB) tds.push(cellHtml(`${n}B`, e, bi));
    }
    body.push(`<tr>${tds.join('')}</tr>`);
  }
  out.push(`<tbody>${body.join('')}</tbody>`);
  table.innerHTML = out.join('');
  applyFind(); // 重新渲染後重套高亮
  applyOwnedMarks();
  if (selectedPlan) showPlanPath(selectedPlan); // 路線高亮同樣重套（B 軌開關/卡池顯隱後不消失）
}

// Find/高亮：依稀有度與貓名在表中標記符合的格子
const RARITY_GROUP = {
  rare: ['rare'],
  supa: ['supa'],
  uber: ['uber', 'exclusive', 'legend'], // 超激稀有以上：含 exclusive 與 傳說(legend)
  legend: ['legend'],
  // exclusive（限定）是格子的顯示屬性而非稀有度，applyFind 直接比對原始 class
};

// 實際稀有度（過濾用）：/cats 對照表為準，查無時名單法換算——規則見 lib/rarity.js
function effRarity(td) {
  const short = lastVisibleShorts[Number(td.getAttribute('data-bi'))];
  return actualRarity(td.getAttribute('data-n'), td.getAttribute('data-r'), short, catMap);
}

let findMatches = []; // [{td, pos, bi, name, rarity, origRarity, isGuar}]，供矩陣與跳轉用
function applyFind() {
  const n = document.querySelector('#find-name').value.trim();
  const rv = document.querySelector('#find-rarity').value;
  const grp = rv ? RARITY_GROUP[rv] : null;
  const active = rv || n;
  findMatches = [];
  for (const td of document.querySelectorAll('#grid tbody td[data-r]')) {
    const er = effRarity(td);
    // exclusive（限定）比原始 class；其餘比實際稀有度
    const okR = !rv || (rv === 'exclusive' ? td.getAttribute('data-r') === 'exclusive' : grp.includes(er));
    const mainName = td.getAttribute('data-n') || '';
    const gn = td.getAttribute('data-gn') || '';
    const dgn = td.getAttribute('data-dgn') || '';

    const hitMain = !!active && okR && (!n || mainName.includes(n));
    // 必中欄位（超激稀有以上）
    const okRGuar = !rv || grp.includes('uber') || grp.includes('legend');
    const hitGuar = !!active && okRGuar && !!n && (gn.includes(n) || dgn.includes(n));

    td.classList.toggle('found', hitMain || hitGuar);
    td.classList.toggle('found-guar', hitGuar);
    if (hitMain) {
      findMatches.push({
        td,
        pos: td.getAttribute('data-pos'),
        bi: Number(td.getAttribute('data-bi')),
        name: mainName,
        rarity: er, // 實際稀有度（/cats 對照表為準，白金/黑金必超激）：供比對/篩選
        origRarity: td.getAttribute('data-r'), // 原始天然稀有度：色條沿用 godfat 底色
        isGuar: false,
      });
    }
    if (hitGuar) {
      const gName = gn.includes(n) ? gn : dgn;
      findMatches.push({
        td,
        pos: td.getAttribute('data-pos'),
        bi: Number(td.getAttribute('data-bi')),
        name: gName,
        rarity: 'uber',
        origRarity: 'uber',
        isGuar: true,
      });
    }
  }
  renderFindPopup(!!active);
}

// 矩陣：列＝命中的位置、欄＝命中的卡池、格＝貓名（可點擊跳轉）
let findWasActive = false;
function renderFindPopup(active) {
  const popup = document.querySelector('#find-popup');
  popup.hidden = false; // 底部 bar 一直在
  document.querySelector('#find-count').textContent = findMatches.length;
  if (!active) {
    popup.classList.add('collapsed'); // 清空搜尋 → 自動收成底部 bar
    findWasActive = false;
    updateFindToggle();
    return;
  }
  if (!findWasActive) popup.classList.remove('collapsed'); // 由無搜尋 → 有搜尋自動展開
  findWasActive = true;
  updateFindToggle();

  const showB = document.querySelector('#show-b').checked;
  const sub = showB ? 2 : 1;
  // 列＝命中的抽數（A/B 合併為同一列）；欄＝命中的卡池（B 軌開啟時各拆 A|B 子欄，對齊主表）
  const rows = [...new Set(findMatches.map((m) => parseInt(m.pos, 10)))].sort((a, b) => a - b);
  const cols = [...new Set(findMatches.map((m) => m.bi))].sort((a, b) => a - b);
  const matchByCell = new Map(); // `${n}|${bi}|${track}` -> [match index, ...]
  findMatches.forEach((m, i) => {
    const track = m.pos.endsWith('B') ? 'B' : 'A';
    const key = `${parseInt(m.pos, 10)}|${m.bi}|${track}`;
    if (!matchByCell.has(key)) matchByCell.set(key, []);
    matchByCell.get(key).push(i);
  });

  if (!rows.length) {
    document.querySelector('#find-body').innerHTML = '<p class="empty">無符合</p>';
    return;
  }

  const cellFor = (n, bi, track) => {
    const b = track === 'B' ? ' btrack' : '';
    const mis = matchByCell.get(`${n}|${bi}|${track}`);
    if (!mis || !mis.length) return `<td class="${b.trim()}"></td>`; // 該子欄此抽數非命中 → 留空
    const inner = mis.map((mi) => {
      const m = findMatches[mi];
      const tag = m.isGuar ? '<span class="find-gu-badge">保證</span> ' : '';
      return `<div class="hit r-${esc(m.origRarity)}" data-i="${mi}" title="${m.isGuar ? '保證必中：' : ''}${esc(m.name)}">${tag}${esc(m.name)}</div>`;
    }).join('');
    return `<td class="${b.trim()}">${inner}</td>`;
  };

  const head1 =
    `<tr><th rowspan="${sub}">位置</th>` +
    cols.map((bi) => `<th colspan="${sub}">${esc(lastVisibleShorts[bi] ?? '?')}</th>`).join('') +
    '</tr>';
  const head2 = showB
    ? '<tr>' + cols.map(() => '<th class="ab">A</th><th class="ab btrack">B</th>').join('') + '</tr>'
    : '';

  const body = rows
    .map((n) => {
      const label = showB ? String(n) : `${n}A`;
      const tds = cols
        .map((bi) => (showB ? cellFor(n, bi, 'A') + cellFor(n, bi, 'B') : cellFor(n, bi, 'A')))
        .join('');
      return `<tr><td class="p">${esc(label)}</td>${tds}</tr>`;
    })
    .join('');

  document.querySelector('#find-body').innerHTML = `<table class="find-grid"><thead>${head1}${head2}</thead><tbody>${body}</tbody></table>`;
}

function jumpToMatch(i) {
  const m = findMatches[i];
  if (!m) return;
  m.td.scrollIntoView({ block: 'center', inline: 'center' });
  m.td.classList.remove('flash');
  void m.td.offsetWidth;
  m.td.classList.add('flash');
  setTimeout(() => m.td.classList.remove('flash'), 1300);
}

function renderToggles(entries) {
  const box = document.querySelector('#banner-toggles');
  box.innerHTML = '';
  for (const e of entries) {
    const wrap = document.createElement('span');
    wrap.className = 'banner-chip';
    const label = document.createElement('label');
    label.title = e.banner.name;
    label.innerHTML = `<input type="checkbox" checked data-id="${esc(e.banner.id)}"> ${esc(e.banner.short)}`;
    label.querySelector('input').addEventListener('change', (ev) => {
      if (ev.target.checked) hidden.delete(e.banner.id);
      else hidden.add(e.banner.id);
      renderTable(entries);
    });
    // 逐卡池強制保證（放 label 外，避免點擊誤觸顯示開關）
    const sel = document.createElement('select');
    sel.className = 'gu-sel';
    sel.title = '保證顯示：原生＝該場次自帶的必中（godfat 自動判定）；強制＝以 force_guaranteed 模擬';
    sel.innerHTML =
      '<option value="">原生</option>' +
      GU_SIZES.map((s) => `<option value="${s}">強制${s}連</option>`).join('');
    sel.value = guFor(e.banner.id);
    sel.addEventListener('change', () => {
      guValues.set(e.banner.id, sel.value);
      saveGu();
      load();
    });
    wrap.appendChild(label);
    wrap.appendChild(sel);
    box.appendChild(wrap);
  }
}

function setChip(id, state, label, cached) {
  const el = document.querySelector(`#progress-list .pchip[data-id="${id}"]`);
  if (!el) return;
  el.className = `pchip ${state}`;
  const icon = state === 'ok' ? '✓' : state === 'err' ? '✗' : '';
  const suffix = state === 'ok' && cached ? '（快取）' : '';
  el.innerHTML =
    `<span class="picon">${icon}</span>` +
    `<span class="pname">${esc(label)}${suffix}</span>` +
    `<span class="pbar"></span>`;
}

async function load() {
  const { useCount } = currentParams();
  const progress = document.querySelector('#progress');
  document.querySelector('#errors').innerHTML = '';
  hidden.clear();
  // 個別進度：每個卡池一列（先以 ID 顯示，抓到後換成簡稱）
  document.querySelector('#progress-list').innerHTML = eventIds
    .map(
      (id) =>
        `<div class="pchip loading" data-id="${esc(id)}">` +
        `<span class="picon"></span><span class="pname">${esc(id)}</span><span class="pbar"></span></div>`
    )
    .join('');
  const bar = document.querySelector('#progress-bar');
  const fill = document.querySelector('#progress-fill');
  bar.hidden = false;
  fill.style.width = '0';
  progress.textContent = `載入中 0/${eventIds.length}…`;
  let done = 0;
  const tick = () => {
    progress.textContent = `載入中 ${++done}/${eventIds.length}…`;
    fill.style.width = `${(done / eventIds.length) * 100}%`;
  };
  const results = await mapWithLimit(eventIds, CONCURRENCY, async (id) => {
    try {
      const r = await fetchBanner(id, useCount, guFor(id));
      setChip(id, 'ok', r.banner.short, r.cached);
      tick();
      return r;
    } catch (e) {
      setChip(id, 'err', id);
      tick();
      throw e;
    }
  });
  const entries = [];
  results.forEach((r, i) => {
    if (r.status === 'ok') entries.push(r.value);
    else renderError(eventIds[i], r.error.message);
  });
  // 依開始日期升冪排序（穩定排序：相同日期維持原順序）
  entries.sort((a, b) => (a.banner.start < b.banner.start ? -1 : a.banner.start > b.banner.start ? 1 : 0));
  progress.textContent = `完成（${entries.length}/${eventIds.length}）`;
  currentEntries = entries;
  renderToggles(entries);
  renderTable(entries);
  updateAddUnowned();
  // 進度為載入指示，完成後收起（錯誤另在 #errors 顯示）
  document.querySelector('#progress-list').innerHTML = '';
  document.querySelector('#progress-bar').hidden = true;
}

// ── 路線目標選取 ──────────────────────────────────────────────
function catAccept(name) {
  const acc = new Set();
  const merged = mergeBanners(currentEntries);
  for (const [pos, byBanner] of merged.byPos) {
    for (const [bid, c] of byBanner) {
      if (
        c.name === name ||
        c.dupe?.name === name ||
        c.guaranteed?.name === name ||
        c.dupeGuaranteed?.name === name
      ) {
        acc.add(`${bid}|${pos}`);
      }
    }
  }
  return acc;
}
function toggleCellTarget(bid, pos, name) {
  const id = `cell:${bid}|${pos}`;
  if (routeTargets.has(id)) routeTargets.delete(id);
  else routeTargets.set(id, { id, kind: 'cell', name, label: `${pos} ${name}`, accept: new Set([`${bid}|${pos}`]) });
  renderTargetChips();
  renderTable(currentEntries);
}
function addFindAsTargets() {
  const names = [...new Set(findMatches.map((m) => m.name))];
  for (const name of names) {
    const id = `cat:${name}`;
    if (!routeTargets.has(id)) routeTargets.set(id, { id, kind: 'cat', name, label: name, accept: catAccept(name) });
  }
  renderTargetChips();
  renderTable(currentEntries);
}

// ── 批次目標：表內出現且未擁有的貓 ──────────────────────────
const RARITY_SEQ = ['legend', 'uber', 'supa', 'rare', 'special', 'normal'];
const RARITY_LABEL = { legend: '傳說', uber: '超激', supa: '激稀有', rare: '稀有', special: '特殊', normal: '基本' };

// 只看未隱藏卡池、顯示抽數視野內；主格與重抽附註、必中欄位的貓名皆算「出現」；目錄查無者不列、另計數
function collectUnownedInTable() {
  const seen = new Set();
  const groups = new Map(); // rarity -> [name]
  let unknown = 0;
  const merged = mergeBanners(currentEntries.filter((e) => !hidden.has(e.banner.id)));
  const { useCount } = currentParams();
  for (const [pos, byBanner] of merged.byPos) {
    if (parseInt(pos, 10) > useCount) continue; // 快取可能大於顯示抽數 → 與畫面視野一致
    for (const c of byBanner.values()) {
      for (const name of [c.name, c.dupe?.name, c.guaranteed?.name, c.dupeGuaranteed?.name]) {
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const hit = catMap?.get(name);
        if (!hit) { unknown++; continue; }
        if (ownedData.ids.has(hit.id)) continue;
        if (!groups.has(hit.rarity)) groups.set(hit.rarity, []);
        groups.get(hit.rarity).push(name);
      }
    }
  }
  return { groups, unknown };
}

function openUnownedPick() {
  const { groups, unknown } = collectUnownedInTable();
  const parts = [];
  for (const r of RARITY_SEQ) {
    const names = (groups.get(r) || []).sort();
    if (!names.length) continue;
    parts.push(
      `<div class="up-group"><label class="up-head"><input type="checkbox" class="up-gcb"><i class="up-dot" data-r="${r}"></i>${RARITY_LABEL[r]}（${names.length}）</label>` +
        names.map((n) => `<label><input type="checkbox" class="up-item" value="${esc(n)}"> ${esc(n)}</label>`).join('') +
        '</div>'
    );
  }
  if (!parts.length) parts.push('<p class="empty">表內沒有未擁有的貓</p>');
  if (unknown) parts.push(`<p class="hint">另有 ${unknown} 名查無 /cats 目錄、無法判定，未列入</p>`);
  document.querySelector('#unowned-pick-body').innerHTML = parts.join('');
  document.querySelector('#unowned-pick').hidden = false;
  upAnchor = null;
  refreshUpState();
}

function upItems() {
  return [...document.querySelectorAll('#unowned-pick-body input.up-item')];
}
// 所有勾選操作的統一收尾：群組三態回寫＋計數/擋板
function refreshUpState() {
  for (const g of document.querySelectorAll('#unowned-pick-body .up-group')) {
    const st = groupState([...g.querySelectorAll('input.up-item')].map((cb) => cb.checked));
    const gcb = g.querySelector('input.up-gcb');
    gcb.checked = st === 'all';
    gcb.indeterminate = st === 'partial';
  }
  updateUpCount();
}
function setAllUpItems(checked) {
  for (const cb of upItems()) cb.checked = checked;
  refreshUpState();
}

// 選取計數與上限防呆：合計＝既有目標＋本次新增（已是目標者勾了也不重複計）
function updateUpCount() {
  let fresh = 0;
  for (const cb of document.querySelectorAll('#unowned-pick-body input.up-item:checked')) {
    if (!routeTargets.has(`cat:${cb.value}`)) fresh++;
  }
  const total = routeTargets.size + fresh;
  const over = total > MAX_TARGETS;
  const el = document.querySelector('#up-count');
  el.textContent = `將加入 ${fresh}，合計 ${total}／上限 ${MAX_TARGETS}`;
  el.classList.toggle('up-over', over);
  document.querySelector('#up-add').disabled = over || fresh === 0;
}

// 啟用條件：目錄與卡池已載入、清單非空（空清單＝全部未擁有，列出無意義）
function updateAddUnowned() {
  const btn = document.querySelector('#add-unowned');
  btn.disabled = !catMap || !currentEntries.length || !ownedData.ids.size;
  btn.title = !ownedData.ids.size ? '先到「擁有清單」建立清單' : '列出表內未擁有的貓，勾選後批量加入目標';
}
function renderTargetChips() {
  const box = document.querySelector('#route-targets');
  box.innerHTML = '';
  for (const t of routeTargets.values()) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.innerHTML = `${esc(t.label)} <button title="移除" data-id="${esc(t.id)}">×</button>`;
    box.appendChild(chip);
  }
  document.querySelector('#plan-route').disabled = routeTargets.size === 0;
  document.querySelector('#route-hint').hidden = routeTargets.size > 0; // 提示只在尚無目標時顯示
}

function toggleCatTarget(name) {
  const id = `cat:${name}`;
  if (routeTargets.has(id)) routeTargets.delete(id);
  else routeTargets.set(id, { id, kind: 'cat', name, label: name, accept: catAccept(name) });
  renderTargetChips();
  renderTable(currentEntries);
}

// ── 格子選單（左鍵開啟；右鍵不攔截維持瀏覽器預設） ──
const cellMenu = document.querySelector('#cell-menu');
let menuCtx = null; // { bid, pos, name }

function closeCellMenu() { cellMenu.hidden = true; menuCtx = null; }

function openCellMenu(td, x, y) {
  menuCtx = {
    bid: td.getAttribute('data-bid'),
    pos: td.getAttribute('data-pos'),
    name: td.getAttribute('data-n'),
    gn: td.getAttribute('data-gn') || '',
    dgn: td.getAttribute('data-dgn') || '',
  };
  const hasCell = routeTargets.has(`cell:${menuCtx.bid}|${menuCtx.pos}`);
  const hasCat = routeTargets.has(`cat:${menuCtx.name}`);
  const cid = catIdOf(menuCtx.name);
  const ownBtn = cid == null
    ? '<button data-act="own" disabled title="目錄查無此貓（離線或目錄未更新），暫無法標記">標記為已擁有</button>'
    : `<button data-act="own">${ownedData.ids.has(cid) ? '取消已擁有標記' : '標記為已擁有'}</button>`;

  const gName = menuCtx.gn || menuCtx.dgn;
  let guarBtns = '';
  if (gName && gName !== menuCtx.name) {
    const hasGuarCat = routeTargets.has(`cat:${gName}`);
    const gCid = catIdOf(gName);
    const ownGBtn = gCid == null
      ? ''
      : `<button data-act="own-guar">${ownedData.ids.has(gCid) ? `取消已擁有（必中：${esc(gName)}）` : `標記為已擁有（必中：${esc(gName)}）`}</button>`;
    guarBtns =
      `<div class="menu-divider"></div>` +
      `<button data-act="guar-cat">${hasGuarCat ? `移除必中目標：${esc(gName)}` : `加入必中目標：${esc(gName)}`}</button>` +
      ownGBtn +
      `<button data-act="find-guar">搜尋必中貓：${esc(gName)}</button>` +
      `<button data-act="copy-guar">複製必中貓名</button>`;
  }

  cellMenu.innerHTML =
    `<button data-act="cell">${hasCell ? '移除此位置目標' : '加入此位置目標'}</button>` +
    `<button data-act="cat">${hasCat ? '移除此貓目標' : '加入此貓目標（所有出現）'}</button>` +
    ownBtn +
    `<button data-act="find">搜尋此貓</button>` +
    `<button data-act="copy">複製貓咪名稱</button>` +
    guarBtns;
  cellMenu.hidden = false;
  // 先顯示取得尺寸再定位（防超出視窗右/下緣）
  cellMenu.style.left = `${Math.min(x, window.innerWidth - cellMenu.offsetWidth - 8)}px`;
  cellMenu.style.top = `${Math.min(y, window.innerHeight - cellMenu.offsetHeight - 8)}px`;
}

cellMenu.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn || !menuCtx) return;
  const { bid, pos, name, gn, dgn } = menuCtx;
  const gName = gn || dgn;
  const act = btn.getAttribute('data-act');
  if (act === 'cell') toggleCellTarget(bid, pos, name);
  else if (act === 'cat') toggleCatTarget(name);
  else if (act === 'guar-cat') toggleCatTarget(gName);
  else if (act === 'find') {
    document.querySelector('#find-rarity').value = ''; // 清空稀有度篩選，避免濾掉此貓
    document.querySelector('#find-name').value = name;
    applyFind();
    document.querySelector('#find-popup').classList.remove('collapsed'); // 展開結果抽屜
    updateFindToggle();
  }
  else if (act === 'find-guar') {
    document.querySelector('#find-rarity').value = '';
    document.querySelector('#find-name').value = gName;
    applyFind();
    document.querySelector('#find-popup').classList.remove('collapsed');
    updateFindToggle();
  }
  else if (act === 'own') {
    const cid = catIdOf(name);
    if (cid != null) {
      if (ownedData.ids.has(cid)) ownedData.ids.delete(cid);
      else ownedData.ids.add(cid);
      ownedData.oDirty = true; // 短碼過期，要用時再換
      saveOwned(ownedData);
      applyOwnedMarks();
      updateAddUnowned();
    }
  }
  else if (act === 'own-guar') {
    const cid = catIdOf(gName);
    if (cid != null) {
      if (ownedData.ids.has(cid)) ownedData.ids.delete(cid);
      else ownedData.ids.add(cid);
      ownedData.oDirty = true;
      saveOwned(ownedData);
      applyOwnedMarks();
      updateAddUnowned();
    }
  }
  else if (act === 'copy') navigator.clipboard?.writeText(name).catch(() => {});
  else if (act === 'copy-guar') navigator.clipboard?.writeText(gName).catch(() => {});
  closeCellMenu();
});

// ── 規劃路線與 Pareto 呈現 ────────────────────────────────────
function cssq(s) { return String(s).replace(/["\\]/g, '\\$&'); }
function clearPath() {
  for (const td of document.querySelectorAll('#grid td.on-path')) {
    if (td.classList.contains('path-gu')) {
      // GU 起點格的 title 被動態改寫過；還原格子原生 title（如天然重複稀有附註），沒有則移除
      const orig = td.getAttribute('data-orig-title');
      if (orig) td.setAttribute('title', orig); else td.removeAttribute('title');
      td.removeAttribute('data-orig-title');
    }
    td.classList.remove('on-path', 'path-switch', 'path-ticket', 'path-target', 'path-gu');
    td.removeAttribute('data-step');
  }
}
let selectedPlan = null; // 目前高亮的方案（renderTable 重繪後重套）
function showPlanPath(plan) {
  clearPath();
  selectedPlan = plan || null;
  document.querySelector('#path-legend').hidden = !plan; // 圖例跟著路徑高亮同進退
  if (!plan) return;
  let missing = 0; // 不在目前 DOM 的步（B 軌未顯示或卡池被隱藏）
  for (const s of plan.steps) {
    const td = document.querySelector(`#grid td[data-bid="${cssq(s.bannerId)}"][data-pos="${cssq(s.pos)}"]`);
    if (!td) { missing++; continue; }
    if (s.gu) {
      // 保證步：標 GU 起點格（步序號由該格的中間第一抽標）；備份原 title 供 clearPath 還原
      td.classList.add('on-path', 'path-gu');
      if (s.collected.length) td.classList.add('path-target');
      td.setAttribute('data-orig-title', td.getAttribute('title') || '');
      td.title = `開確定連抽：保證 ${s.gotName}`;
      continue;
    }
    td.classList.add('on-path');
    if (s.switched) td.classList.add('path-switch');
    if (s.ticket) td.classList.add('path-ticket');
    if (s.collected.length) td.classList.add('path-target');
    td.setAttribute('data-step', s.k);
  }
  const note = document.querySelector('#route-note');
  if (note) {
    note.textContent = missing
      ? `⚠ 有 ${missing} 步不在目前畫面（B 軌未顯示或卡池被隱藏），開啟「顯示 B 軌」／卡池後即可看到完整路徑`
      : '';
  }
}
function renderPlanList(result) {
  const popup = document.querySelector('#route-popup');
  popup.hidden = false;
  const body = document.querySelector('#route-body');
  const REASON_LABEL = {
    'beyond-count': '超出載入抽數',
    'time-conflict': '卡池已結束',
    'hidden': '卡池已隱藏',
    'conflict': '互斥/軌道或時間不可達',
  };
  const tail = result.plans.length ? '。以下為可行子集方案。' : '，且無可行子集方案。';
  const warn = result.feasible ? '' :
    `<div class="err">無法收齊全部：${result.unreachable
      .map((u) => `${esc(routeTargets.get(u.id)?.label || u.id)}（${REASON_LABEL[u.reason] || u.reason}）`)
      .join('、')}${tail}</div>`;

  const anyGuarConfigured = currentEntries.some((e) => Number(guFor(e.banner.id)) || guaranteedSize(e.parsed.cells));
  const hasGuarCandidateInTargets = [...routeTargets.values()].some((t) => {
    for (const e of currentEntries) {
      for (const c of e.parsed.cells.values()) {
        if (c.guaranteed?.name === t.name || c.dupeGuaranteed?.name === t.name) return true;
      }
    }
    return false;
  });
  let guarHint = '';
  if (!anyGuarConfigured && hasGuarCandidateInTargets) {
    guarHint = '<div class="hint" style="margin-top:6px;color:var(--accent);">💡 提示：部分目標為必中貓，若要規劃必中路線，請在「保證批次」或卡池開關旁下拉選單選擇「強制11連」。</div>';
  }

  if (!result.plans.length) { body.innerHTML = (warn || '<p class="empty">無方案</p>') + guarHint; return; }
  const rows = result.plans.map((p, i) =>
    `<tr data-i="${i}"><td>${i + 1}</td><td>${p.cost.pulls}</td><td>${p.cost.gu}</td><td>${p.cost.plat}</td>` +
    `<td>${p.cost.legend}</td><td>${p.cost.switches}</td></tr>`).join('');
  body.innerHTML = warn + guarHint + '<div id="route-note" class="hint"></div>' +
    `<table class="plan-grid"><thead><tr><th>#</th><th>抽數</th><th>GU</th><th>白金券</th><th>傳說券</th><th>換軌</th></tr></thead>` +
    `<tbody>${rows}</tbody></table>`;
  showPlanPath(result.plans[0]);
}
function runPlan() {
  const btn = document.querySelector('#plan-route');
  btn.disabled = true;
  btn.textContent = '規劃中…';
  // rAF 回呼在繪製前執行，其中排入的 timeout 會在繪製後才跑——
  // 確保「規劃中…」真的畫出來後才開始同步計算（setTimeout(0) 常趕在下一次繪製前執行）
  requestAnimationFrame(() => setTimeout(() => {
    try {
      // 傳入全部卡池（含隱藏者標 hidden）：隱藏卡池不入路線，但 reasonFor 能正確判讀
      const banners = currentEntries.map((e) => {
        const [start = '', end = ''] = (e.banner.date || '').split('~');
        // GU 尺寸：強制值優先，否則由解析結果推導原生必中尺寸（無保證格 → null，不排 GU）
        return { id: e.banner.id, short: e.banner.short, start, end,
          hidden: hidden.has(e.banner.id),
          gu: Number(guFor(e.banner.id)) || guaranteedSize(e.parsed.cells) };
      });
      const merged = mergeBanners(currentEntries);
      const targets = [...routeTargets.values()];
      const today = new Date().toLocaleDateString('sv'); // sv 地區格式即 YYYY-MM-DD（本地時區）
      // 規劃視野與顯示一致：快取資料可能大於目前顯示抽數，超出畫面的路線無法對照
      const { useCount } = currentParams();
      lastPlanResult = planRoutes({ merged, targets, banners,
        options: { lastName: null, today, catRarity: catMap, maxPos: useCount } });
      renderPlanList(lastPlanResult);
    } catch (err) {
      document.querySelector('#route-popup').hidden = false;
      document.querySelector('#route-body').innerHTML = `<div class="err">${esc(err.message)}</div>`;
    } finally {
      btn.textContent = '規劃路線';
      btn.disabled = routeTargets.size === 0;
    }
  }, 0));
}

// 本地清單改過（oDirty）→ 開 godfat 前先換一次新短碼（單次輕量請求）；失敗照常開、僅短碼較舊/缺
let gfSyncing = false; // 換碼進行中：吞掉重複點擊（禮貌性：不重複打 godfat）
document.querySelector('#grid').addEventListener('click', async (ev) => {
  const a = ev.target.closest('a.gf');
  if (!a || !ownedData.oDirty || !ownedData.ids.size) return;
  ev.preventDefault();
  if (gfSyncing) return;
  gfSyncing = true;
  try {
    const code = await fetchOCode(ownedData.ids, lang);
    if (code) {
      ownedData.oCode = code;
      ownedData.oDirty = false;
      saveOwned(ownedData);
      renderTable(currentEntries); // 表頭連結換上新短碼
    }
    const url = new URL(a.href);
    if (code) url.searchParams.set('o', code);
    window.open(url, '_blank');
  } finally {
    gfSyncing = false;
  }
});
document.querySelector('#grid').addEventListener('click', (ev) => {
  const td = ev.target.closest('td[data-bid]');
  if (!td) { closeCellMenu(); return; }
  openCellMenu(td, ev.clientX, ev.clientY);
});
document.addEventListener('click', (ev) => {
  if (!cellMenu.hidden && !ev.target.closest('#cell-menu') && !ev.target.closest('#grid td[data-bid]')) closeCellMenu();
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeCellMenu(); });
document.querySelector('#table-wrap').addEventListener('scroll', closeCellMenu);
document.querySelector('#route-targets').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-id]');
  if (!btn) return;
  routeTargets.delete(btn.getAttribute('data-id'));
  renderTargetChips();
  renderTable(currentEntries);
});
document.querySelector('#find-add-targets').addEventListener('click', (ev) => {
  ev.stopPropagation();
  addFindAsTargets();
});
document.querySelector('#plan-route').addEventListener('click', runPlan);
document.querySelector('#add-unowned').addEventListener('click', openUnownedPick);
document.querySelector('#up-close').addEventListener('click', () => { document.querySelector('#unowned-pick').hidden = true; });
let upAnchor = null; // Shift 範圍錨點＝最後一次非 Shift 點擊的單項扁平 index
let upShiftHint = false; // 點 label 文字時瀏覽器轉發給 input 的合成 click 可能遺失 shiftKey，先在 label 層記下
document.querySelector('#unowned-pick-body').addEventListener('click', (ev) => {
  const cb = ev.target;
  if (!(cb instanceof HTMLInputElement)) {
    upShiftHint = ev.shiftKey && !!ev.target.closest('label'); // 點在 label 才會轉發給勾選框，其餘不留 hint
    return;
  }
  const shift = ev.shiftKey || upShiftHint;
  upShiftHint = false;
  if (cb.classList.contains('up-gcb')) {
    for (const item of cb.closest('.up-group').querySelectorAll('input.up-item')) item.checked = cb.checked;
  } else if (!cb.classList.contains('up-item')) {
    return; // 其他 input（未來的搜尋框等）不參與勾選邏輯
  } else if (shift && upAnchor != null) {
    // 錨點→本次之間整段設成本次點擊後的狀態；錨點不動（Gmail 慣例）
    const items = upItems();
    for (const j of rangeIndices(upAnchor, items.indexOf(cb))) items[j].checked = cb.checked;
  } else {
    upAnchor = upItems().indexOf(cb);
  }
  refreshUpState();
});
document.querySelector('#up-all').addEventListener('click', () => setAllUpItems(true));
document.querySelector('#up-none').addEventListener('click', () => setAllUpItems(false));
document.querySelector('#up-invert').addEventListener('click', () => {
  for (const cb of upItems()) cb.checked = !cb.checked;
  refreshUpState();
});
document.querySelector('#up-add').addEventListener('click', () => {
  for (const cb of document.querySelectorAll('#unowned-pick-body input.up-item:checked')) {
    const name = cb.value;
    const id = `cat:${name}`;
    if (!routeTargets.has(id)) routeTargets.set(id, { id, kind: 'cat', name, label: name, accept: catAccept(name) });
  }
  document.querySelector('#unowned-pick').hidden = true;
  renderTargetChips();
  renderTable(currentEntries);
});
document.querySelector('#route-close').addEventListener('click', () => {
  document.querySelector('#route-popup').hidden = true;
  showPlanPath(null); // 清高亮並取消重繪時的重套
});
document.querySelector('#route-body').addEventListener('click', (ev) => {
  const tr = ev.target.closest('tr[data-i]');
  if (tr && lastPlanResult) showPlanPath(lastPlanResult.plans[Number(tr.getAttribute('data-i'))]);
});

document.querySelector('#count').addEventListener('change', () => load());
// 保證批次工具：一次改所有卡池的個別值後回到 placeholder（不存在持續生效的全域值）
for (const s of GU_SIZES) {
  const opt = document.createElement('option');
  opt.value = s;
  opt.textContent = `全部強制 ${s}`;
  document.querySelector('#guar').appendChild(opt);
}
document.querySelector('#guar').addEventListener('change', (ev) => {
  const v = ev.target.value;
  if (!v) return;
  for (const id of eventIds) guValues.set(id, v === 'native' ? '' : v);
  saveGu();
  ev.target.value = '';
  load();
});
document.querySelector('#show-b').addEventListener('change', () => renderTable(currentEntries));
document.querySelector('#find-rarity').addEventListener('change', applyFind);
document.querySelector('#find-name').addEventListener('input', applyFind);
document.querySelector('#find-body').addEventListener('click', (ev) => {
  const cell = ev.target.closest('td[data-i]');
  if (cell) jumpToMatch(Number(cell.getAttribute('data-i')));
});
function updateFindToggle() {
  const collapsed = document.querySelector('#find-popup').classList.contains('collapsed');
  document.querySelector('#find-toggle').textContent = collapsed ? '▲' : '▼';
}
// 點整條 head/bar 即切換收合（收合鈕只是視覺指示，點它會冒泡到 head）
document.querySelector('#find-popup-head').addEventListener('click', () => {
  document.querySelector('#find-popup').classList.toggle('collapsed');
  updateFindToggle();
});

// 底部抽屜可拖曳調整高度
(() => {
  const popup = document.querySelector('#find-popup');
  const handle = document.querySelector('#find-resize');
  let dragging = false;
  handle.addEventListener('pointerdown', (e) => {
    dragging = true;
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const h = Math.min(Math.max(window.innerHeight - e.clientY, 90), window.innerHeight * 0.88);
    popup.style.height = `${h}px`;
  });
  const stop = () => (dragging = false);
  handle.addEventListener('pointerup', stop);
  handle.addEventListener('pointercancel', stop);
})();

// 路線面板：標題列拖曳移動＋位置記憶（超出視窗自動夾回）
(() => {
  const POS_KEY = 'bcsp:route-popup-pos';
  const popup = document.querySelector('#route-popup');
  const head = document.querySelector('#route-popup-head');
  // 窄視窗改走 CSS 貼邊版面：不套記憶座標、不啟動拖曳（inline style 會蓋掉 media query）
  const narrow = () => window.matchMedia('(max-width: 720px)').matches;
  const apply = (left, top) => {
    const w = popup.offsetWidth || 320;
    const headH = head.offsetHeight || 36;
    popup.style.left = `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`;
    popup.style.top = `${Math.max(8, Math.min(top, window.innerHeight - headH - 8))}px`;
    popup.style.right = 'auto';
    popup.style.bottom = 'auto';
  };
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY));
    if (!narrow() && saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) apply(saved.left, saved.top);
  } catch { /* 壞值 → 用預設位置 */ }

  let drag = null; // { dx, dy }：指標與面板左上角的偏移
  head.addEventListener('pointerdown', (e) => {
    if (narrow()) return;
    if (e.target.closest('#route-close')) return; // 關閉鈕不啟動拖曳
    const r = popup.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    head.setPointerCapture(e.pointerId);
    head.classList.add('dragging');
    e.preventDefault();
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag) return;
    apply(e.clientX - drag.dx, e.clientY - drag.dy);
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    head.classList.remove('dragging');
    const r = popup.getBoundingClientRect();
    localStorage.setItem(POS_KEY, JSON.stringify({ left: r.left, top: r.top }));
  };
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
})();
document.querySelector('#clear-cache').addEventListener('click', (ev) => {
  clearCache();
  const btn = ev.currentTarget;
  btn.textContent = '已清除 ✓';
  btn.disabled = true;
  setTimeout(() => {
    btn.textContent = '清除快取';
    btn.disabled = false;
  }, 1500);
});

// godfat 網址上帶著與本地不同的 o → 一鍵導向清單頁匯入（取代/合併在那邊選）
{
  const pageO = qp.get('o');
  if (pageO && pageO !== ownedData.oCode) {
    const hint = document.querySelector('#owned-import-hint');
    hint.hidden = false;
    hint.querySelector('a').href =
      `../owned/owned.html?lang=${encodeURIComponent(lang)}&import=${encodeURIComponent(pageO)}`;
  }
}

if (!seed || eventIds.length === 0) {
  document.querySelector('#progress').textContent = '缺少 seed 或卡池參數。';
} else {
  // 對照表與卡池並行載入；表先到先用，晚到則補套一次過濾（catMap 就緒前為名單法）
  loadCatList(lang).then((m) => {
    if (!m) return;
    catMap = m.catMap;
    if (displayMode !== 'text' && currentEntries.length) {
      renderTable(currentEntries);
    }
    applyFind();
    applyOwnedMarks();
    updateAddUnowned();
  });
  load();
}

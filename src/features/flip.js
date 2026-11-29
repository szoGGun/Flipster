import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import * as disk from '../core/cache.js';
import { settings } from '../core/store.js';
import { token } from '../core/jobs.js';
import { flipReal, flipCeiling, flipDepth, buyPlan, holdStats, dealCheck, historyStats, isWeaponCase, quoteUnchanged, groupVariants } from '../core/analysis.js';
import { parsePrice, toInput, esc, pct, sleep, keepTime } from '../core/util.js';
import { priceChart } from '../core/pricechart.js';
import { MIN_BUYER } from '../core/fees.js';
import { RESEARCH_ITEMS } from './research-items.js';
import * as research from './research.js';
import * as stickerhunt from './stickerhunt.js';
import { L, dec, locale } from '../core/i18n.js';

const watch = store.bucket('watchlist'); // hash -> {appid, added}
// items you don't want to see in the scanner: not listed and not even checked (saves requests); restored under "Ukryte"
const hidden = store.bucket('flipHidden'); // hash -> {at, appid}
const itemMeta = store.bucket('itemMeta'); // hash -> {name, icon, color, appid}, shared with Historia
let showHidden = false;
let el; // "Okazje": the market scanner and the sticker finder
let itemEl; // "Przedmiot": the item analysis and the watchlist
let task; // the one running job of both tabs (a scan, a watchlist check, an export): Stop in either ends it
/** an element of either tab (their ids don't repeat) */
const $ = (sel) => itemEl?.querySelector(sel) || el?.querySelector(sel) || null;
const $$ = (sel) => [itemEl, el].flatMap((r) => (r ? [...r.querySelectorAll(sel)] : []));
const setStop = (on) => $$('[data-a="stop"]').forEach((b) => (b.hidden = !on));
// the rows of the last half hour come back after a reload once, whichever of the two tabs is built first
let rowsRestored = false;
const restoreRows = () => { if (!rowsRestored) { rowsRestored = true; loadRows(); } };
let results = new Map(); // hash -> metrics row (watchlist + scanner)
let itemView = 'analyze'; // analyze | watch
const ITEM_VIEWS = ['analyze', 'watch'];
const sort = ui.sorter('hold');
let openBuyOrder = () => {};
export const setBuyOrderOpener = (fn) => (openBuyOrder = fn);

const CATS = [
  ['', L('flip.everything')], ['case', L('flip.cases')], ['capsule', L('flip.capsulesAndPackages')], ['souvenir', L('flip.souvenirPackages')], ['tag_CSGO_Tool_Sticker', L('flip.stickers')], ['tag_CSGO_Type_Rifle', L('flip.rifles')],
  ['tag_CSGO_Type_Pistol', L('flip.pistols')], ['tag_CSGO_Type_SMG', L('flip.smgs')], ['tag_CSGO_Type_Knife', L('flip.knives')], ['tag_Type_Hands', L('flip.gloves')],
  ['tag_Type_CustomPlayer', L('flip.agents')], ['tag_CSGO_Type_Spray', 'Graffiti'], ['tag_CSGO_Type_MusicKit', L('flip.musicKits')],
];

// Steam has one type for every container (weapon cases, sticker capsules, souvenir packages, graffiti / music boxes):
// the three entries above share its tag and are told apart by name. Only weapon cases have the back-tested record.
const isCase = isWeaponCase;
const CONTAINER_TAG = 'tag_CSGO_Type_WeaponCase';
const CONTAINER_KINDS = ['case', 'capsule', 'souvenir'];
// a container's market name has no " | " (other than the 2015 "Autograph Capsule | Team | Event") and no ★, every sticker,
// skin, agent, graffiti and music kit has one of them: checked on all 471 containers and ~37 000 other names of the game
const isContainer = (h = '') => h.startsWith('Autograph Capsule | ') || (!h.includes(' | ') && !h.startsWith('★'));
const containerKind = (h) => (isCase(h) ? 'case' : /souvenir/i.test(h) ? 'souvenir' : 'capsule');
/** the picked categories as a market search: Steam's type tags, and a name check when only some container kinds are wanted */
function catFilters(picked) {
  const kinds = picked.filter((v) => CONTAINER_KINDS.includes(v));
  return {
    cats: [...new Set(picked.map((v) => (CONTAINER_KINDS.includes(v) ? CONTAINER_TAG : v)))],
    nameOk: kinds.length && kinds.length < CONTAINER_KINDS.length ? (h) => !isContainer(h) || kinds.includes(containerKind(h)) : null,
  };
}
let catPick = []; // the picked categories, empty = everything
function renderCats() {
  const names = CATS.filter(([v]) => catPick.includes(v)).map(([, n]) => n);
  const btn = $('#s-cat');
  btn.textContent = !names.length ? CATS[0][1] : names.length === 1 ? names[0] : `${names[0]} +${names.length - 1}`;
  btn.title = names.join(', ') || CATS[0][1];
  el.querySelectorAll('#s-cat-pop [data-cat]').forEach((d) => d.classList.toggle('on', d.dataset.cat ? catPick.includes(d.dataset.cat) : !catPick.length));
}

// default upper price = what you can spend right now: the wallet balance Steam reports on the page (funds still
// on hold after a sale aren't part of it). Under 1 zł (or unknown) the old 50 zł default is used.
const maxDefault = () => { const b = steam.wallet().balance; return b >= 100 ? b : 5000; };
// Keeps the "do" field equal to the current balance (re-read from Steam, at most once a minute) until you type your
// own value into it. Returns quietly when Steam doesn't answer, the field then keeps what it had.
async function syncMax() {
  const f = $('#s-max');
  if (!f?.dataset.auto) return;
  try { await steam.refreshWallet(); } catch { return; }
  if (f.dataset.auto) f.value = toInput(maxDefault());
}

/** "Przedmiot": the analysis of one item and the watchlist */
export function mountItem(root) {
  itemEl = root;
  root.innerHTML = `
    <div class="bar">
      <button class="b" data-v="analyze">🔎 ${L('flip.itemAnalysis')}</button>
      <button class="b" data-v="watch">★ ${L('flip.watchlist')}</button>
      <span class="sp"></span>
      <button class="b dbg" data-a="research" title="${L('flip.downloadsFromTheSteamMarket')}">⬇ ${L('flip.dataForAnalysis')}</button>
      <button class="b" data-a="stop" hidden>■ Stop</button>
    </div>
    <section data-s="analyze">
      <div class="sf"><div class="row2 sf-lim">
        <label class="sf-q" style="position:relative">${L('flip.itemNameInEnglishOr')}<input type="text" id="f-q" placeholder="${L('flip.eG')} Budapest 2025 Champions Autograph Capsule" autocomplete="off"><div id="f-sugg" class="sugg" hidden></div></label>
        <label>AppID<input type="number" id="f-app" value="730"></label>
        <label>${L('flip.yourBuyPriceOptional')}<input class="p" id="f-mine" placeholder="-"></label>
        <label>${L('flip.unitsToBuy')}<input type="number" id="f-n" value="1" min="1"></label>
        <div class="sf-act"><button class="b go" data-a="analyze">${L('flip.analyse')}</button></div>
      </div></div>
      <div id="f-out"></div>
    </section>
    <section data-s="watch" hidden>
      <div class="sf"><div class="row2 sf-lim">
        <label class="sf-q">${L('flip.addToWatchlist')}<input type="text" id="w-add" placeholder="${L('flip.nameInEnglishOrPolish')}"></label>
        <div class="sf-act">
          <button class="b" data-a="wadd">${L('flip.add')}</button>
          <button class="b go" data-a="wscan">${L('flip.scanWatchlist')}</button>
        </div>
      </div></div>
      <div class="tw" id="w-table"></div>
    </section>`;
  root.addEventListener('click', onClick);
  root.querySelector('#f-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { $('#f-sugg').hidden = true; analyze(); } });
  // suggestions while typing, in your Steam language: picking one analyses it
  let sT = 0;
  root.querySelector('#f-q').addEventListener('input', (e) => { clearTimeout(sT); sT = setTimeout(() => suggest(e.target.value), 450); });
  root.querySelector('#f-sugg').addEventListener('click', (e) => {
    const d = e.target.closest('[data-pick]');
    if (!d) return;
    const p = JSON.parse(d.dataset.pick);
    $('#f-q').value = p.hash;
    $('#f-app').value = 730;
    $('#f-sugg').hidden = true;
    analyze();
  });
  root.querySelector('#f-n').addEventListener('input', renderPlan);
  restoreRows();
  setView(store.get('itemView', 'analyze') === 'watch' ? 'watch' : 'analyze');
}
export const showItem = () => {};

/** the analysis of an item from anywhere in the panel (🔎 next to its name) */
export function openAnalysis(hash, appid = 730) {
  ui.open('item'); // builds the tab when it wasn't opened yet
  $('#f-q').value = hash;
  $('#f-app').value = appid;
  $('#f-sugg').hidden = true;
  setView('analyze');
  analyze();
}

/** "Okazje": the market scanner and the sticker finder, the two that walk the market for candidates */
export function mount(root) {
  el = root;
  root.innerHTML = `
    <div class="bar">
      <button class="b" data-v="scan">📡 ${L('flip.marketScanner')}</button>
      <button class="b" data-v="stickers">🏷 ${L('flip.stickerSearch')}</button>
      <span class="sp"></span>
      <button class="b dbg" data-a="research" title="${L('flip.downloadsFromTheSteamMarket')}">⬇ ${L('flip.dataForAnalysis')}</button>
      <button class="b" data-a="stop" hidden>■ Stop</button>
    </div>
    <section data-s="scan" hidden>
      <div class="sf">
      <div class="row2 sf-top">
        <label>${L('flip.goal')}<select id="s-goal"><option value="hold">${L('flip.longTermCaseSeason')}</option><option value="flip">${L('flip.quickFlip7DayLock')}</option></select></label>
        <label id="s-cat-box" style="position:relative">${L('flip.category')}<button type="button" class="msel" id="s-cat"></button><div class="msel-pop" id="s-cat-pop" hidden>${CATS.map(([v, n]) => `<div data-cat="${v}">${n}</div>`).join('')}</div></label>
        <label class="sf-q">${L('flip.search')}<input type="text" id="s-q" placeholder="${L('flip.optional')}"></label>
        <div class="sf-act">
          <button class="b" data-a="sclear" title="${L('flip.removesTheResultsOfThe')}">${L('flip.clearList')}</button>
          <button class="b go" data-a="scan">${L('flip.scan')}</button>
        </div>
      </div>
      <div class="row2 sf-lim">
        <label class="sf-from">${L('flip.priceFrom')}<input class="p" id="s-min" value="${toInput(100)}"></label>
        <label class="sf-to">${L('flip.to')}<input class="p" id="s-max" data-auto="1" value="${toInput(maxDefault())}"></label>
        <label>${L('flip.minListings')}<input type="number" id="s-list" value="100"></label>
        <label data-only="hold">${L('flip.itemsToCheck')}<input type="number" id="s-n" value="40"></label>
        <label data-only="flip">${L('flip.howManyToFind')}<input type="number" id="s-find" value="${esc(store.get('flipFind', '5'))}" min="0" placeholder="${L('flip.noLimit')}"></label>
        <label data-only="flip">${L('flip.minSales24h')}<input type="number" id="s-vol" value="${settings.minVolume}"></label>
        <label data-only="flip">Min. ROI %<input type="number" id="s-roi" value="${Math.round(settings.minRoi * 100)}"></label>
        <div class="sf-tg" data-only="flip">
          <label class="tgl" title="${L('flip.onlyItemsWithTheFlip')}"><input type="checkbox" id="s-only" ${store.get('flipOnlyOk', true) ? 'checked' : ''}><span class="tr"></span>${L('flip.profitableOnly')}</label>
          <label class="tgl" title="${L('flip.tickedTheScannerReusesWhat')}"><input type="checkbox" id="s-skip" ${store.get('flipSkipSeen', true) ? 'checked' : ''}><span class="tr"></span>${L('flip.useRememberedData')}</label>
        </div>
      </div>
      </div>
      <details><summary>${L('flip.howDoesItWork')}</summary><div class="note" style="font-size:13px">${L('flip.theScannerTakesTheMost')}
      </div></details>
      <div class="tw" id="s-table"></div>
    </section>
    <section data-s="stickers" hidden><div id="sh-root"></div></section>`;
  stickerhunt.mount(root.querySelector('#sh-root'), { busy: setStop });
  root.addEventListener('click', onClick);
  const goalSel = root.querySelector('#s-goal');
  const applyGoal = () => {
    const g = goalSel.value;
    root.querySelectorAll('[data-only]').forEach((x) => (x.hidden = x.dataset.only !== g));
  };
  goalSel.value = store.get('flipGoal2', 'hold');
  // the evidence for holding is about cases → start there
  const savedCats = store.get('flipCats', null);
  catPick = Array.isArray(savedCats) ? savedCats.filter((v) => v && CATS.some(([x]) => x === v)) : goalSel.value === 'hold' ? ['case'] : [];
  renderCats();
  const catPop = root.querySelector('#s-cat-pop');
  root.querySelector('#s-cat').addEventListener('click', () => { catPop.hidden = !catPop.hidden; });
  catPop.addEventListener('click', (e) => {
    e.preventDefault(); // the list stays open for picking several (the label around it would close it)
    const v = e.target.closest('[data-cat]')?.dataset.cat;
    if (v == null) return;
    catPick = !v ? [] : catPick.includes(v) ? catPick.filter((x) => x !== v) : [...catPick, v];
    store.set('flipCats', catPick);
    renderCats();
  });
  root.addEventListener('click', (e) => { if (!e.target.closest('#s-cat-box')) catPop.hidden = true; });
  applyGoal();
  root.querySelector('#s-only').onchange = (e) => { store.set('flipOnlyOk', e.target.checked); renderScan(); };
  goalSel.onchange = () => { store.set('flipGoal2', goalSel.value); applyGoal(); renderScan(); if (itemView === 'watch') renderWatch(); };
  root.querySelector('#s-max').addEventListener('input', (e) => { delete e.target.dataset.auto; });
  restoreRows();
  renderScan();
  setView(store.get('flipView', 'scan') === 'stickers' ? 'stickers' : 'scan');
  syncMax();
}

// back on the tab: the balance may have changed since (sales, purchases), refreshWallet asks Steam at most once a minute
export const show = () => { syncMax(); };

function setView(v) {
  const item = ITEM_VIEWS.includes(v), root = item ? itemEl : el;
  if (!root) return;
  if (item) itemView = v;
  store.set(item ? 'itemView' : 'flipView', v);
  root.querySelectorAll('section[data-s]').forEach((s) => (s.hidden = s.dataset.s !== v));
  root.querySelectorAll('[data-v]').forEach((b) => b.classList.toggle('go', b.dataset.v === v));
  if (v === 'watch') renderWatch();
}

function onClick(e) {
  const th = e.target.closest('th[data-sort]');
  if (th) { sort.click(th.dataset.sort); if (itemEl?.contains(th)) renderWatch(); else renderScan(); return; }
  const v = e.target.closest('[data-v]')?.dataset.v;
  if (v) return setView(v);
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.an) return openAnalysis(b.dataset.an, b.dataset.app || 730);
  if (b.dataset.w) { toggleWatch(b.dataset.w, b.dataset.app || 730); return; }
  if (b.dataset.bo) { openBuyOrder(b.dataset.bo, +b.dataset.price, b.dataset.app || 730); return; }
  if (b.dataset.hide) { hidden.set(b.dataset.hide, { at: Date.now(), appid: +(b.dataset.app || 730) }); scanSet.delete(b.dataset.hide); saveRows(); renderScan(); return; }
  if (b.dataset.unhide) { hidden.del(b.dataset.unhide); renderScan(); return; }
  ({
    analyze,
    stop: () => { task?.cancel(); research.cancelResearch(); stickerhunt.cancel(); },
    wadd: async () => { const h = $('#w-add').value.trim(); if (!h) return; const r = await resolveHash(h); if (!r) return ui.log(L('flip.notFoundOnTheMarket', { h }), 'warn'); toggleWatch(r.hash, 730, true); $('#w-add').value = ''; },
    wscan: () => runMetrics(Object.entries(watch.all()).map(([hash, w]) => ({ hash, appid: w.appid || 730 })), '#w-table', true),
    scan,
    sclear: clearScan,
    shidden: () => { showHidden = !showHidden; renderScan(); },
    unhideall: () => { hidden.replace({}); showHidden = false; renderScan(); },
    research: () => exportResearch(e.currentTarget),
  })[b.dataset.a]?.();
}

function toggleWatch(hash, appid, forceAdd = false) {
  if (watch.get(hash) && !forceAdd) { watch.del(hash); ui.log(L('flip.removedFromWatchlist', { hash })); }
  else { watch.set(hash, { appid: +appid, added: Date.now() }); ui.log(L('flip.addedToWatchlist', { hash }), 'ok'); }
  $$(`[data-w="${CSS.escape(hash)}"]`).forEach((x) => (x.textContent = watch.get(hash) ? '★' : '☆'));
  if (itemView === 'watch') renderWatch();
}

/** market search in your Steam language (Polish names work; the answer carries the English market_hash_name) */
const searchNames = (text, count = 10, lang = steam.uiLanguage()) => steam.searchNames(text, count, lang).catch(() => null);

/**
 * A typed name, Polish, English or the market_hash_name, → { hash, name } (guess: true = no exact match, the
 * closest result); null = nothing found.
 */
async function resolveHash(text) {
  // an exact match in your language's search, then in the English one, else the closest result (guess)
  const low = text.toLowerCase();
  const exactIn = (res) => res.find((r) => r.hash_name.toLowerCase() === low || String(r.name || '').toLowerCase() === low);
  const local = (await searchNames(text, 20))?.results || [];
  let hit = exactIn(local);
  if (hit) return { hash: hit.hash_name, name: hit.name };
  const en = steam.uiLanguage() === 'english' ? [] : (await searchNames(text, 20, 'english'))?.results || [];
  hit = exactIn(en);
  if (hit) return { hash: hit.hash_name, name: hit.name };
  // the search knows item groups, not every wear: a full English market name typed in is taken as it is (the order
  // book asked for it next says whether it exists)
  const t = text.trim();
  if (/ \| /.test(t) && /^[ -~™★]+$/.test(t)) return { hash: t, name: t };
  const first = local[0] || en[0];
  return first ? { hash: first.hash_name, name: first.name, guess: true } : null;
}

async function suggest(text) {
  const box = $('#f-sugg');
  if (text.trim().length < 3 || parseQuery(text)) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `<div class="sub">${L('flip.searching')}</div>`;
  const res = (await searchNames(text.trim()))?.results || [];
  if ($('#f-q').value !== text) return; // typed on meanwhile
  box.innerHTML = res.length ? ui.suggestRows(res, (x) => ({ hash: x.hash_name })) : `<div class="sub">${L('flip.nothingFound')}</div>`;
}

const parseQuery = (q) => {
  const m = q.match(/market\/listings\/(\d+)\/([^?#]+)/);
  if (m) return { appid: m[1], hash: decodeURIComponent(m[2]) };
  return null;
};

// ---------------------------------------------------------------- shared metrics
const feeMult = () => { const w = steam.wallet(); return 1 + (w.feePercent ?? 0.05) + (w.pubDefault ?? 0.1); };
const net = (p) => steam.receivedFromBuyer(p);
const sp = (x, d = 0) => (x == null || !isFinite(x) ? '-' : (x > 0 ? '+' : '') + pct(x, d)); // signed percent
const cls = (x) => (x == null ? '' : x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const medianOf = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
// the goal is picked in the scanner; the watchlist shows the same columns (before Okazje was opened: the saved goal)
const goalNow = () => $('#s-goal')?.value || store.get('flipGoal2', 'hold');

function metricsRow(hash, appid, h, po, st, hist) {
  const vol = st?.vol24 ?? po?.volume ?? null; // Steam 24h sales; null = unknown (history not fetched / failed)
  const fr = hist ? flipReal({ buyGraph: h.buyGraph, sellGraph: h.sellGraph, points: hist, net }) : null;
  const hs = hist ? holdStats(hist, feeMult()) : null;
  return {
    hash, appid, h, vol, st, fr, hs,
    holdScore: hs?.winter && hs.winter.n >= 3 ? hs.winter.med * hs.winter.win * 100 : null,
    at: Date.now(),
  };
}

// the "Ocena" column sorts by the verdict you see, best first; inside one verdict by the winter record (holdScore)
const HOLD_RANK = { ok: 7, wait: 6, thin: 5, young: 4, weak: 3, short: 2, new: 1, cheap: 1, none: 0 };
const holdSort = (r) => HOLD_RANK[holdVerdict(r).k] * 1e5 + Math.max(-5e4, Math.min(5e4, r.holdScore ?? -5e4));

/** is this item a candidate to buy and hold? Based on its own record + the two things that mattered in the back-test */
function holdVerdict(r) {
  const hs = r.hs;
  if (!hs) return { k: 'none', label: L('flip.noHistory'), c: 'mut', why: L('flip.steamReturnedNoPriceHistory') };
  if (hs.ageDays < 365) return { k: 'new', label: L('flip.newItem'), c: 'bad', why: L('flip.itHasBeenOnThe') };
  if (r.h?.lowestSell && r.h.lowestSell < 100) return { k: 'cheap', label: L('flip.tooCheap'), c: 'bad', why: L('flip.below1ZTheMinimum') };
  let rec = hs.winter ? L('flip.wintersInProfitOfTypically', { wins: hs.winter.wins, n: hs.winter.n, med: sp(hs.winter.med) }) : '';
  if (isCase(r.hash)) {
    // walk-forward on 36 cases / 161 winters (2026-11-15): age told winners from losers, under 4 years 54% of
    // winters were profitable (typically +13%), older 82% (+39%). The case's own winter record did not: the cases
    // the old "≥3 winters, ≥70% won" gate rejected did no worse than the ones it accepted.
    const age = dec(hs.ageDays / 365, 1);
    if (hs.ageDays < 4 * 365) return { k: 'young', label: L('flip.tooYoung'), c: 'mid', why: L('flip.onTheMarketForYears', { age }) };
    rec = L('flip.theCaseIsYearsOld', { age, rec });
  } else {
    if (!hs.winter || hs.winter.n < 3) return { k: 'short', label: L('flip.historyTooShort'), c: 'mut', why: L('flip.lessThan3WintersOf') };
    if (!(hs.winter.win >= 0.7 && hs.winter.med > 0.1)) return { k: 'weak', label: L('flip.weakHistory'), c: 'bad', why: L('flip.thatsTooLittleToCount', { rec }) };
  }
  if (r.vol != null && r.vol < 20) return { k: 'thin', label: L('flip.lowVolume'), c: 'mid', why: L('flip.butOnlyUnitsSellA', { rec, vol: r.vol }) };
  if (hs.trend30 != null && hs.trend30 < -0.1) return { k: 'wait', label: L('flip.waitItsFalling'), c: 'mid', why: L('flip.butThePriceFellIn', { rec, trend30: pct(-hs.trend30, 0) }) };
  return { k: 'ok', label: L('flip.candidate'), c: 'ok', why: L('flip.thePriceIsntDroppingSharply', { rec }) };
}

const MIN_FILL_WEEK = 10; // units that must have traded at or below the order price in 7 days, else the order mostly just sits
/** short flip (you can resell only after the 7-day lock) */
function flipVerdict(r) {
  const fr = r.fr, sig = r.hs?.sigmaWeek;
  if (!fr) return { k: 'none', label: L('flip.noData'), c: 'mut', reasons: [L('flip.noOrderBookOrPrice')] };
  const reasons = [];
  if (fr.profit <= 0) reasons.push(fr.sell24 > fr.sell && net(fr.sell24) > fr.buy ? L('flip.theresAProfitOnlyAt', { sell24: steam.fmt(fr.sell24), sell: steam.fmt(fr.sell) }) : L('flip.atThePriceSalesActually'));
  if (fr.fill7 === 0) reasons.push(L('flip.inTheLast7Days'));
  if (r.vol != null && r.vol < settings.minVolume) reasons.push(L('flip.lowVolume24h', { vol: r.vol }));
  if (fr.profit > 0 && fr.roi < settings.minRoi) reasons.push(L('flip.profitBelow', { minRoi: Math.round(settings.minRoi * 100) }));
  if (fr.profit > 0 && !reasons.length) {
    if (fr.week < MIN_FILL_WEEK) return { k: 'slow', label: L('flip.rarelyFills'), c: 'mid', reasons: [L('flip.inTheLast7Days2', { week: fr.week, MIN_FILL_WEEK })] };
    if (sig != null && fr.roi < sig) return { k: 'risk', label: L('flip.risky'), c: 'mid', reasons: [L('flip.theProfitIsSmallerThan', { roi: sp(fr.roi, 1), sig: pct(sig, 1) })] };
    return { k: 'ok', label: L('flip.flipPossible'), c: 'ok', reasons: [L('flip.unitAfterTheFeeRemember', { profit: steam.fmt(fr.profit) })] };
  }
  return { k: 'no', label: L('flip.flipDoesntPay'), c: 'bad', reasons };
}

const winterTitle = (hs) => (hs?.winters?.length ? L('flip.bought2229NovemberSold') + hs.winters.map((w) => `${w.y}/${String(w.y + 1).slice(2)}: ${sp(w.r)}`).join('\n') : '');

// ---------------------------------------------------------------- single item analysis
async function analyze() {
  let hash = $('#f-q').value.trim();
  let appid = $('#f-app').value || 730;
  const pq = parseQuery(hash);
  if (pq) { ({ hash, appid } = pq); $('#f-q').value = hash; $('#f-app').value = appid; }
  if (!hash) return;
  // a name in Polish (or any non-market spelling) → the market_hash_name; known names (from the lists) need no search
  if (!pq && +appid === 730 && !results.has(hash) && !itemMeta.get(hash)) {
    const r = await resolveHash(hash);
    if (!r) { $('#f-out').innerHTML = `<div class="empty">${L('flip.noItemFoundOnThe', { hash: esc(hash) })}</div>`; return; }
    if (r.hash !== hash) { ui.log(`${L('flip.analysis')}: ${L('flip.is', { hash })} ${r.name}${r.name !== r.hash ? ` (${r.hash})` : ''}${r.guess ? L('flip.closestMatch') : ''}`); hash = r.hash; $('#f-q').value = hash; }
  }
  const mine = parsePrice($('#f-mine').value);
  const out = $('#f-out');
  out.innerHTML = `<div class="empty"><span class="spin"></span>${L('flip.analysingOrdersVolumePriceHistory')}</div>`;
  try {
    const [h, po, hist] = await Promise.all([
      prices.hist(appid, hash),
      prices.steamPrice(appid, hash).catch(() => null),
      steam.priceHistory(appid, hash, { remember: true }).catch((e) => { ui.log(L('flip.priceHistory') + e.message, 'warn'); return []; }),
    ]);
    const st = historyStats(hist);
    const row = metricsRow(hash, appid, h, po, st, hist.length ? hist : null);
    results.set(hash, row);
    const { fr, hs } = row;
    lastAn = { h, hist, fr };
    const fv = flipVerdict(row), hv = holdVerdict(row);
    const sell = fr?.sell ?? Math.max(MIN_BUYER, h.lowestSell - 1);
    const deal = !isNaN(mine) ? {
      now: dealCheck({ price: mine, sellPrice: sell, wallet: steam.wallet() }),
      med: st.med7 ? dealCheck({ price: mine, sellPrice: st.med7, wallet: steam.wallet() }) : null,
    } : null;

    const depth = (g, n = 6) => g.slice(0, n).map(([p, c], i) => `<tr><td>${steam.fmt(p)}</td><td>${c - (i ? g[i - 1][1] : 0)}</td><td class="sub">${c}</td></tr>`).join('');
    const m = itemMeta.get(hash);
    const box = (k, v, sub = '', c = '') => `<div class="card"><div class="k">${k}</div><div class="v ${c}">${v}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;

    out.innerHTML = `
      <div class="row2" style="align-items:center">
        ${ui.itemCell({ hash, name: m?.name || hash, icon: m?.icon, color: m?.color, appid })}
        <span class="sp" style="flex:1"></span>
        <button class="b" data-w="${esc(hash)}" data-app="${appid}">${watch.get(hash) ? '★' : '☆'} ${L('flip.watch')}</button>
        ${fr ? `<button class="b go" data-bo="${esc(hash)}" data-price="${fr.buy}" data-app="${appid}" title="${L('flip.anOrderACentAbove')}">${L('flip.placeBuyOrder')} ${steam.fmt(fr.buy)}</button>` : ''}
      </div>

      <div class="sec-h"><span>${L('flip.longTerm')}</span> <span class="chipst ${hv.c}" style="margin-left:8px">${esc(hv.label)}</span></div>
      <div class="note">${esc(hv.why)}</div>
      ${hs ? `<div class="cards">
        ${box(L('flip.wintersNovToMay'), hs.winter ? `${hs.winter.wins}/${hs.winter.n} ${L('flip.inProfit')}` : '-', hs.winter ? L('flip.typicallyAfterTheFee', { med: sp(hs.winter.med) }) : L('flip.historyTooShort'), hs.winter ? cls(hs.winter.med) : '')}
        ${box(L('flip.after1Year'), hs.y1 ? `${pct(hs.y1.win, 0)} ${L('flip.inProfit')}` : '-', hs.y1 ? L('flip.typicallyPeriods', { med: sp(hs.y1.med), n: hs.y1.n }) : '', hs.y1 ? cls(hs.y1.med) : '')}
        ${box(L('flip.after2Years'), hs.y2 ? `${pct(hs.y2.win, 0)} ${L('flip.inProfit')}` : '-', hs.y2 ? L('flip.typicallyPeriods', { med: sp(hs.y2.med), n: hs.y2.n }) : '', hs.y2 ? cls(hs.y2.med) : '')}
        ${box(L('flip.vs1YearAvg'), sp(hs.vsYear), L('flip.priceNowAgainstThe12'), cls(hs.vsYear))}
        ${box(L('flip.30Days'), sp(hs.trend30), L('flip.priceChangeOverTheLast'), cls(hs.trend30))}
      </div>
      ${hs.winters.length ? `<div class="note" style="padding-top:0">${L('flip.bought2229NovemberSold2')}: ${hs.winters.map((w) => `<span class="tag" style="margin:2px">${w.y}/${String(w.y + 1).slice(2)} <b class="${cls(w.r)}">${sp(w.r)}</b></span>`).join('')}</div>` : ''}` : ''}

      <div class="sec-h"><span>${L('flip.quickFlipSoldAfterThe')}</span> <span class="chipst ${fv.c}" style="margin-left:8px">${esc(fv.label)}</span></div>
      <div class="note">${fv.reasons.map(esc).join(' · ')}</div>
      <div class="cards">
        ${box(L('flip.buyOrder'), fr ? steam.fmt(fr.buy) : '-', L('flip.topOfTheBookOrders', { highestBuy: steam.fmt(h.highestBuy), buyCount: h.buyCount }))}
        ${box(L('flip.sellActualSales'), fr ? steam.fmt(fr.sell) : '-', `${fr && fr.sell24 > fr.sell ? `<span class="warn">${L('flip.todayICountTheTypical', { sell24: steam.fmt(fr.sell24) })}</span> · ` : ''}${L('flip.lowestListingListings', { lowestSell: steam.fmt(h.lowestSell), sellCount: h.sellCount })}`)}
        ${box(L('flip.profitUnitFlip'), fr ? steam.fmt(fr.profit) : '-', fr ? L('flip.youGetBuy', { net: steam.fmt(fr.net), buy: steam.fmt(fr.buy) }) : '', fr ? cls(fr.profit) : '')}
        ${box('ROI', fr ? sp(fr.roi, 1) : '-', L('flip.afterTheFee'), fr ? cls(fr.roi) : '')}
        ${box(L('flip.weeklySwing'), hs?.sigmaWeek != null ? `±${pct(hs.sigmaWeek, 1)}` : '-', L('flip.typicalPriceChangeIn7'))}
        ${box(L('flip.fillChance'), fr ? `${fr.week} ${L('flip.pcs')}` : '-', fr ? L('flip.soldIn7DaysAt', { fill7: pct(fr.fill7, 0) }) : '', fr && fr.week < MIN_FILL_WEEK ? 'warn' : '')}
        ${box(L('flip.volume'), `${st.vol24 || po?.volume || 0}<span class="sub"> /24h</span>`, L('flip.7Days', { vol7: st.vol7 }))}
        ${box(L('flip.median7dAvg30d'), steam.fmt(st.med7), `30d: ${steam.fmt(st.avg30)} · min/max 7d ${steam.fmt(st.min7)}-${steam.fmt(st.max7)}`)}
        ${box(L('flip.breakEven'), fr ? steam.fmt(steam.buyerFromReceived(fr.buy)) : '-', L('flip.minSalePriceToCome'))}
      </div>
      <div id="f-plan"></div>
      ${deal ? `<div class="note" style="font-size:13px">${L('flip.yourPurchaseForSellingNow', { mine: steam.fmt(mine), sell: steam.fmt(sell), net: steam.fmt(deal.now.net) })} <b class="${deal.now.profit >= 0 ? 'pos' : 'neg'}">${steam.fmt(deal.now.profit)} (${pct(deal.now.roi)})</b>${deal.med ? `${L('flip.atThe7dMedian')} <b class="${deal.med.profit >= 0 ? 'pos' : 'neg'}">${steam.fmt(deal.med.profit)}</b>` : ''}. ${L('flip.toComeOutEvenList')} <b>${steam.fmt(deal.now.breakEven)}</b>.</div>` : ''}
      <div id="f-chart"></div>`;
    priceChart(out.querySelector('#f-chart'), { points: hist, bid: fr?.bid, ask: h.lowestSell, fmt: (v) => steam.fmt(Math.round(v)) });
    renderPlan();
    const bookHead = `<tr><th>${L('flip.price')}</th><th>${L('flip.qty')}</th><th>${L('flip.cumul')}</th></tr>`;
    out.insertAdjacentHTML('beforeend', `
      <div class="row2" style="align-items:flex-start">
        <div><div class="sub">${L('flip.buyOrders')}</div><table style="width:auto">${bookHead}${depth(h.buyGraph)}</table></div>
        <div><div class="sub">${L('flip.sellListings')}</div><table style="width:auto">${bookHead}${depth(h.sellGraph)}</table></div>
      </div>`);
  } catch (e) {
    out.innerHTML = `<div class="empty err">${esc(e.message)}</div>`;
  }
}

// ---------------------------------------------------------------- "up to what price is it worth buying?"
let lastAn = null; // data of the analysed item, so changing the quantity doesn't ask Steam again
function renderPlan() {
  const box = $('#f-plan');
  if (!box || !lastAn) return;
  const { h, hist, fr } = lastAn;
  const qty = Math.max(1, Math.min(1000, Math.floor(+$('#f-n').value) || 1));
  const sell = fr?.sell ?? (h.lowestSell ? Math.max(MIN_BUYER, h.lowestSell - 1) : null);
  const p = sell ? buyPlan({ buyGraph: h.buyGraph, sellGraph: h.sellGraph, points: hist, net, sell, from: fr?.buy, qty, minRoi: settings.minRoi }) : null;
  if (!p) { box.innerHTML = ''; return; }
  const n = p.now;
  const szt = `${qty} ${L('flip.pcs')}`;
  const nowTxt = n.short != null
    ? L('flip.youCantBuyRightAway', { szt, listed: n.listed })
    : L('flip.rightAwaySetTheOrder', { szt, price: steam.fmt(n.price), total: steam.fmt(n.total), qty: qty > 1 ? L('flip.onAverageAUnitEach', { avg: steam.fmt(Math.round(n.avg)) }) : '' })
      + ` <b class="${cls(n.profit)}">${steam.fmt(n.profit)} (${sp(n.roi, 1)})</b>.${p.cheap ? ` ${L('flip.listingsAtOrCheaper', { maxRoi: steam.fmt(p.maxRoi) })} <b>${p.cheap}</b>.` : ''}`;
  const mark = (x) => (x.price === p.maxZero ? L('flip.breakEven2') : x.price === p.maxRoi ? L('flip.highestWithProfit', { minRoi: Math.round(settings.minRoi * 100) }) : x.price === fr?.buy ? L('flip.justAboveTheOrdersIn') : '');
  box.innerHTML = `
    <div class="sec-h"><span>${L('flip.upToWhatPriceTo')}</span> <span class="sub" style="margin-left:8px">${L('flip.sellingAtYouGet', { sell: steam.fmt(p.sell), got: steam.fmt(p.got) })}</span></div>
    <div class="note">${L('flip.itPaysToBuyUp', { maxRoi: steam.fmt(p.maxRoi), minRoi: Math.round(settings.minRoi * 100), maxZero: steam.fmt(p.maxZero) })} ${nowTxt}</div>
    <table style="width:auto;margin:0 14px 10px"><thead><tr><th>${L('flip.orderPrice')}</th><th>${L('flip.profitUnit')}</th><th>${L('flip.soldThisCheap7Days')}</th><th>${L('flip.ordersAheadOfYou')}</th><th>${L('flip.inAbout', { szt })}</th><th></th></tr></thead><tbody>
    ${p.ladder.map((x) => `<tr style="${x.price === p.maxRoi ? 'background:rgba(164,208,7,.08)' : ''}">
      <td><b>${steam.fmt(x.price)}</b></td>
      <td class="${cls(x.profit)}">${steam.fmt(x.profit)} <span class="sub">${sp(x.roi, 1)}</span></td>
      <td>${x.week} ${L('flip.pcs')} <span class="sub">${pct(x.share, 0)} ${L('flip.ofVolume')}</span></td>
      <td>${x.ahead}</td>
      <td>${x.days == null ? `<span class="neg">${L('flip.nobodySoldThisCheap')}</span>` : x.days < 1 ? L('flip.lessThanADay') : x.days > 60 ? `<span class="warn">${L('flip.over2Months')}</span>` : L('flip.days', { days: Math.ceil(x.days) })}</td>
      <td class="sub">${mark(x)}</td></tr>`).join('')}
    </tbody></table>
    <div class="note" style="padding-top:0">${L('flip.theTimeIsAnEstimate')}</div>`;
}

// ---------------------------------------------------------------- batch metrics (watchlist / scanner)
async function runMetrics(list, target, isWatch, preFilter = null) {
  if (!list.length) return ui.log(L('flip.noItemsToCheck'), 'warn');
  task = token();
  setStop(true);
  let i = 0, lastRender = 0;
  for (const { hash, appid } of list) {
    if (task.cancelled) break;
    ui.progress(++i, list.length);
    // the scanner reuses a full check from the last half hour; the watchlist button always asks for fresh data
    const known = results.get(hash);
    if (!isWatch && known?.hs && Date.now() - known.at < FRESH) continue;
    try {
      // order book + full price history from Steam, in parallel (two request lanes)
      const [h, hist] = await Promise.all([
        prices.hist(appid, hash, 5 * 60000),
        steam.priceHistory(appid, hash).catch(() => null),
      ]);
      if (preFilter && !preFilter(h)) continue;
      results.set(hash, metricsRow(hash, appid, h, null, hist ? historyStats(hist) : null, hist));
      if (Date.now() - lastRender > 400 || i === list.length) { lastRender = Date.now(); isWatch ? renderWatch() : renderScan(); }
    } catch (e) {
      ui.log(`${hash}: ${e.message}`, 'err');
      if (e.status === 429) { ui.log(L('flip.steamLimitStoppedTryAgain'), 'warn'); break; }
    }
  }
  ui.progress(0);
  setStop(false);
  isWatch ? renderWatch() : renderScan();
  saveRows(true);
}

const HOLD_KEYS = new Set(['name', 'sell', 'winter', 'y1', 'y2', 'vsyear', 'trend', 'vol', 'hold']);
const FLIP_KEYS = new Set(['name', 'verdict', 'buy', 'sell', 'profit', 'roi', 'sigma', 'fill', 'vol']);
function fixSort(goal) {
  if (goal === 'hold' && !HOLD_KEYS.has(sort.key)) sort.set('hold');
  if (goal === 'flip' && !FLIP_KEYS.has(sort.key)) sort.set('roi');
}

/** where we are in the yearly cycle + what the scanned cases are doing right now */
function seasonNote(rows) {
  const m = new Date().getMonth() + 1;
  const txt = [11, 12, 1, 2].includes(m)
    ? L('flip.buyingSeasonNovemberToFebruary')
    : m >= 4 && m <= 8
      ? L('flip.sellingSeasonAprilToAugust')
      : L('flip.inBetweenHistoricallyItWas');
  const cs = rows.filter((r) => r.hs && r.hs.ageDays >= 365 && isCase(r.hash));
  const t = medianOf(cs.map((r) => r.hs.trend30).filter((x) => x != null)), y = medianOf(cs.map((r) => r.hs.vsYear).filter((x) => x != null));
  const mk = cs.length >= 3 && t != null
    ? L('flip.oldCasesInThisScan', { t: cls(t), t2: sp(t), y: cls(y), y2: sp(y) })
      + (t < -0.1 ? L('flip.theMarketIsStillFalling') : '')
    : '';
  return `${txt}${mk} <span class="sub">${L('flip.numbersFromResearchOn108')}</span>`;
}

let scanSet = new Set();

/**
 * "Wyczyść listę": the scanner list starts empty (a running scan is stopped); watched and hidden items stay. The rows
 * themselves stay in memory for their 30 minutes, so a new scan that meets them doesn't ask Steam again.
 */
function clearScan() {
  if (scanning) task?.cancel();
  scanSet = new Set();
  findState = null;
  saveRows(true);
  renderScan();
  ui.log(L('flip.scannerListCleared'));
}

/** the "Ukryte (N)" switch and, when open, the hidden items with a restore button each */
function hiddenNote() {
  const all = Object.keys(hidden.all());
  if (!all.length) return '';
  const meta = itemMeta.all();
  const btn = `<button class="b s" data-a="shidden" title="${L('flip.itemsYouHidWithThe')}">${showHidden ? '▾' : '▸'} ${L('flip.hidden')} (${all.length})</button>`;
  if (!showHidden) return `${btn}<br>`;
  return `${btn} <button class="b s" data-a="unhideall">${L('flip.restoreAll')}</button>
    <div style="display:flex;flex-wrap:wrap;gap:4px;margin:6px 0">${all.map((h) => `<span class="chipst mut" style="display:inline-flex;align-items:center;gap:4px">${esc(meta[h]?.name || h)}<button class="b s" data-unhide="${esc(h)}" title="${L('flip.restoreToTheScanner')}" style="padding:0 5px;line-height:1.4">↺</button></span>`).join('')}</div>`;
}

function renderScan() {
  const goal = goalNow();
  fixSort(goal);
  const minVol = +$('#s-vol').value || 0;
  const minRoi = (+$('#s-roi').value || 0) / 100;
  settings.minVolume = minVol;
  settings.minRoi = minRoi;
  const rows = [...results.values()].filter((r) => scanSet.has(r.hash) && !hidden.get(r.hash));
  if (goal === 'hold') {
    const ok = (r) => holdVerdict(r).k === 'ok';
    const wait = rows.filter((r) => holdVerdict(r).k === 'wait').length;
    renderTable('#s-table', rows, false, `${hiddenNote()}${ageNote(rows)}${seasonNote(rows)}<br>${L('flip.ofAreCandidates', { ok: rows.filter(ok).length, rows: rows.length, wait: wait ? L('flip.haveAGoodHistoryBut', { wait }) : '' })}`, ok, 'hold');
    return;
  }
  const ok = (r) => flipVerdict(r).k === 'ok';
  const fd = findState;
  const onlyOk = $('#s-only').checked;
  // (not "hidden": that name is the ✕ list used above, a local one would hide it and break this function as soon as a row exists)
  const notOk = onlyOk ? rows.filter((r) => !ok(r)).length : 0;
  const FIND_STATE = {
    run: `<span class="acc"><span class="spin"></span>${L('flip.stillSearching')}</span>`,
    stop: `<span class="ok">${L('flip.done')}</span>`,
    end: L('flip.endOfTheListThere'),
    cancel: L('flip.stoppedScanResumes'),
    stall: `<span class="warn">${L('flip.steamStoppedReturningTheList')}</span>`,
    limit: `<span class="warn">${L('flip.steamIsLimitingRequestsTry')}</span>`,
    error: `<span class="err">${L('flip.error')}</span>`,
  };
  const progress = fd ? L('flip.foundChecked', { found: fd.found, checked: fd.checked, want: fd.want === Infinity ? '' : L('flip.of', { want: fd.want }), total: fd.walk?.total ? L('flip.positionOfOnSteamsList', { pos: fd.walk.pos, total: fd.walk.total }) : '', risky: fd.risky ? L('flip.risky2', { risky: fd.risky, onlyOk: onlyOk ? L('flip.hiddenUntickProfitableOnly') : L('flip.onTheListGreyedOut') }) : '', skipped: fd.skipped ? L('flip.skippedCheckedRecently', { skipped: fd.skipped }) : '', failed: fd.failed ? L('flip.withoutData', { failed: fd.failed }) : '' }) + ` · ${FIND_STATE[fd.state]}<br>` : '';
  const empty = fd ? (fd.state === 'run' ? L('flip.nothingPassedSoFarStill') : notOk ? L('flip.noItemGotTheFlip') : L('flip.noCheckedItemPassedLower')) : L('flip.setTheFiltersAndClick');
  const rule = L('flip.anItemPassesWithA', { minRoi: Math.round(minRoi * 100), MIN_FILL_WEEK, minVol });
  renderTable('#s-table', onlyOk ? rows.filter(ok) : rows, false, `${hiddenNote()}${ageNote(rows)}${progress}${rule}`, ok, 'flip', empty);
}
function renderWatch() {
  const goal = goalNow();
  fixSort(goal);
  renderTable('#w-table', [...results.values()].filter((r) => watch.get(r.hash)), true, '', goal === 'hold' ? (r) => holdVerdict(r).k === 'ok' : null, goal);
}

function renderTable(target, rows, isWatch, header = '', good = null, goal = 'flip', empty = L('flip.setTheFiltersAndClick')) {
  const hold = goal === 'hold';
  const sorted = sort.apply(rows, {
    name: (r) => r.hash, sell: (r) => (hold ? r.h?.lowestSell : r.fr?.sell), vol: (r) => r.vol,
    buy: (r) => r.fr?.buy, profit: (r) => r.fr?.profit, roi: (r) => r.fr?.roi, sigma: (r) => r.hs?.sigmaWeek, fill: (r) => r.fr?.fill7,
    winter: (r) => (r.hs?.winter ? r.hs.winter.win + r.hs.winter.med / 100 : null), y1: (r) => r.hs?.y1?.med, y2: (r) => r.hs?.y2?.med,
    vsyear: (r) => r.hs?.vsYear, trend: (r) => r.hs?.trend30, hold: holdSort,
    verdict: (r) => ({ ok: 4, risk: 3, slow: 2, no: 1, none: 0 }[flipVerdict(r).k] * 10 + (r.fr?.roi ?? -1)), // best verdict first, then ROI
  });
  const th = (k, t) => `<th data-sort="${k}">${t}${sort.arrow(k)}</th>`;
  const meta = itemMeta.all();
  const head = hold
    ? `${th('name', L('flip.item'))}${th('hold', L('flip.verdict'))}${th('sell', L('flip.priceNow'))}${th('winter', L('flip.wintersNovToMay'))}${th('y1', L('flip.after1Year'))}${th('y2', L('flip.after2Years'))}${th('vsyear', L('flip.vs1YearAvg'))}${th('trend', L('flip.30Days'))}${th('vol', L('flip.volume24h'))}<th></th>`
    : `${th('name', L('flip.item'))}${th('verdict', L('flip.verdict'))}${th('profit', L('flip.profitUnit2'))}${th('roi', 'ROI')}${th('buy', L('flip.buyOrder'))}${th('sell', L('flip.sellActualSales'))}${th('sigma', L('flip.weeklySwing'))}${th('fill', L('flip.fillChance'))}${th('vol', L('flip.volume24h'))}<th></th>`;
  const cols = 10;
  const volCell = (r) => `<td>${r.vol == null ? '<span class="sub">?</span>' : r.vol}</td>`;
  const rec = (x) => (x ? `<b>${pct(x.win, 0)}</b> <span class="${cls(x.med)}">${sp(x.med)}</span>` : '<span class="sub">-</span>');
  const actions = (r) => `<td style="white-space:nowrap"><button class="b s" data-an="${esc(r.hash)}" data-app="${r.appid}">${L('flip.analysis')}</button>
        <button class="b s" data-w="${esc(r.hash)}" data-app="${r.appid}" title="${L('flip.watch')}">${watch.get(r.hash) ? '★' : '☆'}</button>
        ${r.fr ? `<button class="b s" data-bo="${esc(r.hash)}" data-price="${r.fr.buy}" data-app="${r.appid}" title="${L('flip.placeABuyOrderFor', { buy: steam.fmt(r.fr.buy) })}" aria-label="${L('flip.order')}">+</button>` : ''}
        ${isWatch ? '' : `<button class="b s" data-hide="${esc(r.hash)}" data-app="${r.appid}" title="${L('flip.hideItTheScannerWont')}">✕</button>`}</td>`;
  $(target).innerHTML = (header ? `<div class="note">${header}</div>` : '') + `<table class="flipt"><thead><tr>${head}</tr></thead><tbody>${sorted.length ? sorted.map((r) => {
      const m = meta[r.hash] || {};
      const ok = good ? good(r) : true;
      const name = `<td>${ui.itemCell({ hash: r.hash, name: m.name || r.hash, icon: m.icon || r.icon, color: m.color, appid: r.appid })}</td>`;
      const hs = r.hs, fr = r.fr;
      let body;
      if (hold) {
        const v = holdVerdict(r);
        body = `${name}<td><span class="chipst ${v.c}" title="${esc(v.why)}">${esc(v.label)}</span></td><td>${steam.fmt(r.h?.lowestSell)}</td>
          <td title="${esc(winterTitle(hs))}">${hs?.winter ? `<b>${hs.winter.wins}/${hs.winter.n}</b> <span class="${cls(hs.winter.med)}">${sp(hs.winter.med)}</span>` : '<span class="sub">-</span>'}</td>
          <td>${rec(hs?.y1)}</td><td>${rec(hs?.y2)}</td>
          <td class="${cls(hs?.vsYear)}">${sp(hs?.vsYear)}</td><td class="${cls(hs?.trend30)}">${sp(hs?.trend30)}</td>${volCell(r)}`;
      } else {
        const sig = hs?.sigmaWeek;
        const v = flipVerdict(r);
        body = `${name}<td><span class="chipst ${v.c}" title="${esc(v.reasons.join(' · '))}">${esc(v.label)}</span></td>
          <td class="${fr ? cls(fr.profit) : ''}"><b>${fr ? steam.fmt(fr.profit) : '-'}</b></td><td class="${fr ? cls(fr.roi) : ''}">${fr ? sp(fr.roi, 1) : '-'}</td>
          <td>${fr ? steam.fmt(fr.buy) : '-'}</td>
          <td${fr && fr.sell24 > fr.sell ? ` title="${L('flip.todaySalesGoAtBut', { sell24: steam.fmt(fr.sell24) })}"` : ''}>${fr ? `${steam.fmt(fr.sell)}<div class="sub">${L('flip.youGet')} ${steam.fmt(fr.net)}</div>` : '-'}</td>
          <td class="${fr && sig != null && fr.roi > 0 && fr.roi < sig ? 'warn' : ''}">${sig != null ? '±' + pct(sig, 1) : '-'}</td>
          <td class="${fr && fr.week === 0 ? 'neg' : fr && fr.week < MIN_FILL_WEEK ? 'warn' : ''}"${fr ? ` title="${pct(fr.fill7, 0)} ${L('flip.ofVolume')}"` : ''}>${fr ? `${fr.week} ${L('flip.pcs')}<div class="sub">${pct(fr.fill7, 0)}</div>` : '-'}</td>${volCell(r)}`;
      }
      return `<tr style="${good && !ok ? 'opacity:.55' : ''}">${body}${actions(r)}</tr>`;
    }).join('') : `<tr><td colspan="${cols}" class="empty">${isWatch ? (Object.keys(watch.all()).length ? `${L('flip.youWatchClickScanWatchlist', { watch: Object.keys(watch.all()).length })}: ${Object.keys(watch.all()).slice(0, 8).map(esc).join(', ')}${Object.keys(watch.all()).length > 8 ? '…' : ''}` : L('flip.addItemsToTheWatchlist')) : esc(empty)}</td></tr>`}</tbody></table>`;
}

/**
 * The items of the chosen category inside the price range, from Steam's new market search, page by page.
 * The search lists item groups: an item without variants (a case, a capsule) is its own row with its real cheapest
 * listing and number of listings (`quote`); a skin's row stands for all its wears, StatTrak and souvenir, so one
 * QueryListingsForItem per group (kept for 3 h) tells which of them have listings in the price range, and those come
 * as candidates with `verify`: their own order book says the real price and count (inRange).
 * fn(candidate, { pos, total }) is awaited for every match; returning false stops the walk.
 * Returns 'end' (whole list walked), 'stop' (fn said so), 'cancel', or 'stall': Steam stopped answering in the
 * middle of the list. Steam does that under load, an empty page with total_count 0 that looks exactly like the end
 * of the list, so an empty page before the known total is asked for again (after 5, 15, 30, 60 s) instead of trusted.
 */
async function eachCandidate({ cats, nameOk, q, min, max, minListings, fresh }, fn, info = {}) {
  const meta = itemMeta;
  const types = cats.map((c) => c.replace(/^tag_/, ''));
  const query = String(q || '').replace(/\|/g, ' ').replace(/\s+/g, ' ').trim(); // a "|" makes the search find nothing
  // Steam's price filter is a little loose (asked from 60 zł, it gave a 59,38 zł listing): asked a bit wider, the
  // exact range is checked on every item
  const price = { eCurrency: steam.wallet().currency, ...(min > 0 ? { unMin: Math.floor(min * 0.95) } : {}), ...(Number.isFinite(max) ? { unMax: Math.ceil(max * 1.05) } : {}) };
  const range = `${price.unMin ?? ''}-${price.unMax ?? ''}`;
  // a page of the list is reused for a few minutes (Ustawienia → pamięć danych rynku), never an empty one
  const fetchPage = (at) => disk.cached(`qs|730|${types.join(',')}|${query}|${range}|${at}`, fresh ? 0 : disk.ttl(),
    () => steam.marketSearchPage({ appid: 730, start: at, strQuery: query, ...(types.length ? { filters: { Type: types } } : {}), price }, steam.uiLanguage()), (x) => x?.results?.length > 0);
  const variantsOf = (r) => disk.cached(`qv|${r.group}|${range}`, fresh ? 0 : 3 * 3600000,
    async () => {
      const d = await steam.listingsForItem({ appid: 730, strItemName: r.group, filters: {}, accessoryFilters: {}, propertyFilters: {}, start: 0, price });
      // no answer isn't "no variants": not kept, the group is asked again next time
      if (!d) throw new Error('no answer');
      return groupVariants(r.hash_name, d);
    }, (x) => Array.isArray(x));
  const walked = new Set();
  let ahead = null; // the next page, already on its way on its own lane while this page's items are being checked
  const WAIT = [5, 15, 30, 60];
  let total = Infinity, start = 0, empties = 0;
  const give = async (c, pos) => {
    if (walked.has(c.hash) || (nameOk && !nameOk(c.hash))) return null;
    walked.add(c.hash);
    if (task.cancelled) return 'cancel';
    info.pos = pos;
    return (await fn(c, { pos, total })) === false ? 'stop' : null;
  };
  while (start < total) {
    if (task.cancelled) return 'cancel';
    if (info.stop?.()) return 'stop';
    const got = ahead?.at === start ? ahead.p : fetchPage(start);
    ahead = null;
    const d = await got;
    const res = d?.results || [];
    if (d?.total_count > 0) total = d.total_count; // an empty answer says 0, keep the last real total
    info.pos = start; info.total = total === Infinity ? null : total;
    if (!res.length) {
      if (start === 0 && empties >= 1) return 'end'; // really nothing matches the search
      if (empties >= WAIT.length) return 'stall';
      const secs = WAIT[empties++];
      if (start > 0) ui.log(L('flip.scannerSteamReturnedAnEmpty', { start, secs, total: info.total ? L('flip.of2', { total: info.total }) : '' }), 'warn');
      for (let i = 0; i < secs && !task.cancelled && !info.stop?.(); i++) await sleep(1000);
      continue;
    }
    empties = 0;
    if (info.readAhead && start + res.length < total) {
      ahead = { at: start + res.length, p: fetchPage(start + res.length) };
      ahead.p.catch(() => {}); // a failure is handled when the walk gets to that page
    }
    for (let i = 0; i < res.length; i++) {
      const r = res[i], pos = start + i + 1;
      const look = { name: r.name, icon: r.asset_description?.icon_url, color: r.asset_description?.name_color, appid: 730 };
      let end = null;
      if (!r.group) {
        // one item: the row is its real cheapest listing and number of listings
        if (!(r.sell_price >= min && r.sell_price <= max && r.sell_listings >= minListings)) continue;
        if (!meta.get(r.hash_name)) meta.set(r.hash_name, look);
        end = await give({ hash: r.hash_name, appid: 730, quote: { low: r.sell_price, sell: r.sell_listings } }, pos);
      } else {
        if (task.cancelled) return 'cancel';
        const vs = await variantsOf(r).catch((e) => { if (e.status === 429) throw e; return []; });
        for (const h of vs) {
          if (!meta.get(h)) meta.set(h, { ...look, name: h });
          end = await give({ hash: h, appid: 730, quote: null, verify: true }, pos);
          if (end) break;
        }
      }
      if (end) return end;
    }
    start += res.length; // Steam may hand out smaller pages than asked for
    info.pos = start;
  }
  return task.cancelled ? 'cancel' : 'end';
}
/** a skin variant's own order book against the scan's price range and minimum number of listings */
const inRange = (h, { min, max, minListings }) => !!h && h.lowestSell >= min && h.lowestSell <= max && (h.sellCount || 0) >= minListings;

const quick = new Map(); // hash -> { at, max }: best-case flip ROI from the order book alone (see flipCeiling)
const FRESH = 30 * 60000; // a full check from this session is reused for half an hour
// Rejected items remembered across page loads (GM storage), so the next scan doesn't ask Steam about them again:
//  k 'q' , the order book left no room for a flip (best case `max`): 12 h, while max is still under your Min. ROI
//  k 'no', fully checked and rejected with Min. ROI `r` / Min. sprzedaży `v`: 3 h, while your settings aren't looser
// Hits and "risky" items are never remembered, they are always checked again.
// Past those times a reject still holds while the market search shows the item as it was when it was rejected
// (`quote`: same cheapest listing, about as many listings, see quoteUnchanged): up to 3 days for an order-book
// reject, a day for a full check. Its best buy order can move unseen, hence the limit.
const SEEN_KEY = 'flipSeen';
const HOUR = 3600000, SEEN_KEEP = 72 * HOUR;
const seenValid = (e, quote = null) => {
  if (!e) return false;
  if (e.k === 'x') return Date.now() - e.at < 24 * HOUR; // no order book: a variant that isn't on the market
  const q = e.k === 'q';
  if (q ? e.max > 0 && e.max >= settings.minRoi : !(settings.minRoi >= e.r && settings.minVolume >= e.v)) return false;
  const age = Date.now() - e.at;
  return age < (q ? 12 : 3) * HOUR || (age < (q ? SEEN_KEEP : 24 * HOUR) && quoteUnchanged(e.quote, quote));
};
function loadSeen() {
  const all = store.get(SEEN_KEY, {});
  for (const k of Object.keys(all)) if (Date.now() - all[k].at > SEEN_KEEP) delete all[k];
  return all;
}
const saveSeen = (all) => store.set(SEEN_KEY, all);
let scanning = false;
let findState = null; // progress of the "search until found" flip scan (shown above the table)

// Results survive a page reload for half an hour (GM storage): the rows on the scanner list and the watched ones,
// without the order-book graphs and the raw history stats. Rows older than FRESH are dropped on load. A new scan
// reuses the restored rows exactly like the ones checked in this session, so nothing is asked from Steam twice.
const ROWS_KEY = 'flipRows';
const slimRow = (r) => ({ ...r, st: undefined, h: r.h ? Object.fromEntries(Object.entries(r.h).filter(([, v]) => v == null || typeof v !== 'object')) : r.h });
let saveTimer = 0;
function saveRows(now = false) {
  clearTimeout(saveTimer);
  const run = () => {
    const rows = [...results.values()].filter((r) => Date.now() - r.at < FRESH && (scanSet.has(r.hash) || watch.get(r.hash))).slice(-300).map(slimRow);
    const fd = findState;
    store.set(ROWS_KEY, {
      v: 1, set: [...scanSet].filter((h) => results.has(h)), rows,
      // a scan cut off by the reload is shown as stopped; Infinity doesn't survive JSON
      find: fd ? { ...fd, want: fd.want === Infinity ? null : fd.want, state: fd.state === 'run' ? 'cancel' : fd.state, walk: { pos: fd.walk?.pos, total: fd.walk?.total } } : null,
    });
  };
  if (now) run(); else saveTimer = setTimeout(run, 3000);
}
function loadRows() {
  const s = store.get(ROWS_KEY, null);
  if (!s || s.v !== 1 || !Array.isArray(s.rows)) return false;
  const rows = s.rows.filter((r) => r && r.hash && Date.now() - r.at < FRESH);
  if (!rows.length) { store.del(ROWS_KEY); return false; }
  for (const r of rows) if (!results.has(r.hash)) results.set(r.hash, r);
  scanSet = new Set((s.set || []).filter((h) => results.has(h)));
  findState = s.find && scanSet.size ? { ...s.find, want: s.find.want ?? Infinity, walk: s.find.walk || {} } : null;
  return true;
}
// "these numbers are from 20:34", shown once the oldest row on the list is more than a minute old
const ageNote = (rows) => {
  const oldest = rows.length ? Math.min(...rows.map((r) => r.at)) : 0;
  if (!oldest || scanning || Date.now() - oldest < 60000) return '';
  const hm = (t) => new Date(t).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  return `<span class="sub">${L('flip.resultsFromIKeepThem', { oldest: hm(oldest), oldest2: hm(oldest + FRESH) })}</span><br>`;
};
async function scan() {
  if (scanning) return;
  scanning = true;
  const releaseClock = keepTime(); // started on the click: the scan keeps its pace when you switch to another tab
  await Promise.race([syncMax(), sleep(8000)]); // fresh balance for the "do" field; never holds the scan up for long
  $('#s-cat-pop').hidden = true;
  const filters = {
    ...catFilters(catPick),
    q: $('#s-q').value.trim(),
    min: parsePrice($('#s-min').value) || 0,
    max: parsePrice($('#s-max').value) || Infinity,
    minListings: +$('#s-list').value || 0,
    // flip scan with "korzystaj z zapamiętanych danych" unticked: everything is asked from Steam again
    fresh: goalNow() === 'flip' && !$('#s-skip').checked,
  };
  scanning = true;
  task = token();
  setStop(true);
  try {
    if (goalNow() === 'flip') await scanFind(filters);
    else {
      const n = Math.max(1, Math.min(300, +$('#s-n').value || 40));
      ui.log(L('flip.scannerDownloadingTheListOf'));
      // a new scan starts from an empty list, the previous one (e.g. another category) doesn't hang around
      findState = null;
      scanSet = new Set();
      renderScan();
      const list = [];
      const end = await eachCandidate(filters, async (c) => {
        if (hidden.get(c.hash)) return true;
        if (c.verify && !inRange(await prices.hist(c.appid, c.hash, 5 * 60000).catch(() => null), filters)) return true; // a skin variant outside the range
        list.push(c);
        return list.length < n;
      });
      if (end === 'stall') ui.log(L('flip.scannerSteamStoppedReturningThe'), 'warn');
      if (end === 'cancel') ui.log(L('flip.scannerStopped'), 'warn');
      else {
        findState = null;
        scanSet = new Set(list.map((c) => c.hash));
        ui.log(L('flip.scannerCheckingItemsInThe', { list: list.length, min: Math.max(1, Math.ceil(list.length / 60)) }));
        renderScan();
        await runMetrics(list, '#s-table', false);
        renderScan();
        ui.log(L('flip.scannerFinished'), 'ok');
      }
    }
  } catch (e) {
    ui.log(L('flip.scanner') + e.message, 'err');
  }
  releaseClock();
  scanning = false;
  saveRows(true);
  ui.progress(0);
  setStop(false);
}

/**
 * Flip scan that doesn't give up after a fixed number of items: walks the popular list until `want` items get the
 * "✔ Flip możliwy" verdict, the list ends, you press Stop or Steam rate-limits us. Only the hits and the "risky"
 * near-hits are listed (thousands of rejected rows would be noise). Items checked in the last 30 min aren't
 * fetched again, so a scan that was stopped continues where it left off.
 */
async function scanFind(filters) {
  // empty field (or 0) = no target: keep going until Stop or the end of the list
  const raw = $('#s-find').value.trim();
  const want = +raw > 0 ? Math.floor(+raw) : Infinity;
  store.set('flipFind', want === Infinity ? '' : String(want));
  const of = want === Infinity ? '' : ` ${L('flip.of3')} ${want}`;
  const useSeen = $('#s-skip').checked;
  store.set('flipSkipSeen', useSeen);
  scanSet = new Set();
  const st = (findState = { want, checked: 0, found: 0, risky: 0, failed: 0, quick: 0, skipped: 0, state: 'run', walk: {} });
  st.walk.stop = () => st.found >= want;
  st.walk.readAhead = true;
  renderScan(); // also stores Min. ROI / Min. sprzedaży from the form (the verdict reads them)
  ui.log(want === Infinity ? L('flip.scannerSearchingForFlipPossible') : L('flip.scannerSearchingForFlipPossible2', { want }));
  const seen = loadSeen();
  let lastRender = 0, dirty = 0, limit = null;
  const draw = (force) => { if (force || Date.now() - lastRender > 1000) { lastRender = Date.now(); renderScan(); } };
  const remember = (hash, e) => { seen[hash] = { at: Date.now(), ...e }; if (++dirty >= 100) { dirty = 0; saveSeen(seen); } };
  const judge = (hash, row, quote = null) => {
    if (findState !== st) return; // the list was cleared while this item was still being checked
    st.checked++;
    const k = flipVerdict(row).k;
    if (k === 'ok') { st.found++; scanSet.add(hash); ui.log(L('flip.scannerFound', { hash, found: st.found, want: want === Infinity ? '' : '/' + want }), 'ok'); }
    else if (k === 'risk') { st.risky++; scanSet.add(hash); }
    if (k === 'ok' || k === 'risk') saveRows();
    else remember(hash, { k: 'no', r: settings.minRoi, v: settings.minVolume, quote });
    draw(k === 'ok');
  };
  // The order books (fast lane) are walked one after another; the price histories of the items that still have a
  // chance run next to them on their own lane, so the scan takes about as long as the slower lane, not the sum.
  const pending = new Set();
  let end = 'end';
  try {
    end = await eachCandidate(filters, async ({ hash, appid, quote, verify }, { pos, total }) => {
      if (limit) throw limit;
      if (st.found >= want) return false;
      ui.progress(pos, total);
      if (hidden.get(hash)) return true; // hidden with ✕: not shown, not checked
      try {
        const row = results.get(hash);
        if (useSeen && row && row.fr && Date.now() - row.at < FRESH) { judge(hash, row, quote); return st.found < want; }
        if (useSeen && seenValid(seen[hash], quote)) { st.checked++; st.skipped++; draw(); return true; }
        // a skin variant: its own order book first. Outside the price range it isn't a candidate at all; without a
        // book it may not exist (a wear × quality pair the facets suggested), remembered for a day
        let hv = null;
        if (verify) {
          hv = await prices.hist(appid, hash, useSeen ? 5 * 60000 : 0).catch((e) => { if (e.status === 429) throw e; return null; });
          if (!hv) { remember(hash, { k: 'x' }); return true; }
          if (!inRange(hv, filters)) return true;
          quote = { low: hv.lowestSell, sell: hv.sellCount };
        }
        // the order book alone already tells when no flip can pass → no price-history request at all
        let q = useSeen ? quick.get(hash) : null;
        if (!q || Date.now() - q.at > FRESH) {
          const h0 = hv || await prices.hist(appid, hash, useSeen ? 5 * 60000 : 0);
          q = { at: Date.now(), max: flipCeiling({ buyGraph: h0.buyGraph, sellGraph: h0.sellGraph, net, depth: flipDepth(h0.sellCount) }) };
          quick.set(hash, q);
        }
        if (!(q.max != null && q.max > 0 && q.max >= settings.minRoi)) {
          st.checked++; st.quick++;
          remember(hash, { k: 'q', max: q.max ?? -1, quote });
          draw();
          return true;
        }
        while (pending.size >= 6) await Promise.race(pending);
        const p = (async () => {
          const [h, hist] = await Promise.all([
            prices.hist(appid, hash, 5 * 60000),
            steam.priceHistory(appid, hash, { force: !useSeen }).catch((e) => { if (e.status === 429) throw e; return null; }),
          ]);
          const r = metricsRow(hash, appid, h, null, hist ? historyStats(hist) : null, hist);
          results.set(hash, r);
          judge(hash, r, quote);
        })().catch((e) => { if (e.status === 429) limit = e; else { st.checked++; st.failed++; } }).finally(() => pending.delete(p));
        pending.add(p);
      } catch (e) {
        if (e.status === 429) throw e;
        st.checked++; st.failed++;
      }
      return st.found < want;
    }, st.walk);
  } catch (e) {
    await Promise.all(pending);
    saveSeen(seen);
    if (e.status !== 429) { st.state = 'error'; renderScan(); throw e; }
    end = 'limit';
  }
  await Promise.all(pending);
  if (limit) end = 'limit';
  saveSeen(seen);
  st.state = end;
  const where = st.walk.total ? L('flip.steamsListForThisCategory', { pos: st.walk.pos, total: st.walk.total }) : '';
  renderScan();
  const sum = L('flip.checkedFound', { checked: st.checked, found: st.found, of });
  if (end === 'stop') ui.log(L('flip.scannerFinished2', { sum }), 'ok');
  else if (end === 'end') ui.log(L('flip.scannerEndOfTheList', { sum, where }), st.found ? 'ok' : 'warn');
  else if (end === 'stall') ui.log(L('flip.scannerSteamStoppedReturningThe2', { sum, where }), 'warn');
  else if (end === 'limit') ui.log(L('flip.scannerSteamIsLimitingRequests', { sum }), 'warn');
  else ui.log(L('flip.scannerStoppedScanResumesWhere', { sum }), want === Infinity ? 'ok' : 'warn');
}


// ---------------------------------------------------------------- research export
// Order book + full price history of a fixed sample of items (+ whatever you scanned / watch), saved to a file.
// Read-only requests through the normal rate-limited lanes; used to back-test strategies offline.
/** the items listed in the open view (scanner / watchlist table, or the analysed item); a fixed sample when it's empty */
async function exportResearch(root = el) {
  if (scanning) return;
  const shown = [...new Set([...root.querySelectorAll('section[data-s]:not([hidden]) [data-an], section[data-s]:not([hidden]) #f-out [data-w]')].map((b) => b.dataset.an || b.dataset.w).filter(Boolean))];
  const list = (shown.length ? shown : [...new Set(RESEARCH_ITEMS)]).map((hash) => ({ hash, appid: 730 }));
  await research.exportResearch(list, shown.length ? L('flip.shownOnTheListRight') : L('flip.fromTheFixedSampleOf'), { onBusy: setStop });
}

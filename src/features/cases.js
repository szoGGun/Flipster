// "Skrzynie" tab: is it worth opening a case? Expected value of one opening vs case + key price.
// Data: the case list (and each case's price) from the new market search; a case's contents and float ranges from
// the game files (casedb); every variant's price from its order book, the only per-variant price the new market has
// (its search merges a skin's wears). That's ~10 books a skin, so a case is computed when you open it, not all at
// once, and the prices are kept 6 h, shared by the cases with the same knives. Odds are Valve's published case odds.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import * as disk from '../core/cache.js';
import {token} from '../core/jobs.js';
import {esc, pct, timeAgo, keepTime, wearOf} from '../core/util.js';
import {isWeaponCase, baseName} from '../core/analysis.js';
import {keyPriceNow, keyPriceReady} from './history.js';
import {dropQuantile, runPercentiles, runChance} from '../core/openings.js';
import * as casedb from './casedb.js';
import {ownedCount} from './inventory.js';
import {L} from '../core/i18n.js';

// Valve's published odds (per opening)
const ODDS = {mil: 0.7992, res: 0.1598, cla: 0.032, cov: 0.0064, gold: 0.0026};
const TIER_NAME = {mil: L('cases.milSpecBlue'), res: L('cases.restrictedPurple'), cla: L('cases.classifiedPink'), cov: L('cases.covertRed'), gold: L('cases.knifeGloves')};
const TIER_COLOR = {mil: '4b69ff', res: '8847ff', cla: 'd32ce6', cov: 'eb4b4b', gold: 'caab05'};
// typical wear split for a skin with the full 0-1 float range; renormalised over the wears that exist on the market
const WEAR_P = {'Factory New': 0.03, 'Minimal Wear': 0.24, 'Field-Tested': 0.33, 'Well-Worn': 0.24, 'Battle-Scarred': 0.16};
const ST_P = 0.1;
// capsules: the same rarity ladder without the knife tier, the weapon-case weights, renormalised over the rarities a
// capsule has (data sites list e.g. 80,68 / 16,10 / 3,22% for one without gold, exactly that); no key needed
const CAP_W = {mil: 79.92, res: 15.98, cla: 3.2, cov: 0.64};
const CAP_NAME = {mil: L('cases.highGradeNormal'), res: L('cases.remarkableHoloGlitterEmbroidered'), cla: 'Exotic (foil / holo)', cov: L('cases.extraordinaryGold')};
const kindSel = () => el?.querySelector('#k-kind')?.value || 'case';
const TTL = 6 * 3600000; // case list (case prices)
const LIST_V = 3; // 3: prices in the wallet currency (the old search's USD and its rate are gone); older lists are loaded again
const EV_TTL = 6 * 3600000; // a computed case and the prices behind it are reused this long, also after Stop or a reload
const RESULT_V = 5; // 5: + the value at the buy orders, the typical drop and a run of RUN_N openings; older ones show "!"
const RUN_N = 10; // openings in the "what a run of openings brings" line

const cache = store.bucket('caseEV2'); // case hash -> result
let el, task = null, list = []; // [{hash, name, icon, price (wallet currency), listings, set, kind}]
const sort = ui.sorter('res'); // the average result of one opening (EV − cost): the smallest loss first
const allGold = new Set(); // cases whose whole knife/glove list is expanded
let open = null; // hash of the expanded case

// ---------------------------------------------------------------- Steam data
/** collection name candidates for a case: "Operation Bravo Case" → "The Bravo Collection" */
const SPECIAL = {'CS:GO Weapon Case': 'The Arms Deal Collection', 'CS:GO Weapon Case 2': 'The Arms Deal 2 Collection', 'CS:GO Weapon Case 3': 'The Arms Deal 3 Collection', 'Revolver Case': 'The Revolver Case Collection'};
function setNames(caseName) {
  if (SPECIAL[caseName]) return [SPECIAL[caseName]];
  const base = caseName.replace(/\s+(Weapon\s+)?Case$/i, '');
  return [...new Set([base, base.replace(/^Operation\s+/i, '')])].map((b) => `The ${b} Collection`);
}

let setTags = null; // localized collection name (lowercase) -> tag
async function loadSetTags() {
  if (setTags) return setTags;
  const saved = store.get('caseSetTags', null);
  if (saved && Date.now() - saved.at < 7 * 86400000) return (setTags = new Map(saved.tags));
  const d = await steam.schedule('market', () => steam.getJSON(`${steam.ORIGIN}/market/appfilters/730?l=english`));
  const tags = Object.entries(d.facets?.['730_ItemSet']?.tags || {}).map(([k, v]) => [String(v.localized_name).toLowerCase(), k]);
  store.set('caseSetTags', {at: Date.now(), tags});
  return (setTags = new Map(tags));
}

/** every container on the market from the new search: 100 a request, prices in the wallet currency */
async function loadCases() {
  const res = [];
  for (let start = 0, total = Infinity; start < total && start < 2000;) {
    const d = await steam.marketSearchPage({appid: 730, start, filters: {Type: ['CSGO_Type_WeaponCase']}});
    if (!d.results.length) break;
    total = d.total_count;
    res.push(...d.results);
    start += d.results.length;
  }
  if (!res.length) throw new Error(L('cases.noCaseList'));
  // the collection tag is only needed for a case the game files don't know
  const tags = await loadSetTags().catch(() => new Map());
  const db = await casedb.load().catch(() => null);
  list = res.filter((r) => isWeaponCase(r.hash_name) || db?.caps?.[r.hash_name]).map((r) => {
    const cap = !!db?.caps?.[r.hash_name] && !isWeaponCase(r.hash_name);
    const set = cap ? null : setNames(r.hash_name).map((n) => tags.get(n.toLowerCase())).find(Boolean) || null;
    return {hash: r.hash_name, name: r.name, icon: r.asset_description?.icon_url, color: r.asset_description?.name_color, price: r.sell_price, listings: r.sell_listings, set, kind: cap ? 'capsule' : 'case'};
  });
  store.set('caseList', {at: Date.now(), v: LIST_V, list});
}

// ---------------------------------------------------------------- expected value
// rarity from the item colour (same in every Steam language); knives/gloves have ★ in the market hash name
const COLOR_TIER = {'4b69ff': 'mil', '8847ff': 'res', 'd32ce6': 'cla', 'eb4b4b': 'cov'};
const tierOf = (hash = '', color = '', type = '') => (/★/.test(hash) || /★/.test(type) ? 'gold' : COLOR_TIER[String(color).toLowerCase()]
  || (/Covert/i.test(type) ? 'cov' : /Classified/i.test(type) ? 'cla' : /Restricted/i.test(type) ? 'res' : /Mil-Spec/i.test(type) ? 'mil' : null));
const parseHash = (h) => ({st: /StatTrak™/.test(h), wear: wearOf(h), base: baseName(h).trim()});
const net = (p) => steam.receivedFromBuyer(p);
/**
 * What one opening is worth from its outcomes [{p, value, hash}] at a cost: the expected value, the chance a drop is
 * worth the cost, P(drop worth ≥ x) for x from ¼ to 4 × the cost (so the chance follows the key / case price and
 * "mam już skrzynię" without recomputing the case) and the best drop.
 */
function openingOdds(outcomes, cost) {
  const pAtLeast = (x) => outcomes.filter((o) => o.value >= x).reduce((q, o) => q + o.p, 0);
  const tail = [];
  for (let i = 0; i <= 32; i++) {const x = Math.round(cost * 16 ** (i / 32 - 0.5)); tail.push([x, Math.round(pAtLeast(x) * 1e5) / 1e5]);}
  const top = outcomes.reduce((b, o) => (!b || o.value > b.value ? o : b), null);
  return {
    pOk: pAtLeast(cost), tail, best: top ? {hash: top.hash, value: top.value} : null,
    // sold right away to the best buy order instead of listed (a variant nobody bids on brings nothing right away)
    evBid: outcomes.reduce((s, o) => s + o.p * (o.bid || 0), 0),
    median: dropQuantile(outcomes, 0.5), // the drop of a typical opening: half of them bring less
    run: runPercentiles(outcomes, RUN_N), // what RUN_N openings bring together, percentiles 0-100
  };
}

// prices cached across cases (knife/glove pools are shared by many cases) and across runs
const qCache = store.bucket('caseQ');
let priceAt = 0; // when the oldest price behind the case being computed was read: the age its result shows
// "Policz wszystkie" starts from fresh prices: nothing read before its click counts (0 = the usual 6 h)
let freshSince = 0;
async function cachedQ(key, load) {
  const hit = qCache.get(key);
  if (hit && Date.now() - hit.at < EV_TTL && hit.at >= freshSince) {priceAt = Math.min(priceAt, hit.at); return hit.res;}
  const res = await load();
  qCache.set(key, {at: Date.now(), res});
  return res;
}
/** an item's cheapest listing and number of listings from its order book, kept with the case prices; low 0 = not on the market */
// (book2: + the best buy order, the value of selling right away; the order book has it, no extra request)
const bookOf = (h) => cachedQ(`book2|${h}`, async () => {
  try {const x = await prices.hist(730, h, freshSince ? Date.now() - freshSince : 10 * 60000); return {low: x.lowestSell || 0, n: x.sellCount || 0, bid: x.highestBuy || 0};} catch (e) {if (e.status === 429) throw e; return {low: 0, n: 0, bid: 0};}
});
/** progress of the case being computed: "Revolution Case: 45 of 170 prices" */
let step = {name: '', i: 0, n: 0};
let batch = ''; // " (3/40)" while "Policz wszystkie" runs
const tick = () => {step.i++; ui.progress(step.i, step.n); const b = el?.querySelector('#k-info'); if (b && task) b.textContent = L('cases.computingPrices', {name: step.name + batch, i: step.i, n: step.n});};
/** the market names of a skin's variants: its wears (from the float range) × normal / StatTrak, ★ for the rare drops */
function variantNames(s) {
  const gold = s.tier === 'gold';
  if (gold && !s.base.includes('|')) return [`★ ${s.base}`, `★ StatTrak™ ${s.base}`]; // vanilla knife: no wear
  const wears = s.range ? Object.keys(casedb.wearProbs(s.range)) : Object.keys(WEAR_P);
  const st = !/Gloves|Hand Wraps/.test(s.base); // gloves have no StatTrak
  return wears.flatMap((w) => [`${gold ? '★ ' : ''}${s.base} (${w})`, ...(st ? [`${gold ? '★ StatTrak™ ' : 'StatTrak™ '}${s.base} (${w})`] : [])]);
}
/** value of one skin (wear-weighted by its float range, net) for normal / StatTrak variants */
function skinValue(variants, st, range) {
  const v = variants.filter((x) => x.st === st && x.price > 0);
  if (!v.length) return null;
  const bidOf = (x) => (x.bid > 0 ? net(x.bid) : 0);
  if (v.length === 1 && !v[0].wear) return {ev: net(v[0].price), outcomes: [{p: 1, value: net(v[0].price), bid: bidOf(v[0]), hash: v[0].hash}]};
  const wp = range ? casedb.wearProbs(range) : WEAR_P;
  const w = v.map((x) => ({...x, w: wp[x.wear] || 0})).filter((x) => x.w > 0);
  const sum = w.reduce((s, x) => s + x.w, 0);
  if (!sum) return null;
  const outcomes = w.map((x) => ({p: x.w / sum, value: net(x.price), bid: bidOf(x), hash: x.hash}));
  return {ev: outcomes.reduce((s, o) => s + o.p * o.value, 0), outcomes};
}

async function computeCapsule(c, def) {
  priceAt = Date.now();
  const pre = def.kind === 'Patch' ? 'Patch | ' : 'Sticker | ';
  // prices: each sticker's order book (the search merges a sticker's Holo / Foil / Gold versions)
  const found = new Map();
  step = {name: c.name, i: 0, n: def.items.length};
  for (const [n] of def.items) {
    if (task?.cancelled) break;
    const b = await bookOf(pre + n);
    tick();
    if (b.low > 0) found.set(pre + n, b);
  }
  const present = [...new Set(def.items.map(([, t]) => t))];
  const W = present.reduce((s, t) => s + CAP_W[t], 0);
  const odds = Object.fromEntries(present.map((t) => [t, CAP_W[t] / W]));
  const tiers = {}, outcomes = [];
  for (const t of present) {
    const per = [];
    let unpriced = 0;
    for (const [n] of def.items.filter(([, tt]) => tt === t)) {
      const b = found.get(pre + n);
      if (!b?.low) {unpriced++; continue;}
      const v = net(b.low);
      per.push({base: n, color: null, ev: v, bid: b.bid > 0 ? net(b.bid) : 0, n: {ev: v}, t: null, hash: pre + n});
    }
    if (!per.length) continue;
    for (const s of per) outcomes.push({p: odds[t] / per.length, value: s.ev, bid: s.bid, hash: s.hash, tier: t});
    tiers[t] = {p: odds[t], unpriced, skins: per.sort((a, b) => b.ev - a.ev).map((x) => ({base: x.base, color: x.color, ev: x.ev, n: x.n, t: null})), ev: per.reduce((s, x) => s + x.ev, 0) / per.length};
  }
  if (!Object.keys(tiers).length) throw new Error(L('cases.couldntFindStickerPricesFor'));
  const casePrice = c.price;
  const cost = casePrice;
  const covered = Object.keys(tiers).reduce((s, k) => s + odds[k], 0);
  const evv = Object.entries(tiers).reduce((s, [k, x]) => s + odds[k] * x.ev, 0);
  const r = {hash: c.hash, at: priceAt, v: RESULT_V, kind: 'capsule', exact: true, casePrice, keyCost: 0, cost, ev: evv, roi: cost ? evv / cost - 1 : null, ...openingOdds(outcomes, cost), covered, odds, tiers, nItems: def.items.length};
  cache.set(c.hash, r);
  return r;
}

async function computeCase(c, keyCost) {
  priceAt = Date.now();
  const db = await casedb.load().catch((e) => {ui.log(L('cases.cases') + e.message, 'warn'); return null;});
  const def = db?.cases[c.hash];
  if (!def && !c.set) throw new Error(L('cases.caseContentsNotFound'));
  const strip = (n) => n.replace(/^★\s*/, '');
  let skinList; // [{base, tier, range}]
  if (def) {
    skinList = [...def.items.map(([n, t]) => ({base: strip(n), tier: t, range: db.floats[n]})), ...def.rare.map((n) => ({base: strip(n), tier: 'gold', range: db.floats[n]}))];
  } else {
    // a case the game files don't know: its collection's skins from the search (one row a skin, rarity by colour)
    const rows = await cachedQ(`set|${c.set}`, async () => {
      const out = [];
      for (let start = 0, total = Infinity; start < total && start < 500;) {
        const d = await steam.marketSearchPage({appid: 730, start, filters: {ItemSet: [c.set]}});
        if (!d.results.length) break;
        total = d.total_count;
        out.push(...d.results.map((r) => ({hash: r.hash_name, color: r.asset_description?.name_color, type: r.asset_description?.type})));
        start += d.results.length;
      }
      return out;
    });
    const seen = new Map();
    for (const r of rows) {const t = tierOf(r.hash, r.color, r.type), {base} = parseHash(r.hash.replace(/^Souvenir /, '')); if (t && !/case$/i.test(base) && !seen.has(base)) seen.set(base, t);}
    skinList = [...seen].map(([base, tier]) => ({base, tier, range: null}));
  }
  // prices: every variant's order book
  const variantsOf = new Map(); // base name (no ★/StatTrak/wear) -> variants
  const names = skinList.map((s) => [s, variantNames(s)]);
  step = {name: c.name, i: 0, n: names.reduce((q, [, v]) => q + v.length, 0)};
  for (const [s, vs] of names) {
    const arr = [];
    for (const h of vs) {
      if (task?.cancelled) break;
      const b = await bookOf(h);
      tick();
      if (b.low > 0) {const {st, wear} = parseHash(h); arr.push({hash: h, st, wear, price: b.low, bid: b.bid || 0, listings: b.n});}
    }
    variantsOf.set(s.base, arr);
  }
  if (task?.cancelled) throw new Error(L('cases.stopped'));
  const colorOf = new Map();
  const tiers = {};
  const outcomes = [];
  for (const [tier, p] of Object.entries(ODDS)) {
    const ss = skinList.filter((s) => s.tier === tier);
    if (!ss.length) continue;
    const per = [];
    let unpriced = 0;
    for (const s of ss) {
      const vars = variantsOf.get(s.base) || [];
      const n = skinValue(vars, false, s.range), t = skinValue(vars, true, s.range);
      if (!n && !t) {unpriced++; continue;}
      const stShare = !t ? 0 : !n ? 1 : ST_P;
      const ev = (n ? n.ev * (1 - stShare) : 0) + (t ? t.ev * stShare : 0);
      per.push({...s, color: colorOf.get(s.base), ev, n, t, stShare});
    }
    if (!per.length) continue;
    for (const s of per) {
      const ps = p / per.length;
      for (const o of s.n?.outcomes || []) outcomes.push({p: ps * (1 - s.stShare) * o.p, value: o.value, bid: o.bid, hash: o.hash, tier});
      for (const o of s.t?.outcomes || []) outcomes.push({p: ps * s.stShare * o.p, value: o.value, bid: o.bid, hash: o.hash, tier});
    }
    tiers[tier] = {p, unpriced, skins: per.sort((a, b) => b.ev - a.ev).map((x) => ({base: x.base, color: x.color, ev: x.ev, n: x.n && {ev: x.n.ev}, t: x.t && {ev: x.t.ev}})), ev: per.reduce((s, x) => s + x.ev, 0) / per.length};
  }
  if (!Object.keys(tiers).length) throw new Error(L('cases.contentsNotRecognisedSearchResults', {found: skinList.length}));
  const casePrice = c.price;
  const cost = casePrice + keyCost;
  const covered = Object.keys(tiers).reduce((s, k) => s + ODDS[k], 0);
  const ev = Object.entries(tiers).reduce((s, [k, t]) => s + ODDS[k] * t.ev, 0);
  const r = {hash: c.hash, at: priceAt, v: RESULT_V, exact: !!def, casePrice, keyCost, cost, ev, roi: cost ? ev / cost - 1 : null, ...openingOdds(outcomes, cost), covered, tiers, nItems: skinList.length};
  cache.set(c.hash, r);
  return r;
}

// ---------------------------------------------------------------- key price
function keyCost() {
  // (not the search's price rate: logged in, the search can answer in your currency, and 2.49 "USD" became 2,49 zł)
  const k = keyPriceNow();
  return {price: k?.price ?? null, src: k?.at ? L('cases.likeYourLastKey', {t: new Date(k.at).toLocaleDateString()}) : L('cases.249UsdAtThe')};
}

// ---------------------------------------------------------------- UI
export function mount(root) {
  el = root;
  const saved = store.get('caseList', null);
  if (saved?.v === LIST_V) list = saved.list || []; // older lists have USD prices
  root.innerHTML = `
    <div class="bar">
      <button class="b g" data-a="scan">⟳ ${L('cases.recalculateCases')}</button>
      <button class="b" data-a="all" title="${L('cases.computeAllTip')}">${L('cases.computeAll')}</button>
      <button class="b" data-a="stop" hidden>■ Stop</button>
      <select id="k-kind" title="${L('cases.whatToShowAndRecalculate')}"><option value="case">${L('cases.cases2')}</option><option value="cap">${L('cases.stickerCapsules')}</option><option value="all">${L('cases.casesAndCapsules')}</option></select>
      <label class="tgl" title="${L('cases.skipsCasesAndCapsulesWith')}"><input type="checkbox" id="k-liq" checked><span class="tr"></span>${L('cases.hideRarelySold100Listings')}</label>
      <label class="tgl" title="${L('cases.countEveryCaseAndCapsule')}"><input type="checkbox" id="k-ownall" ${store.get('caseOwnAll', false) ? 'checked' : ''}><span class="tr"></span>${L('cases.iAlreadyHaveThemAll')}</label>
      <span class="sp"></span><span class="sub" id="k-info"></span>
    </div>
    <div class="cards" id="k-cards"></div>
    <details class="note"><summary>${L('cases.howIsThisCalculated')}</summary>${L('cases.evIsTheAverageValue')}</details>
    <table id="k-tbl"><thead><tr>
      <th data-sort="name">${L('cases.case')}</th><th data-sort="res" title="${L('cases.theAverageResultOfOne')}">${L('cases.lossPerOpening')}</th><th data-sort="cost">${L('cases.openingCost')}</th><th data-sort="ev">EV</th>
      <th data-sort="pOk">${L('cases.chanceToBreakEven')}</th><th data-sort="best">${L('cases.bestDrop')}</th><th data-sort="case">${L('cases.casePrice')}</th><th data-sort="listings">${L('cases.listings')}</th><th></th>
    </tr></thead><tbody></tbody></table>`;
  root.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (th) {sort.click(th.dataset.sort); render(); return;}
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'scan') return scan();
    if (a === 'all') return computeAll();
    if (a === 'stop') return task?.cancel();
    if (a === 'more') {const h = e.target.closest('button').dataset.hash; allGold.has(h) ? allGold.delete(h) : allGold.add(h); return render();}
    if (a === 'one') return scan([e.target.closest('button').dataset.hash]);
    const tr = e.target.closest('tr[data-hash]');
    if (tr && !e.target.closest('a, button, label, input')) {
      const h = tr.dataset.hash, r = cache.get(h);
      open = open === h ? null : h;
      render();
      // a case is computed when you open it (its prices take a minute the first time)
      if (open === h && !task && (!r || r.v !== RESULT_V || Date.now() - r.at > EV_TTL)) scan([h]);
    }
  });
  store.del('caseKeyManual');
  // prices older than their 6 h are never read again (and the order books saved before v5 sit under another key)
  {const all = qCache.all(), lim = Date.now() - EV_TTL; let n = 0; for (const k of Object.keys(all)) if (!(all[k]?.at > lim)) {delete all[k]; n++;} if (n) qCache.replace(all);}
  recalcKey();
  keyPriceReady().then(() => {recalcKey(); render();}).catch(() => {}); // saved results get the key at the real rate
  root.querySelector('#k-liq').onchange = render;
  root.querySelector('#k-kind').value = store.get('caseKind', 'case');
  root.querySelector('#k-kind').onchange = (e) => {store.set('caseKind', e.target.value); render();};
  root.querySelector('#k-ownall').onchange = (e) => {
    store.set('caseOwnAll', e.target.checked);
    store.set('caseOwned', {}); // the global switch sets every case; per-case ticks from now on override it again
    render();
  };
  root.addEventListener('change', (e) => {
    const h = e.target.dataset.own;
    if (h == null) return;
    store.set('caseOwned', {...store.get('caseOwned', {}), [h]: e.target.checked}); // your tick beats the inventory
    render();
  });
  render();
}

export function show() {render();}

/** key or case price changed → costs/ROI change, EV (drop values) stays */
function recalcKey() {
  const k = keyCost().price;
  let changed = false;
  for (const c of list) {
    const r = cache.get(c.hash);
    if (!r) continue;
    if (c.price > 0) r.casePrice = c.price; // case price from the fresher case list
    r.keyCost = r.kind === 'capsule' ? 0 : k ?? r.keyCost; r.cost = r.casePrice + r.keyCost; r.roi = r.cost ? r.ev / r.cost - 1 : null;
    changed = true;
  }
  if (changed) cache.replace(cache.all()); // saved once: each save writes every computed case
}

/**
 * only: the cases to compute (opening one, its ⟳ button); without it the button: the case list and its prices again.
 * The whole list at once would be thousands of order books, so a case's contents are computed when you open it.
 */
async function scan(only) {
  if (task) return;
  task = token();
  const releaseClock = keepTime(); // the calculation keeps its pace when you switch to another tab
  el.querySelector('[data-a="stop"]').hidden = false;
  try {
    const savedList = store.get('caseList', {});
    if (!only || !list.length || list.some((c) => !c.kind) || savedList.v !== LIST_V || Date.now() - (savedList.at || 0) > TTL) {
      ui.log(L('cases.casesLoadingTheCaseList'));
      await loadCases();
      recalcKey();
      render();
      if (!only) ui.log(L('cases.listRefreshed', {n: list.length}), 'ok');
    }
    if (only) {
      await keyPriceReady();
      const k = keyCost();
      const db = await casedb.load().catch(() => null);
      const todo = list.filter((c) => only.includes(c.hash) && (c.kind === 'capsule' ? db?.caps?.[c.hash] : c.set || db?.cases[c.hash]));
      if (!todo.length) throw new Error(L('cases.caseContentsNotFound'));
      if (k.price == null && todo.some((c) => c.kind !== 'capsule')) throw new Error(L('cases.noUsdRate'));
      for (const c of todo) {
        if (task.cancelled) break;
        ui.log(L('cases.computingCase', {name: c.name, price: steam.fmt(k.price), src: k.src}));
        batch = todo.length > 1 ? ` (${todo.indexOf(c) + 1}/${todo.length})` : '';
        try {await (c.kind === 'capsule' ? computeCapsule(c, db.caps[c.hash]) : computeCase(c, k.price));} catch (e) {
          ui.log(L('cases.cases4', {name: c.name, message: e.message}), 'warn');
          if (e.status === 429) {ui.log(L('cases.rateLimitedStop'), 'warn'); break;} // the next cases would only add to it
        }
        render();
      }
      if (!task.cancelled) ui.log(L('cases.casesDone'), 'ok');
    }
  } catch (e) {
    ui.log(L('cases.cases') + e.message, 'err');
  }
  releaseClock();
  ui.progress(0);
  batch = '';
  task = null;
  el.querySelector('[data-a="stop"]').hidden = true;
  render();
}

/** cost of one opening: the case's price (or, if you own it, what selling it would bring) + the key; EV − cost = result */
/** you have this case: your tick on it, else "mam je wszystkie", else whether it's in the inventory (Ekwipunek tab) */
function owns(hash) {
  const t = store.get('caseOwned', {})[hash];
  if (t != null) return t; // your tick on this case
  return store.get('caseOwnAll', false) || (ownedCount(hash) || 0) > 0; // "mam je wszystkie", else the inventory
}
function costOf(r) {return (owns(r.hash) ? net(r.casePrice) : r.casePrice) + r.keyCost;}
const resOf = (r) => r.ev - costOf(r);
/** under the EV: the same sold right away to the buy orders, and the typical drop (results from before v5 have neither) */
function evSub(r) {
  const parts = [];
  if (r.evBid != null) parts.push(`<span title="${esc(L('cases.atBidsTip'))}">${L('cases.atBids', {v: steam.fmt(Math.round(r.evBid))})}</span>`);
  if (r.median != null) parts.push(`<span title="${esc(L('cases.typicalTip'))}">${L('cases.typical', {v: steam.fmt(Math.round(r.median))})}</span>`);
  return parts.length ? `<div class="sub">${parts.join(' · ')}</div>` : '';
}
/** what RUN_N openings bring at today's cost: half the time at most…, 9 times in 10 at most…, the chance to come out ahead */
function runLine(r) {
  if (!r.run) return '';
  const cost = costOf(r) * RUN_N, q = (i) => steam.fmt(Math.round(r.run[i])), plus = runChance(r.run, cost);
  return `<div class="sub" style="margin:4px 0 8px;color:#c6d4df" title="${esc(L('cases.runTip', {n: RUN_N}))}">${L('cases.runLine', {n: RUN_N, cost: steam.fmt(Math.round(cost)), p50: q(50), p90: q(90), plus: plus < 0.01 ? '<1%' : pct(plus, 0)})}</div>`;
}

/** chance that one drop is worth at least the current cost (from the saved tail; older results: as computed then) */
function pOkOf(r) {
  const c = costOf(r), t = r.tail;
  if (!t?.length || c < t[0][0] || c > t[t.length - 1][0]) return r.pOk;
  for (let i = 1; i < t.length; i++) if (c <= t[i][0]) {const [x0, p0] = t[i - 1], [x1, p1] = t[i]; return x1 === x0 ? p1 : p0 + ((p1 - p0) * (c - x0)) / (x1 - x0);}
  return r.pOk;
}

/** the cases the table shows with the current switches (kind, rarely sold hidden) */
const shownCases = () => {
  const liq = el.querySelector('#k-liq').checked, kind = kindSel();
  return list.filter((c) => (kind === 'all' || (kind === 'cap') === (c.kind === 'capsule')) && (!liq || c.listings >= 100));
};
/**
 * "Policz wszystkie": every case on screen again, from prices fetched now (Stop and a 429 end it). A price fetched
 * during the run is used by the next cases too: the knife and glove pools are shared by many of them.
 */
async function computeAll() {
  if (task) return;
  const todo = shownCases();
  if (!todo.length) return;
  if (!(await ui.ask(L('cases.computeAll'), L('cases.computeAllAsk', {n: todo.length}), {ok: L('cases.computeAllOk')}))) return;
  freshSince = Date.now();
  try {await scan(todo.map((c) => c.hash));} finally {freshSince = 0;}
}

function render() {
  if (!el) return;
  const k = keyCost();
  const rows = shownCases().map((c) => ({c, r: cache.get(c.hash)}));
  const done = rows.filter((x) => x.r);
  el.querySelector('#k-info').textContent = task ? el.querySelector('#k-info').textContent
    : list.length ? L('cases.casesCalculatedKey', {done: done.length, rows: rows.length, price: steam.fmt(k.price), src: k.src, done2: done.length ? L('cases.dataFrom', {done: timeAgo(Math.min(...done.map((x) => x.r.at)))}) : ''}) : L('cases.clickRecalculateCases');
  const leastZl = [...done].sort((a, b) => resOf(b.r) - resOf(a.r))[0];
  const leastPct = [...done].sort((a, b) => b.r.ev / costOf(b.r) - a.r.ev / costOf(a.r))[0];
  const safest = [...done].sort((a, b) => pOkOf(b.r) - pOkOf(a.r))[0];
  const lossVal = (r) => {const v = resOf(r); return `${v >= 0 ? '+' : '−'}${steam.fmt(Math.round(Math.abs(v)))}`;};
  const lossCls = (r) => (resOf(r) >= 0 ? 'pos' : 'neg');
  const nameLine = (x) => `<div style="color:#fff;font-size:13px;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${esc(x.c.name)}">${esc(x.c.name)}</div>`;
  el.querySelector('#k-cards').innerHTML = done.length ? `
    <div class="card" style="border-color:var(--acc);grid-column:span 2" title="${L('cases.whatOneOpeningOfThis')}"><div class="k">${L('cases.smallestLossPerOpening')}</div><div class="v ${lossCls(leastZl.r)}" style="font-size:26px;font-weight:700">${lossVal(leastZl.r)}</div>${nameLine(leastZl)}<div class="sub">${L('cases.openingCost2')} ${steam.fmt(costOf(leastZl.r))} · ${L('cases.returnsOnAverage')} ${pct(leastZl.r.ev / costOf(leastZl.r), 0)}</div></div>
    <div class="card" title="${L('cases.thisCaseReturnsTheBiggest')}"><div class="k">${L('cases.returnsTheMost')}</div><div class="v">${pct(leastPct.r.ev / costOf(leastPct.r), 0)}</div>${nameLine(leastPct)}<div class="sub"><span class="${lossCls(leastPct.r)}">${lossVal(leastPct.r)}</span> ${L('cases.perOpeningCost')} ${steam.fmt(costOf(leastPct.r))}</div></div>
    <div class="card" title="${L('cases.howOftenADropIs')}"><div class="k">${L('cases.bestChanceToBreakEven')}</div><div class="v">${pct(pOkOf(safest.r), 1)}</div>${nameLine(safest)}<div class="sub">${L('cases.ofOpeningsGiveADrop')} ≥ ${steam.fmt(costOf(safest.r))}</div></div>` : '';
  const sorted = sort.apply(rows, {
    name: (x) => x.c.name, case: (x) => x.r?.casePrice ?? x.c.price, cost: (x) => (x.r ? costOf(x.r) : null), ev: (x) => x.r?.ev, res: (x) => (x.r ? resOf(x.r) : null),
    pOk: (x) => (x.r ? pOkOf(x.r) : null), best: (x) => x.r?.best?.value, listings: (x) => x.c.listings,
  });
  el.querySelector('#k-tbl tbody').innerHTML = sorted.map(({c, r}) => {
    const main = `<tr data-hash="${esc(c.hash)}" style="cursor:pointer">
      <td>${ui.itemCell({hash: c.hash, name: c.name, icon: c.icon, color: c.color, appid: 730, sub: c.set || c.kind === 'capsule' || r ? '' : L('cases.collectionNotRecognised')})}</td>
      <td class="${r ? (resOf(r) >= 0 ? 'pos' : 'neg') : ''}">${r ? `<b style="font-size:15px">${resOf(r) >= 0 ? '+' : '−'}${steam.fmt(Math.round(Math.abs(resOf(r))))}</b><div class="sub">${L('cases.returns')} ${pct(r.ev / costOf(r), 0)} ${L('cases.ofTheCost')}</div>` : '<span class="sub">…</span>'}</td>
      <td>${r ? `${steam.fmt(costOf(r))}<div class="sub">${r.kind === 'capsule' ? (owns(c.hash) ? L('cases.capsuleAfterTheFeeNo') : L('cases.noKey')) : owns(c.hash) ? L('cases.keyCaseAfterTheFee', {keyCost: steam.fmt(r.keyCost)}) : L('cases.key', {keyCost: steam.fmt(r.keyCost)})}</div><label class="sub" style="display:inline-flex;gap:4px;align-items:center;cursor:pointer;margin-top:2px" title="${L('cases.youHaveThisCaseSo')}"><input type="checkbox" data-own="${esc(c.hash)}" ${owns(c.hash) ? 'checked' : ''}> ${L('cases.iHaveIt')}${ownedCount(c.hash) ? ` (${ownedCount(c.hash)} ${L('cases.inInventory')})` : ''}</label>` : ''}</td>
      <td>${r ? steam.fmt(Math.round(r.ev)) + (r.covered < 0.999 || r.v !== RESULT_V ? ` <span class="warn" title="${r.v !== RESULT_V ? L('cases.calculatedTheOldWayClick') : L('cases.noPricesForSomeRarities', {covered: pct(1 - r.covered, 2)})}">!</span>` : '') + evSub(r) : ''}</td>
      <td>${r ? pct(pOkOf(r), 1) : ''}</td>
      <td>${r?.best ? `<span class="sub">${esc(r.best.hash)}</span><div>${steam.fmt(r.best.value)}</div>` : ''}</td>
      <td>${r ? steam.fmt(r.casePrice) : c.price > 0 ? steam.fmt(c.price) : ''}</td>
      <td>${c.listings ?? ''}</td>
      <td style="text-align:right;width:1%">${(!r || r.v !== RESULT_V) ? `<button class="b" data-a="one" data-hash="${esc(c.hash)}" title="${L('cases.calculateOnlyThisCase')}" style="white-space:nowrap">⟳ ${L('cases.calculate')}</button>` : ''}</td></tr>`;
    if (open !== c.hash || !r) return main;
    const det = Object.entries(r.tiers).map(([t, x]) => `
      <div style="margin:6px 0 2px"><b style="color:#${TIER_COLOR[t]}">${(r.kind === 'capsule' ? CAP_NAME : TIER_NAME)[t]}</b> <span class="sub">${L('cases.chance')} ${pct((r.odds || ODDS)[t], 2)} · ${L('cases.average')} ${steam.fmt(Math.round(x.ev))} · ${L('cases.shareOfEv')} ${steam.fmt(Math.round((r.odds || ODDS)[t] * x.ev))}</span></div>
      ${x.skins.slice(0, t === 'gold' && !allGold.has(c.hash) ? 12 : 999).map((s) => `<span class="tag" style="margin:2px" title="${esc(r.kind === 'capsule' ? L('cases.youGetAfterSelling', {ev: steam.fmt(Math.round(s.ev))}) : L('cases.normalStattrakAfterTheFee', {n: s.n ? steam.fmt(Math.round(s.n.ev)) : '-', t: s.t ? steam.fmt(Math.round(s.t.ev)) : '-'}))}"><span style="color:#${esc(t === 'gold' ? TIER_COLOR.gold : s.color || TIER_COLOR[t])}">${esc(s.base)}</span> ${steam.fmt(Math.round(s.ev))}</span>`).join('')}${t === 'gold' && x.skins.length > 12 ? ` <button class="b" data-a="more" data-hash="${esc(c.hash)}" style="padding:2px 8px">${allGold.has(c.hash) ? L('cases.collapse') : L('cases.more', {skins: x.skins.length - 12})}</button>` : ''}`).join('');
    return main + `<tr><td colspan="9" style="background:rgba(0,0,0,.15)">${runLine(r)}${det}</td></tr>`;
  }).join('') || L('cases.clickRecalculateCasesCalculatingAll');
}

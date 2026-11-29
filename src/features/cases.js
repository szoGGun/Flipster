// "Skrzynie" tab: is it worth opening a case? Expected value of one opening vs case + key price.
// Data: market search by collection (ItemSet tag) gives every skin of the case with its rarity (asset type)
// and lowest price, including the knife/glove pool. Odds are Valve's published case odds.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import * as disk from '../core/cache.js';
import { token } from '../core/jobs.js';
import { esc, pct, timeAgo, keepTime } from '../core/util.js';
import { searchRate, isWeaponCase } from '../core/analysis.js';
import { keyPriceNow, keyPriceReady } from './history.js';
import * as casedb from './casedb.js';
import { ownedCount } from './inventory.js';
import { L } from '../core/i18n.js';

// Valve's published odds (per opening)
const ODDS = { mil: 0.7992, res: 0.1598, cla: 0.032, cov: 0.0064, gold: 0.0026 };
const TIER_NAME = { mil: L('cases.milSpecBlue'), res: L('cases.restrictedPurple'), cla: L('cases.classifiedPink'), cov: L('cases.covertRed'), gold: L('cases.knifeGloves') };
const TIER_COLOR = { mil: '4b69ff', res: '8847ff', cla: 'd32ce6', cov: 'eb4b4b', gold: 'caab05' };
// typical wear split for a skin with the full 0-1 float range; renormalised over the wears that exist on the market
const WEAR_P = { 'Factory New': 0.03, 'Minimal Wear': 0.24, 'Field-Tested': 0.33, 'Well-Worn': 0.24, 'Battle-Scarred': 0.16 };
const ST_P = 0.1;
// capsules: the same rarity ladder without the knife tier, the weapon-case weights, renormalised over the rarities a
// capsule has (data sites list e.g. 80,68 / 16,10 / 3,22% for one without gold, exactly that); no key needed
const CAP_W = { mil: 79.92, res: 15.98, cla: 3.2, cov: 0.64 };
const CAP_NAME = { mil: L('cases.highGradeNormal'), res: L('cases.remarkableHoloGlitterEmbroidered'), cla: 'Exotic (foil / holo)', cov: L('cases.extraordinaryGold') };
const kindSel = () => el?.querySelector('#k-kind')?.value || 'case';
const TTL = 6 * 3600000; // case list (case prices)
const LIST_V = 2; // a saved list from before CS:GO Weapon Case 2 and 3 were recognised is loaded again
const EV_TTL = 6 * 3600000; // a computed case and the prices behind it are reused this long, also after Stop or a reload

const cache = store.bucket('caseEV2'); // case hash -> result
let el, task = null, list = []; // [{hash, name, icon, priceUsd, listings, set}]
const sort = ui.sorter('res'); // the average result of one opening (EV − cost): the smallest loss first
let fullScan = false; // a full recalculation is running → show only the cases already computed
const allGold = new Set(); // cases whose whole knife/glove list is expanded
let open = null; // hash of the expanded case

// ---------------------------------------------------------------- Steam data
// search pages are reused for a few minutes (Ustawienia → pamięć danych rynku), empty answers never
const search = (params) => disk.cached(`q|/market/search/render/?norender=1&appid=730&l=english&${params}`, disk.ttl(), () => steam.schedule('search', async () => {
  const r = await fetch(`${steam.ORIGIN}/market/search/render/?norender=1&appid=730&l=english&${params}`, { credentials: 'include' });
  if (r.status === 429) throw new steam.HttpError(429, L('cases.steamTooManyRequests429'));
  if (r.status === 404) throw new steam.HttpError(404, L('steam.oldSearchGone')); // switched off with the new market
  if (!r.ok) throw new steam.HttpError(r.status);
  return disk.slimSearch(await r.json());
}), (d) => d?.results?.length > 0);
async function searchAll(params, max = 600) {
  const out = [];
  for (let start = 0; start < max; ) {
    const d = await search(`${params}&start=${start}&count=100`);
    const res = d.results || [];
    out.push(...res);
    if (!res.length || out.length >= (d.total_count || 0)) break;
    start += res.length;
  }
  return out;
}

/** collection name candidates for a case: "Operation Bravo Case" → "The Bravo Collection" */
const SPECIAL = { 'CS:GO Weapon Case': 'The Arms Deal Collection', 'CS:GO Weapon Case 2': 'The Arms Deal 2 Collection', 'CS:GO Weapon Case 3': 'The Arms Deal 3 Collection', 'Revolver Case': 'The Revolver Case Collection' };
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
  const d = await steam.schedule('market', () => fetch(`${steam.ORIGIN}/market/appfilters/730?l=english`, { credentials: 'include' }).then((r) => r.json()));
  const tags = Object.entries(d.facets?.['730_ItemSet']?.tags || {}).map(([k, v]) => [String(v.localized_name).toLowerCase(), k]);
  store.set('caseSetTags', { at: Date.now(), tags });
  return (setTags = new Map(tags));
}

/**
 * USD (search prices) → wallet currency: the median of local ÷ search price over the 3 most popular cases. One item
 * alone carries the noise of two prices read at different moments, and the rate moves every price except the key's.
 */
let usdRate = null;
async function refreshRate(cases) {
  const rs = [];
  for (const c of cases.filter((x) => x.priceUsd > 0).slice(0, 3)) {
    const local = (await prices.steamPrice(730, c.hash).catch(() => null))?.lowest;
    if (local) rs.push(local / c.priceUsd);
  }
  if (rs.length) usdRate = rs.sort((a, b) => a - b)[Math.floor(rs.length / 2)];
  return usdRate;
}

const CASES_QUERY = 'category_730_Type%5B%5D=tag_CSGO_Type_WeaponCase&sort_column=popular&sort_dir=desc';
/**
 * The list of containers from the new search: 100 a request instead of 10 (they have no wears, which it would merge).
 * One page of the old search gives the rate its prices are read at, as the skins of a case still come from there.
 * → { res, rate }, or null when it isn't available: then the old way.
 */
async function quickCaseList() {
  try {
    const out = [];
    let total = Infinity;
    for (let start = 0; start < total && start < 1000;) {
      const d = await steam.marketSearchPage({ appid: 730, start, filters: { Type: ['CSGO_Type_WeaponCase'] } });
      if (!d.results.length) return null;
      total = d.total_count;
      out.push(...d.results);
      start += d.results.length;
    }
    const old = await search(`${CASES_QUERY}&start=0&count=100`);
    const rate = searchRate(out, old?.results);
    return rate ? { rate, res: out.map((r) => ({ ...r, name: r.hash_name, sell_price: r.sell_price / rate })) } : null;
  } catch (e) {
    console.warn('[Flipster] quick case list failed, using the old search', e);
    return null;
  }
}

async function loadCases() {
  const quick = await quickCaseList();
  const res = quick ? quick.res : await searchAll(CASES_QUERY, 1000);
  const tags = await loadSetTags();
  const db = await casedb.load().catch(() => null);
  list = res.filter((r) => isWeaponCase(r.hash_name) || db?.caps?.[r.hash_name]).map((r) => {
    const cap = !!db?.caps?.[r.hash_name] && !isWeaponCase(r.hash_name);
    const set = cap ? null : setNames(r.hash_name).map((n) => tags.get(n.toLowerCase())).find(Boolean) || null;
    return { hash: r.hash_name, name: r.name, icon: r.asset_description?.icon_url, color: r.asset_description?.name_color, priceUsd: r.sell_price, listings: r.sell_listings, set, kind: cap ? 'capsule' : 'case' };
  });
  if (quick) usdRate = quick.rate;
  else await refreshRate(list);
  store.set('caseList', { at: Date.now(), v: LIST_V, list, usdRate });
}

// ---------------------------------------------------------------- expected value
// rarity from the item colour (same in every Steam language); knives/gloves have ★ in the market hash name
const COLOR_TIER = { '4b69ff': 'mil', '8847ff': 'res', 'd32ce6': 'cla', 'eb4b4b': 'cov' };
const tierOf = (hash = '', color = '', type = '') => (/★/.test(hash) || /★/.test(type) ? 'gold' : COLOR_TIER[String(color).toLowerCase()]
  || (/Covert/i.test(type) ? 'cov' : /Classified/i.test(type) ? 'cla' : /Restricted/i.test(type) ? 'res' : /Mil-Spec/i.test(type) ? 'mil' : null));
const parseHash = (h) => {
  const st = /StatTrak™/.test(h);
  const wear = h.match(/\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)\s*$/)?.[1] || null;
  const base = h.replace(/^(★\s*)?(StatTrak™\s*)?/, '').replace(/\s*\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)\s*$/, '').trim();
  return { st, wear, base };
};
const net = (p) => steam.receivedFromBuyer(p);

// prices cached across cases (knife/glove pools are shared by many cases) and across runs
const qCache = store.bucket('caseQ');
let priceAt = 0; // when the oldest price behind the case being computed was read: the age its result shows
async function cachedQ(key, load) {
  const hit = qCache.get(key);
  if (hit && Date.now() - hit.at < EV_TTL) { priceAt = Math.min(priceAt, hit.at); return hit.res; }
  const res = await load();
  qCache.set(key, { at: Date.now(), res });
  return res;
}
const searchCached = (params, max) => cachedQ(params, async () => (await searchAll(params, max)).map((r) => ({ hash_name: r.hash_name, sell_price: r.sell_price, sell_listings: r.sell_listings, asset_description: { name_color: r.asset_description?.name_color, icon_url: r.asset_description?.icon_url, type: r.asset_description?.type } })));
/** value of one skin (wear-weighted by its float range, net) for normal / StatTrak variants */
function skinValue(variants, st, range) {
  const v = variants.filter((x) => x.st === st && x.price > 0);
  if (!v.length) return null;
  if (v.length === 1 && !v[0].wear) return { ev: net(v[0].price), outcomes: [{ p: 1, value: net(v[0].price), hash: v[0].hash }] };
  const wp = range ? casedb.wearProbs(range) : WEAR_P;
  const w = v.map((x) => ({ ...x, w: wp[x.wear] || 0 })).filter((x) => x.w > 0);
  const sum = w.reduce((s, x) => s + x.w, 0);
  if (!sum) return null;
  const outcomes = w.map((x) => ({ p: x.w / sum, value: net(x.price), hash: x.hash }));
  return { ev: outcomes.reduce((s, o) => s + o.p * o.value, 0), outcomes };
}

/** "a | Budapest 2025", "b (Holo) | Budapest 2025" → "Budapest 2025" (one search for the whole event), else null */
function commonEvent(names) {
  const ev = names.map((n) => (n.includes(' | ') ? n.slice(n.lastIndexOf(' | ') + 3) : null));
  return ev[0] && ev.every((x) => x === ev[0]) ? ev[0] : null;
}

async function computeCapsule(c, def) {
  const rate = usdRate || store.get('caseList', {}).usdRate;
  if (!rate) throw new Error(L('cases.noUsdRate'));
  priceAt = Date.now();
  const pre = def.kind === 'Patch' ? 'Patch | ' : 'Sticker | ';
  const found = new Map(def.items.map(([n]) => [pre + n, null]));
  // prices: one search for the event's stickers (shared by its capsules), then exact searches for what it missed
  const ev = commonEvent(def.items.map(([n]) => n));
  if (ev) {
    const res = await searchCached(`category_730_Type%5B%5D=${def.kind === 'Patch' ? 'tag_CSGO_Tool_Patch' : 'tag_CSGO_Tool_Sticker'}&query=${encodeURIComponent(ev)}&search_descriptions=0&sort_column=name&sort_dir=asc`, 2000);
    for (const r of res) if (found.has(r.hash_name)) found.set(r.hash_name, r);
  }
  for (const [h, v] of found) {
    if (v || task?.cancelled) continue;
    const r = (await searchCached(`query=${encodeURIComponent(h)}&search_descriptions=0`, 10)).find((x) => x.hash_name === h);
    if (r) found.set(h, r);
  }
  const present = [...new Set(def.items.map(([, t]) => t))];
  const W = present.reduce((s, t) => s + CAP_W[t], 0);
  const odds = Object.fromEntries(present.map((t) => [t, CAP_W[t] / W]));
  const tiers = {}, outcomes = [];
  for (const t of present) {
    const per = [];
    let unpriced = 0;
    for (const [n] of def.items.filter(([, tt]) => tt === t)) {
      const r = found.get(pre + n);
      const price = r?.sell_price > 0 ? Math.round(r.sell_price * rate) : 0;
      if (!price) { unpriced++; continue; }
      const v = net(price);
      per.push({ base: n, color: r.asset_description?.name_color, ev: v, n: { ev: v }, t: null, hash: pre + n });
    }
    if (!per.length) continue;
    for (const s of per) outcomes.push({ p: odds[t] / per.length, value: s.ev, hash: s.hash, tier: t });
    tiers[t] = { p: odds[t], unpriced, skins: per.sort((a, b) => b.ev - a.ev).map((x) => ({ base: x.base, color: x.color, ev: x.ev, n: x.n, t: null })), ev: per.reduce((s, x) => s + x.ev, 0) / per.length };
  }
  if (!Object.keys(tiers).length) throw new Error(L('cases.couldntFindStickerPricesFor'));
  const casePrice = Math.round(c.priceUsd * rate);
  const cost = casePrice;
  const covered = Object.keys(tiers).reduce((s, k) => s + odds[k], 0);
  const evv = Object.entries(tiers).reduce((s, [k, x]) => s + odds[k] * x.ev, 0);
  const pOk = outcomes.filter((o) => o.value >= cost).reduce((s, o) => s + o.p, 0);
  const tail = [];
  for (let i = 0; i <= 32; i++) { const x = Math.round(cost * 16 ** (i / 32 - 0.5)); tail.push([x, Math.round(outcomes.filter((o) => o.value >= x).reduce((q, o) => q + o.p, 0) * 1e5) / 1e5]); }
  const top = [...outcomes].sort((a, b) => b.value - a.value)[0];
  const r = { hash: c.hash, at: priceAt, v: 4, kind: 'capsule', exact: true, casePrice, keyCost: 0, cost, ev: evv, roi: cost ? evv / cost - 1 : null, pOk, tail, covered, odds, tiers, best: top ? { hash: top.hash, value: top.value } : null, nItems: def.items.length };
  cache.set(c.hash, r);
  return r;
}

async function computeCase(c, keyCost) {
  const rate = usdRate || store.get('caseList', {}).usdRate;
  if (!rate) throw new Error(L('cases.noUsdRate'));
  priceAt = Date.now();
  const db = await casedb.load().catch((e) => { ui.log(L('cases.cases') + e.message, 'warn'); return null; });
  const def = db?.cases[c.hash];
  if (!def && !c.set) throw new Error(L('cases.caseContentsNotFound'));
  // prices: the case's collection (all its skins, often the knives too) …
  const found = c.set ? await searchCached(`category_730_ItemSet%5B%5D=tag_${c.set}`, 1500) : [];
  const variantsOf = new Map(); // base name (no ★/StatTrak/wear) -> variants
  const tierFromMarket = new Map();
  const iconOf = new Map(), colorOf = new Map();
  const add = (r) => {
    if (/souvenir/i.test(r.hash_name)) return;
    const { st, wear, base } = parseHash(r.hash_name);
    const arr = variantsOf.get(base) || variantsOf.set(base, []).get(base);
    if (arr.some((x) => x.hash === r.hash_name)) return;
    arr.push({ hash: r.hash_name, st, wear, price: r.sell_price > 0 ? Math.round(r.sell_price * rate) : 0, listings: r.sell_listings });
    const t = tierOf(r.hash_name, r.asset_description?.name_color, r.asset_description?.type || '');
    if (t && !tierFromMarket.has(base)) tierFromMarket.set(base, t);
    if (!st && r.asset_description?.name_color && !colorOf.has(base)) colorOf.set(base, r.asset_description.name_color);
    if (!iconOf.has(base)) iconOf.set(base, r.asset_description?.icon_url);
  };
  found.forEach(add);
  // … plus the knife/glove pool searched by weapon ("Navaja Knife") when the collection search didn't include it
  let skinList; // [{base, tier, range}]
  if (def) {
    const strip = (n) => n.replace(/^★\s*/, '');
    const missingRare = def.rare.filter((n) => !variantsOf.has(strip(n)));
    // one search per exact skin ("Butterfly Knife | Lore" → its ≤10 wear/StatTrak variants = 1 request) instead of
    // the whole knife type (all ~15 finishes, most of them not in this case)
    for (const n of missingRare) {
      if (task?.cancelled) break;
      const base = strip(n);
      if (base.includes('|')) {
        (await searchCached(`query=${encodeURIComponent(base)}&search_descriptions=0`, 20)).filter((r) => r.hash_name.startsWith('★') && parseHash(r.hash_name).base === base).forEach(add);
      } else {
        // vanilla knife: no wear, a search would return every finish of that knife → two order books (the fast lane)
        for (const h of [`★ ${base}`, `★ StatTrak™ ${base}`]) {
          const b = await cachedQ(`book|${h}`, async () => { const x = await prices.hist(730, h, 0); return { low: x.lowestSell, n: x.sellCount }; }).catch(() => null);
          if (b?.low) add({ hash_name: h, sell_price: b.low / rate, sell_listings: b.n || 1, asset_description: {} });
        }
      }
    }
    skinList = [...def.items.map(([n, t]) => ({ base: strip(n), tier: t, range: db.floats[n] })), ...def.rare.map((n) => ({ base: strip(n), tier: 'gold', range: db.floats[n] }))];
  } else {
    skinList = [...variantsOf.keys()].filter((b) => tierFromMarket.get(b) && !/case$/i.test(b)).map((b) => ({ base: b, tier: tierFromMarket.get(b), range: null }));
  }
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
      if (!n && !t) { unpriced++; continue; }
      const stShare = !t ? 0 : !n ? 1 : ST_P;
      const ev = (n ? n.ev * (1 - stShare) : 0) + (t ? t.ev * stShare : 0);
      per.push({ ...s, color: colorOf.get(s.base), ev, n, t, stShare });
    }
    if (!per.length) continue;
    for (const s of per) {
      const ps = p / per.length;
      for (const o of s.n?.outcomes || []) outcomes.push({ p: ps * (1 - s.stShare) * o.p, value: o.value, hash: o.hash, tier });
      for (const o of s.t?.outcomes || []) outcomes.push({ p: ps * s.stShare * o.p, value: o.value, hash: o.hash, tier });
    }
    tiers[tier] = { p, unpriced, skins: per.sort((a, b) => b.ev - a.ev).map((x) => ({ base: x.base, color: x.color, ev: x.ev, n: x.n && { ev: x.n.ev }, t: x.t && { ev: x.t.ev } })), ev: per.reduce((s, x) => s + x.ev, 0) / per.length };
  }
  if (!Object.keys(tiers).length) throw new Error(L('cases.contentsNotRecognisedSearchResults', { found: found.length }));
  const casePrice = Math.round(c.priceUsd * rate);
  const cost = casePrice + keyCost;
  const covered = Object.keys(tiers).reduce((s, k) => s + ODDS[k], 0);
  const ev = Object.entries(tiers).reduce((s, [k, t]) => s + ODDS[k] * t.ev, 0);
  const pOk = outcomes.filter((o) => o.value >= cost).reduce((s, o) => s + o.p, 0);
  // P(drop worth ≥ x) for x from ¼ to 4 × today's cost, so the chance follows the key / case price and "mam już
  // skrzynię" without recomputing the case
  const tail = [];
  for (let i = 0; i <= 32; i++) { const x = Math.round(cost * 16 ** (i / 32 - 0.5)); tail.push([x, Math.round(outcomes.filter((o) => o.value >= x).reduce((q, o) => q + o.p, 0) * 1e5) / 1e5]); }
  const top = [...outcomes].sort((a, b) => b.value - a.value)[0];
  const r = { hash: c.hash, at: priceAt, v: 4, exact: !!def, casePrice, keyCost, cost, ev, roi: cost ? ev / cost - 1 : null, pOk, tail, covered, tiers, best: top ? { hash: top.hash, value: top.value } : null, nItems: found.length };
  cache.set(c.hash, r);
  return r;
}

// ---------------------------------------------------------------- key price
function keyCost() {
  // (not the search's price rate: logged in, the search can answer in your currency, and 2.49 "USD" became 2,49 zł)
  const k = keyPriceNow();
  return { price: k?.price ?? null, src: k?.at ? L('cases.likeYourLastKey', { t: new Date(k.at).toLocaleDateString() }) : L('cases.249UsdAtThe') };
}

// ---------------------------------------------------------------- UI
export function mount(root) {
  el = root;
  const saved = store.get('caseList', null);
  if (saved) { list = saved.list || []; usdRate = saved.usdRate || null; }
  root.innerHTML = `
    <div class="bar">
      <button class="b g" data-a="scan">⟳ ${L('cases.recalculateCases')}</button>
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
    if (th) { sort.click(th.dataset.sort); render(); return; }
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'scan') return scan();
    if (a === 'stop') return task?.cancel();
    if (a === 'more') { const h = e.target.closest('button').dataset.hash; allGold.has(h) ? allGold.delete(h) : allGold.add(h); return render(); }
    if (a === 'one') return scan([e.target.closest('button').dataset.hash]);
    const tr = e.target.closest('tr[data-hash]');
    if (tr && !e.target.closest('a, button, label, input')) { open = open === tr.dataset.hash ? null : tr.dataset.hash; render(); }
  });
  store.del('caseKeyManual');
  recalcKey();
  keyPriceReady().then(() => { recalcKey(); render(); }).catch(() => {}); // saved results get the key at the real rate
  root.querySelector('#k-liq').onchange = render;
  root.querySelector('#k-kind').value = store.get('caseKind', 'case');
  root.querySelector('#k-kind').onchange = (e) => { store.set('caseKind', e.target.value); render(); };
  root.querySelector('#k-ownall').onchange = (e) => {
    store.set('caseOwnAll', e.target.checked);
    store.set('caseOwned', {}); // the global switch sets every case; per-case ticks from now on override it again
    render();
  };
  root.addEventListener('change', (e) => {
    const h = e.target.dataset.own;
    if (h == null) return;
    store.set('caseOwned', { ...store.get('caseOwned', {}), [h]: e.target.checked }); // your tick beats the inventory
    render();
  });
  render();
}

export function show() { render(); }

/** key or case price changed → costs/ROI change, EV (drop values) stays */
function recalcKey() {
  const k = keyCost().price;
  const rate = usdRate || store.get('caseList', {}).usdRate;
  let changed = false;
  for (const c of list) {
    const r = cache.get(c.hash);
    if (!r) continue;
    if (rate && c.priceUsd > 0) r.casePrice = Math.round(c.priceUsd * rate); // case price from the fresher case list
    r.keyCost = r.kind === 'capsule' ? 0 : k ?? r.keyCost; r.cost = r.casePrice + r.keyCost; r.roi = r.cost ? r.ev / r.cost - 1 : null;
    changed = true;
  }
  if (changed) cache.replace(cache.all()); // saved once: each save writes every computed case
}

async function scan(only) {
  if (task) return;
  task = token();
  const releaseClock = keepTime(); // the calculation keeps its pace when you switch to another tab
  el.querySelector('[data-a="stop"]').hidden = false;
  try {
    const savedList = store.get('caseList', {});
    if (!list.length || list.some((c) => !c.kind) || savedList.v !== LIST_V || Date.now() - (savedList.at || 0) > TTL) {
      ui.log(L('cases.casesLoadingTheCaseList'));
      await loadCases();
      recalcKey();
    }
    await keyPriceReady();
    const k = keyCost();
    const db = await casedb.load().catch(() => null);
    const liq = el.querySelector('#k-liq').checked;
    // full recalculation: only what is older than EV_TTL is dropped and computed again, so Stop or a reload loses nothing
    fullScan = !only;
    // (before the cleanup below, which already asks which kind is being recalculated)
    const kind = kindSel();
    const want = (c) => kind === 'all' || (kind === 'cap') === (c.kind === 'capsule');
    if (!only) {
      const now = Date.now();
      cache.replace(Object.fromEntries(Object.entries(cache.all()).filter(([h, r]) => { const c = list.find((x) => x.hash === h); return c && (!want(c) || (r.v === 4 && now - r.at <= EV_TTL)); })));
      qCache.replace(Object.fromEntries(Object.entries(qCache.all()).filter(([, q]) => now - q.at < EV_TTL)));
      recalcKey();
      render();
    }
    const stale = (c) => { const r = cache.get(c.hash); return !r || r.v !== 4 || Date.now() - r.at > EV_TTL; };
    const todo = list.filter((c) => (only ? only.includes(c.hash) : want(c) && (!liq || c.listings >= 100) && stale(c)) && (c.kind === 'capsule' ? db?.caps?.[c.hash] : c.set || db?.cases[c.hash]));
    if (k.price == null && todo.some((c) => c.kind !== 'capsule')) throw new Error(L('cases.noUsdRate'));
    ui.log(L('cases.casesCalculatingKey', { todo: todo.length, price: steam.fmt(k.price), src: k.src, kind: kind === 'cap' ? L('cases.capsules') : kind === 'all' ? L('cases.casesAndCapsules2') : L('cases.cases3') }));
    let i = 0;
    const tStart = Date.now();
    for (const c of todo) {
      if (task.cancelled) break;
      ui.progress(i++, todo.length);
      const left = i > 1 ? Math.round(((Date.now() - tStart) / (i - 1)) * (todo.length - i + 1) / 60000) : null;
      el.querySelector('#k-info').textContent = L('cases.calculatingResultsShowUpAs', { name: c.name, i, todo: todo.length, left: left != null ? L('cases.aboutMinLeft', { left: left || '<1' }) : '' });
      try { await (c.kind === 'capsule' ? computeCapsule(c, db.caps[c.hash]) : computeCase(c, k.price)); } catch (e) { ui.log(L('cases.cases4', { name: c.name, message: e.message }), 'warn'); }
      render();
    }
    const miss = list.filter((c) => c.kind !== 'capsule' && !c.set && !db?.cases[c.hash]); // capsules need no collection; a case with known contents is computed anyway
    if (miss.length) console.warn('[Flipster] skrzynie bez rozpoznanej kolekcji (pominięte)', miss.map((c) => c.hash));
    ui.log(L('cases.casesDone'), 'ok');
  } catch (e) {
    ui.log(L('cases.cases') + e.message, 'err');
  }
  releaseClock();
  ui.progress(0);
  task = null;
  fullScan = false;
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
function costOf(r) { return (owns(r.hash) ? net(r.casePrice) : r.casePrice) + r.keyCost; }
const resOf = (r) => r.ev - costOf(r);
/** chance that one drop is worth at least the current cost (from the saved tail; older results: as computed then) */
function pOkOf(r) {
  const c = costOf(r), t = r.tail;
  if (!t?.length || c < t[0][0] || c > t[t.length - 1][0]) return r.pOk;
  for (let i = 1; i < t.length; i++) if (c <= t[i][0]) { const [x0, p0] = t[i - 1], [x1, p1] = t[i]; return x1 === x0 ? p1 : p0 + ((p1 - p0) * (c - x0)) / (x1 - x0); }
  return r.pOk;
}

function render() {
  if (!el) return;
  const liq = el.querySelector('#k-liq').checked;
  const k = keyCost();
  const kind = kindSel();
  const rows = list.filter((c) => (kind === 'all' || (kind === 'cap') === (c.kind === 'capsule')) && (!liq || c.listings >= 100)).map((c) => ({ c, r: cache.get(c.hash) })).filter((x) => x.r || !fullScan);
  const done = rows.filter((x) => x.r);
  el.querySelector('#k-info').textContent = task ? el.querySelector('#k-info').textContent
    : list.length ? L('cases.casesCalculatedKey', { done: done.length, rows: rows.length, price: steam.fmt(k.price), src: k.src, done2: done.length ? L('cases.dataFrom', { done: timeAgo(Math.min(...done.map((x) => x.r.at))) }) : '' }) : L('cases.clickRecalculateCases');
  const leastZl = [...done].sort((a, b) => resOf(b.r) - resOf(a.r))[0];
  const leastPct = [...done].sort((a, b) => b.r.ev / costOf(b.r) - a.r.ev / costOf(a.r))[0];
  const safest = [...done].sort((a, b) => pOkOf(b.r) - pOkOf(a.r))[0];
  const lossVal = (r) => { const v = resOf(r); return `${v >= 0 ? '+' : '−'}${steam.fmt(Math.round(Math.abs(v)))}`; };
  const lossCls = (r) => (resOf(r) >= 0 ? 'pos' : 'neg');
  const nameLine = (x) => `<div style="color:#fff;font-size:13px;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${esc(x.c.name)}">${esc(x.c.name)}</div>`;
  el.querySelector('#k-cards').innerHTML = done.length ? `
    <div class="card" style="border-color:var(--acc);grid-column:span 2" title="${L('cases.whatOneOpeningOfThis')}"><div class="k">${L('cases.smallestLossPerOpening')}</div><div class="v ${lossCls(leastZl.r)}" style="font-size:26px;font-weight:700">${lossVal(leastZl.r)}</div>${nameLine(leastZl)}<div class="sub">${L('cases.openingCost2')} ${steam.fmt(costOf(leastZl.r))} · ${L('cases.returnsOnAverage')} ${pct(leastZl.r.ev / costOf(leastZl.r), 0)}</div></div>
    <div class="card" title="${L('cases.thisCaseReturnsTheBiggest')}"><div class="k">${L('cases.returnsTheMost')}</div><div class="v">${pct(leastPct.r.ev / costOf(leastPct.r), 0)}</div>${nameLine(leastPct)}<div class="sub"><span class="${lossCls(leastPct.r)}">${lossVal(leastPct.r)}</span> ${L('cases.perOpeningCost')} ${steam.fmt(costOf(leastPct.r))}</div></div>
    <div class="card" title="${L('cases.howOftenADropIs')}"><div class="k">${L('cases.bestChanceToBreakEven')}</div><div class="v">${pct(pOkOf(safest.r), 1)}</div>${nameLine(safest)}<div class="sub">${L('cases.ofOpeningsGiveADrop')} ≥ ${steam.fmt(costOf(safest.r))}</div></div>` : '';
  const sorted = sort.apply(rows, {
    name: (x) => x.c.name, case: (x) => x.r?.casePrice ?? x.c.priceUsd, cost: (x) => (x.r ? costOf(x.r) : null), ev: (x) => x.r?.ev, res: (x) => (x.r ? resOf(x.r) : null),
    pOk: (x) => (x.r ? pOkOf(x.r) : null), best: (x) => x.r?.best?.value, listings: (x) => x.c.listings,
  });
  el.querySelector('#k-tbl tbody').innerHTML = sorted.map(({ c, r }) => {
    const main = `<tr data-hash="${esc(c.hash)}" style="cursor:pointer">
      <td>${ui.itemCell({ hash: c.hash, name: c.name, icon: c.icon, color: c.color, appid: 730, sub: c.set || c.kind === 'capsule' || r ? '' : L('cases.collectionNotRecognised') })}</td>
      <td class="${r ? (resOf(r) >= 0 ? 'pos' : 'neg') : ''}">${r ? `<b style="font-size:15px">${resOf(r) >= 0 ? '+' : '−'}${steam.fmt(Math.round(Math.abs(resOf(r))))}</b><div class="sub">${L('cases.returns')} ${pct(r.ev / costOf(r), 0)} ${L('cases.ofTheCost')}</div>` : '<span class="sub">…</span>'}</td>
      <td>${r ? `${steam.fmt(costOf(r))}<div class="sub">${r.kind === 'capsule' ? (owns(c.hash) ? L('cases.capsuleAfterTheFeeNo') : L('cases.noKey')) : owns(c.hash) ? L('cases.keyCaseAfterTheFee', { keyCost: steam.fmt(r.keyCost) }) : L('cases.key', { keyCost: steam.fmt(r.keyCost) })}</div><label class="sub" style="display:inline-flex;gap:4px;align-items:center;cursor:pointer;margin-top:2px" title="${L('cases.youHaveThisCaseSo')}"><input type="checkbox" data-own="${esc(c.hash)}" ${owns(c.hash) ? 'checked' : ''}> ${L('cases.iHaveIt')}${ownedCount(c.hash) ? ` (${ownedCount(c.hash)} ${L('cases.inInventory')})` : ''}</label>` : ''}</td>
      <td>${r ? steam.fmt(Math.round(r.ev)) + (r.covered < 0.999 || r.v !== 4 ? ` <span class="warn" title="${r.v !== 4 ? L('cases.calculatedTheOldWayClick') : L('cases.noPricesForSomeRarities', { covered: pct(1 - r.covered, 2) })}">!</span>` : '') : ''}</td>
      <td>${r ? pct(pOkOf(r), 1) : ''}</td>
      <td>${r?.best ? `<span class="sub">${esc(r.best.hash)}</span><div>${steam.fmt(r.best.value)}</div>` : ''}</td>
      <td>${r ? steam.fmt(r.casePrice) : ''}</td>
      <td>${c.listings ?? ''}</td>
      <td style="text-align:right;width:1%">${(!r || r.v !== 4) ? `<button class="b" data-a="one" data-hash="${esc(c.hash)}" title="${L('cases.calculateOnlyThisCase')}" style="white-space:nowrap">⟳ ${L('cases.calculate')}</button>` : ''}</td></tr>`;
    if (open !== c.hash || !r) return main;
    const det = Object.entries(r.tiers).map(([t, x]) => `
      <div style="margin:6px 0 2px"><b style="color:#${TIER_COLOR[t]}">${(r.kind === 'capsule' ? CAP_NAME : TIER_NAME)[t]}</b> <span class="sub">${L('cases.chance')} ${pct((r.odds || ODDS)[t], 2)} · ${L('cases.average')} ${steam.fmt(Math.round(x.ev))} · ${L('cases.shareOfEv')} ${steam.fmt(Math.round((r.odds || ODDS)[t] * x.ev))}</span></div>
      ${x.skins.slice(0, t === 'gold' && !allGold.has(c.hash) ? 12 : 999).map((s) => `<span class="tag" style="margin:2px" title="${esc(r.kind === 'capsule' ? L('cases.youGetAfterSelling', { ev: steam.fmt(Math.round(s.ev)) }) : L('cases.normalStattrakAfterTheFee', { n: s.n ? steam.fmt(Math.round(s.n.ev)) : '-', t: s.t ? steam.fmt(Math.round(s.t.ev)) : '-' }))}"><span style="color:#${esc(t === 'gold' ? TIER_COLOR.gold : s.color || TIER_COLOR[t])}">${esc(s.base)}</span> ${steam.fmt(Math.round(s.ev))}</span>`).join('')}${t === 'gold' && x.skins.length > 12 ? ` <button class="b" data-a="more" data-hash="${esc(c.hash)}" style="padding:2px 8px">${allGold.has(c.hash) ? L('cases.collapse') : L('cases.more', { skins: x.skins.length - 12 })}</button>` : ''}`).join('');
    return main + `<tr><td colspan="9" style="background:rgba(0,0,0,.15)">${det}</td></tr>`;
  }).join('') || L('cases.clickRecalculateCasesCalculatingAll');
}

// The float checker: where a float stands in its wear (Valve's model, analysis.floatRank) and among all listings of
// the item on the market, plus the background pass that marks your extreme floats (★) on the cards.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as store from '../core/store.js';
import {floatRank} from '../core/analysis.js';
import {esc, shareTxt, fullFloat, sleep} from '../core/util.js';
import * as casedb from './casedb.js';
import {patternFor, patternChip} from './patternmark.js';
import {extras, floatDbLink} from './listingbits.js';
import {L} from '../core/i18n.js';

let floatDb = null; // casedb (float ranges of every skin), loaded once
/** the float ranges, loaded once in the background; true when they just arrived */
export const loadFloatDb = () => casedb.load().then((d) => {const fresh = !floatDb; floatDb = d; return fresh;}).catch(() => false);
/** float ranges loaded (once), for tabs that show floats without the Ekwipunek tab having been opened */
export async function ensureFloatDb() {if (!floatDb) floatDb = await casedb.load().catch(() => null); return floatDb;}
/** rank of an item's float inside its wear (analysis.floatRank), null without float / range */
export const floatRankOf = (it) => rankOf(it);
/** open the float checker for any item with { float, seed, hash, name, appid } */
export async function floatCheck(it) {await ensureFloatDb(); return floatDialog(it);}

// Where a float stands among ALL listings of its variant, from Steam's float filter (one request a count): how many
// listings have a lower float, or a higher one. Kept 12 h per item AND float, two copies of one skin differ.
const mktFloats = store.bucket('mktFloats'); // `${hash}|${float}` -> { v: 3, at, low, high } (counts, null = not asked)
// v 3 (2026-12-11): a 0 is checked before it's kept (see countBeyond); marks saved before may come from Steam's empty answers
const MKT_V = 3;
const MKT_TTL = 12 * 3600000;
const EPS = 1e-7; // a float filter includes its ends: the copy itself (listed by you) is left out this way
const mkKey = (it) => `${it.hash}|${it.float.toFixed(7)}`;
const saveMkt = (it, patch) => mktFloats.set(mkKey(it), {...(mktFloats.get(mkKey(it)) || {}), ...patch, v: MKT_V, at: Date.now()});
/**
 * How many listings of this variant have a float in the filter's range (the whole market). A busy Steam sometimes
 * answers with an empty page (eResult 1, total 0) instead of a busy code, which read as "nobody has a lower / higher
 * float" and put a ★ on ordinary copies (MAC-10 | Snow Splash MW 0.138, 654 listings higher). So a 0 is only kept when
 * the variant has listings right then and the same question, asked again a moment later, still says 0; null = unsure.
 */
async function countBeyond(it, filter) {
  const appid = it.appid || 730;
  const n = (await steam.marketListings(appid, it.hash, {propertyFilters: filter})).total;
  if (n > 0) return n;
  if (!((await steam.marketListings(appid, it.hash)).total > 0)) return null;
  await sleep(3000);
  const again = (await steam.marketListings(appid, it.hash, {propertyFilters: filter})).total;
  return again > 0 ? again : again === 0 ? 0 : null;
}
const countLower = (it) => countBeyond(it, steam.floatFilter(0, it.float - EPS));
const countHigher = (it) => countBeyond(it, steam.floatFilter(it.float + EPS, 1));
/** 'low' = no listing on the whole market has a lower float, 'high' = none a higher one, else null */
export function marketMark(it) {
  if (it.float == null || !it.hash) return null;
  const m = mktFloats.get(mkKey(it));
  if (m?.v !== MKT_V || Date.now() - m.at > MKT_TTL) return null;
  return m.low === 0 ? {k: 'low', m} : m.high === 0 ? {k: 'high', m} : null;
}
/**
 * background: for your items whose float may be extreme (lowest / highest 25% of the wear), whether any listing on the
 * market beats it; one request an item. onUpdate after each one (the cards show the ★)
 */
let floatScanRunning = false;
export async function floatScan(mine, tk, onUpdate = () => {}) {
  if (floatScanRunning) return;
  const own = [...new Map(mine.filter((it) => it.float != null && it.hash && (it.marketable || it.lock || it.listed)).map((it) => [mkKey(it), it])).values()];
  const todo = own.filter((it) => {const r = rankOf(it); const m = mktFloats.get(mkKey(it)); return r && (r.lower <= 0.25 || r.lower >= 0.75) && !(m?.v === MKT_V && Date.now() - m.at < MKT_TTL);});
  if (!todo.length) return;
  floatScanRunning = true;
  try {
    for (const it of todo) {
      if (tk?.cancelled) break;
      const low = rankOf(it).lower <= 0.25;
      const n = low ? await countLower(it) : await countHigher(it);
      if (n == null) continue; // Steam didn't give a sure answer: asked again on the next pass
      saveMkt(it, low ? {low: n} : {high: n});
      onUpdate();
    }
  } catch (e) {if (e.status === 429) ui.log(L('inventory.marketFloatsSteamIsLimiting'), 'warn');}
  floatScanRunning = false;
}
const rankOf = (it) => (it.float != null ? floatRank(it.float, casedb.floatRange(floatDb, it.hash)) : null);
/** ❗ = best / worst 0.1% of the wear (the global ranking, exact); ★ gold / red = lower / higher than every listing on the market */
export function floatMarks(it, r = rankOf(it)) {
  let out = '';
  if (r?.super) out += ` <span style="color:#ff6b6b;font-weight:700" title="${r.super === 'low' ? L('inventory.rankingExceptionallyLowFloatAt') : L('inventory.rankingExceptionallyHighFloatAt')}">❗</span>`;
  const mk = marketMark(it);
  // gold: the lowest float on the market, red: the highest (the worst one, collected too)
  if (mk) out += ` <span style="color:${mk.k === 'low' ? '#e5b84c' : '#ff6b6b'}" title="${mk.k === 'low' ? L('floatcheck.lowestOnMarket') : L('floatcheck.highestOnMarket')}">★</span>`;
  return out;
}
/** "0.003035 ❗★ · seed 732": the float is clickable (checker); gold text = lowest 5% of its wear */
export function floatLine(it, key) {
  const r = rankOf(it);
  const pm = patternFor(it.hash, it.seed); // 💎 a known pattern seed (core/patterns.js)
  const star = floatMarks(it, r);
  const title = r ? L('inventory.floatOnlyOfAllCopies', {float: it.float.toFixed(6), lower: shareTxt(r.lower), wear: r.wear, lo: r.lo.toFixed(3), hi: r.hi.toFixed(3)}) : L('inventory.clickToCompareTheFloat');
  return `<div class="sub" style="padding-bottom:2px"><span data-fc="${esc(key)}" title="${esc(title)}" style="cursor:pointer;border-bottom:1px dotted currentColor;${r && r.lower <= 0.05 ? 'color:#e5b84c;' : ''}">${it.float.toFixed(6)}</span>${star}${it.seed != null ? ` · seed ${it.seed}` : ''}</div>${pm ? `<div style="margin-top:2px">${patternChip(pm)}</div>` : ''}`;
}

/** a listing in the checker's tables: float (against yours), seed and its 💎, price (against the cheapest), 📷 👁 … */
function row(x, it, cheapest) {
  const f = steam.fmt;
  const side = x.float == null ? '' : x.float < it.float ? `<span class="sub"> ${L('inventory.lowerThanYours')}</span>` : x.float > it.float ? `<span class="sub"> ${L('inventory.higherThanYours')}</span>` : '';
  const more = cheapest && x.price > cheapest * 1.05 ? ` <span class="sub">+${Math.round((x.price / cheapest - 1) * 100)}%</span>` : cheapest && x.price <= cheapest * 1.05 ? ` <span class="ok sub" title="${L('inventory.nearlyAtThePriceOf')}">${L('inventory.cheap')}</span>` : '';
  return `<tr><td style="white-space:nowrap">${fullFloat(x.float)}${side}</td><td>${x.seed ?? '-'} ${patternChip(patternFor(x.hash || it.hash, x.seed))}</td><td>${f(x.price)}${more}</td><td>${extras(x)}</td></tr>`;
}
const table = (title, list, it, cheapest, sub = '') => (list.length ? `<div style="margin:10px 0 4px"><b>${title}</b>${sub ? ` <span class="sub">${sub}</span>` : ''}</div>
  <table><tr><th>Float</th><th>Seed</th><th>${L('inventory.price2')}</th><th></th></tr>${list.map((x) => row(x, it, cheapest)).join('')}</table>` : '');

/**
 * The checker: rank inside the wear (from Valve's model, no outside data) and against every listing of the same
 * variant on the Steam market, from Steam's float sort and filter (4 requests): how many listings have a lower float,
 * the market's lowest (or, for a high float, highest) floats, the listings closest to yours and what they ask, and the
 * known patterns among them. onUpdate: the market counts are in, the cards may redraw.
 */
export async function floatDialog(it, onUpdate = () => {}) {
  const f = steam.fmt;
  const r = rankOf(it);
  const box = (html) => ui.ask(L('inventory.floatAgainstTheMarket'), `<div id="fc-body" style="min-width:420px">${html}</div>`, {ok: L('inventory.close'), cancel: null, wide: true});
  const head = `<b>${esc(it.name)}</b> <span class="sub">${esc(it.hash)}</span><br>
    ${L('inventory.yourFloat')}: <b>${fullFloat(it.float)}</b>${it.seed != null ? ` · seed ${it.seed}` : ''} ${patternChip(patternFor(it.hash, it.seed))}<br>
    ${r?.super ? `<div style="margin:6px 0;padding:6px 8px;border:1px solid #ff6b6b;border-radius:5px;background:rgba(255,107,107,.08)">❗ ${L('inventory.atMost1In1000', {super: r.super === 'low' ? L('inventory.exceptionallyLowFloat') : L('inventory.exceptionallyHighWorstFloat'), super2: r.super === 'low' ? L('inventory.lower') : L('inventory.higher'), super3: r.super === 'low' ? L('inventory.suchAnItemCanBe') : L('inventory.theWorstFloatsHaveCollectors')})}</div>` : ''}
    <div class="sub" style="margin:4px 0">${L('inventory.youCanCheckThePlace')} ${floatDbLink(it.hash, !!r && r.lower >= 0.5)} · <a class="acc" href="https://sih.app/floats" target="_blank" rel="noopener">SIH</a> · <a class="acc" href="https://www.steamanalyst.com/item-db" target="_blank" rel="noopener">Steam Analyst Item DB</a> · CSFloat, ${L('inventory.theyOpenInANew')}</div>
    ${r ? L('inventory.inForThisSkinOnly', {wear: r.wear, lo: r.lo.toFixed(3), hi: r.hi.toFixed(3), lower: shareTxt(r.lower), lower2: shareTxt(1 - r.lower), best: r.best.toFixed(3)}) : `<span class="sub">${L('inventory.iDontKnowTheFloat')}</span>`}`;
  const done = box(`${head}<div id="fc-mk" style="margin-top:10px"><span class="spin"></span>${L('inventory.downloadingListingsFromTheMarket')}</div>`);
  const out = () => root().querySelector('#fc-mk');
  const root = () => document.querySelector('#fc-body') || document.createElement('div');
  try {
    const appid = it.appid || 730;
    const high = !!r && r.lower >= 0.5; // a high float is compared with the market's highest ones
    const span = r ? r.hi - r.lo : 0.1;
    const w = Math.max(0.0005, span * 0.02);
    const cheap = await steam.marketListings(appid, it.hash);
    const lower = await countLower(it);
    if (lower == null) throw new Error(L('floatcheck.steamGaveEmptyAnswer'));
    const ext = await steam.marketListings(appid, it.hash, {sort: steam.propertySort(steam.FLOAT, high)});
    const near = await steam.marketListings(appid, it.hash, {sort: steam.propertySort(steam.FLOAT), propertyFilters: steam.floatFilter(Math.max(0, it.float - w), Math.min(1, it.float + w))});
    saveMkt(it, {low: lower, ...(high && ext.listings[0] ? {high: ext.listings[0].float > it.float + EPS ? null : 0} : {})});
    onUpdate();
    if (!out().isConnected) return;
    const total = cheap.total, cheapest = cheap.listings[0]?.price;
    if (!total) {out().innerHTML = `<span class="sub">${L('floatcheck.noListings')}</span>`; return;}
    const nearest = [...near.listings].sort((a, b) => Math.abs(a.float - it.float) - Math.abs(b.float - it.float)).slice(0, 8).sort((a, b) => a.float - b.float);
    const all = [...new Map([...cheap.listings, ...ext.listings, ...near.listings].map((x) => [x.id, x])).values()];
    out().innerHTML = `${L('floatcheck.onMarket', {total, cheapest: f(cheapest)})}<br>
      ${lower ? L('floatcheck.lowerCount', {lower, share: shareTxt(lower / total)}) : `<b class="ok">${L('floatcheck.youHaveTheLowest', {total})}</b>`}
      ${table(high ? L('floatcheck.highestFloats') : L('floatcheck.lowestFloats'), ext.listings.slice(0, 8), it, cheapest, L('floatcheck.ofAll', {total}))}
      ${table(L('floatcheck.closest'), nearest, it, cheapest, L('floatcheck.closestSub', {lo: Math.max(0, it.float - w).toFixed(4), hi: Math.min(1, it.float + w).toFixed(4)}))}
      ${patRows(it, all, cheapest)}
      <div class="sub" style="margin-top:6px">${L('floatcheck.howRead')}</div>`;
  } catch (e) {
    if (out().isConnected) out().innerHTML = `<span class="err">${esc(e.message)}</span>`;
  }
  await done;
}

/** the fetched listings of this skin with a known pattern seed (💎), cheapest first; '' when none */
function patRows(it, all, cheapest) {
  const hits = all.filter((x) => x.seed != null && patternFor(x.hash || it.hash, x.seed)).sort((a, b) => a.price - b.price);
  return hits.length ? table(`💎 ${L('inventory.listingsWithAKnownPattern')}`, hits.slice(0, 12), it, cheapest, L('inventory.amongChecked', {hits: hits.length, all: all.length})) : '';
}

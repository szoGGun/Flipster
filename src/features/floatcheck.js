// The float checker: where a float stands in its wear (Valve's model, analysis.floatRank) and against the item's
// listings on the market, plus the background pass that marks your extreme floats (★) on the cards.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as store from '../core/store.js';
import { floatRank } from '../core/analysis.js';
import { esc, shareTxt } from '../core/util.js';
import * as casedb from './casedb.js';
import { patternFor, patternChip } from './patternmark.js';
import { L } from '../core/i18n.js';

/** the cheapest `max` listings of an item, page by page (Steam gives 20 a request) → { total, listings } cheapest first */
async function listingPages(it, max) {
  const all = [];
  let total = 0;
  for (let start = 0; start < max; start += steam.LISTINGS_PAGE) {
    const p = await steam.marketListings(it.appid || 730, it.hash, { start });
    total = p.total;
    all.push(...p.listings);
    if (!p.more || all.length >= total) break;
  }
  return { total, listings: all.sort((a, b) => a.price - b.price) };
}

let floatDb = null; // casedb (float ranges of every skin), loaded once
/** the float ranges, loaded once in the background; true when they just arrived */
export const loadFloatDb = () => casedb.load().then((d) => { const fresh = !floatDb; floatDb = d; return fresh; }).catch(() => false);
/** float ranges loaded (once), for tabs that show floats without the Ekwipunek tab having been opened */
export async function ensureFloatDb() { if (!floatDb) floatDb = await casedb.load().catch(() => null); return floatDb; }
/** rank of an item's float inside its wear (analysis.floatRank), null without float / range */
export const floatRankOf = (it) => rankOf(it);
/** open the float checker for any item with { float, seed, hash, name, appid } */
export async function floatCheck(it) { await ensureFloatDb(); return floatDialog(it); }

// floats of the item's listings on the market: { at, n (with float), total, min, max }, filled by the checker and by
// a background pass over your items that may be extreme; 12 h. 'none': Steam doesn't send listing floats (1 day).
const mktFloats = store.bucket('mktFloats');
const MKT_TTL = 12 * 3600000;
const mktNone = () => Date.now() - (store.get('mktFloatsNone', 0) || 0) < 86400000;
function saveMkt(hash, withF, total) {
  if (withF.length) mktFloats.set(hash, { at: Date.now(), n: withF.length, total, min: withF[0].float, max: withF[withF.length - 1].float });
  else mktFloats.set(hash, { at: Date.now(), n: 0, total });
}
/** 'low' = no checked listing has a lower float (best on the market), 'high' = none higher (worst), else null */
export function marketMark(it) {
  const m = mktFloats.get(it.hash);
  if (it.float == null || !m?.n || Date.now() - m.at > MKT_TTL) return null;
  return it.float <= m.min ? { k: 'low', m } : it.float >= m.max ? { k: 'high', m } : null;
}
/**
 * background: market floats for your items whose float may be extreme (lowest / highest 25% of the wear); onUpdate
 * after each item (the cards show the ★)
 */
let floatScanRunning = false;
export async function floatScan(mine, tk, onUpdate = () => {}) {
  if (floatScanRunning || mktNone()) return;
  const own = [...new Map(mine.filter((it) => it.float != null && it.hash && (it.marketable || it.lock || it.listed)).map((it) => [it.hash, it])).values()];
  const todo = own.filter((it) => { const r = rankOf(it); const m = mktFloats.get(it.hash); return r && (r.lower <= 0.25 || r.lower >= 0.75) && !(m && Date.now() - m.at < MKT_TTL); });
  if (!todo.length) return;
  floatScanRunning = true;
  let seen = 0, withAny = 0;
  try {
    for (const it of todo) {
      if (tk?.cancelled) break;
      // the 40 cheapest (two requests an item): enough to tell an extreme float, not a full market scan
      const p = await listingPages(it, 40);
      const withF = p.listings.filter((x) => x.float != null).sort((a, b) => a.float - b.float);
      saveMkt(it.hash, withF, p.total);
      seen++;
      if (withF.length) withAny++;
      // Steam sends no listing floats at all → stop asking (checked again tomorrow)
      if (seen >= 3 && !withAny) { store.set('mktFloatsNone', Date.now()); break; }
      onUpdate();
    }
  } catch (e) { if (e.status === 429) ui.log(L('inventory.marketFloatsSteamIsLimiting'), 'warn'); }
  floatScanRunning = false;
}
const rankOf = (it) => (it.float != null ? floatRank(it.float, casedb.floatRange(floatDb, it.hash)) : null);
/** ❗ = best / worst 0.1% of the wear (the global ranking, exact); ★ = lower / higher than every checked market listing */
export function floatMarks(it, r = rankOf(it)) {
  let out = '';
  if (r?.super) out += ` <span style="color:#ff6b6b;font-weight:700" title="${r.super === 'low' ? L('inventory.rankingExceptionallyLowFloatAt') : L('inventory.rankingExceptionallyHighFloatAt')}">❗</span>`;
  const mk = marketMark(it);
  if (mk) out += ` <span style="color:#e5b84c" title="${mk.k === 'low' ? L('inventory.marketTheLowestFloatAmong', { n: mk.m.n, min: mk.m.min.toFixed(6) }) : L('inventory.marketTheHighestFloatAmong', { n: mk.m.n, max: mk.m.max.toFixed(6) })}">★</span>`;
  return out;
}
/** "0.003035 ❗★ · seed 732": the float is clickable (checker); gold text = lowest 5% of its wear */
export function floatLine(it, key) {
  const r = rankOf(it);
  const pm = patternFor(it.hash, it.seed); // 💎 a known pattern seed (core/patterns.js)
  const star = floatMarks(it, r);
  const title = r ? L('inventory.floatOnlyOfAllCopies', { float: it.float.toFixed(6), lower: shareTxt(r.lower), wear: r.wear, lo: r.lo.toFixed(3), hi: r.hi.toFixed(3) }) : L('inventory.clickToCompareTheFloat');
  return `<div class="sub"><span data-fc="${esc(key)}" title="${esc(title)}" style="cursor:pointer;border-bottom:1px dotted currentColor;${r && r.lower <= 0.05 ? 'color:#e5b84c;' : ''}">${it.float.toFixed(6)}</span>${star}${it.seed != null ? ` · seed ${it.seed}` : ''}</div>${pm ? `<div style="margin-top:2px">${patternChip(pm)}</div>` : ''}`;
}

/**
 * The checker: rank inside the wear (from Valve's model, no outside data) and the floats of the cheapest listings
 * of the same item on the Steam market (up to 300): how many are lower, the lowest one and its price, and the
 * listings closest to yours, what similar floats ask.
 */
/** the checked market listings of this skin with a known pattern seed (💎), cheapest first; '' when none */
function patRows(it, all, cheapest) {
  const f = steam.fmt;
  const hits = all.map((x) => ({ x, m: x.seed != null ? patternFor(it.hash, x.seed) : null })).filter((h) => h.m).sort((a, b) => a.x.price - b.x.price);
  if (!hits.length) return '';
  return `<div style="margin:10px 0 6px"><b>💎 ${L('inventory.listingsWithAKnownPattern')}</b> <span class="sub">${L('inventory.amongChecked', { hits: hits.length, all: all.length })}</span></div>
    <table><tr><th>Seed</th><th>${L('inventory.pattern')}</th><th>Float</th><th>${L('inventory.price2')}</th></tr>${hits.slice(0, 12).map(({ x, m }) => `<tr><td>${x.seed}</td><td>${patternChip(m)}</td><td>${x.float != null ? x.float.toFixed(6) : '-'}</td><td>${f(x.price)}${cheapest && x.price <= cheapest * 1.05 ? ` <span class="ok" title="${L('inventory.nearlyAtThePriceOf')}">${L('inventory.cheap')}</span>` : ''}</td></tr>`).join('')}</table>`;
}
/** onUpdate: the market floats it read are in, the cards may redraw */
export async function floatDialog(it, onUpdate = () => {}) {
  const f = steam.fmt;
  const r = rankOf(it);
  const box = (html) => ui.ask(L('inventory.floatAgainstTheMarket'), `<div id="fc-body" style="min-width:420px">${html}</div>`, { ok: L('inventory.close'), cancel: null, wide: true });
  const head = `<b>${esc(it.name)}</b> <span class="sub">${esc(it.hash)}</span><br>
    ${L('inventory.yourFloat')}: <b>${it.float.toFixed(8)}</b>${it.seed != null ? ` · seed ${it.seed}` : ''} ${patternChip(patternFor(it.hash, it.seed))}<br>
    ${r?.super ? `<div style="margin:6px 0;padding:6px 8px;border:1px solid #ff6b6b;border-radius:5px;background:rgba(255,107,107,.08)">❗ ${L('inventory.atMost1In1000', { super: r.super === 'low' ? L('inventory.exceptionallyLowFloat') : L('inventory.exceptionallyHighWorstFloat'), super2: r.super === 'low' ? L('inventory.lower') : L('inventory.higher'), super3: r.super === 'low' ? L('inventory.suchAnItemCanBe') : L('inventory.theWorstFloatsHaveCollectors') })}</div>` : ''}
    <div class="sub" style="margin:4px 0">${L('inventory.youCanCheckThePlace')} <a class="acc" href="https://sih.app/floats" target="_blank" rel="noopener">SIH</a> · <a class="acc" href="https://www.steamanalyst.com/item-db" target="_blank" rel="noopener">Steam Analyst Item DB</a> · CSFloat, ${L('inventory.theyOpenInANew')}</div>
    ${r ? L('inventory.inForThisSkinOnly', { wear: r.wear, lo: r.lo.toFixed(3), hi: r.hi.toFixed(3), lower: shareTxt(r.lower), lower2: shareTxt(1 - r.lower), best: r.best.toFixed(3) }) : `<span class="sub">${L('inventory.iDontKnowTheFloat')}</span>`}`;
  const done = box(`${head}<div id="fc-mk" style="margin-top:10px"><span class="spin"></span>${L('inventory.downloadingListingsFromTheMarket')}</div>`);
  const out = () => root().querySelector('#fc-mk');
  const root = () => document.querySelector('#fc-body') || document.createElement('div');
  try {
    const { total, listings: all } = await listingPages(it, 100);
    const withF = all.filter((x) => x.float != null).sort((a, b) => a.float - b.float);
    saveMkt(it.hash, withF, total);
    onUpdate();
    if (!out().isConnected) return;
    if (!withF.length) { out().innerHTML = `<span class="sub">${L('inventory.steamGaveNoFloatsFor', { all: all.length })}</span>`; return; }
    const lower = withF.filter((x) => x.float < it.float);
    const near = [...withF].sort((a, b) => Math.abs(a.float - it.float) - Math.abs(b.float - it.float)).slice(0, 6).sort((a, b) => a.float - b.float);
    const cheapest = all[0]?.price;
    out().innerHTML = `${L('inventory.onTheMarketListingsI', { total, all: all.length, withF: withF.length })}<br>
      ${L('inventory.aLowerFloatThanYours', { lower: lower.length })}${lower.length ? L('inventory.theLowestFor', { float: withF[0].float.toFixed(6), price: f(withF[0].price) }) : `, <b class="ok">${L('inventory.youHaveTheLowestFloat')}</b>`}. ${L('inventory.cheapestListing')}: ${f(cheapest)}.<br>
      <table style="margin-top:8px"><tr><th>Float</th><th>${L('inventory.price2')}</th><th></th></tr>${near.map((x) => `<tr><td>${x.float.toFixed(6)}${x.seed != null ? ` <span class="sub">seed ${x.seed}</span> ${patternChip(patternFor(it.hash, x.seed))}` : ''}</td><td>${f(x.price)}</td><td class="sub">${x.float < it.float ? L('inventory.lowerThanYours') : L('inventory.higherThanYours')}${cheapest && x.price > cheapest * 1.05 ? ` · +${Math.round((x.price / cheapest - 1) * 100)}% ${L('inventory.aboveTheCheapest')}` : ''}</td></tr>`).join('')}</table>
      ${patRows(it, all, cheapest)}
      <span class="sub">${L('inventory.listingsWithAFloatSimilar', { all: all.length })}</span>`;
  } catch (e) {
    if (out().isConnected) out().innerHTML = `<span class="err">${esc(e.message)}</span>`;
  }
  await done;
}

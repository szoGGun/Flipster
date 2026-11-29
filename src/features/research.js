// "Dane do analizy": the order book and the full price history of a list of items, saved to a JSON file the user
// hands over for analysis. Read only, nothing is bought or listed; the file holds public market data and the fee
// settings, nothing about the account. Used from Okazje, Ekwipunek and both Rynek sub-tabs.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import { downloadText } from '../core/util.js';
import { token } from '../core/jobs.js';
import { KINDS, kindOf, bandOf, stratify } from '../core/sample.js';
import { L } from '../core/i18n.js';

let running = null; // token of the export in progress (one at a time, whichever tab started it)
export const researchRunning = () => !!running;
export const cancelResearch = () => running?.cancel();

/**
 * list: [{ hash, appid }] (duplicates dropped); where: what the items are, for the question ("z Twojego ekwipunku");
 * onBusy(true/false): show / hide the calling tab's Stop button.
 */
export async function exportResearch(list, where, { onBusy = () => {} } = {}) {
  if (running) return ui.log(L('research.dataForAnalysisThePrevious'), 'warn');
  const items = [...new Map(list.filter((x) => x?.hash).map((x) => [`${+(x.appid || 730)}|${x.hash}`, { hash: x.hash, appid: +(x.appid || 730) }])).values()];
  if (!items.length) return ui.log(L('research.dataForAnalysisThereAre'), 'warn');
  if (!(await ui.ask(L('research.collectDataForAnalysis'), L('research.illDownloadTheOrderBook', { items: items.length, where, min: Math.max(1, Math.ceil(items.length / 40)) }), { ok: L('research.collectData') }))) return;
  const tk = (running = token());
  onBusy(true);
  const w = steam.wallet();
  const out = { at: Date.now(), currency: w.currency, fees: { feePercent: w.feePercent, feeMin: w.feeMin, feeBase: w.feeBase, pub: w.pubDefault }, items: [] };
  let i = 0, failed = 0;
  ui.log(L('research.dataForAnalysisDownloadingItems', { items: items.length }));
  try {
    for (const { hash, appid } of items) {
      if (tk.cancelled) break;
      ui.progress(++i, items.length);
      try {
        const [h, hist] = await Promise.all([
          prices.hist(appid, hash, 10 * 60000).catch((e) => { if (e.status === 429) throw e; return null; }),
          steam.priceHistory(appid, hash).catch((e) => { if (e.status === 429) throw e; return null; }),
        ]);
        if (!hist) { failed++; continue; }
        out.items.push({
          hash, appid,
          book: h ? { hb: h.highestBuy, ls: h.lowestSell, bc: h.buyCount, sc: h.sellCount, bg: (h.buyGraph || []).slice(0, 80), sg: (h.sellGraph || []).slice(0, 80) } : null,
          prices: hist.map((p) => [Math.round(p.t / 1000), p.price, p.vol]),
        });
      } catch (e) {
        if (e.status === 429) { ui.log(L('research.dataForAnalysisSteamIs'), 'warn'); break; }
        failed++;
      }
    }
  } finally {
    ui.progress(0);
    running = null;
    onBusy(false);
  }
  if (!out.items.length) return ui.log(L('research.dataForAnalysisNothingWas'), 'err');
  downloadText('flipster-dane-do-analizy.json', JSON.stringify(out), 'application/json');
  ui.log(L('research.dataForAnalysisSavedItems', { items: out.items.length, failed: failed ? L('research.withoutPriceHistory', { failed }) : '' }), 'ok');
}

// ---------------------------------------------------------------- a sample of the whole market
// For checking Flipster's algorithms on more than the user's own items (2026-11-20: "schodzi po skoku" rested on 45
// points of 19 items). Steam's popular list (~3000 items), stratified by kind and price band, n picked at random
// (seeded by the day: the same day gives the same sample), then the order book + full price history of each.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** retry after Steam's rate limit: the scheduler already waited and retried, here 2 more minutes, 3 times at most */
async function patient(fn, tk, what) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (e.status !== 429 || i >= 3 || tk.cancelled) throw e;
      ui.log(L('research.marketSampleSteamIsLimiting', { what }), 'warn');
      for (let s = 0; s < 120 && !tk.cancelled; s++) await sleep(1000);
    }
  }
}

export async function exportMarketSample({ onBusy = () => {} } = {}) {
  if (running) return ui.log(L('research.dataForAnalysisThePrevious'), 'warn');
  const n = await ui.ask(L('research.marketSampleForAnalysis'), L('research.firstIllGoThroughA', { KINDS: Object.values(KINDS).join(', ') }), { ok: L('research.downloadSample'), collect: (m) => +m.querySelector('#ms-n').value || 400 });
  if (!n) return;
  const tk = (running = token());
  onBusy(true);
  const w = steam.wallet();
  const out = { at: Date.now(), kind: 'market-sample', currency: w.currency, fees: { feePercent: w.feePercent, feeMin: w.feeMin, feeBase: w.feeBase, pub: w.pubDefault }, items: [] };
  try {
    // 1. the market list from the new search: one row per item group (a skin's wears are one row, under one of its
    // names, with the group's price), 100 a request. The price band is only for spreading the sample
    const pool = [];
    const POOL = 3000;
    let logged = 0;
    for (let start = 0, empties = 0, total = Infinity; start < Math.min(POOL, total) && !tk.cancelled;) {
      const d = await patient(() => steam.marketSearchPage({ appid: 730, start }), tk, 'lista');
      const res = d?.results || [];
      if (!res.length) { if (++empties > 3) break; await sleep(empties * 10000); continue; } // Steam's empty page under load
      empties = 0;
      total = d.total_count || total;
      for (const r of res) if (r.hash_name && r.sell_price > 0) pool.push({ hash: r.hash_name, kind: kindOf(r.hash_name, r.asset_description?.type), band: bandOf(r.sell_price), price: r.sell_price, listings: r.sell_listings });
      start += res.length;
      ui.progress(Math.min(start, POOL), POOL);
      if (pool.length - logged >= 500) { logged = pool.length; ui.log(L('research.marketSamplePopularList', { pool: pool.length })); }
    }
    if (tk.cancelled) return ui.log(L('research.marketSampleStoppedBeforeDownloading'), 'warn');
    const today = new Date();
    const pick = stratify([...new Map(pool.map((x) => [x.hash, x])).values()], n, today.getFullYear() * 10000 + (today.getMonth() + 1) * 100 + today.getDate());
    const byKind = Object.fromEntries(Object.keys(KINDS).map((k) => [k, pick.filter((x) => x.kind === k).length]));
    ui.log(L('research.marketSampleDrewOfPopular', { pick: pick.length, pool: pool.length, byKind: Object.entries(byKind).map(([k, c]) => `${KINDS[k]} ${c}`).join(', ') }));
    // 2. order book + full price history of each
    let i = 0, failed = 0;
    for (const x of pick) {
      if (tk.cancelled) break;
      ui.progress(++i, pick.length);
      try {
        const [h, hist] = await Promise.all([
          patient(() => prices.hist(730, x.hash, 10 * 60000), tk, L('research.orderBooks')).catch((e) => { if (e.status === 429) throw e; return null; }),
          patient(() => steam.priceHistory(730, x.hash), tk, L('research.priceHistories')).catch((e) => { if (e.status === 429) throw e; return null; }),
        ]);
        if (!hist) { failed++; continue; }
        out.items.push({
          hash: x.hash, appid: 730, kind: x.kind, band: x.band, price: x.price, listings: x.listings,
          book: h ? { hb: h.highestBuy, ls: h.lowestSell, bc: h.buyCount, sc: h.sellCount, bg: (h.buyGraph || []).slice(0, 80), sg: (h.sellGraph || []).slice(0, 80) } : null,
          prices: hist.map((p) => [Math.round(p.t / 1000), p.price, p.vol]),
        });
      } catch (e) {
        if (e.status === 429) { ui.log(L('research.marketSampleSteamKeepsLimiting'), 'warn'); break; }
        failed++;
      }
      if (i % 50 === 0) ui.log(L('research.marketSample', { i, pick: pick.length }));
    }
  } finally {
    ui.progress(0);
    running = null;
    onBusy(false);
  }
  if (!out.items.length) return ui.log(L('research.marketSampleNothingWasDownloaded'), 'err');
  downloadText('flipster-probka-rynku.json', JSON.stringify(out), 'application/json');
  ui.log(L('research.marketSampleSavedItemsTo', { items: out.items.length }), 'ok');
}

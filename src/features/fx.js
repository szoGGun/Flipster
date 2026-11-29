// Currency conversion for the history. Old trades can be in another currency (EUR / USD before PLN existed on
// Steam), store purchases too. Today's rate comes from Steam's own prices, the rate of a trade's day from NBP.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as store from '../core/store.js';
import { emitter } from '../core/util.js';
import { L } from '../core/i18n.js';

// Old trades can be in another currency (e.g. EUR/USD before PLN existed on Steam). Steam history gives
// the currency of each trade; we convert to the wallet currency at a rate derived from Steam's own prices
// (same item priced in both currencies), cached for 24 h. Historical rates aren't available → "≈".
export const CUR_NAME = { 1: 'USD', 2: 'GBP', 3: 'EUR', 5: 'RUB', 6: 'PLN', 7: 'BRL', 17: 'TRY', 18: 'UAH', 20: 'CAD', 21: 'AUD', 23: 'CNY' };
const FX_ITEM = [440, 'Mann Co. Supply Crate Key'];
const fx = store.bucket('fx'); // cur -> {r, at}
const fxLoading = new Map(); // cur -> the running request
const changed = emitter(); // a new rate came in: every number converted with it is stale
/** fn() whenever a rate arrives (from Steam or NBP) */
export const onRates = (fn) => changed.on('rates', fn);
/** the request for today's rate of `cur` while it runs (undefined otherwise) */
export const ratePending = (cur) => fxLoading.get(cur);
/** today's rate cur → wallet currency from Steam's own prices (24 h), null while it's being fetched the first time */
export function rateFor(cur) {
  const w = steam.wallet().currency;
  if (!cur || cur === w) return 1;
  const c = fx.get(String(cur));
  if (c && Date.now() - c.at < 86400000) return c.r;
  if (!fxLoading.has(cur)) {
    fxLoading.set(cur, Promise.all([steam.priceOverview(FX_ITEM[0], FX_ITEM[1], cur), steam.priceOverview(FX_ITEM[0], FX_ITEM[1], w)])
      .then(([a, b]) => {
        const r = (b.median || b.lowest) / (a.median || a.lowest);
        if (isFinite(r) && r > 0) { fx.set(String(cur), { r, at: Date.now() }); ui.log(L('history.rateToFromSteamPrices', { CUR_NAME: CUR_NAME[cur] || cur, CUR_NAME2: CUR_NAME[w] || w, r: r.toFixed(3) })); changed.emit('rates'); }
      })
      .catch((e) => ui.log(L('history.couldntGetTheExchangeRate', { CUR_NAME: CUR_NAME[cur] || cur, message: e.message }), 'warn'))
      .finally(() => fxLoading.delete(cur)));
  }
  return c ? c.r : null; // stale rate is better than nothing
}
// Historical rates: Steam doesn't publish the rates it used, so we use the NBP (National Bank of Poland)
// mid rate from the day of each trade, free, no key, daily since 2002. Cross rates via PLN.
const nbp = store.bucket('nbp'); // code -> { 'YYYY-MM-DD': mid }
const day = (ts) => new Date(ts).toISOString().slice(0, 10);
function nbpMid(code, ts) {
  if (code === 'PLN') return 1;
  const m = nbp.get(code);
  if (!m) return null;
  for (let i = 0; i < 10; i++) { // weekends/holidays → last published rate before
    const v = m[day(ts - i * 86400000)];
    if (v) return v;
  }
  return null;
}
let nbpBusy = false;
const nbpTried = new Set(); // code|day already requested (avoid refetch loops when NBP has no data)
/** NBP's daily rates for the days of these trades [{cur, t}] (once per currency and day), in the background */
export async function ensureNbp(trades) {
  if (nbpBusy) return;
  const w = steam.wallet().currency;
  const need = new Map(); // code -> [ts]
  for (const t of trades) {
    if (!t.cur || t.cur === w) continue;
    for (const code of [CUR_NAME[t.cur], CUR_NAME[w]]) {
      if (!code || code === 'PLN' || nbpMid(code, t.t) != null || nbpTried.has(code + '|' + day(t.t))) continue;
      nbpTried.add(code + '|' + day(t.t));
      (need.get(code) || need.set(code, []).get(code)).push(t.t);
    }
  }
  if (!need.size) return;
  nbpBusy = true;
  try {
    for (const [code, tss] of need) {
      tss.sort((a, b) => a - b);
      // NBP allows max 93 days per request → windows starting 10 days before the first needed date
      let i = 0;
      while (i < tss.length) {
        const from = tss[i] - 10 * 86400000;
        const to = Math.min(from + 92 * 86400000, Date.now());
        const url = `https://api.nbp.pl/api/exchangerates/rates/a/${code.toLowerCase()}/${day(from)}/${day(to)}/?format=json`;
        try {
          const d = await steam.schedule('ext', () => steam.gmJSON(url));
          const m = nbp.get(code) || {};
          for (const r of d.rates || []) m[r.effectiveDate] = r.mid;
          nbp.set(code, m);
        } catch (e) { console.warn('[Flipster] NBP', code, e.message); }
        while (i < tss.length && tss[i] <= to) i++;
      }
    }
    ui.log(L('history.historyDownloadedHistoricalExchangeRates'), 'ok');
  } finally { nbpBusy = false; }
  changed.emit('rates');
}
export const CUR_ID = Object.fromEntries(Object.entries(CUR_NAME).map(([id, c]) => [c, +id]));
/**
 * an amount from the store purchase history in its own currency ('EUR', 'USD'…, as the row shows it) → the wallet
 * currency on that day (NBP, else today's rate); null when it can't be converted. Keys bought in 2014-15 with a euro
 * wallet used to be taken as złoty (1,99 € = "1,99 zł").
 */
export function storeConv(amount, cur, t) {
  if (!cur) return amount; // no currency sign recognised: as it is
  const id = CUR_ID[cur];
  if (!id) return null;
  const { r } = histRate(id, t);
  return r == null ? null : Math.round(amount * r);
}
/** rate converting `cur` → wallet currency on the day `ts`: NBP historical, else today's Steam-derived rate */
export function histRate(cur, ts) {
  const w = steam.wallet().currency;
  if (!cur || cur === w) return { r: 1 };
  const a = nbpMid(CUR_NAME[cur], ts), b = nbpMid(CUR_NAME[w], ts);
  if (a && b) return { r: a / b, src: 'nbp' };
  const now = rateFor(cur);
  return now == null ? { r: null } : { r: now, src: 'now' };
}

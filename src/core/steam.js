import {sleep, emitter, parsePrice, displayName} from './util.js';
import * as store from './store.js';
import {settings} from './store.js';
import {buyerFromReceived as _b2r, receivedFromBuyer as _r2b, DEFAULT_WALLET, syncMinBuyer} from './fees.js';
import * as disk from './cache.js';
import {parseQuotes, searchRows, baseName, variantTags} from './analysis.js';
import {L} from './i18n.js';
// errors other modules act on carry a `code`, so nothing has to match their (translated) text
const coded = (code, msg) => Object.assign(new Error(msg), {code});
/** no order book for this item (it isn't on the market), prices.js remembers that instead of asking again */
const noOrders = (msg = L('steam.noOrderData')) => coded('noOrders', msg);

export const ORIGIN = 'https://steamcommunity.com';
export const bus = emitter();

// ---------------------------------------------------------------- page context
function scanScripts(re) {
  for (const s of document.scripts) {
    const m = s.textContent && s.textContent.match(re);
    if (m) return m[1];
  }
  return null;
}

/**
 * The logged-in SteamID from the new (2026) pages' own data: window.SSR.loaderData is a list of JSON texts, the page
 * frame's carries {steamid} ("0" when nobody is logged in). Null on pages without it.
 */
function ssrSteamId() {
  try {
    const ld = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).SSR?.loaderData;
    for (const x of Array.isArray(ld) ? ld : []) {
      const id = (typeof x === 'string' ? JSON.parse(x) : x)?.steamid;
      if (id != null) return String(id);
    }
  } catch { /* not there */ }
  return null;
}

let _ctx;
export function ctx() {
  if (_ctx) return _ctx;
  // who is logged in: the old pages say it in an inline script (g_steamID); Steam's new (2026) pages don't, so also
  // the page's globals, the React config, and the account's own avatar in the top bar (data-miniprofile = 32-bit id)
  const sid = (v) => (/^\d{17}$/.test(String(v ?? '')) ? String(v) : null);
  const page = (k) => {try {return typeof unsafeWindow !== 'undefined' ? unsafeWindow[k] : undefined;} catch {return undefined;}};
  let steamId = sid(scanScripts(/g_steamID\s*=\s*"(\d{17})"/)) || sid(page('g_steamID')) || sid(ssrSteamId());
  if (!steamId) {
    try {steamId = sid(JSON.parse(document.querySelector('#application_config')?.dataset.userinfo || '{}').steamid);} catch { /* */ }
  }
  if (!steamId) {
    const mp = document.querySelector('#global_actions [data-miniprofile]')?.dataset.miniprofile;
    if (/^\d{1,10}$/.test(mp || '')) steamId = (76561197960265728n + BigInt(mp)).toString();
  }
  // still unknown, but the top bar shows a logged-in account (avatar / wallet): the id remembered from an earlier page
  if (!steamId && document.querySelector('#global_actions .user_avatar, #account_pulldown, #header_wallet_balance')) steamId = sid(store.get('steamId', null));
  const sessionId = (document.cookie.match(/(?:^|;\s*)sessionid=([^;]+)/) || [])[1] || scanScripts(/g_sessionID\s*=\s*"([^"]+)"/) || page('g_sessionID') || null;
  let wallet = null;
  // the page's own wallet object first (exact fee settings for this account/currency), else parse it from the HTML
  let pw = null;
  try {pw = typeof unsafeWindow !== 'undefined' && unsafeWindow.g_rgWalletInfo ? JSON.parse(JSON.stringify(unsafeWindow.g_rgWalletInfo)) : null;} catch { /* */ }
  const wj = pw ? JSON.stringify(pw) : scanScripts(/g_rgWalletInfo\s*=\s*(\{[^;]*?\})\s*;/);
  if (wj) {
    try {
      const w = JSON.parse(wj);
      wallet = {
        currency: parseInt(w.wallet_currency, 10) || 6,
        country: w.wallet_country || 'PL',
        feePercent: parseFloat(w.wallet_fee_percent ?? 0.05),
        feeMin: parseInt(w.wallet_fee_minimum ?? 1, 10),
        feeBase: parseInt(w.wallet_fee_base ?? 0, 10),
        pubDefault: parseFloat(w.wallet_publisher_fee_percent_default ?? 0.1),
        balance: parseInt(w.wallet_balance, 10) || 0,
      };
      store.set('wallet', wallet);
    } catch { /* ignore */ }
  }
  wallet ||= store.get('wallet', null) || {...DEFAULT_WALLET, currency: 6, country: 'PL', balance: 0};
  syncMinBuyer(wallet);
  if (steamId) store.set('steamId', steamId);
  // walletAt = when the balance was read from Steam; 0 = this page had no wallet info and the saved value is used
  _ctx = {steamId: steamId || store.get('steamId', null), sessionId, wallet, walletAt: wj ? Date.now() : 0, loggedIn: !!(steamId && sessionId)};
  return _ctx;
}

// ---------------------------------------------------------------- listings of one item (floats, seeds)
// The old /market/listings/<app>/<name>/render answers with an HTML page since the new market (2026-11-29). The new
// market lists offers per item GROUP (a skin's wears, StatTrak and souvenir together): QueryListingsForItem with the
// group id and the variant's tags (variantTags), 20 a page, each with its float (property 2) and pattern seed (1).
// A full market name as strItemName finds nothing. The group id comes from the search and never changes: kept.
// Checked on real Steam 2026-11-29: sort {field: 1, assetpropertyid: 2, direction: 0 | 1} orders a variant's listings
// by float, lowest / highest first; propertyFilters {"2": {property_id: 2, float_min, float_max}} and
// {"1": {property_id: 1, int_min, int_max}} (ints as text) keep a float or seed range, both ends included.
const groupIds = store.bucket('groupIds'); // base name (lower case) -> group id "G…"
async function groupOf(hash) {
  const base = baseName(hash), key = base.toLowerCase();
  const known = groupIds.get(key) || groupIds.get(base);
  if (known) return known;
  const d = await marketSearchPage({appid: 730, strQuery: base.replace(/[|★]/g, ' ').replace(/\s+/g, ' ').trim(), count: 10}, 'english');
  const row = d.results.find((r) => r.group && baseName(r.hash_name).toLowerCase() === key);
  if (!row) throw new Error(L('steam.steamReturnedNoListings'));
  groupIds.set(key, row.group);
  return row.group;
}
/** a group id the search gave elsewhere (it never changes), so the next lookup needs no request */
export const noteGroup = (hash, group) => {if (hash && group) groupIds.set(baseName(hash).toLowerCase(), group);};
export const LISTINGS_PAGE = 20;
export const FLOAT = 2, SEED = 1; // asset property ids
/** a float range for marketListings' propertyFilters (both ends included) */
export const floatFilter = (min = 0, max = 1) => ({[FLOAT]: {property_id: FLOAT, float_min: min, float_max: max}});
/** a seed range for marketListings' propertyFilters (both ends included) */
export const seedFilter = (min, max = min) => ({[SEED]: {property_id: SEED, int_min: String(min), int_max: String(max)}});
/** sort by an asset property, lowest first (desc: highest first) */
export const propertySort = (id, desc = false) => ({field: 1, direction: desc ? 1 : 0, assetpropertyid: id});

/** one listing of the new market in Flipster's shape: buyer price, float, seed, the item, its photos, yours or not */
export function parseMarketListing(l) {
  const pr = l.asset?.asset_properties || [];
  const fl = pr.find((p) => p.propertyid === FLOAT)?.float_value;
  const seed = pr.find((p) => p.propertyid === SEED)?.int_value;
  const d = l.description || {};
  return {
    id: String(l.listingid), price: (l.unPrice || 0) + (l.unFee || 0), currency: l.eCurrency,
    float: fl != null ? parseFloat(fl) : null, seed: seed != null ? +seed : null,
    hash: d.market_hash_name || null, name: d.market_name || d.name || d.market_hash_name || '', icon: d.icon_url || null, color: d.name_color || null,
    mine: !!l.bMine,
    // renders of this very copy (pattern, stickers), served by Steam's CDN: no market request
    images: (l.enhanced_appearances || []).map((x) => x?.url).filter((u) => /^https:\/\/[^/]*steamstatic\.com\//.test(u || '')),
    inspect: inspectUrl([...(d.market_actions || []), ...(d.actions || [])], {listingid: String(l.listingid), assetid: String(l.asset?.assetid ?? l.asset?.id ?? ''), props: pr}),
  };
}

/**
 * One page (20) of a CS2 item's listings, in the wallet currency. hash: a full market name (that variant only), or
 * with exact: false any name of the group, `tags` picking the variants (quality, wear; {} = all of them).
 * sort: propertySort(...) or null (cheapest first); propertyFilters: floatFilter / seedFilter; price: { eCurrency, unMin,
 * unMax } in the wallet currency's cents (Steam's own price filter, the page sends it so). → { total, more, listings }
 */
export async function marketListings(appid, hash, {start = 0, sort = null, propertyFilters = {}, tags = null, exact = true, price = null} = {}) {
  if (String(appid) !== '730') throw new Error(L('steam.steamReturnedNoListings'));
  const qp = {appid: 730, strItemName: await groupOf(hash), filters: tags ?? variantTags(hash), accessoryFilters: {}, propertyFilters, ...(sort ? {sort} : {}), ...(price ? {price} : {}), start};
  const d = await listingsForItem(qp);
  if (!d) throw new Error(L('steam.steamReturnedNoListings'));
  const cur = wallet().currency;
  const out = (d.listings || []).map(parseMarketListing)
    .filter((x) => x.price > 0 && (!x.currency || x.currency === cur) && (!exact || !x.hash || x.hash === hash));
  // Steam's own order when sorted by a property; cheapest first otherwise (its price order isn't strict)
  if (!sort) out.sort((x, y) => x.price - y.price);
  return {total: d.total_count || 0, more: !!d.more, listings: out};
}

/**
 * The new React market page has no g_steamID, but it prefetches the logged-in user's wallet under the query key
 * ["CurrentUserWalletDetails", <account id>]; SteamID64 = 76561197960265728 + account id. Null when it isn't there.
 */
export function steamIdFromAccount(html) {
  const acc = html.match(/CurrentUserWalletDetails\\*",(\d{1,10})\]/)?.[1];
  return acc && +acc > 0 ? String(BigInt('76561197960265728') + BigInt(acc)) : null;
}
let loginCheck = null;
/**
 * Logged in? On pages that don't say (Steam's new item pages carry neither g_steamID nor a readable session id) the
 * classic market page is asked once, it has both, for the account whose cookies the browser sends. true / false.
 */
/** 'in', 'out' (Steam's page says nobody is logged in) or 'unknown' (Steam didn't answer with a page that says) */
export let loginState = 'unknown';
export function ensureLogin() {
  const c = ctx();
  if (c.loggedIn) {loginState = 'in'; return Promise.resolve(true);}
  // the new page's own data says nobody is logged in: no need to ask Steam
  if (ssrSteamId() === '0') {loginState = 'out'; return Promise.resolve(false);}
  return (loginCheck ||= (async () => {
    // a failed or odd answer (error page, 429, Steam's new page without g_steamID) used to read as "logged out";
    // now only a page that says so counts, anything else is asked again a few seconds later
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(attempt * 4000);
      try {
        const html = await schedule('page', () => getText(`${ORIGIN}/market/`));
        const sid = html.match(/g_steamID\s*=\s*"(\d{17})"/)?.[1] || html.match(/data-userinfo="[^"]*?steamid&quot;:&quot;(\d{17})/)?.[1] || steamIdFromAccount(html);
        const ses = html.match(/g_sessionID\s*=\s*"([^"]+)"/)?.[1] || (document.cookie.match(/(?:^|;\s*)sessionid=([^;]+)/) || [])[1];
        if (sid && ses) {
          c.steamId = sid; c.sessionId = ses; c.loggedIn = true; loginState = 'in';
          store.set('steamId', sid);
          const b = balanceIn(html);
          if (b >= 0) {c.wallet.balance = b; c.walletAt = Date.now(); store.set('wallet', c.wallet);}
          noteTxn(c, html);
          return true;
        }
        if (/g_steamID\s*=\s*false/.test(html)) {loginState = 'out'; break;}
      } catch { /* offline / rate limited: ask again */ }
      loginState = 'unknown';
    }
    loginCheck = null;
    return false;
  })());
}
/** the log line for a failed ensureLogin: logged out, or Steam just didn't answer */
export const loginProblem = () => (loginState === 'out' ? L('steam.notLoggedIn') : L('steam.loginNotChecked'));

/**
 * The wallet balance (in cents) from a fetched Steam page: the classic g_rgWalletInfo, else the new React market page,
 * which carries it in its prefetched query data (CurrentUserWalletDetails, JSON escaped inside a string). NaN if neither.
 */
export function balanceIn(html) {
  const m = html.match(/g_rgWalletInfo\s*=\s*(\{[^;]*?\})\s*;/);
  if (m) return parseInt(JSON.parse(m[1]).wallet_balance, 10);
  const r = html.match(/\\?"has_wallet\\?":true,[^{}]*?\\?"balance\\?":\\?"(\d+)\\?"/);
  return r ? parseInt(r[1], 10) : NaN;
}
/**
 * A mark of the wallet's state from the new React market page (CurrentUserWalletDetails): the balance and the funds
 * still on hold. Every market purchase moves the balance and every sale the balance or the funds on hold, so the same
 * mark as at the last sync means no new trades (a purchase and a sale cancelling out to the grosz would look the same:
 * Historia's automatic sync then waits at most until the next day's). The page also has the latest transaction id, but
 * the balance query (QueryUserBillingInfo) doesn't: one kind of mark everywhere, so they compare. Null on pages that
 * don't carry it (the classic g_rgWalletInfo has no such fields).
 */
export function walletTxnIn(html) {
  if (!/\\?"most_recent_txnid\\?"/.test(html)) return null;
  const b = balanceIn(html);
  if (!(b >= 0)) return null;
  const delayed = html.match(/\\?"delayed_balance\\?":\\?"(\d+)\\?"/)?.[1] ?? '0';
  return {id: 'b' + b, delayed};
}
function noteTxn(c, html, at = Date.now()) {
  const x = walletTxnIn(html);
  if (x) c.walletTxn = {...x, at};
}
// the market page's own data carries the mark as it was when the page loaded: read once, no request
let ssrTxnRead = false;
function ssrTxn(c) {
  if (ssrTxnRead) return;
  ssrTxnRead = true;
  try {
    const ld = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).SSR?.loaderData;
    if (Array.isArray(ld)) noteTxn(c, JSON.stringify(ld), Math.round(performance.timeOrigin || Date.now()));
  } catch { /* not there */ }
}
/** { id, delayed, at } of the last wallet read that carried it, or null; `at` = when it was read */
export const walletTxn = () => {const c = ctx(); if (!c.walletTxn) ssrTxn(c); return c.walletTxn || null;};
export const wallet = () => ctx().wallet;
/**
 * The balance read in ctx() is from the moment the page loaded, and pages without the market scripts carry none (then
 * the value saved earlier is used). This re-reads it: the new market's QueryUserBillingInfo (about 1 KB, only its
 * wallet_info.wallet_balance is read, the rest of that answer is the billing address and is never kept), else the market
 * front page. At most once per `maxAgeMs`. Updates the shared wallet object in place, so wallet() returns the new
 * balance everywhere.
 */
export async function refreshWallet(maxAgeMs = 60000) {
  const c = ctx();
  if (Date.now() - c.walletAt < maxAgeMs) return c.wallet;
  try {
    const d = await schedule('market', () => queryAction('actions', 'QueryUserBillingInfo', []));
    const b = parseInt(d?.wallet_info?.wallet_balance, 10);
    if (d?.success && b >= 0 && (parseInt(d.wallet_info.wallet_currency, 10) || c.wallet.currency) === c.wallet.currency) {
      c.wallet.balance = b;
      c.walletAt = Date.now();
      // no transaction id in this answer: the balance and the funds on hold stand in for it. A market purchase moves
      // the balance, a sale the balance or the funds on hold (a purchase and a sale cancelling out to the grosz would
      // look like nothing happened: Historia skips its automatic sync then, at most until the next day's one)
      c.walletTxn = {id: 'b' + b, delayed: String(parseInt(d.wallet_info.wallet_delayed_balance, 10) || 0), at: Date.now()};
      store.set('wallet', c.wallet);
      return c.wallet;
    }
  } catch (e) {
    if (e.status === 429) throw e;
  }
  const html = await schedule('page', () => getText(`${ORIGIN}/market/`));
  const b = balanceIn(html);
  if (!(b >= 0)) throw new Error(L('steam.steamGaveNoWalletBalance'));
  c.wallet.balance = b;
  c.walletAt = Date.now();
  noteTxn(c, html);
  store.set('wallet', c.wallet);
  return c.wallet;
}
// Steam's own fee function from the page (economy_common.js) when it's loaded, exactly what Steam will charge;
// otherwise the same formula with this account's wallet settings
function pageFees() {
  try {
    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
    return W && typeof W.CalculateAmountToSendForDesiredReceivedAmount === 'function' && W.g_rgWalletInfo ? W : null;
  } catch {return null;}
}
export function buyerFromReceived(recv, pub = wallet().pubDefault) {
  const W = pageFees();
  if (W) {
    try {
      const r = W.CalculateAmountToSendForDesiredReceivedAmount(recv, pub, W.g_rgWalletInfo);
      const a = parseInt(r?.amount, 10);
      if (a > 0) return a;
    } catch { /* fall back */ }
  }
  return _b2r(recv, pub, wallet());
}
/** largest amount the seller receives such that the buyer pays <= `buyer` */
export function receivedFromBuyer(buyer, pub = wallet().pubDefault) {
  if (!(buyer > 0)) return 0;
  let r = _r2b(buyer, pub, wallet());
  while (r > 1 && buyerFromReceived(r, pub) > buyer) r--;
  while (buyerFromReceived(r + 1, pub) <= buyer) r++;
  return r;
}

/**
 * Nearest price a listing can really have: the largest one ≤ `buyer` (with up=true: the smallest one ≥ `buyer`).
 * Not every price exists once the fees are added, e.g. nobody can list for 2,29 zł: receiving 1,99 costs the
 * buyer 2,27 and receiving 2,00 costs 2,30.
 */
export function achievable(buyer, pub = wallet().pubDefault, up = false) {
  if (!(buyer > 0)) return buyer;
  const r = receivedFromBuyer(buyer, pub);
  const p = buyerFromReceived(r, pub);
  return up && p < buyer ? buyerFromReceived(r + 1, pub) : p;
}

const CURRENCY = {1: ['$', ''], 2: ['£', ''], 3: ['', '€'], 5: ['', ' pуб.'], 6: ['', ' zł'], 7: ['R$ ', ''], 17: ['', ' TL'], 18: ['', '₴'], 23: ['¥ ', ''], 37: ['', ' kr']};
export function fmt(c) {
  if (c == null || isNaN(c)) return '-';
  const [pre, suf] = CURRENCY[wallet().currency] || ['', ''];
  const neg = c < 0 ? '−' : '';
  const v = (Math.abs(c) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return neg + pre + v + suf;
}

// ---------------------------------------------------------------- rate-limited lanes
export class HttpError extends Error {
  constructor(status, msg) {super(msg || `HTTP ${status}`); this.status = status;}
}

// Adaptive, cross-tab rate limiting.
//  - each lane starts at `start` ms between requests, speeds up by 7% after every 8 successes (down to `min`),
//    and on HTTP 429 doubles its interval (up to `max`) and pauses the lane (30 s → 60 s → … 10 min)
//  - the first 429 of an incident also keeps the lane 15% slower than the pace that got limited for a day, so it doesn't
//    climb straight back into the same limit (Ustawienia → "zacznij od nowa" clears it)
//  - the learned interval is persisted, so the next visit starts at a known-safe pace
//  - the "next allowed request" time and pauses are shared through GM storage by ALL open Steam tabs,
//    so three tabs don't hit Steam three times as fast
const LANES = {
  hist:   {start: 350,  min: 350,  max: 8000},   // /market/orderbook (prices, competition)
  price:  {start: 3000, min: 2000, max: 15000},  // /market/priceoverview (volume), strict
  page:   {start: 4000, min: 3000, max: 20000},  // legacy listing page
  inv:    {start: 2500, min: 1500, max: 20000},  // /inventory, strict
  market: {start: 600,  min: 600,  max: 10000},  // mylistings, history, search
  quote:  {start: 1000, min: 600,  max: 15000},  // /market/actions Search (Steam items, 100 per request), own lane so a scan doesn't hold up a refresh
  write:  {fixed: () => settings.delay},         // remove/sell/order, never adaptive
  ext:    {fixed: () => 500},                    // outside services (NBP exchange rates)
};
const lanes = {};
const LANE_KEY = 'lanes'; // persisted: { lane: { iv, next, pauseUntil, backoff } }
const shared = () => store.get(LANE_KEY, {});
function saveShared(lane, patch) {
  const all = shared();
  all[lane] = {...(all[lane] || {}), ...patch};
  store.set(LANE_KEY, all);
}

// ---------------------------------------------------------------- request counter (measuring only)
// How many requests went to Steam, per lane and per endpoint, by the hour (all tabs together, the last 48 hours), and
// how many were answered 429. Shown in the settings, to see what really costs requests before changing anything.
const REQ_KEY = 'reqStats';
let reqPend = {};
const hourOf = (t = Date.now()) => Math.floor(t / 3600000) * 3600000;
function countReq(key, n = 1) {
  const h = hourOf();
  const b = (reqPend[h] ||= {});
  b[key] = (b[key] || 0) + n;
}
// "https://steamcommunity.com/market/listings/730/AK-47.../render?…" → "/market/listings/…/render"
const endpointOf = (url) => {
  try {
    const u = new URL(url, ORIGIN), p = u.pathname;
    // the new market's actions are one address: told apart by the action's name
    if (p === '/market/actions' && u.searchParams.get('q')) return `${p} ${u.searchParams.get('q')}`;
    if (/^\/inventory\//.test(p)) return '/inventory';
    if (/^\/market\/listings\//.test(p)) return /\/render\/?$/.test(p) ? '/market/listings/…/render' : '/market/listings/…';
    if (/^\/(id|profiles)\//.test(p)) return /inventoryhistory/.test(p) ? '/…/inventoryhistory' : '/…/(profile)';
    return p.replace(/\/\d{5,}(\/|$)/g, '/…$1').replace(/\/$/, '');
  } catch {return '?';}
};
function flushReq() {
  const pend = reqPend;
  reqPend = {};
  if (!Object.keys(pend).length) return;
  try {
    const all = store.get(REQ_KEY, {}) || {};
    for (const [h, b] of Object.entries(pend)) {const t = (all[h] ||= {}); for (const [k, n] of Object.entries(b)) t[k] = (t[k] || 0) + n;}
    const lim = hourOf() - 48 * 3600000;
    for (const h of Object.keys(all)) if (+h < lim) delete all[h];
    store.set(REQ_KEY, all);
  } catch { /* measuring is optional */ }
}
if (typeof window !== 'undefined') {setInterval(flushReq, 15000); window.addEventListener('beforeunload', flushReq);}
/** { hour: {key: n}, day: {key: n} }: keys "lane:hist", "429:hist", "url:/market/orderbook" */
export function requestStats() {
  flushReq();
  const all = store.get(REQ_KEY, {}) || {};
  const now = hourOf(), sum = (from) => {const o = {}; for (const [h, b] of Object.entries(all)) if (+h >= from) for (const [k, n] of Object.entries(b)) o[k] = (o[k] || 0) + n; return o;};
  return {hour: sum(now), day: sum(now - 23 * 3600000), since: now};
}

export function laneStats() {
  const all = shared();
  return Object.fromEntries(Object.keys(LANES).filter((k) => !LANES[k].fixed).map((k) => [k, all[k]?.iv ?? LANES[k].start]));
}

export function schedule(lane, fn, {retry = true} = {}) {
  const cfg = LANES[lane] || {start: 1000, min: 500, max: 10000};
  const l = (lanes[lane] ||= {chain: Promise.resolve(), ok: 0});
  const floor = () => {const s = shared()[lane]; return s?.floorUntil > Date.now() ? Math.max(cfg.min, s.floor) : cfg.min;};
  const interval = () => (cfg.fixed ? cfg.fixed() : Math.min(cfg.max, Math.max(floor(), shared()[lane]?.iv ?? cfg.start)));
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      // wait for the shared slot (other tabs may have used it) and any shared 429 pause
      for (;;) {
        const s = shared()[lane] || {};
        const at = Math.max(s.next || 0, s.pauseUntil || 0);
        const wait = at - Date.now();
        if (wait <= 0) break;
        await sleep(Math.min(wait, 2000)); // re-check: another tab may have changed the schedule
      }
      saveShared(lane, {next: Date.now() + interval()});
      countReq('lane:' + lane);
      try {
        const r = await fn();
        if (!cfg.fixed && ++l.ok >= 8) {
          l.ok = 0;
          saveShared(lane, {iv: Math.max(floor(), Math.round(interval() * 0.93)), backoff: 0});
        }
        return r;
      } catch (e) {
        if (e.status === 429) {
          countReq('429:' + lane);
          l.ok = 0;
          const s = shared()[lane] || {};
          const backoff = Math.min((s.backoff || 15000) * 2, 600000);
          const pace = interval();
          saveShared(lane, {
            iv: cfg.fixed ? undefined : Math.min(cfg.max, pace * 2),
            backoff,
            pauseUntil: Date.now() + backoff,
            // only the first 429 says this pace is too fast: the next ones are the same cooldown still running
            ...(!cfg.fixed && !s.backoff ? {floor: Math.min(cfg.max, Math.round(pace * 1.15)), floorUntil: Date.now() + 24 * 3600000} : {}),
          });
          bus.emit('ratelimit', lane, backoff);
          if (retry && attempt < 3) continue;
        }
        throw e;
      }
    }
  };
  const p = l.chain.then(run, run);
  l.chain = p.catch(() => {});
  return p;
}

/** GET a Steam JSON endpoint with your cookies, counted in the request stats; HttpError on a bad status or answer */
export async function getJSON(url, headers = undefined) {
  countReq('url:' + endpointOf(url));
  const r = await fetch(url, {credentials: 'include', headers});
  if (!r.ok) throw new HttpError(r.status, r.status === 429 ? L('steam.steamTooManyRequests429') : r.status === 403 ? L('steam.noAccess403PrivateInventory') : undefined);
  const t = await r.text();
  try {return JSON.parse(t) ?? {};} catch {throw new HttpError(r.status, L('steam.invalidResponseFromSteamAre'));}
}

/** GET a Steam page as text, counted in the request stats */
export async function getText(url) {
  countReq('url:' + endpointOf(url));
  const r = await fetch(url, {credentials: 'include'});
  if (!r.ok) throw new HttpError(r.status, r.status === 429 ? L('steam.steamTooManyRequests429') : undefined);
  return r.text();
}

/**
 * One query of Steam's new market (2026): GET /market/<path>?q=<name>&qp=<JSON args>, the header tells it a query.
 * The caller schedules it on its lane. → the answer's `data` (null when there is none).
 */
async function queryAction(path, name, qp, lang = null) {
  const url = `${ORIGIN}/market/${path}?q=${name}&qp=${encodeURIComponent(JSON.stringify(qp))}${lang ? `&l=${lang}` : ''}`;
  return (await getJSON(url, {'x-valve-request-type': 'queryAction'}))?.data ?? null;
}
/** an answer of the new market that carries its own result code: anything but 1 (10 = busy, 8 = bad argument) failed */
const failed = (d) => !d || (d.eResult != null && d.eResult !== 1);

/**
 * A change on the new market (2026): POST /market/actions with {m: name, mp: args} as JSON, the same way Steam's own
 * page cancels a listing or a buy order. → {ok, status, json: {success}} like the old form posts, success = Steam's
 * result code (1 = done).
 */
async function mutationAction(name, ...args) {
  writes++;
  try {
    countReq('url:' + endpointOf(`${ORIGIN}/market/actions?q=${name}`));
    const r = await fetch(`${ORIGIN}/market/actions`, {
      method: 'POST',
      credentials: 'include',
      headers: {'x-valve-request-type': 'mutationAction', 'Content-Type': 'application/json; charset=utf-8'},
      body: JSON.stringify({m: name, mp: args}),
    });
    if (r.status === 429) throw new HttpError(429, L('steam.steamTooManyRequests429'));
    let data = null;
    try {data = (await r.json())?.data ?? null;} catch { /* not json */ }
    const code = typeof data === 'number' ? data : data?.eResult ?? null;
    return {ok: r.ok && code === 1, status: r.ok && code !== 1 ? code ?? r.status : r.status, json: {success: code}};
  } finally {writes++;}
}
/** the old form post first; when Steam has taken that address away (404), the new market's action */
async function postOr404(url, data, name, ...args) {
  const r = await post(url, data);
  return r.status === 404 ? mutationAction(name, ...args) : r;
}

async function post(url, data, referrer) {
  // counted before and after: a listings load that started during the write is not handed out afterwards
  writes++;
  try {
    countReq('url:' + endpointOf(url));
    const r = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      referrer: referrer || `${ORIGIN}/market/`,
      headers: {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'},
      body: new URLSearchParams({sessionid: ctx().sessionId, ...data}),
    });
    let json = null;
    try {json = await r.json();} catch { /* not json */ }
    if (r.status === 429) throw new HttpError(429, L('steam.steamTooManyRequests429'));
    return {ok: r.ok, status: r.status, json: json || {}};
  } finally {writes++;}
}

// ---------------------------------------------------------------- listings & buy orders
// "Moje oferty", "Zlecenia kupna" and the inventory each ask for your listings, often at the same moment (opening the
// Rynek tab loads both lists). A call made while one is on its way gets that answer, unless something was listed,
// removed, ordered or cancelled since it started: then it asks Steam again, so nobody acts on the state before a write.
let writes = 0, listingsRun = null;
export function myListings() {
  if (listingsRun && listingsRun.writes === writes) return listingsRun.p;
  const run = {writes, p: null};
  run.p = loadMyListings().finally(() => {if (listingsRun === run) listingsRun = null;});
  listingsRun = run;
  return run.p;
}
async function loadMyListings() {
  const listings = [];
  let buyOrders = [];
  let toConfirm = 0;
  // listings waiting for the mobile confirmation: not on the market yet, shown greyed out in "Moje oferty".
  // pendingKnown = Steam sent the list at all (if not, the tab falls back to what it relisted itself)
  let pending = [], pendingKnown = false;
  // the new market (2026-12, /market/mylistings answers 404): QueryMyListings per category and QueryMyBuyOrders, 50 a
  // page (Steam's own page size; 10 was refused), each row {listing | order, description}
  const active = await myListingRows('active');
  const waiting = await myListingRows('pendingconfirmation').catch(() => null);
  const seen = new Set();
  if (waiting) {
    pendingKnown = true;
    toConfirm = waiting.length;
    for (const it of waiting) {
      seen.add(String(it.listing?.listingid));
      try {const p = parseListing(it.listing, null, it.description); if (p.hash && p.recv > 0) pending.push(p);} catch { /* unknown shape: the fallback covers it */ }
    }
  }
  // a listing still waiting for the confirmation (status 17) belongs with those, even if the active list has it too
  for (const it of active) {
    if (seen.has(String(it.listing?.listingid))) continue;
    if (it.listing?.status === 17) {
      toConfirm++;
      try {const p = parseListing(it.listing, null, it.description); if (p.hash && p.recv > 0) pending.push(p);} catch { /* */ }
      continue;
    }
    listings.push({...parseListing(it.listing, null, it.description), marketLow: marketLowOf(it)});
  }
  buyOrders = (await myPages('QueryMyBuyOrders', true)).map((it) => parseBuyOrder({...it.order, description: it.description}));
  return {listings, buyOrders, toConfirm, pending, pendingKnown};
}
/**
 * The item's cheapest listing as your listings answer carries it (Steam's own page shows it as {nPrice: market_low,
 * eCurrency: recent_price_currency}); null when it isn't in the wallet currency. The currency may come as the wallet
 * currency or as 2000 + it, like in the history.
 */
function marketLowOf(it) {
  const low = int(it?.market_low), cur = int(it?.recent_price_currency), w = wallet().currency;
  return low > 0 && (cur === w || cur - 2000 === w) ? low : null;
}
const MY_PAGE = 50;
/** every row of one of your lists on the new market: `name`(start, 50, arg), page by page */
async function myPages(name, arg) {
  const rows = [];
  for (let start = 0, total = Infinity; start < total;) {
    const d = await schedule('market', () => queryAction('actions', name, [start, MY_PAGE, arg]));
    if (failed(d)) throw new Error(L('steam.couldntLoadListingsAreYou'));
    total = d.cTotal || 0;
    const page = d.rgItems || [];
    rows.push(...page);
    if (!page.length) break;
    start += page.length;
  }
  return rows;
}
const myListingRows = (category) => myPages('QueryMyListings', {category, bGetAllData: true});

/** a listing: the old mylistings row with its asset map, or the new market's {listing, description} */
function parseListing(l, assets, description = null) {
  const a = l.asset || {};
  const desc = description || assets?.[a.appid]?.[a.contextid]?.[a.id] || a;
  // the new market sends the amounts as text ("1234")
  const recv = int(l.converted_price) || int(l.price);
  const fee = int(l.converted_fee) || int(l.fee);
  return {
    listingid: String(l.listingid),
    appid: String(a.appid),
    contextid: String(a.contextid),
    assetid: String(a.id),
    amount: parseInt(a.amount, 10) || parseInt(a.original_amount, 10) || 1,
    hash: desc.market_hash_name || a.market_hash_name,
    name: displayName(desc.market_hash_name || a.market_hash_name, desc.name || desc.market_name),
    color: desc.name_color,
    icon: desc.icon_url,
    recv,
    buyer: recv + fee,
    pub: parseFloat(l.publisher_fee_percent) || wallet().pubDefault,
    created: (l.time_created || 0) * 1000,
    // full item description (stickers, rarity, float if Steam provides it) for showing it in the inventory view
    item: describeItem(
      {appid: a.appid, contextid: a.contextid, assetid: a.id, classid: desc.classid ?? a.classid, instanceid: desc.instanceid ?? a.instanceid, amount: a.amount || a.original_amount},
      desc,
      a.asset_properties || desc.asset_properties || [],
      ctx().steamId,
    ),
  };
}

function parseBuyOrder(o) {
  const d = o.description || {};
  const hash = o.hash_name || d.market_hash_name;
  return {
    id: String(o.buy_orderid),
    appid: String(o.appid ?? d.appid),
    hash,
    name: displayName(hash, d.name),
    color: d.name_color,
    icon: d.icon_url,
    price: parseInt(o.price, 10), // per unit, buyer price (cents)
    qty: parseInt(o.quantity, 10),
    remaining: parseInt(o.quantity_remaining, 10),
  };
}

export const removeListing = (id) => schedule('write', () => postOr404(`${ORIGIN}/market/removelisting/${id}`, {}, 'CancelSellListing', String(id)));

export const sellItem = ({appid, contextid, assetid, amount = 1, price}) =>
  schedule('write', () =>
    post(`${ORIGIN}/market/sellitem/`, {appid, contextid, assetid, amount: String(amount), price: String(price)}, `${ORIGIN}/profiles/${ctx().steamId}/inventory/`),
  );

export const createBuyOrder = ({appid, hash, priceEach, qty}) =>
  schedule('write', () =>
    post(`${ORIGIN}/market/createbuyorder/`, {
      currency: String(wallet().currency),
      appid: String(appid),
      market_hash_name: hash,
      price_total: String(priceEach * qty),
      quantity: String(qty),
      billing_state: '',
      save_my_address: '0',
    }, `${ORIGIN}/market/listings/${appid}/${encodeURIComponent(hash)}`),
  );

export const cancelBuyOrder = (id) => schedule('write', () => postOr404(`${ORIGIN}/market/cancelbuyorder/`, {buy_orderid: id}, 'CancelBuyOrder', String(id)));

export function sellResultText(res) {
  const j = res.json || {};
  if (res.ok && j.success) {
    const conf = j.requires_confirmation || j.needs_mobile_confirmation || j.needs_email_confirmation;
    return {ok: true, confirm: !!conf};
  }
  return {ok: false, msg: j.message || `HTTP ${res.status}`};
}

// ---------------------------------------------------------------- inventory
// short-lived inventory cache shared between pages (panel ↔ badges on Steam's inventory page),
// so we don't hit Steam's strict inventory rate limit twice for the same data
const INV_CACHE_KEY = 'invcache';
/**
 * The inventory as the last load of it saved it (any tab), without asking Steam: the given contexts merged (first
 * one first, each asset once) → { at (when the first was loaded), items }, or null when the first isn't saved
 */
export function cachedInventory(steamId = ctx().steamId, appid = 730, contexts = [2]) {
  const all = store.get(INV_CACHE_KEY, {});
  const main = all[`${steamId}|${appid}|${contexts[0]}`];
  if (!main?.items) return null;
  const seen = new Set(), items = [];
  for (const c of contexts) for (const it of all[`${steamId}|${appid}|${c}`]?.items || []) if (!seen.has(it.assetid)) {seen.add(it.assetid); items.push(it);}
  return {at: main.at, items};
}
export async function inventory(steamId = ctx().steamId, appid = 730, contextid = 2, {maxAgeMin = 0} = {}) {
  const key = `${steamId}|${appid}|${contextid}`;
  if (maxAgeMin > 0) {
    const c = store.get(INV_CACHE_KEY, {})[key];
    if (c && Date.now() - c.at < maxAgeMin * 60000) return c.items;
  }
  const items = await fetchInventory(steamId, appid, contextid);
  rememberProps(items);
  try {
    const all = store.get(INV_CACHE_KEY, {});
    for (const k of Object.keys(all)) if (Date.now() - all[k].at > 3600000) delete all[k];
    all[key] = {at: Date.now(), items};
    store.set(INV_CACHE_KEY, all);
  } catch { /* cache is optional */ }
  return items;
}

// ---------------------------------------------------------------- float/seed/name-tag memory
// Steam may not return asset_properties for items that are listed on the market. We remember every
// float we've seen per assetid, so a listed item still shows its float if we saw it before listing.
const PROPS_KEY = 'assetProps';
const PROPS_MAX = 8000;
// kept in memory: read for every item shown (a listed item, a badge on the inventory page), and every read from GM
// storage copies all 8000 entries; re-read after 30 s (another tab may have added some)
let propsMem = null, propsAt = 0;
const propsAll = () => (propsMem && Date.now() - propsAt < 30000 ? propsMem : ((propsAt = Date.now()), (propsMem = store.get(PROPS_KEY, {}))));
export function rememberProps(items) {
  try {
    const m = propsAll();
    let changed = false;
    for (const i of items) {
      if (i.float == null && !i.nameTag) continue;
      const v = [i.float, i.seed, i.nameTag || null];
      const old = m[i.assetid];
      if (!old || old[0] !== v[0] || old[2] !== v[2]) {m[i.assetid] = v; changed = true;}
    }
    const keys = Object.keys(m);
    if (keys.length > PROPS_MAX) {keys.slice(0, keys.length - PROPS_MAX).forEach((k) => delete m[k]); changed = true;}
    if (changed) store.set(PROPS_KEY, m);
    propsMem = m; propsAt = Date.now();
  } catch { /* optional */ }
}
/** fill float/seed/nameTag from memory when missing */
export function recallProps(item) {
  if (!item || (item.float != null && item.nameTag)) return item;
  const v = propsAll()[item.assetid];
  if (!v) return item;
  return {...item, float: item.float ?? v[0], seed: item.seed ?? v[1], nameTag: item.nameTag || v[2]};
}

// ---------------------------------------------------------------- item names in your Steam language
// The inventory is read in English (float, stickers, trade lock dates are parsed from English texts). Names are then
// swapped for the ones in your Steam language: one extra inventory request in that language, only for item classes
// not seen before (cached forever, an item's name doesn't change).
export function uiLanguage() {
  try {if (typeof unsafeWindow !== 'undefined' && unsafeWindow.g_strLanguage) return unsafeWindow.g_strLanguage;} catch { /* */ }
  const c = document.cookie.match(/(?:^|;\s*)Steam_Language=([^;]+)/)?.[1];
  if (c) return c;
  return /^pl/i.test(document.documentElement.lang || '') ? 'polish' : 'english';
}

async function fetchInventory(steamId, appid, contextid) {
  const items = [];
  let last = null;
  let more = true;
  let guard = 0;
  // Steam sometimes answers 500/400 for big pages → step the page size down (remembered), retry transient errors
  const SIZES = [2000, 1000, 500, 200, 75];
  let si = Math.max(0, SIZES.indexOf(store.get('invPage', 2000)));
  while (more && guard++ < 200) {
    let d, tries = 0;
    for (;;) {
      const url = `${ORIGIN}/inventory/${steamId}/${appid}/${contextid}?l=english&count=${SIZES[si]}${last ? `&start_assetid=${last}` : ''}`;
      try {d = await schedule('inv', () => getJSON(url)); break;} catch (e) {
        if (e.status !== 500 && e.status !== 400 && e.status !== 502 && e.status !== 503) throw e;
        if (si < SIZES.length - 1) {si++; store.set('invPage', SIZES[si]); console.warn(`[Flipster] inventory: Steam ${e.status}, page size down to ${SIZES[si]}`); continue;}
        if (++tries > 2) throw new HttpError(e.status, L('steam.steamIsntReturningTheInventory', {status: e.status}));
        await sleep(3000 * tries);
      }
    }
    items.push(...parseInventory(d, steamId));
    more = !!d.more_items;
    last = d.last_assetid;
  }
  return items;
}

export function parseInventory(d, steamId) {
  const descs = new Map((d.descriptions || []).map((x) => [x.classid + '_' + x.instanceid, x]));
  const props = new Map((d.asset_properties || []).map((p) => [String(p.assetid), p.asset_properties || []]));
  return (d.assets || []).map((a) =>
    describeItem(a, descs.get(a.classid + '_' + a.instanceid) || {}, props.get(String(a.assetid)) || [], steamId));
}

/**
 * "Inspect in game": Steam's own steam:// link from an item's actions (an owned item: `actions`, a market listing:
 * `market_actions`), its placeholders filled: the owner, the asset, the listing, the asset's properties (CS2's newer
 * links carry property 6). null when there is no such action or something it needs is missing.
 */
export function inspectUrl(actions, {steamId = '', assetid = '', listingid = '', props = []} = {}) {
  const link = (actions || []).find((x) => /preview/.test(x?.link || ''))?.link;
  if (!link) return null;
  const fill = {owner_steamid: steamId, assetid, listingid};
  let missing = false;
  const url = link.replace(/%(owner_steamid|assetid|listingid)%/g, (_, k) => fill[k] || ((missing = true), ''))
    .replace(/%propid:(\d+)%/g, (_, id) => props.find((p) => p.propertyid === +id)?.string_value || ((missing = true), ''));
  return missing || /%[a-z_:0-9]+%/i.test(url) ? null : url;
}

/**
 * Normalized item from an asset + its description (+ optional asset_properties).
 * Shared by the inventory and by market listings (which carry the same description fields).
 */
export function describeItem(a, ds, pr = [], steamId = '') {
  const prop = (id) => pr.find((p) => p.propertyid === id);
  const fl = prop(2)?.float_value;
  const seed = prop(1)?.int_value;
  const html = (ds.descriptions || []).map((x) => x.value || '').join('\n');
  const stickers = [...html.matchAll(/<img[^>]*src="([^"]+)"[^>]*title="(Sticker|Patch|Charm): ([^"]+)"/g)].map((m) => ({img: m[1], kind: m[2], name: m[3]}));
  const wear = (ds.descriptions || []).find((x) => x.name === 'exterior_wear')?.value?.replace('Exterior: ', '');
  const tag = (cat) => (ds.tags || []).find((t) => t.category === cat);
  const inspect = inspectUrl(ds.actions, {steamId, assetid: a.assetid, props: pr});
  const lock = (ds.owner_descriptions || []).map((x) => x.value).join(' ');
  // CS2 name tag. Classic place: fraudwarnings ["Name Tag: ''my name''"]; since the 2025 asset_properties
  // change it may also come as a string property (e.g. "Custom Name" / "Name Tag"), accept both.
  const ntRaw = (ds.fraudwarnings || []).find((x) => /Name ?Tag|Nazwa/i.test(x));
  const ntProp = pr.find((p) => p.string_value && p.propertyid !== 6 && /name|tag|nazw/i.test(p.name || ''));
  const nameTag = ntRaw
    ? ntRaw.replace(/^.*?(Name ?Tag|Nazwa[^:]*):\s*/i, '').replace(/^''|''$/g, '').replace(/^"|"$/g, '').trim()
    : ntProp ? String(ntProp.string_value).trim() : null;
  return {
    appid: String(a.appid),
    contextid: String(a.contextid),
    assetid: String(a.assetid),
    classid: a.classid,
    instanceid: a.instanceid,
    amount: parseInt(a.amount, 10) || 1,
    hash: ds.market_hash_name,
    name: displayName(ds.market_hash_name, ds.name),
    color: ds.name_color,
    rarityColor: tag('Rarity')?.color,
    rarity: tag('Rarity')?.internal_name || null,   // Rarity_Default = stock (default) item
    itemType: tag('Type')?.internal_name || null,   // CSGO_Type_Collectible (coins, medals, pins), CSGO_Type_MusicKit…
    type: ds.type,
    icon: ds.icon_url,
    marketable: !!ds.marketable,
    tradable: !!ds.tradable,
    commodity: !!ds.commodity,
    float: fl != null ? parseFloat(fl) : null,
    seed: seed != null ? parseInt(seed, 10) : null,
    wear,
    stickers,
    nameTag,
    // 2025+ inventory: listed items stay in the inventory "sealed" (sealed_type 1); other sealed = trade protection
    sealed: Number(ds.sealed_type) === 1 ? 'listed' : ds.sealed ? 'protected' : null,
    inspect,
    lock: /after|Tradable|Marketable|protected/i.test(lock) ? lock.replace(/<[^>]+>/g, '')
      : ds.sealed && Number(ds.sealed_type) !== 1 ? L('steam.tradeProtection') : '',
  };
}

// ---------------------------------------------------------------- market data
export async function priceOverview(appid, hash, currency = wallet().currency) {
  const d = await schedule('price', () =>
    getJSON(`${ORIGIN}/market/priceoverview/?appid=${appid}&currency=${currency}&market_hash_name=${encodeURIComponent(hash)}`),
  );
  if (!d.success) throw new Error(L('steam.noPriceData'));
  return {
    lowest: parsePrice(d.lowest_price),
    median: parsePrice(d.median_price),
    volume: parseInt(String(d.volume || '0').replace(/\D/g, ''), 10) || 0,
  };
}

const int = (s) => parseInt(String(s ?? '').replace(/\D/g, ''), 10) || 0;

/** compact [price, qty, price, qty, ...] (per level) -> cumulative graph [[price, cumQty], ...] */
export function compactToGraph(arr) {
  const out = [];
  let cum = 0;
  for (let i = 0; i + 1 < (arr || []).length; i += 2) {
    cum += arr[i + 1];
    out.push([arr[i], cum]);
  }
  return out;
}

/** New market (2026): GET /market/orderbook?q=Load&qp=[appid, market_hash_name], no item_nameid needed */
async function orderBook(appid, hash) {
  const d = await schedule('hist', () => queryAction('orderbook', 'Load', [Number(appid), hash]));
  const b = d?.success ? d.data : null;
  if (!b) throw noOrders();
  return parseOrderBook(b);
}

export function parseOrderBook(b) {
  return {
    highestBuy: b.amtMaxBuyOrder || null,
    lowestSell: b.amtMinSellOrder || null,
    buyGraph: compactToGraph(b.rgCompactBuyOrders),
    sellGraph: compactToGraph(b.rgCompactSellOrders),
    buyCount: b.cBuyOrders || 0,
    sellCount: b.cSellOrders || 0,
    currency: b.eCurrency,
    at: Date.now(),
  };
}

/**
 * A listing query of the new market (English names). Steam often answers these with 200 and no data at all (seen on
 * 6 of 9 sticker searches in a row, 2026-11-29), which looks like an empty result. Asked again after 1.5, 3 and 6 s;
 * null when it stays silent, so callers can tell "no answer" from "no listings". Since 2026-12 a busy Steam also says
 * so: eResult 10 with an empty list, treated the same; any other code but 1 is null at once.
 */
async function patientQuery(name, qp) {
  for (let i = 0; ; i++) {
    const d = await schedule('quote', () => queryAction('actions', name, [qp], 'english'));
    if (!failed(d)) return d;
    if ((d && d.eResult !== 10) || i >= 3) return null;
    await sleep(1500 * 2 ** i);
  }
}
/** one request to the new market's Search action (up to 100 rows); never retried, callers have the old way to fall back on */
const searchAction = (q, lang = null) => schedule('quote', () => queryAction('actions', 'Search', [q], lang), {retry: false});
/**
 * Listings of one item or item group (strItemName: a market name or a group id "G…"), cheapest first, about 20 a
 * page, with `facets`: how many listings each wear, quality, collection… has, with the filters and price range applied.
 */
export const listingsForItem = (qp) => patientQuery('QueryListingsForItem', qp);
/**
 * One page (30, cheapest first) of the new market's listing search by sticker / charm: qp = { appid, accessoryFilters
 * { accessory_CSGO_Tool_Sticker: [names] }, filters, price, start }. English names, so l=english (in the account's
 * language Steam wants its own names). Every listing carries its asset (float, seed, stickers). → data or null.
 */
export const searchDescriptions = (qp) => patientQuery('SearchDescriptions', qp);
/**
 * A page of the new search as { total_count, results } in the old search's shape, prices in the wallet currency.
 * Throws when it can't be used right now. Only for items without wears: it merges a skin's variants into one row.
 */
export async function marketSearchPage(q, lang = null) {
  if (Date.now() < (shared().quote?.pauseUntil || 0)) throw new HttpError(429, L('steam.steamTooManyRequests429'));
  const d = await searchAction({strQuery: '', count: 100, ...q}, lang);
  // a busy Steam answers eResult 10 with no rows: that isn't "nothing found"
  if (d && failed(d)) throw new Error(L('steam.steamIsBusy', {code: d.eResult}));
  const rows = d?.results || [];
  if (rows.length && rows[0].eCurrency !== wallet().currency) throw new Error('search currency');
  return {total_count: d?.total_count || 0, results: searchRows(rows)};
}

/**
 * Market names for a typed text (Polish or English), from the new search, in the old search's shape. One row per item
 * group: a skin's wears, StatTrak and souvenir are one row under one of their names, with the group's numbers, so
 * this finds names, not prices. A "|" gives no results at all ("AK-47 | Slate": 0, "AK-47 Slate": 1), so it's left out.
 */
export const searchNames = (text, count = 10, lang = uiLanguage()) =>
  marketSearchPage({appid: 730, strQuery: String(text).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim(), count}, lang);

/**
 * Cheapest price and number of listings of many Steam items (cards, backgrounds…) from the new market's Search action:
 * up to 100 rows a request, filtered by game. Trading cards first (fewer rows), then the rest of what's still missing.
 * Only a shortcut: on any problem it returns what it has and the caller fetches the order books as before.
 */
const QUOTE_GAMES = 40, QUOTE_PAGES = 20;
export async function steamItemQuotes(hashes, isCancelled = () => false) {
  const out = new Map(), left = new Set(hashes.filter((h) => /^\d+-/.test(h)));
  const gameOf = (h) => h.slice(0, h.indexOf('-'));
  if (Date.now() < (shared().quote?.pauseUntil || 0)) return out; // after a 429: not now, and don't wait for it
  const currency = wallet().currency;
  try {
    for (const itemClass of [['item_class_2'], null]) {
      const games = [...new Set([...left].map(gameOf))];
      for (let i = 0; i < games.length; i += QUOTE_GAMES) {
        const part = new Set(games.slice(i, i + QUOTE_GAMES));
        const filters = {Game: [...part].map((g) => `app_${g}`), ...(itemClass ? {item_class: itemClass} : {})};
        for (let start = 0, total = Infinity, pages = 0; start < total && pages < QUOTE_PAGES; pages++) {
          if (isCancelled() || ![...left].some((h) => part.has(gameOf(h)))) break;
          const d = await searchAction({appid: 753, strQuery: '', start, count: 100, filters});
          const rows = d?.results || [];
          if (!rows.length) break;
          if (rows[0].eCurrency !== currency) return out; // another currency can't be compared with the order book
          for (const [h, q] of parseQuotes(rows, currency)) if (left.delete(h)) out.set(h, q);
          total = d.total_count || 0;
          start += rows.length;
        }
      }
      if (!left.size) break;
    }
  } catch (e) {
    console.warn('[Flipster] quick price check failed, using order books', e);
  }
  return out;
}

/**
 * Buy and sell orders of an item from the new market's order book. A Steam server hiccup (502 & co.) is asked once
 * more after a moment. The old itemordershistogram fallback is gone: it needed the item_nameid of the item's page,
 * which the new market's page doesn't carry (2026-12-10).
 */
export async function histogram(appid, hash) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await orderBook(appid, hash);
    } catch (e) {
      if (e.code === 'noOrders') throw noOrders(L('steam.noOrderDataCheckThe', {hash}));
      if (e.status >= 500 && attempt === 0) {await sleep(1500); continue;}
      throw e;
    }
  }
}

/**
 * Full price history of an item. A saved copy is reused for Ustawienia → "pamięć danych rynku" minutes (Steam adds
 * one point an hour). Only callers that pass { remember: true } save it: a history is ~150 KB, and the bulk loops
 * (scanner, sell signals, history estimates) keep their own small results and never need the raw points again.
 * { force: true } skips the saved copy.
 */
export const priceHistory = (appid, hash, {remember = false, force = false} = {}) =>
  disk.cached(`ph|${appid}|${hash}`, force ? 0 : disk.ttl(), () => fetchPriceHistory(appid, hash), (v) => remember && v?.length > 0);
// The old /market/pricehistory endpoint is tried first, as before. When it fails 3 times in a row on items the new
// query has, it's skipped for a day: one request per history instead of two.
const LEGACY_PH = 'legacyPriceHist'; // { fails, skipUntil }
const legacyPhOn = () => !(store.get(LEGACY_PH, null)?.skipUntil > Date.now());
function noteLegacyPh(ok) {
  const s = store.get(LEGACY_PH, null) || {fails: 0};
  if (ok) {if (s.fails || s.skipUntil) store.set(LEGACY_PH, {fails: 0}); return;}
  const fails = (s.fails || 0) + 1;
  store.set(LEGACY_PH, fails >= 3 ? {fails: 0, skipUntil: Date.now() + 24 * 3600000} : {fails});
  if (fails >= 3) console.info('[Flipster] /market/pricehistory keeps failing, using the new price history query for a day');
}
async function fetchPriceHistory(appid, hash) {
  let d = null, legacy = false;
  if (legacyPhOn()) {
    legacy = true;
    try {
      d = await schedule('market', () => getJSON(`${ORIGIN}/market/pricehistory/?appid=${appid}&market_hash_name=${encodeURIComponent(hash)}`));
    } catch (e) {
      if (e.status === 429) throw e;
      d = null;
    }
  }
  if (!d?.success) {
    // new market (2026) query action
    const r = await schedule('market', () => queryAction('actions', 'QueryPriceHistory', [Number(appid), hash]));
    const inner = r?.data ?? r;
    d = {success: true, prices: Array.isArray(inner) ? inner : inner?.prices || []};
    // the old endpoint failed where the new one has the item: one strike against the old one
    if (legacy && d.prices.length) noteLegacyPh(false);
  } else if (legacy) noteLegacyPh(true);
  if (!d.prices?.length) throw coded('noHistory', L('steam.noPriceHistory'));
  // legacy endpoint: ["Nov 14 2026 20: +0", 4.336, "6766"]; new endpoint: {time, price_median, purchases}
  return (d.prices || []).map((p) => (Array.isArray(p)
    ? {t: Date.parse(String(p[0]).replace(/: \+0$/, ':00 +0000')), price: Math.round(p[1] * 100), vol: parseInt(p[2], 10) || 0}
    : {t: p.time * 1000, price: Math.round(p.price_median * 100), vol: parseInt(p.purchases, 10) || 0}));
}

/**
 * A page of your market history, newest first: {cTotal, rgItems} (analysis.parseMyHistory reads it). Up to 100 rows a
 * request (500 is refused with eResult 8). Null when Steam doesn't answer it.
 */
export async function myHistory(start, count = 100) {
  const d = await schedule('market', () => queryAction('actions', 'QueryMyHistory', [start, count]));
  return failed(d) ? null : d;
}

// ---------------------------------------------------------------- external services (NBP exchange rates)
export function gmJSON(url) {
  return new Promise((resolve, reject) => {
    if (typeof GM_xmlhttpRequest !== 'function') return reject(new Error(L('steam.gmXmlhttprequestUnavailable')));
    GM_xmlhttpRequest({
      method: 'GET',
      url,
      headers: {Accept: 'application/json'},
      timeout: 30000,
      onload: (r) => {
        if (r.status === 429) return reject(new HttpError(429, L('steam.externalServiceRequestLimitTry')));
        if (r.status >= 400) return reject(new HttpError(r.status));
        try {resolve(JSON.parse(r.responseText));} catch {reject(new Error(L('steam.invalidResponse')));}
      },
      onerror: () => reject(new Error(L('steam.networkError'))),
      ontimeout: () => reject(new Error('Timeout')),
    });
  });
}

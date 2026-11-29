import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import { settings } from '../core/store.js';
import { unitPrice } from './inventory.js';
import { L } from '../core/i18n.js';

// Price and float badges on the tiles of Steam's own inventory page (Ustawienia → badges).
let badgeData = null;
export async function initBadges() {
  if (!settings.badges || !/\/inventory\/?/.test(location.pathname)) return;
  const owner = [...document.scripts].map((s) => s.textContent.match(/UserYou\.SetSteamId\(\s*'(\d{17})'/)).find(Boolean)?.[1]
    || location.pathname.match(/\/profiles\/(\d{17})/)?.[1]
    || steam.ctx().steamId;
  badgeData = new Map(); // filled from page data immediately, then from the API
  // start observing right away: Steam renders the item grid asynchronously
  const target = document.getElementById('inventories') || document.body;
  let pending = false;
  new MutationObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; updateBadges(); });
  }).observe(target, { childList: true, subtree: true });

  updateBadges();

  if (!owner) return;
  // CS2 has extra inventory contexts in the 2025+ system (listed / trade-protected items live outside context 2)
  const contexts = discoverContexts();
  // full data (float, stickers, name tag) from the inventory API, 10-min cache shared with the panel,
  // retries because Steam's own page loads the same inventory at the same moment (429)
  for (const ctxId of contexts) {
    for (let attempt = 0; attempt < (ctxId === 2 ? 4 : 2); attempt++) {
      try {
        const inv = await steam.inventory(owner, 730, ctxId, { maxAgeMin: 10 });
        for (const i of inv) badgeData.set(i.assetid, i);
        break;
      } catch (e) {
        console.warn(`[Flipster] badges, context ${ctxId}: ${e.message}, attempt ${attempt + 1}`);
        if (e.status === 403 || e.status === 400 || e.status === 500) break; // context not accessible
        await new Promise((r) => setTimeout(r, 15000 * (attempt + 1)));
      }
    }
  }
  // my own inventory: also show my listing price on listed items
  if (owner === steam.ctx().steamId) {
    try {
      const { listings } = await steam.myListings();
      badgeListings = new Map(listings.map((l) => [l.assetid, l]));
      for (const l of listings) if (!badgeData.has(l.assetid)) badgeData.set(l.assetid, steam.recallProps(l.item));
    } catch (e) { console.warn('[Flipster] badges, market listings', e.message); }
  }
  for (const [id, it] of badgeData) badgeData.set(id, steam.recallProps(it));
  updateBadges();
  // price everything that has a market: sellable, trade-protected and listed items
  const list = [...new Map([...badgeData.values()].filter((i) => i.hash).map((i) => [i.hash, { appid: i.appid, hash: i.hash }])).values()];
  let last = 0;
  prices.lowestPrices(list, { onEach: () => { if (Date.now() - last > 2000) { last = Date.now(); updateBadges(); } } }).then(updateBadges);
}

/** CS2 inventory contexts from the page (g_rgAppContextData); remembered for the panel on other pages */
export function discoverContexts() {
  let ids = [];
  try {
    const w = pageWin();
    let data = w.g_rgAppContextData;
    if (!data) {
      const m = [...document.scripts].map((s) => s.textContent.match(/g_rgAppContextData\s*=\s*(\{[\s\S]*?\});\s*\n/)).find(Boolean);
      if (m) data = JSON.parse(m[1]);
    }
    ids = Object.keys(data?.[730]?.rgContexts || {}).map(Number).filter((n) => n > 0);
  } catch { /* ignore */ }
  if (ids.length) store.set('ctx730', ids);
  else ids = store.get('ctx730', [2]);
  if (!ids.includes(2)) ids.unshift(2);
  if (!ids.includes(16)) ids.push(16); // trade-protected items (see loadAllContexts)
  return [...new Set(ids)].sort((a, b) => (a === 2 ? -1 : b === 2 ? 1 : a - b));
}

/**
 * Item data straight from Steam's page, the same objects Steam draws the tiles from
 * (incl. listed "$" and trade-protected items): g_ActiveInventory.m_rgAssets[assetid], or element.rgItem.
 */
const pageWin = () => { try { return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window; } catch { return window; } };
function pageAsset(node, assetid) {
  try {
    const w = pageWin();
    const ctxId = +node.id.replace(/^item/, '').split('_')[1] || 2;
    const invs = [w.g_ActiveInventory, w.UserYou?.getInventory?.(730, ctxId), w.UserYou?.getInventory?.(730, 2)].filter(Boolean);
    for (const inv of [...invs]) if (inv.m_rgChildInventories) invs.push(...Object.values(inv.m_rgChildInventories));
    for (const inv of invs) {
      const a = inv.m_rgAssets?.[assetid] || inv.rgInventory?.[assetid];
      if (a) return a;
    }
    const el = w.document?.getElementById?.(node.id);
    return el?.rgItem || node.rgItem || null;
  } catch { return null; }
}
function fromPage(node, assetid) {
  const r = pageAsset(node, assetid);
  if (!r) return null;
  const d = r.description || r;
  if (!d.market_hash_name) return null;
  try {
    const it = steam.describeItem(
      { appid: r.appid ?? d.appid ?? 730, contextid: r.contextid ?? '2', assetid, classid: d.classid ?? r.classid, instanceid: d.instanceid ?? r.instanceid, amount: r.amount },
      d,
      r.asset_properties || d.asset_properties || [],
    );
    queuePricing(it);
    return steam.recallProps(it);
  } catch { return null; }
}

// items discovered on the page that have no price yet → price them in the background (debounced)
const pricingQueue = new Map();
let pricingTimer = null;
function queuePricing(it) {
  if (!it.hash || prices.hasLowest(it.appid, it.hash, 360)) return;
  pricingQueue.set(it.hash, { appid: it.appid, hash: it.hash });
  clearTimeout(pricingTimer);
  pricingTimer = setTimeout(() => {
    const list = [...pricingQueue.values()];
    pricingQueue.clear();
    let last = 0;
    prices.lowestPrices(list, { onEach: () => { if (Date.now() - last > 1500) { last = Date.now(); updateBadges(); } } }).then(updateBadges);
  }, 800);
}

/** my listing for this tile: by assetid, otherwise by item name (asset ids of listed items can differ) */
function listingFor(assetid, it) {
  const byId = badgeListings.get(assetid);
  if (byId) return byId;
  if (!it?.hash || it.marketable) return null; // a sellable tile cannot be the listed one
  const used = new Set([...badgeListingUse.values()]);
  const prev = badgeListingUse.get(assetid);
  if (prev) return prev;
  const l = [...badgeListings.values()].find((x) => x.hash === it.hash && !used.has(x));
  if (l) badgeListingUse.set(assetid, l);
  return l || null;
}
const badgeListingUse = new Map();

let badgeIds = null; // CSS selector variants for Steam's item elements
let badgeListings = new Map(); // assetid -> my listing
const pageTried = new Set();   // assetids already looked up in the page data
export function updateBadges() {
  if (!badgeData) return;
  // classic inventory: id="730_2_<assetid>"; be tolerant to an "item" prefix
  document.querySelectorAll(badgeIds ||= '.item[id^="730_"], .item[id^="item730_"]').forEach((node) => {
    const assetid = node.id.split('_')[2];
    let it = badgeData.get(assetid);
    // API didn't return this tile (listed / trade-protected) or returned it without float → ask the page once
    if ((!it || !it.hash || it.float == null) && !pageTried.has(assetid)) {
      const pg = fromPage(node, assetid); // page data may not be loaded yet → retried on the next DOM change
      if (pg) {
        pageTried.add(assetid);
        it = it?.hash ? { ...pg, ...it, float: it.float ?? pg.float, seed: it.seed ?? pg.seed, nameTag: it.nameTag || pg.nameTag } : pg;
        badgeData.set(assetid, it);
      }
    }
    if (!it) return;
    let b = node.querySelector('.stt-badge');
    const up = unitPrice(it);
    const lst = listingFor(assetid, it) || (it.sealed === 'listed' ? { buyer: null } : null);
    const fl = `<span class="f">${it.nameTag ? '🏷' : ''}${it.float != null ? it.float.toFixed(3) : ''}</span>`;
    let html;
    if (lst) {
      // listed: lowest market price + float, then my listing price (red when someone is cheaper)
      const beaten = lst.buyer != null && up.v != null && up.src === 'steam' && up.v < lst.buyer;
      html = `<span title="${L('inventory.lowestPriceOnTheMarket')}">${up.v ? steam.fmt(up.v) : ''}</span>${fl}<span class="l ${beaten ? 'bad' : ''}">🛒 ${lst.buyer != null ? steam.fmt(lst.buyer) : L('inventory.onTheMarket')}</span>`;
    } else {
      if (!up.v && it.float == null && !it.nameTag) return;
      html = `<span>${up.v ? steam.fmt(up.v) : ''}</span>${fl}`;
    }
    if (!b) { b = document.createElement('div'); b.className = 'stt-badge'; node.appendChild(b); }
    b.classList.toggle('two', !!lst);
    // Steam draws its own "$" (listed) / lock (trade protected) icon bottom-left, move ours to the top there
    if (b.innerHTML !== html) b.innerHTML = html;
  });
}

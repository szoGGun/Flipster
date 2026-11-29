// Skins listed with a given sticker or charm, or with any sticker of a collection ("Katowice 2014"), from the new
// market's listing search (actions?q=SearchDescriptions): 30 listings a request, cheapest first, each with its float,
// seed and every sticker on it. For each listing: the cheapest listing of the same skin and what its stickers and
// charm cost on their own (their cheapest listings, real prices), so the ones that cost little more than the plain
// skin stand out. Only a finder: whether buyers pay for the stickers later is not known from any data we have.
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import { token } from '../core/jobs.js';
import { parsePrice, toInput, esc, pct, matchSearch, sleep } from '../core/util.js';
import * as casedb from './casedb.js';
import { L } from '../core/i18n.js';

const KINDS = {
  sticker: { type: 'CSGO_Tool_Sticker', acc: 'accessory_CSGO_Tool_Sticker', prefix: 'Sticker | ' },
  charm: { type: 'CSGO_Tool_Keychain', acc: 'accessory_CSGO_Tool_Keychain', prefix: 'Charm | ' },
};
// the new search merges an item's variants into one row: Katowice 2014 came back as 16 teams, the Holo and Foil
// stickers hidden under the paper ones (2026-11-29), and asking each rarity on its own gave the same 16 rows. The
// names are completed from the capsules' contents in the game files (casedb), where every variant has its own name
const CHUNK = 20; // names per listing search: a collection is asked in a few parts
const NO_SOUVENIR = ['normal', 'strange', 'unusual', 'unusual_strange']; // souvenirs carry their tournament's stickers anyway
const BOOK_AGE = 15 * 60000;
const PER_PAGE = 50; // table rows per page
const SILENT_WAIT = [15, 30, 60]; // s, pauses before asking again when Steam answers without data (after its own 3 quick retries)

let el, onBusy = () => {}, task = null;
let names = [], chunks = [], rows = [], books = new Map(), left = 0;
const sort = ui.sorter('share', 1); // the smallest extra for the stickers' value first
let page = 0;
let done = false; // the whole search walked and every offer priced

export const cancel = () => task?.cancel();

export function mount(root, { busy } = {}) {
  el = root;
  onBusy = busy || onBusy;
  const s = store.get('stickerHunt', {});
  root.innerHTML = `
    <div class="sf"><div class="row2 sf-lim">
      <label>${L('stickerhunt.kind')}<select id="sh-kind"><option value="sticker">${L('stickerhunt.sticker')}</option><option value="charm">${L('stickerhunt.charm')}</option></select></label>
      <label class="sf-q">${L('stickerhunt.nameOrCollection')}<input type="text" id="sh-q" placeholder="${esc(L('stickerhunt.placeholder'))}" value="${esc(s.q || '')}"></label>
      <label>${L('stickerhunt.skinPriceFrom')}<input class="p" id="sh-min" value="${s.min ? toInput(s.min) : ''}" placeholder="-"></label>
      <label>${L('stickerhunt.skinPriceTo')}<input class="p" id="sh-max" value="${s.max ? toInput(s.max) : ''}" placeholder="-"></label>
      <label title="${esc(L('stickerhunt.maxExtraTip'))}">${L('stickerhunt.maxExtra')}<input class="p" id="sh-xmax" value="${s.xmax ? toInput(s.xmax) : ''}" placeholder="-"></label>
      <div class="sf-tg"><label class="tgl" title="${esc(L('stickerhunt.noSouvenirsTip'))}"><input type="checkbox" id="sh-nosv" ${s.nosv !== false ? 'checked' : ''}><span class="tr"></span>${L('stickerhunt.noSouvenirs')}</label></div>
      <div class="sf-act">
        <button class="b" data-sh="more" hidden title="${esc(L('stickerhunt.resumeTip'))}">${L('stickerhunt.resume')}</button>
        <button class="b go" data-sh="go">${L('stickerhunt.search')}</button>
      </div>
    </div></div>
    <details><summary>${L('stickerhunt.howDoesItWork')}</summary><div class="note" style="font-size:13px">${L('stickerhunt.howItWorks')}</div></details>
    <div class="sub" id="sh-info" style="padding:8px 14px 6px"></div>
    <div class="tw" id="sh-table"></div>
    <div class="pg" id="sh-pg" style="display:flex;gap:4px;align-items:center;padding:8px 14px"></div>
    <style>
      #sh-table table th[data-shs]{cursor:pointer;white-space:nowrap}
      #sh-table table td{vertical-align:middle}
      #sh-table table td.n,#sh-table table th.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
      #sh-table .acc-l{font-size:12px;line-height:1.45}
      #sh-table .acc-l .sub{margin-left:4px}
    </style>`;
  root.querySelector('#sh-kind').value = s.kind === 'charm' ? 'charm' : 'sticker';
  root.querySelector('#sh-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
  // the extra limit only hides rows: no new request
  root.querySelector('#sh-xmax').addEventListener('input', () => { store.set('stickerHunt', form()); page = 0; render(); });
  root.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-shs]');
    if (th) { sort.click(th.dataset.shs); page = 0; render(); return; }
    const pg = e.target.closest('[data-shpg]');
    if (pg) { page = +pg.dataset.shpg; render(); el.querySelector('#sh-table').scrollIntoView({ block: 'start' }); return; }
    const a = e.target.closest('[data-sh]')?.dataset.sh;
    if (a === 'go') search();
    // after Stop the list stays: "resume" goes on from where it ended
    if (a === 'more') { if (!task || task.cancelled) task = token(); more(task); }
  });
}

const form = () => ({
  kind: el.querySelector('#sh-kind').value,
  q: el.querySelector('#sh-q').value.trim(),
  min: parsePrice(el.querySelector('#sh-min').value) || 0,
  max: parsePrice(el.querySelector('#sh-max').value) || 0,
  xmax: parsePrice(el.querySelector('#sh-xmax').value) || 0,
  nosv: el.querySelector('#sh-nosv').checked,
});
const info = (t) => { el.querySelector('#sh-info').textContent = t; };

/**
 * The sticker / charm names (English market names) a typed text means: one exact name (Polish or English), else every
 * name the market search finds for it, e.g. all stickers with "Katowice 2014" in their name. Up to 300.
 */
async function findNames(text, kind, isCancelled = () => false) {
  const K = KINDS[kind], t = text.toLowerCase();
  const out = new Map();
  let exact = null;
  // the account's language first (Polish names), then English when that found nothing
  for (const lang of [steam.uiLanguage(), 'english']) {
    for (let start = 0; start < 300 && !isCancelled(); start += 100) {
      const d = await steam.marketSearchPage({ appid: 730, strQuery: text, start, filters: { Type: [K.type] } }, lang);
      const res = d?.results || [];
      for (const r of res) {
        if (!r.hash_name?.startsWith(K.prefix)) continue;
        out.set(r.hash_name, r.name || r.hash_name);
        if (r.hash_name.toLowerCase() === t || String(r.name || '').toLowerCase() === t) exact = r.hash_name;
      }
      if (!res.length || start + res.length >= (d?.total_count || 0)) break;
    }
    if (out.size || lang === 'english') break;
  }
  if (exact) return [exact];
  // every sticker of the capsules whose name has all the typed words: "Katowice 2014" gives the Holo and Foil ones too
  if (kind === 'sticker') {
    const db = await casedb.load().catch(() => null);
    for (const cap of Object.values(db?.caps || {})) {
      if (cap.kind !== 'Sticker') continue;
      for (const [n] of cap.items) { const h = K.prefix + n; if (!out.has(h) && matchSearch(h, text)) out.set(h, h); }
    }
  }
  return [...out.keys()];
}

/** one listing of the search → what the table needs; null in another currency than the wallet's */
function parseListing(x) {
  const d = x.description || {}, a = x.asset || {};
  if (x.eCurrency && x.eCurrency !== steam.wallet().currency) return null;
  const prop = (id) => (a.asset_properties || []).find((p) => p.propertyid === id);
  const seed = prop(1)?.int_value;
  return {
    id: x.listingid, hash: d.market_hash_name, name: d.market_name || d.name || d.market_hash_name, icon: d.icon_url, color: d.name_color,
    price: (x.unPrice || 0) + (x.unFee || 0), float: prop(2)?.float_value ?? null, seed: seed != null ? +seed : null,
    // property 4 of a sticker = how far it's scraped (0 = like new); charms don't have it
    acc: (a.asset_accessories || []).filter((c) => c.description?.market_hash_name).map((c) => ({
      hash: c.description.market_hash_name, wear: (c.parent_relationship_properties || []).find((p) => p.propertyid === 4)?.float_value ?? null,
    })),
  };
}

async function search() {
  const f = form();
  if (!f.q) return;
  store.set('stickerHunt', f);
  task?.cancel();
  const tk = (task = token());
  names = []; chunks = []; rows = []; left = 0; books = new Map(); page = 0; done = false;
  render();
  onBusy(true);
  try {
    info(L('stickerhunt.findingNames', { q: f.q }));
    names = await findNames(f.q, f.kind, () => tk.cancelled);
    if (tk.cancelled) return;
    if (!names.length) { info(L('stickerhunt.noNames', { q: f.q })); return; }
    const K = KINDS[f.kind];
    const filters = f.nosv ? { Quality: NO_SOUVENIR } : {};
    const price = f.min || f.max ? { eCurrency: steam.wallet().currency, ...(f.min ? { unMin: f.min } : {}), ...(f.max ? { unMax: f.max } : {}) } : null;
    for (let i = 0; i < names.length; i += CHUNK) {
      const part = names.slice(i, i + CHUNK);
      chunks.push({ qp: { appid: 730, accessoryFilters: { [K.acc]: part }, filters, ...(price ? { price } : {}) }, at: 0, total: null, more: true });
    }
    await more(tk);
  } catch (e) {
    ui.log(L('stickerhunt.error', { e: e.message }), 'err');
  } finally {
    if (task === tk) onBusy(false);
  }
}

/** every page of every part (a deal can be anywhere in the list, not only among the cheapest), then their prices */
async function more(tk = task) {
  if (!tk || !chunks.length) return;
  const own = tk === task && !tk.cancelled;
  if (!own) return;
  onBusy(true);
  try {
    const seen = new Set(rows.map((r) => r.id));
    for (const c of chunks) while (c.more && !tk.cancelled) {
      const ask = () => steam.searchDescriptions({ ...c.qp, start: c.at });
      let d = await ask();
      // Steam stays silent for a while now and then: longer pauses (the countdown in the info line), then on by itself
      for (const secs of SILENT_WAIT) {
        if (d || tk.cancelled) break;
        for (let s = secs; s > 0 && !tk.cancelled; s--) { info(L('stickerhunt.waitingForSteam', { secs: s })); await sleep(1000); }
        if (!tk.cancelled) d = await ask();
      }
      if (tk.cancelled) break;
      // silent even after that: not the end of the list, stopped where it is ("Wznów" goes on)
      if (!d) { ui.log(L('stickerhunt.noAnswer'), 'warn'); tk.cancel(); break; }
      const ls = d?.listings || [];
      c.total = d?.total_count ?? c.total ?? 0;
      c.at += ls.length;
      c.more = !!d?.more && ls.length > 0;
      for (const x of ls) { const r = parseListing(x); if (r?.hash && !seen.has(r.id)) { seen.add(r.id); rows.push(r); } }
      render();
    }
    await valueAll(tk);
    if (!tk.cancelled && !left && !chunks.some((c) => c.more)) { done = true; announce(); }
  } catch (e) {
    ui.log(L('stickerhunt.error', { e: e.message }), 'err');
  } finally {
    if (task === tk) onBusy(false);
    render();
  }
}

/**
 * The end of a long search is hard to see among the pages: a dialog with what was found, a line in the log, and a ✔
 * in the browser tab's title while you're on another tab (gone when you come back)
 */
function announce() {
  const shares = rows.map((r) => figures(r).share).filter((x) => x != null);
  const best = shares.length ? Math.min(...shares) : null;
  const msg = L('stickerhunt.doneMsg', { n: rows.length, best: best != null ? pct(best, 0) : '-' });
  ui.log(msg, 'ok');
  ui.ask(L('stickerhunt.doneTitle'), esc(msg), { ok: 'OK', cancel: null });
  if (document.hidden) {
    const title = document.title;
    document.title = `✔ ${L('stickerhunt.doneTitle')}`;
    document.addEventListener('visibilitychange', () => { document.title = title; }, { once: true });
  }
}

/** the cheapest listing of every skin and sticker on the list, from its order book (fast lane, shared cache) */
async function valueAll(tk) {
  const want = [...new Set(rows.flatMap((r) => [r.hash, ...r.acc.filter((a) => !scraped(a)).map((a) => a.hash)]))] // scraped stickers aren't priced.filter((h) => h && !books.has(h));
  left = want.length;
  let last = 0;
  for (const h of want) {
    if (tk.cancelled) break;
    try {
      const b = await prices.hist(730, h, BOOK_AGE);
      books.set(h, b?.lowestSell ?? null);
    } catch (e) {
      if (e.status === 429) { ui.log(L('stickerhunt.rateLimited'), 'warn'); break; }
      books.set(h, null);
    }
    left--;
    if (Date.now() - last > 800) { last = Date.now(); render(); }
  }
  if (!tk.cancelled) left = 0; // stopped: what's left is priced on "Resume"
}

const scraped = (a) => a.wear > 0;
/**
 * per listing: its plain price (cheapest same skin), the extra paid over it, what its stickers cost, the share.
 * Only stickers like new count: a scraped one is worth a fraction of a new one, and how much isn't known
 */
function figures(r) {
  const plain = books.get(r.hash);
  const vals = r.acc.filter((a) => !scraped(a)).map((a) => books.get(a.hash));
  const value = vals.reduce((s, v) => s + (v > 0 ? v : 0), 0);
  const priced = vals.every((v) => v !== undefined);
  const extra = plain > 0 ? Math.max(0, r.price - plain) : null;
  return { plain, value, priced, extra, share: extra != null && priced && value > 0 ? extra / value : null };
}

function render() {
  if (!el) return;
  const box = el.querySelector('#sh-table');
  el.querySelector('[data-sh="more"]').hidden = !(task?.cancelled && (chunks.some((c) => c.more) || left));
  const xmax = parsePrice(el.querySelector('#sh-xmax').value) || 0;
  const all = rows.map((r) => ({ r, f: figures(r) }));
  const shown = xmax ? all.filter(({ f }) => f.extra == null || f.extra <= xmax) : all;
  const total = chunks.reduce((s, c) => s + (c.total || 0), 0);
  if (names.length && chunks.length) {
    // the matching names in the tooltip, the line itself only says how far it got
    el.querySelector('#sh-info').title = names.map((n) => n.replace(/^(Sticker|Charm) \| /, '')).join('\n');
    const parts = [L('stickerhunt.shown', { shown: rows.length, total }), L('stickerhunt.namesCount', { n: names.length })];
    if (all.length > shown.length) parts.push(L('stickerhunt.hiddenByLimit', { n: all.length - shown.length }));
    if (left) parts.push(L('stickerhunt.pricing', { left }));
    if (done) parts.push(`✔ ${L('stickerhunt.doneShort')}`);
    info(parts.join(' · '));
  }
  if (!rows.length) { pager(1, 0); box.innerHTML = chunks.length && !chunks.some((c) => c.more) ? `<div class="empty">${L('stickerhunt.none')}</div>` : ''; return; }
  const want = new Set(names);
  const sorted = sort.apply(shown, {
    name: (x) => x.r.name, price: (x) => x.r.price, plain: (x) => (x.f.plain > 0 ? x.f.plain : null), extra: (x) => x.f.extra,
    value: (x) => (x.f.priced && x.f.value > 0 ? x.f.value : null), share: (x) => x.f.share,
  });
  const pages = Math.max(1, Math.ceil(sorted.length / PER_PAGE));
  page = Math.min(page, pages - 1);
  const list = sorted.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  pager(pages, sorted.length);
  const money = (v) => (v === undefined ? '<span class="sub">…</span>' : v > 0 ? steam.fmt(v) : '-');
  const short = (h) => esc(h.replace(/^(Sticker|Charm) \| /, ''));
  const th = (k, label, tip = '', num = true) => `<th data-shs="${k}"${num ? ' class="n"' : ''}${tip ? ` title="${esc(tip)}"` : ''}>${label}${sort.arrow(k)}</th>`;
  box.innerHTML = `<table><thead><tr>${th('name', L('stickerhunt.item'), '', false)}${th('price', L('stickerhunt.price'))}${th('plain', L('stickerhunt.plain'), L('stickerhunt.plainTip'))}
    ${th('extra', L('stickerhunt.extra'), L('stickerhunt.extraTip'))}<th>${L('stickerhunt.accessories')}</th>${th('value', L('stickerhunt.value'), L('stickerhunt.valueTip'))}
    ${th('share', L('stickerhunt.share'), L('stickerhunt.shareTip'))}</tr></thead><tbody>${list.map(({ r, f }) => {
    const sub = [r.float != null ? `float ${r.float.toFixed(4)}` : '', r.seed != null ? `seed ${r.seed}` : ''].filter(Boolean).join(' · ');
    // the same sticker several times (and as scraped): one line with ×n
    const counts = new Map();
    for (const a of r.acc) { const k = `${a.hash}|${scraped(a) ? Math.round(a.wear * 100) : ''}`; const c = counts.get(k); if (c) c.n++; else counts.set(k, { a, n: 1 }); }
    const acc = [...counts.values()].map(({ a, n }) => {
      const nm = `${want.has(a.hash) ? `<b>${short(a.hash)}</b>` : short(a.hash)}${n > 1 ? ` ×${n}` : ''}`;
      return scraped(a)
        ? `<div style="opacity:.6" title="${esc(L('stickerhunt.scrapedTip'))}">${nm}<span class="sub">${L('stickerhunt.scraped', { p: pct(a.wear, 0) })}</span></div>`
        : `<div>${nm}<span class="sub">${money(books.get(a.hash))}</span></div>`;
    }).join('');
    const cls = f.share == null ? '' : f.share <= 0.2 ? 'pos' : f.share >= 0.6 ? 'neg' : '';
    return `<tr><td>${ui.itemCell({ hash: r.hash, name: r.name, icon: r.icon, color: r.color, appid: 730, sub })}</td><td class="n"><b>${steam.fmt(r.price)}</b></td><td class="n">${money(f.plain)}</td>
      <td class="n">${f.extra == null ? '<span class="sub">…</span>' : steam.fmt(f.extra)}</td><td class="acc-l">${acc || '-'}</td><td class="n">${f.priced ? money(f.value) : '<span class="sub">…</span>'}</td>
      <td class="n ${cls}">${f.share == null ? '-' : pct(f.share, 0)}</td></tr>`;
  }).join('')}</tbody></table>`;
}

/** ‹ 1 2 … 7 8 9 … 20 › and "51-100 of 1014" */
function pager(n, total) {
  const box = el.querySelector('#sh-pg');
  if (n <= 1) { box.innerHTML = ''; return; }
  const nums = [...new Set([0, 1, page - 2, page - 1, page, page + 1, page + 2, n - 2, n - 1])].filter((i) => i >= 0 && i < n).sort((a, b) => a - b);
  let html = `<button class="b" data-shpg="${page - 1}" ${page ? '' : 'disabled'}>‹</button>`;
  nums.forEach((i, j) => {
    if (j && i - nums[j - 1] > 1) html += '<span class="sub">…</span>';
    html += `<button class="b ${i === page ? 'go' : ''}" data-shpg="${i}">${i + 1}</button>`;
  });
  html += `<button class="b" data-shpg="${page + 1}" ${page < n - 1 ? '' : 'disabled'}>›</button>`;
  html += `<span class="sub" style="margin-left:8px">${L('stickerhunt.range', { from: page * PER_PAGE + 1, to: Math.min(total, (page + 1) * PER_PAGE), total })}</span>`;
  box.innerHTML = html;
}

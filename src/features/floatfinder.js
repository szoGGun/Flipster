// "Float i wzory": listings of a skin found by Steam itself among ALL its listings (checked on real Steam 2026-11-29):
//  float   , the lowest or the highest floats on the market (Steam's float sort), or a float range (its float filter)
//  patterns, the known pattern seeds (💎: the built-in list, the community catalog, your own lines) of one skin: one
//            request per range of seeds (seeds close together are asked as one range, the rest is filtered out here)
// Every listing with its float, seed, price, photos, inspect link, "yours" and "seen for".
import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import {token} from '../core/jobs.js';
import {esc, parsePrice, toInput, shareTxt, fullFloat} from '../core/util.js';
import {floatRankOf, ensureFloatDb} from './floatcheck.js';
import {baseName} from '../core/analysis.js';
import {STARTER, parseUser, patternKey} from '../core/patterns.js';
import * as patterndb from './patterndb.js';
import {patternFor, patternChip, userPatterns} from './patternmark.js';
import {extras, floatDbLink} from './listingbits.js';
import * as casedb from './casedb.js';
import {L, locale} from '../core/i18n.js';

let el, task = null;
const sort = ui.sorter('none'); // 'none': the order Steam gave (by float; patterns: the best first)
let rows = [], state = null, running = false; // state: what the shown list is and how to get its next page
const plain = new Map(); // market name -> the cheapest listing of that variant (null: none / failed), from its order book
let chosen = null; // { base, hash } or { weapon }: what was picked from the suggestions or the "which one?" list
export const cancel = () => task?.cancel();

const WEARS = [['', 'any'], ['WearCategory0', 'Factory New'], ['WearCategory1', 'Minimal Wear'], ['WearCategory2', 'Field-Tested'], ['WearCategory3', 'Well-Worn'], ['WearCategory4', 'Battle-Scarred']];
// the weapons as Steam's filters group them; names are the English market names (what a skin's name starts with)
const WEAPONS = [
  ['pistols', ['CZ75-Auto', 'Desert Eagle', 'Dual Berettas', 'Five-SeveN', 'Glock-18', 'P2000', 'P250', 'R8 Revolver', 'Tec-9', 'USP-S', 'Zeus x27']],
  ['smgs', ['MAC-10', 'MP5-SD', 'MP7', 'MP9', 'P90', 'PP-Bizon', 'UMP-45']],
  ['rifles', ['AK-47', 'AUG', 'FAMAS', 'Galil AR', 'M4A1-S', 'M4A4', 'SG 553']],
  ['snipers', ['AWP', 'G3SG1', 'SCAR-20', 'SSG 08']],
  ['shotguns', ['MAG-7', 'Nova', 'Sawed-Off', 'XM1014']],
  ['mgs', ['M249', 'Negev']],
  ['knives', ['Bayonet', 'Bowie Knife', 'Butterfly Knife', 'Classic Knife', 'Falchion Knife', 'Flip Knife', 'Gut Knife', 'Huntsman Knife', 'Karambit', 'Kukri Knife', 'M9 Bayonet', 'Navaja Knife', 'Nomad Knife', 'Paracord Knife', 'Shadow Daggers', 'Skeleton Knife', 'Stiletto Knife', 'Survival Knife', 'Talon Knife', 'Ursus Knife']],
  ['gloves', ['Bloodhound Gloves', 'Broken Fang Gloves', 'Driver Gloves', 'Hand Wraps', 'Hydra Gloves', 'Moto Gloves', 'Specialist Gloves', 'Sport Gloves']],
];
const WEAPON_SET = new Set(WEAPONS.flatMap(([, ws]) => ws));
// the picker also offers every weapon ('*'), every gun (without knives and gloves) and every weapon of a group ('g:pistols')
const ALL = '*', GUNS = 'guns', GROUP = 'g:';
const NOT_GUNS = new Set(['knives', 'gloves']);
const weaponsOf = (v) => (v === ALL ? [...WEAPON_SET] : v === GUNS ? WEAPONS.filter(([g]) => !NOT_GUNS.has(g)).flatMap(([, ws]) => ws)
  : v?.startsWith(GROUP) ? WEAPONS.find(([g]) => GROUP + g === v)?.[1] || [] : v ? [v] : []);
const weaponLabel = (v) => (v === ALL ? L('floatfinder.allWeapons') : v === GUNS ? L('floatfinder.allGuns') : v?.startsWith(GROUP) ? L('floatfinder.allOfGroup', {group: L('floatfinder.group_' + v.slice(GROUP.length))}) : v);
const validWeapon = (v) => v === ALL || v === GUNS || WEAPON_SET.has(v) || WEAPONS.some(([g]) => GROUP + g === v);
const ASK_ABOVE = 300; // skins: a scan this big (half an hour and more for every weapon) is asked once
const PER_PAGE = 50; // table rows a page
// filters on the list found (no request): a weapon, a name, only rare floats, a top extra in zł / %
const flt = {weapon: '', q: '', rare: '', extra: 0, pct: 0};
let page = 0, onPage = []; // the page shown and its rows: "cheapest same" is fetched for these (one order book a variant)
// with a limit on the extra paid, every row the other filters keep needs its variant's price before it can be shown
let toPrice = [];
const LEVEL_RANK = {top: 0, user: 1, high: 2, mid: 3, low: 4};
const MAX_PAGES = 5; // a range of seeds is read at most this deep (100 listings)
const PER_SKIN_MAX = 100; // a whole weapon: at most this many listings of each skin (each 20 more = one request more)
const SEED_GAP = 5; // seeds at most this far apart are asked as one range

/** every pattern list together, one entry per skin: { key, skin (as written in the list), seeds: [{ seed, level }] } */
function patternSkins() {
  const all = [...parseUser(userPatterns()).entries, ...STARTER, ...(patterndb.entries() || [])];
  const by = new Map();
  for (const e of all) {
    const key = patternKey(e.skin);
    const x = by.get(key) || by.set(key, {key, skin: e.skin, seeds: new Map()}).get(key);
    if (/[A-Z]/.test(e.skin) && !/[A-Z]/.test(x.skin)) x.skin = e.skin; // the nicely written name when a list has it
    for (const t of e.tiers) for (const s of t.seeds) if (!x.seeds.has(s) || LEVEL_RANK[t.level] < LEVEL_RANK[x.seeds.get(s)]) x.seeds.set(s, t.level);
  }
  const title = (s) => s.replace(/(^|[\s|(-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  return [...by.values()].map((x) => ({key: x.key, skin: /[A-Z]/.test(x.skin) ? x.skin : title(x.skin), seeds: [...x.seeds].map(([seed, level]) => ({seed, level}))}))
    .sort((a, b) => a.skin.localeCompare(b.skin));
}
/** seeds → ranges [from, to]: neighbours up to SEED_GAP apart share one (the seeds between are filtered out later) */
export function seedRanges(seeds, gap = SEED_GAP) {
  const s = [...new Set(seeds)].sort((a, b) => a - b), out = [];
  for (const x of s) {const last = out[out.length - 1]; if (last && x - last[1] <= gap) last[1] = x; else out.push([x, x]);}
  return out;
}

const skinOptions = (skins) => skins.map((x) => `<option value="${esc(x.key)}">${esc(x.skin)} (${x.seeds.length})</option>`).join('');

const form = () => ({
  mode: el.querySelector('input[name="ff-mode"]:checked')?.value || 'float',
  q: el.querySelector('#ff-q').value.trim(),
  weapon: el.querySelector('#ff-weapon').value,
  per: Math.max(1, Math.min(PER_SKIN_MAX, parseInt(el.querySelector('#ff-per').value, 10) || 3)),
  wear: el.querySelector('#ff-wear').value,
  quality: el.querySelector('#ff-quality').value,
  how: el.querySelector('#ff-how').value,
  min: el.querySelector('#ff-min').value.trim(),
  max: el.querySelector('#ff-max').value.trim(),
  skin: el.querySelector('#ff-skin').value,
  level: el.querySelector('#ff-level').value,
  pmin: parsePrice(el.querySelector('#ff-pmin').value) || 0,
  pmax: parsePrice(el.querySelector('#ff-pmax').value) || 0,
});
/**
 * the price range for Steam (a little wider: its filter isn't exact to the grosz) and the exact check here, on the
 * price the buyer pays; null / everything without one
 */
const priceFor = (f) => (f.pmin || f.pmax ? {eCurrency: steam.wallet().currency, ...(f.pmin ? {unMin: Math.floor(f.pmin * 0.95)} : {}), ...(f.pmax ? {unMax: Math.ceil(f.pmax * 1.05)} : {})} : null);
const inPrice = (f) => (x) => (!f.pmin || x.price >= f.pmin) && (!f.pmax || x.price <= f.pmax);

export function mount(root) {
  el = root;
  ensureFloatDb().then(() => render()); // the skins' float ranges, for the float rarity column
  const s = store.get('floatFinder', {});
  const skins = patternSkins();
  // any wear; the per-skin choices (each skin its own worst / best wear); one wear for all, grouped apart
  const wearOpts = `<option value="">${L('floatfinder.anyWear')}</option>`
    + `<optgroup label="${esc(L('floatfinder.perSkinWear'))}"><option value="${WORST}">${L('floatfinder.worstWear')}</option><option value="${BEST}">${L('floatfinder.bestWear')}</option></optgroup>`
    + `<optgroup label="${esc(L('floatfinder.oneWear'))}">${WEARS.filter(([v]) => v).map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</optgroup>`;
  root.innerHTML = `
    <div class="sf ff-form">
    <div class="row2 sf-top">
      <span class="seg ff-mode">
        <label><input type="radio" name="ff-mode" value="float" ${s.mode !== 'pattern' ? 'checked' : ''}>${L('floatfinder.modeFloat')}</label>
        <label><input type="radio" name="ff-mode" value="pattern" ${s.mode === 'pattern' ? 'checked' : ''}>💎 ${L('floatfinder.modePattern')}</label>
      </span>
      <label data-ff="float" style="position:relative">${L('floatfinder.weapon')}<button type="button" class="msel" id="ff-weapon-btn"></button><input type="hidden" id="ff-weapon" value="${esc(validWeapon(s.weapon) ? s.weapon : '')}"><div class="msel-pop single" id="ff-weapon-pop" hidden></div></label>
      <label class="sf-q" data-ff="float" style="position:relative">${L('floatfinder.skin')}<input type="text" id="ff-q" autocomplete="off" placeholder="${esc(L('floatfinder.skinPlaceholder'))}" value="${esc(s.q || '')}"><div id="ff-sugg" class="sugg" hidden></div></label>
      <label class="sf-q" data-ff="pattern">${L('floatfinder.skin')}<select id="ff-skin">${skinOptions(skins)}</select></label>
      <label>${L('floatfinder.wear')}<select id="ff-wear">${wearOpts}</select></label>
      <label data-ff="float">${L('floatfinder.quality')}<select id="ff-quality"><option value="">${L('floatfinder.anyQuality')}</option><option value="normal">${L('floatfinder.normal')}</option><option value="strange">StatTrak™</option><option value="tournament">Souvenir</option></select></label>
    </div>
    <div class="row2 sf-lim">
      <label data-ff="float">${L('floatfinder.how')}<select id="ff-how"><option value="low">${L('floatfinder.lowest')}</option><option value="high">${L('floatfinder.highest')}</option><option value="range">${L('floatfinder.range')}</option></select></label>
      <label class="sf-from" data-ff="range">${L('floatfinder.floatRange')}<input id="ff-min" value="${esc(s.min || '')}" placeholder="${esc(L('floatfinder.from'))} 0.00"></label>
      <label class="sf-to" data-ff="range">&nbsp;<input id="ff-max" value="${esc(s.max || '')}" placeholder="${esc(L('floatfinder.to'))} 1.00"></label>
      <label data-ff="pattern" title="${esc(L('floatfinder.levelTip'))}">${L('floatfinder.level')}<select id="ff-level"><option value="top">${L('floatfinder.levelTop')}</option><option value="high">${L('floatfinder.levelHigh')}</option><option value="all">${L('floatfinder.levelAll')}</option></select></label>
      <label data-ff="weapon" title="${esc(L('floatfinder.perSkinTip'))}">${L('floatfinder.perSkin')}<input type="number" id="ff-per" min="1" max="${PER_SKIN_MAX}" value="${esc(String(s.per || 3))}"></label>
      <label class="sf-from" title="${esc(L('floatfinder.priceTip'))}">${L('floatfinder.price')}<input class="p" id="ff-pmin" value="${s.pmin ? esc(toInput(s.pmin)) : ''}" placeholder="${esc(L('floatfinder.from'))} zł"></label>
      <label class="sf-to" title="${esc(L('floatfinder.priceTip'))}">&nbsp;<input class="p" id="ff-pmax" value="${s.pmax ? esc(toInput(s.pmax)) : ''}" placeholder="${esc(L('floatfinder.to'))} zł"></label>
      <div class="sf-act"><button class="b red" data-ff-a="stop" hidden>■ Stop</button><button class="b go" data-ff-a="go">${L('floatfinder.search')}</button></div>
    </div>
    <style>
      #stt .ff-form .ff-mode{align-self:flex-end;height:32px;box-sizing:border-box;align-items:center}
      #stt .ff-form .row2 > label:has(#ff-per){width:110px}
      #stt .ff-form .row2 > label:has(#ff-how){min-width:170px}
      #stt .ff-form .row2 > label:has(#ff-level){min-width:200px}
      #stt .ff-form .sf-act{align-self:flex-end}
    </style>
    </div>
    <details><summary>${L('floatfinder.howDoesItWork')}</summary><div class="note" style="font-size:13px">${L('floatfinder.howItWorks')}</div></details>
    <div class="sub" id="ff-info" style="padding:8px 14px 6px"></div>
    <div class="row2" id="ff-filters" hidden style="padding:0 14px 8px;gap:8px 12px">
      <label>${L('floatfinder.fWeapon')}<select id="fff-weapon"><option value="">${L('floatfinder.fAll')}</option></select></label>
      <label>${L('floatfinder.fName')}<input type="search" id="fff-q" placeholder="${esc(L('floatfinder.fNamePlaceholder'))}" style="width:170px"></label>
      <label title="${esc(L('floatfinder.rarityTip'))}">${L('floatfinder.rarity')}<select id="fff-rare"><option value="">${L('floatfinder.fAll')}</option><option value="gold">${L('floatfinder.fGold')}</option><option value="diamond">💎 ${L('floatfinder.fDiamond')}</option></select></label>
      <label title="${esc(L('floatfinder.fExtraTip'))}">${L('floatfinder.fExtra')}<input class="p" id="fff-extra" placeholder="- zł" style="width:78px"></label>
      <label title="${esc(L('floatfinder.fExtraTip'))}">${L('floatfinder.fPct')}<input type="number" id="fff-pct" min="0" placeholder="- %" style="width:70px"></label>
    </div>
    <div class="tw" id="ff-table"></div>
    <div class="pg" id="ff-pg" style="display:flex;gap:4px;align-items:center;justify-content:center;padding:8px 14px;flex-wrap:wrap"></div>
    <div style="text-align:center;padding:10px"><button class="b" data-ff-a="more" hidden>${L('floatfinder.more')}</button></div>`;
  // the weapon list: its own drop-down (a native one can't show pictures), the silhouettes once the game data is in
  const weaponBtn = root.querySelector('#ff-weapon-btn'), weaponPop = root.querySelector('#ff-weapon-pop');
  let icons = casedb.cachedDb()?.weaponIcons || {};
  const pic = (w) => (icons[w] ? `<img src="${esc(icons[w])}" alt="">` : '');
  const drawWeapons = () => {
    const cur = root.querySelector('#ff-weapon').value;
    weaponBtn.innerHTML = cur ? `${pic(cur)}${esc(weaponLabel(cur))}` : esc(L('floatfinder.anyWeapon'));
    const opt = (v, inner) => `<div data-weapon="${esc(v)}" class="${v === cur ? 'on' : ''}">${inner}</div>`;
    weaponPop.innerHTML = opt('', esc(L('floatfinder.anyWeapon'))) + opt(ALL, `<b>${esc(L('floatfinder.allWeapons'))}</b>`) + opt(GUNS, `<b>${esc(L('floatfinder.allGuns'))}</b>`)
      + WEAPONS.map(([g, ws]) => `<div class="grp-h">${esc(L('floatfinder.group_' + g))}</div>${opt(GROUP + g, `<b>${esc(L('floatfinder.allOfGroup', {group: L('floatfinder.group_' + g)}))}</b>`)}${ws.map((w) => opt(w, `${pic(w)}${esc(w)}`)).join('')}`).join('');
  };
  drawWeapons();
  casedb.load().then((d) => {if (d?.weaponIcons) {icons = d.weaponIcons; drawWeapons();}}).catch(() => {});
  weaponBtn.addEventListener('click', () => {weaponPop.hidden = !weaponPop.hidden;});
  weaponPop.addEventListener('click', (e) => {
    e.preventDefault(); // inside a label: the click mustn't go to the button
    const d = e.target.closest('[data-weapon]');
    if (!d) return;
    root.querySelector('#ff-weapon').value = d.dataset.weapon;
    weaponPop.hidden = true;
    drawWeapons();
    apply();
  });
  root.addEventListener('click', (e) => {if (!e.target.closest('#ff-weapon-btn, #ff-weapon-pop')) weaponPop.hidden = true;});
  for (const [id, v] of [['#ff-wear', s.wear], ['#ff-quality', s.quality], ['#ff-how', s.how], ['#ff-skin', s.skin], ['#ff-level', s.level]]) if (v != null && [...root.querySelector(id).options].some((o) => o.value === v)) root.querySelector(id).value = v;
  let lastMode = null;
  const apply = () => {
    const f = form();
    // the lists can change meanwhile (your lines in the settings, the community catalog downloaded): read when shown
    if (f.mode === 'pattern' && lastMode !== 'pattern') {const sel = root.querySelector('#ff-skin'), v = sel.value; sel.innerHTML = skinOptions(patternSkins()); if ([...sel.options].some((o) => o.value === v)) sel.value = v;}
    lastMode = f.mode;
    const show = {float: f.mode === 'float', pattern: f.mode === 'pattern', range: f.mode === 'float' && f.how === 'range', weapon: f.mode === 'float' && !!f.weapon && !f.q};
    root.querySelectorAll('[data-ff]').forEach((x) => (x.hidden = !show[x.dataset.ff]));
  };
  root.addEventListener('change', apply);
  root.addEventListener('input', apply); // the skin field: "from each skin" shows only without one
  const filters = root.querySelector('#ff-filters');
  const readFilters = () => {
    flt.weapon = root.querySelector('#fff-weapon').value;
    flt.q = root.querySelector('#fff-q').value.trim();
    flt.rare = root.querySelector('#fff-rare').value;
    flt.extra = parsePrice(root.querySelector('#fff-extra').value) || 0;
    flt.pct = Math.max(0, parseFloat(root.querySelector('#fff-pct').value) || 0);
    page = 0;
    render();
  };
  filters.addEventListener('input', readFilters);
  filters.addEventListener('change', readFilters);
  apply();
  root.querySelector('#ff-q').addEventListener('keydown', (e) => {if (e.key === 'Enter') {root.querySelector('#ff-sugg').hidden = true; search();}});
  // the skins matching what's typed, as you type (one search request after a short pause)
  let sT = 0;
  root.querySelector('#ff-q').addEventListener('input', (e) => {chosen = null; clearTimeout(sT); sT = setTimeout(() => suggest(e.target.value), 450);});
  root.addEventListener('click', (e) => {
    const pick = e.target.closest('[data-ffpick]');
    if (pick) {
      chosen = JSON.parse(pick.dataset.ffpick);
      const known = chosen.weapon && validWeapon(chosen.weapon);
      if (known) {root.querySelector('#ff-weapon').value = chosen.weapon; drawWeapons();}
      root.querySelector('#ff-q').value = known ? '' : chosen.weapon || chosen.base;
      root.querySelector('#ff-sugg').hidden = true;
      search();
      return;
    }
    if (!e.target.closest('#ff-sugg, #ff-q')) root.querySelector('#ff-sugg').hidden = true;
    const th = e.target.closest('th[data-ffs]');
    if (th) {sort.click(th.dataset.ffs); page = 0; render(); return;}
    const pg = e.target.closest('[data-ffpg]');
    if (pg) {page = +pg.dataset.ffpg; render(); el.querySelector('#ff-table').scrollIntoView({block: 'start'}); return;}
    const a = e.target.closest('[data-ff-a]')?.dataset.ffA;
    if (a === 'go') search();
    if (a === 'stop') cancel();
    if (a === 'more') more();
  });
}

/** running or not: the Stop next to Szukaj (this tool's only one, the tab bar's stays for the scanner) */
function busy(on) {
  const b = el?.querySelector('[data-ff-a="stop"]');
  if (b) b.hidden = !on;
  // one search at a time: Szukaj (and "show more") are off until it ends or Stop is pressed
  el?.querySelectorAll('[data-ff-a="go"], [data-ff-a="more"]').forEach((x) => (x.disabled = on));
}
const info = (t) => {el.querySelector('#ff-info').innerHTML = t;};

/** the skin's tags for the chosen wear and quality (a knife's normal / StatTrak are ★ and ★ StatTrak™) */
// "the worst / best wear this skin has": from its float range in the game files (a skin ending at 0.40 has no
// Battle-Scarred, its worst is Well-Worn). Unknown range: no wear filter at all.
const WORST = 'worst', BEST = 'best';
const WEAR_EDGES = [0.07, 0.15, 0.38, 0.45]; // FN | MW | FT | WW | BS
const wearAt = (f) => WEAR_EDGES.filter((e) => f >= e).length; // 0 = FN … 4 = BS
function wearTag(hash, wear) {
  if (wear !== WORST && wear !== BEST) return wear;
  const range = casedb.floatRange(casedb.cachedDb(), hash);
  if (!range) return '';
  // the top of a range is never reached (a float under max), so the worst wear is the one just under it
  return `WearCategory${wear === WORST ? wearAt(range[1] - 1e-9) : wearAt(range[0])}`;
}
function tagsFor(hash, wear, quality) {
  const out = {};
  const w = wearTag(hash, wear);
  if (w) out.Exterior = [w];
  if (quality) out.Quality = [hash.startsWith('★') ? (quality === 'strange' ? 'unusual_strange' : 'unusual') : quality];
  return out;
}

const norm = (t) => String(t || '').toLowerCase().replace(/[|★™]/g, ' ').replace(/statTrak|souvenir/gi, ' ').replace(/\((factory new|minimal wear|field-tested|well-worn|battle-scarred)\)/g, ' ').replace(/\s+/g, ' ').trim();
/**
 * The skins a typed name may mean (English or your Steam language, any wear), one per item group, from the search:
 * [{ base, hash, name, icon, color }]. "USP-S" alone is every USP-S skin: the search lists the popular ones first.
 */
async function skinCandidates(text) {
  const clean = text.replace(/[|★]/g, ' ').replace(/\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)/i, ' ').replace(/\s+/g, ' ').trim();
  for (const lang of [steam.uiLanguage(), 'english']) {
    const d = await steam.marketSearchPage({appid: 730, strQuery: clean, count: 20}, lang).catch(() => null);
    const seen = new Set(), out = [];
    for (const r of d?.results || []) {
      if (!r.group || seen.has(r.group)) continue;
      seen.add(r.group);
      steam.noteGroup(r.hash_name, r.group);
      out.push({base: baseName(r.hash_name), hash: r.hash_name, name: r.name, icon: r.asset_description?.icon_url, color: r.asset_description?.name_color});
    }
    if (out.length) return out;
  }
  return [];
}
/** the one skin the text means: the picked one, the only match, or the one whose name is exactly what's typed; else null */
function pickSkin(text, cands) {
  if (chosen && norm(chosen.base) === norm(text)) return chosen;
  const t = norm(text);
  return cands.length === 1 ? cands[0] : cands.find((c) => norm(c.base) === t || norm(c.name) === t) || null;
}
/** the weapon part of a skin's name: "★ Karambit | Fade" → "Karambit" */
const weaponOf = (base) => String(base || '').split(' | ')[0].replace(/^★\s*/, '');
/** "all skins of this weapon" when the text is just a weapon's name ("USP-S"), first in the list */
// its icon: a skin of that weapon from Steam's CDN, turned into a plain grey silhouette (the shape is the weapon's)
const weaponRow = (text, cands) => {
  const c = cands.find((x) => norm(weaponOf(x.base)) === norm(text));
  if (!c) return '';
  const w = weaponOf(c.base);
  const pic = c.icon ? `<img src="https://community.cloudflare.steamstatic.com/economy/image/${esc(c.icon)}/62fx62f" style="filter:brightness(0) invert(.78)">` : '';
  return `<div data-ffpick="${esc(JSON.stringify({weapon: w, base: w}))}">${pic}<b>${esc(L('floatfinder.allOfWeapon', {weapon: w}))}</b></div>`;
};
const pickRow = (c) => `<div data-ffpick="${esc(JSON.stringify({base: c.base, hash: c.hash}))}"><img src="https://community.cloudflare.steamstatic.com/economy/image/${esc(c.icon || '')}/62fx62f"><span style="color:#${esc(c.color || 'c6d4df')}">${esc(c.base)}</span>${c.name && norm(c.name) !== norm(c.base) ? `<span class="p2">${esc(c.name.replace(/ \([^)]*\)$/, ''))}</span>` : ''}</div>`;
async function suggest(text) {
  const box = el.querySelector('#ff-sugg');
  if (text.trim().length < 3) {box.hidden = true; return;}
  const cands = await skinCandidates(text.trim());
  if (el.querySelector('#ff-q').value !== text) return; // typed on meanwhile
  box.innerHTML = cands.length ? weaponRow(text.trim(), cands) + cands.map(pickRow).join('') : `<div class="sub">${L('floatfinder.notFound', {q: esc(text.trim())})}</div>`;
  box.hidden = false;
}

async function search() {
  if (running) return; // Enter in the skin field while a search runs
  await ensureFloatDb();
  const f = form();
  store.set('floatFinder', f);
  task?.cancel();
  const tk = (task = token());
  rows = [];
  page = 0;
  state = null;
  running = true;
  el.querySelector('#ff-table').innerHTML = '';
  render();
  busy(true);
  try {
    if (f.mode === 'pattern') await findPatterns(f, tk);
    else await findFloats(f, tk);
  } catch (e) {
    state = null;
    info(`<span class="err">${esc(e.message)}</span>`);
    if (e.status === 429) ui.log(L('floatfinder.rateLimited'), 'warn');
  } finally {
    running = false;
    if (task === tk) busy(false);
    render();
  }
}

/** what to ask Steam for: the float sort, or the range sorted from its low end; null when the range is reversed */
function floatOpts(f) {
  const num = (v, d) => {const x = parseFloat(String(v).replace(',', '.')); return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : d;};
  if (f.how !== 'range') return {sort: steam.propertySort(steam.FLOAT, f.how === 'high')};
  const lo = num(f.min, 0), hi = num(f.max, 1);
  return hi >= lo ? {propertyFilters: steam.floatFilter(lo, hi), sort: steam.propertySort(steam.FLOAT)} : null;
}

async function findFloats(f, tk) {
  // a weapon picked and no skin typed: all its skins; a skin typed too: that skin of this weapon
  if (f.weapon && !f.q) return findWeapon(f, tk, f.weapon);
  if (WEAPON_SET.has(f.weapon) && !norm(f.q).startsWith(norm(f.weapon))) f = {...f, q: `${f.weapon} ${f.q}`};
  if (!f.q) return info(L('floatfinder.typeASkin'));
  if (chosen?.weapon && norm(chosen.weapon) === norm(f.q)) return findWeapon(f, tk, chosen.weapon);
  info(`<span class="spin"></span>${L('floatfinder.finding', {q: esc(f.q)})}`);
  const picked = chosen && norm(chosen.base) === norm(f.q) ? chosen : null;
  const cands = picked ? [] : await skinCandidates(f.q);
  if (tk.cancelled) return;
  const skin = picked || pickSkin(f.q, cands);
  if (!skin && !cands.length) return info(L('floatfinder.notFound', {q: esc(f.q)}));
  // several skins match ("USP-S"): which one, instead of guessing the first
  if (!skin) {
    info(L('floatfinder.whichOne', {q: esc(f.q), n: cands.length}));
    el.querySelector('#ff-table').innerHTML = `<div class="sugg" style="position:static;max-height:none;margin:0 14px">${weaponRow(f.q, cands)}${cands.map(pickRow).join('')}</div>`;
    return;
  }
  chosen = {base: skin.base, hash: skin.hash};
  const hash = skin.hash;
  const fo = floatOpts(f);
  if (!fo) return info(L('floatfinder.badRange'));
  const opts = {exact: false, tags: tagsFor(hash, f.wear, f.quality), ...fo, price: priceFor(f)};
  state = {kind: 'float', hash, base: skin.base, opts, start: 0, total: 0, more: false, f};
  // search() already marks the search as running: more() would refuse to start, so the page is fetched directly
  await nextPage();
}

/**
 * Every skin of a weapon (Steam sorts floats only within one skin): its skins from the search (in the chosen wear),
 * then the `per` lowest / highest floats (or the first in the range) of each skin, one request per 20, merged into
 * one list sorted by float.
 */
async function findWeapon(f, tk, weapon) {
  const fo = floatOpts(f);
  if (!fo) return info(L('floatfinder.badRange'));
  const list = weaponsOf(weapon), label = weaponLabel(weapon);
  const skins = new Map(); // group -> a market name of it
  // with a top price, the search leaves out skins whose cheapest listing is dearer anyway (its price filter works on
  // whole skins, so only the upper bound is safe: a skin cheap in another wear may still have this wear above `from`)
  const price = f.pmax ? {price: {eCurrency: steam.wallet().currency, unMax: Math.ceil(f.pmax * 1.05)}} : {};
  // an index loop, not list.entries(): Steam's Prototype.js replaces Array.prototype.entries with toArray
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (tk.cancelled) return;
    info(`<span class="spin"></span>${L('floatfinder.findingSkins', {weapon: esc(w)})}${list.length > 1 ? ` (${i + 1}/${list.length})` : ''}`);
    for (let start = 0, total = Infinity; start < total && start < 500 && !tk.cancelled;) {
      const d = await steam.marketSearchPage({appid: 730, strQuery: w, start, count: 100, ...(f.wear && f.wear !== WORST && f.wear !== BEST ? {filters: {Exterior: [f.wear]}} : {}), ...price}, 'english');
      const res = d.results || [];
      if (!res.length) break;
      total = d.total_count || 0;
      start += res.length;
      for (const r of res) {
        if (!r.group || skins.has(r.group) || norm(weaponOf(baseName(r.hash_name))) !== norm(w)) continue;
        steam.noteGroup(r.hash_name, r.group);
        skins.set(r.group, r.hash_name);
      }
    }
  }
  if (tk.cancelled) return;
  if (!skins.size) return info(L('floatfinder.notFound', {q: esc(label)}));
  // a scan of hundreds of skins: how many and about how long, once
  const reqs = skins.size * Math.ceil(f.per / steam.LISTINGS_PAGE);
  if (skins.size > ASK_ABOVE) {
    const mins = Math.max(1, Math.round((reqs * (steam.laneStats().quote || 1000)) / 60000));
    if (!(await ui.ask(L('floatfinder.bigScan'), L('floatfinder.bigScanAsk', {n: skins.size, reqs, mins}), {ok: L('floatfinder.search')}))) return info('');
  }
  state = {kind: 'weapon', weapon: label, done: 0, n: skins.size, per: f.per, empty: 0, failed: [], f, fo, high: f.how === 'high'};
  await scanSkins([...skins.values()], tk);
}

/** the `per` best listings of one skin (one request per 20); throws when Steam doesn't answer */
async function skinBest(hash, f, fo) {
  const got = [];
  for (let start = 0; got.length < f.per; start += steam.LISTINGS_PAGE) {
    const p = await steam.marketListings(730, hash, {exact: false, tags: tagsFor(hash, f.wear, f.quality), ...fo, price: priceFor(f), start});
    got.push(...p.listings.filter((x) => x.float != null && inPrice(f)(x)));
    if (!p.more || !p.listings.length) break;
  }
  return got.slice(0, f.per);
}
const TRIES = 3; // a skin Steam doesn't answer is asked again at the end of the queue, this many times in all
/**
 * the skins one after another into the list; a skin Steam doesn't answer goes to the end of the queue (by then it
 * usually answers); silent all TRIES times: its name is listed above the table
 */
async function scanSkins(queue, tk) {
  const {f, fo, high} = state;
  const tries = new Map(); // market name -> failed attempts
  for (let i = 0; i < queue.length && !tk.cancelled; i++) {
    const hash = queue[i];
    try {
      const got = await skinBest(hash, f, fo);
      rows = [...new Map([...rows, ...got].map((x) => [x.id, x])).values()].sort((a, b) => (high ? b.float - a.float : a.float - b.float));
      if (!got.length) state.empty++; // no listing in this wear / quality / price
      if (!tries.has(hash)) state.done++;
    } catch (e) {
      if (e.status === 429) throw e;
      const n = (tries.get(hash) || 0) + 1;
      if (n === 1) state.done++;
      tries.set(hash, n);
      if (n < TRIES) queue.push(hash); else state.failed.push(hash);
    }
    render();
  }
}

/** one more page of the float list into rows (the caller marks the search as running) */
async function nextPage() {
  const p = await steam.marketListings(730, state.hash, {...state.opts, start: state.start});
  state.total = p.total;
  state.more = p.more && p.listings.length > 0;
  state.start += steam.LISTINGS_PAGE;
  rows.push(...p.listings.filter((x) => inPrice(state.f)(x) && !rows.some((y) => y.id === x.id)));
}

/** "more": the next page of the float list */
async function more(tk = task) {
  if (!state || state.kind !== 'float' || running) return;
  if (!tk || tk.cancelled) tk = task = token();
  busy(true);
  running = true;
  try {
    await nextPage();
  } catch (e) {
    ui.log(L('floatfinder.error', {e: e.message}), 'err');
  } finally {
    running = false;
    if (task === tk) busy(false);
    render();
  }
}

async function findPatterns(f, tk) {
  const skin = patternSkins().find((x) => x.key === f.skin);
  if (!skin) return info(L('floatfinder.noPatternSkins'));
  const maxRank = f.level === 'top' ? LEVEL_RANK.user : f.level === 'high' ? LEVEL_RANK.high : 9;
  const seeds = skin.seeds.filter((x) => LEVEL_RANK[x.level] <= maxRank).map((x) => x.seed);
  if (!seeds.length) return info(L('floatfinder.noSeedsAtLevel'));
  const ranges = seedRanges(seeds);
  if (ranges.length > 25 && !(await ui.ask(L('floatfinder.modePattern'), L('floatfinder.manyRanges', {n: ranges.length, seeds: seeds.length}), {ok: L('floatfinder.search')}))) return;
  state = {kind: 'pattern', skin: skin.skin, done: 0, ranges: ranges.length, seeds: seeds.length, f};
  const tags = tagsFor(skin.skin, f.wear, '');
  for (const [a, b] of ranges) {
    if (tk.cancelled) break;
    for (let start = 0, page = 0; page < MAX_PAGES && !tk.cancelled; page++, start += steam.LISTINGS_PAGE) {
      const p = await steam.marketListings(730, skin.skin, {exact: false, tags, propertyFilters: steam.seedFilter(a, b), price: priceFor(f), start});
      // only the known seeds: a range may hold others between them
      for (const x of p.listings) if (inPrice(f)(x) && x.seed != null && patternFor(x.hash || skin.skin, x.seed) && !rows.some((y) => y.id === x.id)) rows.push(x);
      if (!p.more || !p.listings.length) break;
    }
    state.done++;
    render();
  }
}

/**
 * The cheapest listing of every variant on the list (its order book, kept a few minutes like everywhere): what a
 * copy with an ordinary float costs, so the extra paid for this float shows. One request a variant, not a listing.
 */
let pricing = false;
async function pricePlain(tk) {
  if (pricing) return;
  pricing = true;
  try {
    for (;;) {
      const h = toPrice.map((x) => x.hash).find((x) => x && !plain.has(x));
      if (!h || tk?.cancelled) break;
      plain.set(h, undefined);
      try {plain.set(h, (await prices.hist(730, h, 10 * 60000)).lowestSell || null);} catch (e) {plain.set(h, null); if (e.status === 429) break;}
      render();
    }
  } finally {pricing = false;}
}

const GOLD = 0.01, DIAMOND = 0.0001; // under 1%: gold; under 0.01% (one copy in 10 000): diamond
/** a share down to the tiny ones: "12%", "0,4%", "0,011%", "0,0008%" (two significant digits under 1%) */
const rareTxt = (x) => (x >= 0.01 ? shareTxt(x) : `${(x * 100).toLocaleString(locale(), {maximumSignificantDigits: 2, maximumFractionDigits: 8})}%`);
/** "a worse one have 0,3% of all copies" (gold under 1%, 💎 under 0,01%), with the skin's range and its extreme float */
function rarityCell(x, high) {
  if (!x) return '<span class="sub">-</span>';
  const {share, r} = x;
  const txt = rareTxt(share);
  const tip = L('floatfinder.rarityCellTip', {wear: r.wear, lo: r.lo.toFixed(3), hi: r.hi.toFixed(3), edge: (high ? r.hi : r.lo).toFixed(3), share: txt});
  const style = share < DIAMOND ? 'color:#8fe9ff;font-weight:700;text-shadow:0 0 6px rgba(143,233,255,.7)' : share < GOLD ? 'color:#e5b84c;font-weight:600' : '';
  return `<span title="${esc(tip)}" style="${style}">${share < DIAMOND ? '💎 ' : ''}${L(high ? 'floatfinder.worseHave' : 'floatfinder.betterHave', {share: txt})}</span>`;
}

function render() {
  if (!el) return;
  const box = el.querySelector('#ff-table');
  el.querySelector('[data-ff-a="more"]').hidden = !(state?.kind === 'float' && state.more);
  if (state?.kind === 'float') {
    const what = state.f.how === 'range' ? L('floatfinder.inRange', {min: state.f.min || '0', max: state.f.max || '1'}) : state.f.how === 'high' ? L('floatfinder.highestFirst') : L('floatfinder.lowestFirst');
    info(L('floatfinder.floatInfo', {hash: esc(state.base), total: state.total, shown: rows.length, what}));
  } else if (state?.kind === 'weapon') {
    const what = state.f.how === 'range' ? L('floatfinder.inRange', {min: state.f.min || '0', max: state.f.max || '1'}) : state.f.how === 'high' ? L('floatfinder.highestFirst') : L('floatfinder.lowestFirst');
    info(L('floatfinder.weaponInfo', {weapon: esc(state.weapon), done: state.done, n: state.n, per: state.per, shown: rows.length, what})
      + (state.empty ? ` ${L('floatfinder.weaponEmpty', {count: state.empty})}` : '')
      + (state.failed.length ? ` <span class="warn">${L('floatfinder.weaponFailed', {count: state.failed.length, tries: TRIES, names: esc(state.failed.map((h) => baseName(h)).join(', '))})}</span>` : ''));
  } else if (state?.kind === 'pattern') {
    info(L('floatfinder.patternInfo', {skin: esc(state.skin), seeds: state.seeds, done: state.done, ranges: state.ranges, found: rows.length}));
  }
  if (!rows.length) {onPage = []; el.querySelector('#ff-pg').innerHTML = ''; el.querySelector('#ff-filters').hidden = true; if (state && !running) box.innerHTML = `<div class="empty">${L('floatfinder.none')}</div>`; else if (state) box.innerHTML = ''; return;}
  // how rare the float is among ALL copies of this wear (Valve draws it evenly inside the skin's range): the share
  // with a better one (searching low) or a worse one (searching high); null without the skin's range
  const high = state?.f?.how === 'high';
  const rarity = (x) => {const r = x.float != null ? floatRankOf({float: x.float, hash: x.hash}) : null; return r ? {share: high ? 1 - r.lower : r.lower, r} : null;};
  // the filters: the weapons found fill their list; a row whose extra isn't known yet stays until its price comes
  const weaponsFound = [...new Set(rows.map((x) => weaponOf(baseName(x.hash))).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const wSel = el.querySelector('#fff-weapon');
  if (wSel.dataset.list !== weaponsFound.join('|')) {
    wSel.dataset.list = weaponsFound.join('|');
    wSel.innerHTML = `<option value="">${L('floatfinder.fAll')}</option>${weaponsFound.map((w) => `<option value="${esc(w)}">${esc(w)}</option>`).join('')}`;
    wSel.value = weaponsFound.includes(flt.weapon) ? flt.weapon : '';
  }
  el.querySelector('#ff-filters').hidden = false;
  const fq = norm(flt.q);
  const pre = rows.filter((x) => {
    if (flt.weapon && weaponOf(baseName(x.hash)) !== flt.weapon) return false;
    if (fq && !norm(x.hash).includes(fq)) return false;
    if (flt.rare) {const r = rarity(x); if (!r || r.share >= (flt.rare === 'diamond' ? DIAMOND : GOLD)) return false;}
    return true;
  });
  // a limit on the extra: a row shows once its variant's cheapest price says it passes (it used to show and then
  // drop out, pulling the next unchecked row onto the page, one by one); those prices are fetched for the whole list
  const byExtra = !!(flt.extra || flt.pct);
  toPrice = byExtra ? pre : []; // without the limit: only the page shown (set below, once the page is known)
  const unknown = (x) => x.hash && plain.get(x.hash) === undefined; // not asked yet or on its way (failed = null)
  const kept = pre.filter((x) => {
    const p = plain.get(x.hash);
    if (byExtra && unknown(x)) return false;
    if (byExtra && p > 0) {
      const extra = x.price - p;
      if (flt.extra && extra > flt.extra) return false;
      if (flt.pct && (extra / p) * 100 > flt.pct) return false;
    }
    return true;
  });
  const base = state?.kind === 'pattern'
    ? [...kept].sort((a, b) => (LEVEL_RANK[patternFor(a.hash, a.seed)?.level] ?? 9) - (LEVEL_RANK[patternFor(b.hash, b.seed)?.level] ?? 9) || a.price - b.price)
    : kept;
  if (kept.length < rows.length) el.querySelector('#ff-info').insertAdjacentHTML('beforeend', ` <b>${L('floatfinder.fShown', {kept: kept.length, all: rows.length})}</b>`);
  const waiting = byExtra ? new Set(pre.filter(unknown).map((x) => x.hash)) : null;
  if (waiting?.size) el.querySelector('#ff-info').insertAdjacentHTML('beforeend', ` <span class="sub">${L('floatfinder.fPricing', {left: waiting.size, all: new Set(pre.map((x) => x.hash).filter(Boolean)).size})}</span>`);
  const extraOf = (x) => {const p = plain.get(x.hash); return p > 0 ? x.price - p : null;};
  const list = sort.apply(base, {
    name: (x) => x.hash || '', float: (x) => x.float, seed: (x) => x.seed, price: (x) => x.price,
    rarity: (x) => rarity(x)?.share ?? null,
    plain: (x) => plain.get(x.hash) || null, extra: extraOf, share: (x) => {const p = plain.get(x.hash); return p > 0 ? (x.price - p) / p : null;},
  });
  // a sortable header (a click: highest first, again: lowest first); numbers right-aligned
  const th = (k, label, {right = false, tip = ''} = {}) => `<th data-ffs="${k}"${tip ? ` title="${esc(tip)}"` : ''} style="cursor:pointer;white-space:nowrap${right ? ';text-align:right' : ''}">${label}${sort.arrow(k)}</th>`;
  const n = 'style="text-align:right;white-space:nowrap"';
  // the extra over the cheapest copy of the same variant: green when the float costs little more, red when a lot
  const cells = (x) => {
    const p = plain.get(x.hash);
    if (p === undefined) return `<td ${n}><span class="sub">…</span></td><td ${n}></td><td ${n}></td>`;
    if (!p) return `<td ${n}>-</td><td ${n}></td><td ${n}></td>`;
    const extra = x.price - p, share = extra / p;
    const cls = extra <= 0 || share <= 0.05 ? 'pos' : share >= 0.5 ? 'neg' : '';
    return `<td ${n}>${steam.fmt(p)}</td><td ${n} class="${cls}">${extra > 0 ? steam.fmt(extra) : L('floatfinder.cheapestItself')}</td><td ${n} class="${cls}">${extra > 0 ? `+${Math.round(share * 100)}%` : '0%'}</td>`;
  };
  if (!list.length) {onPage = []; el.querySelector('#ff-pg').innerHTML = ''; box.innerHTML = `<div class="empty">${L('floatfinder.fNone')}</div>`; return;}
  page = Math.max(0, Math.min(page, Math.ceil(list.length / PER_PAGE) - 1));
  onPage = list.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  box.innerHTML = `<table><thead><tr>${th('name', L('floatfinder.item'))}${th('float', 'Float')}${th('rarity', L('floatfinder.rarity'), {tip: L('floatfinder.rarityTip')})}${th('seed', 'Seed')}${th('price', L('floatfinder.price'), {right: true})}
    ${th('plain', L('floatfinder.plain'), {right: true, tip: L('floatfinder.plainTip')})}${th('extra', L('floatfinder.extra'), {right: true, tip: L('floatfinder.extraTip')})}${th('share', L('floatfinder.extraPct'), {right: true, tip: L('floatfinder.extraTip')})}<th></th></tr></thead><tbody>${onPage.map((x) => `<tr>
    <td>${ui.itemCell({hash: x.hash, name: x.name, icon: x.icon, color: x.color, appid: 730, inspect: x.inspect})}</td>
    <td style="white-space:nowrap">${fullFloat(x.float)}<div class="sub">${floatDbLink(x.hash, state?.f?.how === 'high')}</div></td>
    <td style="white-space:nowrap">${rarityCell(rarity(x), high)}</td>
    <td>${x.seed ?? '-'} ${patternChip(patternFor(x.hash, x.seed))}</td>
    <td ${n}><b>${steam.fmt(x.price)}</b></td>
    ${cells(x)}
    <td>${extras({...x, inspect: null})}</td></tr>`).join('')}</tbody></table>`;
  pager(list.length);
  if (!byExtra) toPrice = onPage;
  if (toPrice.some((x) => x.hash && !plain.has(x.hash))) pricePlain(task);
}

/** ‹ 1 2 … 9 › under the table, and "41-60 of 135" */
function pager(total) {
  const box = el.querySelector('#ff-pg'), n = Math.ceil(total / PER_PAGE);
  if (n <= 1) {box.innerHTML = ''; return;}
  const nums = [...new Set([0, 1, page - 2, page - 1, page, page + 1, page + 2, n - 2, n - 1])].filter((i) => i >= 0 && i < n).sort((a, b) => a - b);
  let html = `<button class="b" data-ffpg="${page - 1}" ${page ? '' : 'disabled'}>‹</button>`;
  nums.forEach((i, j) => {
    if (j && i - nums[j - 1] > 1) html += '<span class="sub">…</span>';
    html += `<button class="b ${i === page ? 'on' : ''}" data-ffpg="${i}">${i + 1}</button>`;
  });
  html += `<button class="b" data-ffpg="${page + 1}" ${page < n - 1 ? '' : 'disabled'}>›</button><span class="sub" style="margin-left:8px">${page * PER_PAGE + 1}-${Math.min(total, (page + 1) * PER_PAGE)} ${L('floatfinder.of')} ${total}</span>`;
  box.innerHTML = html;
}


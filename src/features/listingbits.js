// What every table of market listings shows next to a listing (float checker, sticker finder, float and pattern
// finder): its photos, "inspect in game", whether it's yours, and since when Flipster has seen it on the market.
// Steam doesn't tell when a listing was made and its ids are random (checked 2026-11-29), so the first time Flipster
// saw a listing is remembered: a lower bound of its age, true but not the listing date.
import * as ui from '../core/ui.js';
import * as store from '../core/store.js';
import {esc, wearOf} from '../core/util.js';
import {baseName} from '../core/analysis.js';
import {cachedDb} from './casedb.js';
import {L, dec} from '../core/i18n.js';

const seen = store.bucket('seenListings'); // listingid -> when Flipster first saw it (ms)
const HOUR = 3600000, DAY = 24 * HOUR;
const KEEP = 30 * DAY, MAX = 20000;

/** when this listing was first seen (now, the first time it is asked) */
export function firstSeen(id) {
  if (!id) return null;
  let t = seen.get(id);
  if (!t) {t = Date.now(); seen.set(id, t);}
  return t;
}
/** forget listings not seen for a month, and the oldest beyond MAX; called with the other caches' housekeeping */
export function prune() {
  const all = seen.all(), lim = Date.now() - KEEP;
  let keys = Object.keys(all).filter((k) => all[k] < lim);
  for (const k of keys) delete all[k];
  const left = Object.keys(all);
  if (left.length > MAX) {keys = left.sort((a, b) => all[a] - all[b]).slice(0, left.length - MAX); for (const k of keys) delete all[k];}
  seen.replace(all);
}

/** "seen for 3 days": only once it's been at least an hour ('' before, nothing worth saying yet) */
function seenTag(id) {
  const t = firstSeen(id);
  const age = Date.now() - t;
  if (!(age >= HOUR)) return '';
  const span = age < DAY ? `${Math.floor(age / HOUR)} h` : age < 10 * DAY ? `${dec(age / DAY, 1)} d` : `${Math.floor(age / DAY)} d`;
  return `<span class="sub" title="${esc(L('listingbits.seenTip', {when: new Date(t).toLocaleString()}))}">${L('listingbits.seenFor', {span})}</span>`;
}

const WEAR_RANGE = {'Factory New': [0, 0.07], 'Minimal Wear': [0.07, 0.15], 'Field-Tested': [0.15, 0.38], 'Well-Worn': [0.38, 0.45], 'Battle-Scarred': [0.45, 1]};
/**
 * CSFloat's FloatDB (all copies it ever saw, not only listed ones) for this skin, wear and quality, sorted from the
 * lowest float (high: from the highest), the link its own site builds. '' when the game data doesn't know the skin.
 */
export function floatDbLink(hash, high = false) {
  const ids = cachedDb()?.skinIds?.[baseName(hash).toLowerCase()];
  if (!ids) return '';
  const [min, max] = WEAR_RANGE[wearOf(hash)] || [0, 1];
  const category = /StatTrak™/.test(hash) ? 2 : /^Souvenir /.test(hash) ? 3 : 1;
  const url = `https://csfloat.com/db?defIndex=${ids[0]}&paintIndex=${ids[1]}&category=${category}&min=${min}&max=${max}&order=${high ? -1 : 1}`;
  return `<a class="acc" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(L('listingbits.floatDbTip'))}">FloatDB ↗</a>`;
}

/** 📷 · 👁 · "yours" · "seen for …" for a listing from steam.parseMarketListing */
export function extras(l) {
  return [
    ui.photosBtn(l.images, l.name || l.hash || ''),
    ui.inspectBtn(l.inspect),
    l.mine ? `<span class="chipst mid" title="${esc(L('listingbits.yoursTip'))}">${L('listingbits.yours')}</span>` : '',
    seenTag(l.id),
  ].filter(Boolean).join(' ');
}

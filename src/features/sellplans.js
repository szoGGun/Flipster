import * as ui from '../core/ui.js';
import * as steam from '../core/steam.js';
import * as prices from '../core/prices.js';
import * as store from '../core/store.js';
import { settings } from '../core/store.js';
import { isLeader } from '../core/jobs.js';
import { parsePrice, toInput, esc, lockUntil, fmtWhen } from '../core/util.js';
import { MIN_BUYER } from '../core/fees.js';
import { sellMany } from './relist-engine.js';
import * as sig from './sellsignals.js';
import { adviceOf, unitPrice } from './inventory.js';
import { L } from '../core/i18n.js';

// Planned sales of trade-locked items: made in Ekwipunek, shown in Moje oferty, listed by the tab that runs the
// automations once the lock is over.
// hash → { appid, qty, until, mode: 'advice' | 'fixed', price, min, at }: listed once the lock is over (the leader tab
// checks every minute while any Steam page with Flipster is open); every listing still needs the Steam app confirmation
const sellPlans = store.bucket('sellPlans');
const sellRules = store.bucket('sellRules');
// what the Ekwipunek tab does when a plan changes (redraw) or copies got listed (reload); set by inventory.js
let hooks = { render: () => {}, reload: () => {} };
export const setPlanHooks = (h) => { hooks = { ...hooks, ...h }; };
export const planOf = (hash) => sellPlans.get(hash) || null;
export const planChip = (it) => {
  const p = planOf(it.hash);
  if (!p) return '';
  const how = (p.mode === 'fixed' ? L('inventory.for', { price: steam.fmt(p.price) }) : L('inventory.atTheSuggestedPrice', { min: p.min != null ? `, min. ${steam.fmt(p.min)}` : '' })) + (p.guard ? L('inventory.thenTheAutomationWatchesThe') : '');
  return `<span class="sig plan" data-q="plan" title="${esc(L('inventory.plannedSaleClickToChange', { until: fmtWhen(p.until), how, qty: p.qty > 1 ? L('inventory.ofPcs', { qty: p.qty }) : '' }))}">⏰ ${L('inventory.illList')} ${esc(fmtWhen(p.until))}</span>`;
};

export async function planDialog(g) {
  const it = g.rep, f = steam.fmt;
  const old = planOf(it.hash);
  const until = lockUntil(it.lock);
  const h = await prices.hist(it.appid, it.hash).catch(() => null);
  const a = adviceOf(it, h);
  const today = a?.price ?? unitPrice(it).v ?? null;
  const html = `${esc(it.name)}${g.qty > 1 ? ` <b>×${g.qty}</b>` : ''}
    <div class="sub" style="margin:4px 0 10px">${L('inventory.lockedUntilThenFlipsterLists', { until: esc(fmtWhen(until)) })}</div>
    <label style="display:flex;gap:8px;align-items:center;margin:6px 0"><input type="radio" name="pl-m" value="advice" ${old?.mode !== 'fixed' ? 'checked' : ''}> ${L('inventory.suggestedPriceOfTheUnlock')}${today ? ` <span class="sub">(${L('inventory.today')}: ${f(today)})</span>` : ''}</label>
    <label class="sub" style="display:flex;gap:8px;align-items:center;margin:0 0 6px 26px">${L('inventory.notBelow')} <input class="p" id="pl-min" value="${toInput(old?.min ?? null)}" placeholder="${L('inventory.noLimit')}" style="width:90px"> zł</label>
    <label style="display:flex;gap:8px;align-items:center;margin:6px 0"><input type="radio" name="pl-m" value="fixed" ${old?.mode === 'fixed' ? 'checked' : ''}> ${L('inventory.fixedPrice')} <input class="p" id="pl-price" value="${toInput(old?.price ?? today ?? null)}" style="width:80px"> zł <span class="sub">${L('inventory.theBuyerPays')}</span></label>
    ${g.qty > 1 ? `<label style="display:flex;gap:8px;align-items:center;margin:10px 0 0">${L('inventory.howMany')} <input type="number" id="pl-qty" min="1" max="${g.qty}" value="${Math.min(old?.qty ?? g.qty, g.qty)}" style="width:70px"> ${L('inventory.of')} ${g.qty}</label>` : ''}
    <label style="display:flex;gap:8px;align-items:flex-start;margin:12px 0 0"><input type="checkbox" id="pl-guard" ${old?.guard ? 'checked' : ''} style="margin-top:2px"><span>${L('inventory.afterListingLetTheAutomation')}<br><span class="sub">${L('inventory.itUndercutsCheaperOnesBut')}${settings.autoRelist ? '' : L('inventory.theAutomationIsOffNow')}</span></span></label>
    ${old ? `<label style="display:flex;gap:8px;align-items:center;margin:12px 0 0"><input type="checkbox" id="pl-del"> ${L('inventory.removeThisPlan')}</label>` : ''}`;
  const r = await ui.ask(old ? L('inventory.salePlan') : L('inventory.planASale'), html, {
    ok: old ? L('inventory.save') : L('inventory.plan'),
    collect: (m) => ({
      del: !!m.querySelector('#pl-del')?.checked,
      guard: !!m.querySelector('#pl-guard')?.checked,
      mode: m.querySelector('input[name="pl-m"]:checked')?.value || 'advice',
      min: parsePrice(m.querySelector('#pl-min').value),
      price: parsePrice(m.querySelector('#pl-price').value),
      qty: Math.max(1, Math.min(g.qty, parseInt(m.querySelector('#pl-qty')?.value, 10) || g.qty)),
    }),
    onOpen: (m) => {
      // typing a price picks its option
      m.querySelector('#pl-price').addEventListener('input', () => { m.querySelector('input[value="fixed"]').checked = true; });
      m.querySelector('#pl-min').addEventListener('input', () => { m.querySelector('input[value="advice"]').checked = true; });
    },
  });
  if (!r) return;
  if (r.del) { sellPlans.del(it.hash); ui.log(L('inventory.salePlanRemoved', { hash: it.hash })); hooks.render(); return; }
  if (r.mode === 'fixed' && (isNaN(r.price) || r.price < MIN_BUYER)) return ui.log(L('inventory.enterAFixedPriceE'), 'warn');
  const min = r.mode === 'advice' && !isNaN(r.min) && r.min >= MIN_BUYER ? r.min : null;
  if (r.guard && r.mode !== 'fixed' && min == null) return ui.log(L('inventory.theAutomationNeedsALower'), 'warn');
  sellPlans.set(it.hash, { name: it.name, icon: it.icon, color: it.color, appid: it.appid || 730, qty: r.qty, until, mode: r.mode, price: r.mode === 'fixed' ? r.price : null, min, guard: r.guard, at: Date.now() });
  ui.log(L('inventory.plannedTheSaleOfFor', { hash: it.hash, qty: r.qty > 1 ? ` ×${r.qty}` : '', until: fmtWhen(until), mode: r.mode === 'fixed' ? L('inventory.for', { price: f(r.price) }) : L('inventory.atTheSuggestedPrice', { min: min != null ? L('inventory.notBelow2', { min: f(min) }) : '' }), guard: r.guard ? L('inventory.thenTheAutomationWatchesThe') : '' }), 'ok');
  hooks.render();
}

let planBusy = false;
/** every minute: plans whose lock is over → the sellable copies are listed (only the leader tab, so never twice) */
async function planTick() {
  if (planBusy || !isLeader()) return;
  const due = Object.entries(sellPlans.all()).filter(([, p]) => (!p.until || p.until <= Date.now()) && !(p.nextTry > Date.now()));
  if (!due.length) return;
  planBusy = true;
  let listedAny = false;
  try {
    if (!(await steam.ensureLogin())) return;
    const invs = new Map();
    for (const [hash, p] of due) {
      const appid = +p.appid || 730;
      if (!invs.has(appid)) invs.set(appid, await steam.inventory(undefined, appid, appid === 753 ? 6 : 2).catch(() => null));
      const inv = invs.get(appid);
      if (!inv) continue;
      const copies = inv.filter((i) => i.hash === hash && i.marketable).slice(0, p.qty || 1);
      if (!copies.length) {
        // the lock ended but nothing to sell (not moved yet, or the item is gone): keep trying for 3 days, every minute
        // for the first half hour, then every 10 minutes (each check reads the whole inventory, Steam's strictest limit)
        if (p.until && Date.now() - p.until > 3 * 86400000) { sellPlans.del(hash); ui.log(L('inventory.plannedSaleOf3Days', { hash }), 'warn'); }
        else if (p.until && Date.now() - p.until > 30 * 60000) sellPlans.set(hash, { ...p, nextTry: Date.now() + 10 * 60000 });
        continue;
      }
      let price = p.mode === 'fixed' ? p.price : null, note = '';
      if (p.mode !== 'fixed') {
        try { await sig.ensure([{ hash, appid }]); } catch { /* the advice works without the history too */ }
        const h = await prices.hist(appid, hash).catch(() => null);
        const a = h ? adviceOf(copies[0], h) : null;
        price = a?.price ?? p.min ?? null;
        if (p.min != null && price < p.min) { price = p.min; note = L('inventory.raisedToYourMinimum'); }
      }
      if (price == null || price < MIN_BUYER) {
        if (!p.warnAt || Date.now() - p.warnAt > 30 * 60000) { sellPlans.set(hash, { ...p, warnAt: Date.now() }); ui.log(L('inventory.plannedSaleOfNoMarket', { hash }), 'warn'); }
        continue;
      }
      sellPlans.del(hash); // before listing: another round mustn't list the same copies again
      const r = await sellMany(copies.map((item) => ({ item, price, amount: 1 })), { log: (m, c) => ui.log(`${L('inventory.plannedSale')}: ${m}`, c) });
      ui.log(L('inventory.plannedSaleOfListedOf', { hash, ok: r.ok, copies: copies.length, price: steam.fmt(price), note, confirm: r.confirm ? L('inventory.confirmInTheSteamApp') : '' }), r.ok ? 'ok' : 'err');
      if (r.ok) {
        listedAny = true;
        // from now on the auto-relist looks after it: the rule of this item gets "auto" and the floor of the plan
        const floor = p.mode === 'fixed' ? p.price : p.min;
        if (p.guard && floor != null) {
          sellRules.patch(hash, { auto: true, min: floor });
          ui.log(L('inventory.theAutomationWatchesThePrice', { hash, floor: steam.fmt(floor), autoRelist: settings.autoRelist ? '' : L('inventory.theAutomationIsOffTurn') }), settings.autoRelist ? 'ok' : 'warn');
        }
      }
      else sellPlans.set(hash, p); // nothing listed: the plan stays for the next round
    }
  } catch (e) {
    ui.log(`${L('inventory.plannedSale')}: ${e.message}`, 'warn');
  } finally { planBusy = false; }
  if (listedAny) hooks.reload(); // the Ekwipunek tab shows the new state
}
/** started once from main: the plans run whether or not the Ekwipunek tab was opened */
export function startSellPlans() {
  setTimeout(planTick, 20000);
  setInterval(planTick, 60000);
}

// Contract expiry — what a real broker does when a futures/options month ends.
//
//  1. Options and futures (kind 'option' / 'future'): once the contract's last
//     session has closed on its expiry date, every open position is SETTLED and
//     any pending order on it is cancelled.
//       options -> cash-settled at intrinsic value against the underlying's last
//                  price (OTM options settle at 0)
//       futures -> the contract's last traded price
//  2. MCX commodities (GOLD, CRUDEOIL, …): each watch-list instrument is pinned to
//     ONE futures month (instruments.expiry). When that month expires, holders are
//     settled at its last price and only THEN does the instrument roll to the next
//     month. It used to roll silently, so clients saw a profit/loss jump (the gap
//     between months) that never happened in the market.
//
// Settlement goes through settleFill — the same path as a client's own sell — so
// wallet, holdings, P&L and the ledger stay consistent. Runs every minute.
const { all, get, run, tx } = require('./db');
const { settleFill, round2, notifyUser, notifyAdmin, activity } = require('./util');
const market = require('./marketdata');
const { contractExpired } = require('./markethours');

const inr = (n) => '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const alerted = new Set(); // instrument ids we already warned the admin about

// Close every open position in one instrument at `px`. Returns what was settled.
async function settleInstrument(inst, px, label) {
  const cancelled = await run(
    "UPDATE orders SET status = 'Cancelled', reject_reason = ? WHERE instrument_id = ? AND status = 'Pending'",
    `Contract expired (${label})`, inst.id);
  const holders = await all('SELECT user_id FROM holdings WHERE instrument_id = ? AND qty > 0', inst.id);
  const done = [];
  for (const { user_id: userId } of holders) {
    try {
      const r = await tx(async () => {
        const cur = await get('SELECT * FROM holdings WHERE user_id = ? AND instrument_id = ? FOR UPDATE', userId, inst.id);
        if (!cur || cur.qty <= 0) return null;
        const ins = await run(
          `INSERT INTO orders (user_id, instrument_id, side, qty, price, ltp_at_order, feed_status_at_order, status)
           VALUES (?, ?, 'SELL', ?, ?, ?, 'EXPIRY', 'Executed')`,
          userId, inst.id, cur.qty, px, px);
        const row = await get('SELECT o.*, i.symbol FROM orders o JOIN instruments i ON i.id = o.instrument_id WHERE o.id = ?', ins.lastInsertRowid);
        const res = await settleFill(row, px, cur.qty, null);
        return { qty: cur.qty, pnl: res.pnl, orderId: ins.lastInsertRowid };
      });
      if (!r) continue;
      done.push({ userId, ...r });
      const lots = inst.lot_size > 1 ? `${round2(r.qty / inst.lot_size)} lot${r.qty / inst.lot_size === 1 ? '' : 's'}` : `${r.qty}`;
      const msg = `${inst.symbol} expired (${label}). Your ${lots} was settled at ${inr(px)} — P&L ${inr(r.pnl)}.`;
      activity(userId, 'EXPIRY_SETTLEMENT', msg);
      notifyUser(userId, 'EXPIRY_SETTLEMENT', 'Contract Expired — Position Settled', msg, 'orders', r.orderId);
    } catch (e) {
      console.error(`[expiry] settling ${inst.symbol} for user ${userId} failed:`, e.message);
    }
  }
  if (done.length || cancelled.changes) {
    notifyAdmin('EXPIRY_SETTLEMENT', `Expiry: ${inst.symbol}`,
      `${label} — settled ${done.length} position(s) at ${inr(px)}${cancelled.changes ? `, cancelled ${cancelled.changes} pending order(s)` : ''}.`);
    console.log(`[expiry] ${inst.symbol}: settled ${done.length} position(s) @ ${px}`);
  }
  return done;
}

const openInterestOf = async (id) => Number((await get(
  `SELECT (SELECT COUNT(*) FROM holdings WHERE instrument_id = ? AND qty > 0)
        + (SELECT COUNT(*) FROM orders WHERE instrument_id = ? AND status IN ('Pending','Executing')) AS n`, id, id)).n);

// --- 1. options & futures -----------------------------------------------------
async function settleDerivatives(now) {
  const rows = await all(
    `SELECT i.* FROM instruments i
      WHERE i.kind IN ('option','future') AND i.expiry IS NOT NULL
        AND (EXISTS (SELECT 1 FROM holdings h WHERE h.instrument_id = i.id AND h.qty > 0)
          OR EXISTS (SELECT 1 FROM orders o WHERE o.instrument_id = i.id AND o.status IN ('Pending','Executing')))`);
  const out = [];
  for (const inst of rows) {
    if (!contractExpired(inst, now)) continue;
    const px = market.settlementPrice(inst);
    if (px == null || !(px >= 0)) {
      if (!alerted.has(inst.id)) {
        alerted.add(inst.id);
        notifyAdmin('EXPIRY_NO_PRICE', `Expiry: no price for ${inst.symbol}`,
          `${inst.symbol} has expired but there is no settlement price yet. Positions stay open until one is available.`);
      }
      continue;
    }
    const label = inst.kind === 'option' ? `cash-settled at intrinsic value, underlying ${inst.underlying}` : 'final settlement';
    out.push({ symbol: inst.symbol, px, settled: await settleInstrument(inst, px, label) });
  }
  return out;
}

// --- 2. MCX months --------------------------------------------------------------
async function rollCommodities(now) {
  const out = [];
  for (const inst of await all("SELECT * FROM instruments WHERE kind = 'commodity'")) {
    if (!inst.expiry) {
      // First run: pin the month the feed is pricing right now.
      const front = market.commodityFrontMonth(inst.symbol);
      if (front) {
        await run('UPDATE instruments SET expiry = ? WHERE id = ?', front, inst.id);
        market.setCommodityMonth(inst.symbol, front);
        console.log(`[expiry] ${inst.symbol} pinned to the ${front} futures month`);
      }
      continue;
    }
    if (!contractExpired(inst, now)) continue;
    const next = market.commodityNextMonth(inst.symbol, inst.expiry);
    if (await openInterestOf(inst.id)) {
      const px = market.settlementPrice(inst);
      if (!(px > 0)) continue; // wait for a price; never settle on nothing
      const settled = await settleInstrument(inst, px, `MCX ${inst.expiry} futures month ended`);
      out.push({ symbol: inst.symbol, px, settled });
      if (await openInterestOf(inst.id)) continue; // something failed — don't roll under it
    }
    if (!next) { console.warn(`[expiry] ${inst.symbol}: no next month listed yet`); continue; }
    await run('UPDATE instruments SET expiry = ? WHERE id = ?', next, inst.id);
    market.setCommodityMonth(inst.symbol, next);
    notifyAdmin('CONTRACT_ROLL', `${inst.symbol} rolled to ${next}`,
      `The ${inst.expiry} month expired; ${inst.symbol} now trades the ${next} futures month.`);
    console.log(`[expiry] ${inst.symbol}: rolled ${inst.expiry} -> ${next}`);
  }
  return out;
}

let busy = false;
async function runOnce(now = new Date()) {
  if (busy) return null;
  busy = true;
  try {
    const derivatives = await settleDerivatives(now);
    const commodities = market.activeFeedMode() === 'angel' ? await rollCommodities(now) : [];
    return { derivatives, commodities };
  } catch (e) {
    console.error('[expiry] run failed:', e.message);
    return null;
  } finally {
    busy = false;
  }
}

function startExpiryEngine() {
  setInterval(() => { runOnce().catch(() => {}); }, 60000).unref?.();
  setTimeout(() => { runOnce().catch(() => {}); }, 20000);
}

module.exports = { startExpiryEngine, runOnce, settleInstrument, rollCommodities };

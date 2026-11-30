// Markets / Discover data — Groww/Zerodha-style: live indices, top movers,
// IPO calendar, and an options (F&O) chain derived from the live underlying.
// Stocks & indices are REAL live data; IPO and option-premium figures are
// representative (no free live source) and flagged as such in the response.
const express = require('express');
const { all, get, run } = require('../db');
const { requireAuth } = require('../auth');
const market = require('../marketdata');
const opt = require('../options');

const router = express.Router();
const round2 = (n) => Math.round(n * 100) / 100;

// Live index strip.
router.get('/markets/indices', requireAuth, (req, res) => {
  res.json({ indices: market.getIndices(), as_of: market.publicHealth().last_tick_at });
});

// Market Pulse — a confidence read computed from real market breadth (how many
// of the ~136 live stocks are up), with an advisory blurb. Advisory only.
router.get('/markets/pulse', requireAuth, (req, res) => {
  const qs = market.snapshot().quotes;
  const up = qs.filter((q) => q.change_pct >= 0).length;
  const breadth = qs.length ? up / qs.length : 0.5;
  const confidence = Math.max(18, Math.min(92, Math.round(38 + breadth * 58)));
  const idx = market.getIndices()[0];
  const idxDir = idx ? (idx.change_pct >= 0 ? 'firm' : 'under pressure') : 'mixed';
  const laggards = [...qs].sort((a, b) => a.change_pct - b.change_pct).slice(0, 2).map((q) => q.symbol);
  const leaders = [...qs].sort((a, b) => b.change_pct - a.change_pct).slice(0, 2).map((q) => q.symbol);
  let advisory;
  if (breadth >= 0.6) advisory = `Breadth is strong — ${up}/${qs.length} names higher and large-caps ${idxDir}. ${leaders.join(' & ')} lead; keep ~15% in reserve for dips.`;
  else if (breadth >= 0.45) advisory = `A mixed tape — ${up}/${qs.length} names up, large-caps ${idxDir}. ${laggards.join(' & ')} lag; consider trimming strength and staying selective.`;
  else advisory = `Risk-off — only ${up}/${qs.length} names higher and large-caps ${idxDir}. ${laggards.join(' & ')} weak; favour reserves and avoid chasing.`;
  res.json({ confidence, breadth: Math.round(breadth * 100), advisory, up, total: qs.length, note: 'Advisory only — orders route to the manual desk for review.' });
});

// Top gainers / losers / most-active — computed from the live quote snapshot.
router.get('/markets/movers', requireAuth, (req, res) => {
  const qs = market.snapshot().quotes.map((q) => ({
    instrument_id: q.instrument_id, symbol: q.symbol, name: q.name, ltp: q.ltp,
    change_pct: q.change_pct, change: round2(q.ltp - q.prev_close), volume: q.volume,
  }));
  const byChg = [...qs].sort((a, b) => b.change_pct - a.change_pct);
  res.json({
    gainers: byChg.slice(0, 6),
    losers: byChg.slice(-6).reverse(),
    active: [...qs].sort((a, b) => b.volume - a.volume).slice(0, 6),
    as_of: market.publicHealth().last_tick_at,
  });
});

// --- IPO calendar (representative) -------------------------------------------
// Deterministic list so the UI is stable; dates are relative to "today".
function iso(daysFromNow) {
  const d = new Date();
  d.setDate(d.getDate() + daysFromNow);
  return d.toISOString().slice(0, 10);
}
const IPOS = [
  { name: 'Aurelia Technologies', symbol: 'AURELIA', status: 'Open', price_band: [415, 438], lot: 34, issue_size: '₹1,240 Cr', open: iso(-1), close: iso(2), listing: iso(6), subscribed: 3.8, gmp: 62, category: 'Mainboard' },
  { name: 'Nimbus Logistics', symbol: 'NIMBUS', status: 'Open', price_band: [128, 135], lot: 108, issue_size: '₹560 Cr', open: iso(0), close: iso(3), listing: iso(7), subscribed: 1.4, gmp: 11, category: 'Mainboard' },
  { name: 'Vertex Green Energy', symbol: 'VERTEXGRN', status: 'Upcoming', price_band: [72, 76], lot: 195, issue_size: '₹310 Cr', open: iso(4), close: iso(7), listing: iso(11), subscribed: 0, gmp: 8, category: 'SME' },
  { name: 'Sapphire Foods Retail', symbol: 'SAPPHRET', status: 'Upcoming', price_band: [560, 590], lot: 25, issue_size: '₹2,100 Cr', open: iso(6), close: iso(9), listing: iso(13), subscribed: 0, gmp: 95, category: 'Mainboard' },
  { name: 'Orbit Fintech', symbol: 'ORBITFIN', status: 'Listed', price_band: [310, 330], lot: 45, issue_size: '₹880 Cr', open: iso(-9), close: iso(-6), listing: iso(-2), subscribed: 12.6, gmp: 0, listed_at: 402, category: 'Mainboard' },
  { name: 'Meridian Pharma', symbol: 'MERIDPHA', status: 'Listed', price_band: [188, 198], lot: 75, issue_size: '₹640 Cr', open: iso(-12), close: iso(-9), listing: iso(-5), subscribed: 6.1, gmp: 0, listed_at: 176, category: 'Mainboard' },
];

router.get('/markets/ipos', requireAuth, (req, res) => {
  const withDerived = IPOS.map((i) => ({
    ...i,
    gain_pct: i.status === 'Listed' && i.listed_at ? round2(((i.listed_at - i.price_band[1]) / i.price_band[1]) * 100) : null,
    min_investment: i.price_band[1] * i.lot,
  }));
  res.json({ ipos: withDerived, note: 'IPO calendar is representative sample data (no free live IPO feed).' });
});

// --- Options (F&O) chain, derived from the live underlying -------------------
// Premiums come from the shared model so the chain and a traded contract price
// identically. Accepts ?expiry= so the chain re-prices for the chosen expiry.
function underlyingSpotKind(symbol) {
  const idx = market.getIndices().find((i) => i.symbol === symbol);
  if (idx) return { spot: idx.ltp, kind: 'index' };
  const q = market.snapshot().quotes.find((x) => x.symbol === symbol);
  // For an MCX commodity the "spot" is its pinned futures month's price — MCX
  // options are options on that future.
  if (q) return { spot: q.ltp, kind: q.kind === 'commodity' ? 'commodity' : 'stock', quote: q };
  // Currency pairs have no spot quote here — the near futures month stands in.
  const cur = market.currencyPairs().find((c) => c.symbol === String(symbol).toUpperCase());
  if (cur) return { spot: cur.ltp, kind: 'currency', quote: cur };
  return null;
}
const exchangeFor = (underlying, kind) => (kind === 'commodity' ? 'MCX' : kind === 'currency' ? 'CDS'
  : String(underlying).toUpperCase() === 'SENSEX' ? 'BFO' : 'NFO');

// Exchange lot size for an underlying's options: the live Angel One instrument
// master first, the dated snapshot in options.js second. null = the exchange
// lists no options on it, so Finvora must not offer a chain either.
function optionLot(symbol, kind, isoExpiry) {
  if (market.hasRealOptions(symbol) === false) return null; // master loaded: none listed
  return market.realOptionLot(symbol, isoExpiry) ?? opt.lotSizeFor(symbol, kind);
}
const noOptions = (symbol) => `${symbol} has no exchange-listed options.`;

router.get('/markets/options', requireAuth, async (req, res) => {
  const symbol = String(req.query.symbol || 'NIFTY 50');
  const us = underlyingSpotKind(symbol);
  if (!us) return res.status(404).json({ error: 'Unknown underlying.' });
  if (optionLot(symbol, us.kind) == null) return res.status(404).json({ error: noOptions(symbol) });
  const spot = us.spot;
  // Real exchange expiries when SmartAPI is live; computed ones otherwise.
  const realExp = market.realExpiries(symbol);
  const expiries = realExp.length ? realExp.slice(0, 6) : opt.upcomingExpiries();
  const expiry = expiries.includes(req.query.expiry) ? req.query.expiry : expiries[0];
  const lot_size = optionLot(symbol, us.kind, expiry);

  // The strikes the exchange actually lists, when known; the model ladder otherwise.
  const picked = opt.pickStrikes(market.realStrikes(symbol, expiry), spot);
  let atm, step, strikes;
  if (picked) ({ atm, step, strikes } = picked);
  else {
    step = opt.strikeStep(spot);
    atm = opt.atmStrike(spot, step);
    strikes = [];
    for (let n = -6; n <= 6; n++) strikes.push(atm + n * step);
  }

  // Pull the genuine chain (premium + OI + IV). No-op unless the feed is Angel One.
  const live = await market.refreshOptionChain(symbol, expiry).catch(() => false);

  // With the real strike list, a side the exchange doesn't list is null — never a
  // model price someone could trade (e.g. COALINDIA 374.75 is listed as a put only).
  const ceListed = picked ? new Set(market.realStrikes(symbol, expiry, 'CE')) : null;
  const peListed = picked ? new Set(market.realStrikes(symbol, expiry, 'PE')) : null;

  const rows = [];
  let realCount = 0;
  for (const strike of strikes) {
    const ce = market.liveOption(symbol, expiry, strike, 'CE');
    const pe = market.liveOption(symbol, expiry, strike, 'PE');
    if (ce || pe) realCount += 1;
    const side = (v, isCall) => {
      const listed = isCall ? ceListed : peListed;
      if (listed && !listed.has(strike)) return null;
      return v
        ? { ltp: v.ltp, oi: v.oi, iv: v.iv, change_pct: v.prevClose ? round2(((v.ltp - v.prevClose) / v.prevClose) * 100) : 0, real: true }
        : { ltp: opt.premium(spot, strike, isCall, expiry), oi: opt.openInterest(spot, strike), change_pct: 0, real: false };
    };
    rows.push({ strike, call: side(ce, true), put: side(pe, false), atm: strike === atm });
  }
  const exch = exchangeFor(symbol, us.kind);
  res.json({
    symbol, kind: us.kind, exchange: exch, spot, atm, step, lot_size, expiry, expiries, rows,
    lot_unit: us.quote?.lot_unit || null, quote_unit: us.quote?.quote_unit || null,
    underlying_expiry: us.kind === 'commodity' ? us.quote?.expiry || null : null,
    real: live && realCount > 0,
    note: live && realCount > 0
      ? `Live ${exch === 'MCX' ? 'MCX' : exch === 'BFO' ? 'BSE' : 'NSE'} option chain (real premiums, open interest and IV).`
      : 'Option premiums are model-derived from the live spot (representative, not a live options feed).',
  });
});

// Ensure a tradable instruments row exists for one option contract, then return
// its live quote. The client calls this when the customer taps a strike, then
// places the trade via the normal /orders endpoint with the returned id — so the
// entire order/execution/holding/portfolio pipeline works unchanged for options.
//
// Returns { inst } or { status, error }.
async function ensureOptionInstrument({ underlying, expiry, strike, opt_type }) {
  const us = underlyingSpotKind(underlying);
  if (!us) return { status: 404, error: 'Unknown underlying for options.' };
  const lot = optionLot(underlying, us.kind, expiry);
  if (lot == null) return { status: 404, error: noOptions(underlying) };
  // With the live master loaded, only contracts the exchange really lists.
  const realExp = market.realExpiries(underlying);
  if (realExp.length && !realExp.includes(expiry)) {
    return { status: 400, error: `Expiry ${expiry} is not listed on the exchange for ${underlying}.` };
  }
  // Check the strike for THIS side — some strikes are listed as a put only.
  if (market.realStrikes(underlying, expiry).length
      && !market.realStrikes(underlying, expiry, opt_type).includes(Number(strike))) {
    return { status: 400, error: `${underlying} ${strike} ${opt_type} is not listed on the exchange for this expiry.` };
  }
  const sym = opt.contractSymbol(underlying, expiry, strike, opt_type);
  let inst = await get('SELECT * FROM instruments WHERE symbol = ?', sym);
  if (!inst) {
    const prem = opt.premium(us.spot, strike, opt_type === 'CE', expiry);
    const name = `${underlying} ${strike} ${opt_type} · ${opt.expiryLabel(expiry)}`;
    const exch = exchangeFor(underlying, us.kind);
    await run(`INSERT INTO instruments (symbol, name, exchange, base_price, kind, underlying, opt_type, strike, expiry, lot_size)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      sym, name, exch, prem, 'option', underlying, opt_type, Number(strike), expiry, lot);
    inst = await get('SELECT * FROM instruments WHERE symbol = ?', sym);
  } else if (Number(inst.lot_size) !== lot) {
    // Contract row created under the old guessed lot. Repair it — unless someone
    // holds it or has an order working on it: their quantity was bought in the
    // old lot, and re-lotting under them would strand a part-lot they could not
    // sell. Those rows keep the old lot until the position closes or expires.
    const open = await get(
      `SELECT (SELECT COUNT(*) FROM holdings WHERE instrument_id = ? AND qty > 0) AS h,
              (SELECT COUNT(*) FROM orders WHERE instrument_id = ? AND status IN ('Pending','Executing')) AS o`,
      inst.id, inst.id);
    if (Number(open.h) === 0 && Number(open.o) === 0) {
      await run('UPDATE instruments SET lot_size = ? WHERE id = ?', lot, inst.id);
      console.log(`[options] ${sym}: lot ${inst.lot_size} -> ${lot} (exchange lot)`);
      inst = { ...inst, lot_size: lot };
    } else {
      console.warn(`[options] ${sym}: keeping old lot ${inst.lot_size} (exchange lot is ${lot}) — open position/order on it`);
    }
  }
  market.registerOption(inst); // so getQuote() can price it synchronously
  market.touchContract(inst.id); // keep its premium live while the ticket is open
  return { inst };
}

router.post('/markets/options/select', requireAuth, async (req, res) => {
  const { underlying, expiry, strike, opt_type } = req.body || {};
  if (!underlying || !expiry || !(Number(strike) > 0) || !['CE', 'PE'].includes(opt_type)) {
    return res.status(400).json({ error: 'Invalid option selection.' });
  }
  const r = await ensureOptionInstrument({ underlying, expiry, strike: Number(strike), opt_type });
  if (r.error) return res.status(r.status).json({ error: r.error });
  const { inst } = r;
  const q = market.getQuote(inst.id);
  const uq = underlyingSpotKind(inst.underlying)?.quote; // MCX: "1 kg", "₹ / 10 g"
  res.json({
    instrument_id: inst.id, symbol: inst.symbol, name: inst.name, lot_size: inst.lot_size,
    underlying: inst.underlying, opt_type: inst.opt_type, strike: inst.strike, expiry: inst.expiry,
    ltp: q ? q.ltp : inst.base_price,
    lot_unit: uq?.kind === 'commodity' ? uq.lot_unit : null, quote_unit: uq?.kind === 'commodity' ? uq.quote_unit : null,
  });
});

// --- Futures -----------------------------------------------------------------
// Every listed month for an index / F&O stock / MCX commodity, at live exchange
// prices. Futures need the real feed — there is no honest model for the basis —
// so outside Angel mode this answers 503 instead of guessing.
const futSymbol = (underlying, expiry) =>
  `${String(underlying).replace(/\s+/g, '').toUpperCase().replace(/^NIFTY50$/, 'NIFTY')} ${opt.expiryLabel(expiry)} FUT`;

router.get('/markets/futures', requireAuth, async (req, res) => {
  const symbol = String(req.query.symbol || 'NIFTY 50');
  const us = underlyingSpotKind(symbol);
  if (!us) return res.status(404).json({ error: 'Unknown underlying.' });
  if (market.activeFeedMode() !== 'angel') {
    return res.status(503).json({ error: 'Futures need the live exchange feed, which is not connected right now.' });
  }
  if (!market.hasRealFutures(symbol)) return res.status(404).json({ error: `${symbol} has no exchange-listed futures.` });
  const months = await market.futuresChain(symbol);
  // The commodity's watch-list instrument IS its pinned month — point that row at
  // it instead of creating a second instrument for the same contract.
  const pinned = us.kind === 'commodity' ? us.quote?.expiry : null;
  const existing = await all("SELECT id, expiry FROM instruments WHERE kind = 'future' AND underlying = ?", symbol);
  const idByExp = new Map(existing.map((r) => [r.expiry, r.id]));
  res.json({
    symbol, kind: us.kind, exchange: exchangeFor(symbol, us.kind),
    spot: us.kind === 'currency' ? (months[0]?.ltp ?? null) : us.spot, // currency: near month
    lot_unit: us.quote?.lot_unit || null, quote_unit: us.quote?.quote_unit || null,
    rows: months.map((m) => ({
      ...m,
      symbol: futSymbol(symbol, m.expiry),
      instrument_id: m.expiry === pinned ? us.quote.instrument_id : (idByExp.get(m.expiry) || null),
      watchlist: m.expiry === pinned,
    })),
  });
});

async function ensureFutureInstrument({ underlying, expiry }) {
  const us = underlyingSpotKind(underlying);
  if (!us) return { status: 404, error: 'Unknown underlying for futures.' };
  if (market.activeFeedMode() !== 'angel') return { status: 503, error: 'Futures need the live exchange feed, which is not connected right now.' };
  if (us.kind === 'commodity' && us.quote?.expiry === expiry) {
    // the pinned MCX month: trade the watch-list instrument itself
    const inst = await get('SELECT * FROM instruments WHERE id = ?', us.quote.instrument_id);
    return { inst };
  }
  const months = await market.futuresChain(underlying);
  const m = months.find((x) => x.expiry === expiry);
  if (!m) return { status: 400, error: `No ${underlying} futures contract is listed for ${expiry}.` };
  if (!(m.ltp > 0)) return { status: 503, error: 'Live price for this futures contract is unavailable right now.' };
  const sym = futSymbol(underlying, expiry);
  let inst = await get('SELECT * FROM instruments WHERE symbol = ?', sym);
  if (!inst) {
    await run(`INSERT INTO instruments (symbol, name, exchange, base_price, kind, underlying, expiry, lot_size)
         VALUES (?,?,?,?,?,?,?,?)`,
      sym, `${underlying} Futures · ${opt.expiryLabel(expiry)}`, exchangeFor(underlying, us.kind), m.ltp,
      'future', underlying, expiry, m.lot_size);
    inst = await get('SELECT * FROM instruments WHERE symbol = ?', sym);
  }
  market.registerFuture(inst);
  market.touchContract(inst.id);
  return { inst };
}

router.post('/markets/futures/select', requireAuth, async (req, res) => {
  const { underlying, expiry } = req.body || {};
  if (!underlying || !/^\d{4}-\d{2}-\d{2}$/.test(String(expiry || ''))) {
    return res.status(400).json({ error: 'Invalid futures selection.' });
  }
  const r = await ensureFutureInstrument({ underlying: String(underlying), expiry: String(expiry) });
  if (r.error) return res.status(r.status).json({ error: r.error });
  const { inst } = r;
  const q = market.getQuote(inst.id);
  res.json({
    instrument_id: inst.id, symbol: inst.symbol, name: inst.name, kind: inst.kind, lot_size: inst.lot_size,
    underlying: inst.underlying || underlying, expiry: inst.expiry, ltp: q ? q.ltp : null,
    lot_unit: q?.lot_unit || null, quote_unit: q?.quote_unit || null,
  });
});

// Underlyings for the F&O page, with what each one has: options and/or futures.
// Only what the exchange actually lists (not NIFTY IT, not the non-F&O stocks).
router.get('/markets/underlyings', requireAuth, (req, res) => {
  const flags = (symbol, kind) => ({
    has_options: optionLot(symbol, kind) != null,
    has_futures: market.hasRealFutures(symbol),
  });
  const indices = market.getIndices()
    .map((i) => ({ symbol: i.symbol, name: i.symbol, kind: 'index', ltp: i.ltp, change_pct: i.change_pct, ...flags(i.symbol, 'index') }))
    .filter((u) => u.has_options || u.has_futures);
  const commodities = market.snapshot().quotes
    .filter((q) => q.kind === 'commodity')
    .map((q) => ({ symbol: q.symbol, name: q.name, kind: 'commodity', ltp: q.ltp, change_pct: q.change_pct, expiry: q.expiry, ...flags(q.symbol, 'commodity') }))
    .filter((u) => u.has_options || u.has_futures);
  const stocks = market.snapshot().quotes
    .filter((q) => (q.kind || 'equity') === 'equity')
    .map((q) => ({ symbol: q.symbol, name: q.name, kind: 'stock', ltp: q.ltp, change_pct: q.change_pct, ...flags(q.symbol, 'stock') }))
    .filter((u) => u.has_options || u.has_futures);
  // NSE currency futures (INR pairs) — futures only, listed last.
  const currency = market.currencyPairs().filter((c) => c.has_futures);
  // Order on the F&O page: indices, F&O stocks, MCX commodities, then currency.
  res.json({ underlyings: [...indices, ...stocks, ...commodities, ...currency] });
});

module.exports = { router };

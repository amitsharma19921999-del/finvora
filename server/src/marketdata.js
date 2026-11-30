// Live Market Data Integration (BPD Stage 9, Sections 6/8/10/11.2).
// Modes:
//   sim   — built-in tick-by-tick simulator (free, default): random-walk LTP,
//           bid/ask, day high/low around seeded NSE-style base prices.
//   yahoo — free real quotes (no API key) polled from Yahoo Finance for .NS
//           symbols; falls back to DELAYED status on fetch errors.
// Feed health: LIVE | DELAYED | DOWN, logged to feed_health_log for the Feed
// Health Monitor Report; DOWN triggers the "Feed Disconnected" admin alert.
const config = require('./config');
const { all, run, setting, SEED_COMMODITIES } = require('./db');
// MCX contract multiplier per commodity (GOLD 100 = 1 kg at ₹/10 g). Used for MCX
// futures AND options — Angel's lotsize for MCX is the unit-dropped trading unit.
const MCX_MULT = Object.fromEntries(SEED_COMMODITIES.map(([s, , , lot]) => [s, lot]));
const { emit } = require('./realtime');
const { notifyAdmin } = require('./util');
const opt = require('./options');
const angel = require('./feeds/angel');

// Rotating outbound proxy for market-data requests (masks/rotates the origin IP
// when PROXY_URLS is configured; direct connection otherwise). Uses undici's
// ProxyAgent (built into Node) as the fetch dispatcher.
let _agents = null, _proxyIdx = 0;
function nextDispatcher() {
  if (!config.proxyUrls.length) return undefined;
  if (!_agents) {
    try { const { ProxyAgent } = require('undici'); _agents = config.proxyUrls.map((u) => new ProxyAgent(u)); }
    catch { _agents = []; }
  }
  if (!_agents.length) return undefined;
  return _agents[_proxyIdx++ % _agents.length];
}
// fetch wrapper that routes through the (rotating) proxy when configured.
function pfetch(url, opts = {}) {
  const d = nextDispatcher();
  return fetch(url, d ? { ...opts, dispatcher: d } : opts);
}

const quotes = new Map();  // symbol -> quote
// feed (Yahoo) symbol -> quotes[]. One-to-MANY: a mini and its full-size parent
// track the same international contract (GOLD, GOLDM and GOLDPETAL are all GC=F),
// so a 1:1 map would leave every contract but the last one frozen at base_price.
const byYsym = new Map();
const candles = new Map(); // symbol -> [{ t, o, h, l, c, v }] of 1-minute base candles

// Live market indices (Groww/Zerodha-style strip). Yahoo tickers with ^ prefix.
const INDEX_DEFS = [
  { symbol: 'NIFTY 50', y: '^NSEI', base: 24100 },
  { symbol: 'NIFTY BANK', y: '^NSEBANK', base: 51800 },
  { symbol: 'SENSEX', y: '^BSESN', base: 79200 },
  { symbol: 'NIFTY IT', y: '^CNXIT', base: 37600 },
  { symbol: 'NIFTY FIN', y: 'NIFTY_FIN_SERVICE.NS', base: 23200 },
];
// --- Commodities (MCX-style contracts) ----------------------------------------
// There is no free official MCX price feed. These track the REAL international
// futures contract (COMEX/NYMEX, via the same free Yahoo endpoint) and convert to
// INR using the live USDINR rate and the Indian quotation unit. They are genuine
// market prices, but they exclude Indian import duty and local basis, so they are
// an INDICATIVE reference — NOT the official MCX settlement price. Every such
// quote carries `indicative: true` so the UI can label it.
const OZ = 31.1034768; // grams per troy ounce
const LB = 0.45359237; // kg per pound
// `unit` converts the international price (USD per troy ounce / barrel / mmBtu /
// pound) into the Indian QUOTATION unit. Mini and micro contracts quote in the
// same unit as their full-size parent, so they share its conversion — GOLDPETAL
// is the exception, quoted per GRAM rather than per 10 g.
//
// `lot` is the physical trading unit exactly as brokers (Angel, Zerodha) print it
// — "1 kg", "100 g". It is display-only: the maths uses lot_size (see db.js),
// e.g. GOLD lot_size 100 = 100 × (₹ / 10 g) = 1 kg. Without this label a client
// sees "100" here and "1" in their broker app and thinks the lot is wrong.
const COMMODITY_FEED = {
  GOLD: { y: 'GC=F', unit: 10 / OZ, quote: '₹ / 10 g', lot: '1 kg' },
  GOLDM: { y: 'GC=F', unit: 10 / OZ, quote: '₹ / 10 g', lot: '100 g' },
  GOLDPETAL: { y: 'GC=F', unit: 1 / OZ, quote: '₹ / gram', lot: '1 g' },
  SILVER: { y: 'SI=F', unit: 1000 / OZ, quote: '₹ / 1 kg', lot: '30 kg' },
  SILVERM: { y: 'SI=F', unit: 1000 / OZ, quote: '₹ / 1 kg', lot: '5 kg' },
  SILVERMIC: { y: 'SI=F', unit: 1000 / OZ, quote: '₹ / 1 kg', lot: '1 kg' },
  CRUDEOIL: { y: 'CL=F', unit: 1, quote: '₹ / barrel', lot: '100 barrels' },
  CRUDEOILM: { y: 'CL=F', unit: 1, quote: '₹ / barrel', lot: '10 barrels' },
  NATURALGAS: { y: 'NG=F', unit: 1, quote: '₹ / mmBtu', lot: '1,250 mmBtu' },
  NATGASMINI: { y: 'NG=F', unit: 1, quote: '₹ / mmBtu', lot: '250 mmBtu' },
  COPPER: { y: 'HG=F', unit: 1 / LB, quote: '₹ / kg', lot: '2,500 kg' },
};
let usdInr = 0; // live USDINR=X — 0 until the first successful fetch (never price on 0)

const indices = new Map(); // symbol -> { symbol, ltp, prev_close, change, change_pct }
let health = { status: 'LIVE', since: new Date().toISOString(), lastTickAt: null, mode: config.feedMode };
let adminPaused = false;   // admin toggle to demo the "Live market feed disconnects" exception
let timer = null;

const MINUTE = 60000;
const BACKFILL = 240;      // ~4h of 1-minute history so charts are populated on load
const MAX_CANDLES = 1440;  // one trading-day cap per instrument
function round2(n) { return Math.round(n * 100) / 100; }
function bucketStart(tsMs) { return Math.floor(tsMs / MINUTE) * MINUTE; }

// Build synthetic 1-minute OHLC history ending exactly at `endPrice`, so the
// candlestick chart has depth the moment the dashboard opens (sim mode). A
// mean-reverting random walk keeps it realistic without wild spikes.
function backfillCandles(symbol, endPrice) {
  const closes = new Array(BACKFILL);
  let p = endPrice;
  for (let i = BACKFILL - 1; i >= 0; i--) { // walk backwards from the end price
    closes[i] = p;
    const drift = (endPrice - p) * 0.02;     // gentle pull toward the end price
    p = p * (1 + gaussian() * 0.0016) - drift;
  }
  const nowBucket = bucketStart(Date.now());
  const arr = [];
  for (let i = 0; i < BACKFILL; i++) {
    const o = i === 0 ? closes[0] * (1 + gaussian() * 0.001) : closes[i - 1];
    const c = closes[i];
    const wick = Math.abs(gaussian()) * 0.0012 + 0.0004;
    arr.push({
      t: nowBucket - (BACKFILL - i) * MINUTE,
      o: round2(o), c: round2(c),
      h: round2(Math.max(o, c) * (1 + wick)),
      l: round2(Math.min(o, c) * (1 - wick)),
      v: Math.round(2000 + Math.random() * 9000),
    });
  }
  candles.set(symbol, arr);
}

// Fold a live tick into the current minute's candle (or open a new one).
function recordCandle(q, tickVol) {
  const arr = candles.get(q.symbol);
  if (!arr) return;
  const b = bucketStart(Date.now());
  const last = arr[arr.length - 1];
  if (last && last.t === b) {
    last.c = q.ltp;
    last.h = Math.max(last.h, q.ltp);
    last.l = Math.min(last.l, q.ltp);
    last.v += tickVol;
  } else {
    arr.push({ t: b, o: last ? last.c : q.ltp, h: q.ltp, l: q.ltp, c: q.ltp, v: tickVol });
    if (arr.length > MAX_CANDLES) arr.shift();
  }
}

async function initQuotes() {
  // Option and futures contracts are NOT watch-list instruments — they're priced
  // on demand (optionQuote / futureQuote), so keep them out of the quote map and
  // the Yahoo fetch loop.
  quotes.clear();
  byYsym.clear();
  for (const inst of await all("SELECT * FROM instruments WHERE COALESCE(kind,'equity') NOT IN ('option','future')")) {
    const cfg = inst.kind === 'commodity' ? COMMODITY_FEED[inst.symbol] : null;
    const prevClose = round2(inst.base_price * (1 + (Math.random() - 0.5) * 0.01));
    const q = {
      instrument_id: inst.id, symbol: inst.symbol, name: inst.name, exchange: inst.exchange,
      kind: inst.kind || 'equity', lot_size: inst.lot_size || 1,
      ltp: inst.base_price, bid: round2(inst.base_price * 0.9996), ask: round2(inst.base_price * 1.0004),
      open: inst.base_price, high: inst.base_price, low: inst.base_price,
      prev_close: prevClose, change_pct: round2(((inst.base_price - prevClose) / prevClose) * 100),
      volume: Math.round(50000 + Math.random() * 500000),
      spark: [inst.base_price], as_of: new Date().toISOString(),
      // feed routing: equities are <SYMBOL>.NS; commodities track an international
      // futures contract and are converted to INR (see COMMODITY_FEED).
      ysym: cfg ? cfg.y : `${inst.symbol}.NS`,
      conv: cfg ? cfg.unit : null,
      quote_unit: cfg ? cfg.quote : null,
      lot_unit: cfg ? cfg.lot : null, // "1 kg" — what the client's broker app calls one lot
      // MCX: the futures MONTH this instrument currently tracks (ISO date). It
      // changes only in expiry.js, after everyone holding that month is settled.
      expiry: cfg ? (inst.expiry || null) : null,
      indicative: !!cfg,
    };
    quotes.set(inst.symbol, q);
    if (!byYsym.has(q.ysym)) byYsym.set(q.ysym, []);
    byYsym.get(q.ysym).push(q);
    backfillCandles(inst.symbol, inst.base_price);
  }
}

// Live USDINR, needed to price the commodity contracts in rupees.
async function refreshUsdInr() {
  const { result } = await fetchYahoo('USDINR=X');
  const p = result?.meta?.regularMarketPrice;
  if (p > 0) usdInr = Number(p);
}
const needsFx = () => [...quotes.values()].some((q) => q.conv);
// Convert a raw feed price into the rupee price we quote. Returns null when a
// commodity's FX rate isn't known yet, so we never publish a bogus ₹0.
function toInr(q, raw) {
  if (raw == null) return null;
  if (!q.conv) return round2(raw);
  if (!usdInr) return null;
  return round2(raw * usdInr * q.conv);
}

// Aggregate 1-minute base candles into the requested interval (minutes).
function getCandles(instrumentId, intervalMin = 1, limit = 150) {
  let symbol = null;
  for (const q of quotes.values()) if (q.instrument_id === instrumentId) { symbol = q.symbol; break; }
  const base = symbol ? candles.get(symbol) : null;
  if (!base || !base.length) return { instrument_id: instrumentId, symbol, interval_min: intervalMin, candles: [] };
  const span = intervalMin * MINUTE;
  const buckets = new Map();
  for (const k of base) {
    const bt = Math.floor(k.t / span) * span;
    const agg = buckets.get(bt);
    if (!agg) buckets.set(bt, { t: bt, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v });
    else { agg.h = Math.max(agg.h, k.h); agg.l = Math.min(agg.l, k.l); agg.c = k.c; agg.v += k.v; }
  }
  const out = [...buckets.values()].sort((a, b) => a.t - b.t);
  return { instrument_id: instrumentId, symbol, interval_min: intervalMin, candles: out.slice(-limit) };
}

function gaussian() {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function setHealth(status, detail) {
  if (health.status === status) return;
  health = { ...health, status, since: new Date().toISOString() };
  run('INSERT INTO feed_health_log (status, detail) VALUES (?, ?)', status, detail || null).catch(() => {});
  emit('ALL', 'feedHealth', publicHealth());
  if (status === 'DOWN') {
    notifyAdmin('FEED_DISCONNECTED', 'Feed Disconnected',
      `Live market data feed is DOWN${detail ? ` — ${detail}` : ''}. Dashboard prices flagged as Delayed/Unavailable.`);
  }
}

let marketState = 'REGULAR'; // Yahoo marketState: PRE | REGULAR | POST | CLOSED
function publicHealth() {
  return {
    status: health.status, since: health.since, last_tick_at: health.lastTickAt,
    mode: activeMode, admin_paused: adminPaused,
    market_state: activeMode === 'yahoo' ? marketState : 'REGULAR',
    flagged_ticks: flaggedCount,
  };
}

// --- Quote sanity guard -------------------------------------------------------
// Broker/aggregator feeds occasionally emit a garbage tick — a non-finite value,
// a zero/negative price, or a price that leaps thousands of percent in one step
// (the AUDHUF-style glitch: 3961% jump, low of 0.00008). Letting one through would
// poison every downstream number: the LTP shown, unrealised P&L, and the price a
// market order fills at. We reject such ticks, keep the last good value, and retain
// the last few for operational review (see /api/admin/feed/flagged).
const MAX_TICK_JUMP = Number(config.maxTickJump) || 0.5; // reject >50% single-step moves on an established quote
const flaggedTicks = []; // ring buffer: { symbol, prev, rejected, reason, at }
let flaggedCount = 0;
function flagTick(q, value, reason) {
  flaggedCount += 1;
  flaggedTicks.push({ symbol: q.symbol, prev: q.ltp, rejected: value, reason, at: new Date().toISOString() });
  if (flaggedTicks.length > 50) flaggedTicks.shift();
  if (flaggedCount <= 20 || flaggedCount % 50 === 0) {
    console.warn(`[feed] rejected tick for ${q.symbol}: ${value} (${reason}) — keeping ₹${q.ltp}`);
  }
}
// True if nextLtp is sane to accept for q. On reject it is flagged and the caller
// keeps the previous quote. The first live tick is accepted on finiteness alone
// (the prior value may be a stale seed); later ticks also get the jump check.
function acceptLtp(q, nextLtp) {
  const v = Number(nextLtp);
  if (!Number.isFinite(v) || v <= 0) { flagTick(q, nextLtp, 'non-finite or <= 0'); return false; }
  if (q._livePx > 0) {
    const jump = Math.abs(v - q._livePx) / q._livePx;
    if (jump > MAX_TICK_JUMP) { flagTick(q, v, `${Math.round(jump * 100)}% single-tick jump from ${q._livePx}`); return false; }
  }
  q._livePx = v;
  return true;
}
// Keep bid/ask sane: a crossed (bid >= ask) or non-finite book is replaced with a
// tight synthetic spread around the LTP so no order prices off an impossible book.
function saneSpread(q, bid, ask) {
  const b = Number(bid); const a = Number(ask);
  if (!Number.isFinite(b) || !Number.isFinite(a) || b <= 0 || a <= 0 || b >= a) {
    return { bid: round2(q.ltp * 0.9997), ask: round2(q.ltp * 1.0003) };
  }
  return { bid: round2(b), ask: round2(a) };
}
const recentFlaggedTicks = () => flaggedTicks.slice(-25).reverse();

function simTick() {
  if (adminPaused) return;
  const now = new Date().toISOString();
  for (const q of quotes.values()) {
    let ltp = q.ltp * (1 + gaussian() * 0.0011);
    // clamp intraday move to ±8% of previous close
    ltp = Math.min(q.prev_close * 1.08, Math.max(q.prev_close * 0.92, ltp));
    q.ltp = round2(ltp);
    q.bid = round2(ltp * (1 - 0.0004));
    q.ask = round2(ltp * (1 + 0.0004));
    q.high = Math.max(q.high, q.ltp);
    q.low = Math.min(q.low, q.ltp);
    q.change_pct = round2(((q.ltp - q.prev_close) / q.prev_close) * 100);
    q.as_of = now;
    q.spark.push(q.ltp);
    if (q.spark.length > 90) q.spark.shift();
    const tickVol = Math.round(200 + Math.random() * 1800);
    q.volume += tickVol;
    recordCandle(q, tickVol);
  }
  simIndices();
  health.lastTickAt = now;
  setHealth('LIVE', 'Simulated feed ticking');
  emit('ALL', 'prices', snapshot());
}

// Parse Yahoo's real intraday OHLC arrays into our candle format. One request
// per symbol returns BOTH the live meta (LTP) and the full 1-minute history, so
// the chart shows genuine market data — not a synthetic backfill.
// Convert an OHLC series into rupees for commodity contracts (no-op for equities).
function convCandles(q, arr) {
  if (!q.conv) return arr;
  if (!usdInr) return [];
  const f = usdInr * q.conv;
  return arr.map((k) => ({ t: k.t, o: round2(k.o * f), h: round2(k.h * f), l: round2(k.l * f), c: round2(k.c * f), v: k.v }));
}

function parseYahooCandles(result) {
  const ts = result?.timestamp || [];
  const q = result?.indicators?.quote?.[0] || {};
  const arr = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i];
    if (o == null || h == null || l == null || c == null) continue; // skip gaps
    arr.push({ t: Math.floor(ts[i] / 60) * 60000, o: round2(o), h: round2(h), l: round2(l), c: round2(c), v: Math.round(v || 0) });
  }
  return arr;
}

async function fetchYahoo(ys, retry = 1) {
  try {
    const r = await pfetch(`https://query1.finance.yahoo.com/v8/finance/chart/${ys}?range=1d&interval=1m`, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    });
    if (r.status === 429 && retry > 0) { await new Promise((res) => setTimeout(res, 800)); return fetchYahoo(ys, retry - 1); }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    return { ys, result: j?.chart?.result?.[0] };
  } catch (e) {
    if (retry > 0) { await new Promise((res) => setTimeout(res, 500)); return fetchYahoo(ys, retry - 1); }
    return { ys, result: null };
  }
}

// Run tasks with limited concurrency so we don't trip Yahoo's rate limiter.
async function mapLimit(items, limit, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(...await Promise.all(items.slice(i, i + limit).map(fn)));
  }
  return out;
}

let yahooFailures = 0;
async function yahooTick() {
  if (adminPaused) return;
  try {
    if (needsFx()) await refreshUsdInr().catch(() => {});
    const symbols = [...byYsym.keys()]; // deduped — minis share their parent's feed symbol
    const results = await mapLimit(symbols, 5, (ys) => fetchYahoo(ys));
    const now = new Date().toISOString();
    let ok = 0;
    for (const { ys, result } of results) {
      const meta = result?.meta;
      if (!meta?.regularMarketPrice) continue;
      // Every contract tracking this feed symbol — GC=F drives GOLD, GOLDM and
      // GOLDPETAL, each with its own quotation-unit conversion.
      for (const q of byYsym.get(ys) || []) {
        const ltp = toInr(q, meta.regularMarketPrice);
        if (ltp == null) continue; // commodity with no FX rate yet — skip, don't publish ₹0
        if (!acceptLtp(q, ltp)) continue; // anomalous tick — keep the last good quote
        ok += 1;
        // marketState reflects the NSE session; commodity contracts follow their own.
        if (meta.marketState && !q.conv) marketState = meta.marketState;
        q.ltp = ltp;
        q.prev_close = toInr(q, meta.chartPreviousClose || meta.previousClose) ?? q.prev_close;
        q.high = toInr(q, meta.regularMarketDayHigh) ?? q.high;
        q.low = toInr(q, meta.regularMarketDayLow) ?? q.low;
        q.open = toInr(q, meta.regularMarketOpen) ?? q.open;
        q.bid = round2(q.ltp * 0.9996);
        q.ask = round2(q.ltp * 1.0004);
        q.change_pct = round2(((q.ltp - q.prev_close) / q.prev_close) * 100);
        q.volume = Math.round(meta.regularMarketVolume || q.volume);
        q.as_of = now;
        q.spark.push(q.ltp);
        if (q.spark.length > 90) q.spark.shift();
        // Replace the candle store with real Yahoo OHLC history.
        const real = convCandles(q, parseYahooCandles(result));
        if (real.length) {
          candles.set(q.symbol, real);
          // Real day-open from the session's first candle (meta.regularMarketOpen
          // is often absent — otherwise the seeded base price lingers).
          if (!meta.regularMarketOpen) q.open = real[0].o;
        }
      }
    }
    if (ok === 0) throw new Error('no symbols returned data');
    health.lastTickAt = now;
    yahooFailures = 0;
    setHealth('LIVE', 'Yahoo Finance quotes updated');
    emit('ALL', 'prices', snapshot());
  } catch (e) {
    yahooFailures += 1;
    if (yahooFailures >= 3) setHealth('DELAYED', `Yahoo fetch failing: ${e.message}`);
    return false;
  }
  return true;
}

// --- Scalable live quotes: Yahoo "spark" returns MANY symbols per request (no
// API key), so we get real LTP + change for the whole universe cheaply. Detailed
// OHLC + candles for a symbol are fetched on demand when it's opened (below).
async function sparkBatch(syms) {
  const url = `https://query1.finance.yahoo.com/v8/finance/spark?symbols=${syms.join('%2C')}&range=1d&interval=1d`;
  const r = await pfetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
  if (!r.ok) throw new Error(`spark HTTP ${r.status}`);
  return r.json();
}

async function sparkTick() {
  if (adminPaused) return false;
  try {
    if (needsFx()) await refreshUsdInr().catch(() => {});
    const syms = [...byYsym.keys()]; // deduped — minis share their parent's feed symbol
    const now = new Date().toISOString();
    let ok = 0;
    for (let i = 0; i < syms.length; i += 15) { // Yahoo spark caps ~20 symbols/request
      const batch = syms.slice(i, i + 15);
      let j;
      try { j = await sparkBatch(batch); } catch { continue; }
      for (const ys of batch) {
        const d = j?.[ys];
        if (!d) continue;
        const closes = (d.close || []).filter((x) => x != null);
        const rawLtp = closes.length ? closes[closes.length - 1] : d.previousClose;
        const rawPc = d.chartPreviousClose ?? d.previousClose;
        if (rawLtp == null || rawPc == null) continue;
        for (const q of byYsym.get(ys) || []) {
          const ltp = toInr(q, rawLtp), pc = toInr(q, rawPc);
          if (ltp == null || pc == null) continue; // no FX yet — never publish ₹0
          if (!acceptLtp(q, ltp)) continue; // anomalous tick — keep the last good quote
          ok += 1;
          q.ltp = ltp;
          q.prev_close = pc;
          q.change_pct = round2(((ltp - pc) / pc) * 100);
          q.bid = round2(ltp * 0.9997);
          q.ask = round2(ltp * 1.0003);
          q.as_of = now;
        }
      }
      await new Promise((res) => setTimeout(res, 120)); // gentle stagger
    }
    if (ok === 0) throw new Error('no spark data');
    health.lastTickAt = now;
    yahooFailures = 0;
    setHealth('LIVE', `Live NSE quotes — ${ok} stocks`);
    emit('ALL', 'prices', snapshot());
    return true;
  } catch (e) {
    yahooFailures += 1;
    if (yahooFailures >= 3) setHealth('DELAYED', `Yahoo spark failing: ${e.message}`);
    return false;
  }
}

// --- Angel One SmartAPI feed --------------------------------------------------
// Real-time (not 15-minute-delayed) NSE equities AND genuine MCX commodity
// prices in one call, so the COMEX-derived `conv` fallback is bypassed entirely.
let angelFailures = 0;
async function angelTick() {
  if (adminPaused) return false;
  try {
    await angel.loadScripMaster();
    const nse = [], mcx = [], byToken = new Map();
    for (const q of quotes.values()) {
      if (q.kind === 'commodity') {
        // Price the PINNED month. Never silently roll to the next month — a month
        // that has expired keeps its last price until expiry.js settles and rolls it.
        const c = q.expiry ? angel.commodityToken(q.symbol, isoToAngelExpiry(q.expiry)) : angel.commodityToken(q.symbol);
        if (c) { mcx.push(c.token); byToken.set(`MCX:${c.token}`, q); q.contract = c.symbol; }
      } else {
        const e = angel.equityToken(q.symbol);
        if (e) { nse.push(e.token); byToken.set(`NSE:${e.token}`, q); }
      }
    }
    if (!nse.length && !mcx.length) throw new Error('no instruments mapped');

    const rows = await angel.quote({ NSE: nse, MCX: mcx }, 'FULL');
    const now = new Date().toISOString();
    let ok = 0;
    for (const row of rows) {
      const q = byToken.get(`${row.exchange}:${row.symbolToken}`);
      if (!q || !(row.ltp > 0)) continue;
      if (!acceptLtp(q, round2(row.ltp))) continue; // anomalous tick — keep the last good quote
      ok += 1;
      q.ltp = round2(row.ltp);
      q.prev_close = round2(row.close ?? q.prev_close);
      q.open = round2(row.open ?? q.open);
      q.high = round2(row.high ?? q.high);
      q.low = round2(row.low ?? q.low);
      {
        const s = saneSpread(q, row.depth?.buy?.[0]?.price, row.depth?.sell?.[0]?.price);
        q.bid = s.bid; q.ask = s.ask;
      }
      q.change_pct = q.prev_close ? round2(((q.ltp - q.prev_close) / q.prev_close) * 100) : 0;
      q.volume = Math.round(row.tradeVolume || q.volume);
      q.as_of = now;
      // real MCX price — drop the "derived from international futures" caveat
      q.indicative = false;
      q.spark.push(q.ltp);
      if (q.spark.length > 90) q.spark.shift();
      recordCandle(q, Math.max(0, Math.round((row.tradeVolume || 0) / 1000)));
    }
    if (ok === 0) throw new Error('no quotes returned');
    health.lastTickAt = now;
    angelFailures = 0;
    setHealth('LIVE', `Angel One SmartAPI — ${ok} instruments, real-time`);
    emit('ALL', 'prices', snapshot());
    return true;
  } catch (e) {
    angelFailures += 1;
    if (angelFailures >= 3) setHealth('DELAYED', `SmartAPI failing: ${e.message}`);
    console.error('[angel] tick failed:', e.message);
    return false;
  }
}

// On-demand: fetch real OHLC + multi-day candle history for one instrument when
// the user opens it. Cached ~20s so re-opens are instant. No-op in sim mode.
const detailAt = new Map(); // symbol -> ms of last fetch
async function ensureDetail(instrumentId, force = false) {
  if (activeMode !== 'yahoo') return;
  let q = null;
  for (const x of quotes.values()) if (x.instrument_id === instrumentId) { q = x; break; }
  if (!q) return;
  const now = Date.now();
  if (!force && candles.get(q.symbol)?.length && now - (detailAt.get(q.symbol) || 0) < 20000) return;
  detailAt.set(q.symbol, now); // set early to avoid a fetch stampede
  try {
    if (q.conv && !usdInr) await refreshUsdInr().catch(() => {});
    const r = await pfetch(`https://query1.finance.yahoo.com/v8/finance/chart/${q.ysym}?range=5d&interval=1m`, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const result = (await r.json())?.chart?.result?.[0];
    const meta = result?.meta;
    const ltp = meta ? toInr(q, meta.regularMarketPrice) : null;
    if (ltp != null && acceptLtp(q, ltp)) {
      q.ltp = ltp;
      q.prev_close = toInr(q, meta.chartPreviousClose || meta.previousClose) ?? q.prev_close;
      q.open = toInr(q, meta.regularMarketOpen) ?? q.open;
      q.high = toInr(q, meta.regularMarketDayHigh) ?? q.high;
      q.low = toInr(q, meta.regularMarketDayLow) ?? q.low;
      q.volume = Math.round(meta.regularMarketVolume || q.volume);
      q.bid = round2(q.ltp * 0.9997);
      q.ask = round2(q.ltp * 1.0003);
      q.change_pct = round2(((q.ltp - q.prev_close) / q.prev_close) * 100);
      if (meta.marketState && !q.conv) marketState = meta.marketState;
    }
    const real = convCandles(q, parseYahooCandles(result));
    if (real.length) candles.set(q.symbol, real);
    emit('ALL', 'prices', snapshot()); // push the freshly-detailed quote
  } catch {
    detailAt.set(q.symbol, now - 15000); // let it retry sooner on failure
  }
}

// Staleness watchdog (BPD Section 8: flag stale prices, never show them silently)
async function watchdog() {
  if (adminPaused) return; // already DOWN
  // Runs every 3s and touches the DB. A transient Supabase blip must never take
  // the process down — swallow it and re-check on the next tick.
  try {
    const staleMs = (await setting('feed_stale_sec')) * 1000;
    if (health.lastTickAt && Date.now() - new Date(health.lastTickAt).getTime() > staleMs * 3) {
      setHealth('DOWN', 'No ticks received beyond threshold');
    } else if (health.lastTickAt && Date.now() - new Date(health.lastTickAt).getTime() > staleMs) {
      setHealth('DELAYED', 'Ticks stale beyond threshold');
    }
  } catch (e) {
    console.error('[feed] watchdog check skipped:', e.message);
  }
}

// --- Market indices -----------------------------------------------------------
function initIndices() {
  for (const d of INDEX_DEFS) {
    const pc = round2(d.base * (1 + (Math.random() - 0.5) * 0.004));
    indices.set(d.symbol, { symbol: d.symbol, ltp: d.base, prev_close: pc, change: round2(d.base - pc), change_pct: round2(((d.base - pc) / pc) * 100) });
  }
}
function simIndices() {
  for (const d of INDEX_DEFS) {
    const ix = indices.get(d.symbol);
    ix.ltp = round2(Math.min(ix.prev_close * 1.04, Math.max(ix.prev_close * 0.96, ix.ltp * (1 + gaussian() * 0.0006))));
    ix.change = round2(ix.ltp - ix.prev_close);
    ix.change_pct = round2((ix.change / ix.prev_close) * 100);
  }
}
async function fetchIndices() {
  await Promise.all(INDEX_DEFS.map(async (d) => {
    try {
      const r = await pfetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(d.y)}?range=1d&interval=5m`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const m = (await r.json())?.chart?.result?.[0]?.meta;
      if (!m?.regularMarketPrice) return;
      const pc = round2(m.chartPreviousClose || m.previousClose || d.base);
      indices.set(d.symbol, { symbol: d.symbol, ltp: round2(m.regularMarketPrice), prev_close: pc, change: round2(m.regularMarketPrice - pc), change_pct: round2(((m.regularMarketPrice - pc) / pc) * 100) });
    } catch { /* keep previous / seeded value */ }
  }));
}
function getIndices() { return [...indices.values()]; }

let activeMode = config.feedMode;
function startSim() {
  activeMode = 'sim';
  health.mode = 'sim';
  timer = setInterval(simTick, 1500);
  simTick();
  timer.unref?.();
}

async function start() {
  await initQuotes();
  await loadOptionCache();
  initIndices();
  run('INSERT INTO feed_health_log (status, detail) VALUES (?, ?)', 'LIVE', `Feed started in ${config.feedMode} mode`).catch(() => {});
  if (config.feedMode === 'angel') {
    // Real-time NSE + real MCX + real option chains. Falls through to Yahoo (and
    // then the simulator) so a SmartAPI outage never takes the platform down.
    if (!angel.configured()) {
      console.warn('[feed] FEED_MODE=angel but ANGEL_* credentials are missing — falling back to Yahoo.');
      config.feedMode = 'yahoo';
    } else {
      activeMode = 'angel';
      const ok = await angelTick();
      if (ok) {
        timer = setInterval(angelTick, 5000);
        timer.unref?.();
        setInterval(derivTick, 10000).unref(); // held options/futures at real prices
        setTimeout(derivTick, 3000).unref?.();
        fetchIndices();
        setInterval(fetchIndices, 15000).unref();
        console.log(`[feed] Angel One SmartAPI active — ${quotes.size} instruments, REAL-TIME (option chains live).`);
        setInterval(watchdog, 3000).unref();
        return;
      }
      console.warn('[feed] SmartAPI unreachable at startup — falling back to Yahoo (15-min delayed).');
      run('INSERT INTO feed_health_log (status, detail) VALUES (?, ?)', 'DELAYED', 'SmartAPI unreachable — using Yahoo fallback').catch(() => {});
      config.feedMode = 'yahoo';
      activeMode = 'yahoo';
    }
  }
  if (config.feedMode === 'yahoo') {
    // Real NSE data via Yahoo. If the first fetch fails (offline / rate-limited),
    // fall back to the simulator so the platform still runs.
    const ok = await sparkTick();
    if (ok) {
      timer = setInterval(sparkTick, 8000); // batched — scales to the whole universe; <10s keeps status LIVE
      timer.unref?.();
      fetchIndices();
      setInterval(fetchIndices, 15000).unref();
      const first = quotes.values().next().value;
      if (first) ensureDetail(first.instrument_id); // warm the default chart with real candles
      console.log(`[feed] Yahoo live feed active — ${quotes.size} NSE stocks (batched quotes + on-demand candles).`);
    } else {
      console.warn('[feed] Yahoo feed unreachable at startup — falling back to the simulator.');
      run('INSERT INTO feed_health_log (status, detail) VALUES (?, ?)', 'DELAYED', 'Yahoo unreachable — using simulator fallback').catch(() => {});
      startSim();
    }
  } else {
    startSim();
  }
  setInterval(watchdog, 3000).unref();
}

function activeFeedMode() { return activeMode; }

function snapshot() {
  return { quotes: [...quotes.values()], indices: getIndices(), health: publicHealth(), as_of: health.lastTickAt || new Date().toISOString() };
}

// Spot price of an underlying by symbol (a live stock quote or an index).
function spotOf(symbol) {
  const q = quotes.get(symbol);
  if (q) return q.ltp;
  const ix = indices.get(symbol);
  return ix ? ix.ltp : null;
}

// Live quote for a traded OPTION contract (an instruments row with kind='option').
// Priced from the live underlying spot via the shared model, so orders and
// portfolio P&L track the market just like equities. getQuote() stays SYNC, so
// option metadata is kept in memory (loaded at startup + registered on creation)
// — no DB read on the hot path.
const _optInst = new Map(); // instrument_id -> contract row (immutable metadata)
async function loadOptionCache() {
  for (const inst of await all("SELECT * FROM instruments WHERE kind = 'option'")) _optInst.set(inst.id, inst);
  for (const inst of await all("SELECT * FROM instruments WHERE kind = 'future'")) _futInst.set(inst.id, inst);
}
function registerOption(inst) { if (inst && inst.id != null) _optInst.set(inst.id, inst); }

// --- REAL option chain (Angel One) --------------------------------------------
// The model in options.js is a fallback ONLY. When SmartAPI is the active feed we
// cache genuine premiums / OI / IV here and price contracts off real market data.
// getQuote() must stay synchronous, so refreshes are async and write into a map
// the sync path just reads.
const _optLive = new Map();  // 'UND|YYYY-MM-DD|STRIKE|CE' -> { ltp, oi, iv, at }
const optKey = (u, e, s, t) => `${String(u).toUpperCase()}|${e}|${Number(s)}|${t}`;
const OPT_TTL = 20000;       // a cached premium older than this is considered stale

// Their underlyings ('NIFTY 50') vs SmartAPI's instrument names ('NIFTY').
// NIFTY IT is deliberately absent: NSE lists no options on it, so it must not
// get a chain at all (it used to get a model-priced one).
const ANGEL_UNDERLYING = {
  'NIFTY 50': 'NIFTY', 'NIFTY BANK': 'BANKNIFTY', 'NIFTY FIN': 'FINNIFTY',
  SENSEX: 'SENSEX',
};
const angelName = (u) => ANGEL_UNDERLYING[String(u).toUpperCase()] || String(u).toUpperCase();
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const angelExpiryToIso = (e) => {
  const m = String(e || '').match(/^(\d{2})([A-Z]{3})(\d{4})$/);
  return m ? `${m[3]}-${String(MON.indexOf(m[2]) + 1).padStart(2, '0')}-${m[1]}` : null;
};
const isoToAngelExpiry = (iso) => {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}${MON[Number(m[2]) - 1]}${m[1]}` : null;
};

// Pull one underlying/expiry's chain and cache the real premiums.
async function refreshOptionChain(underlying, isoExpiry) {
  if (activeMode !== 'angel') return false;
  try {
    await angel.loadScripMaster();
    const name = angelName(underlying);
    const aExp = isoToAngelExpiry(isoExpiry) || angel.expiriesFor(name)[0];
    if (!aExp) return false;
    const contracts = angel.optionsFor(name, aExp);
    if (!contracts.length) return false;
    // Keep the request small: the 30 strikes nearest the spot (that's the visible chain).
    const spot = spotOf(underlying) ?? 0;
    const near = contracts
      .slice()
      .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))
      .slice(0, 60);
    // SENSEX/BANKEX contracts live on BSE (BFO), everything else on NFO.
    const byExch = {};
    for (const c of near) (byExch[c.exch || 'NFO'] = byExch[c.exch || 'NFO'] || []).push(c.token);
    const rows = await angel.quote(byExch, 'FULL');
    const byToken = new Map(near.map((c) => [c.token, c]));
    const iso = angelExpiryToIso(aExp);
    let n = 0;
    for (const row of rows) {
      const c = byToken.get(String(row.symbolToken));
      if (!c || !(row.ltp >= 0)) continue;
      n += 1;
      _optLive.set(optKey(underlying, iso, c.strike, c.type), {
        ltp: round2(row.ltp), oi: Number(row.opnInterest || 0),
        iv: Number(row.impliedVolatility || 0), prevClose: round2(row.close || row.ltp), at: Date.now(),
      });
    }
    return n > 0;
  } catch (e) {
    console.error('[angel] option chain refresh failed:', e.message);
    return false;
  }
}

// Genuine expiry dates for an underlying (ISO), from the exchange instrument
// master. Empty unless SmartAPI is active — callers then use the computed ones.
function realExpiries(underlying) {
  if (activeMode !== 'angel') return [];
  return angel.expiriesFor(angelName(underlying)).map(angelExpiryToIso).filter(Boolean);
}

// Exchange lot size for an underlying's options (ISO expiry optional), straight
// from the instrument master. null when SmartAPI isn't the active feed or its
// master hasn't loaded yet — callers then use the snapshot table in options.js.
function realOptionLot(underlying, isoExpiry) {
  if (activeMode !== 'angel' || !angel._loaded()) return null;
  const lot = angel.optionLot(angelName(underlying), isoToAngelExpiry(isoExpiry));
  if (lot == null) return null;
  // MCX: the master's lot is "1" for 1 kg of gold — use the real multiplier.
  return MCX_MULT[String(underlying).toUpperCase()] ?? lot;
}

// ---- FUTURES (NSE/BSE index + stock, MCX months, NSE currency) ---------------
const _futInst = new Map();  // instrument_id -> futures contract row
const _futLive = new Map();  // 'UND|YYYY-MM-DD' -> { ltp, prevClose, oi, at, symbol }
const futKey = (u, e) => `${String(u).toUpperCase()}|${e}`;
function registerFuture(inst) { if (inst && inst.id != null) _futInst.set(inst.id, inst); }
const isMcx = (u) => MCX_MULT[String(u).toUpperCase()] != null;

// NSE currency futures (INR pairs). 1 lot = 1,000 units of the foreign currency
// (JPY: 1,00,000 yen quoted per 100 yen), so the multiplier is 1000 for all four.
// Angel's master says lotsize "1" (= one lot), like MCX — never use that as qty.
const CURRENCY = {
  USDINR: { mult: 1000, lot: '$1,000', quote: '₹ / USD', name: 'US Dollar – Rupee' },
  EURINR: { mult: 1000, lot: '€1,000', quote: '₹ / EUR', name: 'Euro – Rupee' },
  GBPINR: { mult: 1000, lot: '£1,000', quote: '₹ / GBP', name: 'Pound – Rupee' },
  JPYINR: { mult: 1000, lot: '¥1,00,000', quote: '₹ / 100 JPY', name: 'Yen – Rupee' },
};
const isCurrency = (u) => CURRENCY[String(u).toUpperCase()] != null;
const multFor = (u) => MCX_MULT[String(u).toUpperCase()] ?? CURRENCY[String(u).toUpperCase()]?.mult ?? null;
const unitsFor = (u) => {
  const k = String(u).toUpperCase();
  const c = COMMODITY_FEED[k] || CURRENCY[k];
  return { lot_unit: c ? c.lot : null, quote_unit: c ? c.quote : null };
};
// Angel's master scales currency prices by 1e7 (tick 25000 = ₹0.0025). Quotes are
// normally plain rupees; if one ever arrives scaled, bring it back — an INR pair
// is never above ₹10,000.
const cdsPx = (v) => { const n = Number(v); return n > 10000 ? n / 1e7 : n; };

// Lot for a futures contract: MCX/currency multiplier, or the exchange lot for NSE/BSE.
function realFutureLot(underlying, isoExpiry) {
  if (activeMode !== 'angel' || !angel._loaded()) return null;
  if (multFor(underlying) != null) return multFor(underlying);
  const c = angel.futureContract(angelName(underlying), isoToAngelExpiry(isoExpiry))
    || angel.futuresFor(angelName(underlying))[0];
  return c ? c.lotsize : null;
}
function hasRealFutures(underlying) {
  if (activeMode !== 'angel' || !angel._loaded()) return false;
  return angel.futuresFor(angelName(underlying)).length > 0;
}
const toLive = (row) => {
  // currency prices need 4 decimals (₹84.2525), everything else 2
  const cds = row.exchange === 'CDS';
  const px = (v) => (cds ? Math.round(cdsPx(v) * 10000) / 10000 : round2(v));
  return { ltp: px(row.ltp), prevClose: px(row.close || row.ltp), oi: Number(row.opnInterest || 0), at: Date.now() };
};

// Live futures months for an underlying, quoted now. [] when SmartAPI isn't live.
// Currency has weekly AND monthly contracts, so it shows more of them.
async function futuresChain(underlying, months = isCurrency(underlying) ? 6 : 4) {
  if (activeMode !== 'angel') return [];
  await angel.loadScripMaster();
  const contracts = angel.futuresFor(angelName(underlying)).slice(0, months);
  if (!contracts.length) return [];
  const byExch = {};
  for (const c of contracts) (byExch[c.exch] = byExch[c.exch] || []).push(c.token);
  const rows = await angel.quote(byExch, 'FULL').catch(() => []);
  const byTok = new Map(rows.map((r) => [`${r.exchange}:${r.symbolToken}`, r]));
  return contracts.map((c) => {
    const iso = angelExpiryToIso(c.expiry);
    const r = byTok.get(`${c.exch}:${c.token}`);
    if (r && r.ltp > 0) _futLive.set(futKey(underlying, iso), { ...toLive(r), symbol: c.symbol });
    const v = _futLive.get(futKey(underlying, iso));
    return {
      expiry: iso, contract: c.symbol, exchange: c.exch,
      lot_size: multFor(underlying) ?? c.lotsize,
      ltp: v ? v.ltp : null, oi: v ? v.oi : null,
      change_pct: v && v.prevClose ? round2(((v.ltp - v.prevClose) / v.prevClose) * 100) : 0,
    };
  });
}

function futureQuote(instrumentId) {
  const inst = _futInst.get(instrumentId);
  if (!inst) return null;
  const v = _futLive.get(futKey(inst.underlying, inst.expiry));
  if (!v) return null; // never priced — no order can go through on a guess
  const ref = v.prevClose || v.ltp;
  return {
    real: true, stale: Date.now() - v.at > 120000, open_interest: v.oi,
    instrument_id: inst.id, symbol: inst.symbol, name: inst.name, exchange: inst.exchange,
    ltp: v.ltp, bid: round2(v.ltp * 0.9998), ask: round2(v.ltp * 1.0002),
    open: ref, high: Math.max(ref, v.ltp), low: Math.min(ref, v.ltp), prev_close: ref,
    change_pct: ref ? round2(((v.ltp - ref) / ref) * 100) : 0,
    volume: 0, spark: [v.ltp], as_of: new Date(v.at).toISOString(), kind: 'future',
    underlying: inst.underlying, expiry: inst.expiry, lot_size: inst.lot_size,
    ...unitsFor(inst.underlying),
  };
}

// The four currency pairs for the F&O page, each priced off its NEAR futures
// contract (there is no spot quote). ltp null until it has been quoted once.
function currencyPairs() {
  return Object.entries(CURRENCY).map(([pair, c]) => {
    const front = activeMode === 'angel' && angel._loaded() ? angel.futuresFor(pair)[0] : null;
    const v = front ? _futLive.get(futKey(pair, angelExpiryToIso(front.expiry))) : null;
    return {
      symbol: pair, name: c.name, kind: 'currency', ...unitsFor(pair),
      has_futures: !!front, has_options: false,
      expiry: front ? angelExpiryToIso(front.expiry) : null,
      ltp: v ? v.ltp : null,
      change_pct: v && v.prevClose ? round2(((v.ltp - v.prevClose) / v.prevClose) * 100) : 0,
    };
  });
}

// ---- live prices for contracts people actually hold --------------------------
// The chain endpoints only refresh what is on screen. Anything held, with a
// working order, or opened in a ticket in the last 15 minutes is re-quoted here
// every 10 s, so portfolio P&L and expiry settlement use real exchange prices.
const _touched = new Map(); // instrument_id -> last selected at (ms)
function touchContract(id) { _touched.set(id, Date.now()); }
let derivBusy = false;
async function derivTick() {
  if (activeMode !== 'angel' || derivBusy || adminPaused) return;
  derivBusy = true;
  try {
    const active = new Set((await all(
      `SELECT DISTINCT instrument_id FROM holdings WHERE qty > 0
       UNION SELECT DISTINCT instrument_id FROM orders WHERE status IN ('Pending','Executing')`)).map((r) => Number(r.instrument_id)));
    for (const [id, at] of _touched) { if (Date.now() - at < 15 * 60000) active.add(id); else _touched.delete(id); }
    const byExch = {}; const want = new Map();
    for (const id of active) {
      const o = _optInst.get(id); const f = _futInst.get(id);
      const inst = o || f;
      if (!inst || !inst.expiry) continue;
      const aExp = isoToAngelExpiry(inst.expiry);
      const c = o ? angel.optionContract(angelName(inst.underlying), aExp, inst.strike, inst.opt_type)
        : angel.futureContract(angelName(inst.underlying), aExp);
      if (!c) continue;
      (byExch[c.exch] = byExch[c.exch] || []).push(c.token);
      want.set(`${c.exch}:${c.token}`, inst);
      if (want.size >= 100) break; // two quote calls at most per cycle
    }
    if (!want.size) return;
    const rows = await angel.quote(byExch, 'FULL');
    for (const r of rows) {
      const inst = want.get(`${r.exchange}:${r.symbolToken}`);
      if (!inst || !(r.ltp >= 0)) continue;
      if (inst.kind === 'option') {
        _optLive.set(optKey(inst.underlying, inst.expiry, inst.strike, inst.opt_type), {
          ...toLive(r), iv: Number(r.impliedVolatility || 0),
        });
      } else if (r.ltp > 0) {
        _futLive.set(futKey(inst.underlying, inst.expiry), { ...toLive(r), symbol: inst.symbol });
      }
    }
  } catch (e) {
    console.error('[angel] derivatives refresh failed:', e.message);
  } finally {
    derivBusy = false;
  }
}

// ---- MCX contract month tracking (used by expiry.js) -------------------------
// Front month (ISO) for a commodity today, the month after a given one, and a
// switch of the watch-list quote to a new month. All null outside Angel mode.
function commodityFrontMonth(symbol) {
  if (activeMode !== 'angel' || !angel._loaded()) return null;
  const c = angel.commodityToken(symbol);
  return c ? angelExpiryToIso(c.expiry) : null;
}
function commodityNextMonth(symbol, isoExpiry) {
  if (activeMode !== 'angel' || !angel._loaded()) return null;
  const c = angel.nextCommodityMonth(symbol, isoToAngelExpiry(isoExpiry));
  return c ? angelExpiryToIso(c.expiry) : null;
}
function setCommodityMonth(symbol, isoExpiry) {
  const q = quotes.get(symbol);
  if (!q) return;
  const rolled = q.expiry && q.expiry !== isoExpiry;
  q.expiry = isoExpiry;
  if (rolled) {
    // The next month trades at a different price (contango). Let its first tick
    // through the jump guard, and restart the intraday chart for the new contract.
    q._livePx = 0;
    q.spark = [q.ltp];
    candles.set(symbol, []);
  }
}

// The price a contract is SETTLED at on expiry. Options: intrinsic value against
// the underlying's last price (cash settlement). Futures: the contract's last
// traded price. null = no trustworthy price (expiry.js then waits / alerts).
function settlementPrice(inst) {
  if (inst.kind === 'option') {
    const s = spotOf(inst.underlying);
    if (!(s > 0)) return null;
    const k = Number(inst.strike);
    return round2(Math.max(0, inst.opt_type === 'CE' ? s - k : k - s));
  }
  if (inst.kind === 'future') {
    const v = _futLive.get(futKey(inst.underlying, inst.expiry));
    return v && v.ltp > 0 ? v.ltp : null;
  }
  const q = quotes.get(inst.symbol);
  return q && q.ltp > 0 ? round2(q.ltp) : null;
}
// Strikes actually listed for that expiry ([] when unknown); type 'CE'/'PE'
// narrows to one side.
function realStrikes(underlying, isoExpiry, type) {
  if (activeMode !== 'angel' || !angel._loaded()) return [];
  const aExp = isoToAngelExpiry(isoExpiry) || angel.expiriesFor(angelName(underlying))[0];
  return aExp ? angel.strikesFor(angelName(underlying), aExp, type) : [];
}
// true / false when the live master can answer, null when it can't (not Angel,
// or not loaded) — so callers fall back instead of hiding every chain.
function hasRealOptions(underlying) {
  if (activeMode !== 'angel' || !angel._loaded()) return null;
  return angel.expiriesFor(angelName(underlying)).length > 0;
}

// Real premium if we have a fresh one, else null (caller falls back to the model).
function liveOption(underlying, expiry, strike, type) {
  const v = _optLive.get(optKey(underlying, expiry, strike, type));
  return v && Date.now() - v.at < OPT_TTL * 6 ? v : null;
}

function optionQuote(instrumentId) {
  const inst = _optInst.get(instrumentId);
  if (!inst) return null; // unknown/non-option instrument
  const spot = spotOf(inst.underlying);
  if (spot == null) return null;
  const live = liveOption(inst.underlying, inst.expiry, inst.strike, inst.opt_type);
  // Real market premium when SmartAPI has one; otherwise the representative model.
  const ltp = live ? live.ltp : opt.premium(spot, inst.strike, inst.opt_type === 'CE', inst.expiry);
  const ref = live ? live.prevClose : (inst.base_price || ltp);
  return {
    real: !!live, open_interest: live ? live.oi : undefined, iv: live ? live.iv : undefined,
    instrument_id: inst.id, symbol: inst.symbol, name: inst.name, exchange: inst.exchange || 'NFO',
    ltp, bid: round2(ltp * 0.995), ask: round2(ltp * 1.005),
    open: ref, high: Math.max(ref, ltp), low: Math.min(ref, ltp), prev_close: ref,
    change_pct: ref ? round2(((ltp - ref) / ref) * 100) : 0,
    volume: 0, spark: [ltp], as_of: new Date().toISOString(), kind: 'option',
    underlying: inst.underlying, opt_type: inst.opt_type, strike: inst.strike, expiry: inst.expiry, lot_size: inst.lot_size,
  };
}

function getQuote(instrumentId) {
  for (const q of quotes.values()) if (q.instrument_id === instrumentId) return q;
  // not in the watch list — maybe an option or futures contract
  return optionQuote(instrumentId) || futureQuote(instrumentId);
}

// Feed is usable for price-band validation only when LIVE (BPD Stage 10).
function feedIsLive() { return health.status === 'LIVE'; }

function setAdminPaused(paused, adminName) {
  adminPaused = paused;
  if (paused) setHealth('DOWN', `Feed manually disconnected by ${adminName || 'administrator'} (simulation)`);
  else { health.lastTickAt = new Date().toISOString(); setHealth('LIVE', 'Feed reconnected by administrator'); emit('ALL', 'prices', snapshot()); }
}

module.exports = {
  start, snapshot, getQuote, getCandles, getIndices, ensureDetail, feedIsLive,
  publicHealth, setAdminPaused, registerOption, recentFlaggedTicks,
  // real option chain (Angel One); no-ops on the other feed modes
  refreshOptionChain, liveOption, realExpiries, realOptionLot, realStrikes, hasRealOptions, activeFeedMode,
  // futures + held-contract pricing + expiry support
  registerFuture, realFutureLot, hasRealFutures, futuresChain, touchContract, currencyPairs, isCurrency,
  commodityFrontMonth, commodityNextMonth, setCommodityMonth, settlementPrice, spotOf,
  __test: { setFutureLive: (u, e, ltp) => _futLive.set(futKey(u, e), { ltp, prevClose: ltp, oi: 0, at: Date.now() }) },
  // exposed for unit tests of the quote-sanity guard
  __quoteGuard: { acceptLtp, saneSpread },
};

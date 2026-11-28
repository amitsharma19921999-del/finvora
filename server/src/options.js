// Shared options (F&O) model — a Black-Scholes-lite premium so calls/puts move
// with the live underlying spot. Representative (there is no free live options
// feed); used by BOTH the option-chain endpoint and the live quote for a traded
// option contract, so the price a customer clicks is the price they trade at.
const round2 = (n) => Math.round(n * 100) / 100;

// Exchange option LOT SIZES — FALLBACK ONLY.
//
// While the Angel One feed is live the lot comes from its instrument master
// (marketdata.realOptionLot), which tracks every NSE/BSE revision automatically.
// This table is used only before that master has loaded, or on the yahoo/sim
// feeds. It used to be a price-band formula, which matched the exchange for 0 of
// 25 stocks checked (RELIANCE 250 vs real 500, TCS 125 vs 225) — never go back to
// guessing: an underlying that isn't listed here has NO options.
//
// Snapshot from the Angel One scrip master, 28-Nov-2026. NSE/BSE revise lots
// about twice a year — regenerate after any "Revision in market lot" circular.
// NIFTY IT is absent on purpose: the exchange lists no options on it.
const INDEX_LOTS = { 'NIFTY 50': 65, 'NIFTY BANK': 30, 'NIFTY FIN': 60, SENSEX: 20 };
const STOCK_LOTS = {
  RELIANCE: 500, TCS: 225, HDFCBANK: 650, INFY: 400, ICICIBANK: 700, SBIN: 750, ITC: 1725, LT: 175,
  BHARTIARTL: 475, WIPRO: 3000, ADANIENT: 309, HINDUNILVR: 300, KOTAKBANK: 2000, AXISBANK: 625,
  BAJFINANCE: 750, MARUTI: 50, ASIANPAINT: 250, HCLTECH: 400, SUNPHARMA: 350, TITAN: 175,
  ULTRACEMCO: 50, NESTLEIND: 500, POWERGRID: 1900, NTPC: 1500, ONGC: 2250, TATASTEEL: 2750,
  JSWSTEEL: 675, COALINDIA: 1350, TECHM: 1200, BAJAJFINSV: 300, DRREDDY: 625, CIPLA: 425,
  TATACONSUM: 550, GRASIM: 250, HDFCLIFE: 1100, ADANIPORTS: 475, ADANIGREEN: 600, ADANIPOWER: 3550,
  AMBUJACEM: 1200, APOLLOHOSP: 125, 'BAJAJ-AUTO': 75, BANKBARODA: 2925, BEL: 1425, BPCL: 1975,
  BRITANNIA: 125, CANBK: 6750, CHOLAFIN: 625, DABUR: 1250, DIVISLAB: 100, DLF: 950, EICHERMOT: 100,
  GAIL: 3550, GODREJCP: 500, HAVELLS: 500, HDFCAMC: 300, HEROMOTOCO: 150, HINDALCO: 700,
  HINDPETRO: 2025, ICICIGI: 325, INDIGO: 150, INDUSINDBK: 700, IOC: 4875, JINDALSTEL: 625,
  JIOFIN: 2350, LICI: 1400, MOTHERSON: 6150, MPHASIS: 275, MUTHOOTFIN: 275, NAUKRI: 550,
  NMDC: 6750, PAGEIND: 20, PIDILITIND: 500, PNB: 8000, RECLTD: 1575, SAIL: 4700, SBICARD: 800,
  SBILIFE: 375, SHREECEM: 25, SIEMENS: 175, SRF: 200, TATAPOWER: 1450, TORNTPHARM: 125, TRENT: 225,
  TVSMOTOR: 175, UPL: 1355, VBL: 1275, VEDL: 1150, ZYDUSLIFE: 450, ABB: 125, AUBANK: 500,
  BANDHANBNK: 3600, BIOCON: 2500, BOSCHLTD: 25, COLPAL: 275, CONCOR: 1250, COFORGE: 475,
  CUMMINSIND: 100, GODREJPROP: 325, HAL: 150, IDFCFIRSTB: 9275, INDHOTEL: 1000, LUPIN: 425,
  MARICO: 1200, MAXHEALTH: 525, NHPC: 6950, OBEROIRLTY: 350, OFSS: 50, PERSISTENT: 125,
  PETRONET: 1900, PFC: 1300, POLYCAB: 125, TATAELXSI: 125, YESBANK: 31100, PAYTM: 725, NYKAA: 3125,
  DELHIVERY: 2075, DMART: 150, IDEA: 71475, INDUSTOWER: 1700, SUZLON: 12700, BSE: 200,
  NATIONALUM: 1875,
};
// Lot size, or null when the exchange lists no options on this underlying.
function lotSizeFor(symbol, kind) {
  const s = String(symbol).toUpperCase();
  const v = kind === 'index' ? INDEX_LOTS[symbol] ?? INDEX_LOTS[s] : STOCK_LOTS[s];
  return v || null;
}

// The 2n+1 listed strikes centred on the one nearest spot. `strikes` must be the
// exchange's real list (ascending); returns { atm, step, strikes } or null.
// Using real strikes matters: a formula step of 50 on TCS (listed every 20)
// showed 7 of 13 rows that do not exist on the exchange.
function pickStrikes(strikes, spot, n = 6) {
  const ks = [...new Set(strikes.map(Number))].filter((k) => k > 0).sort((a, b) => a - b);
  if (!ks.length || !(spot > 0)) return null;
  let i = 0;
  for (let j = 1; j < ks.length; j++) if (Math.abs(ks[j] - spot) < Math.abs(ks[i] - spot)) i = j;
  const lo = Math.max(0, Math.min(i - n, ks.length - (2 * n + 1)));
  const out = ks.slice(lo, lo + 2 * n + 1);
  const gaps = out.slice(1).map((k, j) => round2(k - out[j]));
  // most common gap near the money = the strike interval a trader would quote
  const freq = new Map(); for (const g of gaps) freq.set(g, (freq.get(g) || 0) + 1);
  const step = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
  return { atm: ks[i], step, strikes: out };
}

function strikeStep(spot) {
  return spot > 20000 ? 100 : spot > 2000 ? 50 : spot > 500 ? 20 : spot > 100 ? 5 : 2.5;
}
function atmStrike(spot, step = strikeStep(spot)) {
  return Math.round(spot / step) * step;
}

const MS_DAY = 86400000;
function daysToExpiry(expiryIso, now = Date.now()) {
  if (!expiryIso) return 7;
  const t = new Date(`${expiryIso}T15:30:00+05:30`).getTime(); // NSE expiry ~3:30pm IST
  if (Number.isNaN(t)) return 7;
  return Math.max(1, Math.ceil((t - now) / MS_DAY));
}

// Black-Scholes-lite: intrinsic + time value that decays with distance from spot
// and shrinks as expiry approaches (sqrt(T)). iv is a flat representative 16%.
function premium(spot, strike, isCall, expiryIso, now = Date.now()) {
  const iv = 0.16;
  const T = daysToExpiry(expiryIso, now) / 365;
  const intrinsic = isCall ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  const dist = Math.abs(spot - strike) / spot;
  const timeVal = spot * iv * Math.sqrt(T) * Math.exp(-dist * 22);
  return round2(intrinsic + timeVal + 0.05);
}

// Representative open interest — peaks around the ATM strike.
function openInterest(spot, strike) {
  return Math.round(50000 * Math.exp(-Math.abs(spot - strike) / (spot * 0.02)) + Math.random() * 3000);
}

// Upcoming expiries (ISO dates) — representative weekly/monthly ladder.
function upcomingExpiries(now = Date.now(), offsets = [7, 14, 28]) {
  return offsets.map((dd) => { const d = new Date(now); d.setDate(d.getDate() + dd); return d.toISOString().slice(0, 10); });
}

// Compact expiry label, e.g. 2026-08-01 -> 01AUG26.
function expiryLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const day = String(d.getDate()).padStart(2, '0');
  const mon = d.toLocaleString('en-US', { month: 'short' }).toUpperCase();
  const yr = String(d.getFullYear()).slice(-2);
  return `${day}${mon}${yr}`;
}

// Contract symbol, e.g. NIFTY 50 + 2026-08-01 + 23800 + CE -> "NIFTY 01AUG26 23800 CE".
function contractSymbol(underlying, expiryIso, strike, optType) {
  const u = String(underlying).replace(/\s+/g, '').toUpperCase().replace(/^NIFTY50$/, 'NIFTY');
  return `${u} ${expiryLabel(expiryIso)} ${strike} ${optType}`;
}

module.exports = {
  round2, INDEX_LOTS, STOCK_LOTS, lotSizeFor, pickStrikes, strikeStep, atmStrike,
  daysToExpiry, premium, openInterest, upcomingExpiries, expiryLabel, contractSymbol,
};

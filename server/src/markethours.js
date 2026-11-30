// Indian market hours (IST), per segment:
//   equity    — NSE/BSE cash:       Mon–Fri 09:15–15:30
//   fno       — NSE/BSE stock & index futures/options: 09:15–15:40 from
//               03-Aug-2026, 09:15–15:45 from 07-Dec-2026 (NSE circulars of
//               06-Nov-2026, after SEBI's 15-Oct-2026 review). From 07-Dec an
//               INDEX contract on its own expiry day stops at 15:30 while every
//               other contract runs to 15:45 — see isInstrumentOpen().
//   currency  — NSE currency F&O (USDINR, EURINR, GBPINR, JPYINR): Mon–Fri
//               09:00–17:00; on a contract's own expiry day it stops at 12:30
//               (NSE contract specification).
//   commodity — MCX non-agri:       Mon–Fri 09:00–23:30 while US daylight saving
//               is on, and 09:00–23:55 in the US winter. MCX tracks the COMEX /
//               NYMEX close, so the IST cut-off moves 25 minutes twice a year.
// Decides whether an order executes instantly or is queued as an After-Market
// Order (AMO) that runs at the next open for THAT segment.
//
// Testing/demo override: set MARKET_TEST_STATE=open or =closed to force it.

// Official NSE/MCX trading holidays — ADD the full list from the yearly calendar
// (nseindia.com → Resources → Holidays). A few fixed national holidays are
// pre-filled; weekends are handled automatically.
const HOLIDAYS = new Set([
  '2026-01-26', // Republic Day
  '2026-10-02', // Gandhi Jayanti
  '2026-12-25', // Christmas
  // '2026-03-06', '2026-08-15', ... add the rest from the official calendar
]);

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// --- US daylight saving (2nd Sunday of March → 1st Sunday of November, 02:00 ET)
// MCX's evening session tracks the US metals/energy close, so the Indian cut-off
// moves with it — 25 minutes, because 23:55 IST is the outer limit SEBI permits.
//
// THE DIRECTION IS COUNTER-INTUITIVE and most broker pages state it backwards:
// the LATER close (23:55) is the US WINTER one. MCX moves the close EARLIER, to
// 23:30, when US DST begins. Confirmed by the MCX circular effective 09-Mar-2026
// (close changed 23:55 -> 23:30) and by MCX Market Watch snapshots stamped 23:30
// through the DST months. Do not "fix" this by swapping it back.
function nthSundayUtc(year, monthIdx, n) {
  const d = new Date(Date.UTC(year, monthIdx, 1));
  const shift = (7 - d.getUTCDay()) % 7;          // days to the first Sunday
  d.setUTCDate(1 + shift + (n - 1) * 7);
  d.setUTCHours(7, 0, 0, 0);                       // ~02:00 US Eastern
  return d.getTime();
}
function usDstActive(now = new Date()) {
  const y = now.getUTCFullYear();
  const t = now.getTime();
  return t >= nthSundayUtc(y, 2, 2) && t < nthSundayUtc(y, 10, 1);
}

// F&O close by date (IST). Compared as ISO date strings.
const FNO_CLOSE = [
  { from: '2026-12-07', close: 15 * 60 + 45, label: '3:45 PM' },
  { from: '2026-08-03', close: 15 * 60 + 40, label: '3:40 PM' },
  { from: '0000-01-01', close: 15 * 60 + 30, label: '3:30 PM' },
];
const EXPIRY_DAY_INDEX_RULE_FROM = '2026-12-07';
const CURRENCY_EXPIRY_CLOSE = 12 * 60 + 30; // currency contracts stop at 12:30 PM on expiry day
// Index underlyings as Finvora names them. Their contracts stop at 15:30 on
// their own expiry day; stock F&O does not (it runs to 15:45 on expiry too).
const INDEX_UNDERLYINGS = new Set(['NIFTY 50', 'NIFTY BANK', 'NIFTY FIN', 'SENSEX', 'NIFTY', 'BANKNIFTY', 'FINNIFTY']);

// Session windows, in minutes past IST midnight.
function sessionFor(segment, now = new Date()) {
  if (segment === 'currency') {
    return { open: 9 * 60, close: 17 * 60, openLabel: '9:00 AM', closeLabel: '5:00 PM', name: 'NSE currency' };
  }
  if (segment === 'fno') {
    const date = istParts(now).date;
    const c = FNO_CLOSE.find((x) => date >= x.from);
    return { open: 9 * 60 + 15, close: c.close, openLabel: '9:15 AM', closeLabel: c.label, name: 'NSE/BSE F&O' };
  }
  if (segment === 'commodity') {
    const dst = usDstActive(now); // US summer -> the EARLIER 23:30 close
    return {
      open: 9 * 60,
      close: dst ? 23 * 60 + 30 : 23 * 60 + 55,
      openLabel: '9:00 AM',
      closeLabel: dst ? '11:30 PM' : '11:55 PM',
      name: 'MCX commodity',
    };
  }
  return {
    open: 9 * 60 + 15,
    close: 15 * 60 + 30,
    openLabel: '9:15 AM',
    closeLabel: '3:30 PM',
    name: 'NSE/BSE equity',
  };
}

// An instruments row -> its segment. Kept deliberately loose: a row that lost its
// `kind` but kept exchange='MCX' (or vice versa) must still be treated as a
// commodity, otherwise it would silently inherit the 15:30 equity cut-off.
// MCX is checked first so a future MCX option stays in the commodity session.
const segmentOf = (inst) => {
  if (!inst) return 'equity';
  const kind = String(inst.kind || '').toLowerCase();
  const exch = String(inst.exchange || '').toUpperCase();
  if (kind === 'commodity' || exch === 'MCX' || exch === 'NCDEX') return 'commodity';
  if (exch === 'CDS' || exch === 'BCD') return 'currency';
  if (kind === 'option' || kind === 'future' || exch === 'NFO' || exch === 'BFO') return 'fno';
  return 'equity';
};

// IST wall-clock parts, independent of the server's own timezone.
function istParts(now = new Date()) {
  const ist = new Date(now.getTime() + (5 * 60 + 30) * 60000);
  return {
    day: ist.getUTCDay(),
    mins: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
    date: ist.toISOString().slice(0, 10),
    baseMs: ist.getTime(),
  };
}

const isTradingDay = (day, dateIso) => day !== 0 && day !== 6 && !HOLIDAYS.has(dateIso);

function isMarketOpen(now = new Date(), segment = 'equity') {
  const force = process.env.MARKET_TEST_STATE;
  if (force === 'open') return true;
  if (force === 'closed') return false;
  const { day, mins, date } = istParts(now);
  if (!isTradingDay(day, date)) return false;
  const s = sessionFor(segment, now);
  return mins >= s.open && mins <= s.close;
}

// Per-contract check: the segment's session, plus the NSE expiry-day rule — from
// 07-Dec-2026 an index option/future stops at 15:30 on its own expiry day.
function isInstrumentOpen(inst, now = new Date()) {
  const segment = segmentOf(inst);
  if (!isMarketOpen(now, segment)) return false;
  if (process.env.MARKET_TEST_STATE) return true;
  const { date, mins } = istParts(now);
  if (segment === 'currency') return !(inst.expiry === date && mins > CURRENCY_EXPIRY_CLOSE);
  if (segment !== 'fno') return true;
  const idx = INDEX_UNDERLYINGS.has(String(inst.underlying || '').toUpperCase());
  if (idx && inst.expiry === date && date >= EXPIRY_DAY_INDEX_RULE_FROM && mins > 15 * 60 + 30) return false;
  return true;
}
// Has this contract stopped trading for good? A futures/options contract (or the
// MCX month a commodity instrument is pinned to) is finished once its expiry date
// is past, or on the expiry date itself once its last session has closed.
function contractExpired(inst, now = new Date()) {
  if (!inst || !inst.expiry) return false;
  const { date, mins } = istParts(now);
  if (date > inst.expiry) return true;
  if (date < inst.expiry) return false;
  const segment = segmentOf(inst);
  let close = sessionFor(segment, now).close;
  const idx = INDEX_UNDERLYINGS.has(String(inst.underlying || '').toUpperCase());
  if (segment === 'fno' && idx && date >= EXPIRY_DAY_INDEX_RULE_FROM) close = 15 * 60 + 30;
  if (segment === 'currency') close = CURRENCY_EXPIRY_CLOSE;
  return mins > close;
}

// Label for a specific contract ("… 9:15 AM–3:30 PM on expiry day").
function instrumentSessionLabel(inst, now = new Date()) {
  const segment = segmentOf(inst);
  const base = sessionLabel(segment, now);
  const { date } = istParts(now);
  const idx = INDEX_UNDERLYINGS.has(String(inst.underlying || '').toUpperCase());
  if (segment === 'currency' && inst.expiry === date) return `${base} (12:30 PM on its expiry day)`;
  return segment === 'fno' && idx && inst.expiry === date && date >= EXPIRY_DAY_INDEX_RULE_FROM
    ? `${base} (3:30 PM on its expiry day)` : base;
}

// Friendly label for when a queued AMO will run, e.g. "Monday 9:15 AM".
function nextOpenLabel(now = new Date(), segment = 'equity') {
  const { day, mins, date, baseMs } = istParts(now);
  const s = sessionFor(segment, now);
  if (isTradingDay(day, date) && mins < s.open) return `today ${s.openLabel}`;
  for (let i = 1; i <= 10; i++) {
    const nx = new Date(baseMs + i * 86400000);
    const dd = nx.getUTCDay();
    const iso = nx.toISOString().slice(0, 10);
    if (isTradingDay(dd, iso)) return `${DAY_NAMES[dd]} ${s.openLabel}`;
  }
  return 'the next market open';
}

// "MCX commodity 9:00 AM–11:55 PM" — used in the AMO message so a client (and we)
// can see WHICH session the server applied to their order.
const sessionLabel = (segment, now = new Date()) => {
  const s = sessionFor(segment, now);
  return `${s.name} ${s.openLabel}–${s.closeLabel}`;
};

// One-line snapshot for /api/health and the boot log.
function sessionSnapshot(now = new Date()) {
  const { mins, date, day } = istParts(now);
  const hhmm = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  const out = { ist: `${date} ${hhmm}`, trading_day: isTradingDay(day, date) };
  for (const seg of ['equity', 'fno', 'currency', 'commodity']) {
    const s = sessionFor(seg, now);
    out[seg] = { open: isMarketOpen(now, seg), window: `${s.openLabel}–${s.closeLabel}` };
  }
  return out;
}

module.exports = {
  isMarketOpen, isInstrumentOpen, instrumentSessionLabel, contractExpired,
  nextOpenLabel, segmentOf, sessionFor, sessionLabel, sessionSnapshot, usDstActive,
};

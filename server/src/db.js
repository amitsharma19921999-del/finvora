// Postgres data layer. Runs on Supabase (or any Postgres) in production via
// DATABASE_URL, and on an embedded PGlite (real Postgres in WASM, file-persisted)
// locally when DATABASE_URL is not set — same async SQL both ways.
//
// All query helpers are async. `tx()` runs its body inside a real transaction and,
// via AsyncLocalStorage, transparently routes every run/get/all inside it onto the
// transaction's connection — so money operations are atomic and can take row locks
// (SELECT ... FOR UPDATE) to prevent concurrent double-spends.
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('./config');

const als = new AsyncLocalStorage();
let backend = null; // { query, connect, execScript, end }

// --- SQL dialect shim: our statements are written SQLite-style ----------------
// Rewrites the SQLite idioms we use into Postgres, then `?` placeholders -> `$1,…`.
//   datetime('now')                 -> now()
//   datetime('now','+10 minutes')   -> (now() + interval '10 minutes')
//   datetime('now', ?)  (param mod) -> (now() + (?)::interval)   e.g. '-10 minutes'
//   date(X)                         -> (X)::date   (covers date('now'), date(col), date(?))
//   IFNULL(...)                     -> COALESCE(...)
function convert(sql) {
  let s = String(sql);
  s = s.replace(/datetime\('now'\s*,\s*'([^']+)'\)/gi, (_, mod) => `(now() + interval '${mod.replace(/^\+/, '')}')`);
  s = s.replace(/datetime\('now'\s*,\s*\?\)/gi, '(now() + (?)::interval)');
  s = s.replace(/datetime\('now'\)/gi, 'now()');
  s = s.replace(/\bdate\(([^)]+)\)/gi, '($1)::date');
  s = s.replace(/\bIFNULL\(/gi, 'COALESCE(');
  let i = 0;
  s = s.replace(/\?/g, () => `$${++i}`);
  return s;
}
// Auto-add RETURNING id so run().lastInsertRowid works — except on the tables
// whose primary key isn't `id` (wallets → user_id, settings → key,
// risk_profiles → user_id). Asking for `id` there is a hard SQL error.
function needsReturning(sql) {
  return /^\s*insert\s+into/i.test(sql) && !/returning/i.test(sql)
    && !/^\s*insert\s+into\s+(wallets|settings|risk_profiles)\b/i.test(sql);
}

async function rawQuery(text, params) {
  const store = als.getStore();
  const exec = store || backend;
  const res = await exec.query(text, params || []);
  // Normalise timestamps to ISO strings so the app sees strings (as it did on
  // SQLite), not Date objects.
  if (res.rows) for (const row of res.rows) for (const k in row) if (row[k] instanceof Date) row[k] = row[k].toISOString();
  return res;
}

async function run(sql, ...params) {
  let s = convert(sql);
  if (needsReturning(sql)) s += ' RETURNING id';
  const r = await rawQuery(s, params);
  return { rows: r.rows || [], changes: r.rowCount, lastInsertRowid: r.rows && r.rows[0] ? r.rows[0].id : undefined };
}
async function get(sql, ...params) { return (await rawQuery(convert(sql), params)).rows[0]; }
async function all(sql, ...params) { return (await rawQuery(convert(sql), params)).rows; }

async function tx(fn) {
  const client = await backend.connect();
  try {
    await client.query('BEGIN');
    const r = await als.run(client, () => fn());
    await client.query('COMMIT');
    return r;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    if (client.release) client.release();
  }
}

// --- Schema (Postgres) --------------------------------------------------------
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  mobile TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'investor',
  status TEXT NOT NULL DEFAULT 'OTP Pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS otps (
  id SERIAL PRIMARY KEY,
  mobile TEXT NOT NULL,
  code TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'register',
  expires_at TIMESTAMPTZ NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Admin-gated password resets. An investor's "forgot password" raises a request
-- here; only after an administrator approves it (which sends a one-time code) may
-- the investor set a new password, inside approved_until.
CREATE TABLE IF NOT EXISTS password_resets (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'Pending',
  note TEXT,
  reject_reason TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by INTEGER,
  approved_until TIMESTAMPTZ,
  used_at TIMESTAMPTZ
);
-- Per-client trading limits, set by an administrator.
--   leverage        buying power multiplier (1 = cash only, 100 = 100x)
--   max_loss        auto square-off once the day's loss exceeds this many rupees
--   square_off_time 'HH:MM' IST — close open positions at this time
-- NULL max_loss / square_off_time means that control is off for the client.
CREATE TABLE IF NOT EXISTS risk_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  leverage DOUBLE PRECISION NOT NULL DEFAULT 1,
  max_loss DOUBLE PRECISION,
  square_off_time TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by INTEGER
);
CREATE TABLE IF NOT EXISTS kyc (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  full_name TEXT NOT NULL,
  dob TEXT NOT NULL,
  address TEXT NOT NULL,
  pan TEXT NOT NULL,
  aadhaar TEXT NOT NULL,
  photo_file TEXT,
  id_doc_file TEXT,
  status TEXT NOT NULL DEFAULT 'Submitted',
  reject_reason TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by INTEGER
);
CREATE TABLE IF NOT EXISTS bank_accounts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  holder_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  ifsc TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  branch TEXT NOT NULL,
  proof_file TEXT,
  status TEXT NOT NULL DEFAULT 'Submitted',
  reject_reason TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by INTEGER
);
CREATE TABLE IF NOT EXISTS wallets (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  balance DOUBLE PRECISION NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS deposits (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  method TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  utr TEXT,
  proof_file TEXT,
  gateway_order_id TEXT,
  gateway_txn_id TEXT,
  gateway_amount DOUBLE PRECISION,
  needs_review INTEGER NOT NULL DEFAULT 0,
  review_note TEXT,
  status TEXT NOT NULL,
  reject_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ,
  verified_by INTEGER
);
CREATE TABLE IF NOT EXISTS instruments (
  id SERIAL PRIMARY KEY,
  symbol TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  exchange TEXT NOT NULL DEFAULT 'NSE',
  base_price DOUBLE PRECISION NOT NULL,
  kind TEXT NOT NULL DEFAULT 'equity',
  underlying TEXT,
  opt_type TEXT,
  strike DOUBLE PRECISION,
  expiry TEXT,
  lot_size INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  instrument_id INTEGER NOT NULL REFERENCES instruments(id),
  side TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price DOUBLE PRECISION NOT NULL,
  ltp_at_order DOUBLE PRECISION,
  feed_status_at_order TEXT NOT NULL DEFAULT 'LIVE',
  status TEXT NOT NULL DEFAULT 'Pending',
  reject_reason TEXT,
  exec_price DOUBLE PRECISION,
  exec_qty INTEGER,
  exec_time TIMESTAMPTZ,
  realized_pnl DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by INTEGER,
  -- Settlement snapshot, written by settleFill, so an admin correction can
  -- reverse THIS fill exactly: the holding state right before it, and the net
  -- cash it moved in/out of the wallet.
  prev_qty INTEGER,
  prev_avg DOUBLE PRECISION,
  prev_margin DOUBLE PRECISION,
  settle_cash DOUBLE PRECISION,
  -- Admin correction trail (never silent): what it was before, who changed it, why.
  corrected_at TIMESTAMPTZ,
  corrected_by INTEGER,
  corrected_from TEXT,
  correction_reason TEXT
);
CREATE TABLE IF NOT EXISTS holdings (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  instrument_id INTEGER NOT NULL REFERENCES instruments(id),
  qty INTEGER NOT NULL,
  avg_price DOUBLE PRECISION NOT NULL,
  -- Cash actually blocked for this position. At 1x it equals the full cost; on a
  -- leveraged buy only cost/leverage leaves the wallet, and this is what gets
  -- released (plus or minus P&L) when the position is closed.
  margin_used DOUBLE PRECISION,
  UNIQUE(user_id, instrument_id)
);
ALTER TABLE holdings ADD COLUMN IF NOT EXISTS margin_used DOUBLE PRECISION;
-- Correction + settlement-snapshot columns on orders (added after launch).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prev_qty INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prev_avg DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prev_margin DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS settle_cash DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS corrected_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS corrected_by INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS corrected_from TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS correction_reason TEXT;
CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  ref_table TEXT,
  ref_id INTEGER,
  amount DOUBLE PRECISION NOT NULL,
  balance_after DOUBLE PRECISION NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS withdrawals (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL DEFAULT 'Withdrawal Pending',
  reject_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  processed_by INTEGER
);
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  audience TEXT NOT NULL,
  user_id INTEGER,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  ref_table TEXT,
  ref_id INTEGER,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  details TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS activity_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gateway_events (
  id SERIAL PRIMARY KEY,
  txn_id TEXT UNIQUE NOT NULL,
  order_id TEXT,
  payload TEXT,
  signature_valid INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mock_gateway_payments (
  id SERIAL PRIMARY KEY,
  txn_id TEXT UNIQUE NOT NULL,
  order_id TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  method TEXT NOT NULL DEFAULT 'UPI',
  status TEXT NOT NULL,
  webhook_sent INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS feed_health_log (
  id SERIAL PRIMARY KEY,
  status TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const DEFAULT_SETTINGS = {
  price_band_pct: '5',
  webhook_timeout_min: '10',
  feed_stale_sec: '10',
  min_deposit: '100',
  min_withdrawal: '100',
};
const PAYMENT_DEFAULTS = {
  pay_account_name: '', pay_account_holder: '', pay_account_number: '', pay_ifsc: '',
  pay_bank: '', pay_branch: '', pay_upi: '', pay_qr_file: '',
  pay_note: 'After paying, upload the payment screenshot with the UTR / reference number.',
};

async function setting(key) {
  const row = await get('SELECT value FROM settings WHERE key = ?', key);
  return row ? Number(row.value) : Number(DEFAULT_SETTINGS[key] || 0);
}
async function settingStr(key) {
  const row = await get('SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : (PAYMENT_DEFAULTS[key] ?? '');
}
async function setSetting(key, value) {
  await run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}

function scryptHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

// MCX-segment commodity contracts. Symbols must match both COMMODITY_FEED in
// marketdata.js and the `name` field of MCX rows in the Angel scrip master.
// [symbol, display name, cold-start placeholder price, lot_size]
//
// lot_size = the MCX contract size EXPRESSED IN THE QUOTED UNIT, so that
// `order value = qty x live price` is the real notional of one contract.
//
// This is NOT the "Lot size" column brokers print — that is the physical trading
// unit ("1 kg", "2.5 MT") — and it is NOT what a broker API hands you:
//   * Angel's scrip master returns the trading unit with the unit dropped:
//     GOLD 1 (=1 kg), GOLDM 100 (=100 g), ZINC 5 (=5 MT). Meaningless as a number.
//   * Kite returns lot_size = 1 for EVERY MCX instrument, by design.
// Seeding this column from either source understates GOLD by 100x and NATURALGAS
// by 1250x. The multipliers below come from the MCX contract specifications and
// are unit-tested in test/lot-sizes.js — re-verify after any MCX circular titled
// "Modification in the Contract Specification of ...".
//
//   symbol      trading unit   quoted per   multiplier      ~1 lot (Sep 2026)
//   GOLD        1 kg           10 g         1000/10 = 100   ~₹1.53 crore
//   GOLDM       100 g          10 g          100/10 =  10   ~₹15.3 lakh
//   GOLDPETAL   1 g            1 g (!)                 1    ~₹15,400
//   SILVER      30 kg          1 kg                   30    ~₹71 lakh
//   SILVERM     5 kg           1 kg                    5    ~₹12 lakh
//   SILVERMIC   1 kg           1 kg                    1    ~₹2.4 lakh
//   CRUDEOIL    100 bbl        1 bbl                 100    ~₹8 lakh
//   CRUDEOILM   10 bbl         1 bbl                  10    ~₹80,000
//   NATURALGAS  1250 mmBtu     1 mmBtu              1250    ~₹3.5 lakh
//   NATGASMINI  250 mmBtu      1 mmBtu               250    ~₹70,000
//   COPPER      2500 kg        1 kg                 2500    ~₹34 lakh
//
// Quotation units are NOT uniform inside a family: GOLDPETAL is quoted per GRAM
// while the rest of the gold family is per 10 g. Never share a unit per underlying.
// MCX lists no copper mini/micro, so COPPER has no retail-sized contract.
const SEED_COMMODITIES = [
  // full-size contracts
  ['GOLD', 'Gold — 1 kg lot (₹ / 10 g)', 152815, 100],
  ['SILVER', 'Silver — 30 kg lot (₹ / kg)', 237500, 30],
  ['CRUDEOIL', 'Crude Oil — 100 barrel lot (₹ / barrel)', 9590, 100],
  ['NATURALGAS', 'Natural Gas — 1250 mmBtu lot (₹ / mmBtu)', 281.2, 1250],
  ['COPPER', 'Copper — 2500 kg lot (₹ / kg)', 1378.1, 2500],
  // retail-sized contracts — the full-size lots above are ₹8 lakh to ₹1.5 crore
  // of notional, which no ordinary client can carry. These are the same contracts
  // Groww/Zerodha clients actually trade.
  ['GOLDM', 'Gold Mini — 100 g lot (₹ / 10 g)', 152815, 10],
  ['GOLDPETAL', 'Gold Petal — 1 g lot (₹ / gram)', 15356, 1],
  ['SILVERM', 'Silver Mini — 5 kg lot (₹ / kg)', 237500, 5],
  ['SILVERMIC', 'Silver Micro — 1 kg lot (₹ / kg)', 237500, 1],
  ['CRUDEOILM', 'Crude Oil Mini — 10 barrel lot (₹ / barrel)', 9590, 10],
  ['NATGASMINI', 'Natural Gas Mini — 250 mmBtu lot (₹ / mmBtu)', 281.2, 250],
];

const SEED_INSTRUMENTS = [
  ['RELIANCE', 'Reliance Industries', 1315.0], ['TCS', 'Tata Consultancy Services', 4123.0],
  ['HDFCBANK', 'HDFC Bank', 1651.2], ['INFY', 'Infosys', 1548.6],
  ['ICICIBANK', 'ICICI Bank', 1204.4], ['SBIN', 'State Bank of India', 831.7],
  ['TATAMOTORS', 'Tata Motors', 991.3], ['ITC', 'ITC Limited', 466.2],
  ['LT', 'Larsen & Toubro', 3612.8], ['BHARTIARTL', 'Bharti Airtel', 1452.9],
  ['WIPRO', 'Wipro', 521.4], ['ADANIENT', 'Adani Enterprises', 3198.5],
  ['HINDUNILVR', 'Hindustan Unilever', 2450.0], ['KOTAKBANK', 'Kotak Mahindra Bank', 1795.0],
  ['AXISBANK', 'Axis Bank', 1180.0], ['BAJFINANCE', 'Bajaj Finance', 7200.0],
  ['MARUTI', 'Maruti Suzuki India', 12500.0], ['ASIANPAINT', 'Asian Paints', 2900.0],
  ['HCLTECH', 'HCL Technologies', 1780.0], ['SUNPHARMA', 'Sun Pharmaceutical', 1750.0],
  ['TITAN', 'Titan Company', 3600.0], ['ULTRACEMCO', 'UltraTech Cement', 11500.0],
  ['NESTLEIND', 'Nestle India', 2500.0], ['POWERGRID', 'Power Grid Corporation', 330.0],
  ['NTPC', 'NTPC', 360.0], ['ONGC', 'Oil & Natural Gas Corp', 270.0],
  ['TATASTEEL', 'Tata Steel', 155.0], ['JSWSTEEL', 'JSW Steel', 1000.0],
  ['COALINDIA', 'Coal India', 480.0], ['TECHM', 'Tech Mahindra', 1650.0],
  ['BAJAJFINSV', 'Bajaj Finserv', 1720.0], ['DRREDDY', "Dr Reddy's Laboratories", 1280.0],
  ['CIPLA', 'Cipla', 1520.0], ['TATACONSUM', 'Tata Consumer Products', 1080.0],
  ['GRASIM', 'Grasim Industries', 2680.0], ['HDFCLIFE', 'HDFC Life Insurance', 720.0],
  ['ADANIPORTS', 'Adani Ports & SEZ', 1350.0], ['ADANIGREEN', 'Adani Green Energy', 1050.0],
  ['ADANIPOWER', 'Adani Power', 590.0], ['ATGL', 'Adani Total Gas', 700.0],
  ['AMBUJACEM', 'Ambuja Cements', 560.0], ['APOLLOHOSP', 'Apollo Hospitals', 6800.0],
  ['BAJAJ-AUTO', 'Bajaj Auto', 9500.0], ['BANKBARODA', 'Bank of Baroda', 235.0],
  ['BEL', 'Bharat Electronics', 300.0], ['BPCL', 'Bharat Petroleum', 320.0],
  ['BRITANNIA', 'Britannia Industries', 5400.0], ['CANBK', 'Canara Bank', 100.0],
  ['CHOLAFIN', 'Cholamandalam Invest', 1500.0], ['DABUR', 'Dabur India', 520.0],
  ['DIVISLAB', "Divi's Laboratories", 6000.0], ['DLF', 'DLF', 780.0],
  ['EICHERMOT', 'Eicher Motors', 4900.0], ['GAIL', 'GAIL India', 200.0],
  ['GODREJCP', 'Godrej Consumer', 1200.0], ['HAVELLS', 'Havells India', 1650.0],
  ['HDFCAMC', 'HDFC AMC', 4300.0], ['HEROMOTOCO', 'Hero MotoCorp', 4500.0],
  ['HINDALCO', 'Hindalco Industries', 650.0], ['HINDPETRO', 'Hindustan Petroleum', 380.0],
  ['ICICIGI', 'ICICI Lombard', 1900.0], ['ICICIPRULI', 'ICICI Prudential Life', 650.0],
  ['INDIGO', 'InterGlobe Aviation', 4600.0], ['INDUSINDBK', 'IndusInd Bank', 1000.0],
  ['IOC', 'Indian Oil Corp', 140.0], ['IRCTC', 'IRCTC', 780.0],
  ['JINDALSTEL', 'Jindal Steel & Power', 950.0], ['JIOFIN', 'Jio Financial Services', 320.0],
  ['LICI', 'Life Insurance Corp', 900.0], ['LTIM', 'LTIMindtree', 5800.0],
  ['MOTHERSON', 'Samvardhana Motherson', 155.0], ['MPHASIS', 'Mphasis', 2800.0],
  ['MRF', 'MRF', 130000.0], ['MUTHOOTFIN', 'Muthoot Finance', 2000.0],
  ['NAUKRI', 'Info Edge India', 8000.0], ['NMDC', 'NMDC', 65.0],
  ['PAGEIND', 'Page Industries', 42000.0], ['PIDILITIND', 'Pidilite Industries', 3000.0],
  ['PNB', 'Punjab National Bank', 100.0], ['RECLTD', 'REC', 480.0],
  ['SAIL', 'Steel Authority of India', 120.0], ['SBICARD', 'SBI Cards & Payment', 720.0],
  ['SBILIFE', 'SBI Life Insurance', 1550.0], ['SHREECEM', 'Shree Cement', 27000.0],
  ['SIEMENS', 'Siemens', 6800.0], ['SRF', 'SRF', 2400.0],
  ['TATAPOWER', 'Tata Power', 380.0], ['TORNTPHARM', 'Torrent Pharma', 3300.0],
  ['TRENT', 'Trent', 6500.0], ['TVSMOTOR', 'TVS Motor', 2500.0],
  ['UPL', 'UPL', 620.0], ['VBL', 'Varun Beverages', 550.0],
  ['VEDL', 'Vedanta', 440.0], ['ZYDUSLIFE', 'Zydus Lifesciences', 950.0],
  ['ABB', 'ABB India', 6800.0], ['ACC', 'ACC', 2000.0],
  ['AUBANK', 'AU Small Finance Bank', 620.0], ['BANDHANBNK', 'Bandhan Bank', 180.0],
  ['BERGEPAINT', 'Berger Paints', 500.0], ['BIOCON', 'Biocon', 350.0],
  ['BOSCHLTD', 'Bosch', 34000.0], ['COLPAL', 'Colgate-Palmolive', 2700.0],
  ['CONCOR', 'Container Corp', 780.0], ['COFORGE', 'Coforge', 8000.0],
  ['CUMMINSIND', 'Cummins India', 3300.0], ['ESCORTS', 'Escorts Kubota', 3500.0],
  ['GODREJPROP', 'Godrej Properties', 2500.0], ['HAL', 'Hindustan Aeronautics', 4300.0],
  ['IDFCFIRSTB', 'IDFC First Bank', 65.0], ['INDHOTEL', 'Indian Hotels', 700.0],
  ['IGL', 'Indraprastha Gas', 200.0], ['LUPIN', 'Lupin', 2000.0],
  ['MARICO', 'Marico', 650.0], ['MAXHEALTH', 'Max Healthcare', 1000.0],
  ['NHPC', 'NHPC', 85.0], ['OBEROIRLTY', 'Oberoi Realty', 1900.0],
  ['OFSS', 'Oracle Fin Services', 11000.0], ['PERSISTENT', 'Persistent Systems', 5800.0],
  ['PETRONET', 'Petronet LNG', 320.0], ['PFC', 'Power Finance Corp', 450.0],
  ['POLYCAB', 'Polycab India', 6500.0], ['TATACOMM', 'Tata Communications', 1700.0],
  ['TATAELXSI', 'Tata Elxsi', 6500.0], ['YESBANK', 'Yes Bank', 20.0],
  ['ZOMATO', 'Eternal (Zomato)', 260.0], ['PAYTM', 'One97 (Paytm)', 900.0],
  ['NYKAA', 'FSN E-Commerce (Nykaa)', 180.0], ['DELHIVERY', 'Delhivery', 380.0],
  ['DMART', 'Avenue Supermarts', 4000.0], ['IDEA', 'Vodafone Idea', 8.0],
  ['INDUSTOWER', 'Indus Towers', 350.0], ['SUZLON', 'Suzlon Energy', 60.0],
  ['IREDA', 'IREDA', 180.0], ['BSE', 'BSE', 2600.0],
  ['HUDCO', 'HUDCO', 220.0], ['NATIONALUM', 'National Aluminium', 180.0],
];

// Create the backend, schema, and seed data. MUST be awaited before serving.
async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }, // Supabase / most managed PG need SSL
      max: 8,
      keepAlive: true,               // stop the pooler silently dropping idle sockets
      idleTimeoutMillis: 30000,      // recycle our idle clients before Supabase does
      connectionTimeoutMillis: 10000,
    });
    // Supabase's connection pooler closes idle connections. node-postgres raises
    // that as an 'error' EVENT on the pool — and an unhandled 'error' event kills
    // the whole process (which is why pm2 was restart-looping). Listening here
    // makes it a logged, recovered event: the pool just opens a fresh client.
    pool.on('error', (e) => console.error('[db] idle client dropped (recovered):', e.message));
    backend = {
      query: (t, p) => pool.query(t, p),
      connect: () => pool.connect(),
      execScript: (sql) => pool.query(sql),
      end: () => pool.end(),
    };
  } else {
    // No DATABASE_URL -> the embedded local DB. That is correct for local dev, but
    // on a deployed server it means the app silently starts on an EMPTY database:
    // real customers cannot log in and their holdings look gone. Make it loud.
    if (process.env.NODE_ENV === 'production' || process.env.PM2_HOME || process.env.PM_ID) {
      console.error('='.repeat(72));
      console.error('!! DATABASE_URL IS NOT SET — starting on the LOCAL, EMPTY database.');
      console.error('!! Live customer accounts, funds and holdings will NOT be visible.');
      console.error('!! Set DATABASE_URL in server/.env and restart before serving users.');
      console.error('='.repeat(72));
    }
    const { PGlite } = require('@electric-sql/pglite');
    const dir = path.join(config.dataDir, 'pgdata');
    const pg = new PGlite(dir);
    await pg.waitReady;
    backend = {
      query: (t, p) => pg.query(t, p),
      connect: async () => ({ query: (t, p) => pg.query(t, p), release() {} }),
      execScript: (sql) => pg.exec(sql),
      end: () => pg.close(),
    };
  }

  await backend.execScript(SCHEMA);

  // seed default settings + payment placeholders (idempotent)
  for (const [k, v] of Object.entries({ ...DEFAULT_SETTINGS, ...PAYMENT_DEFAULTS })) {
    await run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', k, v);
  }

  // seed admin user + wallet
  const admin = await get("SELECT id FROM users WHERE role = 'admin'");
  if (!admin) {
    const r = await run("INSERT INTO users (mobile, email, password_hash, role, status) VALUES (?, ?, ?, 'admin', 'Active')",
      '9999999999', 'admin@finvora.local', scryptHash('Admin@123'));
    await run('INSERT INTO wallets (user_id, balance) VALUES (?, ?)', r.lastInsertRowid, 0);
  }

  // seed instruments
  for (const [symbol, name, price] of SEED_INSTRUMENTS) {
    await run('INSERT INTO instruments (symbol, name, base_price) VALUES (?, ?, ?) ON CONFLICT(symbol) DO NOTHING', symbol, name, price);
  }
  // seed commodity contracts (MCX segment). base_price is only a placeholder for
  // the very first tick — the live price comes from marketdata.js COMMODITY_FEED.
  for (const [symbol, name, price, lot] of SEED_COMMODITIES) {
    await run(
      "INSERT INTO instruments (symbol, name, base_price, exchange, kind, lot_size) VALUES (?, ?, ?, 'MCX', 'commodity', ?) ON CONFLICT(symbol) DO NOTHING",
      symbol, name, price, lot,
    );
    // Repair rows seeded before the lot sizes were verified against MCX.
    // NOTE: deliberately NOT filtered on kind='commodity'. A row created by an
    // earlier seed (or by hand) as kind='equity'/exchange='NSE' would survive the
    // ON CONFLICT DO NOTHING above, and a filtered UPDATE could never fix it — so
    // it would keep the 15:30 equity cut-off and every MCX order placed in the
    // evening session was queued as an AMO instead of executing.
    await run(
      "UPDATE instruments SET lot_size = ?, name = ?, base_price = ?, exchange = 'MCX', kind = 'commodity' WHERE symbol = ?",
      lot, name, price, symbol,
    );
  }
}

module.exports = { init, run, get, all, tx, setting, settingStr, setSetting, scryptHash, SEED_COMMODITIES };

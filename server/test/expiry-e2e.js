// Expiry settlement, end to end on a real (throwaway) database.
//
//   node --max-old-space-size=256 test/expiry-e2e.js
//
// Checks that expired options/futures are SETTLED (not left open at a model
// price), that pending orders on them are cancelled, that nothing still live is
// touched, that an expired contract can't be traded, and that an MCX month's
// holders are settled at that month's last price.
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 4596;
process.env.PORT = String(PORT);
process.env.FEED_MODE = 'sim';
process.env.SMS_MODE = 'demo';
process.env.GATEWAY_MODE = 'demo';
process.env.MARKET_TEST_STATE = 'open'; // trading-hours gate open; expiry is judged by date
delete process.env.DATABASE_URL;
process.env.DATA_DIR = path.join(__dirname, '..', 'data', 'expiry-run');
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });

let pass = 0; const fails = [];
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); return; }
  fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
}
const isoDay = (days) => new Date(Date.now() + 19800000 + days * 86400000).toISOString().slice(0, 10);
const near = (a, b, tol) => Math.abs(Number(a) - Number(b)) <= tol;

require(path.join(__dirname, '..', 'src', 'index.js'));

(async () => {
  const BASE = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  const db = require('../src/db');
  const market = require('../src/marketdata');
  const expiry = require('../src/expiry');
  const { signToken } = require('../src/auth');

  await db.run(`INSERT INTO users (mobile, email, password_hash, role, status)
    VALUES ('9812345672','expiry@finvora.local','x:y','investor','Active') ON CONFLICT (mobile) DO NOTHING`);
  const user = await db.get("SELECT id FROM users WHERE mobile = '9812345672'");
  await db.run('INSERT INTO wallets (user_id, balance) VALUES (?, 100000) ON CONFLICT(user_id) DO UPDATE SET balance = 100000', user.id);
  const H = { Authorization: `Bearer ${signToken({ uid: user.id })}`, 'Content-Type': 'application/json' };
  const wallet = async () => Number((await db.get('SELECT balance FROM wallets WHERE user_id = ?', user.id)).balance);

  const spot = market.spotOf('NIFTY 50');
  const K = Math.round(spot / 50) * 50;
  const yesterday = isoDay(-1), tomorrow = isoDay(1);
  const mk = async (sym, fields) => {
    const f = { exchange: 'NFO', base_price: 10, kind: 'option', underlying: 'NIFTY 50', opt_type: null, strike: null, expiry: yesterday, lot_size: 65, ...fields };
    await db.run(`INSERT INTO instruments (symbol, name, exchange, base_price, kind, underlying, opt_type, strike, expiry, lot_size)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, sym, sym, f.exchange, f.base_price, f.kind, f.underlying, f.opt_type, f.strike, f.expiry, f.lot_size);
    const inst = await db.get('SELECT * FROM instruments WHERE symbol = ?', sym);
    if (f.kind === 'option') market.registerOption(inst); else if (f.kind === 'future') market.registerFuture(inst);
    return inst;
  };
  const hold = (inst, qty, avg) => db.run('INSERT INTO holdings (user_id, instrument_id, qty, avg_price, margin_used) VALUES (?,?,?,?,?)',
    user.id, inst.id, qty, avg, qty * avg);

  // --- positions (the wallet already paid for them: margin_used = qty × avg) ---
  const itmCall = await mk('TEST NIFTY ITM CE', { opt_type: 'CE', strike: K - 200 });      // intrinsic ≈ spot - K + 200
  const otmPut = await mk('TEST NIFTY OTM PE', { opt_type: 'PE', strike: K - 1000 });      // worthless
  const liveCall = await mk('TEST NIFTY LIVE CE', { opt_type: 'CE', strike: K, expiry: tomorrow });
  const fut = await mk('TEST NIFTY FUT', { kind: 'future', opt_type: null, strike: null });
  const futNoPx = await mk('TEST BANK FUT', { kind: 'future', underlying: 'NIFTY BANK', lot_size: 30 });
  await hold(itmCall, 65, 100);
  await hold(otmPut, 65, 20);
  await hold(liveCall, 65, 50);
  await hold(fut, 65, spot - 100);
  await hold(futNoPx, 30, 50000);
  market.__test.setFutureLive('NIFTY 50', yesterday, round2(spot + 30));
  await db.run(`INSERT INTO orders (user_id, instrument_id, side, qty, price, ltp_at_order, feed_status_at_order, status)
    VALUES (?,?,?,?,?,?,?, 'Pending')`, user.id, itmCall.id, 'SELL', 65, 100, 100, 'LIVE');

  const before = await wallet();
  console.log(`\nspot NIFTY ${spot}, strike ITM ${K - 200}, OTM put ${K - 1000}; wallet ₹${before}`);
  console.log('\n--- run the expiry engine ------------------------------------');
  const res = await expiry.runOnce();
  const spotAfter = market.spotOf('NIFTY 50');
  check('engine ran', !!res, JSON.stringify(res));

  const held = async (inst) => (await db.get('SELECT qty FROM holdings WHERE user_id = ? AND instrument_id = ?', user.id, inst.id))?.qty || 0;
  const sellOf = (inst) => db.get("SELECT * FROM orders WHERE instrument_id = ? AND side = 'SELL' AND status = 'Executed' AND feed_status_at_order = 'EXPIRY'", inst.id);

  check('expired ITM call is closed', (await held(itmCall)) === 0);
  const s1 = await sellOf(itmCall);
  check('…settled at intrinsic value (spot − strike)', s1 && near(s1.exec_price, Math.max(0, spotAfter - (K - 200)), Math.abs(spotAfter - spot) + 5),
    s1 && `exec ₹${s1.exec_price}, spot ₹${spotAfter}, strike ${K - 200}`);
  check('…with realised P&L = (settle − cost) × qty', s1 && near(s1.realized_pnl, (s1.exec_price - 100) * 65, 0.05), s1 && `pnl ${s1.realized_pnl}`);
  const cancelled = await db.get("SELECT status, reject_reason FROM orders WHERE instrument_id = ? AND side = 'SELL' AND status = 'Cancelled'", itmCall.id);
  check('pending order on the expired contract was cancelled', cancelled && /expired/i.test(cancelled.reject_reason || ''), JSON.stringify(cancelled));

  check('expired OTM put is closed', (await held(otmPut)) === 0);
  const s2 = await sellOf(otmPut);
  check('…settled at ₹0 (whole premium lost)', s2 && Number(s2.exec_price) === 0 && near(s2.realized_pnl, -20 * 65, 0.01), s2 && `exec ${s2.exec_price} pnl ${s2.realized_pnl}`);

  check('NOT-yet-expired option is untouched', (await held(liveCall)) === 65);

  check('expired future is closed', (await held(fut)) === 0);
  const s3 = await sellOf(fut);
  check('…at its last traded price', s3 && near(s3.exec_price, round2(spot + 30), 0.01), s3 && `exec ${s3.exec_price}`);

  check('future with NO price stays open (never settled on a guess)', (await held(futNoPx)) === 30);
  const alert = await db.get("SELECT * FROM notifications WHERE type = 'EXPIRY_NO_PRICE' AND title LIKE ?", '%TEST BANK FUT%');
  check('…and the admin is alerted', !!alert);

  const after = await wallet();
  const expectDelta = round2((65 * 100 + s1.realized_pnl) + (65 * 20 + s2.realized_pnl) + (65 * (spot - 100) + s3.realized_pnl));
  check('wallet credited exactly margin released + P&L', near(after - before, expectDelta, 0.05), `Δ ₹${round2(after - before)} vs ₹${expectDelta}`);
  const note = await db.get("SELECT * FROM notifications WHERE user_id = ? AND type = 'EXPIRY_SETTLEMENT'", user.id);
  check('client is notified', !!note && /settled at/.test(note.body || ''), note && note.body);

  console.log('\n--- idempotent -----------------------------------------------');
  await expiry.runOnce();
  const sells = Number((await db.get("SELECT COUNT(*) n FROM orders WHERE user_id = ? AND feed_status_at_order = 'EXPIRY'", user.id)).n);
  check('a second run settles nothing twice', sells === 3, `${sells} expiry sells`);

  console.log('\n--- expired contracts cannot be traded -------------------------');
  const post = (b) => fetch(`${BASE}/api/orders`, { method: 'POST', headers: H, body: JSON.stringify(b) }).then(async (r) => ({ s: r.status, b: await r.json() }));
  const buyExpired = await post({ instrument_id: itmCall.id, side: 'BUY', qty: 65 });
  check('BUY on an expired option -> 409', buyExpired.s === 409 && buyExpired.b.expired === true, JSON.stringify(buyExpired.b));

  console.log('\n--- MCX month ends: holders settled at that month\'s last price --');
  const gold = await db.get("SELECT * FROM instruments WHERE symbol = 'GOLD'");
  await db.run('UPDATE instruments SET expiry = ? WHERE id = ?', yesterday, gold.id);
  const goldPx = market.getQuote(gold.id).ltp;
  await hold(gold, 100, goldPx - 50);
  const crude = await db.get("SELECT * FROM instruments WHERE symbol = 'CRUDEOIL'");
  await db.run('UPDATE instruments SET expiry = ? WHERE id = ?', tomorrow, crude.id);
  await hold(crude, 100, 100);
  const rolled = await expiry.rollCommodities(new Date());
  check('GOLD month expired -> position settled', (await held(gold)) === 0, JSON.stringify(rolled));
  const sg = await sellOf(gold);
  check('…at GOLD\'s last price', sg && near(sg.exec_price, goldPx, goldPx * 0.01), sg && `exec ${sg.exec_price} vs ${goldPx}`);
  check('CRUDEOIL month still live -> untouched', (await held(crude)) === 100);

  console.log('\n--- futures endpoints outside the live feed --------------------');
  const fu = await fetch(`${BASE}/api/markets/futures?symbol=NIFTY%2050`, { headers: H });
  check('futures need the live feed (503 in sim, never a made-up price)', fu.status === 503);
  const und = await (await fetch(`${BASE}/api/markets/underlyings`, { headers: H })).json();
  const n = und.underlyings.find((u) => u.symbol === 'NIFTY 50');
  check('underlyings carry has_options / has_futures flags', n && n.has_options === true && n.has_futures === false, JSON.stringify(n));

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) console.log('FAILURES:\n - ' + fails.join('\n - '));
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('\nTEST ERROR:', e); process.exit(1); });

function round2(n) { return Math.round(n * 100) / 100; }

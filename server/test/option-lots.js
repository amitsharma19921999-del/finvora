// Option (F&O) lot sizes and strikes must be the EXCHANGE's, never guessed.
//
// Background: the chain used a price-band formula for stock lots and a stale
// index table — it matched NSE for 0 of 25 stocks (RELIANCE 250 vs real 500) and
// NIFTY was 75 after NSE moved it to 65. It also offered a chain on NIFTY IT,
// which has no listed options, and strikes that do not exist (TCS every 50 when
// NSE lists every 20).
//
//   node test/option-lots.js                     unit + HTTP checks (sim feed)
//   node test/option-lots.js <scrip-master.json> also diff the fallback table
//                                                against a downloaded Angel master
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 4597;
process.env.PORT = String(PORT);
process.env.FEED_MODE = 'sim';
process.env.SMS_MODE = 'demo';
process.env.GATEWAY_MODE = 'demo';
delete process.env.DATABASE_URL;
process.env.DATA_DIR = path.join(__dirname, '..', 'data', 'option-lots-run');
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });

const opt = require('../src/options');
const angel = require('../src/feeds/angel');

let pass = 0; const fails = [];
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); return true; }
  fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  return false;
}

// SmartAPI expiry string N days from now, e.g. 08DEC2026.
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const aExp = (days) => {
  const d = new Date(Date.now() + days * 86400000);
  return `${String(d.getUTCDate()).padStart(2, '0')}${MON[d.getUTCMonth()]}${d.getUTCFullYear()}`;
};

(async () => {
  console.log('\n--- fallback table (options.js) ------------------------------');
  check('NIFTY 50 lot is 65', opt.lotSizeFor('NIFTY 50', 'index') === 65, opt.lotSizeFor('NIFTY 50', 'index'));
  check('NIFTY BANK lot is 30', opt.lotSizeFor('NIFTY BANK', 'index') === 30);
  check('NIFTY FIN lot is 60', opt.lotSizeFor('NIFTY FIN', 'index') === 60);
  check('SENSEX lot is 20', opt.lotSizeFor('SENSEX', 'index') === 20);
  check('NIFTY IT has NO options', opt.lotSizeFor('NIFTY IT', 'index') === null);
  check('RELIANCE lot is 500 (formula said 250)', opt.lotSizeFor('RELIANCE', 'stock') === 500);
  check('TCS lot is 225 (formula said 125)', opt.lotSizeFor('TCS', 'stock') === 225);
  check('MARUTI lot is 50 (formula said 125)', opt.lotSizeFor('MARUTI', 'stock') === 50);
  check('a non-F&O stock gets null, not a guess', opt.lotSizeFor('ZOMATO', 'stock') === null);

  console.log('\n--- strike picker -------------------------------------------');
  const tcs = []; for (let k = 2000; k <= 3200; k += 20) tcs.push(k);
  const p = opt.pickStrikes(tcs, 2572.5);
  check('13 strikes', p && p.strikes.length === 13, p && p.strikes.length);
  check('every strike is a listed one', p && p.strikes.every((k) => tcs.includes(k)));
  check('ATM = listed strike nearest spot (2580)', p && p.atm === 2580, p && p.atm);
  check('step = real interval (20)', p && p.step === 20, p && p.step);
  const edge = opt.pickStrikes(tcs, 2001);
  check('near the bottom of the list still returns 13', edge && edge.strikes.length === 13 && edge.strikes[0] === 2000);
  check('no strikes -> null (caller uses the model ladder)', opt.pickStrikes([], 2500) === null);

  console.log('\n--- Angel instrument master parsing -------------------------');
  const e1 = aExp(5), e2 = aExp(40), old = aExp(-10);
  const row = (o) => ({ token: String(Math.random()).slice(2, 8), ...o });
  const fixture = [
    // NIFTY: lot revised between expiries (65 now, 75 later) — per-expiry wins
    ...[25500, 25550, 25600].flatMap((k) => ['CE', 'PE'].map((t) => row({ exch_seg: 'NFO', instrumenttype: 'OPTIDX', name: 'NIFTY', symbol: `NIFTY${e1}${k}${t}`, expiry: e1, strike: String(k * 100), lotsize: '65' }))),
    // a strike the exchange lists as a PUT only
    row({ exch_seg: 'NFO', instrumenttype: 'OPTIDX', name: 'NIFTY', symbol: `NIFTY${e1}25650PE`, expiry: e1, strike: '2565000', lotsize: '65' }),
    row({ exch_seg: 'NFO', instrumenttype: 'OPTIDX', name: 'NIFTY', symbol: `NIFTY${e2}25600CE`, expiry: e2, strike: '2560000', lotsize: '75' }),
    row({ exch_seg: 'NFO', instrumenttype: 'OPTIDX', name: 'NIFTY', symbol: `NIFTY${old}25600CE`, expiry: old, strike: '2560000', lotsize: '75' }),
    // SENSEX lives on BSE
    row({ exch_seg: 'BFO', instrumenttype: 'OPTIDX', name: 'SENSEX', symbol: `SENSEX${e1}83300CE`, expiry: e1, strike: '8330000', lotsize: '20' }),
    // a BSE stock option with an NSE name must NOT be merged in
    row({ exch_seg: 'BFO', instrumenttype: 'OPTSTK', name: 'RELIANCE', symbol: `RELIANCE${e1}1400CE`, expiry: e1, strike: '140000', lotsize: '250' }),
    row({ exch_seg: 'NFO', instrumenttype: 'OPTSTK', name: 'RELIANCE', symbol: `RELIANCE${e1}1380CE`, expiry: e1, strike: '138000', lotsize: '500' }),
    row({ exch_seg: 'MCX', instrumenttype: 'FUTCOM', name: 'GOLD', symbol: `GOLD${e1}FUT`, expiry: e1, strike: '0', lotsize: '1' }),
  ];
  angel._ingest(fixture);
  check('NIFTY lot for the near expiry = 65', angel.optionLot('NIFTY', e1) === 65, angel.optionLot('NIFTY', e1));
  check('NIFTY lot for the revised expiry = 75', angel.optionLot('NIFTY', e2) === 75, angel.optionLot('NIFTY', e2));
  check('no expiry -> nearest live expiry (65)', angel.optionLot('NIFTY') === 65);
  check('expired contracts are not offered', !angel.expiriesFor('NIFTY').includes(old));
  check('strikes listed for the expiry', JSON.stringify(angel.strikesFor('NIFTY', e1)) === '[25500,25550,25600,25650]');
  check('put-only strike is not offered as a call', JSON.stringify(angel.strikesFor('NIFTY', e1, 'CE')) === '[25500,25550,25600]'
    && angel.strikesFor('NIFTY', e1, 'PE').includes(25650));
  check('SENSEX options load from BFO', angel.optionLot('SENSEX') === 20 && angel.optionsFor('SENSEX')[0].exch === 'BFO');
  check('RELIANCE uses only NSE contracts (lot 500)', angel.optionLot('RELIANCE') === 500
    && angel.optionsFor('RELIANCE').every((c) => c.exch === 'NFO'));
  check('an unlisted underlying -> null', angel.optionLot('NIFTYIT') === null);

  // Optional: diff the fallback snapshot against a real, current master.
  const file = process.argv[2];
  if (file) {
    console.log('\n--- fallback table vs live Angel master ---------------------');
    angel._ingest(JSON.parse(fs.readFileSync(file, 'utf8')));
    const IDX = { 'NIFTY 50': 'NIFTY', 'NIFTY BANK': 'BANKNIFTY', 'NIFTY FIN': 'FINNIFTY', SENSEX: 'SENSEX' };
    let drift = 0;
    for (const [sym, name] of Object.entries(IDX)) {
      const real = angel.optionLot(name);
      if (real !== opt.INDEX_LOTS[sym]) { drift += 1; console.log(`    ${sym}: table ${opt.INDEX_LOTS[sym]}, exchange ${real}`); }
    }
    for (const [sym, lot] of Object.entries(opt.STOCK_LOTS)) {
      const real = angel.optionLot(sym);
      if (real !== lot) { drift += 1; console.log(`    ${sym}: table ${lot}, exchange ${real}`); }
    }
    check('fallback table matches the exchange (else regenerate it)', drift === 0, `${drift} differ`);
    check('NIFTY IT still has no listed options', angel.optionLot('NIFTYIT') === null && angel.optionLot('NIFTY IT') === null);
  }

  console.log('\n--- HTTP: chain + contract creation (sim feed) --------------');
  require(path.join(__dirname, '..', 'src', 'index.js'));
  const BASE = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  const db = require('../src/db');
  const { signToken } = require('../src/auth');
  await db.run(`INSERT INTO users (mobile, email, password_hash, role, status)
    VALUES ('9812345671','lots@finvora.local','x:y','investor','Active') ON CONFLICT (mobile) DO NOTHING`);
  const user = await db.get("SELECT id FROM users WHERE mobile = '9812345671'");
  const H = { Authorization: `Bearer ${signToken({ uid: user.id })}`, 'Content-Type': 'application/json' };
  const get = (u) => fetch(BASE + u, { headers: H }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const post = (u, b) => fetch(BASE + u, { method: 'POST', headers: H, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const und = (await get('/api/markets/underlyings')).body.underlyings.map((u) => u.symbol);
  check('NIFTY IT is not offered for options', !und.includes('NIFTY IT'));
  check('NIFTY 50 and RELIANCE are offered', und.includes('NIFTY 50') && und.includes('RELIANCE'));
  check('commodities are not offered as option underlyings', !und.includes('GOLD') && !und.includes('CRUDEOIL'));
  const nonFno = ['TATAMOTORS', 'ZOMATO', 'IRCTC'].filter((s) => und.includes(s));
  check('non-F&O stocks are not offered', nonFno.length === 0, nonFno.join(','));

  const nifty = await get('/api/markets/options?symbol=' + encodeURIComponent('NIFTY 50'));
  check('NIFTY chain lot = 65', nifty.body.lot_size === 65, nifty.body.lot_size);
  const rel = await get('/api/markets/options?symbol=RELIANCE');
  check('RELIANCE chain lot = 500', rel.body.lot_size === 500, rel.body.lot_size);
  const nit = await get('/api/markets/options?symbol=' + encodeURIComponent('NIFTY IT'));
  check('NIFTY IT chain -> 404', nit.status === 404 && /no exchange-listed options/.test(nit.body.error || ''), JSON.stringify(nit.body));

  const exp = rel.body.expiry;
  const sel = await post('/api/markets/options/select', { underlying: 'RELIANCE', expiry: exp, strike: rel.body.atm, opt_type: 'CE' });
  check('new RELIANCE contract is created with lot 500', sel.body.lot_size === 500, JSON.stringify(sel.body).slice(0, 160));
  const bad = await post('/api/markets/options/select', { underlying: 'NIFTY IT', expiry: exp, strike: 32700, opt_type: 'CE' });
  check('cannot create a NIFTY IT contract', bad.status === 404, JSON.stringify(bad.body));

  // Contract rows left over from the old formula (lot 250):
  const strikeA = rel.body.atm + 20, strikeB = rel.body.atm + 40;
  const mk = async (k) => {
    await db.run(`INSERT INTO instruments (symbol, name, exchange, base_price, kind, underlying, opt_type, strike, expiry, lot_size)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, opt.contractSymbol('RELIANCE', exp, k, 'CE'), `RELIANCE ${k} CE`, 'NFO', 10, 'option', 'RELIANCE', 'CE', k, exp, 250);
    return db.get('SELECT * FROM instruments WHERE symbol = ?', opt.contractSymbol('RELIANCE', exp, k, 'CE'));
  };
  const a = await mk(strikeA);
  const b = await mk(strikeB);
  await db.run('INSERT INTO holdings (user_id, instrument_id, qty, avg_price, margin_used) VALUES (?,?,?,?,?)', user.id, b.id, 250, 10, 2500);

  const ra = await post('/api/markets/options/select', { underlying: 'RELIANCE', expiry: exp, strike: strikeA, opt_type: 'CE' });
  check('old contract nobody holds is repaired to lot 500', ra.body.lot_size === 500
    && (await db.get('SELECT lot_size FROM instruments WHERE id = ?', a.id)).lot_size === 500, JSON.stringify(ra.body).slice(0, 120));
  const rb = await post('/api/markets/options/select', { underlying: 'RELIANCE', expiry: exp, strike: strikeB, opt_type: 'CE' });
  check('old contract someone HOLDS keeps lot 250 (position can still be closed)', rb.body.lot_size === 250
    && (await db.get('SELECT lot_size FROM instruments WHERE id = ?', b.id)).lot_size === 250, JSON.stringify(rb.body).slice(0, 120));
  const pf = (await get('/api/portfolio')).body.holdings.find((h) => h.instrument_id === b.id);
  check('that holding is still exactly 1 lot', pf && pf.qty / pf.lot_size === 1, pf && `${pf.qty}/${pf.lot_size}`);

  console.log('\n--- commodity lot labels -----------------------------------');
  const snap = (await get('/api/market/snapshot')).body.quotes;
  const g = snap.find((q) => q.symbol === 'GOLD'), gm = snap.find((q) => q.symbol === 'GOLDM'), c = snap.find((q) => q.symbol === 'CRUDEOIL');
  check('GOLD: lot_size 100 (× ₹/10 g) labelled "1 kg"', g && g.lot_size === 100 && g.lot_unit === '1 kg', g && `${g.lot_size} ${g.lot_unit}`);
  check('GOLDM: lot_size 10 labelled "100 g"', gm && gm.lot_size === 10 && gm.lot_unit === '100 g');
  check('CRUDEOIL: lot_size 100 labelled "100 barrels"', c && c.lot_size === 100 && c.lot_unit === '100 barrels');

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) { console.log('FAILURES:\n - ' + fails.join('\n - ')); }
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('\nTEST ERROR:', e); process.exit(1); });

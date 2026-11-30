// Trading-session rules per segment, at real IST wall-clock times.
//
//   node test/market-hours.js
//
// equity cash 9:15–3:30 · F&O 9:15–3:40 (from 3-Aug-2026) then 9:15–3:45 (from
// 7-Dec-2026, expiring INDEX contracts 3:30 on expiry day) · MCX 9:00–11:30 PM in
// US summer, 9:00–11:55 PM in US winter.
delete process.env.MARKET_TEST_STATE;
const mh = require('../src/markethours');

let pass = 0; const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); return; }
  fails.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
};
// 'YYYY-MM-DD HH:MM' IST -> Date
const ist = (s) => new Date(`${s.replace(' ', 'T')}:00+05:30`);

const stock = { kind: 'equity', exchange: 'NSE', symbol: 'RELIANCE' };
const gold = { kind: 'commodity', exchange: 'MCX', symbol: 'GOLD' };
const niftyOpt = (expiry) => ({ kind: 'option', exchange: 'NFO', underlying: 'NIFTY 50', expiry });
const relOpt = (expiry) => ({ kind: 'option', exchange: 'NFO', underlying: 'RELIANCE', expiry });
const sensexOpt = (expiry) => ({ kind: 'option', exchange: 'BFO', underlying: 'SENSEX', expiry });

console.log('\n--- segments ------------------------------------------------');
check('NSE option -> fno', mh.segmentOf(niftyOpt('2026-12-29')) === 'fno');
check('BSE (SENSEX) option -> fno', mh.segmentOf(sensexOpt('2026-12-03')) === 'fno');
check('MCX commodity -> commodity', mh.segmentOf(gold) === 'commodity');
check('an MCX option stays commodity', mh.segmentOf({ kind: 'option', exchange: 'MCX' }) === 'commodity');
check('cash stock -> equity', mh.segmentOf(stock) === 'equity');

console.log('\n--- now (Mon 30-Nov-2026): F&O closes 3:40 PM -----------------');
check('stock cash open 3:29 PM', mh.isInstrumentOpen(stock, ist('2026-11-30 15:29')));
check('stock cash CLOSED 3:31 PM', !mh.isInstrumentOpen(stock, ist('2026-11-30 15:31')));
check('NIFTY option OPEN 3:35 PM (was wrongly shut at 3:30)', mh.isInstrumentOpen(niftyOpt('2026-12-29'), ist('2026-11-30 15:35')));
check('NIFTY option CLOSED 3:41 PM', !mh.isInstrumentOpen(niftyOpt('2026-12-29'), ist('2026-11-30 15:41')));
check('expiring NIFTY (1 Dec) still to 3:40 before the new rule', mh.isInstrumentOpen(niftyOpt('2026-12-01'), ist('2026-12-01 15:35')));
check('F&O window label 3:40 PM', mh.sessionFor('fno', ist('2026-11-30 12:00')).closeLabel === '3:40 PM');

console.log('\n--- from Mon 07-Dec-2026: F&O to 3:45 PM ---------------------');
check('stock option OPEN 3:44 PM', mh.isInstrumentOpen(relOpt('2026-12-29'), ist('2026-12-07 15:44')));
check('stock option CLOSED 3:46 PM', !mh.isInstrumentOpen(relOpt('2026-12-29'), ist('2026-12-07 15:46')));
check('stock cash still CLOSED 3:31 PM', !mh.isInstrumentOpen(stock, ist('2026-12-07 15:31')));
check('F&O window label 3:45 PM', mh.sessionFor('fno', ist('2026-12-07 12:00')).closeLabel === '3:45 PM');
// NIFTY weekly expiry Tue 08-Dec-2026
check('EXPIRING NIFTY contract shut at 3:31 PM on its expiry day', !mh.isInstrumentOpen(niftyOpt('2026-12-08'), ist('2026-12-08 15:31')));
check('...but open at 3:29 PM', mh.isInstrumentOpen(niftyOpt('2026-12-08'), ist('2026-12-08 15:29')));
check('NON-expiring NIFTY contract open to 3:45 PM that day', mh.isInstrumentOpen(niftyOpt('2026-12-29'), ist('2026-12-08 15:44')));
check('expiring STOCK option keeps 3:45 PM on expiry day', mh.isInstrumentOpen(relOpt('2026-12-29'), ist('2026-12-29 15:44')));
check('expiring SENSEX contract shut 3:31 PM on expiry', !mh.isInstrumentOpen(sensexOpt('2026-12-10'), ist('2026-12-10 15:31')));
check('order message names the expiry-day close',
  /3:30 PM on its expiry day/.test(mh.instrumentSessionLabel(niftyOpt('2026-12-08'), ist('2026-12-08 15:31'))));

console.log('\n--- MCX ------------------------------------------------------');
check('GOLD open 11:50 PM in US winter (30-Nov)', mh.isInstrumentOpen(gold, ist('2026-11-30 23:50')));
check('GOLD CLOSED 11:56 PM in US winter', !mh.isInstrumentOpen(gold, ist('2026-11-30 23:56')));
check('GOLD CLOSED 11:40 PM in US summer (15-Jul)', !mh.isInstrumentOpen(gold, ist('2026-07-15 23:40')));
check('GOLD open 11:25 PM in US summer', mh.isInstrumentOpen(gold, ist('2026-07-15 23:25')));
check('GOLD open 8:59 AM? no', !mh.isInstrumentOpen(gold, ist('2026-11-30 08:59')));

console.log('\n--- weekends / holidays --------------------------------------');
check('Saturday: F&O closed', !mh.isInstrumentOpen(niftyOpt('2026-12-29'), ist('2026-12-05 11:00')));
check('Saturday: MCX closed', !mh.isInstrumentOpen(gold, ist('2026-12-05 11:00')));
check('Christmas: everything closed', !mh.isInstrumentOpen(stock, ist('2026-12-25 11:00'))
  && !mh.isInstrumentOpen(gold, ist('2026-12-25 20:00')) && !mh.isInstrumentOpen(relOpt('2026-12-29'), ist('2026-12-25 11:00')));
const snap = mh.sessionSnapshot(ist('2026-12-07 15:42'));
check('health snapshot lists fno separately', snap.fno && snap.fno.open === true && snap.equity.open === false, JSON.stringify(snap));

console.log('\n--- contract expiry -------------------------------------------');
const goldDec = { kind: 'commodity', exchange: 'MCX', symbol: 'GOLD', expiry: '2026-12-04' };
check('MCX month live on its expiry day before the close', !mh.contractExpired(goldDec, ist('2026-12-04 23:50')));
check('MCX month EXPIRED after the 11:55 PM close on its expiry day', mh.contractExpired(goldDec, ist('2026-12-04 23:56')));
check('MCX month expired the next day', mh.contractExpired(goldDec, ist('2026-12-05 10:00')));
check('NIFTY option live 3:29 PM on expiry (new rule)', !mh.contractExpired(niftyOpt('2026-12-08'), ist('2026-12-08 15:29')));
check('NIFTY option EXPIRED 3:31 PM on expiry (new rule)', mh.contractExpired(niftyOpt('2026-12-08'), ist('2026-12-08 15:31')));
check('stock option live 3:44 PM on expiry, expired 3:46 PM',
  !mh.contractExpired(relOpt('2026-12-29'), ist('2026-12-29 15:44')) && mh.contractExpired(relOpt('2026-12-29'), ist('2026-12-29 15:46')));
check('NIFTY 1-Dec expiry (old rule) runs to 3:40 PM',
  !mh.contractExpired(niftyOpt('2026-12-01'), ist('2026-12-01 15:39')) && mh.contractExpired(niftyOpt('2026-12-01'), ist('2026-12-01 15:41')));
check('MCX far-month future uses the MCX close', !mh.contractExpired({ kind: 'future', exchange: 'MCX', expiry: '2027-02-05' }, ist('2027-02-05 23:00')));
check('cash stock never expires', !mh.contractExpired(stock, ist('2030-01-01 12:00')));

console.log(`\n${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);

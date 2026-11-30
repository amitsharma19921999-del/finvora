// Finvora Trading Platform — API server entry point.
// Implements BPD v2.1 Phase 1: all 14 stages, Administrator Console,
// Notification Centre, Payment Gateway Integration, Live Market Data
// Integration, Reporting (incl. Audit, Settlement, Feed Health).
const express = require('express');
require('express-async-errors'); // route handlers' async errors reach the error middleware
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db'); // async Postgres layer — db.init() runs the schema + seeds

const market = require('./marketdata');
const gateway = require('./gateway');
const amo = require('./amo');
const { isMarketOpen, segmentOf, sessionSnapshot } = require('./markethours');

const authRoutes = require('./routes/auth.routes');
const kycBankRoutes = require('./routes/kyc-bank.routes');
const depositRoutes = require('./routes/deposits.routes');
const orderRoutes = require('./routes/orders.routes');
const portfolioRoutes = require('./routes/portfolio.routes');
const withdrawalRoutes = require('./routes/withdrawals.routes');
const adminRoutes = require('./routes/admin.routes');
const reportRoutes = require('./routes/reports.routes');
const marketRoutes = require('./routes/market.routes');

// Node kills the process on an unhandled promise rejection. On a live trading
// platform a transient DB/network blip must not take everyone offline — log it
// and keep serving. (uncaughtException still exits, so pm2 restarts cleanly.)
process.on('unhandledRejection', (e) => {
  console.error('[guard] unhandled rejection (kept running):', e && e.message ? e.message : e);
});

const app = express();
app.disable('x-powered-by');

// Raw body capture — required for webhook HMAC signature verification.
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
}));

// Dev CORS (Vite dev server on :5173). In production the API serves the PWA itself.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Gateway-Signature, X-Razorpay-Signature');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Webhook endpoints (public — signature-verified, not JWT-authenticated).
// Only the endpoint matching the active gateway mode is mounted, so the mock
// self-signed webhook cannot be invoked in a real-gateway deployment.
if (config.gatewayMode === 'mock') {
  app.post('/api/gateway/webhook', depositRoutes.webhookHandler('mock'));
} else if (config.gatewayMode === 'razorpay') {
  app.post('/api/gateway/webhook/razorpay', depositRoutes.webhookHandler('razorpay'));
}

app.use('/api/auth', authRoutes.router);
app.use('/api', kycBankRoutes.router);
app.use('/api', depositRoutes.router);
app.use('/api', orderRoutes.router);
app.use('/api', portfolioRoutes.router);
app.use('/api', withdrawalRoutes.router);
app.use('/api', marketRoutes.router);
app.use('/api', require('./routes/markets.routes').router);
app.use('/api/admin', adminRoutes.router);
app.use('/api/admin', reportRoutes.router);

// /api/health is the endpoint used to decide whether the site is alive, so it must
// answer even when something inside it is broken — never let an optional field turn
// the liveness probe itself into a 500.
app.get('/api/health', (req, res) => {
  const body = { ok: true, name: 'Finvora API', version: '2.1.0' };
  try { body.feed = market.publicHealth(); } catch (e) { body.feed = { error: e.message }; }
  try {
    body.market_open = isMarketOpen();
    body.sessions = sessionSnapshot();
  } catch (e) {
    body.sessions = { error: e.message };
  }
  res.json(body);
});

// Diagnostic: shows how the server classifies every MCX contract right now —
// its exchange/kind as stored, the segment that follows, its lot size and
// whether that segment is open. If a commodity ever gets queued as an AMO during
// MCX hours, this is the first thing to look at (no auth: nothing private here).
app.get('/api/health/segments', async (req, res) => {
  try {
    const rows = await db.all(
      "SELECT id, symbol, name, exchange, kind, lot_size FROM instruments WHERE kind = 'commodity' OR exchange IN ('MCX','NCDEX') ORDER BY symbol"
    );
    res.json({
      sessions: sessionSnapshot(),
      commodities: rows.map((r) => {
        const segment = segmentOf(r);
        return { ...r, segment, open_now: isMarketOpen(new Date(), segment) };
      }),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Public UI config — lets the client hide developer/demo scaffolding (on-screen
// OTP hints, demo-login box) in a production deployment. DEMO_HINTS=false forces
// them off even while still using the free demo SMS mode.
app.get('/api/app-config', (req, res) => {
  const demoHints = process.env.DEMO_HINTS != null ? process.env.DEMO_HINTS === 'true' : config.smsMode === 'demo';
  res.json({
    brand: process.env.BRAND_NAME || 'Finvora',
    demo_hints: demoHints,
    sms_demo: config.smsMode === 'demo',
    gateway_mock: config.gatewayMode === 'mock',
  });
});

// Serve the built PWA (single-server production deploy).
const dist = path.join(__dirname, '..', '..', 'client', 'dist');

// Android TWA (installed APK) verification — Digital Asset Links. Serving this lets
// the installed APK open FULL-SCREEN with no browser address bar. Put the
// assetlinks.json from your PWABuilder package at
// client/public/.well-known/assetlinks.json (then rebuild/redeploy).
app.get('/.well-known/assetlinks.json', (req, res) => {
  const candidates = [
    path.join(dist, '.well-known', 'assetlinks.json'),
    path.join(__dirname, '..', '..', 'client', 'public', '.well-known', 'assetlinks.json'),
  ];
  const f = candidates.find((p) => fs.existsSync(p));
  if (f) return res.type('application/json').sendFile(f);
  res.status(404).json({ error: 'assetlinks.json not configured yet' });
});

if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use('/api', (req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[error]', err);
  res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
});

async function main() {
  await db.init();          // create schema + seed admin/instruments (Postgres / Supabase or local PGlite)
  await market.start();     // load instruments into memory + start the live feed
  gateway.startWatchdog();
  amo.startAmoRunner(); // executes queued After-Market Orders at the next market open
  require('./risk').startRiskEngine(); // per-client max-loss + timed square-off
  require('./expiry').startExpiryEngine(); // settle expired F&O + roll MCX months after settling
  app.listen(config.port, () => {
    console.log(`\nFinvora API running   → http://localhost:${config.port}`);
    console.log(`DB: ${process.env.DATABASE_URL ? 'Postgres (DATABASE_URL)' : 'local PGlite (data/pgdata)'}`);
    console.log(`Feed mode: ${config.feedMode} | Gateway mode: ${config.gatewayMode} | SMS mode: ${config.smsMode}`);
    // Purely informational. Guarded because this runs AFTER the port is bound: an
    // uncaught throw here (e.g. a half-deployed markethours.js where
    // sessionSnapshot is undefined) would crash-loop the process and take the
    // whole site to a 502 — for a log line. Never let cosmetics kill boot.
    try {
      const snap = sessionSnapshot();
      console.log(`Sessions @ ${snap.ist} IST → equity ${snap.equity.window} ${snap.equity.open ? 'OPEN' : 'closed'} | commodity ${snap.commodity.window} ${snap.commodity.open ? 'OPEN' : 'closed'}`);
    } catch (e) {
      console.warn('[startup] session snapshot unavailable:', e.message,
        '— check that src/markethours.js is fully deployed.');
    }
    // Never print credentials on a deployed server — logs get shared/screenshotted.
    if (config.feedMode === 'sim' && !process.env.DATABASE_URL) {
      console.log('Admin login → mobile: 9999999999  password: Admin@123  (local dev only)\n');
    } else {
      console.log('Admin console → sign in with your administrator account.\n');
    }
  });
}
main().catch((e) => { console.error('[startup] failed:', e); process.exit(1); });

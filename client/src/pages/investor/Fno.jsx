// F&O · Futures & Options — broker-grade, TRADABLE chains for indices, F&O
// stocks and MCX commodities, at live exchange prices.
//   Options: /api/markets/options renders CALLS | STRIKE | PUTS; tap a premium.
//   Futures: /api/markets/futures lists every live month; tap Buy.
// Either way the contract is materialised via its /select endpoint and the trade
// goes through the normal /orders pipeline (fixed price, lots × lot size). The
// view refetches on every 'prices' tick, throttled to at most once per ~4s.
import { useEffect, useRef, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, num, lotHint } from '../../api';
import { subscribe } from '../../realtime';
import { useToast, Card, Segmented, Spinner, EmptyState, Modal, Field } from '../../components/ui';
import { useLivePrices, FeedBadge, LivePrice, ChangePct } from '../../components/market';

// Option LTP / premiums render as plain 2-decimal numbers (no ₹) — exactly how a
// real option chain shows them.
const fmt2 = (n) =>
  Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Currency futures tick in ₹0.0025, so they need 4 decimals (USDINR 84.2525).
const fmtPx = (n, dp = 2) =>
  Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp });

const shortDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
};

// Two stacked semi-transparent layers of the same variable deepen the wash for the
// in-the-money side — keeps us strictly on CSS variables (no raw colours).
const DEEP_GREEN = 'linear-gradient(var(--up-soft), var(--up-soft)), var(--up-soft)';
const DEEP_RED = 'linear-gradient(var(--down-soft), var(--down-soft)), var(--down-soft)';

const DEFAULT_SYMBOL = 'NIFTY 50';

// ---- Order ticket for one option OR futures contract ------------------------
function ContractTicket({ ctx, onClose, onPlaced }) {
  const toast = useToast();
  const navigate = useNavigate();
  const [side, setSide] = useState('BUY');
  const [lots, setLots] = useState('1');
  const [sel, setSel] = useState(null); // { instrument_id, lot_size, ltp } from /select
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const isFut = ctx.kind === 'future';

  // Materialise the contract + fetch its live price when the ticket opens.
  useEffect(() => {
    let alive = true;
    setLoading(true);
    const req = isFut
      ? api.post('/api/markets/futures/select', { underlying: ctx.underlying, expiry: ctx.expiry })
      : api.post('/api/markets/options/select', {
        underlying: ctx.underlying, expiry: ctx.expiry, strike: ctx.strike, opt_type: ctx.opt_type,
      });
    req
      .then((d) => { if (alive) setSel(d); })
      .catch((e) => { if (alive) { toast.error(e.message); onClose(); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const lotSize = sel?.lot_size || ctx.lot_size || 1;
  const premium = sel?.ltp ?? ctx.premium ?? 0;
  const nLots = Math.max(0, Math.floor(Number(lots) || 0));
  const qty = nLots * lotSize;
  const total = qty * premium;
  const isCall = ctx.opt_type === 'CE';

  const submit = async () => {
    if (!sel || nLots < 1) return;
    setBusy(true);
    try {
      const out = await api.post('/api/orders', { instrument_id: sel.instrument_id, side, qty });
      if (out.auto_rejected) toast.error(out.message);
      else toast.success(out.message || 'Order placed.');
      onPlaced?.();
      onClose();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const lotUnit = sel?.lot_unit || ctx.lot_unit || null;
  const quoteUnit = sel?.quote_unit || ctx.quote_unit || null;
  const title = isFut
    ? `${ctx.underlying} FUT · ${shortDate(ctx.expiry)}`
    : `${ctx.underlying} ${num(ctx.strike)} ${ctx.opt_type} · ${shortDate(ctx.expiry)}`;

  return (
    <Modal open onClose={busy ? undefined : onClose} title={title}>
      {loading ? (
        <Spinner label="Fetching contract…" />
      ) : (
        <div>
          {/* Buy / Sell */}
          <Segmented
            value={side}
            onChange={setSide}
            options={[{ value: 'BUY', label: 'Buy' }, { value: 'SELL', label: 'Sell (square off)' }]}
          />

          <div className="grid-2 mt-2" style={{ gap: 14 }}>
            <div>
              <div className="small text-muted">{isFut ? 'Price (LTP)' : 'Premium (LTP)'}</div>
              <div className="mono" style={{ fontSize: 22, fontWeight: 700 }}>{fmtPx(premium, ctx.decimals || 2)}</div>
              <div className="small text-muted mt-1">Fixed to live market — you choose only the lots.</div>
            </div>
            <div>
              <div className="small text-muted">Lot size</div>
              <div className="mono" style={{ fontSize: 22, fontWeight: 700 }}>{lotUnit || lotSize}</div>
              <div className="small text-muted mt-1">
                {isFut ? `Futures · expires ${shortDate(ctx.expiry)}` : isCall ? 'Call option' : 'Put option'}
              </div>
            </div>
          </div>

          <div className="mt-2">
            <Field label="Lots"
              hint={lotUnit
                ? `${lotHint(lotSize, lotUnit, quoteUnit)} · ${nLots || 0} lot${nLots === 1 ? '' : 's'}`
                : `Quantity = ${nLots || 0} × ${lotSize} = ${num(qty)} units`} required>
              <input
                className="input mono" type="number" inputMode="numeric" min="1" step="1"
                value={lots} onChange={(e) => setLots(e.target.value)}
                style={{ maxWidth: 160 }}
              />
            </Field>
          </div>

          <div className="row-between mt-2" style={{ alignItems: 'baseline' }}>
            <span className="small text-muted">
              {isFut ? 'Contract value' : side === 'BUY' ? 'Total premium payable' : 'Total premium receivable'}
            </span>
            <span className="mono" style={{ fontSize: 20, fontWeight: 700 }}>₹{fmt2(total)}</span>
          </div>

          {side === 'SELL' && (
            <div className="banner banner-info small mt-2">
              Selling squares off a position you already hold. To open a fresh short you must first hold the contract.
            </div>
          )}
          <div className="small text-muted mt-2">
            Open positions are settled automatically when the contract expires on {shortDate(ctx.expiry)}
            {isFut ? ' (at its final price)' : ' (at intrinsic value; out-of-the-money options settle at ₹0)'}.
          </div>

          <div className="row mt-2" style={{ gap: 10 }}>
            <button
              type="button"
              className={`btn btn-lg ${side === 'BUY' ? 'btn-success' : 'btn-danger'}`}
              disabled={busy || nLots < 1 || !(premium > 0)}
              onClick={submit}
              style={{ flex: 1 }}
            >
              {busy ? 'Placing…' : `${side === 'BUY' ? 'Buy' : 'Sell'} ${nLots || 0} lot${nLots === 1 ? '' : 's'} · ₹${fmt2(total)}`}
            </button>
            <button type="button" className="btn btn-ghost btn-lg" disabled={busy} onClick={onClose}>Cancel</button>
          </div>

          <button type="button" className="btn btn-ghost btn-sm mt-2" onClick={() => navigate('/app/orders')}>
            View my orders →
          </button>
        </div>
      )}
    </Modal>
  );
}

export default function Fno() {
  const toast = useToast();
  const { health, asOf } = useLivePrices();

  const [underlyings, setUnderlyings] = useState([]);
  const [loadingU, setLoadingU] = useState(true);

  const [mode, setMode] = useState('options'); // 'options' | 'futures'
  const [symbol, setSymbol] = useState(DEFAULT_SYMBOL);
  const [options, setOptions] = useState(null);
  const [futures, setFutures] = useState(null);
  const [loadingChain, setLoadingChain] = useState(true);
  const [expiry, setExpiry] = useState(null);
  const [ticket, setTicket] = useState(null); // { kind, underlying, expiry, strike?, opt_type?, premium, lot_size }

  // Keep the latest selected symbol / expiry / mode reachable from the tick handler.
  const symbolRef = useRef(symbol);
  symbolRef.current = symbol;
  const expiryRef = useRef(expiry);
  expiryRef.current = expiry;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const lastFetch = useRef(0);

  // ---- Underlyings (once) -----------------------------------------------------
  useEffect(() => {
    let alive = true;
    api
      .get('/api/markets/underlyings')
      .then((d) => {
        if (!alive) return;
        const list = d?.underlyings || [];
        setUnderlyings(list);
        if (list.length && !list.some((u) => u.symbol === DEFAULT_SYMBOL)) {
          setSymbol(list[0].symbol);
        }
      })
      .catch((e) => toast?.error?.(e.message))
      .finally(() => alive && setLoadingU(false));
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Chain fetch (stable) — server echoes the expiry it priced -------------
  const fetchChain = useCallback(async (sym, exp, m = modeRef.current) => {
    lastFetch.current = Date.now();
    try {
      if (m === 'futures') {
        setFutures(await api.get(`/api/markets/futures?symbol=${encodeURIComponent(sym)}`));
      } else {
        const url = `/api/markets/options?symbol=${encodeURIComponent(sym)}${exp ? `&expiry=${encodeURIComponent(exp)}` : ''}`;
        const d = await api.get(url);
        setOptions(d);
        setExpiry(d?.expiry || d?.expiries?.[0] || null);
      }
    } catch (e) {
      if (m === 'futures') setFutures({ rows: [], error: e.message });
      else toast?.error?.(e.message);
    } finally {
      setLoadingChain(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Each mode only offers underlyings that actually have it (e.g. CRUDEOILM has
  // futures and options; a stock without F&O has neither and is not listed).
  const flag = mode === 'futures' ? 'has_futures' : 'has_options';
  const available = underlyings.filter((u) => u[flag] !== false);
  useEffect(() => {
    if (!available.length) return;
    if (!available.some((u) => u.symbol === symbol)) setSymbol(available[0].symbol);
  }, [mode, underlyings]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reload whenever the underlying or the mode changes (nearest expiry).
  useEffect(() => {
    if (!symbol) return;
    setLoadingChain(true);
    if (mode === 'futures') setFutures(null); else setOptions(null);
    fetchChain(symbol, null, mode);
  }, [symbol, mode, fetchChain]);

  // Switching expiry re-prices the chain for that expiry.
  const onExpiry = (exp) => { setExpiry(exp); fetchChain(symbolRef.current, exp); };

  // Keep prices live — refetch on ticks (current symbol + expiry), throttled.
  useEffect(() => {
    const un = subscribe('prices', () => {
      if (Date.now() - lastFetch.current < 4000) return;
      const sym = symbolRef.current;
      if (sym) fetchChain(sym, expiryRef.current);
    });
    return un;
  }, [fetchChain]);

  if (loadingU) return <Spinner label="Loading markets…" />;

  const selected = underlyings.find((u) => u.symbol === symbol);
  const isCommodity = selected?.kind === 'commodity';
  const spot = mode === 'futures' ? futures?.spot : options?.spot;
  const rows = options?.rows || [];
  const lotSize = options?.lot_size || 1;
  const expiries = options?.expiries || [];
  const expiryOptions = expiries.map((e) => ({ value: e, label: shortDate(e) }));

  // NIFTY & other indices first, then stocks (RELIANCE…), then MCX commodities
  // (GOLD…), then currency (USDINR…) at the very end.
  const order = { index: 0, stock: 1, commodity: 2, currency: 3 };
  const chips = [...available].sort((a, b) => (order[a.kind] ?? 4) - (order[b.kind] ?? 4));

  const futDp = futures?.kind === 'currency' ? 4 : 2;
  const openTicket = (strike, opt_type, premium) =>
    setTicket({
      kind: 'option', underlying: symbol, expiry, strike, opt_type, premium, lot_size: lotSize,
      lot_unit: options?.lot_unit, quote_unit: options?.quote_unit,
    });
  const openFutureTicket = (row) =>
    setTicket({
      kind: 'future', underlying: symbol, expiry: row.expiry, premium: row.ltp, lot_size: row.lot_size,
      lot_unit: futures?.lot_unit, quote_unit: futures?.quote_unit, decimals: futDp,
    });

  // ---- shared cell styling ----------------------------------------------------
  const cell = {
    fontVariantNumeric: 'tabular-nums',
    fontSize: 13,
    padding: '8px 14px',
    whiteSpace: 'nowrap',
    borderBottom: '1px solid var(--border)',
  };
  const ltpCell = { ...cell, cursor: 'pointer' };
  const groupTh = {
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '.09em',
    textTransform: 'uppercase',
    padding: '9px 14px',
    textAlign: 'center',
    borderBottom: '1px solid var(--border)',
  };
  const colTh = {
    fontSize: 10.5,
    fontWeight: 600,
    color: 'var(--text-3)',
    letterSpacing: '.06em',
    textTransform: 'uppercase',
    padding: '6px 14px',
    borderBottom: '1px solid var(--border)',
    background: 'var(--bg-soft)',
  };

  return (
    <>
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title">F&amp;O · Futures &amp; Options</h1>
          <p className="page-sub">
            Indices, F&amp;O stocks and MCX commodities at live exchange prices — tap to buy or sell.
          </p>
        </div>
        <FeedBadge health={health} asOf={asOf} />
      </div>

      <div className="mt-1">
        <Segmented
          value={mode}
          onChange={setMode}
          options={[{ value: 'options', label: 'Options' }, { value: 'futures', label: 'Futures' }]}
        />
      </div>

      {/* Underlying selector — indices first, horizontally scrollable */}
      <div
        style={{
          display: 'flex',
          gap: 8,
          overflowX: 'auto',
          paddingBottom: 4,
          marginTop: 4,
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {chips.map((u) => {
          const sel = u.symbol === symbol;
          const up = Number(u.change_pct || 0) >= 0;
          return (
            <button
              key={u.symbol}
              type="button"
              onClick={() => setSymbol(u.symbol)}
              title={u.name}
              style={{
                flex: '0 0 auto',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                padding: '7px 14px',
                borderRadius: 999,
                border: '1px solid var(--border)',
                background: sel ? 'var(--accent-soft)' : 'var(--surface)',
                color: sel ? 'var(--accent)' : 'var(--text-2)',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              <span>{u.symbol}</span>
              <span
                className={up ? 'text-up' : 'text-down'}
                style={{ fontSize: 11, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
              >
                {up ? '+' : '−'}
                {Math.abs(Number(u.change_pct || 0)).toFixed(2)}%
              </span>
            </button>
          );
        })}
      </div>

      {/* Spot header + expiry */}
      <div className="card pad mt-2" style={{ padding: '18px 22px' }}>
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 18 }}>
          <div>
            <div className="small text-muted" style={{ marginBottom: 3 }}>
              {selected?.name || symbol} ·{' '}
              {isCommodity
                ? `MCX ${shortDate(selected?.expiry || options?.underlying_expiry)} futures`
                : selected?.kind === 'currency' ? 'NSE currency · near-month futures' : 'Spot'}
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
              <span
                className="mono"
                style={{ fontSize: 30, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
              >
                {spot != null ? <LivePrice value={spot} /> : '—'}
              </span>
              <ChangePct value={selected?.change_pct} />
            </div>
            {mode === 'options' && options && (
              <div className="small text-muted mono" style={{ marginTop: 5, fontVariantNumeric: 'tabular-nums' }}>
                ATM {options.atm != null ? num(options.atm) : '—'} · Step{' '}
                {options.step != null ? num(options.step) : '—'} · Lot {options.lot_unit || lotSize}
              </div>
            )}
          </div>

          {mode === 'options' && expiryOptions.length > 0 && (
            <div>
              <div className="small text-muted" style={{ marginBottom: 7 }}>
                Expiry
              </div>
              <Segmented options={expiryOptions} value={expiry} onChange={onExpiry} />
            </div>
          )}
        </div>
      </div>

      {/* Futures months */}
      {mode === 'futures' && (
        <div className="card mt-2" style={{ overflow: 'hidden' }}>
          {loadingChain && !futures ? (
            <div className="pad"><Spinner label="Loading futures…" /></div>
          ) : !(futures?.rows || []).length ? (
            <div className="pad">
              <EmptyState icon="📅" title="No futures available"
                text={futures?.error || 'This underlying has no listed futures contracts right now.'} />
            </div>
          ) : (
            <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
              <table style={{ width: '100%', minWidth: 640, borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums' }}>
                <thead>
                  <tr>
                    <th style={{ ...colTh, textAlign: 'left' }}>Contract</th>
                    <th style={{ ...colTh, textAlign: 'left' }}>Expiry</th>
                    <th style={{ ...colTh, textAlign: 'right' }}>LTP</th>
                    <th style={{ ...colTh, textAlign: 'right' }}>Chg%</th>
                    <th style={{ ...colTh, textAlign: 'right' }}>OI</th>
                    <th style={{ ...colTh, textAlign: 'right' }}>Lot</th>
                    <th style={{ ...colTh }} />
                  </tr>
                </thead>
                <tbody>
                  {futures.rows.map((r) => (
                    <tr key={r.expiry}>
                      <td style={{ ...cell, fontWeight: 600 }}>
                        {r.symbol}
                        {r.watchlist && (
                          <span className="badge" style={{ marginLeft: 8 }} title="The month shown in your watchlist">Near month</span>
                        )}
                      </td>
                      <td style={cell}>{shortDate(r.expiry)}</td>
                      <td style={{ ...cell, textAlign: 'right', fontWeight: 600 }}>{r.ltp != null ? fmtPx(r.ltp, futDp) : '—'}</td>
                      <td style={{ ...cell, textAlign: 'right' }}><ChangePct value={r.change_pct} /></td>
                      <td style={{ ...cell, textAlign: 'right', color: 'var(--text-2)' }}>{r.oi != null ? num(r.oi) : '—'}</td>
                      <td style={{ ...cell, textAlign: 'right' }}>{futures.lot_unit || num(r.lot_size)}</td>
                      <td style={{ ...cell, textAlign: 'right' }}>
                        <button type="button" className="btn btn-success btn-sm"
                          disabled={!(r.ltp > 0)} onClick={() => openFutureTicket(r)}>
                          Trade
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Option chain */}
      {mode === 'options' && (
      <div className="card mt-2" style={{ overflow: 'hidden' }}>
        {loadingChain && !options ? (
          <div className="pad">
            <Spinner label="Loading option chain…" />
          </div>
        ) : rows.length === 0 ? (
          <div className="pad">
            <EmptyState
              icon="🧮"
              title="No option chain available"
              text="This underlying doesn't have a derived chain right now."
            />
          </div>
        ) : (
          <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <table
              style={{
                width: '100%',
                minWidth: 720,
                borderCollapse: 'collapse',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <thead>
                <tr>
                  <th colSpan={3} style={{ ...groupTh, color: 'var(--up-ink)', background: 'var(--up-soft)' }}>
                    Calls
                  </th>
                  <th rowSpan={2} style={{ ...groupTh, verticalAlign: 'middle', background: 'var(--bg-soft)' }}>
                    Strike
                  </th>
                  <th colSpan={3} style={{ ...groupTh, color: 'var(--down-ink)', background: 'var(--down-soft)' }}>
                    Puts
                  </th>
                </tr>
                <tr>
                  <th style={{ ...colTh, textAlign: 'right' }}>OI</th>
                  <th style={{ ...colTh, textAlign: 'right' }}>Chg%</th>
                  <th style={{ ...colTh, textAlign: 'right' }}>LTP</th>
                  <th style={{ ...colTh, textAlign: 'left' }}>LTP</th>
                  <th style={{ ...colTh, textAlign: 'left' }}>Chg%</th>
                  <th style={{ ...colTh, textAlign: 'left' }}>OI</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const isAtm = row.atm === true;
                  // null side = the exchange doesn't list that contract (some
                  // strikes exist as a put only) — show a dash, not a tradable price
                  const callOk = row.call != null;
                  const putOk = row.put != null;
                  const call = row.call || {};
                  const put = row.put || {};
                  const callItm = spot != null && row.strike < spot; // call ITM below spot
                  const putItm = spot != null && row.strike > spot; // put ITM above spot
                  const callBg = isAtm ? 'var(--bg-soft)' : callItm ? DEEP_GREEN : 'var(--up-soft)';
                  const putBg = isAtm ? 'var(--bg-soft)' : putItm ? DEEP_RED : 'var(--down-soft)';
                  const strikeBg = isAtm ? 'var(--bg-soft)' : 'var(--surface)';
                  const rowFw = isAtm ? 700 : 500;

                  return (
                    <tr key={row.strike}>
                      {/* CALLS — right-aligned toward the centre */}
                      <td style={{ ...cell, textAlign: 'right', background: callBg, fontWeight: rowFw, color: 'var(--text-2)' }}>
                        {callOk ? num(call.oi) : '—'}
                      </td>
                      <td style={{ ...cell, textAlign: 'right', background: callBg }}>
                        {callOk ? <ChangePct value={call.change_pct} /> : null}
                      </td>
                      <td
                        style={{ ...(callOk ? ltpCell : cell), textAlign: 'right', background: callBg, fontWeight: callItm ? 700 : 600, color: callOk ? 'var(--up-ink)' : 'var(--text-2)' }}
                        onClick={callOk ? () => openTicket(row.strike, 'CE', call.ltp) : undefined}
                        title={callOk ? 'Tap to trade this Call' : 'No Call listed at this strike'}
                      >
                        {callOk ? fmt2(call.ltp) : '—'}
                      </td>

                      {/* STRIKE */}
                      <td style={{ ...cell, textAlign: 'center', background: strikeBg }}>
                        <span className="mono" style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                          {num(row.strike)}
                        </span>
                        {isAtm && (
                          <span
                            style={{
                              marginLeft: 8,
                              fontSize: 9.5,
                              fontWeight: 800,
                              letterSpacing: '.1em',
                              padding: '1px 6px',
                              borderRadius: 6,
                              background: 'var(--accent-soft)',
                              color: 'var(--accent)',
                              verticalAlign: 'middle',
                            }}
                          >
                            ATM
                          </span>
                        )}
                      </td>

                      {/* PUTS — left-aligned toward the centre */}
                      <td
                        style={{ ...(putOk ? ltpCell : cell), textAlign: 'left', background: putBg, fontWeight: putItm ? 700 : 600, color: putOk ? 'var(--down-ink)' : 'var(--text-2)' }}
                        onClick={putOk ? () => openTicket(row.strike, 'PE', put.ltp) : undefined}
                        title={putOk ? 'Tap to trade this Put' : 'No Put listed at this strike'}
                      >
                        {putOk ? fmt2(put.ltp) : '—'}
                      </td>
                      <td style={{ ...cell, textAlign: 'left', background: putBg }}>
                        {putOk ? <ChangePct value={put.change_pct} /> : null}
                      </td>
                      <td style={{ ...cell, textAlign: 'left', background: putBg, fontWeight: rowFw, color: 'var(--text-2)' }}>
                        {putOk ? num(put.oi) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      )}

      <p className="small text-muted mt-2" style={{ maxWidth: 720 }}>
        {mode === 'futures'
          ? 'Tap Trade to buy or sell a futures month. Positions are settled at the final price when the month expires.'
          : <>Tap a Call or Put premium to place an order. {options?.note}</>}
      </p>

      {ticket && (
        <ContractTicket
          ctx={ticket}
          onClose={() => setTicket(null)}
          onPlaced={() => { lastFetch.current = 0; }}
        />
      )}
    </>
  );
}

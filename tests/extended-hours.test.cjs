const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-ext-'));
Object.assign(process.env, { DATA_DIR: dir, BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test', ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets' });
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access'); };
require('http').request = denyNetwork;
require('https').request = denyNetwork;
global.fetch = denyNetwork;
const state = require('../src/state/state');
const store = require('../src/core/storage');
const policy = require('../src/policy/load');
const actions = require('../src/core/orders');
const orders = require('../src/strategy/orderManager');
const prices = require('../src/collect/priceSource');
const bars = require('../src/collect/barSource');
const fundamentals = require('../src/collect/fundamentals');
const regime = require('../src/macro/regime');
const calendar = require('../src/collect/marketCalendar');
const { broker } = require('../src/broker');
const executor = require('../src/strategy/orderExecutor');
const runtime = require('../src/core/runtime');
const { heartbeatDetector } = require('../src/features/detectors/heartbeat');

const signal = { symbol: 'AAPL', signal: 'buy', price: 100, stopLoss: 95, takeProfit: 110, atr: 2, reason: 'test' };
const { signal: _side, reason: _reason, ...plan } = signal;
const originals = { collectPrices: prices.collectPrices, lastPrint: prices.lastExtendedHoursPrint, collectBars: bars.collectBars,
  getFundamentals: fundamentals.getFundamentals, getRegime: regime.getRegime };
let requests, held, open, brokerOrder, session, print;

beforeEach(async () => {
  store.resetStorage();
  policy.loadPolicy();
  const p = policy.getPolicy();
  policy.useEphemeralPolicy({ ...p, risk: { ...p.risk, earningsBlackoutDays: 0, riskPerTradePct: null, targetVolatilityPct: null, minRewardRisk: null } });
  state.updateState({ positionSnapshots: {}, accountId: 'alpaca:paper:acct', paused: false, dailyLossHalted: false, startOfDayEquity: 100000 });
  requests = []; held = []; open = []; brokerOrder = null; session = 'extended';
  print = { price: 100.1, tradedAt: new Date().toISOString(), ageMs: 30_000 };
  broker.marketSession = async () => session;
  broker.getAccountInfo = async () => ({ accountId: 'acct', equity: 100000, cash: 100000, buyingPower: 100000, previousCloseEquity: 100000 });
  broker.getPositions = async () => held;
  broker.getOpenOrders = async () => open;
  broker.getOrder = async () => brokerOrder;
  broker.findOrder = async () => brokerOrder;
  broker.placeOrder = async req => { requests.push(req); return { id: 'broker-1' }; };
  broker.cancelOrder = async id => { open = open.filter(o => o.id !== id); if (brokerOrder?.id === id) brokerOrder = { ...brokerOrder, status: 'cancelled' }; };
  prices.lastExtendedHoursPrint = async () => print;
  prices.collectPrices = async () => { throw new Error('regular-hours quotes must not price an extended-hours order'); };
  bars.collectBars = async () => ({ stale: false, asOf: new Date().toISOString(), value: Array.from({ length: 200 }, (_, i) => ({ t: new Date(Date.now() - (200 - i) * 86400000).toISOString(), o: 20 + i * .4, h: 21 + i * .4, l: 19 + i * .4, c: 20.5 + i * .4, v: 100000 + i * 1000 })) });
  fundamentals.getFundamentals = async () => ({ calendar: { nextEarningsAt: null, daysUntil: null } });
  regime.getRegime = async () => ({ regime: 'expansion', confidence: 'high' });
  await runtime.initializeAccount();
});
after(() => {
  Object.assign(prices, { collectPrices: originals.collectPrices, lastExtendedHoursPrint: originals.lastPrint });
  bars.collectBars = originals.collectBars; fundamentals.getFundamentals = originals.getFundamentals; regime.getRegime = originals.getRegime;
  runtime.stopRuntime(); store.closeStorage();
});

test('an extended-hours entry is a day limit flagged for extended hours, priced from the last trade', async () => {
  const v = await orders.validateEntry(signal, 2);
  assert.equal(v.session, 'extended');
  assert.equal(v.price, 100.6); // 100.1 × 1.005, floored to the cent
  await orders.actEntry(v, 'cid');
  assert.deepEqual(
    { type: requests[0].type, tif: requests[0].timeInForce, ext: requests[0].extendedHours, limit: requests[0].limitPrice },
    { type: 'limit', tif: 'day', ext: true, limit: 100.6 });
});

test('a regular-session entry keeps its IOC limit and is not flagged', async () => {
  session = 'regular';
  prices.collectPrices = async () => new Map([['AAPL', { value: 100.13, stale: false, asOf: new Date().toISOString() }]]);
  const v = await orders.validateEntry(signal, 2);
  await orders.actEntry(v, 'cid');
  assert.equal(requests[0].timeInForce, 'ioc');
  assert.equal(requests[0].extendedHours, undefined);
});

test('an old or missing last trade refuses the order', async () => {
  print = { ...print, ageMs: 20 * 60_000 };
  await assert.rejects(() => orders.validateEntry(signal, 2), err => err.rule === 'quote_unavailable' && /20 min ago/.test(err.message));
  print = null;
  await assert.rejects(() => orders.validateEntry(signal, 2), err => err.rule === 'quote_unavailable');
});

test('closed, and an unreadable calendar, refuse both entries and exits', async () => {
  session = 'closed';
  await assert.rejects(() => orders.validateEntry(signal, 2), err => err.rule === 'market_closed');
  held = [{ symbol: 'AAPL', qty: 2, avgCost: 100, marketValue: 200 }];
  state.openPositionSnapshot({ symbol: 'AAPL', entryPrice: 100, stopLevel: 95 });
  await assert.rejects(() => orders.validateExit('AAPL'), err => err.rule === 'market_closed'
    && !/deferred/.test(err.message) && /Nothing was sent or queued/.test(err.message)
    && /(Trading opens|App trading resumes) \w{3} \d{4}-\d\d-\d\d 04:00 ET/.test(err.message) && /protection stays at the broker/.test(err.message));
  broker.marketSession = async () => { throw new Error('calendar down'); };
  await assert.rejects(() => orders.validateExit('AAPL'), err => err.rule === 'market_closed' && /calendar down/.test(err.message));
});

test('an extended-hours exit cancels our stop, then sells with a limit under the last trade', async () => {
  held = [{ symbol: 'AAPL', qty: 2, avgCost: 100, marketValue: 200 }];
  state.openPositionSnapshot({ symbol: 'AAPL', entryPrice: 100, stopLevel: 95, stopOrderId: 'our-stop' });
  open = [{ id: 'our-stop', symbol: 'AAPL', side: 'sell', qty: 2, filled: 0, type: 'stop', rawType: 'stop', stopPrice: 95 }];
  const v = await orders.validateExit('AAPL');
  assert.equal(v.limitPrice, 99.6); // 100.1 × 0.995, rounded up to the cent
  print = { ...print, price: 99 };   // re-priced at submission, after the stop is cancelled
  const r = await orders.actExit('AAPL', 'test', v, 'cid');
  assert.equal(open.length, 0);
  assert.equal(r.extendedHours, true);
  assert.deepEqual({ type: requests[0].type, tif: requests[0].timeInForce, ext: requests[0].extendedHours, limit: requests[0].limitPrice },
    { type: 'limit', tif: 'day', ext: true, limit: 98.51 });
});

test('a sell that cannot be re-priced after the cancel fails cleanly instead of pausing on an unknown', async () => {
  held = [{ symbol: 'AAPL', qty: 2, avgCost: 100, marketValue: 200 }];
  state.openPositionSnapshot({ symbol: 'AAPL', entryPrice: 100, stopLevel: 95, stopOrderId: 'our-stop' });
  open = [{ id: 'our-stop', symbol: 'AAPL', side: 'sell', qty: 2, filled: 0, type: 'stop', rawType: 'stop', stopPrice: 95 }];
  const p = actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', params: { qty: 2 }, reason: 'test', timeoutMs: 60000, automatic: true });
  const validate = orders.validateExit;
  // Validation sees a fresh trade; by submission the tape has gone quiet.
  orders.validateExit = async (...a) => { const v = await validate(...a); print = { ...print, ageMs: 10 * 60_000 }; return v; };
  try { await executor.sweepOrders(); } finally { orders.validateExit = validate; }
  assert.equal(requests.length, 0);
  assert.equal(actions.getOrder(p.id).status, 'failed');
  assert.match(actions.getOrder(p.id).result.error, /extended-hours orders need a trade within/);
  assert.equal(state.getState().paused, false);
});

test('a resting extended-hours order is cancelled after its time limit and the outcome recorded', async () => {
  const p = actions.createOrder({ kind: 'entry', symbol: 'AAPL', venue: 'paper', params: { ...plan, qty: 2, maxQty: 2 }, reason: 'test', timeoutMs: 60000, automatic: true });
  const validate = orders.validateEntry;
  orders.validateEntry = async (s, q) => ({ ...s, regimeQty: q, session: 'extended' });
  brokerOrder = { id: 'broker-1', symbol: 'AAPL', side: 'buy', qty: 2, filledQty: 0, filledPrice: null, status: 'open' };
  try { await executor.sweepOrders(); } finally { orders.validateEntry = validate; }
  const submitted = actions.getOrder(p.id);
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.result.extendedHours, true);

  // Inside the limit: left resting.
  await executor.sweepOrders();
  assert.equal(actions.getOrder(p.id).status, 'submitted');

  // Past it: cancelled, and with nothing filled the action fails and frees the queue.
  const record = actions.getOrder(p.id);
  store.saveRecord('orders', p.id, { ...record, result: { ...record.result, submittedAt: Date.now() - orders.EXTENDED_ORDER_TTL_MS - 1 } });
  await executor.sweepOrders();
  assert.equal(brokerOrder.status, 'cancelled');
  assert.equal(actions.getOrder(p.id).status, 'failed');
  assert.equal(state.getState().paused, false);
});

test('a partly filled extended-hours entry keeps its fill when the rest is cancelled', async () => {
  const p = actions.createOrder({ kind: 'entry', symbol: 'AAPL', venue: 'paper', params: { ...plan, qty: 2, maxQty: 2 }, reason: 'test', timeoutMs: 60000, automatic: true });
  actions.transitionOrder(p.id, 'executing');
  actions.transitionOrder(p.id, 'submitted', { result: { brokerOrderId: 'broker-1', qty: 2, extendedHours: true, submittedAt: Date.now() - orders.EXTENDED_ORDER_TTL_MS - 1 } });
  brokerOrder = { id: 'broker-1', symbol: 'AAPL', side: 'buy', qty: 2, filledQty: 1, filledPrice: 100.4, status: 'partial' };
  await executor.sweepOrders();
  assert.equal(actions.getOrder(p.id).status, 'executed');
  assert.equal(actions.getOrder(p.id).result.filledQty, 1);
  assert.equal(state.getPositionSnapshot('AAPL').entryPrice, 100.4);
});

// An extended-hours sell runs with our stop already cancelled (actExit), so a time-out must
// leave the shares still held protected again by the next stop sweep.
const timedOutSell = (filledQty, heldAfter) => {
  held = [{ symbol: 'AAPL', qty: 2, avgCost: 100, marketValue: 199 }];
  state.openPositionSnapshot({ symbol: 'AAPL', entryPrice: 100, stopLevel: 95 });
  const p = actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', params: { qty: 2 }, reason: 'test', timeoutMs: 60000, automatic: true });
  actions.transitionOrder(p.id, 'executing');
  actions.transitionOrder(p.id, 'submitted', { result: { brokerOrderId: 'broker-1', qty: 2, extendedHours: true, submittedAt: Date.now() - orders.EXTENDED_ORDER_TTL_MS - 1 } });
  brokerOrder = { id: 'broker-1', symbol: 'AAPL', side: 'sell', qty: 2, filledQty, filledPrice: filledQty > 0 ? 99.5 : null, status: filledQty > 0 ? 'partial' : 'open' };
  const cancel = broker.cancelOrder;
  broker.cancelOrder = async id => { await cancel(id); held = heldAfter; };
  return p;
};

test('a half-filled extended-hours sell that times out keeps the snapshot and re-places a stop for the shares left', async () => {
  const p = timedOutSell(1, [{ symbol: 'AAPL', qty: 1, avgCost: 100, marketValue: 99.5 }]);
  await executor.sweepOrders();
  assert.equal(brokerOrder.status, 'cancelled');
  assert.equal(actions.getOrder(p.id).status, 'executed');
  assert.equal(actions.getOrder(p.id).result.filledQty, 1);
  assert.equal(state.getPositionSnapshot('AAPL')?.stopLevel, 95);
  await require('../src/strategy/stopOrders').sweepStops();
  const stops = requests.filter(r => r.type === 'stop');
  assert.deepEqual(stops.map(r => ({ symbol: r.symbol, side: r.side, qty: r.qty, stop: r.stopPrice })),
    [{ symbol: 'AAPL', side: 'sell', qty: 1, stop: 95 }]);
});

test('an unfilled extended-hours sell that times out fails and re-places a stop for all the shares', async () => {
  const p = timedOutSell(0, [{ symbol: 'AAPL', qty: 2, avgCost: 100, marketValue: 199 }]);
  await executor.sweepOrders();
  assert.equal(brokerOrder.status, 'cancelled');
  assert.equal(actions.getOrder(p.id).status, 'failed');
  assert.equal(state.getPositionSnapshot('AAPL')?.stopLevel, 95);
  await require('../src/strategy/stopOrders').sweepStops();
  const stops = requests.filter(r => r.type === 'stop');
  assert.deepEqual(stops.map(r => ({ symbol: r.symbol, side: r.side, qty: r.qty, stop: r.stopPrice })),
    [{ symbol: 'AAPL', side: 'sell', qty: 2, stop: 95 }]);
});

test('the calendar places extended hours, half days and holidays', async () => {
  const http = require('../src/core/alpacaHttp');
  const get = http.alpacaTrading.get;
  http.alpacaTrading.get = async () => ({ data: [
    { date: '2026-11-25', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
    { date: '2026-11-27', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
  ] });
  try {
    const at = iso => { calendar.resetCalendarCache(); return calendar.venueSession(new Date(iso)); };
    assert.equal(await at('2026-11-25T12:00:00Z'), 'extended');  // 07:00 ET
    assert.equal(await at('2026-11-25T15:00:00Z'), 'regular');   // 10:00 ET
    assert.equal(await at('2026-11-25T23:30:00Z'), 'extended');  // 18:30 ET
    assert.equal(await at('2026-11-26T02:00:00Z'), 'closed');    // 21:00 ET
    assert.equal(await at('2026-11-26T15:00:00Z'), 'closed');    // Thanksgiving: no row
    assert.equal(await at('2026-11-27T19:00:00Z'), 'extended');  // 14:00 ET on a half day
    assert.equal(await at('2026-11-27T22:30:00Z'), 'closed');    // 17:30 ET, past the half-day session
  } finally { http.alpacaTrading.get = get; calendar.resetCalendarCache(); }
});

test('odd calendar session hours (23/5) fall back to 04:00–20:00 with one warning', async () => {
  const http = require('../src/core/alpacaHttp');
  const { logger } = require('../src/core/logger');
  const get = http.alpacaTrading.get;
  const warn = logger.warn;
  const warnings = [];
  logger.warn = msg => { warnings.push(msg); };
  const at = iso => calendar.venueSession(new Date(iso));
  try {
    // session_open "2000"/"2100" (trade day starting the evening before), close "2000" next day.
    for (const sessionOpen of ['2000', '2100']) {
      warnings.length = 0;
      calendar.resetCalendarCache();
      http.alpacaTrading.get = async () => ({ data: [
        { date: '2026-12-07', open: '09:30', close: '16:00', session_open: sessionOpen, session_close: '2000' },
        { date: '2026-12-08', open: '09:30', close: '16:00', session_open: sessionOpen, session_close: '2000' },
      ] });
      assert.equal(await at('2026-12-08T12:00:00Z'), 'extended');  // 07:00 ET
      assert.equal(await at('2026-12-08T15:00:00Z'), 'regular');   // 10:00 ET
      assert.equal(await at('2026-12-08T23:30:00Z'), 'extended');  // 18:30 ET
      assert.equal(await at('2026-12-08T08:30:00Z'), 'closed');    // 03:30 ET, night
      assert.equal(await at('2026-12-09T03:00:00Z'), 'closed');    // 22:00 ET, night
      assert.equal(warnings.length, 1, 'one warning per day, not one per row or per check');
      assert.match(warnings[0], /look different from 04:00–20:00 \(got .*\); using 04:00–20:00/);
    }
    // A close past 20:00, and a half day that also looks odd, keeps its early close.
    warnings.length = 0;
    calendar.resetCalendarCache();
    http.alpacaTrading.get = async () => ({ data: [
      { date: '2026-12-24', open: '09:30', close: '13:00', session_open: '2000', session_close: '2300' },
    ] });
    assert.equal(await at('2026-12-24T19:00:00Z'), 'extended');  // 14:00 ET
    assert.equal(await at('2026-12-24T22:30:00Z'), 'closed');    // 17:30 ET
    assert.deepEqual(await calendar.todaySessionTimes(new Date('2026-12-24T19:00:00Z')), { close: '13:00', extendedClose: '17:00' });
    assert.equal(warnings.length, 1);
    // Today's format logs nothing.
    warnings.length = 0;
    calendar.resetCalendarCache();
    http.alpacaTrading.get = async () => ({ data: [
      { date: '2026-12-08', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
    ] });
    assert.equal(await at('2026-12-08T09:30:00Z'), 'extended');  // 04:30 ET
    assert.equal(await at('2026-12-09T03:00:00Z'), 'closed');    // 22:00 ET
    assert.equal(warnings.length, 0);
  } finally { http.alpacaTrading.get = get; logger.warn = warn; calendar.resetCalendarCache(); }
});

test('the market countdown uses the calendar close times on a half day', async () => {
  const { marketCountdown } = require('../src/core/time');
  const half = { close: '13:00', extendedClose: '17:00' };
  // 2026-11-27 (day after Thanksgiving): 16:00Z = 11:00 ET, 19:00Z = 14:00 ET.
  assert.match(marketCountdown('regular', new Date('2026-11-27T16:00:00Z'), half).countdownText,
    /^Regular close 13:00 ET \(in 2h 0m\); extended hours run to 17:00 ET\.$/);
  assert.match(marketCountdown('extended', new Date('2026-11-27T19:00:00Z'), half).countdownText,
    /trading closes 17:00 ET \(in 3h 0m\)/);
  // A normal day with no calendar row keeps 16:00 / 20:00.
  assert.match(marketCountdown('regular', new Date('2026-11-25T16:00:00Z'), {}).countdownText,
    /^Regular close 16:00 ET \(in 5h 0m\); extended hours run to 20:00 ET\.$/);
  assert.match(marketCountdown('extended', new Date('2026-11-25T22:00:00Z')).countdownText,
    /trading closes 20:00 ET \(in 3h 0m\)/);

  // The helper reads today's row from the cached calendar; no row → no times.
  const http = require('../src/core/alpacaHttp');
  const get = http.alpacaTrading.get;
  let calls = 0;
  http.alpacaTrading.get = async () => { calls++; return { data: [
    { date: '2026-11-25', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
    { date: '2026-11-27', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
  ] }; };
  try {
    calendar.resetCalendarCache();
    assert.deepEqual(await calendar.todaySessionTimes(new Date('2026-11-27T16:00:00Z')), half);
    assert.equal(await calendar.venueSession(new Date('2026-11-27T16:00:00Z')), 'regular');
    assert.equal(calls, 1);
    calendar.resetCalendarCache();
    assert.deepEqual(await calendar.todaySessionTimes(new Date('2026-11-26T16:00:00Z')), {});
    http.alpacaTrading.get = async () => { throw new Error('down'); };
    calendar.resetCalendarCache();
    assert.deepEqual(await calendar.todaySessionTimes(new Date('2026-11-27T16:00:00Z')), {});
  } finally { http.alpacaTrading.get = get; calendar.resetCalendarCache(); }
});

test('the heartbeat paces the trader through extended hours and goes quiet overnight', () => {
  const p = policy.getPolicy();
  const beat = s => heartbeatDetector.evaluate({ session: s, account: { positionCount: 1, dayPnLPct: 0, equity: 100000 }, positions: { AAPL: {} } }, p)[0];
  assert.equal(beat('afterhours').severity, 'urgent');
  assert.equal(beat('afterhours').cooldownMs, p.triggers.heartbeatWithPositionsMs);
  assert.equal(beat('premarket').severity, 'urgent');
  assert.equal(beat('closed').severity, 'info');
});

test('extended-hours prices keep their real trade time; overnight prices are restamped', () => {
  const { effectiveAsOf, EXTENDED_GRACE_MS } = prices;
  // 2026-11-04 is a Wednesday. 18:00 ET = 23:00Z (EST).
  const afterHours = new Date('2026-11-04T23:00:00Z');
  const close = '2026-11-04T21:00:00Z'; // 16:00 ET, two hours earlier
  assert.equal(effectiveAsOf(close, afterHours), new Date(Date.parse(close) + EXTENDED_GRACE_MS).toISOString());
  // A print from a minute ago is never pushed into the future.
  const recent = '2026-11-04T22:59:00Z';
  assert.equal(effectiveAsOf(recent, afterHours), afterHours.toISOString());
  // Overnight (22:00 ET = 03:00Z next day): nothing trades, so the fetch time stands in.
  const overnight = new Date('2026-11-05T03:00:00Z');
  assert.equal(effectiveAsOf(close, overnight), overnight.toISOString());
  // Regular session: the real print time.
  const regular = new Date('2026-11-04T16:00:00Z');
  assert.equal(effectiveAsOf('2026-11-04T15:58:00Z', regular), '2026-11-04T15:58:00.000Z');
});

test('the entry gate, the entry detector, the ticker page and entry planning share one entry threshold', async () => {
  const { resolveCompositeMin, resolveRsiEntryMin, tickerMetrics } = require('../src/collect/tickerMetrics');
  const scanMod = require('../src/features/watchlistScan'), riskData = require('../src/strategy/riskData');
  const riskBudget = require('../src/strategy/riskBudget'), { riskAwareWatchlistScan } = require('../src/strategy/entryPlanning');
  const kept = { scan: scanMod.watchlistScan, inputs: riskData.collectRiskInputs, assess: riskBudget.assessEntryRisk };
  const { computeSignals, signalTally } = require('../src/strategy/signals');
  const { entrySignalDetector } = require('../src/features/detectors/technical');
  const cachedRegime = regime.getCachedRegime;
  // Thresholds placed either side of what these bars actually score, so the base one lets the
  // entry through and the raised recession one refuses it.
  const series = (await bars.collectBars('AAPL')).value, p0 = policy.getPolicy();
  const composite = signalTally(computeSignals(series, p0)).composite;
  const p = { ...p0, risk: { ...p0.risk, riskPerTradePct: 1 }, strategy: { ...p0.strategy, compositeMin: composite - 0.01 },
    regime: { ...p0.regime, recession: { ...p0.regime.recession, compositeMin: composite + 0.01 } } };
  policy.useEphemeralPolicy(p);
  // Entry planning's shortlist: one scored row with risk checks stubbed to "fits", so only the threshold decides.
  scanMod.watchlistScan = () => ({ rows: [{ symbol: 'AAPL', price: 100, atr: 2, tally: { composite } }], caveats: [] });
  riskData.collectRiskInputs = async () => ({});
  riskBudget.assessEntryRisk = () => ({ allowed: true, volatilityBeforePct: 0, volatilityAfterPct: 0 });
  const planned = async () => { const s = await riskAwareWatchlistScan(); return { min: s.effectiveCompositeMin, ranked: s.rows[0].riskAdjustedScore != null }; };
  const row = { symbol: 'AAPL', price: 100, stale: false, emaCrossedUp: true, rsi: 99, emaFast: 1, emaSlow: 1, atr: 2,
    signals: [{ name: 'x', score: 1 }], signalSummary: 'x', reversal: { chasing: false } };
  const detectorMin = () => entrySignalDetector.evaluate({ watchlist: { AAPL: row } }, p)[0].evidence.compositeMin;
  const detectorRsiMin = () => entrySignalDetector.evaluate({ watchlist: { AAPL: row } }, p)[0].evidence.rsiEntryMin;
  const pageRsiMin = r => tickerMetrics({ symbol: 'AAPL', bars: series, policy: p, rsiEntryMin: resolveRsiEntryMin(p, r) }).momentum.rsiEntryMin;
  const pageMin = r => tickerMetrics({ symbol: 'AAPL', bars: series, policy: p, compositeMin: resolveCompositeMin(p, r) }).trend.compositeMin;
  try {
    regime.getCachedRegime = () => null;
    assert.equal(pageMin(null), p.strategy.compositeMin);
    assert.equal(detectorMin(), p.strategy.compositeMin);
    assert.equal(pageRsiMin(null), p.strategy.rsiEntryMin);
    assert.equal(detectorRsiMin(), p.strategy.rsiEntryMin);
    assert.deepEqual(await planned(), { min: p.strategy.compositeMin, ranked: true });
    await orders.validateEntry(signal, 2); // clears the base threshold

    regime.getCachedRegime = () => ({ regime: 'recession', confidence: 'high' });
    const raised = pageMin('recession');
    assert.equal(raised, p.regime.recession.compositeMin);
    assert.equal(detectorMin(), raised);
    assert.equal(pageRsiMin('recession'), p.regime.recession.rsiEntryMin);
    assert.equal(pageRsiMin('recession'), p.strategy.rsiEntryMin + 10);
    assert.equal(detectorRsiMin(), pageRsiMin('recession'));
    assert.deepEqual(await planned(), { min: raised, ranked: false });
    await assert.rejects(() => orders.validateEntry(signal, 2),
      err => err.rule === 'low_composite' && err.message.includes(`entry minimum of +${raised.toFixed(2)}`));
  } finally {
    regime.getCachedRegime = cachedRegime;
    scanMod.watchlistScan = kept.scan; riskData.collectRiskInputs = kept.inputs; riskBudget.assessEntryRisk = kept.assess;
  }
});

test('IBKR clock fallback and marketSession agree on the session boundaries', () => {
  const { clockSession } = require('../src/broker/IBKRBroker');
  const { marketSession } = require('../src/core/time');
  const asVenue = { closed: 'closed', premarket: 'extended', open: 'regular', afterhours: 'extended' };
  // 2026-11-24 is a Tuesday and 2026-11-28 a Saturday, both on EST (UTC-5).
  const cases = [
    ['2026-11-24T08:59:00Z', 'closed'], ['2026-11-24T09:00:00Z', 'extended'], ['2026-11-24T14:30:00Z', 'regular'],
    ['2026-11-24T21:00:00Z', 'extended'], ['2026-11-25T01:00:00Z', 'closed'],
    ['2026-11-28T08:59:00Z', 'closed'], ['2026-11-28T09:00:00Z', 'closed'], ['2026-11-28T14:30:00Z', 'closed'],
    ['2026-11-28T21:00:00Z', 'closed'], ['2026-11-29T01:00:00Z', 'closed'],
  ];
  for (const [iso, expected] of cases) {
    const now = new Date(iso);
    assert.equal(clockSession(now), expected, iso);
    assert.equal(asVenue[marketSession(now)], clockSession(now), iso);
  }
});

test('closed-market status names the 04:00 extended start and the 09:30 regular open, same as the refusal', async () => {
  const { marketCountdown, nextOpenLabel } = require('../src/core/time');
  // Tuesday 2026-11-24 02:00 ET (EST, UTC-5) → today at 04:00, in 2h. That is the night session.
  const tue = new Date('2026-11-24T07:00:00Z');
  const closedTue = marketCountdown('closed', tue);
  assert.equal(closedTue.minutesUntilChange, 120);
  assert.match(closedTue.countdownText, /^Night session \(21:00–04:00 ET\): the market trades, this app does not\. App trading resumes Tue 2026-11-24 04:00 ET \(in 2h 0m\); regular open 09:30 ET/);
  // Told it is not the night (e.g. the calendar says a holiday follows), it is plain closed.
  assert.match(marketCountdown('closed', tue, { night: false }).countdownText, /^Extended hours open Tue 2026-11-24 04:00 ET \(in 2h 0m\); regular open 09:30 ET/);
  assert.match(closedTue.changeLabel, /Tue 2026-11-24 04:00 ET.*09:30 ET/);
  // Saturday 2026-11-28 12:00 ET → Monday 2026-11-30 04:00, in 40h.
  const sat = new Date('2026-11-28T17:00:00Z');
  const closedSat = marketCountdown('closed', sat);
  assert.equal(closedSat.minutesUntilChange, 40 * 60);
  assert.match(closedSat.countdownText, /^Extended hours open Mon 2026-11-30 04:00 ET \(in 40h 0m\); regular open 09:30 ET/);
  // Friday 21:00 ET → Monday, and the refusal text names the same day and time.
  const fri = new Date('2026-11-28T02:00:00Z');
  for (const now of [tue, sat, fri]) {
    const label = nextOpenLabel(now);
    assert.ok(marketCountdown('closed', now).countdownText.includes(label.slice(0, 'Mon 2026-11-30 04:00 ET'.length)), label);
  }
  assert.match(nextOpenLabel(fri), /^Mon 2026-11-30 04:00 ET/);
  // Across the DST change (Sun 2026-03-08): Saturday noon EST → Monday 04:00 EDT is 39h away.
  assert.equal(marketCountdown('closed', new Date('2026-03-07T17:00:00Z')).minutesUntilChange, 39 * 60);

  // Premarket 05:00 ET counts down to the 09:30 regular open; after-hours to the 20:00 close.
  const pre = marketCountdown('extended', new Date('2026-11-24T10:00:00Z'));
  assert.equal(pre.minutesUntilChange, 270);
  assert.match(pre.countdownText, /regular open 09:30 ET \(in 4h 30m\)/);
  const post = marketCountdown('extended', new Date('2026-11-24T22:15:00Z'));
  assert.equal(post.minutesUntilChange, 165);
  assert.match(post.countdownText, /trading closes 20:00 ET \(in 2h 45m\)/);
  assert.equal(marketCountdown('regular', new Date('2026-11-24T14:30:00Z')).minutesUntilChange, 390);

  // The snapshot the trader reads carries it (broker says closed).
  const traderTools = require('../src/tools/traderTools');
  const original = broker.marketSession;
  broker.marketSession = async () => 'closed';
  try {
    const snap = await traderTools.getMarketStatusSnapshot();
    assert.equal(typeof snap.night, 'boolean');
    assert.match(snap.countdownText, snap.night
      ? /^Night session .* App trading resumes \w{3} \d{4}-\d{2}-\d{2} 04:00 ET \(in .*\); regular open 09:30 ET/
      : /Extended hours open \w{3} \d{4}-\d{2}-\d{2} 04:00 ET \(in .*\); regular open 09:30 ET/);
  } finally { broker.marketSession = original; }
});

test('get_market_status during extended hours says orders can trade, never that the market is closed', async () => {
  const traderTools = require('../src/tools/traderTools');
  session = 'extended';
  const raw = await traderTools.executeTraderTool('get_market_status', {});
  const snap = JSON.parse(raw);
  assert.equal(snap.session, 'extended');
  assert.ok(!('isOpen' in snap), 'no regular-only isOpen flag that reads as "closed" in extended hours');
  assert.equal(typeof snap.countdownText, 'string');
  assert.doesNotMatch(raw, /"session":"closed"|"isOpen":false|market (is )?closed/i);
});

test('night session flag: Sun–Thu 21:00–04:00 ET, not the 20:00 pause, not the weekend, not before a holiday', async () => {
  const { nightSession, marketSession } = require('../src/core/time');
  const clock = null; // clock only, no calendar
  // EST (UTC-5) in December 2026.
  assert.equal(nightSession(new Date('2026-12-08T03:00:00Z'), clock), true);   // Mon 22:00 ET
  assert.equal(nightSession(new Date('2026-12-08T01:30:00Z'), clock), false);  // Mon 20:30 ET, exchange pause
  assert.equal(nightSession(new Date('2026-12-12T03:00:00Z'), clock), false);  // Fri 22:00 ET
  assert.equal(nightSession(new Date('2026-12-13T07:00:00Z'), clock), false);  // Sat 02:00 ET
  assert.equal(nightSession(new Date('2026-12-07T02:30:00Z'), clock), true);   // Sun 21:30 ET
  assert.equal(nightSession(new Date('2026-12-08T08:30:00Z'), clock), true);   // Tue 03:30 ET
  assert.equal(nightSession(new Date('2026-12-08T09:00:00Z'), clock), false);  // Tue 04:00 ET, premarket
  assert.equal(nightSession(new Date('2026-12-08T15:00:00Z'), clock), false);  // Tue 10:00 ET
  // The trading session itself stays closed: no new MarketSession value at night.
  assert.equal(marketSession(new Date('2026-12-08T03:00:00Z')), 'closed');
  // Before a holiday (Christmas, Fri 2026-12-25): Thu 22:00 ET has no night session.
  const noXmas = date => date !== '2026-12-25';
  assert.equal(nightSession(new Date('2026-12-25T03:00:00Z'), noXmas), false); // Thu 22:00 ET
  assert.equal(nightSession(new Date('2026-12-25T08:00:00Z'), noXmas), false); // Fri 03:00 ET
  assert.equal(nightSession(new Date('2026-12-24T03:00:00Z'), noXmas), true);  // Wed 22:00 ET

  // The default lookup is the fetched calendar: a missing row the night leads into = holiday.
  const http = require('../src/core/alpacaHttp');
  const get = http.alpacaTrading.get;
  let asked = null;
  http.alpacaTrading.get = async (_url, opts) => { asked = opts.params; return { data: [
    { date: '2026-12-23', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
    { date: '2026-12-24', open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' },
    { date: '2026-12-28', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
  ] }; };
  try {
    calendar.resetCalendarCache();
    const thu22 = new Date('2026-12-25T03:00:00Z');
    assert.equal(nightSession(thu22), true, 'clock rule before the calendar is read');
    await calendar.venueSession(thu22);
    assert.equal(asked.end, '2026-12-31', 'the calendar is read a week ahead');
    assert.equal(nightSession(thu22), false, 'Christmas is absent from the calendar');
    assert.equal(nightSession(new Date('2026-12-24T03:00:00Z')), true, 'Wed 22:00 ET leads into the 24th');
  } finally { http.alpacaTrading.get = get; calendar.resetCalendarCache(); }
});

test('the trader rules name the night session and the stop/night risk', () => {
  const { runtimeContract } = require('../src/agents/runtimeContract');
  const text = runtimeContract(new Date('2026-12-08T15:00:00Z'));
  assert.match(text, /night session \(Sun–Thu 21:00–04:00 ET\); this app does not trade it/);
  assert.match(text, /Broker stops only fire 09:30–16:00 ET and night moves show up at 04:00 or 09:30, so decide exposure before 20:00/);
});

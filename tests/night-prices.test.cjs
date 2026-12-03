// T-147: in the exchanges' night session (21:00–04:00 ET) a held position's price is the 20:00 ET
// last trade. It keeps that real time and the "last price at 20:00" label, and raises no stale
// alert. Regular and extended hours are unchanged (tests/extended-hours.test.cjs).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-night-'));
Object.assign(process.env, { DATA_DIR: dir, BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test', ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets' });
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access'); };
require('http').request = denyNetwork;
require('https').request = denyNetwork;
global.fetch = denyNetwork;
const state = require('../src/state/state');
const store = require('../src/core/storage');
const policy = require('../src/policy/load');
const prices = require('../src/collect/priceSource');
const { computeTick } = require('../src/features/compute');
const { dataStaleDetector } = require('../src/features/detectors/dataHealth');
const { nightPrices } = require('../src/ui/dashboard');
const { broker } = require('../src/broker');
const traderTools = require('../src/tools/traderTools');

// Wed 2026-12-09. EST, so ET = UTC-5. The 20:00 ET last trade is 01:00Z on the 10th.
const LAST_TRADE = '2026-12-10T00:59:58Z';
const NIGHT = new Date('2026-12-10T03:00:00Z');      // 22:00 ET Wed, night session (Thu trade date)
const AFTER_HOURS = new Date('2026-12-09T23:00:00Z'); // 18:00 ET
const REGULAR = new Date('2026-12-09T16:00:00Z');     // 11:00 ET
const SATURDAY = new Date('2026-12-12T17:00:00Z');    // no night session at weekends

beforeEach(() => {
  store.resetStorage();
  policy.loadPolicy();
  state.updateState({ positionSnapshots: {}, accountId: 'alpaca:paper:acct', paused: false, dailyLossHalted: false, startOfDayEquity: 100000 });
});

test('at night a price keeps its real 20:00 ET time and the "last price at 20:00" label, and is not stale', () => {
  const s = prices.priceStamp(LAST_TRADE, NIGHT);
  assert.equal(s.asOf, '2026-12-10T00:59:58.000Z');
  assert.equal(s.note, prices.NIGHT_PRICE_LABEL);
  assert.match(s.note, /last price at 20:00 ET/);
  // Staleness is still judged by the fetch time, exactly as effectiveAsOf did before.
  assert.equal(s.judgedAt, prices.effectiveAsOf(LAST_TRADE, NIGHT));
  assert.equal(s.judgedAt, NIGHT.toISOString());
  // observe() ages against the wall clock, so hand it a stamp "fetched now" the same way.
  const obs = prices.observeStamped(250, 'alpaca', { ...s, judgedAt: new Date().toISOString() }, 90_000);
  assert.equal(obs.asOf, '2026-12-10T00:59:58.000Z');
  assert.equal(obs.note, prices.NIGHT_PRICE_LABEL);
  assert.equal(obs.stale, false);
});

test('regular, extended and weekend-closed prices carry no night label and keep the old stamps', () => {
  for (const now of [REGULAR, AFTER_HOURS, SATURDAY]) {
    const s = prices.priceStamp(LAST_TRADE, now);
    assert.equal(s.note, null);
    assert.equal(s.asOf, prices.effectiveAsOf(LAST_TRADE, now));
    assert.equal(s.judgedAt, s.asOf);
    const obs = prices.observeStamped(250, 'alpaca', s, 90_000);
    assert.equal('note' in obs, false);
  }
});

test('a held position priced at night shows its 20:00 time and label, and no stale alert fires', () => {
  const at = NIGHT.toISOString();
  const ok = value => ({ value, source: 'alpaca', fetchedAt: at, asOf: at, stale: false });
  const nightPrice = { value: 250, source: 'alpaca', fetchedAt: at, asOf: '2026-12-10T00:59:58.000Z', stale: false, note: prices.NIGHT_PRICE_LABEL };
  const tick = computeTick({ collectedAt: at,
    positions: ok([{ symbol: 'AAPL', qty: 10, avgCost: 200, marketValue: 2500, unrealizedPnL: 500 }]),
    account: ok({ equity: 100000, cash: 97500, buyingPower: 97500 }), openOrders: ok([]),
    prices: new Map([['AAPL', nightPrice]]), bars: new Map() }, policy.getPolicy());
  const pos = tick.positions.AAPL;
  assert.equal(pos.price, 250);
  assert.equal(pos.stale, false);
  assert.equal(pos.quoteAsOf, '2026-12-10T00:59:58.000Z');
  assert.equal(pos.priceNote, prices.NIGHT_PRICE_LABEL);
  assert.equal(nightPrices(tick), true);
  assert.equal(tick.session, 'closed');
  const raised = dataStaleDetector.evaluate(tick, policy.getPolicy()).filter(h => h.symbol === 'AAPL');
  assert.deepEqual(raised, []);
});

test("the trader's get_positions labels held prices at night only", async () => {
  const kept = broker.getPositions;
  broker.getPositions = async () => [{ symbol: 'AAPL', qty: 10, avgCost: 200, marketValue: 2500, unrealizedPnL: 500 }];
  try {
    const night = JSON.parse(await traderTools.toolGetPositions(NIGHT));
    assert.equal(night.positions[0].priceNote, prices.NIGHT_PRICE_LABEL);
    const day = JSON.parse(await traderTools.toolGetPositions(REGULAR));
    assert.equal('priceNote' in day.positions[0], false);
  } finally { broker.getPositions = kept; }
});

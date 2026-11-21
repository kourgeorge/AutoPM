// The buy guard's broker checks in validateEntry, and the regime size cut, run against a
// stubbed broker on a temporary data folder (same harness as extended-hours.test.cjs).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-guards-'));
Object.assign(process.env, { DATA_DIR: dir, BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test', ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets' });
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access'); };
require('http').request = denyNetwork;
require('https').request = denyNetwork;
global.fetch = denyNetwork;
const state = require('../src/state/state');
const store = require('../src/core/storage');
const policy = require('../src/policy/load');
const orders = require('../src/strategy/orderManager');
const prices = require('../src/collect/priceSource');
const bars = require('../src/collect/barSource');
const fundamentals = require('../src/collect/fundamentals');
const regime = require('../src/macro/regime');
const { broker } = require('../src/broker');
const runtime = require('../src/core/runtime');

const signal = { symbol: 'AAPL', signal: 'buy', price: 100, stopLoss: 95, takeProfit: 110, atr: 2, reason: 'test' };
const originals = { collectPrices: prices.collectPrices, lastPrint: prices.lastExtendedHoursPrint, collectBars: bars.collectBars,
  getFundamentals: fundamentals.getFundamentals, getRegime: regime.getRegime, getCachedRegime: regime.getCachedRegime };
let held, open, account, print;

beforeEach(async () => {
  store.resetStorage();
  policy.loadPolicy();
  const p = policy.getPolicy();
  // Recession keeps the base entry thresholds, so the regime case tests only its size cut.
  policy.useEphemeralPolicy({ ...p,
    risk: { ...p.risk, maxPositions: 10, earningsBlackoutDays: 0, riskPerTradePct: null, targetVolatilityPct: null, minRewardRisk: null },
    regime: { ...p.regime, recession: { ...p.regime.recession, sizeMult: 0.5, rsiEntryMin: p.strategy.rsiEntryMin, compositeMin: p.strategy.compositeMin } } });
  state.updateState({ positionSnapshots: {}, accountId: 'alpaca:paper:acct', paused: false, dailyLossHalted: false, startOfDayEquity: 100000 });
  held = []; open = [];
  account = { accountId: 'acct', equity: 100000, cash: 100000, buyingPower: 100000, previousCloseEquity: 100000 };
  print = { price: 100.1, tradedAt: new Date().toISOString(), ageMs: 30_000 };
  broker.marketSession = async () => 'extended';
  broker.getAccountInfo = async () => account;
  broker.getPositions = async () => held;
  broker.getOpenOrders = async () => open;
  broker.placeOrder = async () => { throw new Error('validateEntry must not place orders'); };
  prices.lastExtendedHoursPrint = async () => print;
  prices.collectPrices = async () => { throw new Error('extended-hours entries are priced from the last trade'); };
  bars.collectBars = async () => ({ stale: false, asOf: new Date().toISOString(), value: Array.from({ length: 200 }, (_, i) => ({ t: new Date(Date.now() - (200 - i) * 86400000).toISOString(), o: 20 + i * .4, h: 21 + i * .4, l: 19 + i * .4, c: 20.5 + i * .4, v: 100000 + i * 1000 })) });
  fundamentals.getFundamentals = async () => ({ calendar: { nextEarningsAt: null, daysUntil: null } });
  regime.getRegime = async () => ({ regime: 'expansion', confidence: 'high' });
  regime.getCachedRegime = () => null;
  await runtime.initializeAccount();
});
after(() => {
  Object.assign(prices, { collectPrices: originals.collectPrices, lastExtendedHoursPrint: originals.lastPrint });
  bars.collectBars = originals.collectBars; fundamentals.getFundamentals = originals.getFundamentals;
  regime.getRegime = originals.getRegime; regime.getCachedRegime = originals.getCachedRegime;
  runtime.stopRuntime(); store.closeStorage();
});

const refusedWith = rule => err => { assert.equal(err.rule, rule, err.message); return true; };
const msftHolding = stopQty => {
  held = [{ symbol: 'MSFT', qty: 10, avgCost: 300, marketValue: 3000 }];
  state.openPositionSnapshot({ symbol: 'MSFT', entryPrice: 300, stopLevel: 290, stopOrderId: 'msft-stop' });
  open = [{ id: 'msft-stop', symbol: 'MSFT', side: 'sell', qty: stopQty, filled: 0, type: 'stop', rawType: 'stop', stopPrice: 290 }];
};

test('baseline: a clean entry passes at the requested 10 shares', async () => {
  assert.equal((await orders.validateEntry(signal, 10)).regimeQty, 10);
});

test('a managed holding whose stop covers only part of it refuses as unprotected_holding', async () => {
  msftHolding(5);
  await assert.rejects(() => orders.validateEntry(signal, 10), refusedWith('unprotected_holding'));
});

test('a managed holding whose stop covers all of it lets the entry through', async () => {
  msftHolding(10);
  assert.equal((await orders.validateEntry(signal, 10)).regimeQty, 10);
});

test('an open buy order at the broker refuses as pending_entry', async () => {
  open = [{ id: 'nvda-buy', symbol: 'NVDA', side: 'buy', qty: 3, filled: 0, type: 'limit', rawType: 'limit', limitPrice: 500 }];
  await assert.rejects(() => orders.validateEntry(signal, 10), refusedWith('pending_entry'));
});

test('buying power below the order cost refuses as insufficient_buying_power', async () => {
  account = { ...account, buyingPower: 500 };
  await assert.rejects(() => orders.validateEntry(signal, 10), refusedWith('insufficient_buying_power'));
});

test('a stop further than the ATR ceiling allows refuses as stop_too_wide', async () => {
  await assert.rejects(() => orders.validateEntry({ ...signal, stopLoss: 80, atr: 2 }, 10), refusedWith('stop_too_wide'));
});

test('a quote more than 1% away from the plan price refuses as price_changed', async () => {
  print = { ...print, price: 101.5 };
  await assert.rejects(() => orders.validateEntry(signal, 10), refusedWith('price_changed'));
});

test('holding the maximum number of positions refuses as max_positions', async () => {
  held = ['MSFT', 'NVDA', 'GOOG', 'AMZN', 'META', 'TSLA', 'AMD', 'INTC', 'ORCL', 'IBM']
    .map(symbol => ({ symbol, qty: 1, avgCost: 100, marketValue: 100 }));
  await assert.rejects(() => orders.validateEntry(signal, 10), refusedWith('max_positions'));
});

test('no start-of-day equity refuses as daily_loss_unmeasurable', async () => {
  state.updateState({ startOfDayEquity: 0 });
  await assert.rejects(() => orders.validateEntry(signal, 10), refusedWith('daily_loss_unmeasurable'));
});

test('a cached recession regime halves the size: 10 requested, 5 allowed', async () => {
  regime.getCachedRegime = () => ({ regime: 'recession', confidence: 'high' });
  assert.equal((await orders.validateEntry(signal, 10)).regimeQty, 5);
});

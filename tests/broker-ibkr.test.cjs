// The IBKR adapter's translation of TWS replies, with the IB client faked.
//
// `IBKRBroker` has no other coverage, and the edge that matters most is a fill TWS reports
// without a price: `e.price ?? 0` used to record a $0 buy, which the P&L matchers accept
// (they only reject a non-finite price) and turn into an enormous fake profit.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { test, beforeEach } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-broker-ibkr-'));
Object.assign(process.env, {
  DATA_DIR: dir,
  BROKER: 'ibkr',
  HEADLESS: '1',
  AI_PROVIDER: 'ollama',
  AI_API_KEY: 'test',
  IBKR_ACCOUNT: 'DU1234567',
});

/** A tiny stand-in for `IBApiNext`: the streams the constructor subscribes to, plus the reads. */
class FakeIBApiNext {
  constructor(opts) {
    this.opts = opts;
    this.executionDetails = [];
    this.commissions = [];
    this.openOrders = [];
    // Every (contract, order) handed to `placeNewOrder`, in order. `failPlace` maps a call
    // number (0 = first) to the error that call rejects with, in IBApiNext's { error, reqId } wrap.
    this.placed = [];
    this.failPlace = {};
    this.nextOrderId = 1001;
    this.cancelled = [];
    FakeIBApiNext.instance = this;
  }
  /**
   * Records the order and, like TWS once it has transmitted, lists it as `Submitted` in the
   * open orders — that is what `awaitTransmitted` waits for before `placeOrder` returns.
   */
  placeNewOrder(contract, order) {
    const call = this.placed.length;
    this.placed.push({ contract, order });
    if (this.failPlace[call]) return Promise.reject({ error: new Error(this.failPlace[call]), reqId: -1 });
    const orderId = this.nextOrderId++;
    this.openOrders.push({ orderId, contract, order, orderStatus: { status: 'Submitted', filled: 0 } });
    return Promise.resolve(orderId);
  }
  cancelOrder(orderId) { this.cancelled.push(orderId); }
  /** Enough of the summary feed for `initializeAccount` to confirm the account and unlock writes. */
  getAccountSummary() {
    const usd = value => new Map([['USD', { value }]]);
    const tags = new Map([['NetLiquidation', usd('100000')], ['TotalCashValue', usd('50000')], ['BuyingPower', usd('100000')]]);
    return require('rxjs').of({ all: new Map([['DU1234567', tags]]) });
  }
  connect() {}
  getOpenOrders() { return { subscribe: () => ({ unsubscribe() {} }) }; }
  getAccountUpdates() { return { subscribe: () => ({ unsubscribe() {} }) }; }
  get error() { return { subscribe: () => ({ unsubscribe() {} }) }; }
  getAllOpenOrders() { return Promise.resolve(this.openOrders); }
  getExecutionDetails() { return Promise.resolve(this.executionDetails); }
  getCommissionReport() { return Promise.resolve(this.commissions); }
}

// ts-node compiles the TS import to a CommonJS require, so intercepting the loader is enough;
// nothing reaches the real client or the network.
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@stoqey/ib') return { IBApiNext: FakeIBApiNext };
  return load.call(this, request, parent, isMain);
};

require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access'); };
require('http').request = denyNetwork;
require('https').request = denyNetwork;
global.fetch = denyNetwork;

const { recordFills } = require('../src/review/fills');
const { computeOutcomes } = require('../src/review/ledger');
// The adapter is loaded through the broker factory first: `IBKRBroker` imports `core/runtime`,
// which imports the factory, which constructs a broker — loading the class directly first
// makes that a circular import where the class is still half-initialised.
require('../src/broker');
const { IBKRBroker, mapIbOrder } = require('../src/broker/IBKRBroker');

const contract = { conId: 1, symbol: 'AAPL', secType: 'STK', currency: 'USD' };
const execution = (over = {}) => ({
  execId: '0000e0d5.01', orderId: 42, permId: 98765, side: 'BOT',
  shares: 10, price: 190.5, time: '20261127  15:30:00 US/Eastern', acctNumber: 'DU1234567',
  ...over,
});
const detail = over => ({ contract, execution: execution(over) });

const brokerWith = ({ details = [], commissions = [], orders = [] } = {}) => {
  const b = new IBKRBroker();
  const api = b.api;
  api.executionDetails = details;
  api.commissions = commissions;
  api.openOrders = orders;
  return b;
};

beforeEach(() => { /* each test builds its own broker and fake replies */ });

test('an execution without a price is dropped, so no $0 buy becomes a fake profit', async () => {
  const b = brokerWith({
    details: [
      detail({ execId: 'buy.01', side: 'BOT', shares: 10, price: undefined, time: '20261127  15:30:00 US/Eastern' }),
      detail({ execId: 'sell.01', side: 'SLD', shares: 10, price: 150, time: '20261127  15:35:00 US/Eastern' }),
    ],
  });

  const fills = await b.getFills();
  // The unpriced buy is not in the batch at all — not a fill carrying 0.
  assert.deepEqual(fills.map(f => f.execId), ['sell.01']);
  assert.ok(fills.every(f => f.price > 0));

  // And what reaches the round-trip matcher contains no trade: a sell against a missing buy
  // closes nothing. With the old `?? 0` fallback this was a $0 entry against a $150 exit,
  // i.e. $1500 of profit from a trade that never existed.
  recordFills(fills);
  const outcomes = computeOutcomes();
  assert.deepEqual(outcomes, []);
  assert.ok(!outcomes.some(o => o.entryPrice === 0 || o.grossPnL > 0));
});

test('a normal execution keeps its real price, side and fee', async () => {
  const b = brokerWith({
    details: [detail({ execId: '0000e0d5.01', orderId: 42, permId: 98765, side: 'SLD', shares: 5, price: 191.25 })],
    commissions: [{ execId: '0000e0d5.01', commission: 1.35 }],
  });

  const [fill] = await b.getFills();
  assert.equal(fill.execId, '0000e0d5.01');
  assert.equal(fill.symbol, 'AAPL');
  assert.equal(fill.side, 'sell');
  assert.equal(fill.qty, 5);
  assert.equal(fill.price, 191.25);
  assert.equal(fill.fee, 1.35);
  assert.equal(fill.brokerOrderId, '42');
  assert.equal(fill.permId, '98765');
  assert.equal(fill.at, '2026-11-27T20:30:00.000Z');
});

test('venue order types map by name rather than being coerced into limit', async () => {
  const order = (orderId, orderType, extra = {}) => ({
    orderId,
    contract,
    order: { account: 'DU1234567', action: 'SELL', totalQuantity: 2, orderType, ...extra },
    orderStatus: { status: 'Submitted', filled: 0 },
  });
  const b = brokerWith({ orders: [order(1, 'MKT'), order(2, 'STP LMT', { auxPrice: 95 }), order(3, 'TRAIL', { auxPrice: 5 })] });

  const parsed = await b.getOpenOrders();
  assert.deepEqual(parsed.map(o => [o.type, o.rawType]), [
    ['market', 'MKT'], ['stop_limit', 'STP LMT'], ['trailing_stop', 'TRAIL'],
  ]);
  assert.equal(parsed[1].stopPrice, 95);
  assert.equal(parsed[2].trailAmount, 5);
});

test('execution timestamps in US/Eastern parse with the DST offset', async () => {
  const b = brokerWith({
    details: [
      detail({ execId: 'winter.01', time: '20261127  15:30:00 US/Eastern' }),
      detail({ execId: 'summer.01', time: '20260715  15:30:00 US/Eastern' }),
    ],
  });

  const fills = await b.getFills();
  const at = Object.fromEntries(fills.map(f => [f.execId, f.at]));
  assert.equal(at['winter.01'], '2026-11-27T20:30:00.000Z');
  assert.equal(at['summer.01'], '2026-07-15T19:30:00.000Z');
});

// An order side the gateway spells in a way we do not know must never read as a sell: the stop
// sweep reserves shares against every sell order, so a buy misread as a sell leaves the position
// with no stop at the venue.
const sideOrder = (orderId, action) => ({
  orderId, contract,
  order: { account: 'DU1234567', action, orderType: 'LMT', lmtPrice: 100, totalQuantity: 10, orderRef: `ref-${orderId}` },
  orderStatus: { status: 'Submitted', filled: 0 },
});

test('mapIbOrder rejects a blank side instead of calling it a sell', () => {
  const r = mapIbOrder({ order: { action: '', orderType: 'STP', auxPrice: 95, totalQuantity: 10, account: 'DU1' }, contract: { symbol: 'AAPL' } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /side/);
  for (const action of [undefined, 'HOLD', 'SSHORT']) assert.equal(mapIbOrder(sideOrder(1, action)).ok, false);
});

test('mapIbOrder reads BUY/SELL and the execution spellings BOT/SLD', () => {
  const side = action => { const r = mapIbOrder(sideOrder(1, action)); assert.equal(r.ok, true); return r.order.side; };
  assert.equal(side('BUY'), 'buy');
  assert.equal(side('SELL'), 'sell');
  assert.equal(side('BOT'), 'buy');
  assert.equal(side('SLD'), 'sell');
  assert.equal(side('Buy'), 'buy');
});

test('getOpenOrders leaves out an order with an unknown side and keeps BOT as a buy', async () => {
  const b = brokerWith({ orders: [sideOrder(1, ''), sideOrder(2, 'BOT'), sideOrder(3, 'SELL')] });
  const parsed = await b.getOpenOrders();
  assert.deepEqual(parsed.map(o => [o.id, o.side]), [['2', 'buy'], ['3', 'sell']]);
});

test('getOrder/findOrder refuse an unknown side and read BOT as a buy', async () => {
  const b = brokerWith({ orders: [sideOrder(1, ''), sideOrder(2, 'BOT'), sideOrder(3, 'SLD')] });
  await assert.rejects(b.getOrder('1'), /unrecognised side/);
  await assert.rejects(b.findOrder('ref-1'), /unrecognised side/);
  assert.equal((await b.getOrder('2')).side, 'buy');
  assert.equal((await b.findOrder('ref-2')).side, 'buy');
  assert.equal((await b.getOrder('3')).side, 'sell');
});

// ── Order fields sent to TWS ────────────────────────────────────────────────────────────────
// A wrong field here costs real money quietly: no `transmit` leaves the order held in TWS (the
// AMZN stop loop, 2026-10-07); DAY instead of GTC drops the stop at the close; no `outsideRth`
// makes an extended-hours limit wait for 09:30; a lost auxPrice / ocaGroup / ocaType leaves the
// stop without a trigger or unlinked from its target.
const { BrokerRejection } = require('../src/broker/errors');
const { initializeAccount } = require('../src/core/runtime');

/** A broker whose fake records what it is asked to place; the account is unlocked for writes. */
const placingBroker = async ({ failPlace = {} } = {}) => {
  await initializeAccount();
  const b = new IBKRBroker();
  b.api.failPlace = failPlace;
  return b;
};

test('placeOrder sends a stop as a transmitted GTC STP with its trigger in auxPrice', async () => {
  const b = await placingBroker();
  const { id } = await b.placeOrder({ symbol: 'AAPL', side: 'sell', qty: 10, type: 'stop', stopPrice: 95, clientOrderId: 'stop-1' });
  assert.equal(id, '1001');
  assert.equal(b.api.placed.length, 1);
  const { contract: c, order } = b.api.placed[0];
  assert.deepEqual(c, { symbol: 'AAPL', secType: 'STK', exchange: 'SMART', currency: 'USD' });
  assert.equal(order.orderType, 'STP');
  assert.equal(order.auxPrice, 95);
  assert.equal(order.tif, 'GTC');
  assert.equal(order.transmit, true);
  assert.equal(order.action, 'SELL');
  assert.equal(order.totalQuantity, 10);
  assert.equal(order.account, 'DU1234567');
  assert.equal(order.orderRef, 'stop-1');
  assert.equal(order.lmtPrice, undefined);
});

test('placeOrder sends an extended-hours limit with outsideRth, DAY and no auxPrice', async () => {
  const b = await placingBroker();
  await b.placeOrder({ symbol: 'AAPL', side: 'buy', qty: 3, type: 'limit', limitPrice: 190, extendedHours: true });
  const { order } = b.api.placed[0];
  assert.equal(order.orderType, 'LMT');
  assert.equal(order.lmtPrice, 190);
  assert.equal(order.outsideRth, true);
  assert.equal(order.tif, 'DAY');
  assert.equal(order.auxPrice, undefined);
  assert.equal(order.transmit, true);
  assert.equal(order.action, 'BUY');
});

test('placeOrder leaves outsideRth off for a regular-hours limit', async () => {
  const b = await placingBroker();
  await b.placeOrder({ symbol: 'AAPL', side: 'buy', qty: 3, type: 'limit', limitPrice: 190 });
  assert.ok(!b.api.placed[0].order.outsideRth);
});

test('placeOrder keeps an explicit time in force, upper-cased for TWS', async () => {
  const b = await placingBroker();
  await b.placeOrder({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market', timeInForce: 'ioc' });
  const { order } = b.api.placed[0];
  assert.equal(order.orderType, 'MKT');
  assert.equal(order.tif, 'IOC');
  assert.equal(order.transmit, true);
});

test('placeOrder turns a TWS refusal into a BrokerRejection with the venue message and no live stop', async () => {
  const b = await placingBroker({ failPlace: { 0: 'Order rejected - read-only API' } });
  await assert.rejects(
    b.placeOrder({ symbol: 'AAPL', side: 'sell', qty: 10, type: 'stop', stopPrice: 95 }),
    err => err instanceof BrokerRejection
      && err.venueMessage === 'Order rejected - read-only API'
      && err.acceptedStopOrderId === undefined,
  );
});

test('placeOco sends both legs GTC and transmitted, linked by one ocaGroup with ocaType 1', async () => {
  const b = await placingBroker();
  const ids = await b.placeOco({ symbol: 'AAPL', qty: 10, stopPrice: 95, takeProfitPrice: 120, clientOrderId: 'oco-1' });
  assert.deepEqual(ids, { stopOrderId: '1001', takeProfitOrderId: '1002' });
  assert.equal(b.api.placed.length, 2);
  const [stop, target] = b.api.placed.map(p => p.order);
  for (const leg of [stop, target]) {
    assert.equal(leg.tif, 'GTC');
    assert.equal(leg.transmit, true);
    assert.equal(leg.ocaType, 1);
    assert.equal(leg.action, 'SELL');
    assert.equal(leg.totalQuantity, 10);
    assert.equal(leg.account, 'DU1234567');
  }
  assert.equal(stop.ocaGroup, 'oco-1');
  assert.equal(target.ocaGroup, stop.ocaGroup);
  assert.equal(stop.orderType, 'STP');
  assert.equal(stop.auxPrice, 95);
  assert.equal(target.orderType, 'LMT');
  assert.equal(target.lmtPrice, 120);
  assert.equal(stop.orderRef, 'oco-1-stop');
  assert.equal(target.orderRef, 'oco-1-target');
});

test('placeOco without a client id still gives both legs the same non-empty ocaGroup', async () => {
  const b = await placingBroker();
  await b.placeOco({ symbol: 'AAPL', qty: 10, stopPrice: 95, takeProfitPrice: 120 });
  const [stop, target] = b.api.placed.map(p => p.order);
  assert.ok(typeof stop.ocaGroup === 'string' && stop.ocaGroup.length > 0);
  assert.equal(target.ocaGroup, stop.ocaGroup);
});

test('placeOco whose target leg is refused reports the live stop id on the BrokerRejection', async () => {
  const b = await placingBroker({ failPlace: { 1: 'Target refused by TWS' } });
  await assert.rejects(
    b.placeOco({ symbol: 'AAPL', qty: 10, stopPrice: 95, takeProfitPrice: 120, clientOrderId: 'oco-2' }),
    err => err instanceof BrokerRejection
      && err.venueMessage === 'Target refused by TWS'
      && err.acceptedStopOrderId === '1001',
  );
  // The stop stays live (it is the protection), so nothing was cancelled.
  assert.deepEqual(b.api.cancelled, []);
});

test('placeOco whose stop leg is refused places no target and reports no live stop', async () => {
  const b = await placingBroker({ failPlace: { 0: 'Stop refused by TWS' } });
  await assert.rejects(
    b.placeOco({ symbol: 'AAPL', qty: 10, stopPrice: 95, takeProfitPrice: 120 }),
    err => err instanceof BrokerRejection
      && err.venueMessage === 'Stop refused by TWS'
      && err.acceptedStopOrderId === undefined,
  );
  assert.equal(b.api.placed.length, 1);
});

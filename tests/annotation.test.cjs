// annotate_position's refusals (validateAnnotation in src/strategy/annotation.ts): a stop may
// only be tightened, a target only lowered, a stop at/above the price is refused, and with no
// known price nothing is set. Each refusal must queue no order and touch no broker write.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-test-'));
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
const { broker } = require('../src/broker');
const executor = require('../src/strategy/orderExecutor');
const runtime = require('../src/core/runtime');
const { agentContext } = require('../src/core/agentContext');
const traderTools = require('../src/tools/traderTools');

let held, brokerWrites;
const WRITES = ['placeOrder', 'cancelOrder', 'replaceStopOrder', 'placeOco', 'replaceTakeProfitOrder'];

beforeEach(async () => {
  store.resetStorage();
  state.updateState({ positionSnapshots: {}, accountId: 'alpaca:paper:acct', paused: false });
  policy.loadPolicy();
  brokerWrites = [];
  held = [{ symbol: 'IBM', qty: 39, avgCost: 253.78, marketValue: 39 * 260 }];
  broker.getAccountInfo = async () => ({ accountId: 'acct', equity: 100000, cash: 100000, buyingPower: 100000, previousCloseEquity: 100000 });
  broker.getPositions = async () => held;
  broker.getOpenOrders = async () => [];
  broker.getOrder = async () => null;
  broker.findOrder = async () => null;
  for (const name of WRITES) broker[name] = async () => { brokerWrites.push(name); return { id: 'x', stopOrderId: 's', takeProfitOrderId: 't' }; };
  await runtime.initializeAccount();
  state.openPositionSnapshot({ symbol: 'IBM', stopLevel: 241.84, takeProfitLevel: 281 });
});
after(() => { runtime.stopRuntime(); store.closeStorage(); });

async function annotate(input) {
  return JSON.parse(await agentContext.run({ role: 'trader', requestId: 'cycle', actorId: 'system' },
    () => traderTools.executeTraderTool('annotate_position', { symbol: 'IBM', thesis: 'test', ...input })));
}

/** A refusal queues nothing, reaches no broker write even after a sweep, and leaves the levels alone. */
async function assertNothingHappened() {
  assert.equal(actions.listOrders().length, 0, 'no order is queued');
  await executor.sweepOrders();
  assert.deepEqual(brokerWrites, [], 'no broker write');
  const snap = state.getPositionSnapshot('IBM');
  assert.equal(snap.stopLevel, 241.84, 'recorded stop unchanged');
  assert.equal(snap.takeProfitLevel, 281, 'recorded target unchanged');
}

test('a stop below the recorded stop is refused as stop_loosened', async () => {
  const r = await annotate({ stopLoss: 230 });
  assert.notEqual(r.ok, true);
  assert.equal(r.rule, 'stop_loosened', JSON.stringify(r));
  assert.equal(r.rejectedBy, 'guard');
  assert.equal(r.recordedStop, 241.84);
  await assertNothingHappened();
});

test('a target above the recorded target is refused as take_profit_loosened', async () => {
  const r = await annotate({ stopLoss: 245, takeProfit: 300 });
  assert.notEqual(r.ok, true);
  assert.equal(r.rule, 'take_profit_loosened', JSON.stringify(r));
  assert.equal(r.recordedTakeProfit, 281);
  await assertNothingHappened();
});

test('a stop at or above the current price is refused as already breached', async () => {
  const r = await annotate({ stopLoss: 265 });
  assert.notEqual(r.ok, true);
  assert.match(r.error, /already breached/, JSON.stringify(r));
  await assertNothingHappened();
});

test('with no market value the stop is refused for an unknown price', async () => {
  held = [{ symbol: 'IBM', qty: 39, avgCost: 253.78 }];
  const r = await annotate({ stopLoss: 245 });
  assert.notEqual(r.ok, true);
  assert.match(r.error, /Cannot determine a current price/, JSON.stringify(r));
  await assertNothingHappened();
});

test('a tighter stop below the price is accepted and queued', async () => {
  const r = await annotate({ stopLoss: 245 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.stopLoss, 245);
  const order = actions.getOrder(r.orderId);
  assert.ok(order, 'an order is queued');
  assert.equal(order.params.stopLoss, 245);
});

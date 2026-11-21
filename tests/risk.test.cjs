const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
Object.assign(process.env, { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-risk-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets' });
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access in risk test'); };
require('http').request = require('https').request = global.fetch = denyNetwork;
const yaml = require('js-yaml');
const loader = require('../src/policy/load');
const { RISK_PROFILES, riskProfileName } = require('../src/policy/riskProfiles');
const { assessEntryRisk, entryLimitPrice } = require('../src/strategy/riskBudget');
const { collectRiskInputs } = require('../src/strategy/riskData');
const { closeStorage } = require('../src/core/storage');
const base = loader.loadPolicy();
after(closeStorage);

function policy(risk = {}) { return { ...base, risk: { ...base.risk, targetVolatilityPct: null, ...risk } }; }
function bars(returns, start = '2026-01-01', price = 100) {
  const out = [{ t: start + 'T05:00:00Z', c: price, o: price, h: price + 1, l: price - 1, v: 100000 }];
  returns.forEach((r, i) => {
    price *= 1 + r;
    out.push({ t: new Date(Date.parse(start + 'T05:00:00Z') + (i + 1) * 86400000).toISOString(), c: price,
      o: price, h: price + 1, l: price - 1, v: 100000 });
  });
  return out;
}
const wave = Array.from({ length: 60 }, (_, i) => i % 2 ? 0.02 : -0.02);
function inputs(histories = {}) {
  return { histories, sectors: { AAPL: 'Technology', MSFT: 'Technology', HEDGE: 'Other' }, errors: {},
    asOf: Object.values(histories)[0]?.at(-1).t.slice(0, 10) ?? null };
}
function assess(overrides = {}) {
  return assessEntryRisk({ symbol: 'AAPL', price: 100, stopLoss: 95, takeProfit: 115,
    equity: 100000, buyingPower: 100000, positions: [], policy: policy(), inputs: inputs(), ...overrides });
}

test('legacy policy keeps the new preferences unconfigured; invalid values fail validation', () => {
  const old = structuredClone(base);
  for (const key of ['riskPerTradePct', 'targetVolatilityPct', 'minRewardRisk']) delete old.risk[key];
  const parsed = loader.parsePolicy(yaml.dump(old));
  assert.equal(parsed.ok, true);
  for (const key of ['riskPerTradePct', 'targetVolatilityPct', 'minRewardRisk']) assert.equal(parsed.policy.risk[key], null);
  for (const [key, values] of Object.entries({ riskPerTradePct: [-1, 0, 2.01, '0.5'], targetVolatilityPct: [0, 51, Infinity], minRewardRisk: [0, 21, NaN] })) {
    for (const value of values) {
      const invalid = structuredClone(base); invalid.risk[key] = value;
      assert.equal(loader.parsePolicy(yaml.dump(invalid)).ok, false, `${key}: ${value}`);
    }
  }
});

test('presets are explicit policy values and saved revisions retain their risk constraints', () => {
  for (const [name, values] of Object.entries(RISK_PROFILES)) {
    const before = loader.getPolicySnapshot();
    const saved = loader.saveStrategy({ ...before.policy, risk: { ...before.policy.risk, ...values } }, before.hash);
    assert.equal(saved.riskProfile, name);
    assert.notEqual(saved.hash, before.hash);
    assert.equal(loader.reloadPolicy().ok, true);
    assert.equal(riskProfileName(loader.getPolicy().risk), name);
  }
  const before = loader.getPolicySnapshot();
  const saved = loader.saveStrategy({ ...before.policy, risk: { ...before.policy.risk, riskPerTradePct: 0.7 } }, before.hash);
  assert.equal(saved.riskProfile, 'custom');
  assert.throws(() => loader.saveStrategy(before.policy, before.hash), /changed/);
  loader.useEphemeralPolicy(base);
});

test('wider stops buy fewer shares for the same planned loss; capital remains a separate cap', () => {
  const normal = assess(), wide = assess({ stopLoss: 90, takeProfit: 125 });
  assert.equal(normal.maxQty, 100); assert.equal(wide.maxQty, 50);
  assert.equal(normal.plannedLoss, 500); assert.equal(wide.plannedLoss, 500);
  const narrow = assess({ stopLoss: 99 });
  assert.equal(narrow.maxQty, 100); assert.equal(narrow.plannedLoss, 100);
  assert.equal(assess({ policy: policy({ riskPerTradePct: 0.25 }) }).maxQty, 50);
  assert.equal(assess({ qty: 101 }).allowed, false);
});

test('reward:risk is measured from the quote; sizing still uses the executable limit', () => {
  assert.equal(assess({ takeProfit: 110 }).allowed, true);
  // Without a quote the limit is all we know, and a planned 2:1 falls just short.
  const atLimit = assess({ price: entryLimitPrice(100, 100), takeProfit: 110 });
  assert.equal(atLimit.allowed, false);
  assert.equal(atLimit.violations[0].rule, 'reward_risk_too_low');
  assert.equal(atLimit.maxQty, 0);
  assert.ok(atLimit.rewardRisk < 2);
  // With the quote, the 0.2% limit buffer no longer eats the ratio...
  const quoted = assess({ price: entryLimitPrice(100, 100), quotePrice: 100, takeProfit: 110 });
  assert.equal(quoted.allowed, true);
  assert.ok(Math.abs(quoted.rewardRisk - 2) < 1e-9);
  // ...but planned loss is still charged at the limit.
  assert.equal(quoted.entryPrice, entryLimitPrice(100, 100));
  // A quote above the limit is ignored rather than trusted.
  assert.ok(assess({ price: 100, quotePrice: 101, takeProfit: 110 }).rewardRisk === 2);
});

test('portfolio volatility sizes volatile assets down and never fills a fractional share', () => {
  const high = inputs({ AAPL: bars(wave.map(r => r * 5)) });
  const low = inputs({ AAPL: bars(wave.map(r => r / 10)) });
  const constrained = policy({ targetVolatilityPct: 8 });
  const highPlan = assess({ policy: constrained, inputs: high });
  const lowPlan = assess({ policy: constrained, inputs: low });
  assert.ok(highPlan.maxQty < lowPlan.maxQty);
  assert.ok(highPlan.volatilityAfterPct <= 8);
  assert.ok(assess({ policy: constrained, inputs: high, qty: highPlan.maxQty + 1 }).violations.some(v => v.rule === 'portfolio_volatility'));
  assert.equal(assess({ equity: 100, buyingPower: 100 }).maxQty, 0);
});

test('covariance distinguishes diversification from another correlated holding', () => {
  const held = [{ symbol: 'MSFT', qty: 200, avgCost: 100, marketValue: 20000 }];
  const p = policy({ targetVolatilityPct: 8, maxSectorWeightPct: 100 });
  const same = assess({ policy: p, positions: held, inputs: inputs({ MSFT: bars(wave), AAPL: bars(wave) }) });
  const opposite = assess({ policy: p, positions: held, inputs: inputs({ MSFT: bars(wave), AAPL: bars(wave.map(r => -r)) }) });
  assert.ok(same.maxQty < opposite.maxQty);
  assert.ok(opposite.volatilityAfterPct < opposite.volatilityBeforePct);
});

test('an already over-target portfolio requires the actual hedge size, including smaller approvals', () => {
  const positions = [{ symbol: 'MSFT', qty: 400, avgCost: 100, marketValue: 40000 }];
  const p = policy({ targetVolatilityPct: 10, maxSectorWeightPct: 100 });
  const data = inputs({ MSFT: bars(wave), AAPL: bars(wave.map(r => -r)) });
  const plan = assess({ positions, policy: p, inputs: data });
  assert.equal(plan.allowed, true);
  assert.ok(plan.volatilityBeforePct > 10); assert.ok(plan.volatilityAfterPct < 10);
  const tooSmall = assess({ positions, policy: p, inputs: data, qty: 1 });
  assert.equal(tooSmall.allowed, false);
  assert.ok(tooSmall.violations.some(v => v.rule === 'portfolio_volatility'));
});

test('missing, stale, short, invalid and misaligned return histories cannot pass a volatility target', () => {
  const p = policy({ targetVolatilityPct: 12 });
  const good = bars(wave);
  const cases = [inputs(), inputs({ AAPL: good.slice(-30) }), { ...inputs({ AAPL: good }), errors: { AAPL: 'stale' } },
    { ...inputs({ AAPL: good }), histories: { AAPL: good.slice(0, -1) } },
    inputs({ AAPL: [...good, good.at(-1)] }),
    inputs({ AAPL: good.map((b, i) => i === 4 ? { ...b, c: 0 } : b) }),
    inputs({ AAPL: good.map((b, i) => i === 4 ? { ...b, c: 1e-310 } : b) }),
    { ...inputs({ AAPL: good }), histories: { AAPL: good.map((b, i) => i === 4 ? { ...b, t: 'invalid' } : b) } },
  ];
  for (const data of cases) {
    const plan = assess({ policy: p, inputs: data });
    assert.equal(plan.allowed, false); assert.equal(plan.maxQty, 0);
    assert.ok(plan.violations.some(v => v.rule === 'risk_data_unavailable'));
  }
  const shifted = bars(wave, '2026-03-01');
  const data = inputs({ AAPL: shifted, MSFT: good });
  assert.equal(assess({ policy: p, inputs: data, positions: [{ symbol: 'MSFT', qty: 1, marketValue: 100 }] }).allowed, false);
});

test('history after the decision session is excluded, and flat returns are valid zero volatility', () => {
  const history = bars(Array(60).fill(0));
  const data = inputs({ AAPL: history });
  const before = assess({ policy: policy({ targetVolatilityPct: 1 }), inputs: data });
  data.histories.AAPL = [...history, { ...history.at(-1), t: '2027-01-01T05:00:00Z', c: 99999 }];
  const after = assess({ policy: policy({ targetVolatilityPct: 1 }), inputs: data });
  assert.equal(before.volatilityAfterPct, 0); assert.equal(after.maxQty, before.maxQty);
  assert.equal(after.volatilityAfterPct, 0);
});

test('single-name, sector, gross exposure, cash and unknown classifications all constrain sizing', () => {
  const pos = { symbol: 'MSFT', qty: 295, marketValue: 29500 };
  assert.equal(assess({ positions: [pos] }).maxQty, 5);
  assert.equal(assess({ positions: [pos], inputs: { ...inputs(), sectors: {} } }).maxQty, 5);
  assert.equal(assess({ policy: policy({ maxSingleWeightPct: 2 }) }).maxQty, 20);
  assert.equal(assess({ buyingPower: 99 }).maxQty, 0);
  assert.equal(assess({ policy: policy({ maxGrossExposurePct: 0.3 }), positions: [pos] }).maxQty, 5);
  assert.equal(assess({ positions: [{ ...pos, marketValue: undefined }] }).violations[0].rule, 'risk_data_unavailable');
});

test('risk data is cached by completed session; stale failures recover without pinning a bad observation', async () => {
  const source = require('../src/collect/barSource'), calendar = require('../src/collect/marketCalendar');
  const sectors = require('../src/collect/sectorCache');
  const originalBars = source.collectBars, originalSession = calendar.lastCompletedSession, originalSectors = sectors.getSectors;
  let calls = 0, stale = true, session = '2026-03-02';
  const history = bars(wave);
  try {
    calendar.lastCompletedSession = async () => ({ date: session, close: '16:00' });
    sectors.getSectors = async () => ({ CACHE: 'Technology' });
    source.collectBars = async () => { calls++; return { value: history, stale, asOf: history.at(-1).t }; };
    const first = await collectRiskInputs(['CACHE'], base);
    assert.match(first.errors.CACHE, /Fresh daily/);
    stale = false;
    assert.ok((await collectRiskInputs(['CACHE'], base)).histories.CACHE);
    await collectRiskInputs(['CACHE'], base); assert.equal(calls, 2);
    session = '2026-03-03';
    assert.match((await collectRiskInputs(['CACHE'], base)).errors.CACHE, /does not reach/);
    assert.equal(calls, 3);
  } finally { source.collectBars = originalBars; calendar.lastCompletedSession = originalSession; sectors.getSectors = originalSectors; }
});

test('watchlist ranking prefers the candidate that fits the current portfolio', async () => {
  const { riskAwareWatchlistScan } = require('../src/strategy/entryPlanning');
  const { recordTick } = require('../src/features/lastTick');
  const riskData = require('../src/strategy/riskData'), { broker } = require('../src/broker');
  const original = riskData.collectRiskInputs;
  const p = policy({ targetVolatilityPct: 5, maxSectorWeightPct: 100 });
  const row = symbol => ({ symbol, price: 100, stale: false, staleReason: null, atr: 2, rsi: 60,
    emaFast: 101, emaSlow: 99, emaCrossedUp: false, signals: [{ name: 'trend', score: 0.6 }], signalSummary: 'trend',
    meanReversionSignals: [], meanReversionSummary: 'none', reversal: { chasing: false, sizeBucket: 'large', oneMonthReturnPct: 1 } });
  try {
    loader.useEphemeralPolicy(p);
    broker.getAccountInfo = async () => ({ equity: 100000, cash: 60000, buyingPower: 60000 });
    broker.getPositions = async () => [{ symbol: 'MSFT', qty: 150, marketValue: 15000 }];
    riskData.collectRiskInputs = async () => inputs({ MSFT: bars(wave), AAPL: bars(wave), HEDGE: bars(wave.map(r => -r)) });
    recordTick({ tickAt: new Date().toISOString(), positions: {}, watchlist: { AAPL: row('AAPL'), HEDGE: row('HEDGE') } });
    const scan = await riskAwareWatchlistScan();
    assert.equal(scan.rows[0].symbol, 'HEDGE');
    assert.ok(scan.rows[0].riskAdjustedScore > scan.rows[1].riskAdjustedScore);
    riskData.collectRiskInputs = async () => { throw new Error('portfolio feed unavailable'); };
    const failed = await riskAwareWatchlistScan();
    assert.match(failed.riskError, /unavailable/);
    assert.ok(failed.rows.every(row => row.riskFit === null && row.riskAdjustedScore === null));
  } finally { riskData.collectRiskInputs = original; loader.useEphemeralPolicy(base); }
});

test('historical simulation shares risk sizing and discloses unsupported targetless reward:risk', async () => {
  const source = require('../src/backtest/barCache');
  const original = source.getHistoricalBars;
  const history = bars(Array.from({ length: 100 }, (_, i) => i % 2 ? 0.0005 : -0.0003));
  const { runBacktest } = require('../src/backtest/engine');
  try {
    source.getHistoricalBars = async () => history;
    const p = policy({ riskPerTradePct: 0.1, targetVolatilityPct: 12 });
    p.strategy = { ...p.strategy, watchlist: ['AAPL'], compositeMin: -1 };
    const config = { policy: p, exitMode: 'stop_only', start: '2026-01-01', end: '2026-04-30',
      slippagePct: 0, initialEquity: 100000, takeProfitRMult: 2 };
    const result = await runBacktest(config);
    assert.ok(result.trades.length > 0);
    assert.ok(result.trades.every(t => t.qty <= 25), 'a $100 planned loss budget sizes a $4 stop to at most 25 shares');
    assert.ok(result.caveats.some(c => /do not validate that threshold/.test(c)));
    const targetResult = await runBacktest({ ...config, exitMode: 'stop_takeprofit' });
    assert.ok(targetResult.trades.length > 0);
    assert.ok(!targetResult.caveats.some(c => /do not validate that threshold/.test(c)));
    // The trailing mode runs the live trail rule: with a tight trail it stops out sooner.
    const loose = await runBacktest({ ...config, exitMode: 'stop_trailing' });
    const tight = await runBacktest({ ...config, exitMode: 'stop_trailing', policy: { ...p, risk: { ...p.risk, trailingStopAtrMult: 0.5 } } });
    assert.ok(loose.trades.length > 0 && tight.trades.length > 0);
    assert.ok(tight.trades.length >= loose.trades.length, 'a tighter trail never holds longer');
  } finally { source.getHistoricalBars = original; }
});

test('historical simulation: trades are pinned for every exit mode (stop, take-profit, trailing, AI exit, end of data)', async () => {
  const source = require('../src/backtest/barCache');
  const original = source.getHistoricalBars;
  const { runBacktest } = require('../src/backtest/engine');
  // Rise, sharp drop, rise again, slow fade: every exit reason shows up somewhere below.
  const history = bars(Array.from({ length: 90 }, (_, i) => i < 40 ? 0.01 : i < 50 ? -0.03 : i < 70 ? 0.015 : -0.004));
  const p = policy();
  p.strategy = { ...p.strategy, watchlist: ['AAPL'], compositeMin: -1 };
  const config = { policy: p, exitMode: 'stop_only', start: '2026-01-01', end: '2026-04-30',
    slippagePct: 0.001, initialEquity: 100000, takeProfitRMult: 2 };
  // A fake model: enter on every 6th day (stop 1, no target), exit three days later.
  let calls = 0;
  const provider = { chat: async () => {
    calls++;
    const decisions = calls % 6 === 1 ? [{ symbol: 'AAPL', action: 'enter', stopLoss: 1, reason: 'test entry' }]
      : calls % 6 === 4 ? [{ symbol: 'AAPL', action: 'exit', reason: 'test exit' }] : [];
    return { content: [{ type: 'tool_use', id: 't' + calls, name: 'submit_decisions', input: { decisions } }] };
  } };
  const expected = {
    stop_only: [
      {symbol: 'AAPL', entryAt: '2026-02-20', exitAt: '2026-04-01', entryPrice: 109.90219628456242, exitPrice: 137.03154963052202, qty: 67, intendedStop: 106.0346643430147, atrAtEntry: 3.5766904474007704, grossPnL: 1817.6666741792933, returnPct: 24.684996536115964, holdingDays: 40, exitReason: 'end_of_data'},
    ],
    stop_takeprofit: [
      {symbol: 'AAPL', entryAt: '2026-02-20', exitAt: '2026-03-03', entryPrice: 109.90219628456242, exitPrice: 129.20051564041256, qty: 67, intendedStop: 106.0346643430147, atrAtEntry: 3.5766904474007704, grossPnL: 1292.9873968419593, returnPct: 17.559539307005558, holdingDays: 11, exitReason: 'take_profit'},
      {symbol: 'AAPL', entryAt: '2026-03-13', exitAt: '2026-03-23', entryPrice: 147.4302340035227, exitPrice: 141.35505692863484, qty: 68, intendedStop: 141.62931416925915, atrAtEntry: 3.122567339301283, grossPnL: -413.11204109237553, returnPct: -4.120713173895331, holdingDays: 10, exitReason: 'stop'},
      {symbol: 'AAPL', entryAt: '2026-03-23', exitAt: '2026-03-31', entryPrice: 141.63805003559906, exitPrice: 136.8945180808915, qty: 70, intendedStop: 136.9947836930127, atrAtEntry: 2.535014520018217, grossPnL: -332.04723682953045, returnPct: -3.3490520051040993, holdingDays: 8, exitReason: 'stop'},
      {symbol: 'AAPL', entryAt: '2026-03-31', exitAt: '2026-04-01', entryPrice: 137.16858118015253, exitPrice: 137.03154963052202, qty: 73, intendedStop: 132.99042705563235, atrAtEntry: 2.295725041722988, grossPnL: -10.003303123026996, returnPct: -0.0999000999000888, holdingDays: 1, exitReason: 'end_of_data'},
    ],
    stop_trailing: [
      {symbol: 'AAPL', entryAt: '2026-02-20', exitAt: '2026-03-20', entryPrice: 109.90219628456242, exitPrice: 143.06497871033943, qty: 67, intendedStop: 143.53, atrAtEntry: 3.5766904474007704, grossPnL: 2221.9064225270595, returnPct: 30.174813194734373, holdingDays: 28, exitReason: 'stop'},
      {symbol: 'AAPL', entryAt: '2026-03-20', exitAt: '2026-03-27', entryPrice: 143.35139508413388, exitPrice: 139.10690995253418, qty: 71, intendedStop: 139.35, atrAtEntry: 2.668220228916699, grossPnL: -301.35844434357887, returnPct: -2.960895587453883, holdingDays: 7, exitReason: 'stop'},
      {symbol: 'AAPL', entryAt: '2026-03-27', exitAt: '2026-04-01', entryPrice: 139.38540226475146, exitPrice: 137.03154963052202, qty: 72, intendedStop: 135.5, atrAtEntry: 2.3977652464140013, grossPnL: -169.4773896645197, returnPct: -1.6887368375624334, holdingDays: 5, exitReason: 'end_of_data'},
    ],
    ai: [
      {symbol: 'AAPL', entryAt: '2026-02-13', exitAt: '2026-02-16', entryPrice: 136.02045760554887, exitPrice: 123.89416274238248, qty: 3, intendedStop: 1, atrAtEntry: 2.7392873850408135, grossPnL: -36.37888458949918, returnPct: -8.915052247752259, holdingDays: 3, exitReason: 'ai_exit'},
      {symbol: 'AAPL', entryAt: '2026-02-19', exitAt: '2026-02-22', entryPrice: 113.30123328305405, exitPrice: 112.99776840868735, qty: 4, intendedStop: 1, atrAtEntry: 3.5056157746683563, grossPnL: -1.2138594974667853, returnPct: -0.2678389860140068, holdingDays: 3, exitReason: 'ai_exit'},
      {symbol: 'AAPL', entryAt: '2026-03-15', exitAt: '2026-03-18', entryPrice: 146.2531510152386, exitPrice: 144.21640246764105, qty: 3, intendedStop: 1, atrAtEntry: 2.9679279609281473, grossPnL: -6.11024564279262, returnPct: -1.3926185750249747, holdingDays: 3, exitReason: 'ai_exit'},
      {symbol: 'AAPL', entryAt: '2026-03-21', exitAt: '2026-03-24', entryPrice: 142.77798950379736, exitPrice: 140.7896367009203, qty: 3, intendedStop: 1, atrAtEntry: 2.6204902125655063, grossPnL: -5.965058408631137, returnPct: -1.3926185750249431, holdingDays: 3, exitReason: 'ai_exit'},
      {symbol: 'AAPL', entryAt: '2026-03-27', exitAt: '2026-03-30', entryPrice: 139.38540226475146, exitPrice: 137.44429526193926, qty: 3, intendedStop: 1, atrAtEntry: 2.3977652464140013, grossPnL: -5.823321008436608, returnPct: -1.3926185750249689, holdingDays: 3, exitReason: 'ai_exit'},
    ],
  };
  try {
    source.getHistoricalBars = async () => history;
    for (const mode of ['stop_only', 'stop_takeprofit', 'stop_trailing']) {
      assert.deepEqual((await runBacktest({ ...config, exitMode: mode })).trades, expected[mode], mode);
    }
    const ai = await runBacktest({ ...config, ai: { aiConfig: { model: 'pinned-fake', maxTokensPerTurn: 1000 }, provider } });
    assert.deepEqual(ai.trades, expected.ai, 'ai');
  } finally { source.getHistoricalBars = original; }
});

test('live planning and execution enforce the same risk constraints and record the action assessment', async () => {
  const orders = require('../src/strategy/orderManager'), riskData = require('../src/strategy/riskData');
  const prices = require('../src/collect/priceSource'), source = require('../src/collect/barSource');
  const fundamentals = require('../src/collect/fundamentals'), regime = require('../src/macro/regime');
  const { broker } = require('../src/broker'), state = require('../src/state/state');
  const { entryPlan } = require('../src/strategy/entryPlanning');
  const originals = [prices.collectPrices, source.collectBars, fundamentals.getFundamentals, regime.getRegime, riskData.collectRiskInputs];
  const p = policy({ targetVolatilityPct: 12, earningsBlackoutDays: 0 });
  const history = bars(wave.map(r => r / 5));
  const signal = { symbol: 'AAPL', signal: 'buy', price: 100, stopLoss: 95, takeProfit: 115, atr: 2, reason: 'Supported test setup' };
  try {
    loader.useEphemeralPolicy(p);
    state.updateState({ paused: false, dailyLossHalted: false, startOfDayEquity: 100000, accountId: 'alpaca:paper:test', positionSnapshots: {} });
    broker.marketSession = async () => 'regular';
    broker.getAccountInfo = async () => ({ equity: 100000, buyingPower: 100000, cash: 100000 });
    broker.getPositions = async () => [];
    broker.getOpenOrders = async () => [];
    prices.collectPrices = async () => new Map([['AAPL', { value: 100, stale: false }]]);
    // Strong trend for the independent signal gate; risk uses daily return history below.
    source.collectBars = async () => ({ value: Array.from({ length: 200 }, (_, i) => ({ t: history.at(-1).t, o: 20 + i * .4, h: 21 + i * .4, l: 19 + i * .4, c: 20.5 + i * .4, v: 100000 + i * 1000 })), stale: false });
    fundamentals.getFundamentals = async () => ({ calendar: { nextEarningsAt: null, daysUntil: null } });
    regime.getRegime = async () => ({ regime: 'expansion', confidence: 'high' });
    riskData.collectRiskInputs = async () => inputs({ AAPL: history });
    const plan = await entryPlan(signal);
    assert.equal(plan.allowed, true); assert.equal(plan.maxQty, 96);
    const validated = await orders.validateEntry(signal, plan.maxQty);
    assert.equal(validated.riskAssessment.allowed, true);
    assert.equal(validated.riskAssessment.plannedLoss, plan.plannedLoss);
    await assert.rejects(() => orders.validateEntry(signal, plan.maxQty + 1), e => e.rule === 'risk_per_trade');
    await assert.rejects(() => orders.validateEntry({ ...signal, takeProfit: 109 }, 1), e => e.rule === 'reward_risk_too_low');
    const queued = await orders.enterPosition(signal, plan.maxQty);
    assert.equal(require('../src/core/orders').getOrder(queued.orderId).params.riskAssessment.plannedLoss, plan.plannedLoss);
    const held = [{ symbol: 'MSFT', qty: 400, marketValue: 40000 }];
    broker.getPositions = async () => held;
    loader.useEphemeralPolicy(policy({ riskPerTradePct: 1, targetVolatilityPct: 10, maxSectorWeightPct: 100, earningsBlackoutDays: 0 }));
    riskData.collectRiskInputs = async () => inputs({ MSFT: bars(wave), AAPL: bars(wave.map(r => -r)) });
    assert.equal((await orders.validateEntry(signal, 99)).riskAssessment.allowed, true);
    await assert.rejects(() => orders.validateEntry(signal, 99, 1), e => e.rule === 'portfolio_volatility');
    riskData.collectRiskInputs = async () => inputs();
    await assert.rejects(() => orders.validateEntry(signal, 1), e => e.rule === 'risk_data_unavailable');
  } finally {
    [prices.collectPrices, source.collectBars, fundamentals.getFundamentals, regime.getRegime, riskData.collectRiskInputs] = originals;
    loader.useEphemeralPolicy(base);
  }
});

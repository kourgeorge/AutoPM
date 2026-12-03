const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-signals-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access in signal test'); };
require('node:http').request = denyNetwork;
require('node:https').request = denyNetwork;
global.fetch = denyNetwork;
const from = name => require(root + '/src/' + name);
from('core/storage').useEphemeralStorage();
const policy = from('policy/load').getPolicy();
const registry = from('signals/registry');
const { Signal, SignalContext } = from('signals/signal');
const { SandboxedSignal } = from('signals/sandboxed');
const { checkSignal, syntheticBars } = from('signals/testkit');
const { computeSignals, signalTally } = from('strategy/signals');
const { computeMeanReversionSignals } = from('strategy/meanReversion');
const { crossSectionalComposite } = from('signals/builtin/crossSectional');

// Every registered signal gets the shared rules — a new signal is tested by being registered.
for (const signal of registry.BUILT_IN_SIGNALS) {
  test(`signal rules: ${signal.name}`, () => {
    const { failures } = checkSignal(signal, policy);
    assert.deepEqual(failures, []);
  });
}

test('signal ids and names are unique', () => {
  const ids = registry.BUILT_IN_SIGNALS.map(s => s.id), names = registry.BUILT_IN_SIGNALS.map(s => s.name);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(names).size, names.length);
});

// The classes replaced hand-written functions; on 124 real windows they must say exactly the same.
test('signals give the same scores and wording as before they were classes', () => {
  const dir = path.join(__dirname, 'fixtures', 'signals');
  const bars = JSON.parse(fs.readFileSync(path.join(dir, 'bars.json'), 'utf8'));
  const expected = JSON.parse(fs.readFileSync(path.join(dir, 'expected.json'), 'utf8'));
  for (const k of ['emaFast', 'emaSlow', 'rsiPeriod']) assert.equal(policy.strategy[k], expected.policy[k], `fixture was recorded with ${k}=${expected.policy[k]}`);
  for (const c of expected.cases) {
    const w = bars[c.symbol].slice(Math.max(0, c.end - 60), c.end);
    const trend = computeSignals(w, policy);
    assert.deepEqual(trend, c.trend, `${c.symbol} @${c.end} trend`);
    assert.deepEqual(computeMeanReversionSignals(w, policy), c.meanReversion, `${c.symbol} @${c.end} mean reversion`);
    assert.equal(signalTally(trend).composite, c.trendComposite);
  }
  const xs = [...crossSectionalComposite(Object.keys(bars).map(s => ({ symbol: s, bars: bars[s].slice(-60) })))];
  assert.deepEqual(xs, expected.crossSectional);
});

test('a new signal needs only its own arithmetic', () => {
  class GapUp extends Signal {
    id = 'gap-up'; name = 'Gap Up'; family = 'trend'; minBars = 2;
    description = "Today's open against yesterday's high.";
    compute({ bars, last }) { const gap = last.o / bars[bars.length - 2].h - 1; return { score: gap * 50, detail: `gap ${(gap * 100).toFixed(1)}%` }; }
  }
  const s = new GapUp();
  assert.deepEqual(checkSignal(s, policy).failures, []);
  assert.deepEqual(s.score(syntheticBars(1, 3), policy), { name: 'Gap Up', score: 0, detail: 'insufficient data' });
  const big = syntheticBars(5, 4); big[4] = { ...big[4], o: big[3].h * 1.1 };
  assert.equal(s.score(big, policy).score, 1, 'clamped to +1');
});

test('the rules catch a broken signal', () => {
  class Broken extends Signal {
    id = 'Broken Signal'; name = 'Broken'; family = 'trend'; minBars = 0; description = 'x';
    calls = 0;
    compute({ bars }) { bars.pop?.(); this.calls++; return { score: this.calls % 2 ? 0.5 : -0.5, detail: 'flips' }; }
  }
  const failures = checkSignal(new Broken(), policy).failures.join('\n');
  assert.match(failures, /well described/);
  assert.match(failures, /repeatable/);
});

test('a built-in that throws reports a neutral reading instead of breaking the tick', () => {
  class Throws extends Signal {
    id = 'throws'; name = 'Throws'; family = 'trend'; minBars = 0; description = 'Always throws, for the test.';
    compute() { throw new Error('boom'); }
  }
  assert.deepEqual(new Throws().score(syntheticBars(30, 5), policy), { name: 'Throws', score: 0, detail: 'could not score: boom' });
});

test('a model-written signal is a Signal: sandboxed, and silent instead of neutral when it fails', () => {
  const good = new SandboxedSignal('sig-1', 'Last Move', 'function signal(o,h,l,c){ return (c[c.length-1]/c[c.length-2]-1)*20 }', 'One-day move.');
  assert.equal(good.name, 'Learned: Last Move');
  assert.deepEqual(checkSignal(good, policy).failures, []);
  const bad = new SandboxedSignal('sig-2', 'Bad', 'function signal(){ throw new Error("no") }', 'Fails.');
  assert.equal(bad.score(syntheticBars(40, 6), policy), null);
});

test('indicators are computed once per stock and shared by every signal', () => {
  const ctx = new SignalContext(syntheticBars(60, 7), policy);
  assert.equal(ctx.rsi(14), ctx.rsi(14));
  assert.equal(ctx.ema(21), ctx.ema(21));
});

test('promoted learned signals join the trend family and its composite', () => {
  const storage = from('core/storage');
  storage.saveValue('learningLive', { at: '', weights: {}, active: [{ id: 'sig-x', name: 'Always Up', code: 'function signal(){ return 1 }', scale: { median: 0.5, spread: 0.5 } }] });
  try {
    const trend = computeSignals(syntheticBars(60, 8), policy);
    assert.equal(trend.at(-1).name, 'Learned: Always Up');
    // Centred with its saved median and spread: (1 - 0.5) / (3 x 0.5).
    assert.ok(Math.abs(trend.at(-1).score - 1 / 3) < 0.01, String(trend.at(-1).score));
    assert.equal(registry.signalsIn('trend', { learned: false }).length, 5);
    // The same signal saved before scales existed: its median (1) is not near 0, so it is left out.
    storage.saveValue('learningLive', { at: '', weights: {}, active: [{ id: 'sig-x-old', name: 'Always Up', code: 'function signal(){ return 1 }' }] });
    assert.ok(!computeSignals(syntheticBars(60, 8), policy).some(s => s.name === 'Learned: Always Up'));
  } finally { storage.deleteValue('learningLive'); }
});

test('signalTally, compositeWith and passShare share one weighted-composite rule', () => {
  const storage = from('core/storage');
  const evaluate = from('learning/evaluate');
  const { weightedComposite } = from('strategy/signals');
  const bars = syntheticBars(80, 3);
  const scored = computeSignals(bars, policy);
  assert.ok(scored.length >= 3, 'enough signals scored to weigh');
  const names = scored.map(s => s.name);
  // passShare sees one stock-day with an extra signal that gave no score (null).
  const sc = { names: [...names, 'No Score'], points: [{ date: '2026-01-02', daily: true, up: null, scores: [...scored.map(s => s.score), null], fwd: [0] }] };
  const cases = {
    mixed: Object.fromEntries(names.map((n, i) => [n, i + 0.5])),
    allZero: Object.fromEntries(names.map(n => [n, 0])),
    invalid: Object.fromEntries(names.map((n, i) => [n, i === 0 ? -2 : i === 1 ? 'x' : 0])),
    empty: {},
  };
  try {
    for (const [label, weights] of Object.entries(cases)) {
      storage.saveValue('learningLive', { at: '', weights, active: [] });
      const live = signalTally(computeSignals(bars, policy)).composite;
      const backtest = registry.compositeWith('trend', bars, policy, { weights, learned: [] });
      assert.equal(backtest, live, `${label}: backtest equals live`);
      assert.equal(evaluate.passShare(sc, weights, live), 1, `${label}: passShare composite reaches ${live}`);
      assert.equal(evaluate.passShare(sc, weights, live + 0.0005), 0, `${label}: and not above it`);
    }
  } finally { storage.deleteValue('learningLive'); }
  // All weights zero: plain mean. No scores: null.
  assert.equal(weightedComposite([0.2, 0.4], [0, 0]), 0.3);
  assert.equal(weightedComposite([0.2, 0.4], [1, 3]), 0.35);
  assert.equal(weightedComposite([], []), null);
  assert.equal(signalTally([]).composite, null);
  assert.equal(evaluate.passShare({ names: ['A'], points: [{ date: 'd', daily: true, up: null, scores: [null], fwd: [0] }] }, {}, 0), null);
});

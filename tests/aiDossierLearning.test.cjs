const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-ai-dossier-learning-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const from = name => require(root + '/src/' + name);
const storage = from('core/storage');
storage.useEphemeralStorage();
const policy = from('policy/load').getPolicy();
const registry = from('signals/registry');
const { computeSignals, signalTally, signalSummary } = from('strategy/signals');
const { buildDailyDossier, describeSignalSetup } = from('backtest/aiDossier');

function bars(n) {
  const out = []; let price = 100;
  for (let i = 0; i < n; i++) {
    price *= 1 + (i % 2 ? 0.0005 : -0.0003);
    out.push({ t: new Date(Date.parse('2026-01-01T05:00:00Z') + i * 86400000).toISOString(), o: price, h: price + 1, l: price - 1, c: price, v: 100000 });
  }
  return out;
}

const LEARNED = { id: 'sig-up', name: 'Always Up', code: 'function signal(){ return 1 }', scale: { median: 0.25, spread: 0.25 } };

function dossier(window, setup) {
  return buildDailyDossier({
    date: '2026-03-20', equity: 100000, cash: 50000, maxPositions: 5, dayLossState: 'ok', policy,
    positions: [{ symbol: 'MSFT', entryPrice: 99, entryAt: '2026-03-01', stop: 95, takeProfit: null, windowBars: window }],
    candidates: [{ symbol: 'AAPL', windowBars: window }],
    ...(setup ? { setup } : {}),
  });
}
const scores = d => [...d.positions, ...d.candidates].map(x => ({ signals: x.signals, signalSummary: x.signalSummary, composite: x.composite }));

test('AI dossier: LEARNING_OFF scores the same as before anything was saved; the live set is only used when asked', () => {
  const window = bars(80);
  const before = dossier(window);
  // Nothing saved: the dossier matches the live scoring helpers exactly.
  const liveSignals = computeSignals(window, policy);
  assert.equal(before.candidates[0].composite, signalTally(liveSignals).composite);
  assert.equal(before.candidates[0].signalSummary, signalSummary(liveSignals));

  const weights = Object.fromEntries(registry.BUILT_IN_SIGNALS.map(s => [s.name, 0]));
  weights['Learned: Always Up'] = 1;
  storage.saveValue('learningWeights', weights);
  storage.saveValue('learningLive', { at: '2026-02-10T00:00:00Z', weights, active: [LEARNED] });
  try {
    const off = dossier(window, registry.LEARNING_OFF);
    assert.deepEqual(scores(off), scores(before), 'off ignores the saved learningWeights and learned signals');

    const on = dossier(window, registry.liveSignalSetup());
    assert.equal(on.candidates[0].composite, 1, 'the learned set is used when the run asks for it');
    assert.ok(on.candidates[0].signals.some(s => s.name === 'Learned: Always Up'));
    assert.deepEqual(scores(dossier(window)), scores(on), 'no setup given = the live set, as before');

    assert.match(describeSignalSetup(registry.LEARNING_OFF), /learning off/);
    assert.match(describeSignalSetup(registry.liveSignalSetup()), /Always Up/);
  } finally {
    storage.deleteValue('learningLive');
    storage.deleteValue('learningWeights');
  }
});

test('AI-mode backtest: a LEARNING_OFF run gives the same dossier scores as before anything was saved', async () => {
  const barCache = from('backtest/barCache');
  const aiDossier = from('backtest/aiDossier');
  const { runBacktest } = from('backtest/engine');
  const { config: appConfig } = from('core/config');
  const originalBars = barCache.getHistoricalBars;
  const originalBuild = aiDossier.buildDailyDossier;
  const history = bars(120);
  barCache.getHistoricalBars = async () => history;
  let seen = [];
  aiDossier.buildDailyDossier = params => { const d = originalBuild(params); seen.push({ date: d.date, scores: scores(d) }); return d; };
  let modelCalls = 0;
  const provider = { chat: async () => { modelCalls++; return { content: [{ type: 'tool_use', id: 't', name: 'decide', input: { decisions: [] } }] }; } };
  const p = { ...policy, risk: { ...policy.risk, targetVolatilityPct: null }, strategy: { ...policy.strategy, watchlist: ['AAPL'] } };
  const run = learning => runBacktest({ policy: p, exitMode: 'stop_only', start: '2026-03-01', end: '2026-03-20', slippagePct: 0, initialEquity: 100000, takeProfitRMult: 2,
    ai: { aiConfig: appConfig.ai, provider }, ...(learning ? { learning } : {}) });
  const runSeen = async learning => { seen = []; await run(learning); return seen; };
  try {
    const before = await runSeen(registry.LEARNING_OFF);
    assert.ok(before.length > 0 && before.some(d => d.scores.length > 0), 'the AI saw dossiers');
    const callsBefore = modelCalls;
    assert.ok(callsBefore > 0);

    const weights = Object.fromEntries(registry.BUILT_IN_SIGNALS.map(s => [s.name, 0]));
    weights['Learned: Always Up'] = 1;
    storage.saveValue('learningWeights', weights);
    storage.saveValue('learningLive', { at: '2026-02-10T00:00:00Z', weights, active: [LEARNED] });

    assert.deepEqual(await runSeen(registry.LEARNING_OFF), before, 'off ignores the saved learned set');
    assert.equal(modelCalls, callsBefore, 'same input, so the cached answers are reused');

    const on = await runSeen(registry.liveSignalSetup());
    assert.notDeepEqual(on, before, 'the learned set changes the dossier scores');
    assert.ok(modelCalls > callsBefore, 'a different set gives different input, so no cached answer is reused');
  } finally {
    barCache.getHistoricalBars = originalBars;
    aiDossier.buildDailyDossier = originalBuild;
    storage.deleteValue('learningLive');
    storage.deleteValue('learningWeights');
  }
});

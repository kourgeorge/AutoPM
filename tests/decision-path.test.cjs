const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
Object.assign(process.env, { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-decision-path-')), AI_PROVIDER: 'ollama', AI_API_KEY: 'test', HEADLESS: '1', BROKER: 'alpaca' });
require('ts-node/register');
const { config } = require('../src/core/config'); config.api.port = 0;
const { HeadlessUI } = require('../src/ui/headless');
const { startApiServer } = require('../src/server/api');
const storage = require('../src/core/storage');
const policy = require('../src/policy/load');
const state = require('../src/state/state');
const regime = require('../src/macro/regime');
const collector = require('../src/collect/barSource'), yahoo = require('../src/collect/yahoo'), fundamentals = require('../src/collect/fundamentals');
const { recordTick, resetLastTick } = require('../src/features/lastTick');

// T-142: the dashboard shows step by step how the signals lead to each buy or skip.
const nativeFetch = global.fetch;
global.fetch = (...args) => { if (!String(args[0]).startsWith('http://127.0.0.1:')) throw new Error('External network disabled'); return nativeFetch(...args); };
const originals = [collector.collectBars, yahoo.getAnalystRaw, fundamentals.getFundamentals, regime.getCachedRegime];
let server, base;

// The web page's pure text helpers, run exactly as written in web/watchlist.js.
const source = fs.readFileSync(path.join(__dirname, '../web/watchlist.js'), 'utf8');
const block = source.slice(source.indexOf('// BEGIN decision-path helpers'), source.indexOf('// END decision-path helpers'));
const web = vm.runInNewContext(block + '\n;({ decisionStepLines, scoreTip, meetsMark, howSignalsSteps })', {});

const now = Date.now();
const signals = [
  { name: 'EMA Momentum', score: 0.8, detail: 'fast above slow' },
  { name: 'Trend Strength', score: 0.5, detail: 'ADX 28' },
  { name: 'Breakout', score: -0.2, detail: 'below 20-day high' },
  { name: 'MACD', score: 0.4, detail: 'histogram rising' },
  { name: 'Volume', score: 0.1, detail: '1.1x average' },
];
const weights = { 'EMA Momentum': 0.5, 'Trend Strength': 2, Breakout: 1, MACD: 1.5, Volume: 1 };
const reversal = { oneMonthReturnPct: 4.2, sizeBucket: 'large', marketCap: 50e9, chaseThresholdPct: 12, score: -0.18, chasing: false, detail: '+4.2% over 21 bars' };
const row = (symbol, extra = {}) => ({ symbol, price: 100, stale: false, staleReason: null, emaFast: 99, emaSlow: 95, emaCrossedUp: false, rsi: 61, atr: 2,
  dayChangePct: 0.5, signals, signalSummary: 'x', reversal, ...extra });
const weak = signals.map(s => ({ ...s, score: s.score - 0.5 }));
const longReason = 'skip: reward:risk is 1.6 against the 2.0 minimum and earnings are in 3 days, so I am not buying FIXT now. ' + 'Every word of this reason is kept. '.repeat(30);

before(async () => {
  policy.loadPolicy(); state.updateState({ accountId: 'alpaca:paper:test' });
  storage.saveValue('learningLive', { at: 'x', weights, active: [] });
  collector.collectBars = async () => ({ value: [], source: 'alpaca', stale: false, fetchedAt: new Date().toISOString(), asOf: null });
  yahoo.getAnalystRaw = async () => { throw new Error('off'); };
  fundamentals.getFundamentals = async () => { throw new Error('off'); };
  regime.getCachedRegime = () => ({ regime: 'expansion' });
  recordTick({ positions: {}, orders: [], account: { equity: 100000 }, portfolio: {}, session: 'open', tickAt: new Date().toISOString(),
    watchlist: { FIXT: row('FIXT'), NODEC: row('NODEC'), WEAK: row('WEAK', { signals: weak }) } });
  const at = new Date(now - 5 * 60_000).toISOString();
  storage.appendRecord('journal', `skip:FIXT:${at}`, at, { id: `skip:FIXT:${at}`, at, kind: 'skip', symbol: 'FIXT', actor: 'trader', rationale: longReason,
    reviewDecision: 'skip', requestId: 'req-fixt', intendedPrice: 100, triggerEventId: null, executed: false, qty: null, price: null, policyVersion: 1,
    entryPlan: { evidenceId: 'plan-1', allowed: false, maxQty: 0, rewardRisk: 1.6, refusals: ['reward_risk_too_low'] } });
  // A later machine record (the guard's trailing stop) must not hide the trader's skip in step 6.
  const adjAt = new Date(now - 60_000).toISOString();
  storage.appendRecord('journal', `adjustment:FIXT:${adjAt}`, adjAt, { id: `adjustment:FIXT:${adjAt}`, at: adjAt, kind: 'adjustment', symbol: 'FIXT', actor: 'guard',
    rationale: 'Trailing stop raised from $90 to $95.', triggerEventId: null, executed: true, qty: null, price: null, policyVersion: 1 });
  storage.saveRecord('tool-calls', 'req-fixt:1:0', { name: 'get_watchlist_scan', role: 'trader', requestId: 'req-fixt', kind: 'read', input: {},
    startedAt: new Date(now - 8 * 60_000).toISOString(), result: JSON.stringify({ rows: [{ symbol: 'FIXT', composite: 0.3, riskFit: { allowed: true, maxQty: 40 } }] }) });
  storage.saveRecord('tool-calls', 'req-fixt:2:0', { name: 'get_entry_plan', role: 'trader', requestId: 'req-fixt', kind: 'read', input: { symbol: 'FIXT' },
    startedAt: new Date(now - 6 * 60_000).toISOString(), result: JSON.stringify({ symbol: 'FIXT', allowed: false, maxQty: 0, rewardRisk: 1.6, violations: [{ rule: 'reward_risk_too_low', message: 'low' }] }) });
  server = startApiServer({ ui: new HeadlessUI(), trader: { status: { paused: false } }, serveWeb: false });
  await new Promise(resolve => setTimeout(resolve, 30));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  [collector.collectBars, yahoo.getAnalystRaw, fundamentals.getFundamentals, regime.getCachedRegime] = originals;
  await server?.close(); resetLastTick(); storage.closeStorage();
});
const get = async route => (await fetch(base + route)).json();

test('(a) the ticker API gives each signal its score, weight and share of the Score, today\'s minimum with its regime, and each check', async () => {
  const m = await get('/api/ticker-metrics?symbol=FIXT');
  const dp = m.decisionPath, b = dp.breakdown;
  assert.equal(b.regime, 'expansion');
  assert.equal(b.compositeMin, policy.getPolicy().regime.expansion.compositeMin);
  assert.match(b.minimumLabel, /expansion/);
  assert.deepEqual(b.signals.map(s => [s.name, s.score, s.weight]), signals.map(s => [s.name, s.score, weights[s.name]]));
  const total = Object.values(weights).reduce((t, w) => t + w, 0);
  for (const s of b.signals) assert.ok(Math.abs(s.contribution - s.score * s.weight / total) < 0.001);
  const sum = b.signals.reduce((t, s) => t + s.contribution, 0);
  assert.ok(Math.abs(sum - b.composite) < 0.005, `shares ${sum} add up to the Score ${b.composite}`);
  assert.equal(b.composite, m.trend.composite);
  assert.equal(b.meetsMinimum, true);
  assert.deepEqual(dp.steps.map(s => [s.step, s.title, s.result]), [
    [1, 'Signals', 'pass'], [2, "Score vs today's minimum", 'pass'], [3, 'Chase filter', 'pass'],
    [4, 'Risk and plan', 'fail'], [5, 'Price and quote', 'pass'], [6, "The trader's decision", 'fail']]);
  assert.match(dp.steps[1].text, /Score \+0\.\d\d ≥ \+0\.\d\d needed in expansion/);
  assert.match(dp.steps[1].text, /RSI \(momentum gauge, 0–100\) 61 ≥/);
  assert.match(dp.steps[3].text, /reward:risk 1\.60 < 2 minimum; blocked by: reward risk too low/);
  assert.match(dp.steps[4].text, /IEX-only/);
  assert.ok(dp.steps[5].text.includes(longReason), 'the whole reason, never shortened');
  assert.doesNotMatch(dp.steps[5].text + dp.summary, /adjustment|Trailing stop/);
  assert.match(dp.summary, /^Passes the signal checks, but the risk check blocks it \(reward risk too low\); the trader skipped it at \d\d:\d\d ET: skip: reward:risk/);
  assert.ok(dp.summary.includes(longReason.trim()));
});

test('(b) the ticker page lines carry ✓ / ✗ / not checked, the whole reason, and "no decision recorded" when there is none', async () => {
  const lines = web.decisionStepLines((await get('/api/ticker-metrics?symbol=FIXT')).decisionPath);
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^1\. ✓ Signals: EMA Momentum \+0\.80 × weight 0\.50 → /);
  assert.match(lines[3], /^4\. ✗ Risk and plan: /);
  assert.match(lines[5], /^6\. ✗ The trader's decision: Skipped it at /);
  assert.ok(lines[5].includes(longReason));
  const none = (await get('/api/ticker-metrics?symbol=NODEC')).decisionPath;
  const noneLines = web.decisionStepLines(none);
  assert.equal(noneLines[3], '4. not checked Risk and plan: The trader has not run a risk check or entry plan on this stock recently (reward:risk minimum 2).');
  assert.equal(noneLines[5], "6. not checked The trader's decision: No decision recorded for NODEC.");
  assert.match(none.summary, /no decision recorded by the trader for NODEC\.$/);
  const weakPath = (await get('/api/ticker-metrics?symbol=WEAK')).decisionPath;
  assert.match(web.decisionStepLines(weakPath)[1], /^2\. ✗ Score vs today's minimum: Score -0\.\d\d < \+0\.\d\d needed in expansion/);
  assert.match(weakPath.summary, /^Stops at the Score check/);
});

test('(c) the watchlist Score tooltip shows score × weight and today\'s minimum; the ✓ / ✗ marker matches Score vs minimum', async () => {
  const w = await get('/api/watchlist');
  assert.equal(w.minimum.regime, 'expansion');
  assert.equal(w.minimum.compositeMin, policy.getPolicy().regime.expansion.compositeMin);
  assert.deepEqual(w.weights.map(x => [x.name, x.weight]).filter(([n]) => n in weights).sort(), Object.entries(weights).sort());
  for (const r of w.watchlist) {
    assert.equal(r.meetsMinimum, r.composite >= w.minimum.compositeMin);
    assert.equal(web.meetsMark(r), r.meetsMinimum ? '✓' : '✗');
    const tip = web.scoreTip(r, w.minimum);
    assert.match(tip, /^Score = weighted average of the trend signals/);
    assert.match(tip, /EMA Momentum: [+-]\d\.\d\d × weight 0\.50 → [^\n]* · (fast above slow)/);
    assert.ok(tip.split('\n').includes(r.signalSummary), 'the signal summary line is kept');
    assert.ok(tip.includes(`minimum today: ${w.minimum.label}`));
  }
  assert.equal(web.meetsMark(w.watchlist.find(r => r.symbol === 'FIXT')), '✓');
  assert.equal(web.meetsMark(w.watchlist.find(r => r.symbol === 'WEAK')), '✗');
  assert.equal(web.meetsMark({ meetsMinimum: null }), '');
  // T-156: the Signals tab shows the six steps as a short strip; step 2 carries the live minimum.
  const how = web.howSignalsSteps(w.minimum);
  assert.equal(how.length, 6);
  assert.equal(how[1].label, `Score ≥ ${w.minimum.label}, RSI ≥ ${w.minimum.rsiEntryMin}`);
  for (const s of how) assert.ok(s.label.length <= 40 && s.tip && !s.tip.includes('\n'), s.label);
});

test('an entry whose order never filled is not shown as bought, and step 6 keeps a full stop before "still stands"', () => {
  const { decisionPath, scoreBreakdown } = require('../src/collect/tickerMetrics');
  const breakdown = scoreBreakdown(signals, { compositeMin: 0.2, rsiEntryMin: 40, regime: 'expansion' });
  const quote = { price: 100, source: 'tick', stale: false };
  const at = new Date().toISOString();
  const path = d => decisionPath({ symbol: 'ZZZ', breakdown, rsi: 61, reversal, quote, latestDecision: d });
  const expired = path({ decision: { at, kind: 'entry', decision: 'entry', reason: 'Buying ZZZ on breakout.', executed: false, orderStatus: 'expired' }, stillStands: true });
  assert.equal(expired.steps[5].result, 'fail');
  assert.match(expired.steps[5].text, /^Tried to buy it but the order did not fill \(expired\) at /);
  assert.doesNotMatch(expired.summary, /bought it/);
  const open = path({ decision: { at, kind: 'entry', decision: 'entry', reason: 'Buying.', executed: false, orderStatus: 'executing' }, stillStands: true });
  assert.match(open.steps[5].text, /has not filled yet \(executing\)/);
  // Orders the trader places on its own start as `approved`; a part-filled one is `partial`. Neither has failed.
  for (const orderStatus of ['approved', 'partial', 'pending']) {
    const waiting = path({ decision: { at, kind: 'entry', decision: 'entry', reason: 'Buying.', executed: false, orderStatus }, stillStands: true });
    assert.match(waiting.steps[5].text, new RegExp(`has not filled yet \\(${orderStatus}\\)`));
    assert.doesNotMatch(waiting.summary, /did not fill/);
  }
  const filled = path({ decision: { at, kind: 'entry', decision: 'entry', reason: 'buy it', executed: true }, stillStands: false });
  assert.equal(filled.steps[5].result, 'pass');
  assert.match(filled.steps[5].text, /: buy it\. No longer stands\.$/);
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-learning-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access in learning test'); };
require('node:http').request = denyNetwork;
require('node:https').request = denyNetwork;
global.fetch = denyNetwork;
const from = name => require(root + '/src/' + name);
const { compileSignal, checkCode } = from('learning/sandbox');
const evaluate = from('learning/evaluate');
const { signalTally } = from('strategy/signals');
const storage = from('core/storage');
const { SandboxedSignal } = from('signals/sandboxed');
const policy = () => from('policy/load').getPolicy();
const sandboxed = (name, code) => [new SandboxedSignal('sig-' + name, name, code, 'test signal')];

// A seeded random walk per stock, with a known "next week" driver hidden in the volume column.
function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }
function market(stocks = 20, days = 1600) {
  const bars = new Map(), r = rng(7);
  const start = Date.UTC(2020, 0, 1);
  for (let s = 0; s < stocks; s++) {
    const series = []; let price = 100;
    // `v` carries a number that tells us next week's drift — the known edge.
    const drift = Array.from({ length: days }, () => (r() - 0.5) * 0.004);
    for (let d = 0; d < days; d++) {
      const futureDrift = drift.slice(d + 1, d + 6).reduce((a, x) => a + x, 0);
      const o = price; price = price * (1 + drift[d] + (r() - 0.5) * 0.002);
      series.push({ t: new Date(start + d * 86_400_000).toISOString(), o, h: Math.max(o, price) * 1.001, l: Math.min(o, price) * 0.999, c: price, v: 1e6 + futureDrift * 1e8 });
    }
    bars.set(s === 0 ? 'SPY' : 'S' + s, series);
  }
  return bars;
}

test('the sandbox refuses ways out of it and stops endless loops', () => {
  for (const bad of ['function signal(){ return process }', 'function signal(){ return require("fs") }',
    'function signal(){ return (function(){}).constructor("return process")() }', 'function signal(){ return globalThis }', 'const x = 1']) {
    assert.throws(() => checkCode(bad), bad);
  }
  const w = { o: [1, 2], h: [1, 2], l: [1, 2], c: [1, 2], v: [1, 1] };
  assert.throws(() => compileSignal('function signal(){ for(;;){} }').run([w], 200), /timed out/);
  assert.deepEqual(compileSignal('function signal(o,h,l,c){ return c[c.length-1] * 10 }').run([w, w]), [1, 1], 'scores are clamped to -1..+1');
  assert.deepEqual(compileSignal('function signal(){ return NaN }').run([w]), [null], 'nonsense numbers become "no score"');
});

test('with nothing learned the composite is the plain average it always was', () => {
  storage.useEphemeralStorage();
  const t = signalTally([{ name: 'EMA Momentum', score: 0.5, detail: '' }, { name: 'MACD', score: -0.1, detail: '' }, { name: 'Volume', score: 0.2, detail: '' }]);
  assert.equal(t.composite, 0.2);
});

test('saved weights change how much each signal counts', () => {
  storage.saveValue('learningLive', { at: 'x', weights: { 'EMA Momentum': 2, MACD: 0 }, active: [] });
  const t = signalTally([{ name: 'EMA Momentum', score: 0.5, detail: '' }, { name: 'MACD', score: -0.9, detail: '' }, { name: 'Volume', score: 0.2, detail: '' }]);
  assert.equal(t.composite, 0.4);  // (2*0.5 + 0*-0.9 + 1*0.2) / 3
  storage.deleteValue('learningLive');
});

test('an old data folder holding only learningWeights still loads its weights', () => {
  storage.saveValue('learningWeights', { 'EMA Momentum': 2, MACD: 0 });
  try {
    const t = signalTally([{ name: 'EMA Momentum', score: 0.5, detail: '' }, { name: 'MACD', score: -0.9, detail: '' }, { name: 'Volume', score: 0.2, detail: '' }]);
    assert.equal(t.composite, 0.4);
  } finally { storage.deleteValue('learningWeights'); }
});

test('a signal that knows next week scores a high IC; noise scores about zero', () => {
  const u = evaluate.buildUniverse(market());
  const knows = evaluate.report(u, evaluate.scoreSignals(u, sandboxed('knows', 'function signal(o,h,l,c,v){ return (v[v.length-1] - 1e6) / 1e6 }'), policy()), 0, '2099-01-01');
  assert.ok(knows.periods.learn.meanIC > 0.5, JSON.stringify(knows.periods.learn));
  assert.ok(knows.periods.learn.tStat > 10);
  // Deterministic "noise": a hash of the last close, unrelated to the future.
  const noise = evaluate.report(u, evaluate.scoreSignals(u, sandboxed('noise', 'function signal(o,h,l,c){ var x = Math.sin(c[c.length-1] * 12345.678) * 1000; return x - Math.floor(x) - 0.5 }'), policy()), 0, '2099-01-01');
  assert.ok(Math.abs(noise.periods.learn.meanIC) < 0.05, JSON.stringify(noise.periods.learn));
  assert.ok(Math.abs(noise.periods.learn.tStat) < 3, JSON.stringify(noise.periods.learn));
  assert.ok(Math.abs(noise.periods.exam.meanIC) < 0.05, JSON.stringify(noise.periods.exam));
});

test('signals only ever see bars up to the day being scored', () => {
  const u = evaluate.buildUniverse(market(12, 400));
  // Returns the window length; a window longer than 60 or reaching past the scored day would show here.
  const sc = evaluate.scoreSignals(u, sandboxed('len', 'function signal(o,h,l,c){ return c.length / 100 }'), policy());
  const seen = new Set(sc.points.flatMap(p => p.scores));
  assert.deepEqual([...seen], [0.6]);
});

test('the bar for new ideas rises with the number tried', () => {
  assert.ok(Math.abs(evaluate.requiredT(1) - 1.96) < 0.02);
  assert.ok(evaluate.requiredT(20) > 2.9 && evaluate.requiredT(20) < 3.1);
  assert.ok(evaluate.requiredT(200) > evaluate.requiredT(20));
});

test('each learning run is kept with before/after weights, drift is capped, and the operator can roll back', async () => {
  storage.useEphemeralStorage();
  const { LEARNING_UNIVERSE } = from('learning/history');
  const loop = from('learning/loop');
  // Saved bars only (refresh: false), so the run never touches the network.
  const dir = path.join(process.env.DATA_DIR, 'learning', 'bars');
  fs.mkdirSync(dir, { recursive: true });
  const bars = [...market(12, 1200).values()];
  LEARNING_UNIVERSE.slice(0, 12).forEach((s, i) => fs.writeFileSync(path.join(dir, s + '.json'), JSON.stringify({ fetchedOn: '2099-01-01', bars: bars[i] })));

  const first = await loop.runLearning({ refresh: false, propose: false, now: new Date('2026-11-09T23:00:00Z') });
  // Move the weights by hand so the second run has something different to start from.
  const moved = Object.fromEntries(Object.keys(first.weights).map(k => [k, 0.6]));
  storage.saveValue('learningLive', { at: 'x', weights: moved, active: [] });
  // Pretend 0.2 was where every weight stood before an earlier run, so 0.6 is already at the cap.
  storage.appendRecord('learning-runs', 'run-old', '2026-11-01T23:00:00Z', { id: 'run-old', type: 'run', at: '2026-11-01T23:00:00Z',
    weightsBefore: Object.fromEntries(Object.keys(first.weights).map(k => [k, 0.2])), weightsAfter: moved, active: [], signals: [], changes: [] });
  const second = await loop.runLearning({ refresh: false, propose: false, now: new Date('2026-11-10T23:00:00Z') });

  const runs = loop.learningRuns().filter(r => r.id !== 'run-old');
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].weightsAfter, first.weights);
  assert.deepEqual(runs[1].weightsBefore, moved);
  assert.deepEqual(runs[1].weightsAfter, second.weights);
  assert.ok(runs[1].signals.length >= Object.keys(first.weights).length);
  for (const s of runs[1].signals) assert.ok(typeof s.reason === 'string' && s.reason.length > 0);
  // No weight may leave 0.2 ± 0.4, and a step up from 0.6 must have been clamped and said so.
  for (const w of Object.values(second.weights)) assert.ok(w <= 0.6 + 1e-9 && w >= -1e-9, String(w));
  assert.ok(second.changes.some(c => /held at 0\.60/.test(c)), second.changes.join('\n'));
  assert.equal(loop.capDrift('X', 1.5, [{ type: 'run', weightsBefore: { X: 1 } }], 1).weight, 1.4);

  const back = loop.rollbackLearning(runs[0].id);
  assert.equal(back.restoredFrom, runs[0].id);
  assert.equal(storage.readValue('learningWeights'), undefined, 'weights live only in learningLive');
  assert.deepEqual(storage.readValue('learningLive').weights, first.weights);
  assert.throws(() => loop.rollbackLearning('run-nope'), /No learning run/);
});

test('an operator rollback sticks: the next run neither steps the weight back nor re-promotes the demoted signal', async () => {
  storage.useEphemeralStorage();
  const { LEARNING_UNIVERSE } = from('learning/history');
  const loop = from('learning/loop');
  const dir = path.join(process.env.DATA_DIR, 'learning', 'bars');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const bars = [...market(12, 1200).values()];
  LEARNING_UNIVERSE.slice(0, 12).forEach((s, i) => fs.writeFileSync(path.join(dir, s + '.json'), JSON.stringify({ fetchedOn: '2099-01-01', bars: bars[i] })));
  for (const c of loop.candidates()) storage.deleteRecord('learning-signals', c.id);
  storage.forgetEphemeralRecords('learning-runs');

  // A signal that knows next week: hundreds of passing live days since its shadow trial began.
  const code = 'function signal(o,h,l,c,v){ return (v[v.length-1] - 1e6) / 1e6 }';
  const sig = { id: 'sig-knows', name: 'knows', idea: 'test idea', code, status: 'active', createdAt: '2021-01-01T00:00:00Z',
    liveSince: '2021-06-01', activeSince: '2021-10-01', reason: 'held up live', history: [] };
  storage.saveRecord('learning-signals', sig.id, sig);
  const name = from('learning/evaluate').scoreBuiltIns(evaluate.buildUniverse(market(12, 1200)), policy()).names[0];
  const neutral = { [name]: 1 }, raised = { [name]: 1.2, ['learned:knows']: 0.5 };
  storage.appendRecord('learning-runs', 'run-a', '2026-11-05T23:00:00Z', { id: 'run-a', type: 'run', at: '2026-11-05T23:00:00Z', tradingDay: '2026-11-05',
    weightsBefore: neutral, weightsAfter: neutral, active: [], signals: [], changes: [] });
  storage.appendRecord('learning-runs', 'run-b', '2026-11-06T23:00:00Z', { id: 'run-b', type: 'run', at: '2026-11-06T23:00:00Z', tradingDay: '2026-11-06',
    weightsBefore: neutral, weightsAfter: raised, active: [{ id: sig.id, name: sig.name, code }], signals: [], changes: [] });
  storage.saveValue('learningLive', { at: '2026-11-06T23:00:00Z', weights: raised, active: [{ id: sig.id, name: sig.name, code }] });

  const now = new Date('2026-11-09T20:00:00Z');   // undone before 18:00 ET; the run happens the same evening
  loop.rollbackLearning('run-a', now);
  assert.equal(loop.candidates().find(c => c.id === sig.id).status, 'shadow');
  assert.equal(loop.candidates().find(c => c.id === sig.id).vetoedAt, '2026-11-09');
  assert.deepEqual(storage.readValue('learningLive').weights, neutral);
  // The hold: from neutral 1 a built-in weight may not move at all.
  const out = await loop.runLearning({ refresh: false, propose: false, now: new Date('2026-11-09T23:30:00Z') });
  assert.equal(out.weights[name], 1, out.changes.join('\n'));
  assert.equal(storage.readValue('learningLive').weights[name], 1);
  const after = loop.candidates().find(c => c.id === sig.id);
  assert.equal(after.status, 'shadow', after.reason);
  assert.equal(storage.readValue('learningLive').active.length, 0);

  // A weight away from 1 may only go back toward it, and the rollback row is the drift base.
  const past = loop.learningRuns();
  assert.ok(loop.rollbackHoldLeft(past) > 0 && loop.rollbackHoldLeft(past) < loop.ROLLBACK_HOLD_RUNS);
  assert.equal(loop.capDrift('X', 2, [{ type: 'run', weightsBefore: { X: 0.2 } }, { type: 'rollback', weightsBefore: { X: 1.2 }, weightsAfter: { X: 1 } }], 1).weight, 1.4);

  for (const c of loop.candidates()) storage.deleteRecord('learning-signals', c.id);
  fs.rmSync(dir, { recursive: true, force: true });
  storage.deleteValue('learningLive');
});

test('Undo leaves signals retired or rejected after the chosen run out; a shadow one is restored as before', () => {
  storage.useEphemeralStorage();
  const loop = from('learning/loop');
  for (const c of loop.candidates()) storage.deleteRecord('learning-signals', c.id);
  storage.forgetEphemeralRecords('learning-runs');
  const code = 'function signal(o,h,l,c,v){ return 0 }';
  const mk = (id, name, status, reason) => ({ id, name, idea: 'test idea', code, status, createdAt: '2021-01-01T00:00:00Z',
    liveSince: '2021-06-01', activeSince: '2021-10-01', reason, history: [] });
  const retired = mk('sig-ret', 'ret', 'retired', 'its recent live record turned non-positive (IC -0.01 over the last 60 days)');
  const rejected = mk('sig-rej', 'rej', 'rejected', 'failed the exam');
  const shadow = mk('sig-sh', 'sh', 'shadow', 'sent back');
  for (const c of [retired, rejected, shadow]) storage.saveRecord('learning-signals', c.id, c);
  const weights = { X: 1.1, 'Learned: ret': 0.7, 'Learned: rej': 0.6, 'Learned: sh': 0.5 };
  const active = [retired, rejected, shadow].map(c => ({ id: c.id, name: c.name, code }));
  storage.appendRecord('learning-runs', 'run-old2', '2026-11-05T23:00:00Z', { id: 'run-old2', type: 'run', at: '2026-11-05T23:00:00Z', tradingDay: '2026-11-05',
    weightsBefore: { X: 1 }, weightsAfter: weights, active, signals: [], changes: [] });
  storage.saveValue('learningLive', { at: '2026-11-06T23:00:00Z', weights: { X: 1 }, active: [] });

  const back = loop.rollbackLearning('run-old2', new Date('2026-11-09T20:00:00Z'));
  const now = id => loop.candidates().find(c => c.id === id);
  assert.equal(now('sig-ret').status, 'retired');
  assert.equal(now('sig-ret').activeSince, '2021-10-01');
  assert.equal(now('sig-rej').status, 'rejected');
  assert.equal(now('sig-sh').status, 'active');
  assert.equal(now('sig-sh').activeSince, '2026-11-09');
  const live = storage.readValue('learningLive');
  assert.deepEqual(live.weights, { X: 1.1, 'Learned: sh': 0.5 });
  assert.deepEqual(live.active.map(a => a.id), ['sig-sh']);
  assert.deepEqual(back.weightsAfter, live.weights);
  assert.ok(back.changes.some(c => /^ret stays retired: its recent live record turned non-positive/.test(c)), back.changes.join('\n'));
  assert.ok(back.changes.some(c => /^rej stays rejected: failed the exam/.test(c)), back.changes.join('\n'));

  for (const c of loop.candidates()) storage.deleteRecord('learning-signals', c.id);
  storage.deleteValue('learningLive');
});

test('a raise needs the ETFs alone to agree: a signal that works only on the stocks is held, one that works on both may rise', () => {
  const { LEARNING_ETFS } = from('learning/history');
  const loop = from('learning/loop');
  // Same seeded market, but ETF names for the first 11 series. `etfsBackwards` makes the hidden
  // driver point the wrong way on the ETFs, so the signal "works" only on the stock part.
  const build = etfsBackwards => {
    const raw = [...market(26, 1600).values()], bars = new Map();
    raw.forEach((series, i) => {
      const isEtf = i < LEARNING_ETFS.length;
      bars.set(isEtf ? LEARNING_ETFS[i] : 'S' + i, isEtf && etfsBackwards ? series.map(b => ({ ...b, v: 2e6 - b.v })) : series);
    });
    return bars;
  };
  const code = 'function signal(o,h,l,c,v){ return (v[v.length-1] - 1e6) / 1e6 }';
  const measure = bars => {
    const u = evaluate.buildUniverse(bars);
    const etfU = evaluate.buildUniverse(new Map([...bars].filter(([s]) => LEARNING_ETFS.includes(s))));
    const r = evaluate.report(u, evaluate.scoreSignals(u, sandboxed('knows', code), policy()), 0, '9999-12-31');
    r.etfOnly = evaluate.report(etfU, evaluate.scoreSignals(etfU, sandboxed('knows', code), policy()), 0, '9999-12-31').periods;
    return r;
  };

  const stocksOnly = measure(build(true));
  assert.ok(stocksOnly.periods.exam.meanIC > 0 && stocksOnly.etfOnly.exam.meanIC < 0, JSON.stringify([stocksOnly.periods.exam, stocksOnly.etfOnly.exam]));
  const held = loop.builtInStep(stocksOnly, 1);
  assert.equal(held.proposed, 1, 'the weight is held');
  assert.match(held.held, /knows weight held at 1\.00.*ETF-only IC -[\d.]+ does not have the same sign/);

  const both = measure(build(false));
  assert.ok(both.etfOnly.exam.meanIC > 0);
  const up = loop.builtInStep(both, 1);
  assert.equal(up.held, null);
  assert.equal(up.proposed, 1.2);
});

test('a model-written idea must agree with the ETF-only check before shadow', async () => {
  storage.useEphemeralStorage();
  const { LEARNING_ETFS, LEARNING_UNIVERSE } = from('learning/history');
  const loop = from('learning/loop');
  const dir = path.join(process.env.DATA_DIR, 'learning', 'bars');
  const code = 'function signal(o,h,l,c,v){ return (v[v.length-1] - 1e6) / 1e6 }';
  // Saved bars only: the first names of LEARNING_UNIVERSE are the ETFs. `etfs` says how many ETFs
  // to save; `etfsBackwards` makes the hidden driver point the wrong way on them, so the signal's
  // edge comes only from the stock part (as with a list of today's winners).
  const run = async (id, { etfs = LEARNING_ETFS.length, etfsBackwards = false }) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const raw = [...market(26, 1600).values()];
    raw.forEach((series, i) => {
      const isEtf = i < LEARNING_ETFS.length;
      if (isEtf && i >= etfs) return;
      const bars = isEtf && etfsBackwards ? series.map(b => ({ ...b, v: 2e6 - b.v })) : series;
      fs.writeFileSync(path.join(dir, LEARNING_UNIVERSE[i] + '.json'), JSON.stringify({ fetchedOn: '2099-01-01', bars }));
    });
    for (const c of loop.candidates()) storage.deleteRecord('learning-signals', c.id);
    storage.saveRecord('learning-signals', id, { id, name: id, idea: 'test idea', code, status: 'testing', createdAt: '2026-11-01T00:00:00Z',
      liveSince: '9999-12-31', reason: 'new', history: [] });
    await loop.runLearning({ refresh: false, propose: false, now: new Date('2026-11-10T23:00:00Z') });
    return loop.candidates().find(c => c.id === id);
  };

  const stocksOnly = await run('stocks-only', { etfsBackwards: true });
  assert.ok(stocksOnly.report.periods.exam.meanIC > 0 && stocksOnly.report.etfOnly.exam.meanIC < 0, JSON.stringify(stocksOnly.report.etfOnly?.exam));
  assert.equal(stocksOnly.status, 'rejected', stocksOnly.reason);
  assert.match(stocksOnly.reason, /ETFs alone its exam IC is -[\d.]+, which does not have the same sign as the main exam IC [\d.]+/);

  const both = await run('both', {});
  assert.equal(both.status, 'shadow', both.reason);
  assert.match(both.reason, /ETF-only IC [\d.]+ agrees/);

  const noEtf = await run('no-etf', { etfs: 5 });
  assert.equal(noEtf.report.etfOnly, undefined);
  assert.equal(noEtf.status, 'rejected', noEtf.reason);
  assert.match(noEtf.reason, /no ETF-only exam figure/);
  for (const c of loop.candidates()) storage.deleteRecord('learning-signals', c.id);
  fs.rmSync(dir, { recursive: true, force: true });
  storage.deleteValue('learningLive');
});

test('real closed trades are graded per signal from the scores saved at entry; older entries without them are skipped', () => {
  storage.useEphemeralStorage();
  for (const kind of ['journal', 'fills']) storage.forgetEphemeralRecords(kind);
  const { recordDecision, decision } = from('journal/journal');
  const { recordFills } = from('review/fills');
  const loop = from('learning/loop');
  let n = 0;
  const trade = (symbol, qty, buy, sell, fee, signalsAtEntry, day) => {
    const id = 'ord-' + symbol;
    recordDecision(decision('entry', 'trader', { rationale: 'test', symbol, executed: true, qty, price: buy, brokerOrderId: id, ...(signalsAtEntry ? { signalsAtEntry } : {}) }));
    recordFills([
      { execId: 'x' + n++, brokerOrderId: id, permId: null, symbol, side: 'buy', qty, price: buy, fee, at: `2026-11-0${day}T15:00:00.000Z` },
      { execId: 'x' + n++, brokerOrderId: id + '-exit', permId: null, symbol, side: 'sell', qty, price: sell, fee, at: `2026-11-0${day}T19:00:00.000Z` },
    ]);
  };
  trade('AAA', 10, 100, 110, 1, { EMA: 0.5, MACD: -0.2 }, 2);   // net 98, +9.8%
  trade('BBB', 10, 50, 45, 0, { EMA: -0.4, MACD: 0.3 }, 3);     // net -50, -10%
  trade('CCC', 5, 200, 204, null, { EMA: 0.1, MACD: 0.6 }, 4);  // fees unknown: gross 20, +2%
  trade('DDD', 1, 10, 20, 0, null, 5);                           // an older entry: no scores saved

  const r = loop.realTradeStats();
  assert.equal(r.closedTrades, 4);
  assert.equal(r.withSignals, 3);
  assert.equal(r.skippedNoSignals, 1);
  assert.deepEqual(r.bySignal.EMA, { trades: 3, positive: { trades: 2, avgPnL: 59, avgReturnPct: 5.9 },
    negative: { trades: 1, avgPnL: -50, avgReturnPct: -10 }, rankAgreement: 1 });
  assert.deepEqual(r.bySignal.MACD, { trades: 3, positive: { trades: 2, avgPnL: -15, avgReturnPct: -4 },
    negative: { trades: 1, avgPnL: 98, avgReturnPct: 9.8 }, rankAgreement: -0.5 });

  const card = loop.signalScorecard();
  assert.match(card.howToRead, /fewer than about 20 closed trades these numbers are not evidence/);
  assert.equal(card.realTrades.withSignals, 3);
  for (const kind of ['journal', 'fills']) storage.forgetEphemeralRecords(kind);
});

test('real closed trades are grouped by the learning run in force at entry; untagged ones show as before tagging', () => {
  storage.useEphemeralStorage();
  for (const kind of ['journal', 'fills']) storage.forgetEphemeralRecords(kind);
  const { recordDecision, decision } = from('journal/journal');
  const { recordFills } = from('review/fills');
  const loop = from('learning/loop');
  const runs = [['run-t119-a', '2026-11-02T23:00:00.000Z'], ['run-t119-b', '2026-11-05T23:00:00.000Z']];
  for (const [id, at] of runs) storage.appendRecord('learning-runs', id, at, { id, type: 'run', at, tradingDay: at.slice(0, 10),
    weightsBefore: {}, weightsAfter: {}, active: [], signals: [], changes: [] });
  const liveBefore = JSON.stringify(storage.readValue('learningLive') ?? null);
  let n = 0;
  const trade = (symbol, qty, buy, sell, fee, learningRunId, day) => {
    const id = 'ord-' + symbol;
    recordDecision(decision('entry', 'trader', { rationale: 'test', symbol, executed: true, qty, price: buy, brokerOrderId: id, learningRunId }));
    recordFills([
      { execId: 'r' + n++, brokerOrderId: id, permId: null, symbol, side: 'buy', qty, price: buy, fee, at: `2026-11-0${day}T15:00:00.000Z` },
      { execId: 'r' + n++, brokerOrderId: id + '-exit', permId: null, symbol, side: 'sell', qty, price: sell, fee, at: `2026-11-0${day}T19:00:00.000Z` },
    ]);
  };
  trade('AAA', 10, 100, 110, 1, 'run-t119-a', 3);   // net 98, +9.8%
  trade('BBB', 10, 50, 45, 0, 'run-t119-a', 4);     // net -50, -10%
  trade('CCC', 5, 200, 204, 0, 'run-t119-a', 5);    // net 20, +2%
  trade('DDD', 10, 20, 22, 0, 'run-t119-b', 6);     // net 20, +10%
  trade('EEE', 4, 25, 24, 0, null, 7);              // untagged: net -4, -4%

  const r = loop.realTradeStats();
  assert.equal(r.closedTrades, 5);
  assert.deepEqual(r.byLearningRun, [
    { runId: null, label: 'before tagging', runAt: null, trades: 1, wins: 0, winRate: 0, avgReturnPct: -4 },
    { runId: 'run-t119-a', label: 'run of 2026-11-02T23:00:00.000Z', runAt: '2026-11-02T23:00:00.000Z', trades: 3, wins: 2, winRate: 0.667, avgReturnPct: 0.6 },
    { runId: 'run-t119-b', label: 'run of 2026-11-05T23:00:00.000Z', runAt: '2026-11-05T23:00:00.000Z', trades: 1, wins: 1, winRate: 1, avgReturnPct: 10 },
  ]);
  const card = loop.signalScorecard();
  assert.deepEqual(card.realTrades.byLearningRun, r.byLearningRun);
  assert.match(card.howToRead, /byLearningRun/);
  assert.match(card.howToRead, /fewer than about 20 closed trades these numbers are not evidence/);
  assert.equal(JSON.stringify(storage.readValue('learningLive') ?? null), liveBefore, 'reading the table moves no weight');
  for (const [id] of runs) storage.deleteRecord('learning-runs', id);
  for (const kind of ['journal', 'fills']) storage.forgetEphemeralRecords(kind);
});

test('an active learned signal that flips is retired within about 60 days, judged on its recent days since promotion', () => {
  const loop = from('learning/loop');
  // The hidden driver in `v` points the right way until day `flip`, then backwards.
  const flip = 700, days = flip + 80, r = rng(11), series = [];
  const start = Date.UTC(2020, 0, 1);
  for (let s = 0; s < 20; s++) {
    const out = []; let price = 100;
    const drift = Array.from({ length: days }, () => (r() - 0.5) * 0.004);
    for (let d = 0; d < days; d++) {
      const futureDrift = drift.slice(d + 1, d + 6).reduce((a, x) => a + x, 0) * (d < flip ? 1 : -1);
      const o = price; price = price * (1 + drift[d] + (r() - 0.5) * 0.002);
      out.push({ t: new Date(start + d * 86_400_000).toISOString(), o, h: Math.max(o, price) * 1.001, l: Math.min(o, price) * 0.999, c: price, v: 1e6 + futureDrift * 1e8 });
    }
    series.push(out);
  }
  const day = i => series[0][i].t.slice(0, 10);
  const liveSince = day(flip - 160), activeSince = day(flip - 120);   // 40 shadow days, then 120 good active days
  const code = 'function signal(o,h,l,c,v){ return (v[v.length-1] - 1e6) / 1e6 }';
  const at = afterFlip => {
    const bars = new Map(series.map((s, i) => [i === 0 ? 'SPY' : 'S' + i, s.slice(0, flip + afterFlip + 7)]));
    const u = evaluate.buildUniverse(bars), sc = evaluate.scoreSignals(u, sandboxed('flips', code), policy());
    const rep = evaluate.report(u, sc, 0, liveSince);
    const recent = evaluate.recentStats(sc, 0, activeSince, loop.ACTIVE_WINDOW_DAYS);
    return { live: rep.periods.live, recent, next: loop.judgeLearned('active', rep.periods.live, recent, 1) };
  };
  const before = at(0);
  assert.equal(before.next, null, 'still working at the flip: stays active');
  assert.ok(before.recent.meanIC > 0.3, JSON.stringify(before.recent));
  const later = at(60);
  // The old rule (whole period since shadow, non-positive mean) would still keep it.
  assert.ok(later.live.meanIC > 0, JSON.stringify(later.live));
  assert.equal(later.next?.status, 'retired', JSON.stringify(later.recent));
  assert.match(later.next.reason, /last 60 days/);
});

test('a passing shadow signal blocked by three active ones is retired after SHADOW_MAX_DAYS', () => {
  const loop = from('learning/loop');
  const live = days => ({ days, meanIC: 0.04, tStat: 2.5, hitRate: 0.6, spreadPct: 0.3, upMarketIC: 0.04, downMarketIC: 0.04 });
  assert.equal(loop.judgeLearned('shadow', live(loop.SHADOW_MAX_DAYS - 1), null, 3), null, 'waits for a slot');
  assert.equal(loop.judgeLearned('shadow', live(loop.SHADOW_DECIDE_DAYS), null, 2).status, 'active', 'a free slot promotes it');
  assert.equal(loop.judgeLearned('shadow', live(loop.SHADOW_DECIDE_DAYS - 1), null, 2), null, 'not decided before the decision day');
  const out = loop.judgeLearned('shadow', live(loop.SHADOW_MAX_DAYS), null, 3);
  assert.equal(out.status, 'retired');
  assert.match(out.reason, /no active slot/);
});

test('shadow trial false-pass rate: a no-skill signal is rarely promoted, a real one usually is', () => {
  const loop = from('learning/loop');
  const { HORIZON } = evaluate;
  const r = rng(12345);
  const gauss = () => { let u = 0; while (!u) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); };
  const r3 = x => Math.round(x * 1000) / 1000;
  // One shadow trial: a daily IC = true IC + noise, where the noise is shared by HORIZON days in a
  // row (the five-day returns overlap) with a total spread of 0.1 (about a 100-stock cross-section).
  // Every day it is judged like the loop does, with t corrected for the overlap like evaluate.ts.
  const trial = trueIC => {
    const e = Array.from({ length: loop.SHADOW_MAX_DAYS + HORIZON + 10 }, () => gauss() * 0.1 / Math.sqrt(HORIZON));
    const ics = [];
    for (let d = 0; d < loop.SHADOW_MAX_DAYS + 10; d++) {
      ics.push(trueIC + e.slice(d, d + HORIZON).reduce((a, x) => a + x, 0));
      const n = ics.length, m = ics.reduce((a, x) => a + x, 0) / n;
      const sd = n > 1 ? Math.sqrt(ics.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1)) : 0;
      const live = { days: n, meanIC: r3(m), tStat: sd ? r3(m / (sd / Math.sqrt(n)) / Math.sqrt(HORIZON)) : null,
        hitRate: null, spreadPct: null, upMarketIC: null, downMarketIC: null };
      const next = loop.judgeLearned('shadow', live, null, 0);
      if (next) return next.status;
    }
    return 'shadow';
  };
  const rate = (trueIC, runs) => { let p = 0; for (let k = 0; k < runs; k++) if (trial(trueIC) === 'active') p++; return p / runs; };
  const noSkill = rate(0, 4000), skill = rate(0.05, 1000);
  assert.ok(noSkill <= 0.1, `no-skill promoted ${noSkill}`);
  assert.ok(skill >= 0.6, `real-skill promoted ${skill}`);
});

// Bars on every weekday from `start`, with `drop` (YYYY-MM-DD list) left out like holidays.
function weekdayMarket(stocks, days, start = Date.UTC(2015, 0, 5)) {
  const bars = new Map();
  for (let s = 0; s < stocks; s++) {
    const series = [];
    for (let t = start; series.length < days; t += 86_400_000) {
      const wd = new Date(t).getUTCDay();
      if (wd === 0 || wd === 6) continue;
      series.push({ t: new Date(t).toISOString(), o: 100, h: 101, l: 99, c: 100 + s, v: 1e6 });
    }
    bars.set(s === 0 ? 'SPY' : 'S' + s, series);
  }
  return bars;
}

test('two runs a day apart sample the same every-fifth days, except at the edges', () => {
  const full = weekdayMarket(3, 1200);
  const slice = (a, b) => new Map([...full].map(([s, xs]) => [s, xs.slice(a, b)]));
  // The next day's run: one bar more at the end, and (the fetch window slides) one fewer at the start.
  for (const [a, b] of [[slice(0, 1199), slice(0, 1200)], [slice(0, 1199), slice(1, 1200)], [slice(0, 1150), slice(3, 1153)]]) {
    const ua = evaluate.buildUniverse(a), ub = evaluate.buildUniverse(b);
    const grid = u => u.dates.filter(d => evaluate.isSparse(u, d));
    const lo = ub.dates[0] > ua.dates[0] ? ub.dates[0] : ua.dates[0], hi = ua.dates.at(-1);
    const inside = ds => ds.filter(d => d >= lo && d <= hi);
    const ga = inside(grid(ua)), gb = inside(grid(ub));
    assert.ok(ga.length > 200, `grid days ${ga.length}`);
    assert.deepEqual(ga, gb);
    // The sparse (not daily) sample days agree too, apart from the daily stretch at the end moving on.
    const sparse = u => u.sampleDates.filter(d => !d.daily).map(d => d.date);
    const sa = sparse(ua), sb = sparse(ub);
    const common = sa.filter(d => d >= lo && d <= sb.at(-1) && d >= sb[0]);
    assert.ok(common.length > 100);
    assert.deepEqual(common, sb.filter(d => d >= lo && d <= sa.at(-1) && d >= sa[0]));
  }
  // The grid is five trading days apart.
  const u = evaluate.buildUniverse(full), idx = u.dates.map((d, i) => evaluate.isSparse(u, d) ? i : -1).filter(i => i >= 0);
  assert.ok(idx.slice(1).every((i, k) => i - idx[k] === evaluate.HORIZON));
});

test('no-skill weight churn: a built-in signal with no edge changes weight only a few times a year', () => {
  const loop = from('learning/loop');
  const { HORIZON, gridPhase, stats } = evaluate;
  const r = rng(4242);
  const gauss = () => { let u = 0; while (!u) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); };
  // A trading calendar: weekdays, with about nine holidays a year left out.
  const cal = [];
  for (let t = Date.UTC(2008, 0, 7); cal.length < 2520 + 300; t += 86_400_000) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6 && r() > 9 / 261) cal.push(new Date(t).toISOString().slice(0, 10));
  }
  const D = 2520, RUNS = 250, TRIALS = 60, WINDOW = 60;
  // A no-skill daily IC: overlapping five-day returns, so HORIZON days in a row share noise; spread 0.15.
  const icSeries = () => {
    const e = Array.from({ length: cal.length + HORIZON }, () => gauss() * 0.15 / Math.sqrt(HORIZON));
    return cal.map((_, i) => e.slice(i, i + HORIZON).reduce((a, x) => a + x, 0));
  };
  const row = ic => ({ ic, up: null, spread: 0 });
  // One year of daily runs, as the loop does them: builtInStep, then the drift cap.
  const year = (onGrid, main, etf) => {
    let w = 1, moves = 0; const past = [];
    for (let run = 0; run < RUNS; run++) {
      const dates = cal.slice(run, run + D), last = dates[D - 1];
      const examStart = `${Number(last.slice(0, 4)) - 2}${last.slice(4)}`, phase = gridPhase(dates);
      const learn = [], exam = [], etfExam = [];
      for (let i = WINDOW; i < D - HORIZON - 1; i++) {
        if (!onGrid(i, phase)) continue;
        const g = run + i;
        if (dates[i] < examStart) learn.push(row(main[g])); else { exam.push(row(main[g])); etfExam.push(row(etf[g])); }
      }
      const rep = { name: 'X', periods: { learn: stats(learn), exam: stats(exam) }, etfOnly: { exam: stats(etfExam) } };
      const proposed = loop.builtInStep(rep, w).proposed;
      const next = loop.capDrift('X', proposed, past, w).weight;
      past.push({ type: 'run', weightsBefore: { X: w } }); if (past.length > 40) past.shift();
      if (Math.abs(next - w) > 0.005) moves++;
      w = next;
    }
    return moves;
  };
  // Measured with this seed: fixed grid 3.4 changes a year, the old rule 7.8; the cap sits between.
  const CHURN_CAP = 5.5;
  let fixed = 0, rotating = 0;
  for (let k = 0; k < TRIALS; k++) {
    const main = icSeries(), etf = icSeries();
    fixed += year((i, phase) => (i + phase) % HORIZON === 0, main, etf);
    rotating += year(i => (D - 1 - i) % HORIZON === 0, main, etf);  // the old rule, counted back from the last bar
  }
  fixed /= TRIALS; rotating /= TRIALS;
  console.log(`weight changes per signal-year: fixed grid ${fixed.toFixed(2)}, old rotating grid ${rotating.toFixed(2)}`);
  assert.ok(fixed <= CHURN_CAP, `fixed grid: ${fixed} weight changes a year`);
  assert.ok(rotating > CHURN_CAP, `the old rule should fail this cap: ${rotating}`);
});

test('a learned signal is centred with its learning-period median before it enters the composite', () => {
  storage.useEphemeralStorage();
  const { computeSignals } = from('strategy/signals');
  // Ranks well but always scores high: 0.8 + 0.1 x (its rank feature, -1..+1).
  const code = 'function signal(o,h,l,c,v){ return 0.8 + 0.1 * Math.max(-1, Math.min(1, (v[v.length-1] - 1e6) / 1e6)) }';
  const bars = market();
  const u = evaluate.buildUniverse(bars);
  const scale = evaluate.scoreScale(u, evaluate.scoreSignals(u, sandboxed('high', code), policy()), 0);
  assert.ok(Math.abs(scale.median - 0.8) < 0.01 && scale.spread > 0, JSON.stringify(scale));
  // A neutral stock: flat price, so the built-ins put its composite at about 0.
  const window = feature => Array.from({ length: 60 }, (_, i) => ({ t: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
    o: 100, h: 100, l: 100, c: 100, v: i === 59 ? 1e6 + feature * 1e6 : 1e6 }));
  const composite = (feature, active) => {
    storage.saveValue('learningLive', { at: 'x', weights: { 'Learned: high': 2 }, active });
    return signalTally(computeSignals(window(feature), policy())).composite;
  };
  const base = composite(0, []);
  assert.ok(Math.abs(base) < 0.05, `neutral stock composite ${base}`);
  const entry = { id: 'sig-high', name: 'high', code, scale };
  assert.ok(Math.abs(composite(0, [entry]) - base) <= 0.01, 'a neutral stock keeps its composite');
  // Compared with the same stock without it (the volume built-in sees the changed volume too).
  assert.ok(composite(0.5, [entry]) > composite(0.5, []) + 0.05, 'a high rank still lifts the composite');
  assert.ok(composite(-0.5, [entry]) < composite(-0.5, []) - 0.05, 'a low rank still lowers it');
  // An old record with no saved scale and an off-centre median is left out entirely.
  const old = { id: 'sig-old', name: 'high', code };
  assert.equal(composite(0.5, [old]), composite(0.5, []));
  assert.ok(!computeSignals(window(0), policy()).some(s => s.name === 'Learned: high'));
  // One with no saved scale whose median is near 0 counts as it is.
  const centred = { id: 'sig-centred', name: 'high', code: 'function signal(o,h,l,c,v){ return 0.1 * Math.max(-1, Math.min(1, (v[v.length-1] - 1e6) / 1e6)) }' };
  assert.ok(composite(0.5, [centred]) > composite(0.5, []));
  storage.deleteValue('learningLive');
});

test('period stats for a fixed set of days: mean, overlap-corrected t, hit rate, spread, market split', () => {
  const day = (date, up, ic, spread) => ({ date, daily: false, up, ic, spread });
  const rows = [day('a', true, 0.12, 0.011), day('b', false, -0.05, -0.004), day('c', true, 0.2, 0.0237), day('d', null, 0.03, 0.002)];
  assert.deepEqual(evaluate.stats(rows),
    { days: 4, meanIC: 0.075, tStat: 1.383, hitRate: 0.75, spreadPct: 0.818, upMarketIC: 0.16, downMarketIC: -0.05 });
  assert.equal(evaluate.stats(rows, 5).tStat, 0.618);
  assert.deepEqual(evaluate.stats([]),
    { days: 0, meanIC: null, tStat: null, hitRate: null, spreadPct: null, upMarketIC: null, downMarketIC: null });
  // One day, or days that all agree, have no spread to divide by: no t.
  assert.equal(evaluate.stats(rows.slice(0, 1)).tStat, null);
  assert.equal(evaluate.stats([day('a', true, 0.1, 0), day('b', true, 0.1, 0)]).tStat, null);
});

test('cutting a mostly-zero signal from 1 to 0 raises the entry pass share and the step is held', () => {
  const loop = from('learning/loop');
  const names = ['Trend', 'Momentum', 'Volume'];
  // 10 stocks a day: Trend/Momentum between 0.2 and 0.5, Volume zero.
  const points = Array.from({ length: 5 }, (_, d) => {
    const scores = [], fwd = [];
    for (let s = 0; s < 10; s++) { const t = 0.2 + s * 0.03; scores.push(t, t, 0); fwd.push(0.01); }
    return { date: '2026-01-0' + (d + 1), daily: true, up: null, scores, fwd };
  });
  const sc = { names, points };
  const min = 0.25;
  const before = evaluate.passShare(sc, { Trend: 1, Momentum: 1, Volume: 1 }, min);
  const after = evaluate.passShare(sc, { Trend: 1, Momentum: 1, Volume: 0 }, min);
  assert.ok(after > before, `${after} should be above ${before}`);
  const g = loop.gateShift(sc, [1, 1, 1], [1, 1, 0], names, min);
  assert.equal(g.held, true);
  assert.equal(g.before, before);
  assert.equal(g.after, after);
  assert.match(g.text, /held/);
  // A tiny step does not trip it, and no change reports nothing.
  assert.equal(loop.gateShift(sc, [1, 1, 1], [1, 1, 0.95], names, min).held, false);
  assert.equal(loop.gateShift(sc, [1, 1, 1], [1, 1, 1], names, min), null);
});

// 10 stocks a day for 5 days; `row(s)` gives one stock's scores, one per name.
const gateGrid = (names, row) => ({ names, points: Array.from({ length: 5 }, (_, d) => {
  const scores = [], fwd = [];
  for (let s = 0; s < 10; s++) { scores.push(...row(s)); fwd.push(0.01); }
  return { date: '2026-01-0' + (d + 1), daily: true, up: null, scores, fwd };
}) });

test('the gate check ignores saved weights for removed mean-reversion signals (T-128)', () => {
  const loop = from('learning/loop');
  const names = ['EMA Momentum', 'Trend Strength'];
  const sc = gateGrid(names, s => [0.3 + s * 0.001, 0.3]);
  // Old learningLive files may still hold weights for the removed signals; no column has those names.
  assert.equal(evaluate.passShare(sc, { 'Z-Score Reversion': 0, 'Contrarian RSI': 2 }, 0.25), 1);
  assert.equal(evaluate.passShare(sc, {}, 0.25), 1);
  assert.equal(loop.gateShift(sc, [1, 1], [1, 1], names, 0.25), null);
  assert.equal(evaluate.inEntryGate('MACD'), true);
  assert.equal(evaluate.inEntryGate('Learned: x'), true);
  // The learning layer scores only the remaining (trend) built-ins.
  const { BUILT_IN_SIGNALS } = from('signals/registry');
  assert.ok(BUILT_IN_SIGNALS.every(s => s.family === 'trend'));
  assert.ok(!BUILT_IN_SIGNALS.some(s => ['Z-Score Reversion', 'Contrarian RSI', 'Monthly Reversal'].includes(s.name)));
});

test('a journal entry whose saved signal scores name a removed mean-reversion signal still reads (T-128)', () => {
  storage.useEphemeralStorage();
  for (const kind of ['journal', 'fills']) storage.forgetEphemeralRecords(kind);
  const { recordDecision, decision, readDecisions } = from('journal/journal');
  const { recordFills } = from('review/fills');
  const loop = from('learning/loop');
  const signalsAtEntry = { 'EMA Momentum': 0.4, 'Contrarian RSI': -0.6, 'Z-Score Reversion': 0.2 };
  recordDecision(decision('entry', 'trader', { rationale: 'old entry', symbol: 'OLD', executed: true, qty: 2, price: 10, brokerOrderId: 'ord-OLD', signalsAtEntry }));
  recordFills([
    { execId: 'mr1', brokerOrderId: 'ord-OLD', permId: null, symbol: 'OLD', side: 'buy', qty: 2, price: 10, fee: 0, at: '2026-11-02T15:00:00.000Z' },
    { execId: 'mr2', brokerOrderId: 'ord-OLD-exit', permId: null, symbol: 'OLD', side: 'sell', qty: 2, price: 11, fee: 0, at: '2026-11-02T19:00:00.000Z' },
  ]);
  assert.deepEqual(readDecisions().find(d => d.symbol === 'OLD').signalsAtEntry, signalsAtEntry);
  const r = loop.realTradeStats();
  assert.equal(r.withSignals, 1);
  assert.equal(r.bySignal['EMA Momentum'].trades, 1);
  const card = loop.signalScorecard();
  assert.equal(card.realTrades.withSignals, 1);
  for (const kind of ['journal', 'fills']) storage.forgetEphemeralRecords(kind);
});

test('a trend-weight step that lifts many stock-days over the threshold is held', () => {
  const loop = from('learning/loop');
  const names = ['EMA Momentum', 'Trend Strength'];
  // EMA Momentum high, Trend Strength low: cutting Trend Strength lifts the gate composite.
  const sc = gateGrid(names, s => [0.3 + s * 0.02, 0.1]);
  const g = loop.gateShift(sc, [1, 1], [1, 0.2], names, 0.25);
  assert.ok(g.after > g.before, `${g.after} should be above ${g.before}`);
  assert.equal(g.held, true);
});

test('promoting a learned signal that pushes many stock-days over the threshold is held, centred by its scale', () => {
  const loop = from('learning/loop');
  const built = gateGrid(['EMA Momentum', 'Trend Strength'], s => [0.1 + s * 0.02, 0]);
  const learned = gateGrid(['Learned: high'], s => [5 + s]);   // raw scale: 5..14
  const sc = evaluate.joinScored([{ scored: built, k: 0 }, { scored: learned, k: 0 }]);
  assert.deepEqual(sc.names, ['EMA Momentum', 'Learned: high']);
  assert.deepEqual(sc.points[0].scores.slice(0, 4), [0.1, 5, 0.1 + 0.02, 6]);
  const names = sc.names, scales = { 'Learned: high': { median: 5, spread: 1 } };
  // Not active before (weight 0), enters at 0.5: centred scores 0..1 lift many stock-days.
  const g = loop.gateShift(sc, [1, 0], [1, 0.5], names, 0.25, scales);
  assert.ok(g.after > g.before, `${g.after} should be above ${g.before}`);
  assert.equal(g.held, true);
  assert.match(g.text, /held/);
  assert.equal(g.before, 0.2);
  assert.equal(g.after, 0.8, 'centred: the two lowest stocks still miss');
  // Without its scale the raw 5..14 would lift every stock-day: the scale is what live uses.
  assert.equal(loop.gateShift(sc, [1, 0], [1, 0.5], names, 0.25).after, 1);
});

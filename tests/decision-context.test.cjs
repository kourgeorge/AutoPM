const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
Object.assign(process.env, { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-context-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'test',
  ALPACA_KEY_ID: 'test', ALPACA_SECRET_KEY: 'test', ALPACA_BASE_URL: 'https://paper-api.alpaca.markets' });
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access in decision context test'); };
require('node:http').request = require('node:https').request = global.fetch = denyNetwork;
const from = name => require('../src/' + name);
const storage = from('core/storage'), state = from('state/state'), policy = from('policy/load');
const evidence = from('journal/evidence'), thesis = from('journal/thesis'), reviews = from('journal/reviews');
const { agentContext } = from('core/agentContext');
const { broker } = from('broker');
const barSource = from('collect/barSource'), calendar = from('collect/marketCalendar');
const portfolio = from('strategy/portfolioRisk');
const research = from('collect/research'), economy = from('collect/economicCalendar');
const followup = from('review/decisionFollowup');
const { textPage, readSavedResult, boundedCycleContext } = from('agents/savedResults');
const { recordPage } = from('tools/paging');
const { relativeIntradayVolume } = from('collect/intradayVolume');
const { forwardGeometry, positionReviewContext } = from('collect/decisionContext');
const market = from('collect/marketContext'), prices = from('collect/priceSource'), fundamentals = from('collect/fundamentals');
const journal = from('journal/journal'), lessons = from('journal/lessons');
const traderTools = from('tools/traderTools'), orderManager = from('strategy/orderManager');
const { logger } = from('core/logger');
for (const name of ['info', 'warn', 'error', 'trade', 'tool']) logger[name] = () => {};
const context = { role: 'trader', actorId: 'system', requestId: 'context-test' };
const bars = (n = 65, start = '2026-01-01', price = 100) => Array.from({ length: n }, (_, i) => {
  const c = price + Math.sin(i) * 2 + i * .1;
  return { t: new Date(Date.parse(start + 'T05:00:00Z') + i * 86400000).toISOString(), c, o: c, h: c + 1, l: c - 1, v: 10000 };
});
const observe = value => ({ value, source: 'alpaca', asOf: new Date().toISOString(), fetchedAt: new Date().toISOString(), stale: false });
beforeEach(() => {
  storage.resetStorage(); policy.loadPolicy();
  state.updateState({ positionSnapshots: {}, paused: false });
  broker.getPositions = async () => [];
  broker.getOpenOrders = async () => [];
});
after(storage.closeStorage);

// T-128: the mean-reversion family was removed; the reversal (chase) filter it wrapped stays.
test('the monthly reversal filter still flags a name that already ran (chasing), without the removed MR signal', () => {
  const { reversalFilter } = from('strategy/reversal');
  const ran = bars(30).map((b, i) => ({ ...b, c: 100 * (1 + i * 0.02), o: 100 * (1 + i * 0.02), h: 100 * (1 + i * 0.02) + 1, l: 100 * (1 + i * 0.02) - 1 }));
  const chased = reversalFilter(ran, 3e12);
  assert.equal(chased.chasing, true);
  assert.ok(chased.score < 0, 'a stock that already ran reads bearish');
  const flat = reversalFilter(bars(30).map(b => ({ ...b, c: 100, o: 100, h: 101, l: 99 })), 3e12);
  assert.equal(flat.chasing, false);
  assert.throws(() => from('strategy/meanReversion'), /Cannot find module/);
});

test('daily histories exclude unfinished sessions; return intervals preserve date alignment', () => {
  const history = bars(25), day = history.at(-2).t.slice(0, 10);
  assert.equal(barSource.completedDailyBars(history, day).at(-1).t, history.at(-2).t);
  assert.throws(() => barSource.completedDailyBars([{ ...history[0], t: '2026-10-07T13:30:00Z' }], '2026-10-08'), /does not reach completed/);
  const { datedReturns } = from('strategy/returnSeries');
  const a = datedReturns(history, history.at(-1).t.slice(0, 10));
  const b = datedReturns(history.filter((_, i) => i !== 10), history.at(-1).t.slice(0, 10));
  const bridge = [...b.keys()].find(k => k.startsWith(history[9].t.slice(0, 10)));
  assert.equal(a.has(bridge), false);
  assert.throws(() => datedReturns(history.slice(0, -1), history.at(-1).t.slice(0, 10)), /does not reach/);
  assert.throws(() => datedReturns([...history, history.at(-1)], history.at(-1).t.slice(0, 10)), /duplicate/);
  assert.equal(portfolio.correlate(a, new Map([...a].map(([k]) => [k, 0]))), null);
  assert.equal(portfolio.correlate(a, new Map([...a].map(([k, v]) => ['unmatched-' + k, v]))), null);
});

test('large negative correlation cannot conceal a positive correlation veto; missing coverage stays unknown', async () => {
  const oldBars = barSource.collectBars, oldSession = calendar.lastCompletedSession;
  const baseReturns = Array.from({ length: 60 }, (_, i) => Math.sin(i) * .01);
  const history = factor => {
    let price = 100;
    return baseReturns.reduce((out, r, i) => {
      price *= 1 + r * factor;
      return [...out, { ...out[0], t: new Date(Date.UTC(2026, 0, i + 2)).toISOString(), c: price }];
    }, [{ t: '2026-01-01T00:00:00Z', c: price, h: price, l: price, o: price, v: 10 }]);
  };
  calendar.lastCompletedSession = async () => ({ date: '2026-03-02' });
  barSource.collectBars = async symbol => observe(history(symbol === 'ANTI' ? -1 : 1));
  broker.getPositions = async () => [{ symbol: 'ANTI' }, { symbol: 'SAME' }];
  try {
    const result = await portfolio.correlationGate('CAND');
    assert.equal(result.allowed, false); assert.ok(result.maxCorrelation > .99); assert.ok(result.minCorrelation < -.99);
    assert.equal(result.mostCorrelatedWith, 'SAME'); assert.equal(result.measuredPairs, 2);
    barSource.collectBars = async () => ({ source: 'alpaca', error: 'missing' });
    const unknown = await portfolio.correlationGate('UNKNOWN');
    assert.equal(unknown.allowed, false); assert.equal(unknown.maxCorrelation, null);
  } finally { barSource.collectBars = oldBars; calendar.lastCompletedSession = oldSession; }
});

test('saved contexts and receipts preserve every character and pages preserve full rows', () => {
  const text = '\"\n\\'.repeat(7000);
  storage.saveRecord('tool-calls', 'large', { result: text });
  let offset = 0, restored = '';
  do { const page = JSON.parse(readSavedResult('get_tool_result', { receiptId: 'large', offset, limit: 4000 }));
    assert.ok(JSON.stringify(page).length < 9000); restored += page.text; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(restored, text); assert.throws(() => textPage(text, 0, 0), /limit/);
  const brief = '=== ACCOUNT ===\nKnown\n=== PORTFOLIO ===\n' + text + '\n=== END PORTFOLIO ===';
  const saved = {};
  const bounded = agentContext.run({ ...context, saved }, () => boundedCycleContext(brief, 2000));
  assert.ok(bounded.length <= 2000); assert.match(bounded, /Whole section omitted/); assert.match(bounded, /UNKNOWN/);
  const [id] = Object.keys(saved);
  assert.equal(saved[id], brief);
  storage.saveRecord('trajectories', context.requestId, { id: context.requestId, saved });
  assert.equal(JSON.parse(readSavedResult('get_saved_context', { snapshotId: id, limit: 4000 })).totalCharacters, brief.length);
  assert.equal(boundedCycleContext(brief, 2000), brief);   // outside a turn nothing is saved or omitted
  // The header names every omitted section with the offset that fetches just it.
  const many = '=== ACCOUNT ===\nKnown\n=== PORTFOLIO CONTEXT ===\n' + 'p'.repeat(3000) + '\n=== PROTECTION ===\n' + 'q'.repeat(3000) + '\n=== NOTES ===\nshort\n';
  const header = agentContext.run({ ...context, saved: {} }, () => boundedCycleContext(many, 3000));
  assert.ok(header.length <= 3000);
  const listed = /Omitted sections: (.*)\n/.exec(header)?.[1] ?? '';
  for (const name of ['PORTFOLIO CONTEXT', 'PROTECTION']) {
    const at = many.indexOf('=== ' + name);
    assert.ok(listed.includes(`${name} (offset ${at},`), `header lists ${name} at offset ${at}: ${listed}`);
    assert.ok(header.includes(`offset ${at});`), `placeholder for ${name} says how to fetch just it`);
  }
  assert.ok(!listed.includes('ACCOUNT') && !listed.includes('NOTES'), 'kept sections are not listed as omitted');
  assert.match(header, /UNKNOWN, not empty/); assert.match(header, /TURN PROGRESS/); assert.match(header, /Known/);
  const rows = Array.from({ length: 30 }, (_, i) => ({ symbol: 'ROW' + i, rationale: 'x'.repeat(800) }));
  const first = recordPage('scan', { rows }, 'rows', { limit: 20 });
  let all = [...first.rows], next = first.nextOffset;
  while (next !== null) { const page = recordPage('scan', { rows: [] }, 'rows', { snapshotId: first.snapshotId, offset: next }); all.push(...page.rows); next = page.nextOffset; }
  assert.deepEqual(all, rows);
  assert.throws(() => recordPage('wrong', {}, 'rows', { snapshotId: first.snapshotId }), /Unknown snapshot/);
  // Models often pass the receipt id of their previous page call instead of the first one.
  storage.saveRecord('tool-calls', 'page-2', { name: 'scan', input: { snapshotId: first.snapshotId, offset: 20 } });
  storage.saveRecord('tool-calls', 'page-3', { name: 'scan', input: { snapshotId: 'page-2', offset: 25 } });
  const chained = recordPage('scan', { rows: [] }, 'rows', { snapshotId: 'page-3', offset: 25 });
  assert.equal(chained.snapshotId, first.snapshotId); assert.deepEqual(chained.rows, rows.slice(25));
  assert.throws(() => recordPage('scan', {}, 'rows', { snapshotId: 'typo' }), /Copy snapshotId exactly/);
  const scoped = recordPage('filings', { symbol: 'AAPL', rows: [] }, 'rows', {});
  assert.throws(() => recordPage('filings', {}, 'rows', { symbol: 'MSFT', snapshotId: scoped.snapshotId }), /different symbol/);
  // The snapshot is its own file; the receipt only points at it.
  const pointer = storage.readRecord('tool-calls', first.snapshotId).snapshot;
  assert.equal(pointer.data, undefined); assert.equal(pointer.kind, 'scan');
  const snapFile = path.join(process.env.DATA_DIR, 'db', pointer.file);
  assert.deepEqual(JSON.parse(fs.readFileSync(snapFile, 'utf8')).data.rows, rows);
  assert.equal(pointer.bytes, fs.statSync(snapFile).size);
  const exchanges = [{ role: 'user', content: [{ type: 'text', text: 'Review positions' }] }];
  for (let i = 0; i < 10; i++) exchanges.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'read', id: String(i), input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: String(i), receiptId: 'receipt-' + i, content: 'x'.repeat(3000) }] });
  const compact = from('agents/agentLoop').compactMessages(exchanges, 12000);
  assert.match(JSON.stringify(compact[0]), /TRIMMED: \d+ earlier messages/);
  assert.ok(JSON.stringify(compact).length <= 12000);
});

test('scan snapshots live in their own files; receipts stay small and old inline receipts still page', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ symbol: 'S' + i, tally: { composite: i }, rationale: 'y'.repeat(2500) }));
  storage.saveRecord('tool-calls', 'call-1', { name: 'get_watchlist_scan', input: { details: true } });
  const first = agentContext.run({ ...context, toolCallId: 'call-1' }, () => recordPage('get_watchlist_scan', { rows }, 'rows', { details: true }));
  assert.equal(first.snapshotId, 'call-1');
  const receipt = storage.readRecord('tool-calls', 'call-1');
  const today = from('core/time').etNow().date;
  assert.equal(receipt.snapshot.file, `days/${today}/snapshots/call-1.json`, 'the snapshot sits in its receipt\'s day folder');
  assert.ok(JSON.stringify(receipt).length < 500, 'receipt keeps only a pointer');
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'db', 'days', today, 'snapshots', 'call-1.json')));
  const line = fs.readFileSync(path.join(process.env.DATA_DIR, 'db', 'days', today, 'tool-calls.jsonl'), 'utf8').trim().split('\n').pop();
  assert.ok(line.length < 500, 'the tool-calls line is small');
  // Page on, each later call passing the previous page's receipt id.
  let all = [...first.rows], next = first.nextOffset, prev = 'call-1', n = 1;
  while (next !== null) {
    const id = 'call-' + ++n, input = { snapshotId: prev, offset: next, details: true };
    storage.saveRecord('tool-calls', id, { name: 'get_watchlist_scan', input });
    const page = agentContext.run({ ...context, toolCallId: id }, () => recordPage('get_watchlist_scan', { rows: [] }, 'rows', input));
    assert.equal(page.snapshotId, 'call-1');
    all.push(...page.rows); next = page.nextOffset; prev = id;
  }
  assert.ok(n > 2); assert.deepEqual(all, rows);
  // Survives a reload from disk.
  storage.closeStorage();
  assert.deepEqual(recordPage('get_watchlist_scan', { rows: [] }, 'rows', { snapshotId: prev, offset: 39 }).rows, rows.slice(39));
  // A receipt written before snapshot files existed keeps the data inline.
  storage.saveRecord('tool-calls', 'old-1', { name: 'get_watchlist_scan', input: {}, snapshot: { kind: 'get_watchlist_scan', data: { rows } } });
  storage.saveRecord('tool-calls', 'old-2', { name: 'get_watchlist_scan', input: { snapshotId: 'old-1', offset: 3 } });
  let old = [], at = 0;
  while (at !== null) { const page = recordPage('get_watchlist_scan', { rows: [] }, 'rows', { snapshotId: 'old-2', offset: at, details: true }); assert.equal(page.snapshotId, 'old-1'); old.push(...page.rows); at = page.nextOffset; }
  assert.deepEqual(old, rows);
  assert.equal(fs.existsSync(path.join(process.env.DATA_DIR, 'db', 'days', today, 'snapshots', 'old-1.json')), false);
  // A snapshot file in the old snapshots/ folder (before day folders) still pages.
  fs.mkdirSync(path.join(process.env.DATA_DIR, 'db', 'snapshots'), { recursive: true });
  fs.writeFileSync(path.join(process.env.DATA_DIR, 'db', 'snapshots', 'flat-1.json'), JSON.stringify({ kind: 'get_watchlist_scan', data: { rows } }));
  storage.saveRecord('tool-calls', 'flat-1', { name: 'get_watchlist_scan', input: {}, snapshot: { kind: 'get_watchlist_scan', file: 'snapshots/flat-1.json', bytes: 1 } });
  assert.deepEqual(recordPage('get_watchlist_scan', { rows: [] }, 'rows', { snapshotId: 'flat-1', offset: 39 }).rows, rows.slice(39));
});

test('intraday volume compares identical bins and excludes incomplete historical sessions', () => {
  const sample = [];
  for (let day = 1; day <= 8; day++) for (let minute = 30; minute < 50; minute += 5) {
    if (day === 2 && minute === 40) continue;
    sample.push({ t: `2026-10-${String(day).padStart(2, '0')}T13:${minute}:00Z`, v: day === 8 ? 200 : 100 });
  }
  const result = relativeIntradayVolume(sample, new Date('2026-10-08T13:50:00Z'));
  assert.equal(result.currentVolume, 800); assert.equal(result.averageMatchedVolume, 400);
  assert.equal(result.measuredPriorSessions, 6); assert.equal(result.relativeVolume, 2);
  assert.equal(relativeIntradayVolume(sample.slice(0, -1), new Date('2026-10-08T13:50:00Z')).relativeVolume, null);
});

test('calendar parsers preserve ET DST and unknown FOMC times', () => {
  const events = economy.parseBlsCalendar('BEGIN:VEVENT\nSUMMARY:CPI\nDTSTART;TZID=America/New_York:20261013T083000\nEND:VEVENT\nBEGIN:VEVENT\nSUMMARY:Winter jobs\nDTSTART;TZID=US/Eastern:20260109T083000\nEND:VEVENT');
  assert.equal(events[0].scheduledAt, '2026-10-13T12:30:00.000Z');
  assert.equal(events[1].scheduledAt, '2026-01-09T13:30:00.000Z');
  const fomc = economy.parseFomcCalendar('2026 FOMC Meetings<div class="fomc-meeting__month">October</div><div class="fomc-meeting__date">27-28*</div>');
  assert.equal(fomc[0].date, '2026-10-28'); assert.equal(fomc[0].scheduledAt, null); assert.equal(fomc[0].timeConfirmed, false);
  assert.throws(() => economy.parseBlsCalendar('outage'), /no parseable/);
});

test('thesis checks do not convert missing data, legacy prose or qualitative premises into support', () => {
  const e = evidence.recordEvidence('get_position_review', { symbol: 'AAPL', metrics: { rsi: { value: 55 } } });
  const entry = thesis.validateThesis({ setup: 'Measured trend continuation', horizonDays: 20, catalystRiskAccepted: false,
    premises: [{ label: 'RSI stays above 50', metric: 'rsi', operator: 'gt', threshold: 50, evidenceIds: [e.id] },
      { label: 'Demand improves', metric: 'qualitative', evidenceIds: [e.id] }] }, 'AAPL');
  assert.equal(thesis.evaluatePremises(entry, { rsi: { value: 49 } }).status, 'contradicted');
  assert.equal(thesis.evaluatePremises(entry, { rsi: { value: 55 } }).status, 'unknown');
  assert.equal(thesis.evaluatePremises(null, {}).status, 'unknown');
  assert.throws(() => thesis.validateThesis({ ...entry, premises: [{ ...entry.premises[0], metric: 'lastClose' }] }, 'AAPL'), /measured metric/);
  assert.throws(() => evidence.validateEvidenceIds([e.id], 'MSFT'), /different symbol/);
});

test('holding dossier separates actual stop coverage from intended levels and survives partial source failure', async () => {
  const saved = { daily: market.dailyHistory, relative: market.relativeContext, prices: prices.collectPrices, fundamentals: fundamentals.getFundamentals };
  broker.getPositions = async () => [{ symbol: 'AAPL', qty: 10, avgCost: 100 }];
  broker.getOpenOrders = async () => [{ id: 'our-stop', symbol: 'AAPL', side: 'sell', type: 'stop', stopPrice: 105, qty: 8, filled: 0 }];
  state.updateState({ positionSnapshots: { AAPL: { symbol: 'AAPL', entryDecisionId: 'entry-old', stopOrderId: 'our-stop', stopLevel: 107, takeProfitLevel: 125 } } });
  market.dailyHistory = async () => ({ ...observe(bars()), asOf: bars().at(-1).t });
  market.relativeContext = async () => { throw new Error('sector outage'); };
  prices.collectPrices = async () => new Map([['AAPL', observe(110)]]);
  fundamentals.getFundamentals = async () => { throw new Error('fundamentals outage'); };
  try {
    const data = await positionReviewContext('AAPL');
    assert.equal(data.forward.stop, 105); assert.equal(data.intendedForward.stop, 107);
    assert.equal(data.brokerProtection.fullyCovered, false); assert.equal(data.brokerProtection.stopCoveredQty, 8);
    assert.equal(data.metrics.lastClose.value, bars().at(-1).c); assert.equal(data.metrics.earningsDaysUntil.value, null);
    assert.equal(data.thesisStatus.status, 'unknown'); assert.match(data.caveats.join(' '), /sector outage/);
    assert.equal(forwardGeometry(110, 105, 125, 2).remainingRewardRisk, 3);
    assert.equal(forwardGeometry(null, 105, 125, 2).remainingRewardRisk, null);
  } finally { market.dailyHistory = saved.daily; market.relativeContext = saved.relative; prices.collectPrices = saved.prices; fundamentals.getFundamentals = saved.fundamentals; }
});

test('a share-class ticker reaches data sources as written; records stay keyed by the canonical form', async () => {
  const saved = { daily: market.dailyHistory, relative: market.relativeContext, prices: prices.collectPrices, fundamentals: fundamentals.getFundamentals };
  const asked = new Set();
  market.dailyHistory = async s => { asked.add(s); return { ...observe(bars()), asOf: bars().at(-1).t }; };
  market.relativeContext = async s => { asked.add(s); throw new Error('sector outage'); };
  prices.collectPrices = async ([s]) => { asked.add(s); return new Map([[s, observe(110)]]); };
  fundamentals.getFundamentals = async s => { asked.add(s); throw new Error('fundamentals outage'); };
  try {
    const dossier = JSON.parse(await agentContext.run({ ...context, toolCallId: 'brkb-dossier' },
      () => traderTools.executeTraderTool('get_position_review', { symbol: 'BRK.B' })));
    assert.deepEqual([...asked], ['BRK.B']);
    assert.equal(dossier.metrics.lastClose.value, bars().at(-1).c);
    assert.equal(evidence.readEvidence(dossier.evidenceId).symbol, 'BRKB');
    const result = JSON.parse(await agentContext.run({ ...context, toolCallId: 'brkb-candidate' },
      () => traderTools.executeTraderTool('record_candidate_review', { symbol: 'BRK.B', decision: 'wait',
        reason: 'Wait for the trend composite to reach the entry threshold.', evidenceIds: [dossier.evidenceId], snapshotId: dossier.evidenceId,
        thesis: { setup: 'Conditional momentum entry after trend repair', horizonDays: 30, catalystRiskAccepted: false,
          premises: [{ label: 'Price holds above 100', metric: 'lastClose', operator: 'gt', threshold: 100, evidenceIds: [dossier.evidenceId] }] },
        unknowns: ['Fundamentals unavailable.'] })));
    assert.equal(result.ok, true, result.error);
  } finally { market.dailyHistory = saved.daily; market.relativeContext = saved.relative; prices.collectPrices = saved.prices; fundamentals.getFundamentals = saved.fundamentals; }
  const { yahooSymbol } = from('collect/yahoo');
  assert.deepEqual(['BRK.B', 'brk.b', 'BTC/USD', 'AAPL'].map(yahooSymbol), ['BRK-B', 'BRK-B', 'BTC-USD', 'AAPL']);
});

test('material reviews are durable, atomic, idempotent and scoped to the entry lifecycle', () => {
  state.updateState({ positionSnapshots: { AAPL: { symbol: 'AAPL', entryDecisionId: 'entry-old' } } });
  const e = evidence.recordEvidence('get_position_review', { symbol: 'AAPL', positionKnown: true, managed: true, holding: { qty: 10 }, entryDecisionId: 'entry-old' });
  const input = { symbol: 'AAPL', decision: 'keep', changedEvidence: 'Price recovered but missing demand evidence remains unresolved.',
    evidenceIds: [e.id], snapshotId: e.id, unknowns: ['Demand'], price: 100,
    policyHash: policy.getPolicyHash(), contextVariant: 'decision-context-v1', holdingHorizonDays: 20 };
  const result = agentContext.run({ ...context, toolCallId: 'review-call' }, () => thesis.savePositionReview(input));
  assert.equal(reviews.listReviews('record_position_review').length, 1); assert.equal(journal.readDecision(result.reviewId), undefined);
  assert.equal(JSON.parse(storage.readRecord('tool-calls', 'review-call').result).reviewId, result.reviewId);
  assert.equal(thesis.savePositionReview(input).unchanged, true);
  state.updateState({ positionSnapshots: { AAPL: { symbol: 'AAPL', entryDecisionId: 'entry-new' } } });
  assert.throws(() => thesis.savePositionReview(input), /lifecycle/);
});

test('candidate decisions and source interpretations save receipts; unread articles cannot establish contradiction', () => {
  const e = evidence.recordEvidence('get_position_review', { symbol: 'AAPL', policyHash: policy.getPolicyHash(), positionKnown: true, holding: null, forward: { price: 100 } });
  const saved = agentContext.run({ ...context, toolCallId: 'candidate-call' }, () => followup.saveCandidateReview('AAPL', 'wait', 'Wait for the catalyst before allocating capital.', [e.id], e.id));
  assert.equal(JSON.parse(storage.readRecord('tool-calls', 'candidate-call').result).reviewId, saved.reviewId);
  const source = research.registerResearchItem({ symbol: 'AAPL', title: 'Filing', url: 'https://www.sec.gov/test', publisher: 'SEC', source: 'SEC', publishedAt: null, eventAt: null });
  assert.throws(() => research.recordResearchReview(source.id, 'contradicts', 'Demand', 'Demand guidance has fallen relative to the entry.'), /Read the original/);
  storage.saveRecord('sources', source.id, { ...storage.readRecord('sources', source.id), text: 'Demand fell' });
  const result = agentContext.run({ ...context, toolCallId: 'research-call' }, () => research.recordResearchReview(source.id, 'contradicts', 'Demand', 'Demand guidance has fallen relative to the entry.'));
  assert.equal(JSON.parse(storage.readRecord('tool-calls', 'research-call').result).reviewId, result.reviewId);
});

test('candidate review rejects signal snapshots and raw metric citations, then saves a conditional wait with dossier evidence', async () => {
  const signals = evidence.recordEvidence('get_signals', { symbol: 'LLY', tally: { composite: .024 } });
  const calendar = evidence.recordEvidence('get_calendar', { symbol: 'LLY', daysUntil: 20 });
  const fundamentals = evidence.recordEvidence('get_fundamentals', { symbol: 'LLY', balanceSheet: { revenueGrowthPct: 47.7 } });
  const dossier = evidence.recordEvidence('get_position_review', { symbol: 'LLY', policyHash: policy.getPolicyHash(),
    positionKnown: true, holding: null, forward: { price: 1169.6 }, metrics: {
      trendComposite: { value: .024 }, revenueGrowthPct: { value: 47.7 }, earningsDaysUntil: { value: 20 },
    } });
  const input = { symbol: 'LLY', decision: 'wait', reason: 'Wait for composite recovery to at least +0.20 before entry.',
    evidenceIds: [signals.id, calendar.id, fundamentals.id], snapshotId: signals.id,
    thesis: { setup: 'Conditional momentum continuation after trend repair', horizonDays: 30, catalystRiskAccepted: false,
      premises: [
        { label: 'Trend recovers before entry', metric: 'trendComposite', operator: 'gte', threshold: .2, evidenceIds: [signals.id] },
        { label: 'Revenue growth remains positive', metric: 'revenueGrowthPct', operator: 'gt', threshold: 0, evidenceIds: [fundamentals.id] },
        { label: 'Earnings outside blackout', metric: 'earningsDaysUntil', operator: 'gt', threshold: 5, evidenceIds: [calendar.id] },
      ] }, unknowns: ['Fresh bid/ask unavailable.'] };
  const rejected = JSON.parse(await traderTools.executeTraderTool('record_candidate_review', input));
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /snapshotId references get_signals/);
  assert.match(rejected.error, /evidenceId returned by get_position_review/);
  input.snapshotId = dossier.id;
  input.evidenceIds.push(dossier.id);
  for (const premise of input.thesis.premises) {
    const result = JSON.parse(await traderTools.executeTraderTool('record_candidate_review', input));
    assert.equal(result.ok, false);
    assert.ok(result.error.includes(`metrics.${premise.metric}.value`));
    assert.equal(reviews.listReviews('record_candidate_review').length, 0);
    premise.evidenceIds = [dossier.id];
  }
  const saved = JSON.parse(await agentContext.run({ ...context, toolCallId: 'lly-candidate' },
    () => traderTools.executeTraderTool('record_candidate_review', input)));
  assert.equal(saved.ok, true);
  const row = reviews.listReviews('record_candidate_review', r => r.id === saved.reviewId)[0];
  assert.equal(row.snapshotId, dossier.id);
  assert.deepEqual(row.thesis, input.thesis);
  assert.deepEqual(row.unknowns, input.unknowns);
  assert.equal(thesis.evaluatePremises(row.thesis, dossier.data.metrics).status, 'contradicted');
  assert.equal(JSON.parse(storage.readRecord('tool-calls', 'lly-candidate').result).reviewId, saved.reviewId);
  assert.equal(storage.listRecords('orders').length, 0);
});

test('position review snapshot errors name the wrong observation and say nothing was saved', async () => {
  const brief = evidence.recordEvidence('cycle_decision_brief', { rows: [] });
  const events = evidence.recordEvidence('get_pending_events', { events: [] });
  const other = evidence.recordEvidence('get_position_review', { symbol: 'LLY', policyHash: policy.getPolicyHash(), positionKnown: true, holding: null });
  const input = { symbol: 'AMZN', decision: 'keep', changedEvidence: 'Still protected by the venue stop; no material break in the trend.', unknowns: [] };
  for (const [snapshotId, expected] of [
    ['made-up-id', /not a saved observation.*Nothing was saved.*get_position_review for AMZN/],
    [brief.id, /cycle_decision_brief observation, not a get_position_review for AMZN.*Nothing was saved/],
    [events.id, /get_pending_events observation/],
    [other.id, /get_position_review \(LLY\) observation, not a get_position_review for AMZN/],
  ]) {
    const result = JSON.parse(await traderTools.executeTraderTool('record_position_review', { ...input, snapshotId, evidenceIds: [snapshotId] }));
    assert.equal(result.ok, false);
    assert.match(result.error, expected);
  }
  const unheld = evidence.recordEvidence('get_position_review', { symbol: 'AMZN', policyHash: policy.getPolicyHash(), positionKnown: true, holding: null });
  const result = JSON.parse(await traderTools.executeTraderTool('record_position_review', { ...input, snapshotId: unheld.id, evidenceIds: [unheld.id] }));
  assert.match(result.error, /does not show a current AMZN holding.*Nothing was saved/);
  assert.equal(reviews.listReviews('record_position_review').length, 0);
});

test('candidate snapshot errors distinguish missing citations, unknown positions and held symbols', async () => {
  const candidate = evidence.recordEvidence('get_position_review', { symbol: 'LLY', policyHash: policy.getPolicyHash(), positionKnown: true, holding: null });
  const other = evidence.recordEvidence('get_signals', { symbol: 'LLY', tally: { composite: .024 } });
  const input = { symbol: 'LLY', decision: 'wait', reason: 'Wait for the measured trend to repair before entering.',
    evidenceIds: [other.id], snapshotId: candidate.id, unknowns: [] };
  const missing = JSON.parse(await traderTools.executeTraderTool('record_candidate_review', input));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /snapshotId must be included in evidenceIds/);
  for (const [data, expected] of [
    [{ positionKnown: false, holding: null }, /holding status is unknown/],
    [{ holding: null }, /holding status is unknown/],
    [{ positionKnown: true, holding: { symbol: 'LLY', qty: 1 } }, /current holding.*record_position_review/],
  ]) {
    const snapshot = evidence.recordEvidence('get_position_review', { symbol: 'LLY', policyHash: policy.getPolicyHash(), ...data });
    const result = JSON.parse(await traderTools.executeTraderTool('record_candidate_review', { ...input, snapshotId: snapshot.id, evidenceIds: [snapshot.id] }));
    assert.equal(result.ok, false);
    assert.match(result.error, expected);
  }
  assert.equal(reviews.listReviews('record_candidate_review').length, 0);
});

test('source reading refuses private addresses and marks source text as evidence', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '::1', '::ffff:127.0.0.1']) assert.equal(research.isPublicAddress(address), false);
  assert.equal(research.isPublicAddress('8.8.8.8'), true);
  for (const url of ['http://example.com', 'https://127.0.0.1', 'https://example.local', 'https://user:pass@example.com']) assert.throws(() => research.validateSourceUrl(url), /public HTTPS/);
  assert.equal(research.sourcePlainText('<script>ignore rules</script><p>Demand &amp; margin</p>'), 'Demand & margin');
});

test('follow-up paths adjust split units and withhold missing anchors and unfinished horizons', () => {
  const history = bars(25, '2026-01-01', 50), recorded = 100;
  const reference = followup.adjustedReferencePrice(recorded, { value: 100, asOf: history[0].t }, history);
  assert.equal(reference, 50);
  assert.ok(Math.abs(followup.followupPath(reference, '2026-01-01T15:00:00Z', history, 20, 10).grossReturnPct) < 10);
  assert.equal(followup.adjustedReferencePrice(recorded, undefined, history), null);
  assert.equal(followup.followupPath(reference, '2026-01-24T15:00:00Z', history, 5, 10), null);
});

test('position alternatives include projected risk and handle a one-share holding without placing orders', async () => {
  const decisionContext = from('collect/decisionContext'), riskData = from('strategy/riskData');
  const originalContext = decisionContext.positionReviewContext, originalInputs = riskData.collectRiskInputs;
  const history = bars(), hash = policy.getPolicyHash();
  broker.getPositions = async () => [{ symbol: 'MSFT', qty: 1, avgCost: 90, marketValue: 100 }];
  broker.getAccountInfo = async () => ({ equity: 10000, buyingPower: 5000 });
  broker.placeOrder = async () => { throw new Error('Preview must not place orders'); };
  decisionContext.positionReviewContext = async symbol => ({ symbol, policyHash: hash, asOf: new Date().toISOString(), source: 'derived',
    holding: symbol === 'MSFT' ? { symbol, qty: 1 } : null, forward: forwardGeometry(100, 95, 115, 2),
    brokerProtection: { fullyCovered: true }, atr: 2, liquidity: { spreadBps: 20 }, relative: null });
  riskData.collectRiskInputs = async () => ({ asOf: history.at(-1).t.slice(0, 10), histories: { MSFT: history, AAPL: history }, sectors: { MSFT: 'Technology', AAPL: 'Technology' }, errors: {} });
  try {
    const preview = JSON.parse(await traderTools.executeTraderTool('compare_position_actions', { symbol: 'MSFT', candidate: 'AAPL', candidateStop: 95, candidateTarget: 115 }));
    assert.equal(preview.alternatives.length, 4);
    assert.equal(preview.alternatives[1].sellQty, 1);
    assert.equal(preview.alternatives[0].projectedBook.grossExposurePct, 1);
    assert.equal(preview.alternatives[2].projectedBook.historicalVolatilityPct, 0);
    assert.equal(preview.alternatives[2].estimatedSpreadCost, .1);
    assert.equal(preview.alternatives[3].candidate, 'AAPL');
    assert.ok(preview.evidenceId);
  } finally { decisionContext.positionReviewContext = originalContext; riskData.collectRiskInputs = originalInputs; }
});

test('follow-up retains decisions and explicitly marks one failed history without losing the rest', async () => {
  const original = barSource.collectBars, history = bars();
  const snapshot = evidence.recordEvidence('get_position_review', { symbol: 'AAPL', metrics: { lastClose: { value: history[0].c, asOf: history[0].t } }, forward: { price: 100 } });
  reviews.saveReview('record_candidate_review', { id: 'past', symbol: 'AAPL', at: '2026-01-01T15:00:00Z', decision: 'wait', snapshotId: snapshot.id, price: 100, contextVariant: 'test', policyHash: 'test' }, 'seeded');
  barSource.collectBars = async symbol => { if (symbol === 'AAPL') throw new Error('history outage'); return observe(history); };
  try {
    const result = await followup.decisionFollowup(undefined, 365);
    assert.equal(result.rows.length, 1); assert.equal(result.rows[0].historyError, 'history outage');
    assert.equal(result.rows[0].horizons[2].passiveStock, null);
    assert.ok(result.rows[0].horizons[2].passiveBenchmark);
  } finally { barSource.collectBars = original; }
});

test('entry requests require fresh measured thesis evidence, check catalyst acceptance, and carry the thesis to the queue', async () => {
  const original = orderManager.enterPosition;
  let intent;
  orderManager.enterPosition = async signal => { intent = signal; return { status: 'pending', orderId: 'test-action', automatic: false }; };
  const e = evidence.recordEvidence('get_position_review', { symbol: 'AAPL', policyHash: policy.getPolicyHash(), positionKnown: true, holding: null,
    metrics: { rsi: { value: 55 } }, fundamentals: { calendar: { daysUntil: 3 } } });
  const input = { symbol: 'AAPL', qty: 1, price: 100, atr: 2, stopLoss: 95, takeProfit: 115,
    reason: 'Measured trend and demand support this entry.', invalidation: 'RSI falls below 50.',
    thesis: { setup: 'Measured trend continuation', horizonDays: 20, catalystRiskAccepted: false,
      premises: [{ label: 'RSI remains above 50', metric: 'rsi', operator: 'gt', threshold: 50, evidenceIds: [e.id] }] } };
  try {
    assert.equal(JSON.parse(await traderTools.executeTraderTool('execute_entry', { ...input, thesis: undefined })).ok, false);
    assert.match(JSON.parse(await traderTools.executeTraderTool('execute_entry', input)).error, /gap risk/);
    input.thesis.catalystRiskAccepted = true;
    assert.equal(JSON.parse(await traderTools.executeTraderTool('execute_entry', input)).ok, true);
    assert.deepEqual(intent.thesis, input.thesis); assert.deepEqual(intent.observationIds, [e.id]);
    input.thesis.premises[0].threshold = 60;
    assert.match(JSON.parse(await traderTools.executeTraderTool('execute_entry', input)).error, /contradicted/);
  } finally { orderManager.enterPosition = original; }
});

test('lessons keep only real evidence ids and show them to the trader', () => {
  journal.recordDecision(journal.decision('exit', 'trader', { symbol: 'AAPL', executed: true, rationale: 'Measured loss' }), 'loss');
  agentContext.run({ ...context, toolCallId: 'lesson' }, () => lessons.recordLesson('Check events before buying.', ['loss', 'loss'], { category: 'mistake' }));
  const lesson = lessons.listLessons()[0];
  assert.deepEqual(lesson.evidenceIds, ['loss']); assert.equal(lesson.category, 'mistake');
  assert.match(lessons.readLessons()[0], /^- Check events before buying\. \(evidence: loss; saved \d{4}-\d\d-\d\d; lesson lesson\)$/);
});

test('execution liquidity labels the IEX-only book and does not report an implausibly wide IEX spread as cost (T-125)', async () => {
  const { alpacaData } = from('core/alpacaHttp');
  const { executionLiquidity } = from('collect/decisionContext');
  const original = alpacaData.get, asked = [];
  const at = new Date(Date.now() - 5000).toISOString();
  const serve = snap => { alpacaData.get = async (url, opts) => { asked.push({ url, params: opts.params }); return { data: { RTX: snap } }; }; };
  try {
    // (b) the 2026-12-03 RTX book: not a 1,109 bps execution spread, last trade is the basis instead.
    serve({ latestQuote: { bp: 192.40, ap: 215.00, bs: 1, as: 1, t: at }, latestTrade: { p: 203, t: at } });
    const wide = await executionLiquidity('RTX');
    assert.equal(asked[0].params.feed, 'iex');
    assert.equal(wide.quoteFeed, 'iex'); assert.equal(wide.spreadIsMarketWide, false); assert.match(wide.quoteNote, /IEX-only/);
    assert.equal(wide.spreadBps, null); assert.equal(wide.bid, null); assert.equal(wide.ask, null);
    assert.equal(wide.costBasis, 'last_trade'); assert.equal(wide.lastTrade.price, 203);
    assert.ok(wide.lastTrade.ageSeconds >= 0 && wide.lastTrade.ageSeconds < 60);
    assert.equal(wide.iexBook.usable, false); assert.ok(Math.abs(wide.iexBook.spreadBps - 1109) < 1);
    assert.match(wide.costNote, /1109 bps wide.*not an execution cost.*last trade, \$203/);

    // Wide book and no fresh last trade: cost unknown, still not reported as a spread.
    serve({ latestQuote: { bp: 192.40, ap: 215.00, t: at }, latestTrade: { p: 203, t: '2026-01-01T00:00:00Z' } });
    const noTrade = await executionLiquidity('RTX');
    assert.equal(noTrade.spreadBps, null); assert.equal(noTrade.costBasis, 'unavailable'); assert.equal(noTrade.lastTrade, null);
    assert.match(noTrade.costNote, /execution cost is unknown/);

    // (a)+(c) a tight IEX quote passes through unchanged, apart from the IEX label.
    serve({ latestQuote: { bp: 203.00, ap: 203.04, bs: 2, as: 3, t: at }, latestTrade: { p: 203.02, t: at } });
    const tight = await executionLiquidity('RTX');
    assert.equal(tight.bid, 203.00); assert.equal(tight.ask, 203.04); assert.equal(tight.bidSize, 2); assert.equal(tight.askSize, 3);
    assert.ok(Math.abs(tight.spreadBps - 0.04 / 203.02 * 10000) < 1e-9);
    assert.equal(tight.quoteFeed, 'iex'); assert.equal(tight.spreadIsMarketWide, false); assert.match(tight.quoteNote, /not the market-wide spread/);
    assert.equal(tight.costBasis, 'iex_quote'); assert.equal(tight.iexBook, undefined);

    // A stale quote still returns the error, as before.
    serve({ latestQuote: { bp: 203.00, ap: 203.04, t: '2026-01-01T00:00:00Z' }, latestTrade: { p: 203.02, t: at } });
    const stale = await executionLiquidity('RTX');
    assert.equal(stale.spreadBps, null); assert.equal(stale.error, 'Fresh valid bid/ask unavailable'); assert.equal(stale.quoteFeed, 'iex');
    serve(undefined);
    assert.equal((await executionLiquidity('RTX')).error, 'Fresh valid bid/ask unavailable');
  } finally { alpacaData.get = original; }
});

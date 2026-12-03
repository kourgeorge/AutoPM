const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autotrade-agent-audit-')),
  BROKER: 'alpaca', HEADLESS: '1', AI_PROVIDER: 'ollama', AI_API_KEY: 'audit',
  ALPACA_KEY_ID: 'audit', ALPACA_SECRET_KEY: 'audit',
  ALPACA_BASE_URL: 'https://paper-api.alpaca.markets',
});
require('ts-node/register');
const denyNetwork = () => { throw new Error('Unexpected network access in agent audit'); };
require('node:http').request = denyNetwork;
require('node:https').request = denyNetwork;
global.fetch = denyNetwork;
const from = name => require(root + '/src/' + name);
const storage = from('core/storage');
const state = from('state/state');
const policy = from('policy/load');
const model = from('core/modelProvider');
model.createModelProvider = () => ({ chat: async () => { throw new Error('Set audit provider'); } });
const traderTools = from('tools/traderTools');
const chartTools = from('tools/chartTools');
const { benchmark } = from('review/benchmark');
const orders = from('strategy/orderManager');
const actions = from('core/orders');
const journal = from('journal/journal');
const lessons = from('journal/lessons');
const events = from('features/eventBus');
const eventLog = from('features/alertLog');
const { ui } = from('ui/ui');
const { AssistantAgent } = from('agents/assistant');
const { Trader, buildCycleContext } = from('agents/trader');
const { Researcher, startResearch, researchStatus } = from('agents/researcher');
const { logger } = from('core/logger');
for (const name of ['info', 'warn', 'error', 'trade', 'tool']) logger[name] = () => {};
ui.reply = () => {};
ui.replyChart = () => {};
ui.setAssistantActivity = () => {};
traderTools.getAccountSnapshot = async () => ({ equity: 10000, cash: 10000, buyingPower: 10000, startOfDayEquity: 10000, dailyPnL: 0, dailyPnLPct: 0, maxPositions: 5 });
traderTools.getMarketStatusSnapshot = async () => ({ session: 'regular', etTime: '10:00', minutesUntilChange: 390, changeLabel: 'market close', countdownText: 'Regular close 16:00 ET (in 6h 30m); extended hours run to 20:00 ET.' });
traderTools.brokerOrderView = async () => ({ orders: [], byPosition: [], ordersWithoutPosition: [], stopMismatches: [] });
from('strategy/exposure').exposure = async () => ({ positions: [] });
const { broker } = from('broker');
broker.getAccountInfo = traderTools.getAccountSnapshot;
broker.getPositions = async () => [];
broker.getOpenOrders = async () => [];
const commands = from('core/requests');
const { agentContext } = from('core/agentContext');
const { runAgentLoop, compactMessages, readTrajectory } = from('agents/agentLoop');
const { ToolRegistry } = from('agents/toolRegistry');
const textResponse = () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'Done' }], usage: { inputTokens: 1, outputTokens: 1 } });
const toolResponse = calls => ({ stopReason: 'tool_use', content: calls.map(([name, input], index) => ({ type: 'tool_use', id: 'audit-' + index, name, input })), usage: { inputTokens: 1, outputTokens: 1 } });
beforeEach(() => {
  storage.resetStorage();
  state.updateState({ positionSnapshots: {}, accountId: 'alpaca:paper:audit', paused: false });
  policy.loadPolicy();
  events.resetEventRegistry();
});
after(() => storage.closeStorage());

test('assistant rejects trader-only tools and malformed tool inputs', async () => {
  let handoffs = 0;
  const assistant = new AssistantAgent(() => { handoffs++; });
  for (const name of ['write_lesson','ack_event','sleep','record_position_review']) {
    const result = JSON.parse(await assistant.executeTool(name, { symbol: 'AAPL' }));
    assert.match(result.error, /not permitted/);
  }
  for (const input of [null, {}, { message: 42 }, { message: 'x', extra: true }]) {
    assert.equal(JSON.parse(await assistant.executeTool('send_to_trader', input)).ok, false);
  }
  assert.equal(handoffs, 0);
  assert.equal(lessons.readLessons().length, 0);
});

test('assistant acts on the account directly: trade tools go through the same guards, controls are its own', async () => {
  let handoffs = 0, pausedTo = null;
  const assistant = new AssistantAgent(() => { handoffs++; }, { setPaused: p => { pausedTo = p; state.updateState({ paused: p }); } });
  const names = assistant.registry.definitions.map(t => t.name);
  for (const name of ['execute_entry','execute_exit','annotate_position','get_entry_plan','get_position_review','adopt_holding','rearm_protection','confirm_protection','reconcile_orders','set_trading_paused'])
    assert.ok(names.includes(name), 'assistant has ' + name);
  const run = (name, input) => agentContext.run({ role: 'assistant', requestId: 'chat-1', actorId: 'alice', toolCallId: 'chat-1:' + name }, () => assistant.executeTool(name, input));

  const exit = JSON.parse(await run('execute_exit', { symbol: 'AAPL', basis: 'operator_request', reason: 'The operator asked to sell the whole AAPL position now.' }));
  assert.equal(exit.rejectedBy, 'guard', 'an exit is still checked by the guard: nothing is held');
  assert.equal(exit.rule, 'no_position');

  assert.equal(JSON.parse(await run('set_trading_paused', { paused: true })).paused, true);
  assert.equal(pausedTo, true);
  assert.equal(JSON.parse(await run('set_trading_paused', { paused: false })).paused, false);

  const adopt = JSON.parse(await run('adopt_holding', { symbol: 'AAPL', stop: 90 }));
  assert.equal(adopt.ok, false, 'adoption keeps its own checks (no such holding)');
  assert.equal(handoffs, 0, 'none of this goes through the trader');
});

test('assistant settings reads are fresh, local and unaffected by conflicting playbook prose', async () => {
  let handoffs = 0;
  const assistant = new AssistantAgent(() => { handoffs++; });
  const before = policy.getPolicySnapshot();
  const original = JSON.parse(await assistant.executeTool('get_strategy_settings', {}));
  assert.equal(original.profile, 'Balanced');
  assert.equal(original.risk.riskPerTradePctOfEquity, 0.5);
  const next = structuredClone(before.policy);
  next.risk.riskPerTradePct = 0.35;
  next.automation.level.entry = 'auto';
  const changed = policy.saveStrategy(next, before.hash, before.playbook + '\nLegacy note: risk per trade is 9%.');
  const fresh = JSON.parse(await assistant.executeTool('get_strategy_settings', {}));
  assert.equal(fresh.profile, 'Custom');
  assert.equal(fresh.risk.riskPerTradePctOfEquity, 0.35);
  assert.equal(fresh.strategyHash, changed.hash);
  assert.equal(fresh.automation.entries, 'Automatic approval');
  assert.doesNotMatch(fresh.summary, /9%/);
  assert.equal(policy.getPolicyHash(), changed.hash);
  assert.equal(handoffs, 0);
  assert.equal(JSON.parse(await assistant.executeTool('get_strategy_settings', { activate: true })).ok, false);
});

test('get_strategy_settings shows recent settings changes with their reasons', async () => {
  const assistant = new AssistantAgent(() => assert.fail('Reading settings must not wake the trader'));
  const { updateTradingSettings } = from('policy/mutate');
  const result = updateTradingSettings({ minRewardRisk: 2, reason: 'x' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const raw = await assistant.executeTool('get_strategy_settings', {});
  assert.match(raw, /"reason":"x"/);
  const latest = JSON.parse(raw).recentChanges[0];
  assert.equal(latest.version, result.version);
  assert.equal(latest.source, 'assistant');
  assert.ok(latest.changed.some(line => /risk\.minRewardRisk: .* → 2/.test(line)));
});

test('assistant saves requested settings changes and refuses invalid ones', async () => {
  const assistant = new AssistantAgent(() => assert.fail('Settings changes must not wake the trader'));
  const before = policy.getPolicySnapshot();
  const values = { riskPerTradePct: 0.75, targetVolatilityPct: 20, minRewardRisk: 2.5, maxSectorWeightPct: 20 };
  const result = JSON.parse(await assistant.executeTool('update_trading_settings', values));
  assert.equal(result.ok, true);
  assert.ok(result.applied.some(line => /riskPerTradePct: 0\.5 → 0\.75/.test(line)));
  assert.equal(result.saved.risk.riskPerTradePctOfEquity, 0.75);
  assert.notEqual(policy.getPolicyHash(), before.hash);
  const fresh = JSON.parse(await assistant.executeTool('get_strategy_settings', {}));
  assert.equal(fresh.risk.riskPerTradePctOfEquity, 0.75);
  assert.equal(fresh.risk.annualizedPortfolioVolatilityTargetPct, 20);
  assert.deepEqual(policy.getPolicy().automation, before.policy.automation);
  const hash = policy.getPolicyHash();
  assert.equal(JSON.parse(await assistant.executeTool('update_trading_settings', { riskPerTradePct: 50 })).ok, false);
  assert.equal(policy.getPolicyHash(), hash);
  assert.equal(commands.pendingRequests('trader').length, 0);
  policy.saveStrategy(before.policy, hash, before.playbook);
});

test('a settings explanation reaches the account conversation without a trader handoff', async () => {
  const assistant = new AssistantAgent(() => assert.fail('No trader action was requested'));
  let rounds = 0;
  assistant.provider = { chat: async request => {
    assert.match(request.systemPrompt, /Read get_strategy_settings afresh/);
    assert.match(request.systemPrompt, /Settings questions do not wake the trader/);
    assert.ok(request.tools.some(tool => tool.name === 'get_strategy_settings'));
    if (rounds++ === 0) return toolResponse([['get_strategy_settings', {}]]);
    const result = request.messages.flatMap(m => m.content).find(b => b.type === 'tool_result');
    const settings = JSON.parse(result.content);
    assert.equal(settings.truncated, undefined);
    return { ...textResponse(), content: [{ type: 'text', text: settings.summary }] };
  } };
  const hash = policy.getPolicyHash();
  const receipt = assistant.handleMessage('Explain my strategy settings clearly', 'alice');
  await assistant.active;
  const command = commands.getRequest(receipt.id);
  assert.equal(command.status, 'completed');
  assert.match(command.result, /Saved strategy: Balanced/);
  assert.match(command.result, /0.5% of equity at the planned stop/);
  assert.match(command.result, /Human approval|human approval/);
  assert.ok(storage.readActivity(0, 100).some(entry => entry.kind === 'reply' && entry.source === 'assistant' && entry.text.includes(command.result)));
  commands.updateRequest(commands.enqueueRequest('trader', 'Review', 'system').id, { status: 'completed', result: 'Review completed; no trade action was queued.' });
  assert.ok(!storage.readActivity(0, 1000).some(entry => entry.kind === 'reply' && /no trade action/.test(entry.text)), 'trader results are not chat replies');
  assert.ok(storage.readActivity(0, 1000).some(entry => entry.kind === 'log' && entry.source === 'trader' && /no trade action/.test(entry.text)));
  assert.equal(policy.getPolicyHash(), hash);
  assert.equal(commands.pendingRequests('trader').length, 0);
});

test('a failed chart returns a paired error and the assistant can answer the next message', async () => {
  let rounds = 0;
  const trader = new Trader();
  const assistant = new AssistantAgent(message => trader.wake(message));
  const realChart = chartTools.executeChartTool;
  chartTools.executeChartTool = async () => { throw new Error('Chart unavailable'); };
  assistant.provider = { chat: async request => {
    if (rounds++ === 0) return toolResponse([['send_to_trader', { message: 'Review AAPL' }], ['show_price_history', { symbol: 'AAPL' }]]);
    const assistant = request.messages.find(m => m.role === 'assistant');
    assert.equal(assistant.content.filter(b => b.type === 'tool_use').length, 2);
    const results = request.messages.flatMap(m => m.content).filter(b => b.type === 'tool_result');
    assert.equal(results.length, 2); assert.match(results[1].content, /Chart unavailable/);
    return textResponse();
  } };
  try {
    const first = assistant.handleMessage('Review AAPL and chart it', 'alice');
    await assistant.active;
    assert.equal(commands.getRequest(first.id).status, 'completed');
    assert.equal(commands.pendingRequests('trader')[0].actorId, 'alice');
    const second = assistant.handleMessage('What happened?', 'bob');
    await assistant.active;
    assert.equal(commands.getRequest(second.id).status, 'completed');
    // The second chat continues from the first chat's saved turn.
    const firstTurn = storage.readRecord('trajectories', first.id).messages, secondTurn = storage.readRecord('trajectories', second.id).messages;
    assert.deepEqual(secondTurn.slice(0, firstTurn.length), compactMessages(firstTurn, 24000));
    assert.match(JSON.stringify(secondTurn.at(-2) ?? secondTurn.at(-1)), /What happened\?/);
  } finally { chartTools.executeChartTool = realChart; }
});

test('failed trader requests remain durable with their instruction and explicit outcome', async () => {
  const trader = new Trader();
  const receipt = trader.wake('Review AAPL now');
  trader.provider = { chat: async () => { throw new Error('Model unavailable'); } };
  await trader.runCycle();
  const command = commands.getRequest(receipt.requestId);
  assert.equal(command.text, 'Review AAPL now');
  assert.equal(command.status, 'failed');
  assert.match(command.result, /Model unavailable/);
  assert.equal(storage.readRecord('trajectories', command.id).status, 'failed');
});

test('sleep rejects later calls and truncated model output executes no tools', async () => {
  const trader = new Trader();
  trader.provider = { chat: async () => toolResponse([['sleep', { reason: 'Finished' }], ['write_lesson', { lesson: 'Do not save', evidenceIds: [] }]]) };
  const receipt = trader.wake('Review');
  await trader.runCycle();
  assert.equal(lessons.readLessons().length, 0);
  const request = storage.readRecord('requests', receipt.requestId);
  assert.deepEqual(request.wokenBy, ['startup', 'message'], 'the cycle records what woke it');
  assert.ok(Array.isArray(request.eventIds), 'and which events it was shown');
  assert.equal(storage.readRecord('tool-calls', `${receipt.requestId}:1:0`).kind, 'housekeeping', 'each tool call records its kind');
  const stored = storage.readRecord('trajectories', receipt.requestId);
  assert.match(stored.messages.at(-1).content[1].content, /^\[Saved as receipt /, 'the saved trajectory keeps the receipt id, not a copy of the result');
  const turn = readTrajectory(receipt.requestId);
  assert.match(turn.messages.at(-1).content[1].content, /not executed/);
  let executed = 0;
  const registry = new ToolRegistry([{ name: 'write', description: 'test', input_schema: { type: 'object', properties: {}, required: [] } }], async () => { executed++; return '{}'; });
  const result = await runAgentLoop({ context: { requestId: 'truncated', actorId: 'test', role: 'trader' }, registry,
    provider: { chat: async () => ({ ...toolResponse([['write', {}]]), stopReason: 'max_tokens' }) },
    systemPrompt: '', messages: async () => [], maxTokens: 100 });
  assert.equal(result.status, 'failed'); assert.equal(executed, 0);
});
test('full tool receipts survive reload while model context stays bounded', async () => {
  const output = JSON.stringify({ observations: 'long observation '.repeat(1500), end: 'complete' });
  let executions = 0, modelCalls = 0;
  const registry = new ToolRegistry([{ name: 'read', description: 'audit', input_schema: { type: 'object', properties: {}, required: [] } }], async () => { executions++;return output; });
  const run = await runAgentLoop({ context: { requestId: 'full-receipt', actorId: 'test', role: 'assistant' }, registry,
    provider: { chat: async request => {
      if (modelCalls++ === 0) return toolResponse([['read', {}]]);
      const receipt = request.messages.flatMap(m => m.content).find(b => b.type === 'tool_result');
      assert.equal(JSON.parse(receipt.content).truncated, true);
      return textResponse();
    } }, messages: async () => [], systemPrompt: '', maxTokens: 100 });
  assert.equal(run.status, 'completed');assert.equal(executions, 1);
  storage.closeStorage();
  const receipt = storage.readRecord('tool-calls', 'full-receipt:1:0');
  assert.equal(receipt.result, output);assert.ok(receipt.startedAt);assert.ok(receipt.finishedAt);
});

test('a long turn is trimmed to fit the whole-request cap instead of failing', async () => {
  // Each result is just under the 10k per-result bound; 40 of them exceed the 200k cap.
  const output = 'x'.repeat(9500);
  const { REQUEST_CHAR_LIMIT } = from('core/modelBudget');
  const tools = Array.from({ length: 30 }, (_, i) => ({ name: 'read' + i, description: 'audit '.repeat(200), input_schema: { type: 'object', properties: {}, required: [] } }));
  const registry = new ToolRegistry(tools, async () => output);
  const systemPrompt = 'rules '.repeat(2000);
  let calls = 0, largest = 0;
  const run = await runAgentLoop({ context: { requestId: 'long-turn', actorId: 'test', role: 'trader' }, registry,
    provider: { chat: async request => {
      largest = Math.max(largest, JSON.stringify(request).length);
      return ++calls <= 40 ? toolResponse([['read0', {}]]) : textResponse();
    } }, messages: async () => [{ role: 'user', content: [{ type: 'text', text: 'Review' }] }], systemPrompt, maxTokens: 100 });
  assert.equal(run.status, 'completed', run.error);
  assert.ok(largest <= REQUEST_CHAR_LIMIT, `largest request ${largest} chars`);
});

test('critical observation remains open and acting requires a linked action', async () => {
  const p = policy.getPolicy(), tick = { cooldowns: {}, armed: new Set(), dirty: false };
  const hit = { symbol: 'AAPL', cooldownKey: 'audit:stop', severity: 'critical', headline: 'Below stop', evidence: {}, crossing: { level: 90, threshold: 95, direction: 'below', band: 1 } };
  const [event] = events.processHits('stop_breach', [hit], p, tick);
  const bad = JSON.parse(await traderTools.executeTraderTool('ack_event', { id: event.id, disposition: 'acting' }));
  assert.match(bad.error, /orderId/);
  events.ackEvent(event.id, 'acknowledged', 'Observed');
  assert.equal(events.getPendingEvents().length, 1);
  const action = actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', reason: 'Below stop', params: { qty: 2 }, eventId: event.id, automatic: true, timeoutMs: 60000 });
  events.ackEvent(event.id, 'acting', 'Exit queued', action.id);
  assert.equal(events.getPendingEvents()[0].handling, 'order_pending');
  actions.transitionOrder(action.id, 'failed', { result: { error: 'Cannot execute' } });
  assert.equal(events.getPendingEvents()[0].handling, 'observed');
  assert.equal(events.getPendingEvents()[0].ackedAt, null);
  assert.equal(storage.readRecords('alerts').find(e => e.id === event.id).handling, 'observed', 'event.jsonl records the handling');
});

test('a finished child request is an event for a trader parent and a chat reply for an assistant parent', () => {
  const { publishRequestFinished } = from('features/requestFinished');
  const stop = commands.onRequestFinished(publishRequestFinished);
  try {
    const cycle = commands.enqueueRequest('trader', 'Review', 'system');
    const research = agentContext.run({ role: 'trader', requestId: cycle.id, actorId: 'system', toolCallId: 'ask-research' }, () => startResearch('PLTR', 'system'));
    assert.equal(research.parentId, cycle.id);
    commands.updateRequest(research.id, { status: 'completed', result: 'Wait: no entry yet.' });
    const event = events.getPendingEvents().find(e => e.kind === 'request_finished');
    assert.equal(event?.severity, 'urgent'); assert.equal(event?.evidence.requestId, research.id);
    commands.updateRequest(research.id, { status: 'completed', result: 'Wait: no entry yet.' });
    assert.equal(events.getPendingEvents().filter(e => e.kind === 'request_finished').length, 1, 'announced once');
    const chat = commands.enqueueRequest('assistant', 'Tell the trader to review AAPL');
    const sent = agentContext.run({ role: 'assistant', requestId: chat.id, actorId: 'alice', toolCallId: 'relay' }, () => commands.enqueueRequest('trader', 'Review AAPL'));
    commands.updateRequest(sent.id, { status: 'completed', result: 'Reviewed AAPL; holding.' });
    assert.ok(storage.readActivity(0, 1000).some(e => e.kind === 'reply' && e.text === 'The trader request you sent finished: Reviewed AAPL; holding.'));
  } finally { stop(); }
});

test('an operator request is a direct turn: short briefing, its own answer in the chat, urgent events reviewed after', async () => {
  const chat = commands.enqueueRequest('assistant', 'protect the ibm brackets');
  const sent = agentContext.run({ role: 'assistant', requestId: chat.id, actorId: 'alice', toolCallId: 'relay-ibm' }, () => commands.enqueueRequest('trader', 'Protect IBM'));
  events.publishDiscrete('position_drop', { symbol: 'IBM', cooldownKey: 'audit:ibm-drop', severity: 'urgent', headline: 'IBM fell', evidence: {} }, policy.getPolicy());
  const answer = 'I could not protect IBM: exit order ad3 is unknown and blocks new stops for IBM. Mark it failed on the Orders page and the stop is re-armed.';
  let round = 0, briefing = '';
  const trader = new Trader();
  trader.provider = { chat: async ({ messages }) => {
    briefing ||= messages[0].content[0].text;
    return round++ === 0 ? toolResponse([['sleep', { reason: 'done' }]]) : toolResponse([['sleep', { reason: 'done', answer }]]);
  } };
  await trader.runCycle();
  assert.match(briefing, /OPERATOR REQUEST/);
  assert.match(briefing, /Protect IBM/);
  assert.match(briefing, /operator wrote: "protect the ibm brackets"/, 'the operator\'s own words travel with the relay');
  assert.doesNotMatch(briefing, /=== MACHINE EVENTS|=== RECENT DECISIONS|PORTFOLIO CONTEXT/, 'no full-cycle briefing');
  const first = JSON.parse(storage.readRecord('tool-calls', `${sent.id}:1:0`).result);
  assert.equal(first.ok, false, 'a sleep with no answer is refused while the operator waits');
  assert.match(first.error, /waiting for a reply/);
  const done = storage.readRecord('requests', sent.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.result, answer);
  assert.deepEqual(done.eventIds, [], 'a direct turn is not shown the event queue');
  assert.ok(storage.readActivity(0, 1000).some(e => e.kind === 'reply' && e.text === 'The trader request you sent finished: ' + answer), 'the answer reaches the chat');
  assert.equal(trader.wakePending, true, 'the urgent event gets a scheduled review straight after');

  const scheduled = commands.enqueueRequest('trader', 'Review', 'system');
  const ok = JSON.parse(await asTool('trader', scheduled.id, 'sleep-sched', 'sleep', { reason: 'nothing to do' }, () => traderTools.executeTraderTool('sleep', { reason: 'nothing to do' })));
  assert.equal(ok.ok, true, 'no operator, no answer needed');
});

test('a direct question can be answered in plain text, with no tool call', async () => {
  const sent = commands.enqueueRequest('trader', 'Why are you still holding COST?', 'alice');
  const trader = new Trader();
  trader.provider = { chat: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'COST is above its stop and the trend holds; I keep it.' }], usage: { inputTokens: 1, outputTokens: 1 } }) };
  await trader.runCycle();
  const done = storage.readRecord('requests', sent.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.result, 'COST is above its stop and the trend holds; I keep it.');
  assert.equal(trader.wakePending, false, 'nothing urgent, no extra review');
});

test('a repeated request reuses its action, and each status change adds a step to the action history', () => {
  const context = { role: 'trader', requestId: 'dedup-request', actorId: 'alice' };
  const make = () => agentContext.run(context, () => actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', reason: 'audit', timeoutMs: 60000, params: { qty: 1 } }));
  const first = make();
  actions.decideOrder(first.id, 'reject', 'human', 'Not now', 'alice');
  const again = make();
  assert.equal(again.id, first.id, 'the same request and intent resolve to the same action, even once it is closed');
  const saved = actions.getOrder(first.id);
  assert.equal(saved.dedupKeys.length, 1);
  assert.deepEqual(saved.history.map(s => s.transition), ['created', 'rejected']);
  assert.equal(saved.history[1].rejectReason, 'Not now');
});

test('an answered event is journalled as skip for a stock you do not hold; for a held stock the note stays on the alert', async () => {
  const p = policy.getPolicy(), tick = { cooldowns: {}, armed: new Set(), dirty: false };
  const hit = symbol => ({ symbol, cooldownKey: 'kind:' + symbol, severity: 'urgent', headline: 'Review ' + symbol, evidence: {}, crossing: { level: 90, threshold: 95, direction: 'below', band: 1 } });
  const [held, notHeld] = events.processHits('ema_cross_down', [hit('AAPL'), hit('LLY')], p, tick);
  state.updateState({ positionSnapshots: { AAPL: { symbol: 'AAPL', entryDecisionId: 'entry-1' } } });
  for (const e of [held, notHeld]) assert.equal(JSON.parse(await traderTools.executeTraderTool('ack_event', { id: e.id, disposition: 'acknowledged', note: 'Reviewed; no action needed' })).ok, true);
  const kindFor = id => journal.readDecisions().find(d => d.triggerEventId === id)?.kind;
  assert.equal(kindFor(held.id), undefined);
  assert.equal(eventLog.readAlertLog().find(e => e.id === held.id)?.ackNote, 'Reviewed; no action needed');
  assert.equal(kindFor(notHeld.id), 'skip');
});

test('an observed urgent event closes for a stock you do not hold, stays open for one you do, and journals once', async () => {
  const p = policy.getPolicy(), tick = { cooldowns: {}, armed: new Set(), dirty: false };
  const hit = (symbol, severity = 'urgent') => ({ symbol, cooldownKey: 'kind:' + symbol, severity, headline: 'Review ' + symbol, evidence: {}, crossing: { level: 90, threshold: 95, direction: 'below', band: 1 } });
  const [held, notHeld, critical] = events.processHits('ema_cross_down', [hit('AAPL'), hit('KO'), hit('LLY', 'critical')], p, tick);
  state.updateState({ positionSnapshots: { AAPL: { symbol: 'AAPL', entryDecisionId: 'entry-1' } } });
  const ack = id => traderTools.executeTraderTool('ack_event', { id, disposition: 'acknowledged', note: 'Reviewed; no entry' }).then(JSON.parse);
  for (const e of [held, notHeld, critical]) assert.equal((await ack(e.id)).ok, true);
  const open = () => events.getPendingEvents().map(e => e.id);
  assert.ok(open().includes(held.id), 'a held position keeps re-waking until it is dealt with');
  assert.ok(!open().includes(notHeld.id), 'nothing left to do on a stock you do not hold');
  assert.ok(open().includes(critical.id), 'critical events keep escalating');
  // Answering the still-open critical event again is not a new decision.
  assert.equal((await ack(critical.id)).ok, true);
  assert.equal(journal.readDecisions().filter(d => d.triggerEventId === critical.id).length, 1);
});

// Runs `fn` the way the agent loop runs a tool: inside its context, then merging the receipt fields.
function asTool(role, requestId, toolCallId, name, input, fn) {
  const save = result => {
    storage.saveRecord('tool-calls', toolCallId, { ...storage.readRecord('tool-calls', toolCallId), role, requestId, name, input,
      result: typeof result === 'string' ? result : JSON.stringify(result), startedAt: new Date().toISOString() });
    return result;
  };
  const result = agentContext.run({ role, requestId, actorId: 'system', toolCallId }, fn);
  return result instanceof Promise ? result.then(save) : save(result);
}
const savePlan = (id, requestId, symbol, allowed, rewardRisk, violations = [], role = 'trader', levels = { stopLoss: 516, takeProfit: 600 }) => storage.saveRecord('tool-calls', id, {
  name: 'get_entry_plan', role, requestId, kind: 'read', input: { symbol }, startedAt: new Date().toISOString(),
  result: JSON.stringify({ symbol, policyHash: policy.getPolicyHash(), allowed, maxQty: allowed ? 18 : 0, rewardRisk, violations, evidenceId: id,
    proposedLevels: { referencePrice: 541.15, ...levels } }) });

test('sleep is refused once while a plan or comparison has no decision; the cycle end journals what is still open', async () => {
  const rd = from('journal/reviewDecisions'), req = 'req-open';
  savePlan('plan-msft-1', req, 'MSFT', false, 1.91, [{ rule: 'reward_risk_too_low' }]);
  savePlan('plan-msft-2', req, 'MSFT', true, 2.21);
  savePlan('plan-crm', req, 'CRM', false, 1.92, [{ rule: 'reward_risk_too_low' }]);
  savePlan('plan-v', req, 'V', true, 2.05);
  savePlan('plan-pg', req, 'PG', true, 2.1, [], 'researcher');
  storage.saveRecord('tool-calls', 'cmp-aapl', { name: 'compare_position_actions', role: 'trader', requestId: req, input: { symbol: 'AAPL' }, result: '{}' });
  agentContext.run({ role: 'trader', requestId: req, actorId: 'system' }, () =>
    journal.recordDecision(journal.decision('entry', 'trader', { symbol: 'V', rationale: 'Entered' })));
  const sleep = () => asTool('trader', req, 'sleep-' + Math.random(), 'sleep', { reason: 'done' }, () => traderTools.executeTraderTool('sleep', { reason: 'done' }));
  const first = JSON.parse(await sleep());
  assert.equal(first.ok, false);
  assert.deepEqual(first.open.map(o => o.symbol).sort(), ['AAPL', 'CRM', 'MSFT'], 'entered V and researcher-only PG are not open');
  assert.equal(JSON.parse(await sleep()).ok, true, 'a second sleep always ends the cycle');
  assert.equal(rd.journalUnresolved(req), 3);
  const rows = journal.readDecisions({ filter: d => d.requestId === req && d.kind !== 'entry' });
  const msft = rows.find(d => d.symbol === 'MSFT');
  assert.equal(msft.kind, 'skip');
  assert.deepEqual(msft.entryPlan, { evidenceId: 'plan-msft-2', allowed: true, maxQty: 18, rewardRisk: 2.21, refusals: [] }, 'the last plan wins');
  assert.match(msft.rationale, /no reason recorded: you ran an entry plan.*allowed, up to 18 shares, reward:risk 2\.21/);
  assert.deepEqual(rows.find(d => d.symbol === 'CRM').entryPlan.refusals, ['reward_risk_too_low']);
  assert.equal(rows.find(d => d.symbol === 'AAPL').kind, 'hold');
  assert.equal(rd.journalUnresolved(req), 0, 'running it again writes nothing new');
});

test('a failed exit comparison on a stock the account does not hold opens no hold decision; a successful one still does', () => {
  const rd = from('journal/reviewDecisions'), req = 'req-cmp-failed';
  storage.saveRecord('tool-calls', 'cmp-ibm-failed', { name: 'compare_position_actions', role: 'trader', requestId: req, input: { symbol: 'IBM' },
    result: JSON.stringify({ error: 'A confirmed holding and fresh quote are required' }) });
  storage.saveRecord('tool-calls', 'cmp-aapl-ok', { name: 'compare_position_actions', role: 'trader', requestId: req, input: { symbol: 'AAPL' },
    result: JSON.stringify({ symbol: 'AAPL', alternatives: [] }) });
  const open = rd.unresolvedDecisions(req);
  assert.deepEqual(open.map(o => [o.symbol, o.kind]), [['AAPL', 'hold']], 'only the held, successfully compared AAPL is open');
  assert.equal(rd.journalUnresolved(req), 1);
  assert.ok(!journal.readDecisions({ filter: d => d.requestId === req }).some(d => d.symbol === 'IBM'), 'no hold IBM row');
});

test("a trader's candidate wait is a skip with its plan, written once per change; a researcher's is advice", () => {
  const { saveCandidateReview } = from('review/decisionFollowup'), rd = from('journal/reviewDecisions');
  const review = (role, n, reason, decision = 'wait', rewardRisk = 1.91, levels) => {
    const req = 'req-cand-' + role, at = new Date().toISOString();
    storage.saveRecord('tool-calls', `snap-${role}-${n}`, { name: 'get_position_review', kind: 'read', input: { symbol: 'MSFT' }, finishedAt: at,
      result: JSON.stringify({ evidenceId: `snap-${role}-${n}`, symbol: 'MSFT', positionKnown: true, holding: null, policyHash: policy.getPolicyHash(), forward: { price: 541.15 } }) });
    savePlan(`plan-${role}-${n}`, req, 'MSFT', false, rewardRisk, [{ rule: 'reward_risk_too_low' }], role, levels);
    return asTool(role, req, `cand-${role}-${n}`, 'record_candidate_review', { symbol: 'MSFT' }, () =>
      saveCandidateReview('MSFT', decision, reason, [`snap-${role}-${n}`, `plan-${role}-${n}`], `snap-${role}-${n}`, { entryPlanId: `plan-${role}-${n}` }));
  };
  review('researcher', 1, 'Plan is 1.91:1, below the 2:1 minimum; wait.');
  review('trader', 1, 'Plan is 1.91:1, below the 2:1 minimum; wait for a pullback.');
  review('trader', 2, 'Still 1.91:1 and still extended; keep waiting for a pullback.');
  const rows = journal.readDecisions({ symbol: 'MSFT' });
  assert.equal(rows.length, 1, 'researcher advice and an unchanged restatement write nothing');
  assert.equal(rows[0].kind, 'skip'); assert.equal(rows[0].reviewDecision, 'wait');
  assert.match(rows[0].rationale, /^wait: Plan is 1\.91:1/);
  assert.equal(rows[0].entryPlan.rewardRisk, 1.91); assert.equal(rows[0].intendedTarget, 600);
  assert.deepEqual(rd.unresolvedDecisions('req-cand-trader'), [], 'a recorded review closes the plan');
  review('trader', 4, 'Re-ran the plan; same wait.', 'wait', 1.9102, { stopLoss: 516.05, takeProfit: 600.04 });
  assert.equal(journal.readDecisions({ symbol: 'MSFT' }).length, 1, 'levels a few cents off are the same decision');
  review('trader', 5, 'Stop is now far lower; still waiting.', 'wait', 1.6, { stopLoss: 500, takeProfit: 600 });
  assert.equal(journal.readDecisions({ symbol: 'MSFT' }).length, 2, 'a real move in the plan is a new row');
  review('trader', 3, 'Pullback arrived; the setup now supports a buy at these levels.', 'skip');
  assert.equal(journal.readDecisions({ symbol: 'MSFT' }).length, 3, 'a changed decision is a new row');
});

test('a kept holding is a hold row when the decision changes; an exit review holds the cycle until the order is sent', () => {
  const rd = from('journal/reviewDecisions'), { savePositionReview } = from('journal/thesis'), req = 'req-hold';
  state.updateState({ positionSnapshots: { AAPL: { symbol: 'AAPL', entryDecisionId: 'entry-1' } } });
  const review = (n, decision, changedEvidence) => {
    storage.saveRecord('tool-calls', 'psnap-' + n, { name: 'get_position_review', kind: 'read', input: { symbol: 'AAPL' }, finishedAt: new Date().toISOString(),
      result: JSON.stringify({ evidenceId: 'psnap-' + n, symbol: 'AAPL', positionKnown: true, managed: true, entryDecisionId: 'entry-1', holding: { qty: 5 }, policyHash: policy.getPolicyHash() }) });
    return asTool('trader', req, 'prev-' + n, 'record_position_review', { symbol: 'AAPL' }, () => savePositionReview({ symbol: 'AAPL', decision, changedEvidence,
      evidenceIds: ['psnap-' + n], snapshotId: 'psnap-' + n, unknowns: [], price: 100, contextVariant: 'decision-context-v1', policyHash: policy.getPolicyHash(), holdingHorizonDays: null }));
  };
  review(1, 'keep', 'Trend intact above the 50-day average; stop unchanged.');
  review(2, 'keep', 'Trend still intact; nothing material changed since the last review.');
  const holds = journal.readDecisions({ symbol: 'AAPL' });
  assert.equal(holds.length, 1); assert.equal(holds[0].kind, 'hold'); assert.equal(holds[0].reviewDecision, 'keep');
  assert.equal(from('journal/types').isTradeAction(holds[0]), false, 'a review hold is not a stop change');
  assert.deepEqual(rd.unresolvedDecisions(req), []);
  review(3, 'exit', 'Close broke below the 50-day average on heavy volume; thesis is done.');
  assert.equal(journal.readDecisions({ symbol: 'AAPL' }).length, 1, 'the exit order journals itself, not the review');
  assert.match(rd.unresolvedDecisions(req)[0].problem, /review says exit, but no exit order was sent/);
  agentContext.run({ role: 'trader', requestId: req, actorId: 'system' }, () =>
    journal.recordDecision(journal.decision('exit', 'trader', { symbol: 'AAPL', rationale: 'Thesis broken' })));
  assert.deepEqual(rd.unresolvedDecisions(req), []);
});

test('a tick with unreadable equity reports the invested share as unknown, not 0%', () => {
  const { computeTick } = from('features/compute'), { missing } = from('collect/types');
  const at = new Date().toISOString(), ok = value => ({ value, source: 'alpaca', fetchedAt: at, asOf: at });
  const raw = equity => ({ collectedAt: at,
    positions: ok([{ symbol: 'AAPL', qty: 10, avgEntryPrice: 100, marketValue: 1000, currentPrice: 100 }]),
    account: equity == null ? missing('alpaca', 'account endpoint 503') : ok({ equity, cash: equity - 1000, buyingPower: equity }),
    openOrders: ok([]), prices: new Map([['AAPL', ok(100)]]), bars: new Map() });
  const p = policy.getPolicy();
  assert.equal(computeTick(raw(null), p).portfolio.grossDeployedPct, null);
  assert.equal(computeTick(raw(10000), p).portfolio.grossDeployedPct, 10);
});

test('a stale price on a held stock uses the broker market value for the invested share', () => {
  const { computeTick } = from('features/compute'), { investmentGap } = from('strategy/investment');
  const at = new Date().toISOString(), old = new Date(Date.now() - 10 * 60_000).toISOString();
  const ok = value => ({ value, source: 'alpaca', fetchedAt: at, asOf: at });
  const raw = (marketValue, quote) => ({ collectedAt: at,
    positions: ok([{ symbol: 'AAPL', qty: 300, avgEntryPrice: 190, marketValue, currentPrice: 200 }]),
    account: ok({ equity: 100000, cash: 40000, buyingPower: 40000 }),
    openOrders: ok([]), prices: new Map([['AAPL', quote]]), bars: new Map() });
  const p = policy.getPolicy();
  const fresh = ok(200), stale = { ...ok(200), asOf: old, stale: true };
  assert.equal(computeTick(raw(60000, fresh), p).portfolio.grossDeployedPct, 60);
  const staleTick = computeTick(raw(60000, stale), p);
  assert.equal(staleTick.positions.AAPL.price, null, 'the stale quote is not used as a price');
  assert.equal(staleTick.portfolio.grossDeployedPct, 60, 'broker market value fills in for the stale price');
  assert.notEqual(investmentGap(p, staleTick.portfolio.grossDeployedPct)?.belowFloor, true);
  // No price and no broker value: unknown, not 0%, and no floor warning.
  const unknown = computeTick(raw(undefined, stale), p);
  assert.equal(unknown.portfolio.grossDeployedPct, null);
  assert.equal(investmentGap(p, unknown.portfolio.grossDeployedPct), null);
});

test('below the investment target, fitting scan candidates need a decision and the flat heartbeat speeds up', async () => {
  const rd = from('journal/reviewDecisions'), lastTick = from('features/lastTick'), { heartbeatDetector } = from('features/detectors/heartbeat');
  const base = policy.getPolicy();
  policy.useEphemeralPolicy({ ...base, risk: { ...base.risk, targetInvestedPct: 80, minInvestedPct: 60 } });
  const tick = (session, grossDeployedPct) => ({ session, portfolio: { grossDeployedPct }, account: { positionCount: 0, dayPnLPct: 0, equity: 100000 }, positions: {}, watchlist: {}, tickAt: new Date().toISOString(), policyVersion: 1 });
  try {
    const p = policy.getPolicy();
    const [flatUnder] = heartbeatDetector.evaluate(tick('open', 0), p);
    assert.equal(flatUnder.cooldownMs, p.triggers.heartbeatWithPositionsMs);
    assert.match(flatUnder.headline, /UNDER-INVESTED: 0\.0% invested, target 80%, floor 60%/);
    assert.equal(heartbeatDetector.evaluate(tick('open', 85), p)[0].cooldownMs, p.triggers.heartbeatFlatMs, 'at target, flat stays hourly');
    assert.equal(heartbeatDetector.evaluate(tick('closed', 0), p)[0].cooldownMs, p.triggers.heartbeatFlatMs, 'closed, nothing to buy');
    // Unreadable equity is an unknown invested share, not 0%: it must not demand buys.
    const blind = heartbeatDetector.evaluate(tick('open', null), p)[0];
    assert.equal(blind.cooldownMs, p.triggers.heartbeatFlatMs);
    assert.doesNotMatch(blind.headline, /UNDER-INVESTED|below target/);
    lastTick.recordTick(tick('open', null));
    assert.deepEqual(rd.unresolvedDecisions('req-blind'), [], 'equity unknown: no floor complaint');

    const req = 'req-scan';
    const rowsOf = list => list.map(([symbol, score, maxQty]) => ({ symbol, price: 100, priceStale: false, composite: score, riskAdjustedScore: score, riskFit: { allowed: score != null, maxQty } }));
    storage.saveRecord('tool-calls', 'scan-1', { name: 'get_watchlist_scan', role: 'trader', requestId: req, input: {},
      result: JSON.stringify({ rows: rowsOf([['MA', 0.74, 16], ['LLY', 0.67, 7], ['XOM', null, 0]]) }) });
    storage.saveRecord('tool-calls', 'scan-2', { name: 'get_watchlist_scan', role: 'trader', requestId: req, input: { offset: 3 },
      result: JSON.stringify({ rows: rowsOf([['V', 0.64, 24], ['WMT', 0.47, 30]]) }) });
    lastTick.recordTick(tick('closed', 0));
    assert.deepEqual(rd.unresolvedDecisions(req), [], 'market closed: no entry is possible, so nothing is owed');
    lastTick.recordTick(tick('open', 85));
    assert.deepEqual(rd.unresolvedDecisions(req), [], 'at target: cash is allowed');
    lastTick.recordTick(tick('open', 0));
    const open = rd.unresolvedDecisions(req);
    assert.deepEqual(open.map(o => o.symbol), ['MA', 'LLY', 'V'], 'the three best fitting candidates, across pages; unscored XOM is not one');
    assert.match(open[0].problem, /fitting the risk budget \(composite 0\.74, up to 16 shares\)/);
    agentContext.run({ role: 'trader', requestId: req, actorId: 'system' }, () =>
      journal.recordDecision(journal.decision('veto', 'guard', { symbol: 'MA', rationale: 'earnings_window', vetoRule: 'earnings_window' })));
    assert.deepEqual(rd.unresolvedDecisions(req).map(o => o.symbol), ['LLY', 'V'], 'an attempted entry is a decision');
    assert.equal(rd.journalUnresolved(req), 2);
    assert.equal(journal.readDecisions({ symbol: 'V' })[0].intendedPrice, 100);

    // Sending a name to the research worker is the decision on it for this cycle; a failed request is not.
    storage.saveRecord('tool-calls', 'rr-lly', { name: 'request_research', role: 'trader', requestId: req, input: { symbol: 'LLY' }, result: JSON.stringify({ ok: true, requestId: 'r1' }) });
    storage.saveRecord('tool-calls', 'rr-v', { name: 'request_research', role: 'trader', requestId: req, input: { symbol: 'V' }, result: JSON.stringify({ error: 'queue full' }) });
    storage.saveRecord('tool-calls', 'plan-cost', { name: 'get_entry_plan', role: 'trader', requestId: req, input: { symbol: 'COST' }, result: JSON.stringify({ symbol: 'COST', allowed: true, maxQty: 3 }) });
    storage.saveRecord('tool-calls', 'rr-cost', { name: 'request_research', role: 'trader', requestId: req, input: { symbol: 'COST' }, result: JSON.stringify({ ok: true, requestId: 'r2' }) });
    storage.saveRecord('tool-calls', 'scan-3', { name: 'get_watchlist_scan', role: 'trader', requestId: 'req-scan-2', input: {},
      result: JSON.stringify({ rows: rowsOf([['KO', 0.5, 9], ['PG', 0.4, 9]]) }) });
    storage.saveRecord('tool-calls', 'rr-ko', { name: 'request_research', role: 'trader', requestId: 'req-scan-2', input: { symbol: 'KO' }, result: JSON.stringify({ ok: true, requestId: 'r3' }) });
    storage.saveRecord('tool-calls', 'rr-pg', { name: 'request_research', role: 'trader', requestId: 'req-scan-2', input: { symbol: 'PG' }, result: JSON.stringify({ error: 'failed' }) });
    assert.deepEqual(rd.unresolvedDecisions('req-scan-2').map(o => o.symbol), ['PG'], 'researched KO is decided; PG, whose request failed, is not');
    assert.ok(!rd.unresolvedDecisions(req).some(o => o.symbol === 'COST'), 'an entry plan followed by a research request is decided too');

    assert.match(rd.unresolvedDecisions('req-no-scan')[0].problem, /under-invested.*did not scan the watchlist/);
    assert.equal(rd.unresolvedDecisions('req-no-scan')[0].symbol, null);
  } finally { lastTick.resetLastTick(); policy.loadPolicy(); }
});

test('a candidate decided in an earlier request stays decided until its price, score, news or trading day changes', () => {
  const rd = from('journal/reviewDecisions'), lastTick = from('features/lastTick'), { etDate } = from('core/time');
  const base = policy.getPolicy();
  policy.useEphemeralPolicy({ ...base, risk: { ...base.risk, targetInvestedPct: 80, minInvestedPct: 60 } });
  const now = Date.now(), iso = ms => new Date(ms).toISOString();
  // Request B runs 30 minutes after A (1 minute when 30 would cross into the next ET day).
  const later = new Date(etDate(new Date(now + 30 * 60000)) === etDate(new Date(now)) ? now + 30 * 60000 : now + 60000);
  lastTick.recordTick({ session: 'open', portfolio: { grossDeployedPct: 0 }, account: { positionCount: 0, dayPnLPct: 0, equity: 100000 }, positions: {},
    watchlist: { MA: { symbol: 'MA', price: 100.5, stale: false, atr: 3 } }, tickAt: iso(now), policyVersion: 1 });
  const scan = (id, requestId, at, price = 100, score = 0.74) => storage.saveRecord('tool-calls', id, { name: 'get_watchlist_scan', role: 'trader', requestId, input: {}, startedAt: iso(at),
    result: JSON.stringify({ rows: [{ symbol: 'MA', price, priceStale: false, composite: score, riskAdjustedScore: score, atr: 3, riskFit: { allowed: true, maxQty: 16 } }] }) });
  try {
    scan('scan-a', 'req-a', now - 60000);
    const skip = agentContext.run({ role: 'trader', requestId: 'req-a', actorId: 'system' }, () =>
      journal.recordDecision(journal.decision('skip', 'trader', { symbol: 'MA', rationale: 'skip: reward:risk 1.8 is below the 2:1 minimum', reviewDecision: 'skip' })));
    assert.equal(rd.unresolvedDecisions('req-a').length, 0, 'decided in its own request');

    scan('scan-b', 'req-b', later.getTime());
    assert.deepEqual(rd.unresolvedDecisions('req-b', later), [], 'same price and score 30 minutes later: the skip still stands');
    const mark = rd.decisionMark(rd.standingDecision(rd.decisionHistory('req-b', later), { symbol: 'MA', price: 100, atr: 3, composite: 0.74, riskAdjustedScore: 0.74 }));
    assert.deepEqual(mark, { decided: { at: skip.at, decision: 'skip', id: skip.id } });
    assert.deepEqual(traderTools.compactScanRow({ symbol: 'MA', price: 100, ...mark }).decided, mark.decided, 'the compact scan row carries the mark');
    assert.equal(journal.readDecision(skip.id).rationale, 'skip: reward:risk 1.8 is below the 2:1 minimum', 'the reason is pointed to, never shortened');
    assert.deepEqual(rd.unresolvedDecisions('req-no-scan-b', later), [], 'an earlier scan whose top candidate still stands counts as this cycle\'s scan');

    scan('scan-c', 'req-c', later.getTime(), 103);
    const moved = rd.unresolvedDecisions('req-c', later);
    assert.deepEqual(moved.map(o => o.symbol), ['MA']);
    assert.match(moved[0].problem, /no longer covers it: price \+3\.0% since your skip at \d\d:\d\d ET/);
    scan('scan-c2', 'req-c2', later.getTime(), 100, 0.5);
    assert.match(rd.unresolvedDecisions('req-c2', later)[0].problem, /composite 0\.74 → 0\.5/);

    storage.saveRecord('tool-calls', 'news-ma', { name: 'get_news', role: 'trader', requestId: 'req-b', input: { symbols: 'MA' }, startedAt: iso(later.getTime() - 1000),
      result: JSON.stringify({ news: [{ id: 1, headline: 'Mastercard guidance', created_at: iso(now + 1000), symbols: ['MA'] }] }) });
    scan('scan-d', 'req-d', later.getTime());
    assert.match(rd.unresolvedDecisions('req-d', later)[0].problem, /1 new news story since your skip/);

    const tomorrow = new Date(now + 24 * 3600000);
    scan('scan-e', 'req-e', tomorrow.getTime());
    assert.match(rd.unresolvedDecisions('req-e', tomorrow)[0].problem, /a new trading day since your skip at \d{4}-\d\d-\d\d \d\d:\d\d ET/);
  } finally { lastTick.resetLastTick(); policy.loadPolicy(); }
});

test('market closed: an exit review or a market_closed refusal is the decision, so sleep does not force a retry', () => {
  const rd = from('journal/reviewDecisions'), lastTick = from('features/lastTick'), { savePositionReview } = from('journal/thesis');
  state.updateState({ positionSnapshots: { 'BRK.B': { symbol: 'BRK.B', entryDecisionId: 'entry-brk' } } });
  const tick = session => ({ session, portfolio: { grossDeployedPct: 100 }, account: { positionCount: 1, dayPnLPct: 0, equity: 100000 }, positions: {}, watchlist: {}, tickAt: new Date().toISOString(), policyVersion: 1 });
  const review = (req, n) => {
    storage.saveRecord('tool-calls', 'brk-snap-' + req + n, { name: 'get_position_review', kind: 'read', input: { symbol: 'BRK.B' }, finishedAt: new Date().toISOString(),
      result: JSON.stringify({ evidenceId: 'brk-snap-' + req + n, symbol: 'BRK.B', positionKnown: true, managed: true, entryDecisionId: 'entry-brk', holding: { qty: 5 }, policyHash: policy.getPolicyHash() }) });
    return asTool('trader', req, 'brk-prev-' + req + n, 'record_position_review', { symbol: 'BRK.B', decision: 'exit' }, () => savePositionReview({ symbol: 'BRK.B', decision: 'exit',
      changedEvidence: 'Thesis is done; exit at the next open.', evidenceIds: ['brk-snap-' + req + n], snapshotId: 'brk-snap-' + req + n, unknowns: [], price: 500,
      contextVariant: 'decision-context-v1', policyHash: policy.getPolicyHash(), holdingHorizonDays: null }));
  };
  try {
    // The clock says closed: the exit review is the plan recorded for the next session.
    lastTick.recordTick(tick('closed'));
    assert.ok(review('req-closed', 1).review);
    assert.deepEqual(rd.unresolvedDecisions('req-closed'), [], 'closed: no order is owed');
    // The clock thinks it is open (a holiday), the guard refused with market_closed, then the
    // trader re-recorded its exit review: that same refusal still closes the decision.
    lastTick.recordTick(tick('open'));
    agentContext.run({ role: 'trader', requestId: 'req-holiday', actorId: 'system' }, () =>
      journal.recordDecision(journal.decision('veto', 'guard', { symbol: 'BRK.B', rationale: 'Market is closed', vetoRule: 'market_closed' })));
    assert.ok(review('req-holiday', 1).unchanged, 'the same plan restated');
    assert.deepEqual(rd.unresolvedDecisions('req-holiday'), [], 'a market_closed refusal is not retried');
    // Open and no order: still owed, even when the exit review only restates the earlier one.
    review('req-brk-open', 1);
    assert.match(rd.unresolvedDecisions('req-brk-open').find(o => o.symbol === 'BRK.B')?.problem ?? '', /review says exit, but no exit order was sent/);
  } finally { lastTick.resetLastTick(); }
});

test('the CLOSED market line says orders are refused until the open', async () => {
  const original = traderTools.getMarketStatusSnapshot;
  traderTools.getMarketStatusSnapshot = async () => ({ session: 'closed', etTime: '18:05', minutesUntilChange: 600, changeLabel: 'Tue 2026-11-24 04:00 ET (regular open 09:30 ET)', countdownText: 'Extended hours open Tue 2026-11-24 04:00 ET (in 10h 0m); regular open 09:30 ET.' });
  try {
    const context = await buildCycleContext(state.getState());
    assert.match(context, /Market CLOSED \(execute_entry and execute_exit are refused until the market opens and nothing is queued/);
  } finally { traderTools.getMarketStatusSnapshot = original; }
});

test('the closed-market exit refusal names the next open and does not claim a deferral', () => {
  const { nextOpenLabel } = from('core/time');
  // Sunday 2026-11-22 23:05 UTC = 18:05 ET → next trading opens Monday 04:00 ET.
  assert.match(nextOpenLabel(new Date('2026-11-22T23:05:00Z')), /^Mon 2026-11-23 04:00 ET/);
  // Friday 21:00 ET → Monday.
  assert.match(nextOpenLabel(new Date('2026-11-21T02:00:00Z')), /^Mon 2026-11-23 04:00 ET/);
  // Tuesday 02:00 ET → the same day.
  assert.match(nextOpenLabel(new Date('2026-11-24T07:00:00Z')), /^Tue 2026-11-24 04:00 ET/);
});

test('get_pending_events groups all-clears to their ids and still serves them in full by kind', async () => {
  events.resetEventRegistry();
  const p = policy.getPolicy();
  const clear = symbol => events.publishDiscrete('condition_resolved', { symbol, cooldownKey: 'resolved:data_stale:' + symbol, severity: 'info', headline: symbol + ' data_stale cleared', evidence: { resolvedKind: 'data_stale' } }, p);
  const cleared = [clear('AAPL'), clear('MSFT')];
  const incident = events.publishDiscrete('review_ready', { symbol: 'LLY', cooldownKey: 'audit:review', severity: 'warn', headline: 'Review LLY', evidence: {} }, p);
  const grouped = JSON.parse(await traderTools.executeTraderTool('get_pending_events', {}));
  assert.deepEqual(grouped.events.map(e => e.id), [incident.id]);
  assert.deepEqual(grouped.allClears.data_stale, cleared.map(e => e.id));
  const full = JSON.parse(await traderTools.executeTraderTool('get_pending_events', { kind: 'condition_resolved' }));
  assert.deepEqual(full.events.map(e => e.headline), ['AAPL data_stale cleared', 'MSFT data_stale cleared']);
  events.resetEventRegistry();
});

test('pending urgent incidents and handling survive registry restart', () => {
  const p = policy.getPolicy(), tick = { cooldowns: {}, armed: new Set(), dirty: false };
  const hit = { symbol: 'AAPL', cooldownKey: 'audit:urgent', severity: 'urgent', headline: 'Review', evidence: {}, crossing: { level: 90, threshold: 95, direction: 'below', band: 1 } };
  const [event] = events.processHits('ema_cross_down', [hit], p, tick);
  events.resetEventRegistry(true);
  assert.equal(events.getPendingEvents()[0].id, event.id);
  events.ackEvent(event.id, 'ignoring', 'Operator deliberately accepts this condition');
  events.resetEventRegistry(true);
  assert.deepEqual(events.getPendingEvents(), []);
  assert.equal(storage.readRecords('alerts').find(e => e.id === event.id).handling, 'declined');
});

test('escalation preserves incident identity and a recross resolves pending work', () => {
  const p=policy.getPolicy(), tick={cooldowns:{},armed:new Set(),dirty:false}, now=Date.now();
  const hit={symbol:'AAPL',cooldownKey:'audit:cross',severity:'critical',headline:'Stop breach',evidence:{},crossing:{level:90,threshold:95,direction:'below',band:1}};
  const first=events.processHits('stop_breach',[hit],p,tick,now)[0];
  const next=events.processHits('stop_breach',[hit],p,tick,now+p.triggers.criticalCooldownMs+1)[0];
  assert.equal(next.id,first.id);assert.equal(next.wakeCount,2);assert.equal(events.getPendingEvents().length,1);
  events.processHits('stop_breach',[{...hit,crossing:{...hit.crossing,level:100}}],p,tick,now+p.triggers.criticalCooldownMs+2);
  assert.equal(events.getPendingEvents().some(e=>e.kind==='stop_breach'),false);
  events.resetEventRegistry(true);
  assert.equal(events.getPendingEvents().some(e=>e.kind==='stop_breach'),false);
});

test('revised action quantities conflict and identical request identities survive completion', () => {
  const common = { kind: 'exit', symbol: 'AAPL', venue: 'paper', reason: 'audit', timeoutMs: 60000, automatic: true };
  const command = commands.enqueueRequest('trader', 'Exit one share', 'alice');
  agentContext.run({ role: 'trader', requestId: command.id, actorId: 'alice', toolCallId: 'attempt-one' }, () => {
    const first = actions.createOrder({ ...common, params: { qty: 1 } });
    assert.throws(() => actions.createOrder({ ...common, params: { qty: 10 } }), /Conflicting open action/);
    actions.transitionOrder(first.id, 'executing'); actions.transitionOrder(first.id, 'executed');
    assert.equal(actions.createOrder({ ...common, params: { qty: 1 } }).id, first.id);
    assert.equal(commands.getRequest(command.id).orderIds.length, 1);
    assert.equal(first.requestedBy, 'alice');
  });
});

test('restart recovers an action receipt saved before its tool result without rerunning a handler', async () => {
  const command = commands.enqueueRequest('trader', 'Exit AAPL', 'alice');
  const context = { role: 'trader', requestId: command.id, actorId: 'alice', toolCallId: command.id + ':1:0' };
  agentContext.run(context, () => actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', reason: 'audit', timeoutMs: 60000, params: { qty: 1 } }));
  storage.saveRecord('trajectories', command.id, { id: command.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'Exit AAPL' }] }, { role: 'assistant', content: toolResponse([['write', {}]]).content }], rounds: 1, status: 'running', inTokens: 0, outTokens: 0, text: '' });
  let invoked = 0;
  const registry = new ToolRegistry([{ name: 'write', description: 'audit', input_schema: { type: 'object', properties: {}, required: [] } }], async () => { invoked++; return '{}'; });
  const turn = await runAgentLoop({ context, registry, provider: { chat: async request => {
    assert.match(request.messages.at(-1).content[0].content, /orderId/); return textResponse();
  } }, messages: async () => { throw new Error('Should resume'); }, systemPrompt: '', maxTokens: 100 });
  assert.equal(invoked, 0); assert.equal(turn.status, 'completed');
});

test('a trader review saved hours ago is ended, not resumed, and a fresh review starts', async () => {
  const old = commands.enqueueRequest('trader', 'Review current incidents and portfolio under the active strategy.', 'system');
  commands.updateRequest(old.id, { status: 'running' });
  const nineHoursAgo = new Date(Date.now() - 9 * 3600_000).toISOString();
  storage.saveRecord('trajectories', old.id, { id: old.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'old cycle' }] }, { role: 'assistant', content: toolResponse([['get_watchlist_scan', { snapshotId: 'old-scan', offset: 100 }]]).content }],
    rounds: 1, status: 'running', inTokens: 0, outTokens: 0, text: '', updatedAt: nineHoursAgo });
  const trader = new Trader();
  const seen = [];
  trader.provider = { chat: async request => { seen.push(request.messages[0].content[0].text); return textResponse(); } };
  await trader.runCycle();
  const stale = storage.readRecord('trajectories', old.id);
  assert.equal(stale.endReason, 'stale_resume');
  assert.equal(stale.status, 'completed');
  assert.equal(storage.readRecord('tool-calls', `${old.id}:1:0`), undefined, 'the old batch was not run');
  assert.equal(commands.getRequest(old.id).status, 'completed');
  assert.equal(seen.length, 1, 'one fresh model turn');
  assert.notEqual(seen[0], 'old cycle', 'the fresh turn starts from a new cycle context');
  const fresh = storage.readRecords('requests').filter(r => r.role === 'trader' && r.id !== old.id);
  assert.equal(fresh.length, 1);
  assert.equal(storage.readRecord('trajectories', fresh[0].id).status, 'completed');
});

test('a turn saved a minute ago still resumes; an old direct turn drops stale snapshot ids', async () => {
  const registry = new ToolRegistry([{ name: 'read', description: '', input_schema: { type: 'object', properties: { snapshotId: { type: 'string' } }, required: [] } }],
    async (name, input) => JSON.stringify({ ok: true, input }));
  const run = async (id, savedAt, staleResume, snapshotId) => {
    storage.saveRecord('trajectories', id, { id, messages: [{ role: 'user', content: [{ type: 'text', text: 'saved' }] }, { role: 'assistant', content: toolResponse([['read', { snapshotId }]]).content }],
      rounds: 1, status: 'running', inTokens: 0, outTokens: 0, text: '', updatedAt: savedAt });
    return runAgentLoop({ context: { role: 'trader', requestId: id, actorId: 'test' }, registry, staleResume, provider: { chat: async () => textResponse() },
      messages: async () => { throw new Error('Should resume'); }, systemPrompt: '', maxTokens: 100 });
  };
  const recent = await run('recent-turn', new Date(Date.now() - 60_000).toISOString(), 'end', 'snap');
  assert.equal(recent.status, 'completed'); assert.equal(recent.endReason, undefined);
  assert.deepEqual(storage.readRecord('tool-calls', 'recent-turn:1:0').input, { snapshotId: 'snap' }, 'a recent turn runs its saved batch as-is');
  const nineHoursAgo = new Date(Date.now() - 9 * 3600_000).toISOString();
  storage.saveRecord('tool-calls', 'old-snap', { name: 'read', input: {}, result: '{}', startedAt: nineHoursAgo, finishedAt: nineHoursAgo });
  const direct = await run('old-direct', nineHoursAgo, 'refresh', 'old-snap');
  assert.equal(direct.status, 'completed'); assert.equal(direct.endReason, undefined);
  assert.deepEqual(storage.readRecord('tool-calls', 'old-direct:1:0').input, {}, 'the nine-hour-old snapshot id was dropped');
});

test('canceled unfilled orders and unconfirmed protection are described without claiming execution', () => {
  const { describeDecision } = from('journal/types');
  const record = journal.recordDecision(journal.decision('entry', 'trader', { symbol: 'AAPL', rationale: 'Entry', orderStatus: 'cancelled', executed: false, requestedQty: 5, filledQty: 0, qty: 0, price: null }));
  assert.match(describeDecision(record), /cancelled; filled 0\/5/);
  assert.doesNotMatch(describeDecision(record), /@ \$/);
});

test('unconfirmed stop adjustments preserve the original entry thesis and journal the broker result', async () => {
  const stops = from('strategy/stopOrders'), realMove = stops.moveStopTo;
  stops.moveStopTo = async () => ({ ok: false, reason: 'Broker refused the adjustment' });
  state.openPositionSnapshot({ symbol: 'AAPL', entryPrice: 100, stopLevel: 95, entryDecisionId: 'original-entry', openedAt: new Date().toISOString() });
  try {
    await traderTools.actAnnotation({ ok: true, symbol: 'AAPL', stopLoss: 96, takeProfit: null, thesis: 'Tighten protection', heldQty: 5 });
    const record = journal.readDecisions().at(-1), position = state.getPositionSnapshot('AAPL');
    assert.equal(position.entryDecisionId, 'original-entry');
    assert.equal(position.managementDecisionId, record.id);
    assert.equal(record.protectionStatus, 'unknown'); assert.equal(record.executed, false);
    assert.match(record.venueStopMissing, /Broker refused/);
  } finally { stops.moveStopTo = realMove; }
});

test('account comparisons with deposits or unverifiable cash flows withhold performance', async () => {
  const http = from('core/alpacaHttp').alpacaTrading, bars = from('collect/barSource');
  const realGet = http.get, realBars = bars.collectBars;
  let activities = [{ date: '2025-09-03', activity_type: 'CSD', net_amount: '100' }];
  http.get = async url => ({ data: url.includes('activities') ? activities : { timestamp: ['2025-09-02T12:00:00Z','2025-09-03T12:00:00Z'].map(d => Date.parse(d)/1000), equity: [100,200] } });
  bars.collectBars = async () => ({ value: [{ t: '2025-09-02T12:00:00Z', c: 100 }, { t: '2025-09-03T12:00:00Z', c: 100 }], source: 'audit', stale: false });
  try {
    for (activities of [[{ date: '2025-09-03' }], null]) {
      const result = JSON.parse(await chartTools.executeChartTool('show_performance_comparison', { a: 'ACCOUNT', b: 'SPY', days: 30 }));
      assert.equal(result.changePctA, null); assert.equal(result.excessPct, null);
    }
  } finally { http.get = realGet; bars.collectBars = realBars; }
});

test('the deposit that funded the account is its starting balance, not a flow that hides performance', async () => {
  const http = from('core/alpacaHttp').alpacaTrading, bars = from('collect/barSource');
  const realGet = http.get, realBars = bars.collectBars;
  const days = ['2025-09-01', '2025-09-02', '2025-09-03', '2025-09-04'].map(d => d + 'T16:00:00Z');
  const opening = { date: '2025-09-05', activity_type: 'JNLC', net_amount: '100000' };
  let activities;
  http.get = async url => ({ data: url.includes('activities') ? activities : { timestamp: days.map(d => Date.parse(d)/1000), equity: [0, 100000, 100000, 101000] } });
  bars.collectBars = async () => ({ value: days.map((t, i) => ({ t, c: 100 + i })), source: 'audit', stale: false });
  const compare = async () => JSON.parse(await chartTools.executeChartTool('show_performance_comparison', { a: 'ACCOUNT', b: 'SPY', days: 3650 }));
  try {
    // Booked days after the balance first shows, as Alpaca does.
    activities = [opening];
    assert.equal((await compare()).changePctA, 1);
    assert.equal((await benchmark()).portfolioReturnPct, 1);
    for (activities of [
      [opening, { date: '2025-09-04', activity_type: 'CSD', net_amount: '5000' }],  // a later top-up still counts
      [{ ...opening, net_amount: '90000' }],                                        // not the opening balance
      [{ ...opening, activity_type: 'CSW', net_amount: '-100000' }],               // money out
      [{ ...opening, date: '2025-10-01' }],                                         // too far from the funded day
    ]) assert.equal((await compare()).changePctA, null, JSON.stringify(activities));
  } finally { http.get = realGet; bars.collectBars = realBars; }
  // A window that starts after funding has no opening day to match, so a flow inside it still withholds.
  http.get = async url => ({ data: url.includes('activities') ? [opening] : { timestamp: days.slice(1).map(d => Date.parse(d)/1000), equity: [100000, 100000, 101000] } });
  bars.collectBars = async () => ({ value: days.map((t, i) => ({ t, c: 100 + i })), source: 'audit', stale: false });
  try { assert.equal((await compare()).changePctA, null); } finally { http.get = realGet; bars.collectBars = realBars; }
  // ...unless a look just before the journal finds the unfunded days and the matching opening balance.
  http.get = async (url, cfg) => ({ data: url.includes('activities') ? [opening]
    : cfg?.params?.start ? { timestamp: days.map(d => Date.parse(d)/1000), equity: [0, 100000, 100000, 101000] }
    : { timestamp: days.slice(1).map(d => Date.parse(d)/1000), equity: [100000, 100000, 101000] } });
  bars.collectBars = async () => ({ value: days.map((t, i) => ({ t, c: 100 + i })), source: 'audit', stale: false });
  try { assert.equal((await compare()).changePctA, 1); } finally { http.get = realGet; bars.collectBars = realBars; }
});

test('lessons accept optional real evidence, refuse invented ids, and can be retired without deleting history', () => {
  const evidence = journal.recordDecision(journal.decision('hold', 'trader', { rationale: 'Reviewed evidence' }));
  agentContext.run({ role: 'trader', requestId: 'lesson-command', actorId: 'alice', toolCallId: 'lesson-attempt' }, () => {
    assert.throws(() => lessons.recordLesson('Unknown evidence', ['missing']), /existing journal decision/);
    assert.throws(() => lessons.recordLesson('No symbol', [], { category: 'stock' }), /symbol/);
    assert.throws(() => lessons.recordLesson('Bad kind', [], { category: 'diary' }), /category/);
    lessons.recordLesson('Supported observation', [evidence.id]);
    lessons.recordLesson('Supported   observation', [evidence.id]);
  });
  assert.equal(lessons.listLessons().length, 1);
  const lesson = lessons.listLessons()[0];
  lessons.reviewLesson(lesson.id, 'Reviewed observation', false);
  assert.equal(lessons.readLessons().length, 0);
  assert.equal(lessons.listLessons()[0].text, 'Reviewed observation');
});

test('lessons are grouped by kind, pin stocks in play, and can be replaced', () => {
  const ids = {};
  agentContext.run({ role: 'trader', requestId: 'memory', actorId: 'trader', toolCallId: 'm1' }, () => { ids.old = lessons.recordLesson('NVDA fades after gap-ups.', [], { category: 'stock', symbol: 'nvda' }); });
  agentContext.run({ role: 'trader', requestId: 'memory', actorId: 'trader', toolCallId: 'm2' }, () => { ids.next = lessons.recordLesson('NVDA fades the first hour after a gap-up above 3%; wait for 10:30 before entering.', [], { category: 'stock', symbol: 'NVDA', supersedes: ids.old }); });
  agentContext.run({ role: 'trader', requestId: 'memory', actorId: 'trader', toolCallId: 'm3' }, () => lessons.recordLesson('Entries were refused after hours for a stale trade; check the last trade age first.', [], { category: 'mistake' }));
  const old = lessons.listLessons(100).find(l => l.id === ids.old);
  assert.equal(old.active, false); assert.equal(old.replacedBy, ids.next);
  assert.deepEqual(Object.keys(lessons.listLessons(100).find(l => l.id === ids.next)).sort(), ['active','actorId','at','category','evidenceIds','id','replacedBy','symbol','text']);
  assert.deepEqual(lessons.listLessons(100, true, { symbol: 'NVDA' }).map(l => l.id), [ids.next]);
  const block = lessons.lessonsForContext(['NVDA']);
  assert.match(block.text, /Mistakes to avoid repeating:\n- Entries were refused/);
  assert.match(block.text, /How stocks behave[^\n]*:\n- \[NVDA\] NVDA fades the first hour/);
  assert.doesNotMatch(block.text, /fades after gap-ups/);
});

test('research runs while trading is paused, without order or sleep tools, and reuses a pending request', async () => {
  state.updateState({ paused: true });
  const first = startResearch('brk.b', 'alice');
  assert.equal(first.symbol, 'BRK.B'); assert.match(first.text, /^Research BRK\.B /);
  assert.equal(startResearch('BRK.B', 'bob').id, first.id);
  assert.equal(startResearch('BRKB', 'bob').id, first.id, 'the same stock spelled canonically is the same request');
  assert.throws(() => startResearch('not a ticker'), /valid ticker/);
  const researcher = new Researcher();
  let rounds = 0;
  researcher.provider = { chat: async request => {
    const names = request.tools.map(t => t.name);
    for (const name of ['execute_entry', 'execute_exit', 'annotate_position', 'ack_event', 'write_lesson', 'sleep', 'request_research', 'send_to_trader'])
      assert.ok(!names.includes(name), name + ' must not be a research tool');
    for (const name of ['get_position_review', 'read_source', 'record_candidate_review', 'record_position_review', 'get_tool_result', 'get_saved_context'])
      assert.ok(names.includes(name), name + ' is a research tool');
    assert.match(request.systemPrompt, /TRADER INSTRUCTIONS/); assert.match(request.systemPrompt, /STOCK RESEARCH TASK/);
    if (rounds++ === 0) return toolResponse([['sleep', { reason: 'Market closed' }], ['get_lessons', {}]]);
    const results = request.messages.flatMap(m => m.content).filter(b => b.type === 'tool_result');
    assert.match(results[0].content, /not permitted/);
    assert.doesNotMatch(results[1].content, /paused/i);
    return { ...textResponse(), content: [{ type: 'text', text: 'BRK.B: wait for trend repair.' }] };
  } };
  researcher.start();
  await researcher.active;
  await researcher.stop();
  const done = commands.getRequest(first.id);
  assert.equal(done.role, 'researcher'); assert.equal(done.status, 'completed'); assert.equal(done.actorId, 'alice');
  assert.equal(done.result, 'BRK.B: wait for trend repair.');
  const activity = storage.readActivity(0, 1000);
  assert.ok(activity.some(e => e.kind === 'log' && e.source === 'researcher' && e.text === '[Research] BRK.B: wait for trend repair.'));
  assert.ok(!activity.some(e => e.kind === 'reply'), 'research from the dashboard is not a chat reply');
  assert.equal(researchStatus().queued, 0);
  assert.equal(storage.listRecords('orders').length, 0);
});

test('research asked for in chat posts its summary to the chat when it finishes', async () => {
  const dashboard = startResearch('MSFT', 'operator');
  const assistant = new AssistantAgent(() => assert.fail('Research is not relayed to the trader'));
  let rounds = 0;
  assistant.provider = { chat: async request => {
    assert.match(request.systemPrompt, /call request_research; do not relay research to the trader/);
    if (rounds++ === 0) return toolResponse([['request_research', { symbol: 'msft' }]]);
    const result = JSON.parse(request.messages.flatMap(m => m.content).find(b => b.type === 'tool_result').content);
    assert.equal(result.requestId, dashboard.id, 'a stock already queued is not researched twice');
    return { ...textResponse(), content: [{ type: 'text', text: 'Research on MSFT has started.' }] };
  } };
  const chat = assistant.handleMessage('Research MSFT for me', 'alice');
  await assistant.active;
  assert.equal(commands.getRequest(chat.id).status, 'completed');
  assert.equal(commands.getRequest(dashboard.id).replyToChat, true);
  const researcher = new Researcher();
  researcher.provider = { chat: async () => ({ ...textResponse(), content: [{ type: 'text', text: 'Skip: no catalyst.' }] }) };
  researcher.start();
  await researcher.active;
  await researcher.stop();
  assert.ok(storage.readActivity(0, 1000).some(e => e.kind === 'reply' && e.source === 'researcher' && e.text === 'Research on MSFT finished: Skip: no catalyst.'));
  const chatResearch = startResearch('NVDA', 'alice', { replyToChat: true });
  assert.equal(chatResearch.replyToChat, true);
});

test('research tasks still queued for the trader move to the research worker and are never traded on', async () => {
  const old = commands.enqueueRequest('trader', 'Research BRK.B under the active strategy. If held, review its original thesis.', 'alice', undefined, { mode: 'review_only' });
  const trader = new Trader();
  trader.provider = { chat: async () => assert.fail('The trader must not run an old research task') };
  const researcher = new Researcher();
  researcher.provider = { chat: async () => textResponse() };
  researcher.start();
  await researcher.active;
  await researcher.stop();
  const moved = commands.getRequest(old.id);
  assert.equal(moved.status, 'failed'); assert.match(moved.result, /Restarted as research request/);
  const restarted = commands.listRequests(10).find(r => r.role === 'researcher');
  assert.equal(restarted.symbol, 'BRK.B'); assert.equal(restarted.actorId, 'alice'); assert.equal(restarted.status, 'completed');
  assert.equal(commands.pendingRequests('trader').length, 0);
});

test('research has its own share of the daily AI budget', async () => {
  const { withModelBudget, modelBudgetStatus } = from('core/modelBudget');
  const previous = process.env.AI_MAX_REQUESTS_PER_DAY; process.env.AI_MAX_REQUESTS_PER_DAY = '10';
  try {
    assert.equal(modelBudgetStatus().researchLimit, 3);
    const provider = withModelBudget({ chat: async () => textResponse() });
    const params = { systemPrompt: '', messages: [], tools: [], maxTokens: 100 };
    await agentContext.run({ role: 'researcher', actorId: 'alice', requestId: 'budget-research' }, async () => {
      for (let i = 0; i < 3; i++) await provider.chat(params);
      await assert.rejects(() => provider.chat(params), /Research budget reached/);
    });
    await agentContext.run({ role: 'trader', actorId: 'system', requestId: 'budget-trader' }, () => provider.chat(params));
    await agentContext.run({ role: 'assistant', actorId: 'alice', requestId: 'budget-chat' }, () => provider.chat(params));
  } finally { if (previous === undefined) delete process.env.AI_MAX_REQUESTS_PER_DAY; else process.env.AI_MAX_REQUESTS_PER_DAY = previous; }
});

test('chat budget exhaustion preserves a separate allocation for trader work', async () => {
  const { withModelBudget } = from('core/modelBudget');
  const previous = process.env.AI_MAX_REQUESTS_PER_DAY; process.env.AI_MAX_REQUESTS_PER_DAY = '5';
  try {
    const provider = withModelBudget({ chat: async () => textResponse() });
    const params = { systemPrompt: '', messages: [], tools: [], maxTokens: 100 };
    await agentContext.run({ role: 'assistant', actorId: 'alice', requestId: 'budget' }, async () => {
      await provider.chat(params); await provider.chat(params);
      await assert.rejects(() => provider.chat(params), /reserved for the trader/);
    });
    await agentContext.run({ role: 'trader', actorId: 'system', requestId: 'budget-trader' }, () => provider.chat(params));
  } finally { if (previous === undefined) delete process.env.AI_MAX_REQUESTS_PER_DAY; else process.env.AI_MAX_REQUESTS_PER_DAY = previous; }
});

test('stopping a turn during an awaited tool prevents a later local mutation', async () => {
  const abort = new AbortController();
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let entered;
  const began = new Promise(resolve => { entered = resolve; });
  const registry = new ToolRegistry([{ name: 'write', description: 'audit', input_schema: { type: 'object', properties: {}, required: [] } }], async () => {
    entered(); await waiting;
    actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', reason: 'audit', timeoutMs: 60000, params: { qty: 1 } });
    return '{}';
  });
  const work = runAgentLoop({ context: { role: 'trader', requestId: 'cancelled', actorId: 'alice' }, registry, provider: { chat: async () => toolResponse([['write', {}]]) },
    messages: async () => [], systemPrompt: '', maxTokens: 100, signal: abort.signal });
  await began; abort.abort(); release();
  const result = await work;
  assert.equal(result.status, 'interrupted'); assert.equal(actions.listOrders().length, 0);
});

test('a model timeout fails the turn with a plain message instead of interrupting it', async () => {
  const { SLOW_MODEL_MESSAGE } = from('agents/agentLoop');
  const registry = new ToolRegistry([], async () => '{}');
  const timeout = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  const result = await runAgentLoop({ context: { role: 'assistant', requestId: 'slow-model', actorId: 'alice' }, registry,
    provider: { chat: async () => timeout() }, messages: async () => [], systemPrompt: '', maxTokens: 100,
    signal: new AbortController().signal });
  assert.equal(result.status, 'failed'); assert.equal(result.error, SLOW_MODEL_MESSAGE);
});

test('a dropped model connection is retried within the same request; a bad request is not', async () => {
  const provider = new model.OpenAICompatibleProvider({ provider: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://model.invalid' });
  const answer = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const prior = global.fetch;
  try {
    let calls = 0;
    global.fetch = async () => { if (++calls === 1) throw new TypeError('fetch failed'); return { ok: true, json: async () => answer }; };
    const reply = await provider.chat({ systemPrompt: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 10 });
    assert.equal(calls, 2); assert.equal(reply.content[0].text, 'ok');
    calls = 0;
    global.fetch = async () => { calls++; return { ok: false, status: 400, text: async () => 'bad request' }; };
    await assert.rejects(provider.chat({ systemPrompt: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], maxTokens: 10 }), /400/);
    assert.equal(calls, 1);
  } finally { global.fetch = prior; }
});

test('a connection that drops on every retry fails with a plain message', async () => {
  const { UNREACHABLE_MODEL_MESSAGE } = from('agents/agentLoop');
  const registry = new ToolRegistry([], async () => '{}');
  const result = await runAgentLoop({ context: { role: 'assistant', requestId: 'unreachable-model', actorId: 'alice' }, registry,
    provider: { chat: async () => { throw new TypeError('fetch failed'); } }, messages: async () => [], systemPrompt: '', maxTokens: 100,
    signal: new AbortController().signal });
  assert.equal(result.status, 'failed'); assert.equal(result.error, UNREACHABLE_MODEL_MESSAGE);
});

test('restart honors saved truncation and terminal model responses', async () => {
  for (const reason of ['max_tokens','end_turn']) {
    const id = 'saved-' + reason;
    const content = reason === 'max_tokens' ? toolResponse([['write', {}]]).content : textResponse().content;
    storage.saveRecord('trajectories', id, { id, messages: [{ role: 'assistant', content }], rounds: 1, status: 'running', responseStopReason: reason, inTokens: 0, outTokens: 0, text: '' });
    const registry = new ToolRegistry([{ name: 'write', description: '', input_schema: { type: 'object', properties: {}, required: [] } }], async () => { throw new Error('Must not invoke a tool'); });
    const result = await runAgentLoop({ context: { role: 'trader', requestId: id, actorId: 'test' }, registry, provider: { chat: async () => { throw new Error('Must not call the model again'); } }, messages: async () => [], systemPrompt: '', maxTokens: 100 });
    assert.equal(result.status, reason === 'max_tokens' ? 'failed' : 'completed');
    if (reason === 'end_turn') assert.equal(result.text, 'Done');
  }
});

test('legacy queued actions acquire a journal record before transitioning', () => {
  const p = actions.createOrder({ kind: 'exit', symbol: 'AAPL', venue: 'paper', reason: 'legacy', timeoutMs: 60000, params: { qty: 1 } });
  storage.deleteRecord('journal', 'order-' + p.id);
  actions.decideOrder(p.id, 'approve', 'human', undefined, 'alice');
  assert.equal(journal.readDecision('order-' + p.id).orderStatus, 'approved');
});

test('only full broker coverage is reported as confirmed journal protection', async () => {
  const realOrders = broker.getOpenOrders, realPositions = broker.getPositions;
  const entry = journal.recordDecision(journal.decision('entry', 'trader', { symbol: 'AAPL', rationale: 'Entry', intendedStop: 95 }));
  state.openPositionSnapshot({ symbol: 'AAPL', entryPrice: 100, stopLevel: 95, entryDecisionId: entry.id, stopOrderId: 'stop' });
  broker.getPositions = async () => [{ symbol: 'AAPL', qty: 5 }];
  let covered = 1;
  broker.getOpenOrders = async () => [{ id: 'stop', symbol: 'AAPL', side: 'sell', type: 'stop', stopPrice: 95, qty: covered, filled: 0 }];
  const { refreshJournalProtection } = from('journal/protection');
  try {
    await refreshJournalProtection(); assert.equal(journal.readDecision(entry.id).protectionStatus, 'unknown');
    covered = 5; await refreshJournalProtection(); assert.equal(journal.readDecision(entry.id).protectionStatus, 'confirmed');
    broker.getOpenOrders = async () => { throw new Error('Broker unavailable'); };
    await assert.rejects(() => refreshJournalProtection()); assert.equal(journal.readDecision(entry.id).protectionStatus, 'unknown');
  } finally { broker.getOpenOrders = realOrders; broker.getPositions = realPositions; }
});

test('get_pnl counts a partial sell as realized at once, adds the broker\'s open profit, and skips sells with no recorded buy', async () => {
  const { recordFills } = from('review/fills');
  const fill = (id, symbol, side, qty, price, at) => ({ execId: id, brokerOrderId: 'o-' + id, permId: null, symbol, side, qty, price, fee: null, at });
  recordFills([
    fill('a1', 'AAA', 'buy', 10, 100, '2026-09-01T14:00:00Z'), fill('a2', 'AAA', 'buy', 10, 110, '2026-09-02T14:00:00Z'),
    fill('a0', 'AAA', 'buy', 2, 90, '2026-08-01T14:00:00Z'), fill('a0s', 'AAA', 'sell', 2, 80, '2026-08-02T14:00:00Z'), // an earlier, closed AAA trade: -20
    fill('a3', 'AAA', 'sell', 5, 120, '2026-09-10T14:00:00Z'),                       // 5 x (120 - 105) = +75, still holding 15
    fill('b1', 'BBB', 'buy', 4, 50, '2026-09-03T14:00:00Z'), fill('b2', 'BBB', 'sell', 4, 45, '2026-09-04T14:00:00Z'), // -20, closed
    fill('c1', 'CCC', 'sell', 3, 30, '2026-09-05T14:00:00Z'),                        // no buy on record
  ]);
  const original = broker.getPositions;
  broker.getPositions = async () => [{ symbol: 'AAA', qty: 15, avgCost: 105, marketValue: 1650, unrealizedPnL: 75 }];
  try {
    const all = JSON.parse(await traderTools.executeTraderTool('get_pnl', {}));
    assert.equal(all.realizedPnL, 35); assert.equal(all.unrealizedPnL, 75); assert.equal(all.totalPnL, 110);
    assert.equal(all.realizedOnOpenPositions, 75, 'only the partial sell on the current position, not the earlier closed AAA trade');
    const aaa = all.bySymbol.find(r => r.symbol === 'AAA');
    assert.deepEqual([aaa.realizedPnL, aaa.realizedThisPosition, aaa.unrealizedPnL, aaa.totalPnL, aaa.ledgerQty, aaa.heldQty], [55, 75, 75, 130, 15, 15]);
    assert.equal(all.bySymbol.find(r => r.symbol === 'CCC').unmatchedQty, 3);
    assert.ok(all.caveats.some(c => /no recorded buy/.test(c)));
    const scorecard = JSON.parse(await traderTools.executeTraderTool('get_scorecard', {}));
    assert.equal(scorecard.trades, 2, 'the scorecard sees only the two closed round trips');
    const one = JSON.parse(await traderTools.executeTraderTool('get_pnl', { symbol: 'bbb' }));
    assert.deepEqual([one.realizedPnL, one.unrealizedPnL, one.bySymbol.length], [-20, 0, 1]);
  } finally { broker.getPositions = original; }
});

test('get_journal filters by kind and date and pages backwards through the whole history without gaps or repeats', async () => {
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const kind = i % 5 === 0 ? 'entry' : 'skip';
    ids.push(journal.recordDecision(journal.decision(kind, 'trader', { symbol: i % 2 ? 'AAA' : 'BBB', rationale: 'r' + i })));
    if (i === 9 || i === 15) await new Promise(resolve => setTimeout(resolve, 5));
  }
  const call = input => traderTools.executeTraderTool('get_journal', input).then(JSON.parse);
  const seen = [];
  let page = await call({ limit: 4 });
  while (true) {
    seen.unshift(...page.decisions.map(d => d.rationale));
    if (!page.more) break;
    page = await call({ limit: 4, before: page.nextBefore });
  }
  assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => 'r' + i), 'every decision once, oldest first');
  const entries = await call({ kinds: ['entry'] });
  assert.deepEqual(entries.decisions.map(d => d.rationale), ['r0', 'r5', 'r10', 'r15', 'r20']);
  assert.equal(entries.more, false);
  // Many records share a millisecond here, which is what paging by position (not time) is for.
  const [from, to] = [ids[10].at, ids[16].at];
  const windowed = await call({ symbol: 'aaa', since: from, until: to });
  assert.deepEqual(windowed.decisions.map(d => d.rationale), ['r11', 'r13', 'r15']);
  const raw = input => traderTools.executeTraderTool('get_journal', input);
  assert.match(await raw({ kinds: ['diary'] }), /"ok":false/);
  assert.match(await raw({ before: 'nope' }), /Unknown decision id/);
});

test('an operator_request exit needs the operator to have named the stock themselves', async () => {
  const exit = (requestId, actorId) => agentContext.run({ role: 'trader', requestId, actorId, toolCallId: 'exit-' + requestId }, () =>
    traderTools.executeTraderTool('execute_exit', { symbol: 'AAPL', basis: 'operator_request', reason: 'The operator asked to close this position today.' }));
  // Relayed from a chat that never mentioned AAPL: the assistant's summary alone is not enough.
  const chat = commands.enqueueRequest('assistant', 'How is my portfolio doing?', 'alice');
  const relayed = agentContext.run({ role: 'assistant', requestId: chat.id, actorId: 'alice', toolCallId: 'relay-1' }, () => commands.enqueueRequest('trader', 'Sell AAPL'));
  assert.match(JSON.parse(await exit(relayed.id, 'alice')).error, /did not name it/);
  // Relayed from a chat that did name it: passes this check (and fails later for other reasons).
  const asked = commands.enqueueRequest('assistant', 'please sell my aapl shares', 'alice');
  const named = agentContext.run({ role: 'assistant', requestId: asked.id, actorId: 'alice', toolCallId: 'relay-2' }, () => commands.enqueueRequest('trader', 'Sell AAPL'));
  assert.doesNotMatch(String(JSON.parse(await exit(named.id, 'alice')).error), /did not name it|operator_request needs/);
  // A scheduled cycle can never claim it.
  assert.match(JSON.parse(await exit('cycle-x', 'system')).error, /scheduled review/);
});

test('mentionsSymbol matches whole tickers only', () => {
  assert.equal(traderTools.mentionsSymbol('sell my aapl please', 'AAPL'), true);
  assert.equal(traderTools.mentionsSymbol('close BRK.B', 'BRK/B'), true);
  assert.equal(traderTools.mentionsSymbol('the AAPLX fund', 'AAPL'), false);
  assert.equal(traderTools.mentionsSymbol('cut tech exposure', 'AAPL'), false);
});

test('an exit whose reason describes holding is refused', async () => {
  for (const reason of ['Thesis remains intact, keep holding into earnings.', 'Retain the position; no exit warranted today.']) {
    const result = JSON.parse(await agentContext.run({ role: 'trader', requestId: 'hold-' + reason.length, actorId: 'system', toolCallId: 'h' + reason.length }, () =>
      traderTools.executeTraderTool('execute_exit', { symbol: 'AAPL', basis: 'risk_reduction', reason })));
    assert.match(result.error, /describes keeping the position/);
  }
});

test('a crypto sell that leaves only fee dust closes the round trip; a stock remainder does not', () => {
  const { recordFills, isFlat } = from('review/fills');
  const { computeOutcomes } = from('review/ledger');
  const { pnlReport } = from('review/pnl');
  const { readFills } = from('review/fills');
  recordFills([
    { execId: 'btc-b1', brokerOrderId: 'bb1', permId: null, symbol: 'BTC/USD', side: 'buy', qty: 0.04304851, price: 63584.55, fee: null, at: '2026-08-11T22:45:24.335Z' },
    { execId: 'btc-b2', brokerOrderId: 'bb1', permId: null, symbol: 'BTC/USD', side: 'buy', qty: 0.03585149, price: 63625.856, fee: null, at: '2026-08-11T22:45:24.336Z' },
    { execId: 'btc-s1', brokerOrderId: 'bs1', permId: null, symbol: 'BTC/USD', side: 'sell', qty: 0.078702749, price: 63028.78, fee: null, at: '2026-08-16T15:49:25.992Z' },
  ]);
  const trips = computeOutcomes({ symbol: 'BTC/USD' });
  assert.equal(trips.length, 1);
  assert.equal(pnlReport(readFills(), []).bySymbol.find(r => r.symbol === 'BTC/USD').ledgerQty, 0);
  assert.equal(isFlat('AAPL', 1, 100), false, 'one share left is a position');
  assert.equal(isFlat('BTC/USD', 0.5, 1), false, 'half a coin left is a position');
});

test('Anthropic calls mark the system prompt and the conversation tail for caching, and count cached input', async () => {
  const { AnthropicProvider } = from('core/modelProvider');
  const provider = new AnthropicProvider({ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'test' });
  let sent;
  provider.client = { messages: { create: async body => { sent = body; return {
    stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 9000 } }; } } };
  const result = await provider.chat({ systemPrompt: 'rules', tools: [], maxTokens: 100,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
  assert.deepEqual(sent.system, [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(sent.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(result.usage.inputTokens, 9100, 'the total includes the cached part');
  assert.equal(result.usage.cachedInputTokens, 9000);
});

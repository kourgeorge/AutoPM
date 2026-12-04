'use strict';
// The conversation (command menu, chat feed, live activity) and the agent floor.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
function hideCommands() {
  $('command-menu').hidden = true;
  messageInput.setAttribute('aria-expanded','false');
  messageInput.removeAttribute('aria-activedescendant');
}
function highlightCommand() {
  const options = [...$('command-list').children];
  options.forEach((option,index)=>option.setAttribute('aria-selected',String(index === commandIndex)));
  if(options[commandIndex]) {
    messageInput.setAttribute('aria-activedescendant',options[commandIndex].id);
    options[commandIndex].scrollIntoView({block:'nearest'});
  } else messageInput.removeAttribute('aria-activedescendant');
}
function updateCommands() {
  const match = /^\/([^\s/]*)$/.exec(messageInput.value);
  if(!commands.length || commandDismissed || document.activeElement !== messageInput ||
    !match || messageInput.selectionStart === 0 || messageInput.selectionStart !== messageInput.selectionEnd) return hideCommands();
  const prefix = match[1].toLowerCase();
  commandMatches = commands.filter(command=>[command.name,...command.aliases].some(name=>name.toLowerCase().startsWith(prefix)));
  commandIndex = 0;
  $('command-list').replaceChildren(...commandMatches.map((command,index)=>{
    const option = text('li','');
    option.id = `command-option-${index}`; option.setAttribute('role','option');
    option.append(text('strong',`/${command.name}${command.args?' '+command.args:''}`),text('small',command.help));
    option.onpointerdown = event=>event.preventDefault(); // Keep focus in the input during selection.
    option.onclick = ()=>chooseCommand(index);
    option.onpointermove = event=>{if(event.pointerType === 'mouse'){commandIndex=index;highlightCommand();}};
    return option;
  }));
  $('command-empty').hidden = commandMatches.length > 0;
  $('command-menu').hidden = false;
  messageInput.setAttribute('aria-expanded','true');
  highlightCommand();
}
function chooseCommand(index) {
  const command = commandMatches[index];
  if(!command) return;
  messageInput.value = `/${command.name} `;
  hideCommands();
  messageInput.focus();
  messageInput.setSelectionRange(messageInput.value.length,messageInput.value.length);
}
messageInput.addEventListener('input',()=>{commandDismissed=false;updateCommands();});
messageInput.addEventListener('focus',()=>{commandDismissed=false;updateCommands();});
messageInput.addEventListener('select',updateCommands);
messageInput.addEventListener('click',updateCommands);
messageInput.addEventListener('blur',hideCommands);
messageInput.addEventListener('keydown',event=>{
  if(event.isComposing || event.keyCode === 229) { if(event.key === 'Enter')event.preventDefault(); return; }
  if(event.ctrlKey || event.metaKey || event.altKey) return;
  if($('command-menu').hidden) {
    if(event.key === 'ArrowDown' && /^\/\S*$/.test(messageInput.value)) {commandDismissed=false;updateCommands();if(!$('command-menu').hidden)event.preventDefault();}
    return;
  }
  if(event.key === 'Escape') {event.preventDefault();commandDismissed=true;hideCommands();}
  else if((event.key === 'ArrowDown' || event.key === 'ArrowUp') && commandMatches.length) {
    event.preventDefault();commandIndex=(commandIndex+(event.key==='ArrowDown'?1:-1)+commandMatches.length)%commandMatches.length;highlightCommand();
  } else if((event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) && commandMatches.length) {
    event.preventDefault();chooseCommand(commandIndex);
  }
});

// ── Conversation ───────────────────────────────────────────────────────────
// One display-name map for every agent; who() falls back to the raw role unless told otherwise.
const agentName = { operator:'You', assistant:'Assistant', trader:'Trader', researcher:'Research', system:'System', unassigned:'Unassigned' };
const who = (r, fallback = r) => agentName[r] || fallback;
// Old research ran as a trader task in 'review_only' mode; new research is its own agent.
const taskMode = r => r.role === 'researcher' ? 'Stock research · no trading tools' : r.mode === 'review_only' ? 'Assessment only · trading tools disabled' : 'Normal agent request';
function entrySource(entry) {
  if (entry.kind === 'operator') return 'operator';
  if (entry.source || entry.tool?.agent) return entry.source || entry.tool.agent;
  // Older history predates explicit source metadata.
  if (/^(?:trader request |\[Trader(?:Tool)?\])/i.test(entry.text)) return 'trader';
  if (entry.kind === 'reply' || entry.kind === 'chart' || /^\[assistant\]/i.test(entry.text)) return 'assistant';
  return 'system';
}
function messageMeta(entry, source) {
  const meta = text('div', '', 'message-meta');
  meta.append(text('span', who(source), 'message-author'));
  const kind = entry.kind === 'alert' ? 'Alert' : entry.kind === 'log' ? (entry.level || 'Event')
    : entry.kind === 'chart' ? 'Chart' : source === 'system' ? 'Update' : '';
  if (kind) meta.append(text('span', kind, 'message-type'));
  const time = text('time', clock(entry.at));time.dateTime = entry.at;time.title = new Date(entry.at).toLocaleString();
  meta.append(time);
  return meta;
}
// Build a small, safe Markdown subset with text nodes; model output is never HTML.
function appendInline(parent, value) {
  const fragments = value.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  for (const fragment of fragments) {
    if (fragment.startsWith('**') && fragment.endsWith('**')) parent.append(text('strong', fragment.slice(2,-2)));
    else if (fragment.startsWith('`') && fragment.endsWith('`')) parent.append(text('code', fragment.slice(1,-1)));
    else parent.append(document.createTextNode(fragment));
  }
}
function replyBody(value) {
  const body = text('div', '', 'reply-body');
  let paragraph = [], list = null, code = null;
  const flush = () => { if (paragraph.length) { const p = text('p',''); appendInline(p,paragraph.join('\n')); body.append(p); paragraph=[]; } };
  for (const line of value.split('\n')) {
    if (line.trimStart().startsWith('```')) { flush(); list=null; if(code){body.append(text('pre',code.join('\n')));code=null;}else code=[]; continue; }
    if (code !== null) { code.push(line); continue; }
    const heading = /^#{1,6}\s+(.+)/.exec(line), bullet = /^\s*(?:[-*]|\d+[.)])\s+(.+)/.exec(line);
    if (heading) { flush(); list=null; const h=text('h3','');appendInline(h,heading[1]);body.append(h); }
    else if (bullet) { flush(); if(!list){list=text('ul','');body.append(list);} const li=text('li','');appendInline(li,bullet[1]);list.append(li); }
    else if (!line.trim()) { flush(); list=null; }
    else { list=null; paragraph.push(line); }
  }
  flush(); if(code !== null)body.append(text('pre',code.join('\n')));
  return body;
}
function toolCallEntry(entry) {
  const tool = entry.tool;
  const details = text('details', '', 'tool-call');
  const summary = text('summary', '');
  const legacy = /^\[([^\]]+)\]\s+([^\s(]+)\((.*?)\)\s*(?:→|$)/s.exec(entry.text);
  const name = tool?.name || legacy?.[2] || 'Tool call';
  const caller = tool?.agent || legacy?.[1];
  const agent = { assistant: 'Assistant', trader: 'Trader' }[caller] || caller || 'Unknown caller';
  details.dataset.source = caller || 'system';
  const parameters = tool
    ? tool.input && typeof tool.input === 'object' && !Array.isArray(tool.input)
      ? Object.entries(tool.input).map(([key,value]) => `${key}=${JSON.stringify(value)}`).join(', ')
      : tool.input == null ? '' : JSON.stringify(tool.input)
    : legacy?.[3] ?? 'parameters unavailable';
  const agentBadge = text('span',agent,'badge tool-call-agent');agentBadge.dataset.agent = caller || 'unknown';
  agentBadge.title = `${agent} called this tool`;
  const signature = text('span','','tool-call-signature');signature.title = `${name}(${parameters})`;
  signature.append(text('span',name,'tool-call-name'),text('span',`(${parameters})`,'tool-call-params'));
  summary.append(agentBadge,signature);
  const resultLabel = text('span', 'Tool result', 'tool-call-type');
  if (tool) {
    let failed = tool.failed === true;
    if (tool.output !== undefined) try {
      const result = JSON.parse(tool.output);
      failed = result?.ok === false || !!result?.error || result?.isError === true;
    } catch { /* Plain-text results are shown verbatim when expanded. */ }
    if (failed) { resultLabel.textContent = 'Error';resultLabel.classList.add('tool-call-error'); }
  }
  summary.append(resultLabel);
  const time = text('time', clock(entry.at));time.dateTime = entry.at;time.title = new Date(entry.at).toLocaleString();
  summary.append(time);
  const body = text('div', '', 'tool-call-body');
  // Keep full payloads in memory; build the potentially large detail DOM only on opening.
  details.addEventListener('toggle', async () => {
    if (!details.open || body.hasChildNodes() || details.dataset.loading) return;
    if (!tool) {
      body.append(text('p', 'Full input and output were not saved for this older call.'), text('pre', entry.text));
      return;
    }
    // The feed keeps only the receipt id; the output lives on the saved tool call.
    let output = tool.output;
    if (output === undefined) {
      details.dataset.loading = '1';
      try { output = (await api(`tool-output/${encodeURIComponent(tool.id)}`)).output ?? 'No result was recorded.'; }
      catch (error) { output = `Saved output unavailable: ${error.message}`; }
      finally { delete details.dataset.loading; }
      if (body.hasChildNodes()) return;
    }
    try { output = JSON.stringify(JSON.parse(output), null, 2); } catch { /* Preserve non-JSON output. */ }
    for (const [label, value] of [['Input', JSON.stringify(tool.input, null, 2) ?? 'null'], ['Output', output]]) {
      const section = text('section', '', 'tool-call-payload'), pre = text('pre', value);
      pre.tabIndex = 0;pre.setAttribute('aria-label', `${name} ${label.toLowerCase()}`);
      section.append(text('h3', label), pre);body.append(section);
    }
    const references=text('div','','tool-call-reference review-links');
    if(tool.requestId)references.append(uiButton('Open agent request',()=>openAgentTask(tool.requestId)));
    if(tool.id)references.append(uiButton('Open saved receipt',()=>openSavedRecord('tool',tool.id,0,[],tool.requestId || null)));
    if(references.hasChildNodes())body.append(references);
  });
  details.append(summary, body);
  return details;
}
function renderWelcome() {
  const feed=$('feed');
  const hidden=!!feed.querySelector('.msg.operator, .msg.reply, .msg.chart, .msg.alert, .msg.tool[data-source="assistant"]') || ($('show-log').checked && !!feed.querySelector('.msg.log, .msg.tool'));
  if ($('welcome').hidden !== hidden) $('welcome').hidden=hidden;
}

function removeConversationMessages(through = Infinity) {
  for (const row of $('feed').querySelectorAll('.msg')) {
    if (Number(row.dataset.seq) > through) continue;
    for (const chart of row.querySelectorAll('.chat-series-plot')) chatChartObserver.unobserve(chart);
    row.remove();
  }
  renderWelcome();
}
function configureConversationClear(s) {
  const account = s.health.runtime.accountId;
  if (!account) return;
  const key = 'autotrade.conversationClearedThrough:'+account;
  if (key === conversationClearKey) return;
  conversationClearKey = key;
  try {
    const saved = Number(localStorage.getItem(key));
    conversationClearedThrough = Number.isSafeInteger(saved) && saved >= 0 ? saved : 0;
  } catch { conversationClearedThrough = 0; }
  removeConversationMessages(conversationClearedThrough);
}
$('clear-conversation').onclick = () => {
  conversationClearedThrough = cursor;
  try { if (conversationClearKey) localStorage.setItem(conversationClearKey,String(cursor)); } catch {}
  removeConversationMessages();
  $('feed').scrollTop = 0;
  messageInput.focus();
  notice('Conversation view cleared. Saved history and assistant memory are unchanged.',true);
};

function liveEntry(entry, body) {
  const row=text('div','',`activity-entry ${entry.kind} ${entry.level?.toLowerCase() || ''}`);
  row.dataset.seq=entry.seq;
  const source=entrySource(entry);row.dataset.source=source;
  const time=text('time',logClock.format(new Date(entry.at)));time.dateTime=entry.at;time.title=new Date(entry.at).toLocaleString();
  const entity=text('span',who(source),'activity-entity');entity.title=entity.textContent;
  const kind=entry.kind==='log'?(entry.level || 'LOG'):entry.kind==='operator'
    ? (/^\s*(?:\/\S+|(?:approve|reject)\b)/i.test(entry.text) ? 'COMMAND' : 'MESSAGE')
    : ({reply:'REPLY',chart:'CHART',alert:'ALERT'}[entry.kind] || entry.kind.toUpperCase());
  const label=text('span',`[${kind}]`,'activity-kind');
  // A tool call, by any agent, opens to its full input and output, as in the chat.
  const content=entry.kind==='log' && entry.level==='TOOL' ? toolCallEntry(entry) : text('p',body);
  row.append(time,entity,label,content);
  return row;
}
function appendLiveEntries(fragment) {
  if (!fragment.hasChildNodes()) return;
  const feed=$('live-feed'), scrollTop=feed.scrollTop;
  const atBottom=feed.scrollHeight-scrollTop-feed.clientHeight<24;
  $('live-feed-empty').hidden=true;
  feed.append(fragment);
  const rows=feed.querySelectorAll('.activity-entry'), cut=Math.max(0,rows.length-1000);
  // Measure how far the first kept row moves in layout pixels (the units of
  // scrollTop); on-screen rect heights are scaled by the text-size zoom.
  const anchor=rows[cut], anchorTop=anchor.offsetTop;
  for (let index=0; index<cut; index++) rows[index].remove();
  // Preserve the line being read when old scrollback is trimmed.
  feed.scrollTop=atBottom ? feed.scrollHeight : Math.max(0,scrollTop-(anchorTop-anchor.offsetTop));
}
$('open-conversation').onclick=()=>{showView('live');messageInput.focus();};

// While the conversation follows new rows it glides to the bottom instead of jumping a row at a
// time, which flickers during a burst of tool calls. Any scroll by the reader stops the following.
let feedFollowing = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
for (const type of ['wheel','touchstart','keydown','pointerdown']) $('feed').addEventListener(type, () => { feedFollowing = false; }, {passive: true});
function addEntries(entries) {
  const feed = $('feed'), atBottom = feedFollowing || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  const liveRows = document.createDocumentFragment();
  if (!entries.some(entry => entry.seq > cursor)) { renderThinking(); return; }
  for (const entry of entries) {
    if (entry.seq <= cursor) continue;
    cursor = entry.seq;
    if (entry.kind === 'log' && entry.level === 'TOOL' && entry.tool) noteAgentTool(entry);
    if (entry.kind === 'reply' || entry.kind === 'chart') awaitingReply = 0;
    // Older stored replies include a request label; keep it out of the conversation too.
    const body = entry.kind === 'reply' ? entry.text.replace(/^(?:assistant|trader) request [A-Za-z0-9:_-]+: /, '') : entry.text;
    liveRows.append(liveEntry(entry, body));
    const source = entrySource(entry);
    const isOperationalInfo = entry.kind === 'log' && entry.level === 'INFO';
    if (source === 'system' || isOperationalInfo || entry.seq <= conversationClearedThrough) continue;
    const isTool = entry.kind === 'log' && entry.level === 'TOOL';
    const row = text('div', '', `msg ${isTool ? 'tool' : entry.kind}${entry.level ? ' level-' + entry.level.toLowerCase() : ''}`);
    row.dataset.seq = entry.seq;
    row.dataset.source = source;
    const meta = messageMeta(entry, source);
    if (isTool) row.append(toolCallEntry(entry));
    else row.append(meta, entry.kind === 'chart' && entry.chart ? chatChart(entry.chart) : entry.kind === 'reply' ? replyBody(body) : text(entry.kind === 'chart' ? 'pre' : 'p', body));
    feed.append(row);
  }
  appendLiveEntries(liveRows);
  while (feed.querySelectorAll('.msg').length > 400) {
    const oldest = feed.querySelector('.msg');
    for (const chart of oldest.querySelectorAll('.chat-series-plot')) chatChartObserver.unobserve(chart);
    oldest.remove();
  }
  renderWelcome();
  // Show or hide the thinking bar first: it shrinks the feed, so scrolling before it appears
  // stops short and leaves the end of the newest message hidden under it.
  renderThinking();
  if (!$('welcome').hidden) { feedFollowing = false; feed.scrollTop = 0; }
  else if (atBottom || entries.some(e => e.kind === 'operator')) {
    feedFollowing = true;
    feed.scrollTo({top: feed.scrollHeight, behavior: reducedMotion.matches ? 'auto' : 'smooth'});
  }
}
// While following, stay at the bottom when the feed shrinks later, e.g. the thinking bar
// appearing on the next status poll.
new ResizeObserver(() => { if (feedFollowing && $('welcome').hidden) $('feed').scrollTop = $('feed').scrollHeight; }).observe($('feed'));
$('show-log').onchange = () => {
  $('feed').classList.toggle('hide-log', !$('show-log').checked);
  renderWelcome();
  try { localStorage.setItem('autotrade.showLog', $('show-log').checked ? '1' : '0'); } catch {}
};
try { if (localStorage.getItem('autotrade.showLog') === '1') { $('show-log').checked = true; $('feed').classList.remove('hide-log'); } } catch {}
function renderThinking() {
  const assistant = status?.assistant?.lane?.state === 'thinking';
  // A reply normally arrives well inside two minutes; stop claiming one is coming after that.
  const waiting = awaitingReply && Date.now() - awaitingReply < 120000;
  // Runs every second; only touch the page when something changed so the chat stays still.
  const hidden = !(assistant || waiting), label = assistant ? 'The assistant is thinking…' : 'Waiting for the assistant…';
  if ($('thinking').hidden !== hidden) $('thinking').hidden = hidden;
  if ($('thinking-text').textContent !== label) $('thinking-text').textContent = label;
}
async function sendMessage(value) {
  const slash = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/.exec(value);
  if (slash) {
    const result = await api('commands/' + encodeURIComponent(slash[1]), {args: slash[2] || ''});
    if (!result.ok) throw new Error(result.error || 'Command failed');
    notice(`/${slash[1]} completed.`, true);
  } else if (value.trimStart().startsWith('/')) { throw new Error('Choose a command from the list.'); }
  else {
    await api('messages', {text: value});
    awaitingReply = Date.now();
  }
  await refresh();
}
function askAbout(question) {
  showView('live');
  $('activity').scrollIntoView({block:'nearest'});
  messageInput.value = question; messageInput.focus();
  messageInput.setSelectionRange(question.length, question.length);
}

// ── Agent floor: one card per agent with its state, a plain sentence of what it is doing,
// and a dot that travels between cards when one agent hands work to another. ──────────────
const DESK_AGENTS = ['assistant','trader','researcher'];
// What each tool call means to a person watching. Unknown tools fall back to their name.
const toolPhrases = {
  get_account:'Checking cash and equity', get_positions:'Looking at your positions', get_open_orders:'Checking open orders',
  get_orders:'Reading recent orders', get_market_status:'Checking the market session', get_market_context:'Reading the market backdrop',
  get_macro_regime:'Reading the economic backdrop', get_watchlist_scan:'Scanning the watchlist', get_signals:s=>`Reading ${s||'the'} trend signals`,
  get_entry_plan:s=>`Working out an entry plan for ${s||'a stock'}`, get_correlation:s=>s?`Comparing ${s} with what you hold`:'Comparing holdings',
  get_exposure:'Checking how much is invested where', get_calendar:'Checking the trading calendar', get_economic_calendar:'Checking upcoming economic events',
  get_fundamentals:s=>`Checking ${s||'company'} fundamentals`, get_company_filings:s=>`Reading ${s||'company'} filings`,
  get_news:s=>s?`Reading ${s} news`:'Reading market news', web_search:(s,q)=>q?`Searching the web: ${q}`:'Searching the web', read_source:'Reading a source',
  get_stock_bars:s=>`Looking at the ${s||'price'} chart`, get_stock_snapshot:s=>`Checking the ${s||''} price`.replace('  ',' '), get_stock_latest_quote:s=>`Checking the ${s||''} quote`.replace('  ',' '),
  get_price_stats:s=>`Measuring ${s||'price'} moves`, get_intraday_volume:s=>`Checking ${s||'today’s'} volume`, get_most_active_stocks:'Looking at the most active stocks',
  get_market_movers:'Looking at today’s biggest movers', get_portfolio_history:'Reading the equity history', get_journal:'Reading past decisions', get_decision_review:'Reviewing all the trader’s decisions', get_trader_profile:'Building a picture of how the trader behaves', get_pnl:'Adding up realized and open profit',
  get_scorecard:'Reviewing the track record', get_signal_scorecard:'Checking which signals work', get_benchmark:'Comparing with the market', get_lessons:'Reading saved lessons', write_lesson:'Writing down a lesson',
  get_pending_events:'Reading new alerts', ack_event:'Marking an alert as handled', get_position_review:s=>`Reviewing the ${s||''} holding`.replace('  ',' '),
  get_thesis_status:s=>`Checking the ${s||''} investment case`.replace('  ',' '), compare_position_actions:s=>`Weighing keep, trim or sell for ${s||'a holding'}`,
  get_decision_followup:'Following up on an earlier decision', get_evidence:'Reading saved evidence', get_research_updates:s=>s?`Reading the ${s} research`:'Reading research results',
  record_position_review:s=>`Saving the ${s||''} holding review`.replace('  ',' '), record_candidate_review:s=>`Saving the ${s||''} verdict`.replace('  ',' '), record_research_review:s=>`Saving the ${s||''} research`.replace('  ',' '),
  execute_entry:s=>`Sending a ${s||''} buy order`.replace('  ',' '), execute_exit:s=>`Sending a ${s||''} sell order`.replace('  ',' '), annotate_position:s=>`Adding a note to ${s||'a holding'}`,
  request_research:s=>`Asking Research to study ${s||'a stock'}`, send_to_trader:'Passing your request to the Trader', sleep:'Finishing this check',
  adopt_holding:s=>`Taking over ${s||'a holding'}`, rearm_protection:s=>`Re-arming the ${s||''} stop`.replace('  ',' '), confirm_protection:s=>`Linking the ${s||''} stop`.replace('  ',' '),
  reconcile_orders:'Re-checking orders with the broker', set_trading_paused:'Pausing or resuming trading',
  get_requests:'Checking requests between agents', get_request_trace:'Tracing an earlier request', get_state:'Reading the engine state',
  get_policy_playbook:'Reading the trading playbook', get_strategy_settings:'Reading your settings', update_trading_settings:'Changing your settings', propose_policy_changes:'Testing a settings change on past decisions',
  get_app_endpoints:'Looking at the dashboard pages', read_app:'Reading a dashboard page', get_saved_context:'Reading saved notes', get_tool_result:'Reading an earlier result',
  show_price_history:s=>`Drawing a ${s||'price'} chart`, show_performance_comparison:'Drawing a performance chart',
};
function toolPhrase(tool) {
  const input = tool?.input && typeof tool.input === 'object' ? tool.input : {};
  const symbol = typeof input.symbol === 'string' ? input.symbol.toUpperCase() : Array.isArray(input.symbols) ? input.symbols.slice(0,3).join(', ') : '';
  const phrase = toolPhrases[tool?.name];
  return typeof phrase === 'function' ? phrase(symbol, typeof input.query === 'string' ? input.query : '') : phrase || (tool?.name ? tool.name.replace(/_/g,' ') : '');
}
const desks = {};
for (const agent of DESK_AGENTS) desks[agent] = { lastTool: null, toolsSinceStart: 0, startedAt: null, state: null };
/** Called for every new tool-call line, so the card says what the agent is doing now. */
function noteAgentTool(entry) {
  const desk = desks[entry.tool?.agent];
  if (!desk) return;
  desk.lastTool = { name: entry.tool.name, input: entry.tool.input, at: Date.parse(entry.at) };
  // History loaded on start-up says what the agent last did, not that it is working now.
  if (Date.now() - desk.lastTool.at > 120000) return;
  // A call can land before the status that says the agent started; count it from then.
  if (desk.state !== 'thinking') { desk.state = 'thinking'; desk.startedAt = desk.lastTool.at; desk.toolsSinceStart = 0; }
  desk.toolsSinceStart++;
}
const shortDuration = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s/60)}m ${String(s%60).padStart(2,'0')}s` : `${Math.floor(s/3600)}h ${Math.floor(s/60)%60}m`; };
const roughDuration = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? 'under a minute' : m < 60 ? `${m}m` : `${Math.floor(m/60)}h ${m%60}m`; };
function deskView(agent, s, approvals) {
  const lane = deskLane(agent, s), desk = desks[agent], now = Date.now();
  let state = lane?.state || 'starting', doing = lane?.detail || '', meta = [], progress = null;
  if (agent === 'trader' && approvals && state !== 'thinking') { state = 'awaiting'; doing = `Waiting for you: ${approvals} order${approvals > 1 ? 's' : ''} to approve`; meta = ['See the Decision desk']; }
  else if (state === 'thinking') {
    const fresh = desk.lastTool && desk.startedAt && desk.lastTool.at >= desk.startedAt - 1000;
    doing = fresh ? toolPhrase(desk.lastTool) : agent === 'trader' ? 'Starting a check' : agent === 'researcher' ? (lane.detail || 'Researching') : 'Reading your message';
    if (agent === 'trader' && s.trader?.cycle?.n) meta.push(`cycle ${s.trader.cycle.n}`);
    if (fresh) meta.push({ code: desk.lastTool.name });
    if (desk.startedAt) meta.push(`${desk.toolsSinceStart} tool call${desk.toolsSinceStart === 1 ? '' : 's'} · ${shortDuration(now - desk.startedAt)}`);
    if (agent === 'researcher' && s.researcher?.queued > 1) meta.push(`${s.researcher.queued - 1} more queued`);
  } else if (agent === 'trader') {
    if (s.health?.paused) { state = 'idle'; doing = 'Paused · no reviews or orders of its own'; meta = ['Your requests still run', 'Protection checks continue']; }
    else if (state === 'sleeping') {
      const next = Date.parse(s.trader?.nextCheckAt), every = s.trader?.checkEveryMs, last = s.trader?.cycle?.lastMs;
      doing = Number.isFinite(next) ? (next > now ? `Resting · next check in ${roughDuration(next - now)}` : 'Resting · next check is due') : 'Resting until the next check or alert';
      meta = [s.trader?.cycle?.n ? `cycle ${s.trader.cycle.n}` : '', last ? `last check took ${shortDuration(last)}` : '', 'an alert wakes it sooner'].filter(Boolean);
      if (Number.isFinite(next) && every) progress = Math.max(0, Math.min(1, (next - now) / every));
    }
  } else if (agent === 'researcher') {
    if (!s.researcher?.queued) doing = 'No research running';
    if (desk.lastTool && /^record_/.test(desk.lastTool.name)) meta.push(`last: ${toolPhrase(desk.lastTool).replace(/^Saving the /, '')}`);
  } else if (agent === 'assistant' && state === 'idle') doing = 'Ready for your question';
  if (state === 'starting' && !doing) doing = 'Starting…';
  if (state === 'error' && !doing) doing = 'Something went wrong';
  return { state, doing, meta, progress };
}
const deskLane = (agent, s) => agent === 'trader' ? s.trader?.lane : agent === 'assistant' ? s.assistant?.lane : s.researcher?.lane;
const deskPill = { thinking:'working', sleeping:'resting', awaiting:'needs you', idle:'ready', starting:'starting', error:'error' };
let floorApprovals = 0;
function renderAgentFloor(s = status) {
  if (!s) return;
  for (const agent of DESK_AGENTS) {
    const el = document.querySelector(`.agent-desk[data-agent="${agent}"]`), desk = desks[agent];
    if (!el) continue;
    const laneState = deskLane(agent, s)?.state;
    if (laneState === 'thinking' && desk.state !== 'thinking') { desk.startedAt = Date.now(); desk.toolsSinceStart = 0; }
    if (laneState !== 'thinking') desk.startedAt = null;
    desk.state = laneState;
    const view = deskView(agent, s, agent === 'trader' ? floorApprovals : 0);
    if (el.dataset.state !== view.state) {
      el.dataset.state = view.state;
      el.classList.remove('changed'); void el.offsetWidth; el.classList.add('changed');
    }
    const pill = el.querySelector('.desk-pill'), doing = el.querySelector('.desk-doing'), meta = el.querySelector('.desk-meta');
    if (pill.textContent !== deskPill[view.state]) pill.textContent = deskPill[view.state] || view.state;
    if (doing.textContent !== view.doing) { doing.textContent = view.doing; doing.title = view.doing; doing.classList.remove('swap'); void doing.offsetWidth; doing.classList.add('swap'); }
    const metaKey = JSON.stringify(view.meta);
    if (meta.dataset.key !== metaKey) {
      meta.dataset.key = metaKey;
      meta.replaceChildren(...view.meta.flatMap((part, i) => [...(i ? [' · '] : []), typeof part === 'string' ? part : text('code', part.code)]));
    }
    el.setAttribute('aria-label', `${who(agent)}: ${deskPill[view.state] || view.state}. ${view.doing}`);
    const ring = el.querySelector('.desk-ring-progress');
    ring.style.strokeDashoffset = view.state === 'sleeping' && view.progress != null ? String(176 * (1 - view.progress)) : '';
  }
}
// Handoffs: each request one agent made of another. A new one flies from asker to worker; a
// finished one flies back with "done". The first load only remembers what it sees.
let seenHandoffs = null;
function renderHandoffs(list = []) {
  const known = seenHandoffs;
  seenHandoffs = new Map(list.map(h => [h.id, h.status]));
  if (!known || $('view-live').hidden) return;
  for (const h of list.slice().reverse()) {
    const label = h.symbol || (h.to === 'trader' ? 'your request' : 'a task');
    const before = known.get(h.id), finished = ['completed','failed','interrupted'].includes(h.status);
    if (before === undefined && !finished) flyHandoff(h.from, h.to, h.to === 'researcher' ? `Research ${label}` : `${who(h.to)}: ${label}`);
    else if (before !== undefined && !['completed','failed','interrupted'].includes(before) && finished) flyHandoff(h.to, h.from, h.status === 'completed' ? `${label} done` : `${label} stopped`);
  }
}
function flyHandoff(from, to, label) {
  const floor = $('agent-floor'), a = floor.querySelector(`[data-agent="${from}"] .desk-avatar`), b = floor.querySelector(`[data-agent="${to}"] .desk-avatar`);
  if (!a || !b || reducedMotion.matches) return;
  const box = floor.getBoundingClientRect(), ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
  // The page can be zoomed by the text-size control; positions are in unzoomed layout pixels.
  const zoom = floor.offsetWidth ? box.width / floor.offsetWidth : 1;
  const p = { x: (ra.left - box.left + ra.width/2 - 5) / zoom, y: (ra.top - box.top + ra.height/2 - 5) / zoom };
  const q = { x: (rb.left - box.left + rb.width/2 - 5) / zoom, y: (rb.top - box.top + rb.height/2 - 5) / zoom };
  const dot = text('div', '', 'desk-handoff');
  dot.style.setProperty('--c', getComputedStyle(floor.querySelector(`[data-agent="${from}"]`)).getPropertyValue('--c'));
  dot.append(document.createElement('i'), text('span', label));
  floor.append(dot);
  const stacked = Math.abs(q.x - p.x) < 40, mid = { x: (p.x + q.x) / 2 + (stacked ? 60 : 0), y: (p.y + q.y) / 2 - (stacked ? 0 : 34) };
  dot.animate([
    { transform: `translate(${p.x}px,${p.y}px)`, opacity: 0 },
    { transform: `translate(${mid.x}px,${mid.y}px)`, opacity: 1, offset: .5 },
    { transform: `translate(${q.x}px,${q.y}px)`, opacity: 1, offset: .9 },
    { transform: `translate(${q.x}px,${q.y}px)`, opacity: 0 },
  ], { duration: 1800, easing: 'cubic-bezier(.45,.05,.35,1)' }).onfinish = () => dot.remove();
}


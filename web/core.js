'use strict';
// Shared helpers, the API call, start-up, live updates and switching between views.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
const $ = id => document.getElementById(id);
let started = false, strategy, pendingStrategy, status, cursor = 0, refreshing = false, refreshAgain = false, refreshTimer = null;
let commands = [], commandMatches = [], commandIndex = 0, commandDismissed = false;
let stream = null, awaitingReply = 0, view = 'live';
let aiSettingsLoaded = false, aiSettingsSaving = false;
let conversationClearKey = null, conversationClearedThrough = 0;
const pendingOrderDetails = new Set(), lastPrices = new Map();
const messageInput = $('message-text');
const riskFractions = ['positionSizePct','maxDailyLossPct','maxGrossExposurePct'];
const riskNumbers = ['maxPositions','stopLossAtrMult','maxSingleWeightPct','maxSectorWeightPct'];
const riskOptional = ['riskPerTradePct','targetVolatilityPct','minRewardRisk','targetInvestedPct','minInvestedPct','maxEntriesPerDay','lossCooldownHours','trailingStopAtrMult'];
const riskLabels = { positionSizePct:'Maximum position size', maxDailyLossPct:'Daily loss limit', maxGrossExposurePct:'Gross exposure limit',
  maxPositions:'Maximum positions', stopLossAtrMult:'Stop distance (ATR)', maxSingleWeightPct:'Single-name limit', maxSectorWeightPct:'Sector limit',
  riskPerTradePct:'Risk per trade', targetVolatilityPct:'Annualized portfolio volatility target', minRewardRisk:'Minimum reward:risk', targetInvestedPct:'Investment target', minInvestedPct:'Investment floor',
  maxEntriesPerDay:'New entries per day', lossCooldownHours:'Cooldown after a loss', trailingStopAtrMult:'Trailing stop' };
const suggestions = [['Portfolio brief', 'How is my portfolio doing?'], ['Latest decision', 'Why did you make your last trade?'], ['Watchlist', 'What are you watching right now?'], ['Risk check', 'What risks should I know about?']];
const money = n => n == null ? 'Unavailable' : new Intl.NumberFormat('en-US', {style:'currency',currency:'USD'}).format(n);
const signedMoney = n => n == null ? '—' : (n > 0 ? '+' : '') + money(n);
const signedPct = n => n == null ? '' : `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
const direction = n => n > 0 ? 'up' : n < 0 ? 'down' : '';
const clock = at => new Date(at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'});
const logClock = new Intl.DateTimeFormat([], {hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
const text = (tag, value, cls) => { const e = document.createElement(tag); e.textContent = value; if(cls)e.className=cls; return e; };
let noticeTimer;
/** Errors stay until replaced; confirmations fade after a few seconds. */
const notice = (value, transient = false) => {
  clearTimeout(noticeTimer); $('notice').textContent = value; $('notice').hidden = !value;
  $('notice').classList.toggle('ok', transient);
  if (transient && value) noticeTimer = setTimeout(() => notice(''), 8000);
};
async function api(url, body) {
  const res = await fetch('/api/' + url, {headers: {'Content-Type':'application/json'}, ...(body === undefined ? {} : {method:'POST',body:JSON.stringify(body)})});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}
function attempt(fn) { return async event => { event?.preventDefault(); try { await fn(event); } catch(e) { notice(e.message); } }; }

// ── Start-up and live updates ──────────────────────────────────────────────
async function start() {
  started = true;
  showView(['activity','broker','strategy','performance','signals','usage','review'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'live', false);
  $('suggestions').replaceChildren(...suggestions.map(([label, question]) => {
    const chip = text('button', label, 'chip'); chip.type = 'button'; chip.title = question;
    chip.onclick = attempt(() => sendMessage(question));
    return chip;
  }));
  for (const button of document.querySelectorAll('[data-question]')) button.onclick = () => askAbout(button.dataset.question);
  const [tail, initialStatus] = await Promise.all([api('feed?tail=150'),api('status')]);
  configureConversationClear(initialStatus);
  addEntries(tail.entries);
  connectStream();
  await Promise.all([refresh(), loadStrategy(), loadAiSettings(), loadRetention(), loadAiConnection(), loadCommands(), loadPrompts()]);
}
/**
 * The server pushes every new conversation line and a signal on each account update. The browser
 * reconnects by itself and the server replays anything missed; polling below is only a backstop.
 */
function connectStream() {
  stream?.close();
  stream = new EventSource('/api/stream?after=' + cursor);
  stream.onopen = () => setLive(true);
  stream.onerror = () => {
    setLive(false);
    if (stream.readyState === EventSource.CLOSED) setTimeout(connectStream, 5000);
  };
  stream.addEventListener('feed', event => { addEntries([JSON.parse(event.data)]); scheduleRefresh(); });
  stream.addEventListener('tick', () => scheduleRefresh());
  stream.addEventListener('reset', () => { stream.close(); refresh().finally(connectStream); });
}
function setLive(on) {
  $('live').textContent = on ? 'Live' : 'Reconnecting…';
  $('live').classList.toggle('on', on);
}
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh().catch(e => notice('Could not refresh account: ' + e.message)), 250);
}
async function loadCommands() {
  commands = (await api('commands')).commands;
  updateCommands();
}

// ── Views ──────────────────────────────────────────────────────────────────
function showView(name, load = true) {
  view = name;
  $('view-label').textContent = {live:'Live trading', activity:'Activity history', broker:'Broker orders', strategy:'Settings', performance:'Performance', usage:'AI usage', review:'Review'}[name];
  for (const tab of document.querySelectorAll('[role=tab]')) {
    const selected = tab.dataset.view === name;
    tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  history.replaceState(null, '', name === 'live' ? location.pathname : '#' + name);
  if (name === 'live') $('live-feed').scrollTop = $('live-feed').scrollHeight;
  if (name === 'live') { renderWelcome(); $('feed').scrollTop = $('welcome').hidden ? $('feed').scrollHeight : 0; }
  if (load && (name === 'review' || name === 'performance')) refresh().catch(e => notice(e.message));
  if (load && name === 'activity') loadHistory();
  if (load && name === 'usage') loadUsage().catch(e => notice(e.message));
  if (load && name === 'signals') loadLearning().catch(e => notice(e.message));
  if (load && name === 'broker') { loadBrokerBook().catch(e => notice(e.message)); loadHistory('fills'); }
}
for (const tab of document.querySelectorAll('[role=tab]')) {
  tab.onclick = () => showView(tab.dataset.view);
  tab.onkeydown = event => {
    if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll('[role=tab]')], next = tabs[(tabs.indexOf(tab) + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + tabs.length) % tabs.length];
    next.focus(); showView(next.dataset.view);
  };
}


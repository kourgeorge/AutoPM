'use strict';
// The dashboard: account, watchlist and search, ticker chart, orders, history and requests.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
// ── Dashboard ──────────────────────────────────────────────────────────────
function rows(target, list, cells) { $(target).replaceChildren(...list.map(item => { const tr=document.createElement('tr'); for(const value of cells(item)){const td=document.createElement('td'); if(value instanceof Node)td.append(value); else td.textContent=value; tr.append(td);} return tr;})); }
async function refresh() {
  if (!started) return;
  if (refreshing) { refreshAgain = true; return; }
  refreshing = true;
  try {
    const review = view === 'review', performance = view === 'performance';
    const [s,p,a,e,f,c,l,lo,sc,w] = await Promise.all([api('status'),api('positions'),api('orders?status=all'),api('equity-history'),api(`feed?after=${cursor}&limit=200`),
      review ? api('agent-commands') : null, review ? api('lessons') : null, review ? api('lesson-outcomes').catch(()=>null) : null, performance ? api('scorecard' + ($('score-days').value ? '?days=' + $('score-days').value : '')) : null,
      api('watchlist').catch(()=>({watchlist:[],lastTickAt:null,error:'Watchlist unavailable'}))]);
    status = s;
    configureConversationClear(s);
    if ($('notice').textContent.startsWith('Could not refresh')) notice('');
    addEntries(f.entries);
    renderStatus(s);
    renderAiBudget(s.aiBudget);
    renderThinking();
    renderPortfolio(p, s);
    renderWatchlist(w);
    renderChart(e.points, s);
    for (const metric of document.querySelectorAll('.metrics > div')) {
      metric.title = [...metric.children].map(el=>el.textContent).filter(Boolean).join(' · ');
      metric.setAttribute('aria-label', metric.title);
    }
    renderOrders(a.orders);
    floorApprovals = a.orders.filter(o => o.status === 'pending').length;
    renderAgentFloor(s);
    renderHandoffs(s.handoffs);
    if (review) { renderRequests(c.commands); lessonRecords = new Map(((lo && lo.lessons) || []).map(o => [o.lessonId,o])); renderLessons(l.lessons); }
    if (performance) { renderScorecard(sc); loadBenchmark().catch(e => notice(e.message)); }
    if (view === 'activity') await loadHistory();
    if (view === 'usage') await loadUsage();
    if (view === 'signals') await loadLearning();
    if (view === 'broker') { await loadBrokerBook(); await loadHistory('fills'); }
  } finally {
    refreshing = false;
    if (refreshAgain) { refreshAgain = false; scheduleRefresh(); }
  }
}
/** The commits the engine started with, so a pull without a restart (or a build) is visible. */
function renderEngineVersion(v) {
  const el = $('engine-version');
  if (!v) { el.textContent = 'engine version unknown'; el.title = 'This engine does not report a version: it predates the version indicator. Restart it on the latest code.'; el.classList.add('behind'); return; }
  const head = v.commits[0];
  el.textContent = head ? `engine ${head.hash}${v.behind ? ' · restart needed' : ''}` : 'engine version unknown';
  el.classList.toggle('behind', !!v.behind || !head);
  const lines = v.commits.map(c => `${c.hash}  ${c.subject}`);
  el.title = [
    head ? `Running since ${clock(v.startedAt)} from ${v.build === 'dist' ? 'compiled dist/ files' : 'source (ts-node)'}.` : (v.error || 'Git is unavailable.'),
    v.behind ? `The folder is now at ${v.headNow}, newer than the running engine. Restart the engine${v.build === 'dist' ? ' after npm run build' : ''} to run it.` : '',
    '', 'Last commits:', ...lines,
  ].filter((l, i) => l || i > 1).join('\n');
}
function renderStatus(s) {
  $('account-id').textContent = s.health.runtime.accountId || 'CONNECTING TO ACCOUNT';
  $('venue').textContent = s.env.venue; $('venue').className = 'badge ' + s.env.venue;
  $('account-mode').textContent = s.env.venue; $('account-mode').className = 'badge ' + s.env.venue;
  setValue('equity', money(s.account?.equity));
  $('chart-value').textContent = money(s.account?.equity);
  // The label comes from the API: "Market open", "Extended hours" or "Market closed".
  $('market-session').textContent = s.market.label;
  $('market-session').classList.toggle('open', s.market.open===true);
  $('cash').textContent = money(s.account?.cash);
  $('invested').textContent = s.account?.invested == null ? '' : `${money(s.account.invested)} invested`;
  $('trading').textContent = s.health.paused ? 'Paused' : s.health.ready ? 'Running' : 'Needs attention';
  $('trading').className = s.health.paused ? 'warn' : s.health.ready ? 'up' : 'down';
  $('updated').textContent = s.lastTickAt ? `Updated ${clock(s.lastTickAt)}${s.market.session ? ' · market ' + s.market.session : ''}` : 'Waiting for data';
  $('pause').textContent = s.health.paused ? 'Resume trading' : 'Pause trading';
  renderEngineVersion(s.engine);
  const issues = [...s.health.issues];
  if (s.health.paused) issues.unshift('Trading is paused: the trader makes no reviews or orders of its own. Your requests still run, existing broker orders remain active, and protection checks continue.');
  if (s.health.dailyLossHalted) issues.push('The daily loss limit is latched. New entries are disabled for this session.');
  if (!s.engine) issues.push('The engine predates the version indicator, so it is running old code. Restart it (after npm run build if it runs from dist/).');
  else if (s.engine.behind) issues.push(`The engine is running ${s.engine.commits[0]?.hash}, but the folder is at ${s.engine.headNow}. Restart the engine${s.engine.build === 'dist' ? ' after npm run build' : ''} to run the new code.`);
  issues.push(...aiBudgetWarnings(s.aiBudget));
  renderAiBudgetPill(s.aiBudget);
  $('health').textContent = issues.join('\n');
  const pf = s.portfolio;
  $('exposure').textContent = pf?.grossDeployedPct != null ? `Deployed ${pf.grossDeployedPct.toFixed(1)}% · largest holding ${pf.maxWeightSymbol ?? '—'} ${pf.maxWeightPct?.toFixed(1) ?? '—'}%${pf.maxSectorName && pf.maxSectorWeightPct != null ? ` · top sector ${pf.maxSectorName} ${pf.maxSectorWeightPct.toFixed(1)}%` : ''}${pf.drawdownFromPeakPct != null ? ` · ${pf.drawdownFromPeakPct.toFixed(2)}% below peak` : ''}` : '';
}

/** Briefly highlight a number that changed, so live movement is visible at a glance. */
function setValue(id, value) {
  const el = $(id);
  if (el.textContent !== value && el.textContent !== '—') { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
  el.textContent = value;
}

/** How long a holding has been open: "45m", "5h", "3d 4h", "12d". */
function heldFor(ms) {
  const mins = Math.floor(ms / 60000), hours = Math.floor(mins / 60), days = Math.floor(hours / 24);
  if (mins < 60) return `${mins}m`;
  if (hours < 24) return `${hours}h`;
  return days < 10 && hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}
/** A recorded stop or target with its distance from the current price; "—" when none is set. */
function levelCell(level, distancePct, kind) {
  if (level == null) { const none=text('span','—','muted');none.title=`No ${kind} on record`;return none; }
  const cell=text('span',money(level));
  if (distancePct != null) { cell.append(' ', text('small', `${distancePct.toFixed(1)}%`, distancePct < 0 ? 'down' : 'muted')); }
  cell.title=distancePct == null ? `${kind} on record` : distancePct < 0 ? `Price is already through the ${kind}` : `${Math.abs(distancePct).toFixed(1)}% ${kind==='stop'?'above the stop':'below the target'}`;
  return cell;
}
function renderPortfolio(p, s) {
  const positions = p.positions || [];
  let openPnl = 0, cost = 0, priced = 0;
  rows('positions', positions, v => {
    const pnl = v.price == null ? null : (v.price - v.entryPrice) * v.qty, pct = v.price == null ? null : (v.price / v.entryPrice - 1) * 100;
    if (pnl != null) { openPnl += pnl; cost += v.entryPrice * v.qty; priced++; }
    const symbol=uiButton(v.symbol,()=>openPositionReview(v.symbol));
    symbol.setAttribute('aria-label',`Open ${v.symbol} position details`);symbol.title='Open position details';
    symbol.setAttribute('aria-haspopup','dialog');
    const price = text('span', v.price == null ? 'Unavailable' : money(v.price), v.stale ? 'stale' : '');
    // Night session: the price is the 20:00 ET last trade, not a current one (NIGHT_PRICE_LABEL).
    if (v.priceNote && v.price != null) { price.append(' ', text('small', 'at 20:00 ET', 'muted')); price.title = v.priceNote; }
    const before = lastPrices.get(v.symbol);
    if (before != null && v.price != null && before !== v.price) price.classList.add(v.price > before ? 'tick-up' : 'tick-down');
    lastPrices.set(v.symbol, v.price);
    const change = text('span', pnl == null ? '—' : `${signedMoney(pnl)} ${signedPct(pct)}`, direction(pnl));
    // Unknown when no opening time is recorded — never shown as "just opened".
    const held = text('span', v.heldForMs == null ? '—' : heldFor(v.heldForMs));
    if (v.heldForMs == null) held.title = 'No opening time is recorded for this holding';
    return [symbol, v.qty, money(v.entryPrice), price, levelCell(v.stopLevel, v.distanceToStopPct, 'stop'), levelCell(v.takeProfitLevel, v.distanceToTargetPct, 'target'), change, held];
  });
  if (!positions.length) { const row=text('tr',''), cell=text('td',p.available?'No open positions. Your next holding will appear here.':'Holdings unavailable. Waiting for broker data.','table-empty');cell.colSpan=8;row.append(cell);$('positions').append(row); }
  $('positions-status').textContent = p.available ? (positions.length ? `${positions.length} holding${positions.length === 1 ? '' : 's'} · select a ticker for details` : 'No open holdings.') : p.error;
  setValue('open-pnl', priced ? signedMoney(openPnl) : '—');
  $('open-pnl').className = direction(openPnl);
  $('open-pnl-pct').textContent = priced && cost ? `${signedPct(openPnl / cost * 100)} on cost` : '';
}
// The search box filters the last watchlist snapshot; Enter opens a ticker even when it is not watched.
let lastWatchlist = {watchlist:[],lastTickAt:null};
const watchFilter = $('watchlist-filter');
const watchQuery = () => watchFilter.value.trim().toUpperCase();
function watchMatches(data) { const q=watchQuery();return (data.watchlist || []).filter(row=>!q || row.symbol.includes(q)); }
watchFilter.addEventListener('input', () => { watchFilter.removeAttribute('aria-invalid');renderWatchlist(lastWatchlist); });
watchFilter.addEventListener('keydown', event => { if(event.key==='Escape' && watchFilter.value){event.preventDefault();watchFilter.value='';renderWatchlist(lastWatchlist);} });
$('watchlist-search').addEventListener('submit', event => {
  event.preventDefault();
  const q=watchQuery(),matches=watchMatches(lastWatchlist);
  const symbol=matches.find(row=>row.symbol===q)?.symbol || (matches.length===1 ? matches[0].symbol : q);
  if(!/^[A-Z0-9][A-Z0-9./-]{0,19}$/.test(symbol)){watchFilter.setAttribute('aria-invalid','true');return;}
  watchFilter.removeAttribute('aria-invalid');void openPositionReview(symbol);
});
// ── How signals lead to a decision: pure text helpers (T-142) ──────────────
// No DOM here: tests/decision-path.test.cjs evaluates this block on its own, between the markers.
// BEGIN decision-path helpers
const signedScore = (n, dp = 2) => `${n >= 0 ? '+' : ''}${Number(n).toFixed(dp)}`;
const stepMark = result => result === 'pass' ? '✓' : result === 'fail' ? '✗' : 'not checked';
/** "1. ✓ Signals: …" — one line per step of the server's decision path, whole text. */
function decisionStepLines(path) {
  return (path?.steps || []).map(s => `${s.step}. ${stepMark(s.result)} ${s.title}: ${s.text}`);
}
/** The watchlist Score tooltip: each signal's score × weight and its share, the Score, today's minimum. */
function scoreTip(row, minimum) {
  const lines = ['Score = weighted average of the trend signals (score × weight ÷ total weight)'];
  if (row?.signalSummary) lines.push(row.signalSummary);
  for (const s of row?.scoreBreakdown?.signals || [])
    lines.push(`${s.name}${s.learned ? ' (learned)' : ''}: ${signedScore(s.score)} × weight ${Number(s.weight).toFixed(2)} → ${signedScore(s.contribution, 3)}${s.detail ? ` · ${s.detail}` : ''}`);
  lines.push(row?.composite == null ? 'Score: not scored' : `Score: ${signedScore(row.composite)}`);
  if (minimum) lines.push(`minimum today: ${minimum.label}`);
  if (row?.meetsMinimum != null) lines.push(row.meetsMinimum ? '✓ meets today\'s minimum' : '✗ below today\'s minimum');
  return lines.join('\n');
}
/** ✓ when the Score meets today's minimum, ✗ when it is below, '' when there is no Score. */
const meetsMark = row => row?.meetsMinimum == null ? '' : row.meetsMinimum ? '✓' : '✗';
/** The Signals tab's "How signals are used": the same six steps, one line each, with the current weights. */
function howSignalsLines(minimum, weights) {
  const w = (weights || []).map(x => `${x.name}${x.learned ? ' (learned)' : ''} ${Number(x.weight).toFixed(2)}`).join(', ');
  return [
    `1. Signals: each trend signal scores the stock from −1 (bearish) to +1 (bullish). Current weights: ${w || 'not known yet'}.`,
    '2. Score: the weighted average of those scores (score × weight ÷ total weight). The trader may only consider buying when the Score is at or above today\'s minimum' +
      (minimum ? ` (${minimum.label}), and RSI (momentum gauge, 0–100) is at least ${minimum.rsiEntryMin}.` : '.'),
    '3. Chase filter: a stock already up more than its size limit over the last month counts as chasing, a reason to skip or wait.',
    '4. Risk and plan: the risk budget sets how many shares are allowed; an entry plan needs reward:risk at or above the minimum and no blocking rule.',
    '5. Price and quote: an entry needs a fresh price; the bid/ask is from IEX only (one exchange), not the whole market.',
    '6. The trader decides: buy, skip or wait, and records its whole reason. Open a stock from the watchlist to see each step for it.',
  ];
}
// END decision-path helpers

function renderWatchlist(data) {
  lastWatchlist=data;
  const outdated=!data.lastTickAt || Date.now()-Date.parse(data.lastTickAt)>180000,q=watchQuery(),total=(data.watchlist || []).length;
  // The server sends the learned weighted composite the entry gate reads; sort on it.
  const list=[...watchMatches(data)].sort((a,b)=>(b.composite ?? -Infinity)-(a.composite ?? -Infinity) || a.symbol.localeCompare(b.symbol));
  const scoreCell=row=>{
    const score=row.composite,strength=score==null || Math.abs(score)<0.15 ? '' : Math.abs(score)>=0.5 ? ' strong' : ' mild';
    const cell=text('span','','score-cell'),mark=meetsMark(row);
    cell.append(text('span',score==null?'—':`${score>=0?'+':''}${score.toFixed(2)}`,`signal-score${strength && ` ${direction(score)}${strength}`}`));
    if(mark)cell.append(text('span',mark,`meets-mark ${row.meetsMinimum?'pass':'fail'}`));
    cell.title=scoreTip(row,data.minimum);cell.setAttribute('aria-label',`Score ${score==null?'not scored':score.toFixed(2)}${mark?row.meetsMinimum?', meets today\'s minimum':', below today\'s minimum':''}`);
    return cell;
  };
  const rsiCell=rsi=>{
    if(!Number.isFinite(rsi)) return '—';
    const zone=rsi>=70?'overbought':rsi<=30?'oversold':'';
    const cell=text('span',rsi.toFixed(0),zone?`rsi-zone ${zone}`:'');cell.title=zone?`RSI ${rsi.toFixed(0)} · ${zone}`:'';
    return cell;
  };
  rows('watchlist-rows',list,row=>{
    const stale=outdated || row.stale || row.price==null;
    const symbol=uiButton(row.symbol,()=>openPositionReview(row.symbol));symbol.setAttribute('aria-label',`Open ${row.symbol} details`);symbol.setAttribute('aria-haspopup','dialog');
    const price=text('span',stale?'—':money(row.price),stale?'stale':'');price.title=stale?(row.staleReason || 'Price unavailable or stale'):'';
    const change=text('span',stale||row.dayChangePct==null?'—':signedPct(row.dayChangePct),stale?'stale':direction(row.dayChangePct));
    // Night session: price and day change are as of the 20:00 ET last trade.
    if(row.priceNote && !stale){price.append(' ',text('small','20:00','muted'));price.title=row.priceNote;change.title=`Day change as of 20:00 ET — ${row.priceNote}`;}
    return [symbol,price,change,scoreCell(row),rsiCell(row.rsi)];
  });
  $('watchlist-minimum').textContent=data.minimum?` (today: ${data.minimum.label})`:'';
  $('watchlist-status').textContent=data.error || (!data.lastTickAt?'Waiting for data':`${q?`${list.length} of ${total}`:list.length} symbols${outdated?' · stale snapshot':''}`);
  if(!list.length){
    const empty=q && total ? `No watchlist match · press Enter to open ${q}` : data.error || (!data.lastTickAt?'Waiting for watchlist data.':'No watchlist symbols.');
    const row=text('tr',''),cell=text('td',empty,'table-empty');cell.colSpan=5;row.append(cell);$('watchlist-rows').append(row);
  }
}

function renderChart(points, s) {
  const svg = $('equity-chart'), ns = 'http://www.w3.org/2000/svg';
  const values = points.map(pt => pt.equity);
  $('chart-start').textContent = points.length ? clock(points[0].at) : 'Awaiting history';
  $('chart-end').textContent = points.length ? clock(points.at(-1).at) : 'Now';
  if (values.length < 2) {
    svg.replaceChildren(); svg.classList.add('empty');
    $('chart-note').textContent = 'The chart fills in as the account updates.';
    $('equity-change').textContent = '';
    return;
  }
  svg.classList.remove('empty');
  const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo || Math.max(hi * 0.001, 1);
  const x = i => (i / (values.length - 1)) * 600, y = v => 130 - ((v - lo) / span) * 120;
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const change = values.at(-1) - values[0], trend = change >= 0 ? 'up' : 'down';
  const area = document.createElementNS(ns, 'path'); area.setAttribute('d', `${line}L600,140L0,140Z`); area.setAttribute('class', 'area ' + trend);
  const path = document.createElementNS(ns, 'path'); path.setAttribute('d', line); path.setAttribute('class', 'line ' + trend);
  svg.replaceChildren(area, path);
  svg.setAttribute('aria-label', `Equity from ${money(values[0])} to ${money(values.at(-1))} since ${clock(points[0].at)}`);
  $('chart-note').textContent = `Since ${clock(points[0].at)} · high ${money(hi)} · low ${money(lo)}`;
  $('equity-change').textContent = `${signedMoney(change)} (${signedPct(change / values[0] * 100)}) since ${clock(points[0].at)}`;
  $('equity-change').className = direction(change);
}
// Ticker charts use the same OHLCV collector as the trading tools.
const tickerChart={symbol:'',mode:'candles',data:null,index:0,request:0};
const svgNode=(tag,attrs={},value)=>{const node=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [key,val] of Object.entries(attrs))node.setAttribute(key,String(val));if(value!==undefined)node.textContent=value;return node;};
const chatChartSeries = new WeakMap();
const chatChartObserver = new ResizeObserver(entries => {
  for (const {target} of entries) if (target.clientWidth) drawChatSeries(target,chatChartSeries.get(target));
});
function chatChart(data) {
  const container = text('div','','chat-charts');
  const normalize = values => values[0] > 0 ? values.map(value=>(value/values[0]-1)*100) : values.map(()=>0);
  const comparison = data.kind === 'comparison';
  const series = comparison ? [data.a,data.b].map(item=>({...item,values:normalize(item.values)})) : [data];
  const combined = series.flatMap(item=>item.values);
  const range = comparison ? [Math.min(...combined),Math.max(...combined)] : null;
  for (const item of series) {
    if (item.values.length < 2 || !item.values.every(Number.isFinite)) { container.append(text('p','Not enough data to draw this chart.'));continue; }
    const figure = text('figure','','chat-series-chart'),caption = text('figcaption','');
    const first = item.values[0],last = item.values.at(-1),change = comparison ? last : first > 0 ? (last/first-1)*100 : null;
    caption.append(text('strong',item.label),text('span',`${comparison ? signedPct(last) : money(last)}${!comparison && change != null ? ' · '+signedPct(change) : ''}`,direction(last-first)));
    const svg = svgNode('svg',{class:'chat-series-plot',role:'img','aria-label':`${item.label}${comparison ? ' percent change' : ' price history'}: ${item.values.length} observations, from ${first} to ${last}`});
    chatChartSeries.set(svg,{...item,range,percent:comparison});chatChartObserver.observe(svg);
    const dates = item.dates || [],footer = text('div','','chat-series-footer');
    footer.append(text('span',dates[0] || 'Start'),text('span',`${item.values.length} observations${comparison ? ' · % change' : ''}`),text('span',dates.at(-1) || 'Latest'));
    figure.append(caption,svg,footer);container.append(figure);
  }
  return container;
}
function drawChatSeries(svg,series) {
  const width = Math.max(260,svg.clientWidth),height = svg.clientHeight || 220,left = series.percent ? 60 : 82,right = width-10,top = 12,bottom = height-15;
  const low = series.range?.[0] ?? Math.min(...series.values), high = series.range?.[1] ?? Math.max(...series.values);
  const padding = (high-low || Math.max(Math.abs(high)*.01,1))*.08, min = low-padding,max = high+padding;
  const x = i => left+i/(series.values.length-1)*(right-left),y = value => bottom-(value-min)/(max-min)*(bottom-top);
  svg.setAttribute('viewBox',`0 0 ${width} ${height}`);svg.replaceChildren();
  for (let i=0;i<5;i++) {
    const value = min+(max-min)*i/4,py = y(value);
    svg.append(svgNode('line',{x1:left,x2:right,y1:py,y2:py,class:'price-grid'}),svgNode('text',{x:left-9,y:py+4,'text-anchor':'end',class:'price-axis'},series.percent ? value.toFixed(1)+'%' : money(value)));
  }
  const path = series.values.map((value,i)=>`${i ? 'L' : 'M'}${x(i).toFixed(2)},${y(value).toFixed(2)}`).join('');
  const trend = series.values.at(-1) >= series.values[0] ? 'up' : 'down';
  svg.append(svgNode('path',{d:`${path}L${right},${bottom}L${left},${bottom}Z`,class:'chat-series-area '+trend}),svgNode('path',{d:path,class:'price-trend '+trend}));
}
async function loadTickerChart() {
  const request=++tickerChart.request;
  tickerChart.data=null;
  $('ticker-chart').replaceChildren();$('ticker-chart').setAttribute('hidden','');
  $('ticker-chart-help').hidden=true;$('ticker-ohlc').replaceChildren();
  $('ticker-chart-status').className='';$('ticker-chart-status').textContent='Loading price history…';
  try {
    const data=await api(`price-history?symbol=${encodeURIComponent(tickerChart.symbol)}&timeframe=${encodeURIComponent($('ticker-interval').value)}`);
    if(request!==tickerChart.request || !$('position-review-dialog').open || $('ticker-chart-panel').hidden)return;
    if(!data.available || !data.bars?.length)throw new Error(data.error || 'No price history is available for this ticker.');
    tickerChart.data=data;tickerChart.index=data.bars.length-1;
    const from=data.bars[0].c,to=data.bars.at(-1).c;
    $('ticker-chart-status').textContent=`${money(to)} last close · ${signedPct((to/from-1)*100)} over ${data.bars.length} bars · ${data.source} · Last bar ${new Date(data.asOf).toLocaleString()}${data.stale?' · Stale data':''}`;
    $('ticker-chart-status').className=data.stale?'warn':'';
    // SVGElement does not reflect the HTML `hidden` property into its attribute.
    $('ticker-chart').removeAttribute('hidden');$('ticker-chart-help').hidden=false;
    drawTickerChart();
  } catch(error) {
    if(request!==tickerChart.request || !$('position-review-dialog').open || $('ticker-chart-panel').hidden)return;
    $('ticker-chart-status').textContent=error.message;$('ticker-chart-status').className='warn';
  }
}
function drawTickerChart() {
  if(!tickerChart.data)return;
  const svg=$('ticker-chart'),bars=tickerChart.data.bars;
  const low=Math.min(...bars.map(b=>b.l)),high=Math.max(...bars.map(b=>b.h));
  const pad=(high-low || high*.01)*.08, min=low-pad,max=high+pad;
  const narrow=svg.clientWidth<600,canvasWidth=Math.max(320,svg.clientWidth || 900),canvasHeight=Math.max(240,svg.clientHeight || 350);
  const left=narrow?78:66,width=canvasWidth-left-16,top=18,bottom=canvasHeight-84,step=width/bars.length;
  tickerChart.layout={left,width,canvasWidth};
  svg.setAttribute('viewBox',`0 0 ${canvasWidth} ${canvasHeight}`);
  svg.classList.toggle('narrow',narrow);
  const x=i=>left+(i+.5)*step,y=value=>bottom-(value-min)/(max-min)*(bottom-top);
  const nodes=[];
  for(let i=0;i<5;i++){
    const value=min+(max-min)*i/4,py=y(value);
    nodes.push(svgNode('line',{x1:left,x2:canvasWidth-16,y1:py,y2:py,class:'price-grid'}),svgNode('text',{x:left-8,y:py+4,'text-anchor':'end',class:'price-axis'},value.toFixed(2)));
  }
  const volume=Math.max(...bars.map(b=>b.v),1);
  bars.forEach((bar,i)=>{
    const cls=bar.c>=bar.o?'up':'down';
    nodes.push(svgNode('rect',{x:x(i)-step*.32,y:canvasHeight-32-bar.v/volume*32,width:Math.max(.8,step*.64),height:bar.v/volume*32,class:`price-volume ${cls}`}));
    if(tickerChart.mode==='candles'){
      const candle=svgNode('g',{class:`price-candle ${cls}`});
      candle.append(svgNode('line',{x1:x(i),x2:x(i),y1:y(bar.h),y2:y(bar.l)}),svgNode('rect',{x:x(i)-step*.32,y:Math.min(y(bar.o),y(bar.c)),width:Math.max(.8,step*.64),height:Math.max(1,Math.abs(y(bar.o)-y(bar.c)))}));
      nodes.push(candle);
    }
  });
  if(tickerChart.mode==='trend')nodes.push(svgNode('path',{d:bars.map((bar,i)=>`${i?'L':'M'}${x(i)},${y(bar.c)}`).join(''),class:`price-trend ${bars.at(-1).c>=bars[0].c?'up':'down'}`}));
  for(const i of [...new Set([0,Math.floor((bars.length-1)/2),bars.length-1])]){
    const date=new Date(bars[i].t);
    const label=tickerChart.data.timeframe==='1Day'||narrow?date.toLocaleDateString([],{month:'short',day:'numeric'}):date.toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
    nodes.push(svgNode('text',{x:x(i),y:canvasHeight-9,'text-anchor':i===0?'start':i===bars.length-1?'end':'middle',class:'price-axis'},label));
  }
  nodes.push(svgNode('text',{x:left-8,y:canvasHeight-44,'text-anchor':'end',class:'price-axis'},'Vol'),svgNode('line',{id:'price-crosshair',y1:top,y2:canvasHeight-30,class:'price-crosshair'}));
  svg.replaceChildren(...nodes);
  svg.setAttribute('aria-label',`${tickerChart.symbol} ${tickerChart.mode}, ${bars.length} ${tickerChart.data.timeframe} bars. Use left and right arrow keys to inspect prices.`);
  $('chart-candles').setAttribute('aria-pressed',String(tickerChart.mode==='candles'));
  $('chart-trend').setAttribute('aria-pressed',String(tickerChart.mode==='trend'));
  inspectTickerBar(tickerChart.index);
}
function inspectTickerBar(index) {
  if(!tickerChart.data)return;
  const bars=tickerChart.data.bars;
  tickerChart.index=Math.max(0,Math.min(index,bars.length-1));
  const {left,width}=tickerChart.layout,bar=bars[tickerChart.index],x=left+(tickerChart.index+.5)*width/bars.length;
  $('price-crosshair')?.setAttribute('x1',String(x));$('price-crosshair')?.setAttribute('x2',String(x));
  $('ticker-ohlc').replaceChildren(...[['Time',new Date(bar.t).toLocaleString()],['Open',money(bar.o)],['High',money(bar.h)],['Low',money(bar.l)],['Close',money(bar.c)],['Volume',bar.v.toLocaleString()]].map(([label,value])=>{const cell=text('div','');cell.append(text('span',label),text('strong',value));return cell;}));
}
$('ticker-chart').onpointermove=event=>{
  if(!tickerChart.data)return;
  const rect=$('ticker-chart').getBoundingClientRect(),{left,width,canvasWidth}=tickerChart.layout,x=(event.clientX-rect.left)/rect.width*canvasWidth;
  inspectTickerBar(Math.floor((x-left)/width*tickerChart.data.bars.length));
};
$('ticker-chart').onpointerdown=$('ticker-chart').onpointermove;
$('ticker-chart').onkeydown=event=>{
  if(!tickerChart.data || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
  event.preventDefault();inspectTickerBar(event.key==='Home'?0:event.key==='End'?tickerChart.data.bars.length-1:tickerChart.index+(event.key==='ArrowRight'?1:-1));
};
new ResizeObserver(()=>{if($('position-review-dialog').open && !$('ticker-chart-panel').hidden && tickerChart.data)drawTickerChart();}).observe($('ticker-chart'));
$('chart-candles').onclick=()=>{tickerChart.mode='candles';drawTickerChart();};
$('chart-trend').onclick=()=>{tickerChart.mode='trend';drawTickerChart();};
$('ticker-interval').onchange=loadTickerChart;
$('refresh-ticker-chart').onclick=loadTickerChart;

function orderDetails(card, p, includeReason = false) {
  const body = text('div', '', 'action-detail');
  const signal = p.params, facts = text('dl', '', 'action-facts');
  for (const [label, value] of [
    ['Quantity', historyNumber(p.params.maxQty ?? p.params.qty)], ['Filled', historyNumber(p.result?.filledQty)],
    ['Price', signal.price == null ? 'Market' : historyPrice(signal.price)],
    ['Stop', historyPrice(signal.stopLoss)], ['Target', historyPrice(signal.takeProfit)],
  ]) {
    const field = text('div', '');field.append(text('dt', label), text('dd', value));facts.append(field);
  }
  body.append(facts);
  const references = text('div', '', 'action-references');
  references.append(text('span', p.venue.toUpperCase(), 'badge'), text('span', p.automatic ? 'Automatic' : 'Human review'));
  const created = recordTime(p.createdAt);created.title = `Created: ${historyDate(p.createdAt)}`;
  references.append(created);
  if (p.status === 'pending' || p.status === 'approved') references.append(text('span', `Expires ${historyDate(p.expiresAt)}`));
  const id = text('code', p.id);id.title = 'Order ID';references.append(id);
  body.append(references);
  if (includeReason) body.append(text('p', p.reason, 'action-rationale'));
  const risk = p.params.riskAssessment;
  if (risk) {
    body.append(text('p',`Risk when proposed: ${money(risk.plannedLoss)} (${risk.plannedLossPct.toFixed(2)}% of equity) at the planned stop. Reward:risk ${risk.rewardRisk==null?'unavailable':risk.rewardRisk.toFixed(2)+':1'}.`));
    if (risk.volatilityAfterPct!=null) body.append(text('p',`Estimated portfolio volatility: ${risk.volatilityBeforePct.toFixed(2)}% → ${risk.volatilityAfterPct.toFixed(2)}% per year; target ${risk.targetVolatilityPct}%. ${risk.observations} daily observations through ${risk.asOf}. Rechecked before execution.`));
  }
  if (p.result?.error) body.append(text('p', p.result.error, 'down'));
  card.append(body);
}
function renderOrders(actions) {
  const pending = actions.filter(p => p.status === 'pending'), recent = actions.filter(p => p.status !== 'pending').slice(0, 25);
  $('action-count').textContent = `${pending.length} pending`;
  $('action-count').classList.toggle('has-pending', pending.length > 0);
  const cards = pending.map(p => {
    const card = text('article', '', 'card attention');
    card.append(text('span', 'Needs your decision', 'badge pending'), text('h3', `${p.kind.replaceAll('_',' ')} · ${p.symbol}`), text('p', p.reason));
    orderDetails(card, p);
    const buttons = text('div', '', 'actions');
    for (const decision of ['approve','reject']) {
      const b = text('button', decision === 'approve' ? 'Approve order' : 'Reject', decision === 'approve' ? 'primary' : '');
      b.disabled = p.expiresAt <= Date.now();
      b.onclick = attempt(async () => { await api(`orders/${p.id}/${decision}`, {}); await refresh(); });
      buttons.append(b);
    }
    card.append(buttons);
    return card;
  });
  const timeline = text('ol', '', 'timeline');
  timeline.append(...recent.map(p => {
    const item = document.createElement('li'), details = document.createElement('details'), summary = document.createElement('summary');
    details.open = pendingOrderDetails.has(p.id);
    details.ontoggle = () => details.open ? pendingOrderDetails.add(p.id) : pendingOrderDetails.delete(p.id);
    const reason = text('span', p.reason, 'reason');reason.title = p.reason;
    summary.append(recordTime(p.createdAt), text('span', p.status, 'badge ' + p.status), text('strong', `${p.kind.replaceAll('_',' ')} · ${p.symbol}`), reason);
    details.append(summary);
    orderDetails(details, p, true);
    item.append(details);
    return item;
  }));
  $('actions').replaceChildren(...cards, ...(recent.length ? [timeline] : []));
  if (!actions.length) { const empty=text('div','','empty-state');empty.append(text('strong','Room for the right opportunity'),text('p','New trade proposals will appear here for review.'));$('actions').append(empty); }
}
// Saved decisions and executions remain available across sessions.
let historySearchTimer;
const historyTypes = ['decision','fill','event'];
// Fills live on the Broker page with their own search; decisions and events on Activity.
const historyGroups = { activity:{types:['decision','event'],search:'history-search',status:'history-status',request:0}, fills:{types:['fill'],search:'fill-search',status:'fill-status',request:0} };
const historyGroupOf = type => type === 'fill' ? 'fills' : 'activity';
const historyOffsets = {decision:0, fill:0, event:0}, historySignatures = {};
const historyLimit = 25, openHistoryDetails = new Set();
const historyDate = at => at == null ? 'Not recorded' : new Date(at).toLocaleString([], {year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
const historyNumber = value => value == null ? 'Not recorded' : new Intl.NumberFormat('en-US', {maximumFractionDigits:8}).format(value);
const historyPrice = value => value == null ? 'Not recorded' : new Intl.NumberFormat('en-US', {style:'currency',currency:'USD',maximumFractionDigits:8}).format(value);
function historyFacts(pairs) {
  const list = text('dl', '', 'history-facts');
  for (const [label, value] of pairs) {
    const field = text('div','');
    field.append(text('dt',label),text('dd',value)); list.append(field);
  }
  return list;
}
function recordedFields(record) {
  const list = text('dl','','recorded-fields');
  for (const [key,value] of Object.entries(record)) {
    const field = text('div','');
    const label = key.replace(/([a-z])([A-Z])/g,'$1 $2').replaceAll('_',' ');
    field.append(text('dt',label[0].toUpperCase()+label.slice(1)));
    const content = text('dd','');
    if (value && typeof value === 'object') content.append(recordedFields(value));
    else content.textContent = value == null ? 'Not recorded' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : /^(createdAt|expiresAt|decidedAt|at|firedAt|ackedAt)$/.test(key) ? historyDate(value) : String(value);
    field.append(content);list.append(field);
  }
  return list;
}
function historyDetail(entry) {
  const record = entry.record, fill = entry.type === 'fill', action = entry.action;
  const card = text('div','','history-detail');
  card.append(text('p',entry.reason,'history-reason'));
  if (entry.type === 'event') {
    card.append(historyFacts([
      ['Queue',entry.queued ? 'Queued' : 'Not queued'],['Handling',entry.status],
      ['First detected',historyDate(record.firedAt)],['Closed',historyDate(record.ackedAt)],
      ['Reports',historyNumber(record.wakeCount)],['Handled by',record.handledBy || '—'],
    ]));
    if (record.ackNote) card.append(text('h3','Acknowledgement'),text('p',record.ackNote));
    if (record.evidence && Object.keys(record.evidence).length) card.append(text('h3','Evidence'),recordedFields(record.evidence));
    const related = historyReference(record.id);related.textContent = 'Related decisions';card.append(related);
    const raw = document.createElement('details');raw.className = 'history-record';
    raw.append(text('summary','Event record'),recordedFields(record));card.append(raw);
    return card;
  }
  if (fill) {
    card.append(historyFacts([['Filled quantity',historyNumber(record.qty)],['Fill price',historyPrice(record.price)],['Trade value',money(record.qty*record.price)],['Fees',record.fee == null ? 'Not reported' : money(record.fee)]]));
  } else {
    // A hold or skip that placed nothing has no quantities or prices to show.
    const noTrade = !action && (record.kind === 'hold' || record.kind === 'skip') && record.intendedStop == null;
    card.append(historyFacts(noTrade ? [['Actor',record.actorId || record.actor]] : [
      ['Requested quantity',historyNumber(record.requestedQty)],
      ['Filled quantity',historyNumber(record.filledQty)],
      ['Fill price',historyPrice(record.fillPrice)],
      ['Planned price',historyPrice(record.intendedPrice)],
      ['Stop / target',`${historyPrice(record.intendedStop)} / ${historyPrice(record.intendedTarget)}`],
      ['Actor / approval',[record.actorId || record.actor, action ? action.automatic ? 'Automatic' : 'Human review' : null].filter(Boolean).join(' · ')],
    ]));
    for (const message of [record.vetoRule && `Guard rule: ${record.vetoRule}`, action?.rejectReason, record.venueMessage, action?.result?.error, record.venueStopMissing && `Missing protection: ${record.venueStopMissing}`].filter(Boolean)) card.append(text('p',message,'history-warning'));
  }
  const details = text('div','','history-record');
  if (entry.transitions?.length) {
    details.append(text('h3','Order timeline'));
    const timeline = text('ol','','history-transitions');
    for (const event of entry.transitions) {
      const item = text('li','');
      item.append(text('time',historyDate(event.at)),text('strong',event.transition));
      const { at, transition, orderId, symbol, ...changed } = event;
      if (Object.keys(changed).length) { const step = document.createElement('details'); step.append(text('summary','What changed at this step'),recordedFields(changed)); item.append(step); }
      timeline.append(item);
    }
    details.append(timeline);
  }
  details.append(text('h3',fill ? 'Broker fill' : 'Decision record'),recordedFields(action ? entry.own : record));
  if (action) { const { history, ...order } = action; details.append(text('h3','Order & risk assessment'),recordedFields(order)); }
  card.append(details);
  return card;
}
function expandableRows(id, label, cells, renderDetail) {
  const row = text('tr','','history-row'), expanded = text('tr','','history-expanded');
  const toggle = text('button','','history-row-toggle');
  const detailId = `record-detail-${id}`;
  toggle.setAttribute('aria-controls',detailId);
  toggle.setAttribute('aria-label',label);
  const detailCell = text('td','');detailCell.colSpan = cells.length+1;detailCell.id = detailId;
  expanded.append(detailCell);
  const showDetails = open => {
    toggle.textContent = open ? '▾' : '▸';
    toggle.setAttribute('aria-expanded',String(open));expanded.hidden = !open;
    if (open && !detailCell.hasChildNodes()) detailCell.append(renderDetail());
    if (open) openHistoryDetails.add(id); else openHistoryDetails.delete(id);
  };
  showDetails(openHistoryDetails.has(id));
  toggle.onclick = () => showDetails(expanded.hidden);
  row.onclick = event => { if (!event.target.closest('button') && !window.getSelection()?.toString()) toggle.click(); };
  for (const value of [toggle,...cells]) { const cell = text('td','');if (value instanceof Node) cell.append(value);else cell.textContent = value;row.append(cell); }
  return [row,expanded];
}
function historyRows(entry) {
  const record = entry.record, fill = entry.type === 'fill', action = entry.action;
  const time = text('time',new Date(entry.at).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}));time.dateTime = entry.at;time.title = historyDate(entry.at);
  const compactNumber = value => value == null ? '—' : historyNumber(value);
  const reason = text('span',entry.reason,'history-row-reason');reason.title = entry.reason;
  if (entry.type === 'event') {
    const cells = [time,entry.symbol || 'Portfolio',entry.kind.replaceAll('_',' '),
      text('span',record.severity,'badge '+record.severity),text('span',entry.queued ? 'Queued' : '—',entry.queued ? 'badge queued' : ''),
      text('span',entry.status,'badge '+entry.status.split(' ')[0]),reason];
    return expandableRows(entry.id,`Details for ${entry.symbol || 'portfolio'} ${entry.kind.replaceAll('_',' ')} event on ${historyDate(entry.at)}`,cells,()=>historyDetail(entry));
  }
  // Event IDs retain kind:symbol:timestamp even after the event leaves the pending queue.
  const eventType = record.triggerEventId?.match(/^([^:]+):[^:]+:/)?.[1];
  const eventLabel = text('span',eventType ? eventType.replaceAll('_',' ') : '—');
  eventLabel.title = record.triggerEventId || '';
  const cells = fill
    ? [time,entry.symbol,entry.kind,compactNumber(record.qty),historyPrice(record.price),money(record.qty*record.price),record.fee == null ? 'Not reported' : money(record.fee)]
    : [time,entry.symbol || 'Portfolio',eventLabel,entry.kind.replaceAll('_',' '),text('span',entry.status,'badge '+entry.status.split(' ')[0]),compactNumber(record.requestedQty ?? action?.params?.maxQty ?? action?.params?.qty),compactNumber(record.filledQty ?? action?.result?.filledQty),reason];
  return expandableRows(entry.id,`Details for ${entry.symbol || 'portfolio'} ${entry.kind} on ${historyDate(entry.at)}`,cells,()=>historyDetail(entry));
}

async function loadHistory(groupName = 'activity') {
  const group = historyGroups[groupName], request = ++group.request, query = $(group.search).value.trim();
  const types = group.types;
  for (const type of types) $(`history-${type}-rows`).setAttribute('aria-busy','true');
  try {
    const responses = await Promise.allSettled(types.map(type => api('activity-history?'+new URLSearchParams({type,q:query,offset:String(historyOffsets[type]),limit:String(historyLimit)}))));
    if (request !== group.request) return;
    const results = responses.map(response => response.status === 'fulfilled' ? response.value : null);
    const errors = responses.map((response,index) => response.status === 'rejected'
      ? types[index] === 'event' && /type must be|no route/.test(response.reason.message)
        ? 'Restart the engine to load saved Events. Decisions remain available.'
        : `Could not load ${types[index]}s. Displayed records may be stale. ${response.reason.message}`
      : '').filter(Boolean);
    let resetPage = false;
    results.forEach((result,index) => {
      const type = types[index];
      if (result && historyOffsets[type] && historyOffsets[type] >= result.total) {
        historyOffsets[type] = Math.max(0,Math.floor((result.total-1)/historyLimit)*historyLimit);resetPage = true;
      }
    });
    if (resetPage) return loadHistory(groupName);
    results.forEach((result,index) => {
      const type = types[index], offset = historyOffsets[type], body = $(`history-${type}-rows`);
      if (!result) {
        if (!body.hasChildNodes()) {
          const row = text('tr',''),cell = text('td',`Could not load ${type}s.`,'table-empty');cell.colSpan = type === 'decision' ? 9 : 8;row.append(cell);body.append(row);
        }
        $(`history-${type}-count`).textContent = 'Unavailable';$(`history-${type}-page`).textContent = '';
        $(`history-${type}-prev`).disabled = true;$(`history-${type}-next`).disabled = true;
        return;
      }
      // Keep focus and expanded sub-sections intact when a background refresh has no changes.
      const signature = JSON.stringify([query,result.entries]);
      if (historySignatures[type] !== signature) {
        body.replaceChildren(...result.entries.flatMap(historyRows));
        if (!result.entries.length) {
          const row = text('tr',''),cell = text('td',query ? 'No records match your search.' : `No ${type}s recorded yet.`,'table-empty');cell.colSpan = type === 'decision' ? 9 : 8;row.append(cell);body.append(row);
        }
        historySignatures[type] = signature;
      }
      $(`history-${type}-count`).textContent = `${result.total.toLocaleString()} records`;
      $(`history-${type}-page`).textContent = result.total ? `${offset+1}–${Math.min(offset+historyLimit,result.total)} of ${result.total}` : '0 records';
      $(`history-${type}-prev`).disabled = offset === 0;
      $(`history-${type}-next`).disabled = offset+historyLimit >= result.total;
    });
    $(group.status).textContent = errors.length ? errors.join(' ') : query && results.every(result=>!result.total) ? 'No records match these filters.' : (groupName === 'fills' ? 'Times shown in your local timezone.' : '');
  } catch (error) {
    if (request === group.request) $(group.status).textContent = error.message.includes('no route') ? 'The running engine needs a restart to load Activity history. Your saved records are intact.' : 'Could not load history. Displayed records may be stale. '+error.message;
  } finally { if (request === group.request) for (const type of types) $(`history-${type}-rows`).setAttribute('aria-busy','false'); }
}
function resetHistory(groupName = 'activity') { for (const type of historyGroups[groupName].types) historyOffsets[type] = 0; loadHistory(groupName); }
for (const [groupName, group] of Object.entries(historyGroups)) $(group.search).oninput = () => { ++group.request; clearTimeout(historySearchTimer); historySearchTimer = setTimeout(() => resetHistory(groupName),250); };
$('history-refresh').onclick = () => loadHistory();
for (const type of historyTypes) {
  $(`history-${type}-prev`).onclick = () => { historyOffsets[type] = Math.max(0,historyOffsets[type]-historyLimit); loadHistory(historyGroupOf(type)); };
  $(`history-${type}-next`).onclick = () => { historyOffsets[type] += historyLimit; loadHistory(historyGroupOf(type)); };
}

const reviewSignatures = {}, dirtyLessons = new Set();
function rowSummary(value) { const cell = text('span',value || '—','history-row-reason');cell.title = value || '';return cell; }
function recordTime(at) {
  const time = text('time',at ? new Date(at).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '—');
  if (at) { time.dateTime = at;time.title = historyDate(at); }return time;
}
function renderReviewTable(target, list, columnCount, render) {
  const signature = JSON.stringify(list);
  if (reviewSignatures[target] === signature) return;
  $(target).replaceChildren(...list.flatMap(render));
  if (!list.length) { const row = text('tr',''),cell = text('td',target === 'lesson-list' ? 'No lessons recorded yet.' : 'No agent requests yet.','table-empty');cell.colSpan = columnCount;row.append(cell);$(target).append(row); }
  reviewSignatures[target] = signature;
}
function historyReference(id) {
  const button = text('button',id,'link');button.type = 'button';
  button.onclick = () => { $('history-search').value = $('fill-search').value = id;for (const type of historyTypes) historyOffsets[type] = 0;showView('activity'); };
  return button;
}
// Agents write their outcome in Markdown; render it like a chat reply instead of one flat paragraph.
function requestOutcome(result) {
  if(!result)return text('p','No outcome recorded yet.','review-meta');
  const body=replyBody(result);body.classList.add('request-outcome');return body;
}
function renderRequests(list) {
  renderReviewTable('agent-commands',list,7,command=>expandableRows(`request:${command.id}`,`Details for ${who(command.role, 'Trader')} request: ${command.text}`,
    [recordTime(command.createdAt),who(command.role, 'Trader'),command.actorId,text('span',taskProgress(command.status),'badge '+command.status),rowSummary(command.text),rowSummary(command.result || 'Awaiting outcome')],()=>{
      const detail = text('div','','history-detail request-detail');
      detail.append(historyFacts([['Request',command.text],['Mode',taskMode(command)]]),requestOutcome(command.result));
      detail.append(uiButton('Open request trail: tools, decisions, orders and fills',()=>openAgentTask(command.id)));
      if (command.orderIds?.length) { const links = text('div','','record-links');links.append(text('span','Orders'),...command.orderIds.map(historyReference));detail.append(links); }
      const references = text('div','','request-references');
      references.append(text('span',historyDate(command.createdAt)),text('span',`ID ${command.id}`));
      if (command.parentId) references.append(uiButton(`Parent request ${command.parentId}`,()=>openAgentTask(command.parentId)));
      detail.append(references);return detail;
    }));
}

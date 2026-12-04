'use strict';
// The broker page (orders, lessons, scorecard), benchmark comparison and AI usage.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
// ── Broker page ────────────────────────────────────────────────────────────
const brokerPrice = n => n == null ? '—' : money(n);
async function loadBrokerBook() {
  const book = await api('broker-orders');
  $('broker-book-updated').textContent = book.lastTickAt ? `Checked ${clock(book.lastTickAt)} · ${book.broker} ${book.venue}` : 'Waiting for account data';
  $('broker-book-status').textContent = book.available ? '' : 'Broker orders could not be read in the latest account check.';
  const list = book.available ? book.orders : [];
  rows('broker-book-rows', list, o => [o.symbol, o.side, o.rawType, String(Math.max(0, o.qty - o.filled)),
    [o.stopPrice != null && `stop ${brokerPrice(o.stopPrice)}`, o.limitPrice != null && `limit ${brokerPrice(o.limitPrice)}`,
     o.trailPercent != null && `trail ${o.trailPercent}%`, o.trailAmount != null && `trail ${money(o.trailAmount)}`].filter(Boolean).join(' · ') || 'market',
    o.status]);
  if (!list.length) { const row = text('tr',''), cell = text('td', book.available ? 'No orders are resting at the broker.' : '—','table-empty'); cell.colSpan = 6; row.append(cell); $('broker-book-rows').append(row); }
}
let lessonRecords = new Map();
function lessonRecord(lesson) {
  const c = (lessonRecords.get(lesson.id) || {}).cited;
  if (!c || !c.trades) return '';
  const avg = c.avgReturnPct == null ? '' : `, avg ${c.avgReturnPct >= 0 ? '+' : '−'}${Math.abs(c.avgReturnPct)}% after fees`;
  return `cited on ${c.trades} closed trade${c.trades === 1 ? '' : 's'}, ${c.wins} win${c.wins === 1 ? '' : 's'}${avg}${c.trades < 5 ? ' (too few to tell)' : ''}`;
}
const lessonKind = lesson => ({stock:'About a stock',behaviour:'Own behaviour',mistake:'Mistake'})[lesson.category || 'behaviour'];
function renderLessons(list) {
  // Keep unsaved edits intact even if focus moves away during a background refresh.
  if (dirtyLessons.size || $('lesson-list').contains(document.activeElement)) return;
  renderReviewTable('lesson-list',list,6,lesson=>expandableRows(`lesson:${lesson.id}`,`Details for lesson: ${lesson.text}`,
    [recordTime(lesson.at),text('span',lesson.active ? 'Active' : lesson.replacedBy ? 'Replaced' : 'Retired','badge '+(lesson.active ? 'executed' : '')),rowSummary(`${lessonKind(lesson)}${lesson.symbol ? ' · '+lesson.symbol : ''} — ${lesson.text}${lessonRecord(lesson) ? ' ('+lessonRecord(lesson)+')' : ''}`),lesson.evidenceIds.length ? `${lesson.evidenceIds.length} decision${lesson.evidenceIds.length === 1 ? '' : 's'}` : 'Operator observation',lesson.actorId || '—'],()=>{
      const detail = text('div','','history-detail');
      detail.append(historyFacts([['Kind',lessonKind(lesson)],['Stock',lesson.symbol || '—'],['Trade record',lessonRecord(lesson) || 'Not cited on a closed trade yet']]));
      detail.append(text('h3','Lesson'),text('p',lesson.text),text('h3','Supporting evidence'));
      if (lesson.evidenceIds.length) { const links = text('div','','record-links');links.append(...lesson.evidenceIds.map(historyReference));detail.append(links); }
      else detail.append(text('p','No journal decisions linked.'));
      detail.append(text('p',lesson.active ? 'Active — available to guide future reviews.' : 'Retired — kept for reference, excluded from future reviews.'));
      const label = text('label','Edit lesson'),editor = text('textarea',lesson.text);editor.value = lesson.text;editor.maxLength = 2000;
      editor.oninput = () => dirtyLessons.add(lesson.id);label.append(editor);detail.append(label);
      const buttons = text('div','','actions');
      for (const [title,active] of [['Save',lesson.active],[lesson.active ? 'Retire' : 'Activate',!lesson.active]]) {
        const button = text('button',title);
        button.onclick = attempt(async()=>{await api(`lessons/${encodeURIComponent(lesson.id)}`,{text:editor.value,active});dirtyLessons.delete(lesson.id);document.activeElement.blur();await refresh();});buttons.append(button);
      }
      detail.append(buttons);
      const metadata = document.createElement('details');metadata.append(text('summary','Lesson record'),recordedFields(lesson));detail.append(metadata);return detail;
    }));
}
function renderScorecard(sc) {
  const num = (v, digits = 2) => v == null ? '—' : Number(v).toFixed(digits);
  const cells = [
    ['Completed trades', sc.trades], ['Win rate', sc.winRate == null ? '—' : `${num(sc.winRate, 1)}%`],
    ['Net P&L', sc.netPnL == null ? signedMoney(sc.grossPnL) + ' gross' : signedMoney(sc.netPnL)], ['Profit factor', num(sc.profitFactor)],
    ['Average win', sc.avgWin == null ? '—' : money(sc.avgWin)], ['Average loss', sc.avgLoss == null ? '—' : money(sc.avgLoss)],
    ['Expectancy per trade', sc.expectancy == null ? '—' : signedMoney(sc.expectancy)], ['Largest drawdown', money(sc.maxDrawdown)],
  ];
  $('scorecard').replaceChildren(...cells.map(([label, value]) => { const cell = text('div', ''); cell.append(text('span', label), text('strong', String(value))); return cell; }));
  $('score-caveats').replaceChildren(...(sc.caveats || []).map(c => text('li', c)));
}
$('score-days').onchange = attempt(refresh);

// ── Benchmark comparison ──────────────────────────────────────────────────────
const bench = { extra: [], data: null, request: 0, key: '' };
const benchLabel = label => label === 'ACCOUNT' ? 'Your account' : label;
const benchColor = i => `var(--series-${i % 6})`;
function benchSymbols() {
  return [...new Set([...[...document.querySelectorAll('.bench-picks input[type=checkbox]:checked')].map(box => box.value), ...bench.extra])].slice(0, 5);
}
async function loadBenchmark(force = false) {
  const symbols = benchSymbols(), key = `days=${$('bench-days').value}&symbols=${encodeURIComponent(symbols.join(','))}`;
  if (!symbols.length) { bench.data = null; bench.key = ''; $('bench-status').textContent = 'Pick at least one benchmark.'; drawBenchmark(); return; }
  if (!force && key === bench.key && bench.data) return;
  const request = ++bench.request;
  $('bench-status').textContent = 'Loading…';
  try {
    const data = await api('benchmark-chart?' + key);
    if (request !== bench.request) return;
    bench.data = data; bench.key = key;
    $('bench-status').textContent = data.window.sessions ? `${data.window.from} to ${data.window.to} · ${data.window.sessions} trading days` : 'No common trading days in this window.';
  } catch (err) {
    if (request !== bench.request) return;
    bench.data = null; bench.key = ''; $('bench-status').textContent = 'Comparison unavailable: ' + err.message;
  }
  drawBenchmark();
}
function drawBenchmark() {
  const data = bench.data, svg = $('bench-chart');
  svg.replaceChildren(); $('bench-tip').hidden = true;
  const series = data ? data.series.map((item, i) => ({ ...item, color: benchColor(i) })) : [];
  $('bench-legend').replaceChildren(...series.map(item => {
    const entry = text('span', '', item.values.some(v => v != null) ? '' : 'missing');
    const swatch = text('i', ''); swatch.style.background = item.color;
    entry.append(swatch, text('span', benchLabel(item.label)), text('strong', item.totalReturnPct == null ? '—' : signedPct(item.totalReturnPct), direction(item.totalReturnPct)));
    if (bench.extra.includes(item.label)) {
      const remove = text('button', '×', 'text-button'); remove.title = `Remove ${item.label}`; remove.setAttribute('aria-label', remove.title);
      remove.onclick = attempt(async () => { bench.extra = bench.extra.filter(s => s !== item.label); await loadBenchmark(); });
      entry.append(remove);
    }
    return entry;
  }));
  rows('bench-rows', series, item => {
    const name = text('span', '', 'bench-name'), swatch = text('i', ''); swatch.style.background = item.color; name.append(swatch, benchLabel(item.label));
    const pct = v => v == null ? '—' : `${v.toFixed(2)}%`;
    return [name, text('span', item.totalReturnPct == null ? '—' : signedPct(item.totalReturnPct), direction(item.totalReturnPct)),
      item.accountExcessPct == null ? '—' : text('span', signedPct(item.accountExcessPct), direction(item.accountExcessPct)),
      item.sharpe == null ? '—' : item.sharpe.toFixed(2), pct(item.volPct), item.maxDrawdownPct == null ? '—' : `−${item.maxDrawdownPct.toFixed(2)}%`];
  });
  $('bench-caveats').replaceChildren(...(data?.caveats || []).map(c => text('li', c)));
  const drawn = series.filter(item => item.values.filter(v => v != null).length >= 2);
  if (!data || data.dates.length < 2 || !drawn.length) { svg.classList.add('empty'); return; }
  svg.classList.remove('empty');
  const width = Math.max(300, svg.clientWidth), height = svg.clientHeight || 280, left = 56, right = width - 12, top = 12, bottom = height - 26;
  const all = drawn.flatMap(item => item.values.filter(v => v != null)).concat(0);
  const low = Math.min(...all), high = Math.max(...all), pad = (high - low || 1) * .08, min = low - pad, max = high + pad;
  const n = data.dates.length, x = i => left + i / (n - 1) * (right - left), y = v => bottom - (v - min) / (max - min) * (bottom - top);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  for (let i = 0; i < 5; i++) {
    const value = min + (max - min) * i / 4, py = y(value);
    svg.append(svgNode('line', { x1: left, x2: right, y1: py, y2: py, class: 'price-grid' }), svgNode('text', { x: left - 8, y: py + 4, 'text-anchor': 'end', class: 'price-axis' }, `${value.toFixed(1)}%`));
  }
  svg.append(svgNode('line', { x1: left, x2: right, y1: y(0), y2: y(0), class: 'bench-zero' }));
  for (const [i, anchor] of [[0, 'start'], [Math.floor((n - 1) / 2), 'middle'], [n - 1, 'end']]) svg.append(svgNode('text', { x: x(i), y: height - 6, 'text-anchor': anchor, class: 'price-axis' }, data.dates[i]));
  // Draw benchmarks first so the account line sits on top.
  for (const item of [...drawn].reverse()) {
    const d = item.values.map((v, i) => v == null ? '' : `${i && item.values[i - 1] != null ? 'L' : 'M'}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join('');
    const line = svgNode('path', { d, class: 'bench-line' + (item.label === 'ACCOUNT' ? ' bench-account' : '') }); line.style.stroke = item.color; svg.append(line);
  }
  const cursor = svgNode('line', { x1: 0, x2: 0, y1: top, y2: bottom, class: 'bench-cursor', visibility: 'hidden' });
  const dots = drawn.map(item => { const dot = svgNode('circle', { r: 3.5, visibility: 'hidden' }); dot.style.fill = item.color; return dot; });
  svg.append(cursor, ...dots);
  svg.onpointerleave = () => { cursor.setAttribute('visibility', 'hidden'); dots.forEach(dot => dot.setAttribute('visibility', 'hidden')); $('bench-tip').hidden = true; };
  svg.onpointermove = event => {
    const box = svg.getBoundingClientRect(), px = (event.clientX - box.left) * width / box.width;
    const i = Math.max(0, Math.min(n - 1, Math.round((px - left) / (right - left) * (n - 1))));
    cursor.setAttribute('x1', x(i)); cursor.setAttribute('x2', x(i)); cursor.setAttribute('visibility', 'visible');
    drawn.forEach((item, k) => { const v = item.values[i]; dots[k].setAttribute('visibility', v == null ? 'hidden' : 'visible'); if (v != null) { dots[k].setAttribute('cx', x(i)); dots[k].setAttribute('cy', y(v)); } });
    const tip = $('bench-tip'); tip.replaceChildren(text('strong', data.dates[i]), ...drawn.map(item => { const row = text('div', ''), swatch = text('i', ''); swatch.style.background = item.color; row.append(swatch, text('span', benchLabel(item.label)), text('b', item.values[i] == null ? '—' : signedPct(item.values[i]), direction(item.values[i]))); return row; }));
    tip.hidden = false;
    const shown = x(i) * box.width / width;
    tip.style.left = `${Math.min(Math.max(shown + 12, 0), box.width - tip.offsetWidth)}px`;
  };
  svg.setAttribute('aria-label', `From ${data.dates[0]} to ${data.dates.at(-1)}: ` + series.map(item => `${benchLabel(item.label)} ${item.totalReturnPct == null ? 'unavailable' : signedPct(item.totalReturnPct)}`).join(', '));
}
new ResizeObserver(() => { if (bench.data && $('bench-chart').clientWidth) drawBenchmark(); }).observe($('bench-chart'));
$('bench-days').onchange = attempt(() => loadBenchmark());
for (const box of document.querySelectorAll('.bench-picks input[type=checkbox]')) box.onchange = attempt(() => loadBenchmark());
$('bench-add').onsubmit = attempt(async event => {
  event.preventDefault();
  const symbol = $('bench-symbol').value.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9./-]{0,19}$/.test(symbol)) { $('bench-status').textContent = 'Enter a valid ticker.'; return; }
  if (benchSymbols().length >= 5 && !benchSymbols().includes(symbol)) { $('bench-status').textContent = 'Up to 5 benchmarks at a time.'; return; }
  const box = document.querySelector(`.bench-picks input[value="${symbol}"]`);
  if (box) box.checked = true; else if (!bench.extra.includes(symbol)) bench.extra.push(symbol);
  $('bench-symbol').value = '';
  await loadBenchmark();
});

// ── AI usage ───────────────────────────────────────────────────────────────
const tokenCount = n => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
const tokenCell = n => { const cell = text('span', tokenCount(n)); cell.title = `${n.toLocaleString()} tokens`; return cell; };
let usageDay = null;
async function loadUsage() {
  const days = $('usage-days').value, u = await api('llm-usage' + (days ? '?days=' + days : ''));
  const total = u.total.inputTokens + u.total.outputTokens, today = new Date().toISOString().slice(0, 10);
  const todayRow = u.days.find(d => d.day === today), limit = u.budget?.settings?.maxRequestsPerDay;
  const cells = [
    ['Total tokens', tokenCount(total)], ['Input tokens', tokenCount(u.total.inputTokens)], ['Output tokens', tokenCount(u.total.outputTokens)],
    ['Model calls', u.total.calls.toLocaleString()], ['Today (UTC)', todayRow ? tokenCount(todayRow.inputTokens + todayRow.outputTokens) : '0'],
    ['Average per day', u.days.length ? tokenCount(Math.round(total / u.days.length)) : '—'], ['Failed calls', u.total.failed.toLocaleString()],
    ['Daily call limit', limit == null ? 'Unlimited' : `${u.budget.usage.requests} / ${limit} used`],
  ];
  $('usage-summary').replaceChildren(...cells.map(([label, value]) => { const cell = text('div', ''); cell.append(text('span', label), text('strong', String(value))); return cell; }));
  $('usage-caveats').replaceChildren(...[...u.caveats, ...Object.keys(u.byModel).length ? [`Models: ${Object.entries(u.byModel).map(([m, t]) => `${m} (${tokenCount(t.inputTokens + t.outputTokens)})`).join(', ')}.`] : []].map(c => text('li', c)));
  const agents = Object.entries(u.byAgent).sort((a, b) => (b[1].inputTokens + b[1].outputTokens) - (a[1].inputTokens + a[1].outputTokens));
  rows('usage-agents', agents, ([role, t]) => [who(role), t.calls.toLocaleString(), tokenCell(t.inputTokens), tokenCell(t.outputTokens),
    tokenCell(t.inputTokens + t.outputTokens), total ? `${((t.inputTokens + t.outputTokens) / total * 100).toFixed(1)}%` : '—', String(t.failed)]);
  const peak = Math.max(1, ...u.days.map(d => d.inputTokens + d.outputTokens));
  const agentTokens = (d, role) => d.byAgent[role] ? tokenCell(d.byAgent[role].inputTokens + d.byAgent[role].outputTokens) : '—';
  rows('usage-day-list', u.days, d => {
    const bar = text('span', '', 'usage-bar'); bar.style.width = `${(d.inputTokens + d.outputTokens) / peak * 100}%`;
    const pick = uiButton(d.day, () => loadUsageDay(d.day)); pick.setAttribute('aria-pressed', String(d.day === usageDay));
    return [pick, d.calls.toLocaleString(), tokenCell(d.inputTokens), tokenCell(d.outputTokens), tokenCell(d.inputTokens + d.outputTokens),
      agentTokens(d, 'trader'), agentTokens(d, 'researcher'), agentTokens(d, 'assistant'),
      { calls: 'Per call', runs: 'Estimated', mixed: 'Partly estimated' }[d.source], bar];
  });
  if (usageDay && !u.days.some(d => d.day === usageDay)) { usageDay = null; $('usage-day-panel').hidden = true; }
  else if (usageDay) await loadUsageDay(usageDay);
}
async function loadUsageDay(day) {
  usageDay = day;
  for (const b of $('usage-day-list').querySelectorAll('button[aria-pressed]')) b.setAttribute('aria-pressed', String(b.textContent === day));
  const { requests } = await api('llm-usage/day?day=' + day);
  $('usage-day-title').textContent = `Requests on ${day}`;
  $('usage-day-panel').hidden = false;
  rows('usage-requests', requests, r => [new Date(r.firstAt).toLocaleTimeString(), who(r.role), String(r.calls), tokenCell(r.inputTokens), tokenCell(r.outputTokens),
    tokenCell(r.inputTokens + r.outputTokens), rowSummary(r.task || '—'), r.status || '—', r.requestId ? uiButton('Open', () => openAgentTask(r.requestId)) : '—']);
}
$('usage-days').onchange = attempt(loadUsage);

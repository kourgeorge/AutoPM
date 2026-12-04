'use strict';
// The signals page (learning layer).
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
// ── Signals (learning layer) ────────────────────────────────────────────────
const icCell = p => p && p.meanIC != null ? `${p.meanIC >= 0 ? '+' : ''}${p.meanIC.toFixed(3)} (${p.tStat == null ? '—' : p.tStat.toFixed(1)})` : '—';
const signalStatus = { testing: 'Waiting for test', shadow: 'Live trial (not counting)', active: 'Counting', rejected: 'Rejected', retired: 'Retired' };
/** One line per run: how many weights moved (each with before → after) and the AI-written signals counting after it. */
function learningRunSummary(run) {
  const before = run.weightsBefore || {}, after = run.weightsAfter || {};
  const moved = Object.keys(after).filter(k => Math.abs(Number(after[k]) - Number(before[k] ?? 1)) > 1e-9)
    .map(k => `${k} ${Number(before[k] ?? 1).toFixed(2)} → ${Number(after[k]).toFixed(2)}`);
  const active = (run.active || []).length;
  const parts = [moved.length ? `${moved.length} weight${moved.length === 1 ? '' : 's'} moved: ${moved.join(', ')}` : 'No weight moved',
    `${active} AI-written signal${active === 1 ? '' : 's'} counting`];
  if (run.changes?.length) parts.push(`${run.changes.length} change${run.changes.length === 1 ? '' : 's'} recorded`);
  const cell = text('span', parts.join(' · '), 'history-row-reason');
  cell.title = [parts.join(' · '), ...(run.changes || [])].join('\n');
  return cell;
}
async function undoLearningRun(run) {
  if (!confirm('Put the signal weights and AI-written signals back to how this run left them? AI-written signals retired or rejected since that run stay retired. This is recorded in the history.')) return;
  const out = await api('learning/rollback', { runId: run.id });
  notice(`Signal weights and AI-written signals put back to the run of ${new Date(run.at).toLocaleString()}. Later runs won't push these weights away from neutral for 20 runs, and any AI-written signal taken out of use has to prove itself again on days from now on.${out.changes?.length ? ' ' + out.changes.join(' ') : ''}`, true);
  await loadLearning();
}
async function loadLearningRuns() {
  const { runs } = await api('learning/runs?limit=20');
  const when = new Map(runs.map(x => [x.id, x.at]));
  const kind = x => x.type === 'rollback'
    ? `Undo of ${when.has(x.restoredFrom) ? new Date(when.get(x.restoredFrom)).toLocaleString() : x.restoredFrom || 'an earlier run'}` : 'Run';
  if (!runs.length) { $('learning-runs').replaceChildren(); return; }
  rows('learning-runs', runs, x => [new Date(x.at).toLocaleString(), x.tradingDay || '—', kind(x), learningRunSummary(x),
    x.type === 'run' ? uiButton('Undo to this run', attempt(() => undoLearningRun(x)), '') : '—']);
}
/** Real closed trades grouped by the learning run live at entry. The panel is built here, after "Past learning runs". */
function renderLearningByRun(list) {
  if (!$('learning-byrun')) {
    const panel = document.createElement('section'); panel.className = 'panel';
    panel.innerHTML = '<div class="pane-title"><h2 id="learning-byrun-title">Real trades by learning run</h2></div><p class="section-description">Your closed trades, from real fills, grouped by the learning run whose weights were in force when each was bought. Win rate and return are after the fees the fills report. With fewer than about 20 closed trades these numbers are not evidence, and they never move a weight.</p><div class="table-wrap history-table-wrap" tabindex="0" role="region" aria-label="Real trades by learning run"><table class="history-table" aria-labelledby="learning-byrun-title"><thead><tr><th scope="col">Run</th><th scope="col">Closed trades</th><th scope="col">Win rate</th><th scope="col">Average return</th></tr></thead><tbody id="learning-byrun"></tbody></table></div>';
    const after = $('learning-runs')?.closest('section');
    if (after) after.after(panel); else $('view-signals').append(panel);
  }
  if (!list.length) { $('learning-byrun').replaceChildren(); return; }
  rows('learning-byrun', list, x => [x.runId ? (x.runAt ? `Run of ${new Date(x.runAt).toLocaleString()}` : `${x.runId} (date unknown)`) : 'Before tagging',
    String(x.trades), x.winRate == null ? '—' : `${Math.round(x.winRate * 100)}% (${x.wins} of ${x.trades})`,
    x.avgReturnPct == null ? '—' : `${x.avgReturnPct >= 0 ? '+' : ''}${x.avgReturnPct.toFixed(2)}%`]);
}
async function loadLearning() {
  const [r, w] = await Promise.all([api('learning'), api('watchlist').catch(() => null), loadLearningRuns()]);
  if (w) $('signals-how-steps').replaceChildren(...howSignalsLines(w.minimum, w.weights).map(line => text('li', line)));
  $('learning-enabled').checked = r.settings.enabled; $('learning-ideas').checked = r.settings.proposeIdeas;
  renderLearningByRun(r.realTrades?.byLearningRun || []);
  if (!r.measured) { $('learning-how').textContent = r.note; return; }
  $('learning-how').textContent = r.howToRead;
  const counts = s => r.learned.filter(c => c.status === s).length;
  const cells = [['Last measured', new Date(r.at).toLocaleString()], ['Ideas tried', String(r.learned.length)], ['In live trial', String(counts('shadow'))], ['Counting', String(counts('active'))]];
  $('learning-summary').replaceChildren(...cells.map(([label, value]) => { const cell = text('div', ''); cell.append(text('span', label), text('strong', value)); return cell; }));
  $('learning-changes').replaceChildren(...(r.recentChanges.length ? r.recentChanges : ['No changes on the last run.']).map(c => text('li', c)));
  rows('learning-builtins', r.builtIns, s => [s.name, Number(s.weight).toFixed(2), icCell(s.olderYears), icCell(s.lastTwoYears), icCell(s.lastYear).replace(/ \(.*\)/, ''),
    s.lastTwoYears.hitRate == null ? '—' : `${Math.round(s.lastTwoYears.hitRate * 100)}% of days`,
    `${s.lastTwoYears.upMarketIC ?? '—'} / ${s.lastTwoYears.downMarketIC ?? '—'}`]);
  rows('learning-learned', [...r.learned].reverse(), c => [c.name, signalStatus[c.status] || c.status, rowSummary(c.reason), icCell(c.olderYears), icCell(c.lastTwoYears),
    c.live && c.live.days ? `${icCell(c.live).replace(/ \(.*\)/, '')} (${c.live.days})` : '—', rowSummary(c.idea), uiButton('View', () => showSignalCode(c.id))]);
}
async function showSignalCode(id) {
  const c = await api('learning/code?id=' + encodeURIComponent(id));
  alert(`${c.name}\n\n${c.code}`);
}
async function startLearningRun(propose) { await api('learning/run', { propose }); notice('Measuring signals. Results appear here in under a minute.'); setTimeout(() => loadLearning().catch(() => {}), 15000); setTimeout(() => loadLearning().catch(() => {}), 45000); }
$('learning-run').onclick = attempt(() => startLearningRun(false));
$('learning-propose').onclick = attempt(() => startLearningRun(true));
$('learning-enabled').onchange = attempt(() => api('learning/settings', { enabled: $('learning-enabled').checked }));
$('learning-ideas').onchange = attempt(() => api('learning/settings', { proposeIdeas: $('learning-ideas').checked }));


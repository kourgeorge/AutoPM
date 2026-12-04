'use strict';
// Research and metrics for one ticker, the JSON tree and saved agent conversations.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
// Research comes from saved records. Opening details also loads its price chart.
let reviewSymbol = '', reviewLoad = 0, inspectorLoad = 0, reviewSubmitting = false, reviewLoading = false, positionTab = 'metrics';
const savedTime = at => at != null && at !== '' && Number.isFinite(new Date(at).getTime()) ? historyDate(at) : 'Not recorded';
const taskProgress = value => ({queued:'Queued',running:'Working',waiting:'Waiting for orders',completed:'Finished',failed:'Failed',interrupted:'Interrupted · awaiting retry',cancelled:'Cancelled'})[value] || value;
function uiButton(label, onClick, cls = 'link') {
  const button = text('button',label,cls);button.type='button';button.onclick=onClick;return button;
}
function protectionCell(p) {
  const cell=text('div','','protection-cell');
  const label=!p?.known ? 'Coverage unknown' : !p.managed ? 'No AutoTrade stop link' : p.fullyCovered ? 'Linked stop covers shares' : p.coveredQty > 0 ? 'Linked stop covers some shares' : 'No linked stop in engine tick';
  cell.append(text('span',label,p?.known && p.managed && !p.fullyCovered ? 'down' : ''));
  cell.append(text('small',`Broker stop: ${p?.stopPrice == null ? '—' : money(p.stopPrice)} · target: ${p?.targetPrice == null ? '—' : money(p.targetPrice)}`));
  cell.append(text('small',`Intended: ${p?.intendedStop == null ? '—' : money(p.intendedStop)} / ${p?.intendedTarget == null ? '—' : money(p.intendedTarget)}`));
  cell.title=`Latest engine tick: ${savedTime(p?.checkedAt)}. Only linked AutoTrade orders are counted.`;
  return cell;
}
function reviewSection(parent,title) {
  const section=text('section','','review-section');section.append(text('h3',title));parent.append(section);return section;
}
function positionTabs(data) {
  const parent=$('position-review-content'),tabs=text('div','','position-tablist'),panels={};
  tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','Position information');
  const groups=[['metrics','Metrics'],['assessment','Assessment'],['thesis',data.held===false?'Buy case':'Entry thesis'],['protection','Protection'],['context','Market context'],['research',`Research (${data.researchTotal})`]];
  const buttons=[];
  function select(key,focus=false) {
    positionTab=key;
    for(let i=0;i<groups.length;i++) {
      const active=groups[i][0]===key;buttons[i].setAttribute('aria-selected',String(active));buttons[i].tabIndex=active?0:-1;
      panels[groups[i][0]].hidden=!active;
      if(active && focus)buttons[i].focus();
    }
  }
  for(const [key,label] of groups) {
    const panel=text('div','','position-tabpanel'),button=uiButton(label,()=>select(key),'position-tab');
    button.id=`position-tab-${key}`;button.setAttribute('role','tab');button.setAttribute('aria-controls',`position-panel-${key}`);
    panel.id=`position-panel-${key}`;panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby',button.id);panel.tabIndex=0;
    panel.hidden=true;buttons.push(button);panels[key]=panel;tabs.append(button);
  }
  tabs.onkeydown=event=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    const index=buttons.indexOf(document.activeElement);if(index<0)return;
    event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowRight'?1:-1)+buttons.length)%buttons.length;
    select(groups[next][0],true);
  };
  parent.append(tabs,...Object.values(panels));select(positionTab);renderTickerMetrics();return panels;
}
function evidenceLinks(parent, ids, label='Saved observations', taskId=null) {
  const unique=[...new Set((ids || []).filter(Boolean))];
  if (!unique.length) return;
  const details=document.createElement('details'),links=text('div','','review-links');details.className='evidence-references';
  details.append(text('summary',`${label} (${unique.length})`));
  unique.forEach((id,index)=>{const button=uiButton(`Observation ${index+1}`,()=>openSavedRecord('evidence',id,0,[],taskId));button.title=id;links.append(button);});
  details.append(links);parent.append(details);
}
function decisionLink(id) {
  const link=historyReference(id),go=link.onclick;
  link.onclick=()=>{ $('record-inspector').close();$('position-review-dialog').close();go(); };return link;
}
function renderReviewThesis(parent,thesis,checks,checkedAt,proposed=false) {
  if(!thesis){parent.append(text('p',proposed?'No proposed buy case recorded yet.':'No structured entry thesis recorded.'));return;}
  parent.append(historyFacts([['Setup',thesis.setup],['Planned holding period',`${thesis.horizonDays} days`],['Catalyst risk accepted',thesis.catalystRiskAccepted ? 'Yes' : 'No']]));
  const premises=text('div','','position-premises');
  for(const premise of thesis.premises || []) {
    const card=text('div','','review-card'),check=(checks || []).find(p=>p.label===premise.label && p.metric===premise.metric);
    card.append(text('h4',premise.label),text('span',check?.status || 'unknown','badge '+(check?.status==='supported'?'executed':'waiting')));
    if(premise.metric!=='qualitative')card.append(text('p',`${premise.metric} ${ {gt:'>',gte:'≥',lt:'<',lte:'≤'}[premise.operator] || '' } ${premise.threshold}`));
    card.append(text('p',check?.reading?.value==null ? 'No numeric verification saved.' : `Saved reading: ${check.reading.value} · as of ${savedTime(check.reading.asOf)}`,'review-meta'));
    evidenceLinks(card,premise.evidenceIds,proposed?'Supporting observations':'Entry observations');premises.append(card);
  }
  parent.append(premises,text('p',`Premise checks use the saved observation at ${savedTime(checkedAt)}. Qualitative premises require source interpretation; these checks do not predict profit.`,'review-meta'));
}
async function openPositionReview(symbol, retainTask=false) {
  const changed=reviewSymbol!==symbol,token=++reviewLoad;reviewSymbol=symbol;reviewLoading=true;
  const dialog=$('position-review-dialog');if(!dialog.open)dialog.showModal();
  $('position-review-title').textContent=symbol;
  $('position-review-status').textContent='Loading saved records…';
  $('position-review-overview').replaceChildren();$('position-review-flags').replaceChildren();$('position-review-controls').replaceChildren();
  $('position-review-content').replaceChildren();
  if(changed || !retainTask){
    positionTab='metrics';tickerChart.symbol=symbol;void loadTickerMetrics(symbol);$('ticker-chart-title').textContent='Price history';
    void loadTickerChart();dialog.querySelector('.position-window-body').scrollTop=0;
  }
  if(changed || !retainTask)$('position-review-task').replaceChildren();
  $('ask-position-review').disabled=true;
  try {
    const data=await api(`positions/${encodeURIComponent(symbol)}/review`);
    if(token!==reviewLoad || !dialog.open)return;
    $('position-review-status').textContent=`${data.held === true ? 'Held position' : data.held === false ? 'Candidate · not held' : 'Current holdings unknown'} · saved view loaded ${savedTime(data.savedAt)}`;
    renderPositionReview(data);
  } catch(error) { if(token===reviewLoad){$('position-review-status').textContent=`Could not load saved review: ${error.message}`;positionTabs({held:null,researchTotal:0});} }
  finally { if(token===reviewLoad){reviewLoading=false;$('ask-position-review').disabled=reviewSubmitting;} }
}
// ── Metrics tab: where the ticker stands, in numbers ──────────────────────
const tickerMetricsState={symbol:'',data:null,error:'',request:0};
async function loadTickerMetrics(symbol) {
  const request=++tickerMetricsState.request;
  Object.assign(tickerMetricsState,{symbol,data:null,error:''});renderTickerMetrics();
  try{const data=await api(`ticker-metrics?symbol=${encodeURIComponent(symbol)}`);if(request===tickerMetricsState.request)tickerMetricsState.data=data;}
  catch(error){if(request===tickerMetricsState.request)tickerMetricsState.error=error.message;}
  if(request===tickerMetricsState.request)renderTickerMetrics();
}
const fixed = (n,dp=2) => n==null ? '—' : n.toFixed(dp);
const pctCell = (n,dp=1) => n==null ? '—' : `${n>0?'+':''}${n.toFixed(dp)}%`;
const bigNumber = n => n==null ? '—' : new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2}).format(n);
const scoreTone = n => n==null ? '' : n>=0.1 ? 'up' : n<=-0.1 ? 'down' : '';
function metricTile(label, value, note='', tone='', title='') {
  const tile=text('div','','metric-tile');tile.append(text('span',label),text('strong',value,tone));
  if(note)tile.append(text('small',note));if(title)tile.title=title;return tile;
}
/** A low→high bar with a marker; extra ticks mark reference levels on the same scale. */
function rangeBar(low, high, value, {ticks=[],lowLabel,highLabel,label}={}) {
  const wrap=text('div','','range-bar'),track=text('div','','range-track');
  const at=v=>Math.max(0,Math.min(100,(v-low)/(high-low)*100));
  for(const t of ticks){if(t.value==null)continue;const tick=text('span','','range-tick'+(t.cls?' '+t.cls:''));tick.style.left=at(t.value)+'%';tick.title=`${t.label}: ${t.text ?? fixed(t.value)}`;track.append(tick);}
  if(value!=null){const marker=text('span','','range-marker');marker.style.left=at(value)+'%';marker.title=`${label || 'Now'}: ${money(value)}`;track.append(marker);}
  const ends=text('div','','range-ends');ends.append(text('span',lowLabel ?? money(low)),text('span',highLabel ?? money(high)));
  wrap.append(track,ends);wrap.setAttribute('role','img');
  wrap.setAttribute('aria-label',`${label || 'Price'} ${value==null?'unknown':money(value)} between ${lowLabel ?? money(low)} and ${highLabel ?? money(high)}`);
  return wrap;
}
/** −1…+1 scale with zero in the middle. */
function scoreBar(score) {
  const bar=text('div','','score-bar'),fill=text('span','',score>=0?'up':'down');
  fill.style.left=(score>=0?50:50+score*50)+'%';fill.style.width=Math.abs(score)*50+'%';bar.append(fill);return bar;
}
function signalList(signals) {
  const list=text('div','','signal-list');
  for(const sig of signals){const row=text('div','','signal-row');row.append(text('span',sig.name),scoreBar(sig.score),text('strong',`${sig.score>0?'+':''}${sig.score.toFixed(2)}`,scoreTone(sig.score)),text('small',sig.detail));list.append(row);}
  return list;
}
function renderTickerMetrics() {
  const panel=$('position-panel-metrics');if(!panel)return;
  const st=tickerMetricsState,m=st.data;panel.replaceChildren();
  if(st.symbol!==reviewSymbol)return;
  if(st.error){panel.append(text('p',`Could not load metrics: ${st.error}`,'review-warning'));return;}
  if(!m){panel.append(text('p','Loading metrics…','review-meta'));return;}
  const r=m.range52w,mo=m.momentum,ma=m.movingAverages,f=m.fundamentals,a=m.analysts;

  // How the signals lead to the trader's buy or skip, step by step (display only).
  const dp=m.decisionPath;
  if(dp){
    const how=reviewSection(panel,'How this decision is made');
    how.append(text('p',dp.summary,'decision-summary'));
    const list=text('ul','','decision-steps'),lines=decisionStepLines(dp);
    dp.steps.forEach((s,i)=>list.append(text('li',lines[i],`decision-step ${s.result}`)));
    how.append(list);
  }

  // Headline: price, today, place in the 52-week range.
  const head=reviewSection(panel,'Where it stands');
  const tiles=text('div','','metric-tiles');
  tiles.append(metricTile('Price',money(m.price),m.priceSource==='close'?'Last daily close':m.priceStale?'Stale quote':'Latest quote',m.priceStale?'warn':''),
    metricTile('Today',pctCell(m.dayChangePct,2),'Since previous close',direction(m.dayChangePct)),
    metricTile('In 52-week range',r.positionPct==null?'—':`${r.positionPct.toFixed(0)}%`,'0% = at the low, 100% = at the high','','How far up the 52-week low-to-high range the price is'),
    metricTile('From 52-week high',pctCell(r.fromHighPct),r.high==null?'':`High ${money(r.high)}`,direction(r.fromHighPct)));
  head.append(tiles);
  if(r.high!=null && r.low!=null && r.high>r.low){
    head.append(rangeBar(r.low,r.high,m.price,{label:'Price',lowLabel:`52-week low ${money(r.low)}`,highLabel:`52-week high ${money(r.high)}`,
      ticks:[{value:ma.sma50,label:'50-day average',text:money(ma.sma50)},{value:ma.sma200,label:'200-day average',text:money(ma.sma200),cls:'slow'},{value:a?.targetMean,label:'Analyst mean target',text:money(a?.targetMean),cls:'target'}].filter(t=>t.value!=null && t.value>=r.low && t.value<=r.high)}));
    const keys=text('p','','review-meta range-key');keys.append(text('span','● price','key-price'),text('span','| 50-day avg','key-fast'),text('span','| 200-day avg','key-slow'),text('span','| analyst target','key-target'));head.append(keys);
    if(r.source==='bars' && r.sessions<240)head.append(text('p',`Range covers ${r.sessions} sessions — less than a full year of history.`,'review-meta'));
    if(r.source==='yahoo')head.append(text('p','Range from Yahoo; daily history was unavailable.','review-meta'));
  }

  // Returns over standard windows.
  const perf=reviewSection(panel,'Performance');
  const returns=text('div','','metric-tiles returns');
  for(const [k,label] of [['1W','1 week'],['1M','1 month'],['3M','3 months'],['6M','6 months'],['YTD','Year to date'],['1Y','1 year']])returns.append(metricTile(label,pctCell(m.returns[k]),'',direction(m.returns[k])));
  perf.append(returns);

  // The trader's indicators.
  const ind=reviewSection(panel,'Indicators the trader uses');
  ind.append(text('p',m.indicatorSource==='tick'?'Same readings the trader saw on the last engine check.':m.indicatorSource==='bars'?'Computed from daily prices the same way the trader computes them (this ticker is not on the watchlist).':'Not enough daily history to compute indicators.','review-meta'));
  const rsiNote=mo.rsi==null?'':mo.rsi>=70?'Overbought (70+)':mo.rsi<=30?'Oversold (30 or less)':mo.rsi>=mo.rsiEntryMin?`Above entry minimum ${mo.rsiEntryMin}`:`Below entry minimum ${mo.rsiEntryMin}`;
  const itiles=text('div','','metric-tiles');
  itiles.append(metricTile('Trend score',m.trend.composite==null?'—':`${m.trend.composite>0?'+':''}${m.trend.composite.toFixed(2)}`,`Entry needs ${m.trend.compositeMin>0?'+':''}${m.trend.compositeMin.toFixed(2)} · scale −1 to +1`,scoreTone(m.trend.composite),'Weighted score of the trend signals below'),
    metricTile(`RSI (${mo.rsiPeriod})`,fixed(mo.rsi,1),rsiNote,mo.rsi!=null&&(mo.rsi>=70||mo.rsi<=30)?'warn':''),
    metricTile('Monthly move',m.reversal?.oneMonthReturnPct==null?'—':pctCell(m.reversal.oneMonthReturnPct),m.reversal?.chasing?`Already ran — above +${m.reversal.chaseThresholdPct}% chase limit`:m.reversal?`Chase limit +${m.reversal.chaseThresholdPct}%`:'',m.reversal?.chasing?'warn':direction(m.reversal?.oneMonthReturnPct)));
  ind.append(itiles);
  if(mo.rsi!=null){const rsiWrap=text('div','','rsi-scale');rsiWrap.append(text('span',`RSI ${mo.rsi.toFixed(1)}`),rangeBar(0,100,mo.rsi,{label:'RSI',lowLabel:'0',highLabel:'100',ticks:[{value:30,label:'Oversold',text:'30'},{value:70,label:'Overbought',text:'70'},{value:mo.rsiEntryMin,label:'Entry minimum',text:String(mo.rsiEntryMin),cls:'target'}]}));rsiWrap.querySelector('.range-marker').title=`RSI: ${mo.rsi.toFixed(1)}`;ind.append(rsiWrap);}
  if(m.trend.signals.length){ind.append(text('h4','Trend signals'),signalList(m.trend.signals));}
  ind.append(historyFacts([
    [`EMA ${ma.emaFastPeriod} / ${ma.emaSlowPeriod}`,ma.emaFast==null?'—':`${money(ma.emaFast)} / ${money(ma.emaSlow)} · ${ma.emaFast>ma.emaSlow?'fast above slow':'fast below slow'}`],
    ['50-day average',ma.sma50==null?'—':`${money(ma.sma50)} · price ${pctCell(ma.vsSma50Pct)}`],
    ['200-day average',ma.sma200==null?'—':`${money(ma.sma200)} · price ${pctCell(ma.vsSma200Pct)}`],
    ['MACD histogram',fixed(mo.macdHistogram,3)+(mo.macdHistogram==null?'':mo.macdHistogram>0?' · rising momentum':' · falling momentum')],
    ['ADX (trend strength)',mo.adx==null?'—':`${mo.adx.toFixed(1)} · ${mo.adx>=25?'strong trend':mo.adx>=20?'emerging trend':'weak or no trend'}`],
    ['ATR (typical daily range)',mo.atr==null?'—':`${money(mo.atr)} · ${fixed(mo.atrPct)}% of price`],
    ['Volatility (1 year, annualised)',mo.volatilityPct==null?'—':`${mo.volatilityPct.toFixed(1)}%`],
    ['Volume vs 20-day average',mo.relativeVolume==null?'—':`${mo.relativeVolume.toFixed(2)}×`]]));

  // Analysts.
  const an=reviewSection(panel,'Analysts (Yahoo)');
  if(!a || (a.analystCount==null && !a.ratings && a.targetMean==null))an.append(text('p','No analyst coverage reported for this ticker.','review-meta'));
  else{
    const atiles=text('div','','metric-tiles');
    const consensus=a.recommendationKey?a.recommendationKey.replace(/_/g,' ').toUpperCase():'—';
    const upside=a.targetMean!=null&&m.price?(a.targetMean/m.price-1)*100:null;
    atiles.append(metricTile('Consensus',consensus,a.recommendationMean==null?'':`${a.recommendationMean.toFixed(2)} on 1 (strong buy) to 5 (strong sell)`,a.recommendationMean==null?'':a.recommendationMean<=2.5?'up':a.recommendationMean>=3.5?'down':''),
      metricTile('Analysts',a.analystCount==null?'—':String(a.analystCount),'With a price target'),
      metricTile('Mean target',money(a.targetMean),upside==null?'':`${pctCell(upside)} from price`,direction(upside)),
      metricTile('Target range',a.targetLow==null?'—':`${money(a.targetLow)} – ${money(a.targetHigh)}`,a.targetMedian==null?'':`Median ${money(a.targetMedian)}`));
    an.append(atiles);
    if(a.targetLow!=null && a.targetHigh!=null && m.price!=null){
      const lo=Math.min(a.targetLow,m.price),hi=Math.max(a.targetHigh,m.price);
      if(hi>lo)an.append(rangeBar(lo,hi,m.price,{label:'Price',lowLabel:`Low ${money(lo)}`,highLabel:`High ${money(hi)}`,ticks:[{value:a.targetLow,label:'Lowest target',text:money(a.targetLow)},{value:a.targetMean,label:'Mean target',text:money(a.targetMean),cls:'target'},{value:a.targetHigh,label:'Highest target',text:money(a.targetHigh)}]}));
    }
    const rt=a.ratings,total=rt?rt.strongBuy+rt.buy+rt.hold+rt.sell+rt.strongSell:0;
    if(total){
      const bar=text('div','','ratings-bar'),legend=text('div','','ratings-legend');bar.setAttribute('role','img');
      const parts=[['strongBuy','Strong buy'],['buy','Buy'],['hold','Hold'],['sell','Sell'],['strongSell','Strong sell']];
      bar.setAttribute('aria-label',parts.map(([k,l])=>`${l} ${rt[k]}`).join(', '));
      for(const [k,l] of parts){if(!rt[k])continue;const seg=text('span',String(rt[k]),'rating-'+k);seg.style.flexGrow=rt[k];seg.title=`${l}: ${rt[k]}`;bar.append(seg);}
      for(const [k,l] of parts){const item=text('span','','');item.append(text('i','','rating-'+k),document.createTextNode(`${l} ${rt[k]}`));legend.append(item);}
      an.append(text('h4',`This month’s ratings (${total})`),bar,legend);
    }
    an.append(text('p','Analyst ratings and targets are other people’s opinions. The trader does not use them.','review-meta'));
  }

  // Valuation and company.
  const co=reviewSection(panel,'Valuation and company');
  const v=a?.valuation,b=f?.balanceSheet,c=f?.crowding,l=f?.liquidity,e=f?.calendar;
  co.append(historyFacts([
    ['Market cap',bigNumber(l?.marketCap)],
    ['P/E (trailing / forward)',v?`${fixed(v.trailingPE,1)} / ${fixed(v.forwardPE,1)}`:'—'],
    ['PEG ratio',fixed(v?.pegRatio)],['Price to book',fixed(v?.priceToBook,1)],['Price to sales',fixed(v?.priceToSales,1)],
    ['Dividend yield',v?.dividendYieldPct==null?'—':`${v.dividendYieldPct.toFixed(2)}%`],
    ['Revenue growth (yearly)',pctCell(b?.revenueGrowthPct)],['Earnings growth (yearly)',pctCell(b?.earningsGrowthPct)],
    ['Profit margin',b?.profitMarginsPct==null?'—':`${b.profitMarginsPct.toFixed(1)}%`],
    ['Debt to equity',b?.debtToEquityPct==null?'—':`${b.debtToEquityPct.toFixed(0)}%`],
    ['Beta (vs market)',fixed(c?.beta)],
    ['Short interest',c?.shortPctOfFloat==null?'—':`${c.shortPctOfFloat.toFixed(1)}% of float`],
    ['Next earnings',e?.nextEarningsAt?`${new Date(e.nextEarningsAt).toLocaleDateString()}${e.daysUntil!=null?` · in ${e.daysUntil} days`:''}${e.isEstimate?' · estimated':''}`:'—'],
    ['EPS estimate changes (30 days)',f?.revisions?.currentYear?`${f.revisions.currentYear.upLast30days ?? 0} up · ${f.revisions.currentYear.downLast30days ?? 0} down`:'—']]));

  const foot=[`Daily prices to ${m.barsAsOf?new Date(m.barsAsOf).toLocaleDateString():'—'}`];
  if(f?.fetchedAt)foot.push(`company data from Yahoo, ${savedTime(f.fetchedAt)}`);
  panel.append(text('p',foot.join(' · ')+'.','review-meta'));
  for(const err of m.errors || [])panel.append(text('p',err,'review-warning'));
}
function renderPositionReview(data) {
  const panels=positionTabs(data);
  const summary=$('position-review-overview'),holding=data.holding;
  if(holding) {
    const pnl=holding.price==null ? null : (holding.price-holding.entryPrice)*holding.qty;
    const pct=holding.price==null || !holding.entryPrice ? null : (holding.price/holding.entryPrice-1)*100;
    const metrics=historyFacts([['Shares',historyNumber(holding.qty)],['Average cost',historyPrice(holding.entryPrice)],['Latest price',holding.price==null ? 'Unavailable' : historyPrice(holding.price)],['Open P&L',pnl==null ? 'Unavailable' : `${signedMoney(pnl)} ${signedPct(pct)}`]]);
    metrics.classList.add('position-metrics');metrics.lastElementChild.querySelector('dd').className=direction(pnl);summary.append(metrics);
    if(holding.stale)summary.append(text('p','The price in the latest engine tick is stale.','review-warning'));
  } else summary.append(text('p',data.held===false ? 'This symbol is not currently held.' : 'Current shares and prices could not be confirmed from a recent engine tick.','review-meta'));
  const assessment=data.managed ? data.review : data.held === false ? data.candidateReview : null;
  const flags=$('position-review-flags');
  flags.append(text('span',data.managed?'Managed by AutoTrade':data.held===true?'Unmanaged holding':data.held===false?'Candidate':'Holdings unknown','badge'));
  if(assessment)flags.append(text('span',`Saved assessment: ${assessment.decision==='buy'?'BUY CANDIDATE':assessment.decision.toUpperCase()}`,'badge'));
  if(assessment?.policyHash && assessment.policyHash!==data.policyHash)flags.append(text('span','Strategy changed','badge pending'));
  const controls=$('position-review-controls');
  controls.append(uiButton('Discuss with agent',()=>{
    $('position-review-dialog').close();askAbout(`What is your current assessment and plan for ${data.symbol}?`);
  },''));
  if(data.held===true && !data.managed)controls.append(uiButton('Adopt holding',()=>{
    $('position-review-dialog').close();$('adopt-form').elements.symbol.value=data.symbol;$('adopt').showModal();
  },''));
  if(data.managed && !holding)summary.append(text('p','A saved AutoTrade management record exists; current holdings remain unverified.','review-meta'));
  const latest=reviewSection(panels.assessment,'Latest assessment');
  if (assessment) {
    latest.append(text('p',assessment.decision==='buy'?'BUY CANDIDATE':assessment.decision.toUpperCase(),'review-verdict'));
    latest.append(historyFacts([['Recorded',savedTime(assessment.at)]]));
    const assessmentGrid=text('div','','position-assessment-grid'),reason=text('div','','review-card'),unknowns=text('div','','review-card');
    reason.append(text('h4',data.managed?'What changed':'Investment assessment'),text('p',assessment.changedEvidence || assessment.reason));
    unknowns.append(text('h4','Unknowns'));
    if(assessment.unknowns?.length){const list=text('ul','');for(const u of assessment.unknowns)list.append(text('li',u));unknowns.append(list);}
    else unknowns.append(text('p',Array.isArray(assessment.unknowns)?'None listed by the trader.':'No separate unknowns list recorded.'));
    assessmentGrid.append(reason,unknowns);latest.append(assessmentGrid);
    if(data.managed)latest.append(text('p','This is the saved assessment. Orders and fills are tracked separately.','review-meta'));
    else latest.append(text('p','This is a research recommendation. It does not place or approve an order.','review-meta'));
    if(assessment.policyHash && assessment.policyHash!==data.policyHash)latest.append(text('p','Strategy changed since this assessment.','review-warning'));
    if(data.held==null)latest.append(text('p','Current holdings could not be confirmed from a recent tick.','review-warning'));
    evidenceLinks(latest,[assessment.snapshotId,...(assessment.evidenceIds || [])]);
  } else latest.append(text('p','No assessment recorded for this current holding or candidate.'));
  if(data.candidateReview && assessment!==data.candidateReview) {
    const old=document.createElement('details');old.append(text('summary','Historical candidate assessment'),text('p',`${data.candidateReview.decision.toUpperCase()} · ${savedTime(data.candidateReview.at)} · ${data.candidateReview.reason}`));
    evidenceLinks(old,data.candidateReview.evidenceIds);latest.append(old);
  }
  if(data.managed || data.held===true) {
    const entry=reviewSection(panels.thesis,'Why this position was opened');
    if(data.entry){const link=decisionLink(data.entry.id);link.title=data.entry.id;link.textContent='Open entry decision';entry.append(text('p',data.entry.rationale || 'No entry rationale recorded.'),text('p',`Entry decision recorded ${savedTime(data.entry.at)}`,'review-meta'),link);evidenceLinks(entry,data.entry.observationIds);}
    else entry.append(text('p','The original entry decision is not linked. Its rationale is unknown.'));
    renderReviewThesis(entry,data.entry?.thesis,data.observation?.data?.thesisStatus?.premises,data.observation?.recordedAt);
    const protection=reviewSection(panels.protection,'Broker protection and intended levels'),p=data.protection;
    protection.append(protectionCell(p),historyFacts([['Engine tick',savedTime(p.checkedAt)],['Shares covered by linked stop',p.coveredQty==null ? 'Unknown' : `${p.coveredQty} of ${p.holdingQty}`],['Stop order',p.stopOrderId || 'No current linked order verified'],['Target order',p.targetOrderId || 'No current linked order verified']]));
    protection.append(text('p',!p.known ? 'A recent holdings and orders tick is needed to verify coverage.' : 'Only orders linked to AutoTrade are counted. Other broker orders may exist. Intended levels alone do not prove an order is working.','review-meta'));
  } else {
    const proposed=reviewSection(panels.thesis,data.held===false?'Proposed buy case':'Entry thesis');
    if(data.held===false){
      proposed.append(text('p','This is a proposed new investment case, separate from any historical position.','review-meta'));
      renderReviewThesis(proposed,assessment?.thesis,data.candidateThesisStatus?.premises,data.assessmentObservation?.recordedAt,true);
      const plan=data.candidateEntryPlan;
      if(plan){
        const levels=plan.data.proposedLevels || {};proposed.append(text('h4','Proposed entry and measured risk'));
        proposed.append(historyFacts([['Reference entry price',historyPrice(levels.referencePrice)],['Risk checked at entry limit',historyPrice(plan.data.entryPrice)],['Stop',historyPrice(levels.stopLoss)],['Target',historyPrice(levels.takeProfit)],['Reward:risk',plan.data.rewardRisk==null?'Unknown':`${plan.data.rewardRisk.toFixed(2)}:1`],['Maximum whole shares',historyNumber(plan.data.maxQty)],['Risk budget',plan.data.allowed?'Fits saved risk budget':'Does not fit saved risk budget'],['Plan recorded',savedTime(plan.recordedAt)]]));
        if(plan.data.violations?.length){const list=text('ul','');for(const item of plan.data.violations)list.append(text('li',item.message || item.rule));proposed.append(list);}
        proposed.append(text('p','These are researched levels and a saved risk preview, not broker orders. Prices, inputs and the full strategy must be checked again before execution.','review-meta'));evidenceLinks(proposed,[plan.id],'Saved entry plan');
      }else proposed.append(text('p','No entry plan saved. A conditional buy case may still be researched; live sizing and execution readiness remain unknown.','review-meta'));
    }else proposed.append(text('p','An entry thesis cannot be linked while current holdings are unknown.'));
    reviewSection(panels.protection,'Broker protection').append(text('p',data.held===false ? 'No current holding requires position protection.' : 'Current holdings and stop coverage are unknown.'));
  }
  const observation=reviewSection(panels.context,'Latest saved context'),obs=data.observation;
  if(!obs)observation.append(text('p','No saved position/candidate observation found for this lifecycle.'));
  else {
    observation.append(historyFacts([['Recorded',savedTime(obs.recordedAt)],['Source',obs.source || 'Not recorded'],['Market data as of',savedTime(obs.asOf)]]));
    if(!data.managed && data.held!==false)observation.append(text('p','No management record identifies the entry lifecycle. This is a historical observation for the symbol.','review-meta'));
    evidenceLinks(observation,[obs.id],'Open complete saved context');
    const c=obs.data || {};
    if(c.heldDays!=null)observation.append(text('p',`Held ${c.heldDays} days${c.intendedHorizonDays!=null ? ` · planned ${c.intendedHorizonDays} days` : ''}${c.horizonExceeded ? ' · planned period exceeded' : ''}`));
    for(const [key,label] of [['fundamentalChanges','Changes in fundamentals'],['relative','Performance compared with market / sector'],['liquidity','Liquidity and trading costs'],['forward','Return and risk from the saved price']]) {
      if(c[key]!=null){const detail=document.createElement('details');detail.append(text('summary',label),typeof c[key]==='object' ? recordedFields(c[key]) : text('p',String(c[key])));observation.append(detail);}
    }
    if(c.caveats?.length){const list=text('ul','','review-meta');for(const caveat of c.caveats)list.append(text('li',caveat));observation.append(list);}
    if(assessment?.snapshotId && assessment.snapshotId!==obs.id)observation.append(text('p','This observation differs from the one used for the assessment above. Open the assessment’s linked snapshot to see what it used.','review-meta'));
  }
  const research=reviewSection(panels.research,'Saved research');
  if(!data.research.length)research.append(text('p','No research sources saved for this symbol.'));
  else {
    if(data.researchTotal>data.research.length)research.append(text('p',`Showing the ${data.research.length} most recently saved sources.`,'review-meta'));
    for(const source of data.research) {
      const card=document.createElement('details');card.className='review-card research-source';
      const heading=text('summary',''),title=text('span',source.title || 'Untitled source');heading.append(title,text('small',`${source.publisher || source.source} · ${savedTime(source.publishedAt)}`));
      if(source.review)heading.append(text('span',source.review.assessment,'badge'));card.append(heading);
      card.append(historyFacts([['Publisher / provider',source.publisher || source.source],['Published',savedTime(source.publishedAt)],['Event date',savedTime(source.eventAt)],['First saved',savedTime(source.firstSeenAt)]]));
      const links=text('div','','review-links');
      if(source.read)links.append(uiButton('Read saved source text',()=>openSavedRecord('source',source.id)));
      else links.append(text('span','Original text not cached'));
      try { const url=new URL(source.url);if(url.protocol==='https:' && !url.username && !url.password){const link=text('a','Open publisher ↗');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';links.append(link);} }catch{}
      card.append(links);
      if(source.review)card.append(text('p',`${source.review.assessment.toUpperCase()} · ${savedTime(source.review.at)} · ${source.review.affectedPremise || 'No premise named'}`),text('p',source.review.reason));
      else card.append(text('p','No interpretation recorded.','review-meta'));
      research.append(card);
    }
    research.append(text('p','Cached text means it can be retrieved; it does not prove the agent read every page.','review-meta'));
  }
}
function beginInspector(title) {
  const token=++inspectorLoad;$('record-inspector-title').textContent=title;
  $('record-inspector-content').replaceChildren(text('p','Loading saved record…'));
  if(!$('record-inspector').open)$('record-inspector').showModal();return token;
}
async function openSavedRecord(kind,id,offset=0,previous=[],taskId=null) {
  const names={evidence:'Saved observation',tool:'Saved tool receipt',source:'Saved source text'},routes={evidence:'evidence',tool:'tool-receipts',source:'source-text'};
  const token=beginInspector(names[kind]),parent=$('record-inspector-content');
  try {
    const row=await api(`${routes[kind]}/${encodeURIComponent(id)}?offset=${offset}`);
    if(token!==inspectorLoad || !$('record-inspector').open)return;
    parent.replaceChildren();
    if(taskId)parent.append(uiButton('← Back to request',()=>openAgentTask(taskId)));
    parent.append(historyFacts([['Record',id],['Tool / source',row.tool || row.name || names[kind]],['Recorded / started',savedTime(row.recordedAt || row.startedAt || row.fetchedAt)],['Data as of / finished',savedTime(row.asOf || row.finishedAt)]]));
    if(row.input!=null){const inputs=document.createElement('details');inputs.append(text('summary','Tool input'),recordedFields(row.input));parent.append(inputs);}
    if(kind==='tool')parent.append(text('p',row.resultSaved ? 'Saved output below. Check its contents for errors; a saved result alone does not establish success.' : 'No tool output was saved.','review-meta'));
    // JSON output reads as a tree, which needs the whole document rather than one character page.
    if(kind==='tool' && row.resultSaved && !offset){
      const {output}=await api(`tool-output/${encodeURIComponent(id)}`);
      if(token!==inspectorLoad || !$('record-inspector').open)return;
      let parsed;try{parsed=JSON.parse(output);}catch{}
      if(parsed && typeof parsed==='object'){
        const tools=text('div','','json-tools');
        tools.append(uiButton('Expand all',()=>tree.querySelectorAll('details').forEach(d=>d.open=true)),uiButton('Collapse all',()=>tree.querySelectorAll('details').forEach(d=>d.open=false)),
          uiButton('Copy JSON',()=>navigator.clipboard.writeText(JSON.stringify(parsed,null,2)).then(()=>notice('JSON copied',true),()=>notice('Copy failed'))));
        const tree=text('div','','json-tree');tree.append(jsonNode(parsed,null,0));
        parent.append(tools,tree);return;
      }
    }
    parent.append(text('pre',row.text,'saved-record-text'));
    const navigation=text('div','','record-pagination');
    const back=uiButton('Previous',()=>openSavedRecord(kind,id,previous.at(-1),previous.slice(0,-1),taskId),'');back.disabled=!previous.length;
    const next=uiButton('Next',()=>openSavedRecord(kind,id,row.nextOffset,[...previous,row.offset],taskId),'');next.disabled=row.nextOffset==null;
    navigation.append(back,text('span',`${row.totalCharacters ? row.offset+1 : 0}–${row.offset+row.text.length} of ${row.totalCharacters} characters`),next);parent.append(navigation);
  }catch(error){if(token===inspectorLoad){parent.replaceChildren(text('p',`Saved record unavailable: ${error.message}`));if(taskId)parent.append(uiButton('← Back to request',()=>openAgentTask(taskId)));}}
}
// One JSON value as a tree row. Objects and arrays fold; the top two levels start open, and a
// folded object previews its most identifying field so a list of events can be scanned closed.
function jsonNode(value,key,depth) {
  const label=()=>{const k=text('span',typeof key==='number' ? `${key}` : `"${key}"`,typeof key==='number' ? 'json-index' : 'json-key');return [k,text('span',': ','json-punct')];};
  if(value===null || typeof value!=='object'){
    const row=text('div','','json-row');if(key!=null)row.append(...label());
    const kind=value===null ? 'null' : typeof value;
    const shown=text('span',kind==='string' ? JSON.stringify(value) : String(value),`json-${kind}`);
    if(kind==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) && Number.isFinite(Date.parse(value)))shown.title=historyDate(value);
    row.append(shown);return row;
  }
  const array=Array.isArray(value),entries=array ? value.map((v,i)=>[i,v]) : Object.entries(value);
  const node=document.createElement('details');node.className='json-node';node.open=depth<2;
  const summary=document.createElement('summary');if(key!=null)summary.append(...label());
  summary.append(text('span',array ? `[${entries.length} ${entries.length===1 ? 'item' : 'items'}]` : `{${entries.length} ${entries.length===1 ? 'field' : 'fields'}}`,'json-count'));
  const hint=!array && ['headline','title','name','symbol','kind','id'].map(f=>value[f]).find(v=>typeof v==='string' && v);
  if(hint)summary.append(text('span',hint,'json-hint'));
  node.append(summary);
  const body=text('div','','json-children');
  if(!entries.length)body.append(text('div',array ? 'empty list' : 'no fields','json-empty'));
  for(const [k,v] of entries)body.append(jsonNode(v,k,depth+1));
  node.append(body);return node;
}
// The agent's saved conversation, one collapsible block per message. The first message is the
// engine's full briefing, so every block starts closed; tool results open their saved receipt.
function trajectoryView(messages,taskId) {
  const section=document.createElement('details');section.className='trajectory';
  section.append(text('summary',`Conversation (${messages.length} messages)`));
  messages.forEach((m,i)=>{
    const block=document.createElement('details'),blocks=m.content || [];
    const said=blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n\n');
    const calls=blocks.filter(b=>b.type==='tool_use'),results=blocks.filter(b=>b.type==='tool_result');
    const who=m.role==='assistant' ? 'Agent' : i===0 ? 'Briefing' : results.length ? 'Tool results' : 'Engine';
    const hint=said ? said.replace(/\s+/g,' ').slice(0,90) : calls.length ? `called ${calls.map(c=>c.name).join(', ')}` : `${results.length} result${results.length===1?'':'s'}`;
    block.append(text('summary',`${i+1}. ${who} · ${hint}`));
    if(said)block.append(text('pre',said));
    for(const c of calls){const d=document.createElement('details');d.append(text('summary',`Called ${c.name}`),text('pre',JSON.stringify(c.input,null,2)));block.append(d);}
    for(const r of results)block.append(r.receiptId ? uiButton(`Open saved result ${r.receiptId}`,()=>openSavedRecord('tool',r.receiptId,0,[],taskId)) : text('pre',r.content));
    section.append(block);
  });
  return section;
}
async function openAgentTask(id) {
  const token=beginInspector('Agent request trail'),parent=$('record-inspector-content');
  try {
    const data=await api(`agent-requests/${encodeURIComponent(id)}`);
    if(token!==inspectorLoad || !$('record-inspector').open)return;
    parent.replaceChildren();const r=data.request;
    parent.append(historyFacts([['Request ID',r.id],['Agent',who(r.role, 'Trader')],['Started by',r.actorId],['Progress',taskProgress(r.status)],['Created',savedTime(r.createdAt)],['Mode',taskMode(r)]]));
    if(r.parentId)parent.append(uiButton(`Parent request: ${r.parentId}`,()=>openAgentTask(r.parentId)));
    // The outcome is what the operator came for, so it leads; the standing instruction folds away.
    const instruction=document.createElement('details');instruction.className='request-instruction';
    instruction.append(text('summary','Instruction'),text('p',r.text));
    parent.append(text('h3','Outcome'),requestOutcome(r.result),instruction);
    if(data.trajectory)parent.append(historyFacts([['Agent run',data.trajectory.status],['Model rounds',data.trajectory.rounds],['Input / output tokens',`${data.trajectory.inTokens} / ${data.trajectory.outTokens}`]]));
    if(data.trajectory?.error)parent.append(text('p',data.trajectory.error,'review-warning'));
    if(data.trajectory?.messages?.length)parent.append(trajectoryView(data.trajectory.messages,id));
    const tools=reviewSection(parent,`Tool activity (${data.totals.tools})`);
    if(!data.tools.length)tools.append(text('p','No tool attempts recorded.'));
    if(data.totals.tools>data.tools.length)tools.append(text('p',`Showing the latest ${data.tools.length} attempts.`));
    for(const call of data.tools){const card=text('article','','review-card');card.append(text('h4',call.name),text('p',`${savedTime(call.startedAt)} · ${call.resultSaved?'Output saved':'No output saved'}${call.finishedAt ? ` · finished ${savedTime(call.finishedAt)}` : ''}`,'review-meta'),uiButton('Open input and saved output',()=>openSavedRecord('tool',call.id,0,[],id)));tools.append(card);}
    const decisions=reviewSection(parent,`Recorded decisions (${data.totals.decisions})`);
    if(data.totals.decisions>data.decisions.length)decisions.append(text('p',`Showing the latest ${data.decisions.length} decisions.`));
    if(!data.decisions.length)decisions.append(text('p','No journal decisions linked to this request. Candidate assessments can be found in the review tool’s saved output.'));
    for(const d of data.decisions){const card=text('article','','review-card');card.append(text('h4',`${d.symbol || 'Portfolio'} · ${d.kind} · ${d.orderStatus || 'Recorded decision'}`),text('p',savedTime(d.at),'review-meta'),text('p',d.rationale),decisionLink(d.id));evidenceLinks(card,d.observationIds,'Saved observations',id);decisions.append(card);}
    const actions=reviewSection(parent,`Orders (${data.orders.length})`);
    if(!data.orders.length)actions.append(text('p','No orders linked to this request.'));
    for(const a of data.orders){const card=text('article','','review-card');card.append(text('h4',`${a.symbol} · ${a.kind} · ${a.status}`));orderDetails(card,a,true);card.append(decisionLink(a.id));actions.append(card);}
    if(data.transitions?.length){const history=document.createElement('details');history.append(text('summary',`Order progress history (${data.totals.transitions})`));if(data.totals.transitions>data.transitions.length)history.append(text('p',`Showing the latest ${data.transitions.length} transitions.`));for(const event of data.transitions)history.append(text('p',`${savedTime(event.at)} · ${event.symbol} · ${event.transition} · ${event.orderId}`));actions.append(history);}
    const fills=reviewSection(parent,`Confirmed broker fills (${data.totals.fills})`);
    if(data.totals.fills>data.fills.length)fills.append(text('p',`Showing the latest ${data.fills.length} fills.`));
    if(!data.fills.length)fills.append(text('p','No confirmed fills linked to this request’s orders.'));
    for(const f of data.fills)fills.append(historyFacts([['Symbol / side',`${f.symbol} / ${f.side}`],['Executed',savedTime(f.at)],['Shares',historyNumber(f.qty)],['Price',historyPrice(f.price)],['Broker order',f.brokerOrderId],['Execution ID',f.execId]]));
    if(data.children.length){const children=reviewSection(parent,'Related agent requests');for(const child of data.children)children.append(uiButton(`${child.role} · ${taskProgress(child.status)} · ${child.text}`,()=>openAgentTask(child.id)));}
    parent.append(uiButton('Refresh saved request trail',()=>openAgentTask(id),''));
  }catch(error){if(token===inspectorLoad)parent.replaceChildren(text('p',`Request trail unavailable: ${error.message}`));}
}
$('close-position-review').onclick=()=>$('position-review-dialog').close();
$('position-review-dialog').onclose=()=>{reviewLoad++;tickerChart.request++;};
$('refresh-position-review').onclick=()=>{void loadTickerMetrics(reviewSymbol);openPositionReview(reviewSymbol,true);};
$('close-record-inspector').onclick=()=>$('record-inspector').close();
$('record-inspector').onclose=()=>{inspectorLoad++;};
$('ask-position-review').onclick=async()=>{
  if(reviewSubmitting || !reviewSymbol)return;
  const symbol=reviewSymbol;reviewSubmitting=true;$('ask-position-review').disabled=true;
  $('position-review-task').textContent='Starting research…';
  try {
    const result=await api(`positions/${encodeURIComponent(symbol)}/review`,{});
    if(reviewSymbol===symbol){$('position-review-task').replaceChildren(text('span',`${taskProgress(result.status)} · research runs alongside trading, even while trading is paused; it places no orders. `),uiButton('Follow request',()=>openAgentTask(result.requestId)));}
  }catch(error){if(reviewSymbol===symbol)$('position-review-task').textContent=`Could not start research: ${error.message}`;}
  finally{reviewSubmitting=false;$('ask-position-review').disabled=reviewLoading;}
};

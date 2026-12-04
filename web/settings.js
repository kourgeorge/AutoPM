'use strict';
// The settings page: allowed symbols, AI budget and connection, retention, strategy, theme and prompts.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
let allowedSymbols = [];
const symbolInput = $('symbol-input');
function symbolFeedback(message = '', invalid = false) {
  $('symbol-feedback').textContent = message;
  $('symbol-feedback').classList.toggle('down',invalid);
  symbolInput.setAttribute('aria-invalid',String(invalid));
}
function renderAllowedSymbols() {
  $('allowed-symbols').replaceChildren(...allowedSymbols.map((symbol,index) => {
    const tag = text('li','','symbol-tag'), remove = text('button','×');
    remove.type = 'button';remove.setAttribute('aria-label',`Remove ${symbol}`);remove.title = `Remove ${symbol}`;
    remove.onclick = () => {
      allowedSymbols = allowedSymbols.filter(value => value !== symbol);
      renderAllowedSymbols();symbolFeedback(`${symbol} removed.`);$('settings-state').textContent = 'Unsaved changes';
      const buttons = $('allowed-symbols').querySelectorAll('button');
      (buttons[Math.min(index,buttons.length-1)] || symbolInput).focus();
    };
    tag.append(text('span',symbol),remove);return tag;
  }));
  if (!allowedSymbols.length) $('allowed-symbols').append(text('li','No symbols added yet.','symbol-empty'));
  $('symbol-count').textContent = `${allowedSymbols.length} symbol${allowedSymbols.length === 1 ? '' : 's'}`;
}
function addAllowedSymbols() {
  const candidates = [...new Set(symbolInput.value.trim().toUpperCase().split(/[\s,]+/).filter(Boolean))];
  if (!candidates.length) { symbolInput.focus();return false; }
  const invalid = candidates.filter(symbol => !/^[A-Z.\-]{1,10}$/.test(symbol));
  if (invalid.length) {
    symbolFeedback(`Invalid symbol: ${invalid.join(', ')}. Use up to 10 letters, dots or hyphens.`,true);symbolInput.focus();return false;
  }
  const additions = candidates.filter(symbol => !allowedSymbols.includes(symbol));
  if (allowedSymbols.length + additions.length > 100) {
    symbolFeedback('The list can contain up to 100 symbols.',true);symbolInput.focus();return false;
  }
  allowedSymbols.push(...additions);symbolInput.value = '';renderAllowedSymbols();
  symbolFeedback(additions.length ? `${additions.join(', ')} added.` : 'Those symbols are already in the list.');
  if (additions.length) $('settings-state').textContent = 'Unsaved changes';
  symbolInput.focus();return true;
}
$('add-symbol').onclick = addAllowedSymbols;
symbolInput.oninput = () => symbolFeedback();
symbolInput.onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault();addAllowedSymbols(); }
};
/** Plain-English AI budget warnings for the health panel: plan limit, token budget (80% / 100%), call cap. */
function aiBudgetWarnings(b) {
  if (!b) return [];
  const out = [], at = iso => new Date(iso).toLocaleString([], {dateStyle:'medium',timeStyle:'short'});
  if (b.planLimit) out.push(`AI plan limit reached, resets at ${at(b.planLimit.resetsAt)}. AI calls are paused until then; broker protection continues.`);
  if (b.tokenBudgetReached) out.push(`Daily AI token budget reached (${b.usage.inputTokens.toLocaleString()} of ${b.tokenLimit.toLocaleString()} input tokens). The trader stops until ${at(b.resetsAt)}; broker protection continues.`);
  else if (b.tokenWarning) out.push(`AI token use is at ${Math.floor(b.tokenUsedPct)}% of today's budget (${b.usage.inputTokens.toLocaleString()} of ${b.tokenLimit.toLocaleString()} input tokens). At 100% the trader stops; broker protection continues.`);
  if (b.remaining === 0) out.push('Daily AI call cap reached. The trader stops until the counter restarts; broker protection continues.');
  return out;
}
function renderAiBudgetPill(b) {
  const el = $('ai-budget-warning'), warnings = aiBudgetWarnings(b);
  el.hidden = !warnings.length;
  el.classList.toggle('stop', !!(b?.planLimit || b?.tokenBudgetReached || b?.remaining === 0));
  el.textContent = !b || !warnings.length ? '' : b.planLimit ? 'AI plan limit reached'
    : b.tokenBudgetReached ? 'AI token budget used up' : b.remaining === 0 ? 'AI call cap reached' : `AI tokens ${Math.floor(b.tokenUsedPct)}% used`;
  el.title = warnings.join('\n');
}
function renderAiBudget(budget) {
  if (!budget) return;
  const {settings,usage,remaining,assistantLimit,researchLimit,resetsAt} = budget, limit = settings.maxRequestsPerDay;
  $('ai-limit-status').textContent = limit === null ? 'Unlimited' : remaining === 0 ? 'Daily cap reached' : `${limit.toLocaleString()} calls / day`;
  $('ai-usage-calls').textContent = usage.requests.toLocaleString();
  $('ai-usage-remaining').textContent = remaining === null ? 'Unlimited' : remaining.toLocaleString();
  $('ai-usage-tokens').textContent = `${usage.inputTokens.toLocaleString()} / ${usage.outputTokens.toLocaleString()}${budget.tokenLimit == null ? '' : ` (${budget.tokenUsedPct}% of ${budget.tokenLimit.toLocaleString()} input)`}`;
  $('ai-usage-reset').textContent = `Usage day: ${usage.day} (UTC). Counter restarts ${new Date(resetsAt).toLocaleString([], {dateStyle:'medium',timeStyle:'short'})} (your local time), at midnight UTC.`;
  $('ai-assistant-allowance').textContent = limit === null
    ? 'No daily call cap applies to the trader, chat or research.'
    : `Chat can use up to ${assistantLimit.toLocaleString()} calls per day (40% of the cap) and stock research up to ${(researchLimit ?? 1).toLocaleString()} (30%), each rounded down with a minimum of 1. The trader can use the whole cap. Broker protection continues if the cap is reached.`;
}
function syncAiLimitField() {
  const f = $('ai-settings-form').elements, limited = f.limitMode.value === 'limited';
  $('ai-daily-limit-field').hidden = !limited;
  f.maxRequestsPerDay.disabled = !limited || aiSettingsSaving || !aiSettingsLoaded;
  f.maxRequestsPerDay.required = limited;
}
function fillAiSettings(budget) {
  const f = $('ai-settings-form').elements, limit = budget.settings.maxRequestsPerDay;
  f.limitMode.value = limit === null ? 'unlimited' : 'limited';
  f.maxRequestsPerDay.value = limit === null ? '' : String(limit);
  f.maxInputTokensPerDay.value = budget.settings.maxInputTokensPerDay == null ? '' : String(budget.settings.maxInputTokensPerDay);
  aiSettingsLoaded = true;
  syncAiLimitField();
  renderAiBudget(budget);
  $('ai-settings-state').textContent = 'Saved';
}
async function loadAiSettings() {
  if (aiSettingsSaving) return;
  $('ai-settings-form').elements.limitMode.disabled = true;
  $('save-ai-settings').disabled = true;
  try { fillAiSettings(await api('settings/ai')); }
  finally {
    $('ai-settings-form').elements.limitMode.disabled = !aiSettingsLoaded;
    $('save-ai-settings').disabled = !aiSettingsLoaded;
    syncAiLimitField();
  }
}
$('ai-settings-form').elements.limitMode.onchange = () => {
  const f = $('ai-settings-form').elements;
  if (f.limitMode.value === 'limited' && !f.maxRequestsPerDay.value) f.maxRequestsPerDay.value = '300';
  syncAiLimitField();
  $('ai-settings-state').textContent = 'Unsaved changes';
};
$('ai-settings-form').oninput = () => { $('ai-settings-state').textContent = 'Unsaved changes'; };
$('reload-ai-settings').onclick = attempt(loadAiSettings);
$('ai-settings-form').onsubmit = attempt(async () => {
  if (!aiSettingsLoaded || aiSettingsSaving) return;
  const f = $('ai-settings-form').elements;
  const limit = f.limitMode.value === 'unlimited' ? null : Number(f.maxRequestsPerDay.value);
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 5000)) throw new Error('Choose unlimited or a whole number from 1 to 5000 calls per day.');
  const tokens = f.maxInputTokensPerDay.value.trim() === '' ? null : Number(f.maxInputTokensPerDay.value);
  if (tokens !== null && (!Number.isInteger(tokens) || tokens < 1000 || tokens > 1e9)) throw new Error('Leave the token limit empty for unlimited, or choose a whole number from 1,000 to 1,000,000,000.');
  aiSettingsSaving = true;
  f.limitMode.disabled = true;
  $('save-ai-settings').disabled = true;
  syncAiLimitField();
  $('ai-settings-state').textContent = 'Saving…';
  try {
    fillAiSettings(await api('settings/ai', {maxRequestsPerDay:limit, maxInputTokensPerDay:tokens}));
    notice('AI settings saved and applied immediately.', true);
  } catch (error) { $('ai-settings-state').textContent = 'Could not save'; throw error; }
  finally {
    aiSettingsSaving = false;
    f.limitMode.disabled = false;
    $('save-ai-settings').disabled = false;
    syncAiLimitField();
  }
});
function fillRetention(settings) {
  const f = $('retention-form').elements;
  f.snapshotDays.value = String(settings.snapshotDays);
  f.receiptDays.value = String(settings.receiptDays);
  for (const el of [f.snapshotDays, f.receiptDays, $('save-retention')]) el.disabled = false;
  $('retention-state').textContent = 'Saved';
}
async function loadRetention() { fillRetention(await api('settings/retention')); }
$('retention-form').oninput = () => { $('retention-state').textContent = 'Unsaved changes'; };
$('retention-form').onsubmit = attempt(async () => {
  const f = $('retention-form').elements;
  const snapshotDays = Number(f.snapshotDays.value), receiptDays = Number(f.receiptDays.value);
  if (!Number.isInteger(snapshotDays) || snapshotDays < 1 || snapshotDays > 365) throw new Error('Keep snapshot files for a whole number of days from 1 to 365.');
  if (!Number.isInteger(receiptDays) || receiptDays < 7 || receiptDays > 3650) throw new Error('Keep tool-call receipts for a whole number of days from 7 to 3650.');
  $('retention-state').textContent = 'Saving…';
  try { fillRetention(await api('settings/retention', {snapshotDays, receiptDays})); notice('Cleanup settings saved. They apply from the next daily cleanup.', true); }
  catch (error) { $('retention-state').textContent = 'Could not save'; throw error; }
});
// Each Settings panel folds away by its title; which ones are folded is remembered per browser.
(() => {
  const key = 'autotrade.collapsedSettings';
  let collapsed = [];
  try { collapsed = JSON.parse(localStorage.getItem(key) || '[]'); } catch {}
  for (const section of document.querySelectorAll('#view-strategy > section.panel')) {
    const heading = section.querySelector(':scope > .pane-title h2');
    if (!heading || !section.id) continue;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'collapse-toggle';
    toggle.append(...heading.childNodes);
    heading.append(toggle);
    const set = open => {
      section.classList.toggle('collapsed', !open);
      toggle.setAttribute('aria-expanded', String(open));
    };
    set(!collapsed.includes(section.id));
    toggle.onclick = () => {
      set(section.classList.contains('collapsed'));
      collapsed = [...document.querySelectorAll('#view-strategy > section.panel.collapsed')].map(s => s.id);
      try { localStorage.setItem(key, JSON.stringify(collapsed)); } catch {}
    };
  }
})();
let aiConnectionLoaded = false;
function fillAiConnection(c) {
  const f = $('ai-connection-form').elements;
  $('ai-connection-server').textContent = c.server ?? 'Not set';
  $('ai-connection-provider').textContent = c.provider;
  $('ai-connection-key').textContent = c.keyHint;
  $('ai-connection-badge').textContent = c.model;
  f.model.value = c.model;
  f.apiKey.value = '';
  f.reasoningEffort.replaceChildren(...(c.reasoningEfforts ?? ['none']).map(v => new Option(v, v)));
  f.reasoningEffort.value = c.reasoningEffort ?? 'none';
  f.reasoningEffort.dataset.loaded = f.reasoningEffort.value;
  const from = source => source === 'settings' ? 'saved here' : 'from .env';
  $('ai-connection-source').textContent = `Model ${from(c.modelSource)}${c.modelSource === 'settings' ? ` (.env says ${c.envModel})` : ''}; key ${from(c.keySource)}; reasoning effort ${c.reasoningEffort ?? 'none'} ${from(c.reasoningEffortSource)} (OpenAI-style servers only).`;
  $('reset-ai-connection').hidden = c.modelSource === 'env' && c.keySource === 'env' && c.reasoningEffortSource !== 'settings';
  aiConnectionLoaded = true;
  $('ai-connection-state').textContent = 'Saved';
}
function setAiConnectionBusy(busy) {
  const f = $('ai-connection-form').elements;
  f.model.disabled = f.apiKey.disabled = f.reasoningEffort.disabled = busy || !aiConnectionLoaded;
  $('save-ai-connection').disabled = $('reset-ai-connection').disabled = busy || !aiConnectionLoaded;
}
async function loadAiConnection() {
  setAiConnectionBusy(true);
  try { fillAiConnection(await api('settings/ai-connection')); }
  finally { setAiConnectionBusy(false); }
}
async function saveAiConnection(change, message) {
  setAiConnectionBusy(true);
  $('ai-connection-state').textContent = 'Saving…';
  try {
    fillAiConnection(await api('settings/ai-connection', change));
    notice(message, true);
  } catch (error) { $('ai-connection-state').textContent = 'Could not save'; throw error; }
  finally { setAiConnectionBusy(false); }
}
$('ai-connection-form').oninput = () => { $('ai-connection-state').textContent = 'Unsaved changes'; };
$('ai-connection-form').onsubmit = attempt(async () => {
  if (!aiConnectionLoaded) return;
  const f = $('ai-connection-form').elements, model = f.model.value.trim(), apiKey = f.apiKey.value.trim();
  if (!model) throw new Error('Enter a model name.');
  // Only save the effort when it was changed, so an untouched .env value stays the .env value.
  const effort = f.reasoningEffort.value, effortChanged = effort !== f.reasoningEffort.dataset.loaded;
  await saveAiConnection({model, ...(effortChanged ? {reasoningEffort: effort} : {}), ...(apiKey ? {apiKey} : {})}, 'AI model saved. It applies from the next AI call.');
});
$('reset-ai-connection').onclick = attempt(async () => {
  if (!confirm('Forget the model, key and reasoning effort saved here and go back to the .env values?')) return;
  await saveAiConnection({model:null, apiKey:null, reasoningEffort:null}, 'Back to the .env model, key and effort.');
});
async function loadStrategy() {
  strategy=await api('strategy');const f=$('settings').elements,p=strategy.policy;
  allowedSymbols = [...p.strategy.watchlist];symbolInput.value = '';symbolFeedback();renderAllowedSymbols();
  fillRiskFields(p.risk);
  updateRiskSummary();
  for(const key of ['entry','exit','stopAdjust','targetAdjust'])f[key].value=p.automation.level[key];
  f.playbook.value=strategy.playbook;$('revision').textContent=`Revision ${p.version} · ${strategy.hash.slice(0,12)}`;$('settings-state').textContent='Saved';
}
function setTheme(theme) {
  document.documentElement.dataset.theme=theme;
  const light=theme==='light';
  $('theme-toggle').setAttribute('aria-label',light?'Switch to dark theme':'Switch to light theme');
  $('theme-toggle').querySelector('span').textContent=light?'Dark appearance':'Light appearance';
  document.querySelector('meta[name="theme-color"]').content=light?'#f4f5ef':'#101310';
}
try { setTheme(localStorage.getItem('autotrade.theme')==='light'?'light':'dark'); } catch { setTheme('dark'); }
$('theme-toggle').onclick=()=>{
  const theme=document.documentElement.dataset.theme==='light'?'dark':'light';setTheme(theme);
  try { localStorage.setItem('autotrade.theme',theme); } catch {}
};
const TEXT_SIZES=[0.9,1,1.1,1.25,1.4,1.6],DEFAULT_TEXT_SIZE=1.1;
function setTextSize(size) {
  const value=TEXT_SIZES.includes(size)?size:DEFAULT_TEXT_SIZE;
  document.documentElement.style.setProperty('--text-zoom',String(value));
  $('text-size-value').textContent=`${Math.round(value*100)}%`;
  $('text-smaller').disabled=value===TEXT_SIZES[0];
  $('text-larger').disabled=value===TEXT_SIZES[TEXT_SIZES.length-1];
  return value;
}
try { setTextSize(Number(localStorage.getItem('autotrade.textSize'))||DEFAULT_TEXT_SIZE); } catch { setTextSize(DEFAULT_TEXT_SIZE); }
function stepTextSize(step) {
  const current=TEXT_SIZES.indexOf(Number(document.documentElement.style.getPropertyValue('--text-zoom'))||DEFAULT_TEXT_SIZE);
  const value=setTextSize(TEXT_SIZES[Math.min(TEXT_SIZES.length-1,Math.max(0,current+step))]);
  try { localStorage.setItem('autotrade.textSize',String(value)); } catch {}
}
$('text-smaller').onclick=()=>stepTextSize(-1);
$('text-larger').onclick=()=>stepTextSize(1);
function fillRiskFields(risk) {
  const f=$('settings').elements;
  for(const [key,value] of Object.entries(risk))if(f[key])f[key].value=value==null?'':riskFractions.includes(key)?Number((value*100).toFixed(4)):value;
}
function readRiskFields() {
  const f=$('settings').elements, risk={...strategy.policy.risk};
  for(const key of riskNumbers)risk[key]=Number(f[key].value);
  for(const key of riskFractions)risk[key]=Number(f[key].value)/100;
  for(const key of riskOptional)risk[key]=f[key].value===''?null:Number(f[key].value);
  return risk;
}
function updateRiskSummary(keepCustom=false) {
  const f=$('settings').elements,risk=readRiskFields();
  if(!keepCustom)f.riskProfile.value=Object.entries(strategy.riskProfiles).find(([,values])=>Object.entries(values).every(([key,value])=>risk[key]===value))?.[0]||'custom';
  const parts=[];
  if(risk.riskPerTradePct!=null)parts.push(`Budget ${risk.riskPerTradePct}% of equity at the stop per trade`);
  if(risk.targetVolatilityPct!=null)parts.push(`aim for portfolio volatility up to ${risk.targetVolatilityPct}% per year`);
  if(risk.minRewardRisk!=null)parts.push(`require at least ${risk.minRewardRisk}:1 planned reward:risk`);
  if(risk.targetInvestedPct!=null)parts.push(`aim to keep ${risk.targetInvestedPct}% of equity invested${risk.minInvestedPct!=null?`, and explain any shortfall below ${risk.minInvestedPct}%`:''}`);
  if(risk.maxEntriesPerDay!=null)parts.push(`open at most ${risk.maxEntriesPerDay} new position${risk.maxEntriesPerDay===1?'':'s'} a day`);
  if(risk.lossCooldownHours!=null)parts.push(`wait ${risk.lossCooldownHours} hours before buying a stock again after a loss on it`);
  if(risk.trailingStopAtrMult!=null)parts.push(`raise stops automatically to ${risk.trailingStopAtrMult} ATR below the high since entry`);
  $('risk-summary').textContent=parts.length?parts.join('; ')+'.':'These optional risk controls are not configured. Choose a preset or enter your own values.';
}
$('settings').elements.riskProfile.onchange=()=>{
  const selected=$('settings').elements.riskProfile.value;
  if(strategy.riskProfiles[selected]){
    const values={...strategy.riskProfiles[selected]},ceilings=strategy.policy.immutable;
    for(const key of riskFractions)values[key]=Math.min(values[key],ceilings[key+'Ceiling']);
    fillRiskFields(values);
  }
  updateRiskSummary(selected==='custom');$('settings-state').textContent='Unsaved changes';
};
$('reload-strategy').onclick=attempt(loadStrategy);
let agentPrompts=null,shownPrompt='trader';
function showPrompt(){
  for(const b of document.querySelectorAll('[data-prompt]'))b.setAttribute('aria-pressed',String(b.dataset.prompt===shownPrompt));
  const p=agentPrompts?.[shownPrompt];
  $('prompt-text').value=!p?'Loading…':p.error?`Could not build this prompt: ${p.error}`:p.text;
  $('prompt-size').textContent=p?.text?`${p.text.split('\n').length} lines · ${p.text.length.toLocaleString()} characters`:'';
}
async function loadPrompts(){agentPrompts=await api('settings/prompts');showPrompt();}
for(const b of document.querySelectorAll('[data-prompt]'))b.onclick=()=>{shownPrompt=b.dataset.prompt;showPrompt();};
$('reload-prompts').onclick=attempt(loadPrompts);
$('settings').oninput=event=>{$('settings-state').textContent='Unsaved changes';if([...riskNumbers,...riskFractions,...riskOptional].includes(event.target.name))updateRiskSummary();};
$('settings').onsubmit=attempt(async()=>{
  if (symbolInput.value.trim() && !addAllowedSymbols()) return;
  if (!allowedSymbols.length) { symbolFeedback('Add at least one allowed symbol before saving.',true);symbolInput.focus();return; }
  const f=$('settings').elements,p=structuredClone(strategy.policy),changes=[];
  p.strategy.watchlist=[...allowedSymbols];
  p.risk=readRiskFields();
  for(const key of ['entry','exit','stopAdjust','targetAdjust'])p.automation.level[key]=f[key].value;
  const formatRisk=(key,value)=>value==null?'Not configured':riskFractions.includes(key)?`${Number((value*100).toFixed(4))}%`:key==='lossCooldownHours'?`${value} hours`:key==='trailingStopAtrMult'?`${value} ATR`:key==='maxEntriesPerDay'?value:[...riskOptional.filter(k=>k!=='minRewardRisk'),'maxSingleWeightPct','maxSectorWeightPct'].includes(key)?`${value}%`:key==='minRewardRisk'?`${value}:1`:value;
  for(const [key,value] of Object.entries(p.risk))if(value!==strategy.policy.risk[key])changes.push(`${riskLabels[key]||key}: ${formatRisk(key,strategy.policy.risk[key])} → ${formatRisk(key,value)}`);
  if(JSON.stringify(p.strategy.watchlist)!==JSON.stringify(strategy.policy.strategy.watchlist))changes.push('Allowed symbols: '+p.strategy.watchlist.join(', '));
  for(const key of ['entry','exit','stopAdjust','targetAdjust'])if(p.automation.level[key]!==strategy.policy.automation.level[key])changes.push(`${key}: ${strategy.policy.automation.level[key]} → ${p.automation.level[key]}`);
  if(f.playbook.value!==strategy.playbook)changes.push('Your playbook changed.');
  if(!changes.length){notice('No changes to save.',true);return;}
  pendingStrategy={policy:p,playbook:f.playbook.value,expectedHash:strategy.hash};$('review-text').textContent=changes.join('\n');$('review').showModal();
});
$('review').onclose=attempt(async()=>{if($('review').returnValue!=='save')return;await api('strategy',pendingStrategy);await loadStrategy();loadPrompts().catch(()=>{});notice('Strategy saved. Older approved orders will require a fresh order.',true);});

$('pause').onclick=attempt(async()=>{await api('commands/'+(status.health.paused?'resume':'pause'),{});await refresh();});
$('message').onsubmit=attempt(async()=>{
  const value=messageInput.value;
  await sendMessage(value);
  if(messageInput.value===value){messageInput.value='';hideCommands();}
});
$('cancel-adopt').onclick=()=>$('adopt').close();
$('adopt-form').onsubmit=attempt(async()=>{const f=$('adopt-form').elements;await api(`positions/${encodeURIComponent(f.symbol.value)}/adopt`,{stop:Number(f.stop.value),...(f.target.value?{target:Number(f.target.value)}:{})});$('adopt').close();await refresh();});
$('protection').onsubmit=attempt(async()=>{const f=$('protection').elements;await api(`positions/${encodeURIComponent(f.symbol.value)}/confirm-protection`,{stopOrderId:f.stopOrderId.value,...(f.targetOrderId.value?{targetOrderId:f.targetOrderId.value}:{})});await refresh();});

/* Explicit disclosure of authorized saved evidence. Never initiates collection. */
(() => {
 const expanded=new Set();
 let generation=0,cached=null,pending=null,checked=0,opened=false;
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const stateNames={NOT_PERMITTED:'Not included in your access',EMERGENCY:'Urgent drop',NORMAL:'Passed current screen',LOW_VOLUME:'Below minimum volume',INSUFFICIENT:'Insufficient baseline',UNKNOWN:'Evidence unverified'};
 const reasonNames={OBSERVED_BEFORE_PERIOD_END:'Observed before the period ended — partial',OBSERVATION_TIME_UNKNOWN:'Observation time unknown',REPORT_NOT_CURRENT:'Report delayed',COLLECTION_STALE:'Collection delayed',ZERO_PENDING:'Pending: zero orders not confirmed by the source',DAY_MISSING_OR_INVALID:'Daily evidence missing or invalid',SEVEN_COMPLETE_BASELINE_DAYS_REQUIRED:'Seven complete baseline days unavailable',BASELINE_BELOW_4_5:'Below minimum trading volume',SOURCE_DISABLED:'Source not connected',DELIVEROO_EMERGENCY_DISABLED:'Deliveroo emergency alerts paused — daily values not yet verified',SOURCE_AMBIGUOUS:'Source identity needs review',DAILY_EVIDENCE_READ_FAILED:'Daily evidence could not be read',BASELINE_REVISED:'Baseline revision needs review',SOURCE_CHANGED_OR_REGRESSED:'Source changed',MONITOR_NOT_CURRENT:'Monitor delayed or unavailable',CURRENT_DAYS_MISSING:'Current period has missing days',PREVIOUS_DAYS_MISSING:'Previous period has missing days',PREVIOUS_REPORT_MISSING:'Previous report unavailable',REPORT_STALE:'Report period is old',PERIOD_INCOMPLETE:'Report period is not finished',EXITED_EMERGENCY_THRESHOLD:'Orders recovered above the emergency threshold'};
 const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dubai',dateStyle:'medium',timeStyle:'short'}).format(new Date(v))+' Dubai':'not available';
 const names={talabat:'Talabat',keeta:'Keeta',noon:'Noon',deliveroo:'Deliveroo'};
 const reasons={SALES_NOT_COLLECTED:'Sales are not collected for this platform.',DERIVED_FROM_DAILY:'Talabat weekly values are derived from daily rows; they are not an independent control total.',REPORT_UNAVAILABLE:'No unique saved weekly comparison.',REPORT_INELIGIBLE:'Weekly comparison is not eligible.',DAILY_AUDIT_UNAVAILABLE:'Current daily audit is unavailable.',PERIOD_UNVERIFIED:'Report periods are unverified.',DAILY_PERIOD_INCOMPLETE:'Daily evidence does not cover both exact weekly report periods.',DAILY_PERIOD_PROVISIONAL:'Some daily values in these periods are provisional, so the totals are not reconciled.',ACCOUNT_UNVERIFIED:'Daily and weekly account identity is not verified.',READY:'Both exact weekly periods reconciled.',DIFFERENCE:'Daily and weekly totals differ. Review collection times and revisions before diagnosing a fault.'};
 const num=v=>typeof v==='number'&&Number.isFinite(v)?new Intl.NumberFormat('en',{maximumFractionDigits:2}).format(v):'—';
 const priorDay=(day,offset)=>new Date(Date.parse(day+'T00:00:00Z')-offset*86400000).toISOString().slice(0,10);
 function recentGaps(rows,expectedDate){
  if(!expectedDate)return [];
  const from=priorDay(expectedDate,6),groups=new Map();
  for(const row of rows){
   const account=row.platform==='keeta'?(row.audit?.accountKey||null):null;
   const key=JSON.stringify([row.platform,account]);
   if(!groups.has(key))groups.set(key,{platform:row.platform,account,assessed:0,unverified:0,affected:0,sourceDays:0});
   const group=groups.get(key),a=row.audit;
   if(!a||a.from>from||a.to<expectedDate){group.unverified++;continue;}
   group.assessed++;
   const missing=new Set(a.missing.filter(day=>day>=from&&day<=expectedDate)).size;
   if(missing>=2){group.affected++;group.sourceDays+=missing;}
  }
  return [...groups.values()].sort((a,b)=>b.affected-a.affected||b.sourceDays-a.sourceDays||a.platform.localeCompare(b.platform)||(a.account||'').localeCompare(b.account||''));
 }
 function recurringCoverage(rows,expectedDate){
  const groups=recentGaps(rows,expectedDate);if(!groups.length)return '';
  return `<section class="dt-recurring" aria-labelledby="dtRecurringTitle"><h4 id="dtRecurringTitle">Repeated daily coverage gaps</h4><p><bdi>${esc(priorDay(expectedDate,6))} — ${esc(expectedDate)}</bdi> · At least two missing or invalid order days per source. Recent dates may still receive reports.</p><ul>${groups.map(g=>`<li><strong>${esc(names[g.platform]||g.platform)}${g.account?' · '+esc(g.account):g.platform==='keeta'?' · Account unverified':''}</strong><span>${g.assessed?`${g.affected} of ${g.assessed} checked sources with repeated gaps`:'Daily coverage unverified'}${g.sourceDays?` · ${g.sourceDays} missing source-days across affected sources`:''}${g.unverified?` · ${g.unverified} sources without a full audit window`:''}</span></li>`).join('')}</ul></section>`;
 }
 function capture(host){const panel=host?.querySelector('.dt-audit');if(!panel)return;opened=panel.open;for(const row of panel.querySelectorAll('[data-audit-key]')){if(row.open&&expanded.size<500)expanded.add(row.dataset.auditKey);else expanded.delete(row.dataset.auditKey);}}
 function content(data){
  const rows=[...(data.rows||[])].sort((a,b)=>score(b)-score(a)||a.name.localeCompare(b.name)||a.platform.localeCompare(b.platform));
  return `<p class="dt-audit-note">Saved daily monitor: <bdi>${esc(time(data.checkedAt))}</bdi>. Expected completed day: <bdi>${esc(data.expectedDate||'—')}</bdi>. ${data.state!=='READY'?'Current daily coverage is unverified. ':''}Missing days are not zero orders. Daily coverage and each report’s eligibility are independent checks.</p>${data.state==='READY'?recurringCoverage(rows,data.expectedDate):''}${rows.length?`<div class="dt-audit-list">${rows.map(r=>{
   const a=r.audit,complete=a?.weeks.filter(w=>w.orderDays===7&&w.salesDays===7).length;
   return `<details class="dt-audit-row" data-audit-key="${esc(r.key)}" ${expanded.has(r.key)?'open':''}><summary><span><strong>${esc(r.name)}</strong><small>${esc(names[r.platform]||r.platform)} · latest complete order day: <bdi>${esc(a?.latestComplete||'unverified')}</bdi></small></span><span>${r.reconciliation==='DIFFERENCE'?'Totals differ':!a?'Coverage unverified':a.provisional?.length?`${a.missing.length}/28 missing or invalid · ${a.provisional.length}/28 provisional`:a.missing.length?`${a.missing.length}/28 order days missing or invalid`:'28/28 order days available'}</span><span aria-hidden="true">+</span></summary><div class="dt-audit-detail"><p><strong>Emergency screen:</strong> ${esc(stateNames[r.emergencyState]||'Evidence unverified')}${r.emergencyReason?' · '+esc(reasonNames[r.emergencyReason]||'Evidence needs review'):''}</p><p><strong>Weekly comparison:</strong> ${r.comparisonEligible?'Eligible':'Unavailable / excluded'}${r.comparisonReason?' · '+esc(reasonNames[r.comparisonReason]||'Saved comparison evidence needs review'):''}</p>${a?`<p><strong>Daily history:</strong> ${complete}/4 full sales-and-order weeks, anchored to this source’s reporting day. This is a daily-history check, not proof of Lens trend eligibility.</p><p>Missing / invalid order days (<bdi>${esc(a.from)} — ${esc(a.to)}</bdi>): <bdi>${esc(a.missing.join(', ')||'none')}</bdi></p>${a.provisional?.length?`<p>Provisional order days (observed, not final; counted neither as complete nor as missing): <bdi>${esc(a.provisional.join(', '))}</bdi></p>`:''}<ul>${a.weeks.map(w=>`<li><bdi>${esc(w.from)} — ${esc(w.to)}</bdi> · orders ${w.orderDays}/7 · sales ${w.salesDays}/7 · ${num(w.orders)} orders · ${num(w.sales)} AED</li>`).join('')}</ul>`:'<p>Daily coverage is not available in this saved monitor. A future regular scan may update it; no extra collection is started here.</p>'}<p><strong>Reconciliation:</strong> ${esc(reasons[r.reconciliation]||'Unverified')}</p>${r.totals?.length?`<ul>${r.totals.map(t=>`<li><bdi>${esc(t.from)} — ${esc(t.to)}</bdi>: daily ${num(t.dailyOrders)} orders / ${num(t.dailySales)} AED; report ${num(t.reportOrders)} orders / ${num(t.reportSales)} AED. Difference ${num(t.ordersDifference)} orders / ${num(t.salesDifference)} AED.</li>`).join('')}</ul>`:''}</div></details>`;
  }).join('')}</div>`:`<p>${data.state==='READY'?'No authorized daily performance evidence is available in this scope.':'Saved daily coverage is not available yet. This does not establish missing branch data or normal trading.'}</p>`}`;
 }
 function score(r){return (r.reconciliation==='DIFFERENCE'?1000:0)+(!r.audit?500:0)+(['UNKNOWN','INSUFFICIENT'].includes(r.emergencyState)?100:0)+(r.audit?.missing.length||0);}
 function attach(host,read){
  if(!host||!globalThis.dashboardAuth?.can('overview.confidence'))return;
  const panel=host.querySelector('.dt-panel');if(!panel)return;
  const detail=document.createElement('details');detail.className='dt-audit';detail.open=opened;
  detail.innerHTML='<summary><strong>Branch coverage & report reconciliation</strong><span>Review saved evidence</span><span aria-hidden="true">+</span></summary><div class="dt-audit-content" aria-live="polite"></div>';panel.append(detail);
  const body=detail.querySelector('.dt-audit-content'),epoch=generation;
  async function load(force=false){
   if(cached&&!force)body.innerHTML=content(cached);else body.innerHTML='<p role="status">Reading saved coverage and weekly comparisons…</p>';
   if(!force&&cached&&Date.now()-checked<300000)return;
   if(!pending)pending=read('/api/dashboard/performance/latest?dataset=data-audit').then(data=>{if(epoch===generation){cached=data;checked=Date.now();}return data;}).finally(()=>{if(epoch===generation)pending=null;});
   try{const data=await pending;if(epoch===generation&&body.isConnected&&globalThis.dashboardAuth?.can('overview.confidence'))body.innerHTML=content(data);}
   catch{if(epoch!==generation||!body.isConnected)return;body.innerHTML='<p>Audit could not be read. Coverage remains unverified.</p><button type="button">Retry saved audit</button>';body.querySelector('button').onclick=()=>load(true);}
  }
  detail.ontoggle=()=>{opened=detail.open;if(opened)load();};if(opened)load();
 }
 document.addEventListener('toggle',event=>{const node=event.target;if(node?.isConnected&&node.matches?.('[data-audit-key]')){if(node.open&&expanded.size<500)expanded.add(node.dataset.auditKey);else expanded.delete(node.dataset.auditKey);}},true);
 document.addEventListener('rcc-auth-reset',()=>{generation++;cached=null;pending=null;checked=0;opened=false;expanded.clear();document.querySelectorAll('.dt-audit').forEach(el=>el.remove());});
 globalThis.RCCDataAudit={attach,capture,invalidate(){checked=0;}};
})();

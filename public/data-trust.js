/* Presentation of already authorized, loaded evidence. No fetching or report cache. */
(() => {
 const opened=new Set(),platformNames={talabat:'Talabat',keeta:'Keeta',noon:'Noon',deliveroo:'Deliveroo',careem:'Careem'};
 const finite=v=>typeof v==='number'&&Number.isFinite(v),number=v=>typeof v==='string'&&v.trim()!==''&&Number.isFinite(Number(v))?Number(v):finite(v)?v:null;
 const reasons={OBSERVED_BEFORE_PERIOD_END:['Observed before the period ended — partial','پیش از پایان دوره مشاهده شده؛ ناقص'],OBSERVATION_TIME_UNKNOWN:['Observation time unknown','زمان مشاهده نامعلوم است'],HISTORY_READ_TIMEOUT:['Saved history read timed out; retry the report','خواندن سابقه به پایان زمان مجاز رسید؛ دوباره گزارش را بارگذاری کن'],HISTORY_SOURCE_UNCONFIRMED:['Historical source identity is unverified','هویت منبع سابقه تأیید نشده است'],GROWTH_READ_FAILED:['Saved report could not be read; retry the report','گزارش ذخیره‌شده خوانده نشد؛ دوباره بارگذاری کن'],SOURCE_READ_FAILED:['Source report could not be read','گزارش منبع خوانده نشد'],CURRENT_DAYS_MISSING:['Current period has missing days','روزهای دورهٔ فعلی ناقص است'],PREVIOUS_DAYS_MISSING:['Previous period has missing days','روزهای دورهٔ قبل ناقص است'],PREVIOUS_REPORT_MISSING:['Previous report is missing','گزارش قبلی موجود نیست'],REPORT_STALE:['Report period is old','بازهٔ گزارش قدیمی است'],COLLECTION_TIME_UNAVAILABLE:['Collection time is unavailable for your branches','زمان جمع‌آوری برای شعب شما در دسترس نیست'],COLLECTION_STALE:['Collection is old or its time is unverified','زمان جمع‌آوری قدیمی یا تأییدنشده است'],PERIOD_INCOMPLETE:['Period is still in progress','دوره هنوز تمام نشده است'],PERIOD_NOT_COMPARABLE:['Periods cannot be compared','بازه‌ها قابل مقایسه نیستند'],SOURCE_AMBIGUOUS:['Source identity is ambiguous','هویت منبع مبهم است'],SALES_NOT_COLLECTED:['Sales are not collected for this source','فروش از این منبع جمع‌آوری نمی‌شود'],BRANCH_COMPARISON_UNAVAILABLE:['No saved branch comparison','مقایسهٔ ذخیره‌شدهٔ شعبه موجود نیست']};
 const reason=(code,fa)=>reasons[code]?.[fa?1:0]||(fa?'شواهد مقایسه کافی نیست':'Comparison evidence is insufficient');
 // These collectors save a snapshot only when it holds every store of their fixed list.
 const fixedScope=new Set(['noon','deliveroo']);
 // Talabat keeps a store's last row when a later run no longer returns it; its own observation time shows that.
 const missedRun=(row,result)=>row?.platform==='talabat'&&Date.parse(row.timestamp)<Date.parse(result?.syncTimestamp);
 // Keeta accounts run separately and the platform time is the oldest one; only a late row's own run makes its value old.
 const lateAccount=(row,result,health)=>row?.platform==='keeta'&&['DELAYED','STALE'].includes(health?.({...result,syncTimestamp:row.syncTimestamp}));
 const rated=r=>finite(r.rating)&&r.rating>0&&r.rating<=5;
 const sourceName=r=>globalThis.BranchLabels?.source(r.storeName||r.storeIdentityKey,r.platform,r.storeIdentityKey,r.timestamp)??r.storeName??r.storeIdentityKey;
 function ratingRows(response,health){
  return (response?.platforms||[]).map(p=>{
   const rows=(response.ratings||[]).filter(r=>r.platform===p.platform),known=rows.filter(rated).length;
   const dates=rows.map(r=>r.timestamp).filter(d=>typeof d==='string'&&Number.isFinite(Date.parse(d))).sort((a,b)=>Date.parse(a)-Date.parse(b));
   const groups={rated:[],unrated:[],old:[],absent:[]};
   for(const r of rows)groups[missedRun(r,p)?'absent':r.carriedForward===true||lateAccount(r,p,health)?'old':rated(r)?'rated':'unrated'].push(r);
   const list=items=>items.map(r=>({name:sourceName(r),observedAt:r.timestamp}));
   const state=health?health(p):null,gap=p.state!=='SUCCESS'||groups.unrated.length+groups.old.length+groups.absent.length>0,late=['ERROR','STALE','DELAYED','UNKNOWN'].includes(state);
   return {platform:p.platform,dataset:'ratings',state:p.state,health:state,observedAt:p.syncTimestamp,count:rows.length,usable:known,
    coverage:{rated:groups.rated.length,unrated:groups.unrated.length,old:groups.old.length,absent:groups.absent.length},
    sources:{unrated:list(groups.unrated),old:list(groups.old),absent:list(groups.absent)},oldest:dates[0],newest:dates.at(-1),gap,late,problem:gap||late};
  });
 }
 function comparisonRows(data){
  return (data?.platforms||[]).map(p=>{
   const rows=p.rows||[],sales=p.platform!=='deliveroo',comparable=r=>r.eligible===true&&[r.current?.sales,r.previous?.sales,r.current?.orders,r.previous?.orders].every(v=>finite(v)&&v>=0),usable=rows.filter(comparable).length;
   const gaps={};for(const r of rows)if(!comparable(r)&&!r.evidenceOnly){const code=r.reason||'METRICS_MISSING';gaps[code]=(gaps[code]||0)+1;}
   return {platform:p.platform,dataset:sales?'comparison':'service',state:p.state,observedAt:p.observedAt,period:p.period||rows[0]?.period,count:rows.length,usable:sales?usable:null,gaps,sourceReason:p.errorCode||null,
    problem:p.state!=='SUCCESS'||sales&&usable<rows.length,small:rows.filter(r=>r.eligible&&Math.min(r.current?.orders??Infinity,r.previous?.orders??Infinity)<20).length};
  });
 }
 function performanceRows(data,rows=data?.rows||[]){
  if(!data)return [];
  const weekly=data.period==='7d',fields=['Gross Sales','Successful Orders'];
  const complete=rows.filter(r=>r.present&&fields.every(k=>number(r.values?.[k])!==null)&&(!weekly||r.coverage&&r.coverage.presentDays===r.coverage.expectedDays&&fields.every(k=>r.coverage.metricDays[k]===r.coverage.expectedDays))).length;
  const days={},fieldDays={};for(const r of rows){const label=weekly?(r.coverage?`${r.coverage.presentDays}/${r.coverage.expectedDays}`:'unknown'):(r.present?'present':'missing');days[label]=(days[label]||0)+1;
   if(weekly)for(const field of fields){const counts=fieldDays[field]||(fieldDays[field]={}),c=r.coverage,key=c?`${c.metricDays[field]??0}/${c.expectedDays}`:'unknown';counts[key]=(counts[key]||0)+1;}
  }
  return [{platform:'talabat',dataset:weekly?'weekly':'daily',state:data.state,observedAt:data.receivedAt,period:weekly?{from:data.periodFrom,to:data.periodTo}:{from:data.reportDate,to:data.reportDate},count:rows.length,usable:complete,days,fieldDays,problem:data.state!=='SUCCESS'||complete<rows.length}];
 }
 function render(rows,{key='overview',language='en',scope='',unavailable=false}={}){
  if(!rows.length&&!unavailable)return '';
  const fa=language==='fa',t=(en,persian)=>fa?persian:en,esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),fmt=v=>new Intl.NumberFormat(fa?'fa-IR':'en-US').format(v);
  const time=v=>{if(typeof v!=='string'||!Number.isFinite(Date.parse(v))||Date.parse(v)>Date.now()+300000)return t('Time unavailable','زمان نامشخص');return new Intl.DateTimeFormat(fa?'fa-IR':'en-GB',{timeZone:'Asia/Dubai',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));};
  const datasets={ratings:t('Ratings','ریتینگ'),comparison:t('Sales comparison','مقایسهٔ فروش'),service:t('Service report','گزارش سرویس'),weekly:t('Weekly sales & orders','فروش و سفارش هفتگی'),daily:t('Daily sales & orders','فروش و سفارش روزانه')};
  const states={SUCCESS:t('Saved','ذخیره‌شده'),ERROR:t('Read failed','خواندن ناموفق'),EMPTY:t('No saved data','دادهٔ ذخیره‌شده موجود نیست'),DISABLED:t('Not connected','متصل نیست')};
  const healthNames={LIVE:t('Within freshness window','در محدودهٔ تازگی'),DELAYED:t('Delayed','با تأخیر'),STALE:t('Old','قدیمی'),UNKNOWN:t('Freshness unverified','تازگی تأیید نشده'),ERROR:t('Source needs attention','منبع نیازمند بررسی'),EMPTY:t('No observation','بدون مشاهده')};
  const categories={rated:t('Rated in latest run','دارای امتیاز در آخرین اجرا'),unrated:t('Checked, no rating','بررسی‌شده بدون امتیاز'),old:t('Older observation','مشاهدهٔ قدیمی'),absent:t('Not in latest run','غایب از آخرین اجرا')};
  // A ratio is shown only where the collector's own rule proves the denominator.
  const coverage=r=>[...Object.entries(r.coverage).filter(([key,n])=>key==='rated'||n).map(([key,n])=>`${categories[key]}: ${fmt(n)}`),...(fixedScope.has(r.platform)?[`${t('Complete snapshot, authorized stores','snapshot کامل، فروشگاه‌های مجاز')}: ${fmt(r.count)}`]:[])].join(' · ');
  const limits={talabat:t('Only stores with a saved rating can be checked; a store never saved cannot be detected, so no complete-coverage ratio is shown. A store not in the latest run keeps its last saved value.','فقط فروشگاه‌هایی که امتیاز ذخیره‌شده دارند بررسی می‌شوند؛ فروشگاهی که هرگز ذخیره نشده قابل تشخیص نیست، بنابراین نسبت پوشش کامل نمایش داده نمی‌شود. فروشگاه غایب آخرین مقدار ذخیره‌شده را نگه می‌دارد.'),
   keeta:t('Only what each account’s latest run returned is listed; a store missing from that run cannot be detected here, so no complete-coverage ratio is shown.','فقط خروجی آخرین اجرای هر حساب نمایش داده می‌شود؛ فروشگاهی که در آن اجرا نباشد اینجا قابل تشخیص نیست، بنابراین نسبت پوشش کامل نمایش داده نمی‌شود.'),
   fixed:t('A snapshot is accepted only with every store in the collector’s fixed list. This covers your authorized operating stores in that list, not every business branch.','snapshot فقط با وجود همهٔ فروشگاه‌های فهرست ثابت کالکتور پذیرفته می‌شود. این شامل فروشگاه‌های فعال و مجاز شما در همان فهرست است، نه همهٔ شعب کسب‌وکار.')};
  const coverageDetail=r=>{
   if(r.state!=='SUCCESS'||!r.count)return `<p>${esc(r.state==='SUCCESS'?count(r):states[r.state]||t('State unverified','وضعیت تأیید نشده'))}</p>`;
   const absent=r.platform==='keeta'?t('Cannot be detected','قابل تشخیص نیست'):fmt(r.coverage.absent);
   return `<dl class="dt-coverage">${Object.entries(categories).map(([key,label])=>`<div><dt>${label}</dt><dd>${key==='absent'?esc(absent):fmt(r.coverage[key])}</dd></div>`).join('')}</dl>${Object.entries(r.sources).filter(([,items])=>items.length).map(([key,items])=>`<h5>${categories[key]}</h5><ul class="dt-stores">${items.map(item=>`<li><bdi>${esc(item.name)}</bdi> <small>${t('last observed','آخرین مشاهده')} ${esc(time(item.observedAt))}</small></li>`).join('')}</ul>`).join('')}<p>${limits[fixedScope.has(r.platform)?'fixed':r.platform]||''}</p>`;
  };
  const count=r=>!r.count?t('No rows in this scope','بدون ردیف در این محدوده'):r.dataset==='ratings'?coverage(r):r.dataset==='service'?`${fmt(r.count)} ${t('reported branches · sales not collected','شعبهٔ گزارش‌شده · فروش جمع‌آوری نمی‌شود')}`:`${fmt(r.usable)}/${fmt(r.count)} ${r.dataset==='comparison'?t('comparable','قابل مقایسه'):t('complete for sales & orders','کامل برای فروش و سفارش')}`;
  const groups=new Map();for(const row of rows){if(!platformNames[row.platform])continue;if(!groups.has(row.platform))groups.set(row.platform,[]);groups.get(row.platform).push(row);}
  return `<section class="dt-panel" dir="${fa?'rtl':'ltr'}" aria-label="${t('Data confidence','اعتبار داده')}"><header><div><span class="dt-eyebrow">${t('EVIDENCE CHECK','اعتبار شواهد')}</span><h3>${t('Data confidence','اعتبار داده')}</h3></div><p>${esc(scope||t('Already loaded reports · each dataset has its own date','گزارش‌های بارگذاری‌شده · هر مجموعه تاریخ مستقل دارد'))}</p></header>${unavailable?`<p class="dt-warning" role="status">${t('A comparison read failed. Available evidence remains below; coverage is not confirmed.','خواندن مقایسه ناموفق بود؛ شواهد موجود در پایین نمایش داده می‌شوند و پوشش تأیید نمی‌شود.')}</p>`:''}${[...groups].map(([platform,items])=>{
   const id=key+':'+platform;
   return `<details class="dt-source" data-trust-key="${esc(id)}" ${opened.has(id)?'open':''}><summary id="dt-${esc(id)}"><span class="dt-identity"><img src="/platforms/${platform}-icon.png" alt="" width="20" height="20"><strong>${platformNames[platform]}</strong></span><span class="dt-lines">${items.map(r=>`<span class="${(r.dataset==='ratings'?r.gap:r.problem)?'dt-attention':''}"><b>${datasets[r.dataset]}</b> · ${esc(r.state==='SUCCESS'?count(r):states[r.state]||t('State unverified','وضعیت تأیید نشده'))}</span>${r.health?`<span class="${r.late?'dt-attention':''}"><b>${t('Freshness','تازگی')}</b> · ${esc(healthNames[r.health]||healthNames.UNKNOWN)}</span>`:''}`).join('')}</span><span class="dt-expand" aria-hidden="true">+</span></summary><div class="dt-detail">${items.map(r=>`<article><h4>${datasets[r.dataset]}</h4><dl><div><dt>${t('Saved / observed','ذخیره / مشاهده')}</dt><dd>${esc(time(r.observedAt))} ${t('Dubai','دبی')}</dd></div>${r.period?`<div><dt>${t('Source period','بازهٔ منبع')}</dt><dd><bdi>${esc(r.period.from||'—')} — ${esc(r.period.to||'—')}</bdi>${r.period.previousFrom?`<br><small>${t('Compared with','مقایسه با')} <bdi>${esc(r.period.previousFrom)} — ${esc(r.period.previousTo)}</bdi></small>`:''}</dd></div>`:''}${r.oldest?`<div><dt>${t('Rating observation range','بازهٔ زمانی امتیازها')}</dt><dd>${esc(time(r.oldest))} — ${esc(time(r.newest))}</dd></div>`:''}</dl>${r.dataset==='ratings'?coverageDetail(r):`<p>${esc(count(r))}</p>`}${r.sourceReason?`<p class="dt-attention">${t('Source read','خواندن منبع')}: ${esc(reason(r.sourceReason,fa))}</p>`:''}${r.fieldDays?Object.entries(r.fieldDays).map(([field,counts])=>`<p>${field==='Gross Sales'?t('Sales days','روزهای فروش'):t('Order days','روزهای سفارش')}: ${Object.entries(counts).map(([label,n])=>`${fmt(n)} × ${label==='unknown'?t('unknown','نامشخص'):esc(label)}`).join(' · ')}</p>`).join(''):''}${r.gaps?Object.entries(r.gaps).map(([code,n])=>`<p class="dt-attention">${fmt(n)} · ${esc(reason(code,fa))}</p>`).join(''):''}${r.small?`<p>${fmt(r.small)} ${t('comparisons have fewer than 20 orders in at least one period.','مقایسه در حداقل یک دوره کمتر از ۲۰ سفارش دارد.')}</p>`:''}${r.days?`<p>${t('Branch-day coverage','پوشش روزهای شعبه')}: ${Object.entries(r.days).map(([label,n])=>`${fmt(n)} × ${label==='unknown'?t('unknown','نامشخص'):esc(label)}`).join(' · ')}</p>${r.dataset==='weekly'?`<p>${t('Totals include partial observations. Sales/order completeness does not establish completeness of service or funnel metrics.','جمع‌ها شامل مشاهدات ناقص‌اند. کامل بودن فروش و سفارش، کامل بودن سرویس یا قیف را ثابت نمی‌کند.')}</p>`:''}`:''}</article>`).join('')}</div></details>`;
  }).join('')}</section>`;
 }
 globalThis.DataTrust={missedRun,lateAccount,ratingRows,comparisonRows,performanceRows,render};
 if(typeof document==='undefined')return;
 document.addEventListener('toggle',event=>{const node=event.target;if(node?.matches?.('details[data-trust-key]')){if(node.open)opened.add(node.dataset.trustKey);else opened.delete(node.dataset.trustKey);}},true);
 document.addEventListener('rcc-auth-reset',()=>opened.clear());
})();

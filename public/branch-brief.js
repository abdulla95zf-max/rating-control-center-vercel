/* Branch Lens: deterministic explanations of the existing authorized saved reports. */
(() => {
 const number=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
 const normalize=v=>String(v??'').toLowerCase().normalize('NFKC').replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
 const aliases=[['کباب الفریج','kabab fareej'],['کباب فریج','kabab fareej'],['اف ار بی شاورما','frb shawarma'],['اف آر بی شاورما','frb shawarma'],['اف ار بی کباب','frb kabab'],['اف آر بی کباب','frb kabab'],['تازه بمبی','taazaa mumbai'],['تازه بمبئی','taazaa mumbai'],['کباب شام','kabab al sham'],['کباب محلی','kabab mahaleey'],['لیخ','leekh'],['مروارید','morwarid'],['تنورنا','tanoorna ghyr'],['عجمان','ajman'],['هوشی','hoshi'],['برشا','barsha'],['القصیص','al qusais'],['قصیص','al qusais'],['ابوظبی','abudhabi'],['فجیره','fujairah'],['الورقا','al warqa'],['الورقاء','al warqa'],['الوصل','al wasl'],['الجیمی','al jimi'],['مردف','mirdif'],['راس الخیمه','rak'],['رأس الخیمه','rak'],['المطینه','muteena'],['الطوار','al twar']];
 function queryText(value){let text=' '+normalize(value)+' ';for(const [from,to]of aliases)text=text.split(' '+normalize(from)+' ').join(' '+to+' ');return normalize(text);}
 const identity=(brand,branch)=>normalize(brand)+'|'+normalize(branch);
 function coverageLabel(row,groups,ratings){
  const linked=[...groups.values()].find(g=>g.entries.some(e=>e.platform===row.platform&&e.row.identity===row.identity));
  if(linked)return linked;
  const rating=ratings?.ratings?.find(r=>r.platform===row.platform&&r.storeIdentityKey===row.identity);
  if(rating&&typeof storeIdentity==='function')return storeIdentity(rating);
  return typeof storeIdentity==='function'?storeIdentity({storeName:row.storeName||row.brand+' — '+row.branch,platform:row.platform,storeIdentityKey:row.identity,period:BranchLabels.today()}):{brand:row.brand,branch:row.branch};
 }
 function catalog(data,ratings){
  const groups=new Map();
  for(const p of data?.platforms||[])for(const r of p.rows||[]){
   const label=typeof storeIdentity==='function'?storeIdentity({storeName:r.name,platform:p.platform,storeIdentityKey:r.identity,period:r.period??p.period}):{brand:r.brand,branch:r.branch};
   const brand=label.brand,branch=label.branch;if(!brand||!branch||brand==='Other')continue;
   const id=identity(brand,branch);if(!groups.has(id))groups.set(id,{id,brand,branch,name:brand+' — '+branch,entries:[]});
   groups.get(id).entries.push({platform:p.platform,state:p.state,observedAt:p.observedAt,row:{...r,brand,branch,displayName:brand+' — '+branch}});
  }
  // Ratings and Growth are independently scoped by the server. A failed sales read must not erase the branch directory.
  if(ratings||data?.platformCoverage){
   for(const row of ratings?.ratings||[]){const label=typeof storeIdentity==='function'?storeIdentity(row):{brand:row.brand,branch:row.branch};if(!label.brand||!label.branch||label.brand==='Other')continue;const id=identity(label.brand,label.branch);if(!groups.has(id))groups.set(id,{id,brand:label.brand,branch:label.branch,name:label.brand+' — '+label.branch,entries:[]});}
   for(const row of data?.platformCoverage?.sources||[]){
    const label=coverageLabel(row,groups,ratings);if(!label.brand||!label.branch||label.brand==='Other')continue;
    const id=identity(label.brand,label.branch);if(!groups.has(id))groups.set(id,{id,brand:label.brand,branch:label.branch,name:label.brand+' — '+label.branch,entries:[]});
    (groups.get(id).registered??=[]).push(row);
   }
   for(const group of groups.values()){
    const expected=new Set(group.entries.map(e=>e.platform));
    for(const row of ratings?.ratings||[]){const label=typeof storeIdentity==='function'?storeIdentity(row):{brand:row.brand,branch:row.branch};if(identity(label.brand,label.branch)===group.id&&row.platform)expected.add(row.platform);}
    for(const row of group.registered||[])expected.add(row.platform);
    group.coverageKnown=data?.platformCoverage?.state==='KNOWN';
    for(const platform of ['talabat','keeta','noon'].filter(p=>expected.has(p)&&data?.platforms?.find(x=>x.platform===p)?.state!=='DISABLED'&&(!globalThis.dashboardAuth?.user||dashboardAuth.can(p+'.performance'))))if(!group.entries.some(e=>e.platform===platform)){
     const source=data?.platforms?.find(p=>p.platform===platform);
     group.entries.push({platform,state:source?.state||'EMPTY',observedAt:source?.observedAt||null,row:{name:group.name,brand:group.brand,branch:group.branch,displayName:group.name,eligible:false,reason:source?.state==='ERROR'?(source.errorCode||'SOURCE_READ_FAILED'):'BRANCH_COMPARISON_UNAVAILABLE',current:{sales:null,orders:null},previous:{sales:null,orders:null},period:source?.period||null}});
    }
   }
  }
  return [...groups.values()].sort((a,b)=>a.name.localeCompare(b.name));
 }
 function emergencySelection(groups,target){
  const prefix=target.platform+':';
  if(!['talabat','keeta','noon','deliveroo'].includes(target.platform)||typeof target.key!=='string'||!target.key.startsWith(prefix)||target.key.length===prefix.length)return null;
  const sourceId=target.key.slice(prefix.length);
  const sourceIdentity=({talabat:'TB_AE;',keeta:'KEETA;'})[target.platform]||'';
  const source=sourceIdentity+sourceId;
  const matches=groups.filter(group=>group.coverageKnown&&group.registered?.some(row=>row.canonicalKey===target.branchKey&&row.platform===target.platform&&row.identity===source));
  if(matches.length!==1)return null;
  const group=matches[0],entries=group.entries.filter(entry=>entry.platform===target.platform);
  if(entries.length>1||entries.some(entry=>entry.row.identity&&entry.row.identity!==source)||groups.some(candidate=>candidate.registered?.some(row=>row.platform===target.platform&&row.identity===source&&row.canonicalKey!==target.branchKey)))return null;
  return {group,entry:entries[0]};
 }
 function find(groups,query){const q=queryText(query);if(!q)return groups;
  const exact=groups.filter(g=>normalize(g.name)===q);if(exact.length)return exact;
  const recognized=groups.filter(g=>q.includes(normalize(g.brand))&&q.includes(normalize(g.branch)));if(recognized.length)return recognized;
  const words=q.split(' ').filter(w=>!['تحلیل','کن','برام','رو','را','شعبه','وضعیت','انالیز','آنالیز','analyse','analyze','branch','please'].includes(w));
  return groups.filter(g=>words.length&&words.every(w=>normalize(g.name).includes(w)));
 }
 function assess(entry,allEntries){const r=entry.row;
  const duplicate=allEntries.filter(e=>e.platform===entry.platform).length!==1;
  const c=number(r.current?.sales),p=number(r.previous?.sales),co=number(r.current?.orders),po=number(r.previous?.orders);
  const valid=entry.state==='SUCCESS'&&!duplicate&&r.eligible===true&&c!==null&&p!==null&&co!==null&&po!==null&&c>=0&&p>=0&&co>=0&&po>=0;
  return {...entry,valid,reason:duplicate?'SOURCE_AMBIGUOUS':r.reason,change:valid?c-p:null,percent:valid&&p>0?(c-p)/p*100:null,small:valid&&Math.min(co,po)<20};
 }
 function ratingsFor(response,group){return (response?.ratings||[]).filter(row=>{if(typeof storeIdentity!=='function')return false;const label=storeIdentity(row);return identity(label.brand,label.branch)===group.id;});}
 const brandOrder=['Kabab Fareej','FRB Shawarma','FRB Kabab','Taazaa Mumbai','Kabab Al Sham','Leekh','Morwarid','Tanoorna Ghyr','Kabab Mahaleey'];
 function brands(groups){return [...new Set(groups.map(g=>g.brand))].sort((a,b)=>(brandOrder.includes(a)?brandOrder.indexOf(a):99)-(brandOrder.includes(b)?brandOrder.indexOf(b):99)||a.localeCompare(b));}
 function branches(groups,brand){return groups.filter(g=>g.brand===brand).sort((a,b)=>a.branch.localeCompare(b.branch));}
 const core={catalog,find,assess,queryText,ratingsFor,brands,branches,emergencySelection};globalThis.BranchBriefCore=core;
 if(typeof document==='undefined')return;
 const lensReports=createReportCache({ttl:300000});
 const brief={generation:0,groups:[],selected:'',brand:'',open:false,unavailable:[],language:'fa',ratings:null,emergency:null,focusEmergency:false};
 const esc=v=>escapeHtml(String(v??'')),fmt=v=>number(v)===null?'—':new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(v),signed=v=>number(v)===null?'—':(v>0?'+':'')+fmt(v);
 const platformName=p=>({talabat:'Talabat',keeta:'Keeta',noon:'Noon',deliveroo:'Deliveroo',careem:'Careem'})[p]||p;
 const t=(en,faText)=>brief.language==='fa'?faText:en;
 function ratingStrip(group){const rows=ratingsFor(brief.ratings,group);return `<section class="bl-ratings"><header><h3>${t('Latest ratings','آخرین امتیازها')}</h3><small>${t('Separate snapshots · not the sales period','تصویرهای مستقل؛ مربوط به بازهٔ فروش نیستند')}</small></header>${rows.length?`<div class="bl-rating-row">${rows.map(row=>{const source=brief.ratings.platforms?.find(p=>p.platform===row.platform),health=cloudHealth(source);return `<article dir="ltr"><span>${esc(platformName(row.platform))}</span><strong>${fmt(row.rating)} <small>/ 5</small></strong><b>${esc(row.status||'UNKNOWN')} · ${esc(health)}</b><small>${esc(row.timestamp?formatTime(row.timestamp):'—')}</small></article>`;}).join('')}</div>`:`<p>${t('Current ratings are unavailable for this branch; the saved sales comparison remains separate.','امتیاز فعلی این شعبه در دسترس نیست؛ مقایسهٔ فروش مستقل از آن است.')}</p>`}</section>`;}
 function result(group){
 const selectedRatings=ratingsFor(brief.ratings,group),ratings=brief.ratings?{...brief.ratings,ratings:selectedRatings,platforms:brief.ratings.platforms.filter(p=>selectedRatings.some(r=>r.platform===p.platform))}:null;
 const sources=group.entries.map(e=>{const checked=assess(e,group.entries);return {...e,rows:[{...e.row,eligible:checked.valid,reason:checked.reason}],period:e.row.period};});
 return (globalThis.DataTrust?DataTrust.render([...DataTrust.ratingRows(ratings,cloudHealth),...DataTrust.comparisonRows({platforms:sources})],{key:'lens',language:brief.language,scope:t('Selected branch · each dataset keeps its own observation and period','شعبهٔ انتخاب‌شده · تاریخ مشاهده و بازهٔ هر مجموعه مستقل است')}):'')+(globalThis.LensPeers?LensPeers.render(group,brief.groups,assess,brief.language):'')+(globalThis.LensTrends?LensTrends.render(group,brief.language):'')+BranchBriefView.render({group,entries:group.entries.map(e=>assess(e,group.entries)),language:brief.language,ratingsHtml:ratingStrip(group),ratingSignals:ratingsFor(brief.ratings,group).filter(r=>number(r.rating)!==null&&['CRITICAL','WARNING'].includes(r.status)).map(r=>({platform:r.platform,rating:r.rating,status:r.status,observedAt:r.timestamp?formatTime(r.timestamp):'—',health:cloudHealth(brief.ratings.platforms?.find(p=>p.platform===r.platform))})),reasons:{...grReasons,OBSERVED_BEFORE_PERIOD_END:t('Observed before the period ended — partial','پیش از پایان دوره مشاهده شده؛ ناقص'),OBSERVATION_TIME_UNKNOWN:t('Observation time unknown','زمان مشاهده نامعلوم است'),HISTORY_READ_TIMEOUT:t('Talabat sales history timed out. Retry saved reports.','خواندن سابقهٔ فروش طلبات به پایان زمان مجاز رسید؛ دوباره بارگذاری کنید.'),SOURCE_READ_FAILED:t('The source report could not be read.','خواندن گزارش این پلتفرم ناموفق بود.'),GROWTH_READ_FAILED:t('The sales report could not be loaded. Retry saved reports.','گزارش فروش این پلتفرم بارگذاری نشد؛ دوباره تلاش کنید.'),BRANCH_COMPARISON_UNAVAILABLE:t('No saved sales comparison is available for this branch on this platform.','مقایسهٔ فروش ذخیره‌شده برای این شعبه در این پلتفرم در دسترس نیست.')},basis:grBasis});}
 function loading(){return `<section class="bl-loading-shell" role="status" aria-live="polite" aria-busy="true" dir="${brief.language==='fa'?'rtl':'ltr'}"><div class="bl-loading-grain" aria-hidden="true"></div><div class="bl-loading-visual" aria-hidden="true"><div class="bl-loading-halo"></div><svg class="bl-loading-optics" viewBox="0 0 320 320" fill="none"><circle class="bl-loading-guide" cx="160" cy="160" r="142"/><circle class="bl-loading-guide bl-loading-dashed" cx="160" cy="160" r="112"/><path class="bl-loading-axis" d="M160 6v34m0 240v34M6 160h34m240 0h34"/><g class="bl-loading-orbit"><circle cx="160" cy="160" r="142" stroke="url(#blOrbit)" stroke-width="2" stroke-dasharray="190 703"/><circle cx="160" cy="18" r="5" fill="#b8edce"/><circle cx="283" cy="231" r="3" fill="#d7cf92"/></g><g class="bl-loading-inner-orbit"><path d="M48 160a112 112 0 0 1 112-112" stroke="#8adbb6" stroke-width="2" stroke-linecap="round"/><circle cx="48" cy="160" r="4" fill="#8adbb6"/></g><circle class="bl-loading-glass" cx="160" cy="160" r="77"/><circle class="bl-loading-focus" cx="160" cy="160" r="60"/><g class="bl-loading-aperture"><path d="m160 111 42 25v48l-42 25-42-25v-48Z"/><path d="m160 111 14 38 28-13m0 48-28-35-14 60m-42-25 56-35-56-13"/></g><circle class="bl-loading-core" cx="160" cy="160" r="9"/><path class="bl-loading-scan" d="M92 177c22-26 36 14 54-6s30-17 40-5 25-10 42-23"/><defs><linearGradient id="blOrbit" x1="160" y1="18" x2="302" y2="160" gradientUnits="userSpaceOnUse"><stop stop-color="#b8edce"/><stop offset="1" stop-color="#b8edce" stop-opacity="0"/></linearGradient></defs></svg><span class="bl-loading-satellite bl-loading-satellite-a"></span><span class="bl-loading-satellite bl-loading-satellite-b"></span></div><div class="bl-loading-copy"><span>BRANCH LENS</span><h2>${t('Bringing your branch into focus','آماده‌سازی گزارش شعبه')}</h2><p>${t('Reading saved reports','در حال خواندن گزارش‌های ذخیره‌شده')}<span class="bl-loading-dots" aria-hidden="true"><i></i><i></i><i></i></span></p></div><div class="bl-loading-domains" aria-hidden="true"><span>${t('Sales','فروش')}</span><b></b><span>${t('Service','سرویس')}</span><b></b><span>${t('Ratings','امتیازها')}</span></div></section>`;}
 function showEmergencyContext(selected){
  const target=brief.emergency;if(!target)return;
  const match=emergencySelection(brief.groups,target),entry=match?.entry;
  const matchingBranch=match&&match.group===selected;
  const result=document.getElementById('blResult');
  const card=matchingBranch&&entry?result.querySelectorAll('.bl2-report')[selected.entries.indexOf(entry)]:null;
  const period=matchingBranch&&entry?.state==='SUCCESS'&&entry.row.identity?entry.row.period:null;
  const exactDay=period&&(period.from===target.date&&period.to===target.date||period.previousFrom===target.date&&period.previousTo===target.date);
  const diagnostics=entry?.row.diagnostics,evidence=diagnostics?.evidence;
  const daily=period&&diagnostics?.matched===true&&evidence?.version===1&&evidence.kind==='daily'&&['from','to','previousFrom','previousTo'].every(key=>evidence.period?.[key]===period[key])&&evidence.funnelDaily?.some(row=>row.date===target.date&&['impressions','menuViews','cart','placed'].some(code=>number(row[code])!==null));
  const note=document.createElement('aside');note.className='bl-incident-context';note.tabIndex=-1;
  note.innerHTML=`<strong>${t('Order alert','هشدار سفارش')} · ${esc(platformName(target.platform))} · <bdi>${esc(target.date)}</bdi></strong><p>${!matchingBranch?t('The exact branch and source could not be verified in the authorized Lens directory.','تطبیق دقیق شعبه و منبع در فهرست مجاز لنز ممکن نبود.'):exactDay||daily?t('Same-day evidence is available in this platform report.','شواهد هم‌تاریخ در گزارش این پلتفرم موجود است.'):t('Same-day evidence is unavailable in Lens.','شواهد هم‌تاریخ در لنز موجود نیست.')}${period?.from&&period?.to?` · ${t('Lens report period','بازهٔ گزارش لنز')} <bdi>${esc(period.from)} — ${esc(period.to)}</bdi>`:''}</p>`;
  if(card)card.before(note);else result.prepend(note);
  if(brief.focusEmergency){brief.focusEmergency=false;note.focus();}
 }
 function paint(){if(state.tab!=='brief')return;const selected=brief.groups.find(g=>g.id===brief.selected);
  main.innerHTML=`<section class="bl-page" dir="${brief.language==='fa'?'rtl':'ltr'}"><header class="bl-intro"><div><span class="bl-kicker">FRB / BRANCH LENS</span><h2>${t('Branch performance analysis','تحلیل عملکرد شعبه')}</h2><p>${t('Sales comparisons, service performance and recommended actions by platform.','مقایسهٔ فروش، بررسی کیفیت سرویس و اقدامات پیشنهادی به تفکیک پلتفرم.')}</p></div><button class="tab" id="blLanguage">${brief.language==='fa'?'English':'فارسی'}</button></header>${globalThis.LensEarlyWarnings?LensEarlyWarnings.render(brief.groups,assess,brief.language,group=>ratingsFor(brief.ratings,group)):''}${globalThis.LensTrends?LensTrends.priorityView(brief.groups,assess,brief.language):''}<section class="bl-picker" aria-label="${t('Brand and branch selection','انتخاب برند و شعبه')}"><header><div><span class="bl-picker-step">${t('BRAND / BRANCH','برند / شعبه')}</span><h3>${t('Select brand and branch','انتخاب برند و شعبه')}</h3></div><span class="bl-picker-count">${brief.groups.length} ${t('branches','شعبه')}</span></header><div class="bl-brand-row">${brands(brief.groups).map((brand,i)=>{const image=globalThis.FRBBrands?.asset(brand),active=brand===brief.brand;return `<button type="button" class="bl-brand-choice" data-lens-brand="${esc(brand)}" aria-expanded="${active&&brief.open}" aria-controls="blBranchPanel" ${active?'data-active="true"':''}><span class="bl-brand-image">${image?`<img src="${esc(image)}" alt="" width="32" height="32">`:esc(brand.slice(0,2))}</span><span>${esc(brand)}</span><svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d="m3 4 3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>`;}).join('')}</div><section id="blBranchPanel" class="bl-branch-panel" ${brief.open&&brief.brand?'':'hidden'}><header><strong>${esc(brief.brand)}</strong><span>${t('Select a branch to open its report','انتخاب شعبه برای مشاهدهٔ گزارش')}</span><button class="tab" id="blCloseBranches" aria-label="${t('Close branches','بستن شعبه‌ها')}">×</button></header><div class="bl-branch-options">${branches(brief.groups,brief.brand).map(g=>`<button type="button" data-lens-branch="${esc(g.id)}" title="${esc(g.branch)}" aria-pressed="${g.id===brief.selected}"><span class="bl-branch-pin" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24"><path d="M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Z" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="12" cy="10" r="2.3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></span><span class="bl-branch-label"><strong>${esc(g.branch)}</strong><small>${g.entries.filter(e=>e.row.reason!=='BRANCH_COMPARISON_UNAVAILABLE'&&e.state==='SUCCESS').length} ${t('reports','گزارش')}</small></span><span class="bl-branch-arrow" aria-hidden="true">↗</span></button>`).join('')}</div></section>${selected?`<div class="bl-current-branch"><span>${t('Current report','گزارش فعلی')}</span><strong>${esc(selected.name)}</strong></div>`:''}</section>${brief.unavailable.length?`<aside class="bl-load-gap" role="status"><strong>${t('Some sales reports could not be loaded','بخشی از گزارش‌های فروش بارگذاری نشد')}</strong><span>${brief.unavailable.map(platformName).map(esc).join(' · ')} — ${t('Brands and branches remain visible. Missing reports are shown explicitly below. Retry saved reports.','برندها و شعبه‌ها حذف نشده‌اند؛ گزارش ناموجود در نتیجه مشخص است. گزارش‌ها را دوباره بارگذاری کنید.')}</span><button class="tab" id="blRetrySources">${t('Retry reports','تلاش مجدد')}</button></aside>`:''}<div id="blResult" aria-live="polite">${selected?result(selected):`<section class="bl-empty" dir="auto"><div class="bl-empty-emblem" aria-hidden="true">◎</div><h3>${t('Your next decision starts here.','تصمیم بعدی‌ات از اینجا شروع می‌شود.')}</h3><p>${t('Choose a branch to see what moved, what deserves a check, and the evidence behind it.','شعبه را انتخاب کن؛ ببین چه چیزی تغییر کرده، چه چیزی ارزش بررسی دارد و دلیل پیشنهاد چیست.')}</p></section>`}</div><footer class="bl-footer"><span>${brief.groups.length} ${t('accessible branches','شعبهٔ در دسترس')}</span><button class="tab" id="blRefresh">${t('Refresh saved reports','بازخوانی گزارش‌های ذخیره‌شده')}</button></footer></section>`;
  showEmergencyContext(selected);
  document.getElementById('blLanguage').onclick=()=>{brief.language=brief.language==='fa'?'en':'fa';paint();document.getElementById('blLanguage')?.focus({preventScroll:true});};
  for(const button of main.querySelectorAll('[data-lens-brand]'))button.onclick=()=>{const brand=button.dataset.lensBrand;brief.open=brief.brand===brand?!brief.open:true;brief.brand=brand;paint();const active=[...main.querySelectorAll('[data-lens-brand]')].find(b=>b.dataset.lensBrand===brand);active?.focus({preventScroll:true});};
  for(const button of main.querySelectorAll('[data-lens-branch]'))button.onclick=()=>{const group=branches(brief.groups,brief.brand).find(g=>g.id===button.dataset.lensBranch);if(!group)return;brief.emergency=null;brief.selected=group.id;brief.open=false;paint();const result=document.getElementById('blResult');result.tabIndex=-1;result.focus({preventScroll:true});};
  for(const button of main.querySelectorAll('[data-lens-priority]'))button.onclick=()=>{const group=brief.groups.find(g=>g.id===button.dataset.lensPriority);if(!group)return;brief.emergency=null;brief.selected=group.id;brief.brand=group.brand;brief.open=false;paint();const result=document.getElementById('blResult');result.tabIndex=-1;result.focus();};
  const close=()=>{brief.open=false;paint();[...main.querySelectorAll('[data-lens-brand]')].find(b=>b.dataset.lensBrand===brief.brand)?.focus({preventScroll:true});};
  document.getElementById('blCloseBranches').onclick=close;
  main.querySelector('.bl-picker').onkeydown=e=>{if(e.key==='Escape'&&brief.open){e.preventDefault();close();}};
  document.getElementById('blRetrySources')?.addEventListener('click',()=>renderBranchBrief(true));
  document.getElementById('blRefresh').onclick=()=>renderBranchBrief(true);
  for(const b of main.querySelectorAll('[data-brief-source]'))b.onclick=()=>{const entry=selected.entries[Number(b.dataset.briefSource)];if(entry.platform==='deliveroo'){deliverooOperationsState.days=7;deliverooOperationsState.brand='';deliverooOperationsState.branch=entry.row.identity.split(';').at(-1);state.tab='deliveroo-operations';history.replaceState(null,'','#deliveroo-operations');renderCurrent();return;}openGrowthDetail(entry.row,entry.platform);};
 }
 globalThis.renderBranchBrief=async(force=false)=>{const generation=++brief.generation;if(!state.cloudRatings){main.innerHTML='<section class="error-card">Branch Lens requires authorized cloud reports.</section>';return;}
  if(!brief.groups.length||force)main.innerHTML=loading();
  try{const [growthResult,ratingsResult]=await Promise.allSettled([lensReports.read('lens',()=>api('/api/dashboard/performance/latest?dataset=lens'),{force}),ratingsReports.read(ratingsReportPath,()=>api(ratingsReportPath),{force})]);const data=growthResult.status==='fulfilled'?growthResult.value:{platforms:['talabat','keeta','noon'].map(platform=>({platform,state:'ERROR',rows:[],errorCode:'GROWTH_READ_FAILED'}))};if(growthResult.status!=='fulfilled'&&ratingsResult.status!=='fulfilled')throw Error('BRANCH_DIRECTORY_UNAVAILABLE');if(state.tab!=='brief'||generation!==brief.generation)return;brief.ratings=ratingsResult.status==='fulfilled'?ratingsResult.value:null;if(brief.ratings?.platforms){state.platforms=state.platforms.map(p=>{const source=brief.ratings.platforms.find(x=>x.platform===p.id);return source?{...p,health:cloudHealth(source),state:source.state}:p;});updatePlatformTabs();}brief.unavailable=(data.platforms||[]).filter(p=>p.state==='ERROR').map(p=>p.platform);brief.groups=catalog(data,brief.ratings);if(brief.emergency){const match=emergencySelection(brief.groups,brief.emergency);brief.selected=match?.group.id||'';if(match)brief.brand=match.group.brand; }if(!brief.groups.some(g=>g.id===brief.selected))brief.selected='';if(!brief.groups.length){main.innerHTML='<section class="error-card"><h2>No saved branch comparisons available</h2><p>Complete source reports could not be found within your authorized scope. No recommendation has been generated.</p><button class="tab" id="blRetry">Retry saved reports</button></section>';document.getElementById('blRetry').onclick=()=>renderBranchBrief(true);return;}if(force||brief.focusEmergency||(!brief.open&&!document.activeElement?.closest('.bl-picker')))paint();refreshState.querySelector('span:last-child').textContent='Branch Lens · saved weekly evidence';}
  catch{if(state.tab!=='brief'||generation!==brief.generation)return;brief.groups=[];main.innerHTML='<section class="error-card"><h2>Branch evidence unavailable</h2><p>Saved reports could not be read. No recommendation has been generated.</p><button class="tab" id="blRetry">Retry</button></section>';document.getElementById('blRetry').onclick=()=>renderBranchBrief(true);}
 };
 globalThis.openEmergencyInLens=target=>{
  if(!globalThis.dashboardAuth?.can('lens')||!/^\d{4}-\d{2}-\d{2}$/.test(target.date)||!target.branchKey)return;
  const tab=document.querySelector('[data-tab="brief"]');if(!tab)return;
  brief.emergency=target;brief.focusEmergency=true;brief.open=false;tab.click();
 };
 document.addEventListener('rcc-auth-reset',()=>{lensReports.clear();++brief.generation;brief.groups=[];brief.selected='';brief.brand='';brief.open=false;brief.ratings=null;brief.unavailable=[];brief.emergency=null;brief.focusEmergency=false;});
})();


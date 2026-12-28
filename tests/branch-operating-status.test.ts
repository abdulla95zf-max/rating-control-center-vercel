import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {branchLabels} from '../src/services/branch-display.ts';
import {assemble,operatingRoster} from '../src/services/daily-orders.ts';
import {authorizedEmergencyRoster,readScopedEmergencies,scanOrderEmergencies,type EmergencyDatabase} from '../src/services/order-emergency-reader.ts';
import {calendarDay,dubaiDay,evaluateEmergencySnapshot,type OrderSeries} from '../src/services/order-emergency-policy.ts';
import {lensCoverage} from '../src/services/lens.ts';
import type {AuthUser} from '../src/auth.ts';

const ended=[['talabat','781834','CLOSED'],['keeta','1644314388','CLOSED'],['deliveroo','778123','CLOSED'],['talabat','795639','CLOSED'],['keeta','1644330728','NEVER_LIVE'],['talabat','797212','MOVED']] as const;
// Open branches, moved sources which continue, unknown identities and records already switched off.
const kept=[['noon','FRBKBBS0X9'],['keeta','1644329430'],['talabat','1125666'],['talabat','765997'],['talabat','1121175']] as const;
const owner:AuthUser={id:'o',role:'admin',isOwner:true,scopes:[],features:null} as unknown as AuthUser;
const rosterRows=[
 {source_type:'performance:talabat',source_id:'781834',id:'a',canonical_key:'a',brand:'Kabab Al Sham',display_name:'Kabab Al Sham — Aweer'},
 {source_type:'rating:noon',source_id:'NOON;R1;FRBKBBS0X9',id:'b',canonical_key:'b',brand:'FRB Kabab',display_name:'FRB Kabab — Umm Al Daman'},
 {source_type:'performance:keeta',source_id:'1644329430',id:'c',canonical_key:'c',brand:'FRB Shawarma',display_name:'FRB Shawarma — Aweer'}
];
function series(platform:OrderSeries['platform'],id:string,branchId:string,now:Date):OrderSeries{
 const yesterday=calendarDay(dubaiDay(now),-1);
 return {key:platform+':'+id,platform,sourceId:id,branchId,brand:'x',name:'x',lineage:'l',asOf:yesterday,
  points:Array.from({length:21},(_,d)=>({date:calendarDay(yesterday,d-20),orders:d<20?30:0,complete:true,sales:null,observedAt:now.toISOString(),revision:String(d)}))};
}

test('only the owner-reported sources are out, by platform and ID; dates and return are explicit',()=>{
 for(const [platform,id,status] of ended)assert.equal(branchLabels.operating(platform,id),status);
 for(const [platform,id] of kept)assert.equal(branchLabels.operating(platform,id),null);
 assert.equal(branchLabels.operating('keeta','781834'),null,'an ID of another platform is not matched');
 assert.equal(branchLabels.operating('talabat','TB_AE;781834'),'CLOSED');
 assert.equal(branchLabels.operating('talabat','797212','2026-10-31'),null,'before the real move date it was operating');
 const list=(branchLabels as unknown as {statusList:Record<string,{activeFrom?:string}>}).statusList,entry=list['keeta:1644330728']!;
 entry.activeFrom='2027-02-01';
 try{
  assert.equal(branchLabels.operating('keeta','1644330728','2027-01-31'),'NEVER_LIVE');
  assert.equal(branchLabels.operating('keeta','1644330728','2027-02-01'),null);
 }finally{delete entry.activeFrom;}
});

test('the daily PDF leaves ended sources out and keeps the other platforms and branches',()=>{
 const report=assemble('2026-12-27',operatingRoster([
  {id:'a',brand:'Kabab Al Sham',branch:'Aweer',source_type:'performance:talabat',source_id:'781834'},
  {id:'b',brand:'FRB Kabab',branch:'Umm Al Daman',source_type:'rating:noon',source_id:'NOON;R1;FRBKBBS0X9'},
  {id:'c',brand:'FRB Shawarma',branch:'Aweer',source_type:'performance:keeta',source_id:'1644329430'},
  {id:'mix',brand:'Test',branch:'Mixed',source_type:'performance:talabat',source_id:'795639'},
  {id:'mix',brand:'Test',branch:'Mixed',source_type:'performance:keeta',source_id:'99'}],'2026-12-27'),[]);
 assert.deepEqual(report.rows.map(r=>r.branch).sort(),['Fujairah','Mixed','Umm Al Daman']);
});

test('emergency view and audit roster drop ended sources; Lens coverage keeps them as history',async()=>{
 const db={query:async(q:any)=>{const text=typeof q==='string'?q:q.text;
  if(/dashboard_collector_watchdog/.test(text)){const now=new Date();return {rows:[{snapshot:evaluateEmergencySnapshot([series('talabat','781834','a',now),series('keeta','1644329430','c',now)],now)}]};}
  if(/b\.branch_name/.test(text))return {rows:rosterRows.map(r=>({...r,branch_name:'x'}))};
  return {rows:rosterRows};}} as unknown as EmergencyDatabase;
 assert.deepEqual((await authorizedEmergencyRoster(owner,db)).map(r=>r.id),['b','c']);
 assert.deepEqual((await readScopedEmergencies(owner,db)).rows.map(r=>r.key),['keeta:1644329430']);
 const coverage=await lensCoverage(owner,db as any);
 assert.ok(coverage.sources.some((s:any)=>s.identity==='TB_AE;781834'),'history stays reachable');
});

test('the monitor raises nothing for an ended source, keeps its alert state and drops its waiting digest line',async()=>{
 const now=new Date(),state={branchId:'a',lineage:'l',done:calendarDay(dubaiDay(now),-2),open:null} as any;
 const before=evaluateEmergencySnapshot([series('talabat','781834','a',now),series('talabat','555','z',now)],now);
 const previous={...before,alerts:{...before.alerts,'talabat:781834':before.alerts?.['talabat:781834']??state},
  digest:{last:dubaiDay(now),items:[...before.digest?.items??[],{id:'old',key:'talabat:781834',platform:'talabat',channel:'DIGEST'} as any]}};
 const db={query:async(q:any)=>({rows:/FROM dashboard_branch_sources/.test(q.text)?[rosterRows[0]]:[]})} as unknown as EmergencyDatabase;
 const after=await scanOrderEmergencies(previous,now,db,{});
 assert.equal(after.rows.length,0);
 assert.deepEqual(after.alertEvents??[],[]);
 assert.deepEqual(after.alerts?.['talabat:781834'],previous.alerts['talabat:781834']);
 assert.ok(!after.digest?.items.some(e=>e.key==='talabat:781834'));
});

test('Overview keeps every rating row but counts only operating ones; growth priorities skip ended stores',()=>{
 const c:any=vm.createContext({Intl,Date,escapeHtml:String});
 vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);
 const app=fs.readFileSync('public/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('const brandRules'),app.indexOf('const severity')),c);
 vm.runInContext(app.slice(app.indexOf('const endedStatus'),app.indexOf('function overviewSectionAllowed')),c);
 const growth=fs.readFileSync('public/growth.js','utf8');
 vm.runInContext(growth.slice(growth.indexOf('const grEnded'),growth.indexOf('function grPriorityCard')),c);
 Object.assign(c,{grRows:(p:any)=>p.rows.map((r:any)=>({...r,displayName:r.identity})),grEsc:String,grFmt:String});
 c.response={platforms:[{platform:'talabat',storeCount:2},{platform:'keeta',storeCount:1}],ratings:[
  {platform:'talabat',storeIdentityKey:'TB_AE;781834',storeName:'Kabab Al Sham, Aweer'},
  {platform:'talabat',storeIdentityKey:'TB_AE;1125666',storeName:'FRB Shawarma, Al Taween'},
  {platform:'keeta',storeIdentityKey:'KEETA;1644330728',storeName:'FRB Shawarma — Al Wasl'}]};
 const out=JSON.parse(vm.runInContext('JSON.stringify({now:currentRatings(response),past:endedRatingGroups(response),all:response.ratings.length})',c));
 assert.deepEqual(out.now.ratings.map((r:any)=>r.storeIdentityKey),['TB_AE;1125666']);
 assert.deepEqual(out.now.platforms.map((p:any)=>p.storeCount),[1,0]);
 assert.equal(out.all,3);
 assert.deepEqual(out.past.map((g:any)=>g.displayName.split(' · ')[1]).sort(),['Keeta: Never live','Talabat: Closed']);
 c.data={platforms:[{platform:'talabat',rows:[{identity:'TB_AE;781834'},{identity:'TB_AE;1125666'}]}]};
 assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(currentGrowth(data).platforms[0].rows)',c)),[{identity:'TB_AE;1125666'}]);
 assert.match(vm.runInContext('grEndedList(data.platforms[0])',c),/TB_AE;781834 · Talabat: Closed/);
});

test('Core delivery and access files do not read the status list',()=>{
 for(const file of fs.readdirSync('src',{recursive:true}).map(String).filter(f=>/core|auth|branch-identity|branch-registry/.test(f)&&f.endsWith('.ts')))
  assert.doesNotMatch(fs.readFileSync('src/'+file,'utf8'),/branchLabels\.operating/,file);
});

test('Lens drops ended rows from current screens, also when no report is loaded, and says why',()=>{
 const c:any=vm.createContext({Intl,Date});
 vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);
 const lens=fs.readFileSync('public/branch-brief.js','utf8');
 vm.runInContext("const t=en=>en,esc=String;"+lens.slice(lens.indexOf('function endedStatusOf'),lens.indexOf('function ratingStrip')),c);
 c.groups=[{id:'x',entries:[{platform:'talabat',row:{}}],registered:[{platform:'talabat',identity:'TB_AE;781834'}]},
  {id:'y',entries:[{platform:'talabat',row:{identity:'TB_AE;781834'}},{platform:'noon',row:{}}],registered:[]}];
 assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(operatingGroups(groups).map(g=>[g.id,g.entries.map(e=>e.platform)]))',c)),[['y',['noon']]]);
 assert.match(vm.runInContext('endedNote(groups[0])',c),/Talabat: Closed/);
});

test('a platform tab lists only its own ended rows, and an open branch stays counted beside its ended platform',()=>{
 const c:any=vm.createContext({Intl,Date,escapeHtml:String});
 vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);
 const app=fs.readFileSync('public/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('const brandRules'),app.indexOf('const severity')),c);
 vm.runInContext(app.slice(app.indexOf('const endedStatus'),app.indexOf('function overviewSectionAllowed')),c);
 c.response={platforms:[],ratings:[
  {platform:'talabat',storeIdentityKey:'TB_AE;781834',storeName:'Kabab Al Sham, Aweer'},
  {platform:'keeta',storeIdentityKey:'KEETA;1644314388',storeName:'Kabab Al Sham — Aweer'},
  {platform:'deliveroo',storeIdentityKey:'DELIVEROO;554301;778123',storeName:'Kabab Al Sham — Aweer'},
  {platform:'noon',storeIdentityKey:'NOON;R1;OPEN1',storeName:'Kabab Al Sham — Aweer'}]};
 const run=(code:string)=>JSON.parse(vm.runInContext('JSON.stringify('+code+')',c));
 assert.deepEqual(run("endedRatingGroups(response,'talabat').flatMap(g=>g.rows.map(r=>r.platform))"),['talabat']);
 assert.deepEqual(run("currentRatings(response).ratings.map(r=>r.platform)"),['noon']);
 assert.match(run("endedRatingGroups(response,'keeta')[0].displayName"),/· Keeta: Closed$/);
});

test('removing a listed store never unproves the zero of another store in the same report',async()=>{
 const now=new Date(),yesterday=calendarDay(dubaiDay(now),-1),at=now.toISOString();
 const roster=['1644314388','555'].map(id=>({source_type:'performance:keeta',source_id:id,id,canonical_key:id,brand:'x',display_name:'x'}));
 const evidence=roster.flatMap(r=>Array.from({length:21},(_,d)=>({source_id:r.source_id,lineage:'acc',anchor:yesterday,date:calendarDay(yesterday,d-20),observed_at:at,revision:String(d),complete:true,orders:r.source_id==='555'&&d===20?0:30,sales:null,card:null,context:null})));
 const db={query:async(q:any)=>({rows:/FROM dashboard_branch_sources/.test(q.text)?roster:/keeta_performance_period_snapshots/.test(q.text)?evidence:[]})} as unknown as EmergencyDatabase;
 const after=await scanOrderEmergencies(undefined,now,db,{});
 assert.deepEqual(after.rows.map(r=>r.key),['keeta:555']);
 assert.equal(after.rows[0]!.currentOrders,0,'the zero stays confirmed');
 assert.ok(!(after.alertEvents??[]).some(e=>e.key==='keeta:1644314388'));
});

function periodPage(file:string,extra:Record<string,unknown>={}){
 const main={innerHTML:'',dataset:{} as Record<string,string>,querySelector:()=>null,querySelectorAll:()=>[]};
 const c:any=vm.createContext({Intl,Date,URLSearchParams,main,window:{innerWidth:1280},escapeHtml:(v:unknown)=>String(v??''),ago:()=>'',formatTime:(v:string)=>v,
  setTimeout:()=>0,state:{tab:''},document:{getElementById:()=>null},refreshState:{querySelector:()=>({dataset:{}})},
  storeIdentity:({storeName}:{storeName:string})=>({brand:'Brand',branch:storeName,displayName:storeName}),...extra});
 vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);
 vm.runInContext(fs.readFileSync('public/'+file,'utf8'),c);
 return {main,c,run:(code:string)=>vm.runInContext(code,c)};
}
const card=(html:string,label:string)=>html.split('<article').find(part=>part.includes(label))??'';

test('Talabat Performance keeps closed-store sales in the period total and out of operating figures and rankings',()=>{
 const charts:any[]=[];
 const page=periodPage('performance.js',{document:{getElementById:()=>({})},FRBVisuals:{comparison:(o:any)=>{charts.push(o);return '';}}});
 const row=(storeId:string,sales:string,complaints:string,present=true)=>({storeId,storeName:'Store '+storeId,present,values:present?{'Gross Sales':sales,'Successful Orders':'10','Cancelled Orders':'1','Total customer complaints received':complaints}:{}});
 page.c.data={state:'SUCCESS',reportDate:'2026-12-01',availableDates:[],headers:[],rows:[row('555','100','2'),row('781834','900','7')]};
 page.run('performanceState.cache=data;performanceState.sortKey="Gross Sales";performanceState.sortDirection="desc";paintPerformance()');
 const html=page.main.innerHTML;
 assert.match(card(html,'>Gross sales<'),/kpi-value">1,000</);
 assert.match(card(html,'>Gross sales<'),/branches operating now: 100</);
 assert.match(card(html,'>Customer complaints<'),/kpi-value">2<.*operating branches only/);
 assert.match(html,/Store 781834 · Closed now, date unknown/);
 assert.ok(html.indexOf('data-perf-id="555"')<html.indexOf('data-perf-id="781834"'),'an ended store never leads a ranking');
 assert.deepEqual(charts[0].rows.map((r:any)=>r.label),['Store 555']);
 page.c.data.rows=[row('781834','900','7')];page.run('paintPerformance()');
 assert.match(card(page.main.innerHTML,'>Gross sales<'),/kpi-value">900<.*branches operating now: —/);
 assert.match(card(page.main.innerHTML,'>Customer complaints<'),/kpi-value">—</);
 page.c.data.rows=[row('555','100','2')];page.run('paintPerformance()');
 assert.doesNotMatch(page.main.innerHTML,/operating|Closed/,'a scope without the closed store learns nothing about it');
});

test('Keeta actions and comparison skip stores outside operations; report totals keep them',()=>{
 const charts:any[]=[];
 const page=periodPage('keeta-performance.js',{FRBVisuals:{comparison:(o:any)=>{charts.push(o);return '';}}});
 const shop=(shopId:string,sales:string)=>({shopId,shopName:'Shop '+shopId,business:{shop_valid_order_num:'3',shop_income:sales,shop_cancel_order_num:'0'}});
 page.c.snap={periodFrom:'2026-11-01',periodTo:'2026-11-07',observedAt:'2026-11-08T08:00:00Z',shops:[shop('1644329430','100'),shop('1644314388','900')]};
 page.run('keetaPerformanceState.cache={state:"SUCCESS",snapshot:snap};paintKeetaPerformance()');
 assert.deepEqual(JSON.parse(page.run('JSON.stringify(kpActions(snap.shops.map(kpShop)).map(a=>a.shopId))')),['1644329430']);
 assert.match(card(page.main.innerHTML,'>Sales<'),/kpi-value">1,000<.*branches operating now: 100/);
 assert.match(page.main.innerHTML,/Shop 1644314388 · Closed now, date unknown/);
 assert.match(page.main.innerHTML,/\/1 branches with required metrics/);
 assert.deepEqual(charts[0].rows.map((r:any)=>r.label),['Shop 1644329430']);
});

test('Deliveroo Operations keeps closed-store orders in history and out of service figures',()=>{
 const charts:any[]=[];
 const page=periodPage('deliveroo-operations.js',{FRBVisuals:{comparison:(o:any)=>{charts.push(o);return '';}}});
 const metric=(name:string,total:number)=>({name,total,change:0.5,series:[]});
 const store=(storeId:string,orders:number,rejected:number)=>({storeId,brand:'Kabab Al Sham',location:'Aweer',storeName:'Store '+storeId,servicePeriodVerified:true,disagreements:[],
  metrics:[metric('total_orders',orders),metric('prep_time',9),metric('prep_time_benchmark',9),metric('wait_time_past_target_sum',0)],
  service:{rejected:{total:rejected,pct:1},cancelled:{total:0,pct:0},latePrepared:{total:0,pct:0},inaccurate:{total:0,pct:0},totalItemClaims:0,claimedItems:[]}});
 page.c.data={state:'SUCCESS',snapshot:{days:7,startDate:'2026-12-01',endDate:'2026-12-07',observedAt:new Date().toISOString(),rows:[store('778123',900,7),store('555',100,2)]}};
 page.run('deliverooOperationsState.cache=data;paintDeliverooOperations()');
 assert.match(card(page.main.innerHTML,'>Orders<'),/kpi-value">1,000<.*branches operating now: 100/);
 assert.match(card(page.main.innerHTML,'>Rejected orders<'),/kpi-value">2<.*Operating branches only/);
 assert.ok(page.main.innerHTML.indexOf('data-do-branch="555"')<page.main.innerHTML.indexOf('data-do-branch="778123"'));
 assert.equal(charts[0].rows.length,1);
 page.run('deliverooOperationsState.branch="778123";deliverooOperationsState.cache.snapshot.rows[0].metrics.forEach(m=>m.series=[]);paintDeliverooOperations()');
 assert.match(card(page.main.innerHTML,'>Rejected orders<'),/kpi-value">7</,'the selected closed store still shows its own history');
 assert.doesNotMatch(card(page.main.innerHTML,'>Orders<'),/vs previous/);
});

test('every surface keeps the Noon and Fujairah sources which the owner kept',()=>{
 for(const [platform,id] of [['noon','NOON;R1;FRBKBBS0X9'],['keeta','KEETA;1644329430'],['keeta','1644329430']])assert.equal(branchLabels.operating(platform!,id),null);
 assert.equal((branchLabels as any).endedText('talabat','797212'),'Moved 2026-11-01');
});

test('T-Star never counts a closed store as active and gives it no projected tier',()=>{
 const page=periodPage('performance.js',{document:{getElementById:()=>({})},state:{tab:'',cloudResponse:{ratings:[]}}});
 const row=(storeId:string)=>({storeId,storeName:'Store '+storeId,tier:'ADVANCED',metrics:{},periodFrom:'2026-12-01',periodTo:'2026-12-31'});
 page.c.data={tstar:{activeCount:2,scopeCount:2,rows:[row('781834'),row('555')]}};
 page.run('performanceState.period="monthly";performanceState.cache=data;paintTstarMonthly()');
 const html=page.main.innerHTML;
 assert.match(html,/1 active \/ 2 scoped branches · 1 not operating now/);
 assert.match(html,/Store 781834 · Closed now, date unknown.*Not operating/);
 assert.ok(html.indexOf('data-label="Branch">Store 555<')<html.indexOf('data-label="Branch">Store 781834'),'the closed row is last');
 page.c.data.tstar={activeCount:1,scopeCount:1,rows:[row('555')]};page.run('performanceState.cache=data;paintTstarMonthly()');
 assert.doesNotMatch(page.main.innerHTML,/operating|Closed/);
});

import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
// @ts-ignore synthetic orders and revenue; real outlet ids
import {fixture,roster,row,truth,payload} from './fixtures/noon-sales/fixture-tools.mjs';
import {datesOf,dubaiDateOf} from '../src/services/noon-sales-rules.ts';
import {selectSnapshots,resolveSelected} from '../src/services/noon-sales-selection.ts';
import {noonRoster} from '../src/services/noon-sales-report.ts';
import {readNoonPerformance,scopeNoonPerformance,validateNoonPerformance} from '../src/services/noon-performance.ts';
import {readNoonGrowth} from '../src/services/growth.ts';
import {attachSnapshotTrends} from '../src/services/lens-trends.ts';
import {noonScope} from '../src/services/noon-ratings.ts';

const pg=new PGlite();
await pg.exec('CREATE TABLE noon_performance_snapshots(id uuid PRIMARY KEY,observed_at timestamptz NOT NULL,period_from date NOT NULL,period_to date NOT NULL,payload jsonb NOT NULL,created_at timestamptz NOT NULL)');
test.after(()=>pg.close());
const put=async(rows:any[])=>{await pg.exec('TRUNCATE noon_performance_snapshots');for(const r of rows)await pg.query('INSERT INTO noon_performance_snapshots VALUES($1,$2,$3,$4,$5::jsonb,$6)',[r.id,r.observed_at,r.period_from,r.period_to,JSON.stringify(r.payload),r.created_at]);};
const stored=async()=>JSON.stringify((await pg.query('SELECT * FROM noon_performance_snapshots ORDER BY id')).rows);
/** A fresh object each time, so the process cache never crosses cases. Only SELECT is allowed. */
const database=(log:string[]=[])=>({query:async(q:any)=>{assert.match(q.text.trim(),/^(SELECT|WITH)/i);const result=await pg.query(q.text,q.values);log.push(q.text);return result as {rows:any[]};}});
const query=async(text:string,values:unknown[])=>(await pg.query(text,values as any[])).rows as any[];
const cents=(v:number)=>Math.round(v*100)/100;
const total=(reports:any[],key:'ordersCount'|'revenue',field='mainInsights')=>{const values=reports.filter(r=>r.scope==='STORE').map(r=>r.dashboard.salesInsights[field][key]);return values.some(v=>v===null)?null:cents(values.reduce((a:number,b:number)=>a+b,0));};
const exists=(rows:any[],from:string,to:string)=>rows.some(r=>r.period_from===from&&r.period_to===to);
const main=fixture.scenarios[0];

for(const scenario of fixture.scenarios)test('scenario: '+scenario.name,async()=>{
 const rows=scenario.snapshots.map(row),now=Date.parse(scenario.now);await put(rows);const before=await stored();
 const selection=await selectSnapshots(query,scenario.expect.map((e:any)=>[e.from,e.to]),noonRoster,now);
 for(const e of scenario.expect){
  const r=resolveSelected(selection,e.from,e.to,noonRoster,now),label=e.from+'..'+e.to;
  assert.deepEqual([r.orders.total,r.revenue.total],[e.orders,e.revenue],label);if(e.source)assert.equal(r.source,e.source,label);
  if(e.ordersReason)assert.equal(r.orders.reason,e.ordersReason,label);if(e.revenueReason)assert.equal(r.revenue.reason,e.revenueReason,label);
  for(const [m,k] of [['orders',0],['revenue',1]] as const){const values=r[m].byOutlet;if(!values)continue;roster.forEach((o:string[],i:number)=>assert.equal(values[o.join(';')],cents(datesOf(e.from,e.to).reduce((n,d)=>n+truth(i,d)[k],0)),label+' outlet '+i));}
  if(e.to>=dubaiDateOf(now))continue;
  const page=await readNoonPerformance(database(),{startDate:e.from,endDate:e.to},now);
  if(!exists(rows,e.from,e.to)){assert.equal(page.state,'EMPTY',label);continue;}
  if(page.state==='ERROR'){assert.deepEqual([e.orders,e.revenue],[null,null],label);continue;}
  assert.deepEqual([total(page.snapshot.reports,'ordersCount'),total(page.snapshot.reports,'revenue')],[e.orders,e.revenue],'page '+label);
  // Administrators see BRAND rows; they must carry the same values as their stores.
  for(const brand of page.snapshot.reports.filter((x:any)=>x.scope==='BRAND')){const stores=page.snapshot.reports.filter((x:any)=>x.scope==='STORE'&&x.restaurantId===brand.restaurantId);for(const key of ['ordersCount','revenue'] as const)assert.equal(brand.dashboard.salesInsights.mainInsights[key],total(stores,key),'brand '+label);}
 }
 assert.equal(await stored(),before,'saved snapshots are not changed');
});

const weeks=main.expect.filter((e:any)=>e.from!==e.to);
const rowSum=(rows:any[],side:'current'|'previous',key:'sales'|'orders')=>rows.some(r=>r[side][key]===null)?null:cents(rows.reduce((n,r)=>n+r[side][key],0));
const weekSum=(points:any[],key:'sales'|'orders')=>points.some(p=>p[key]===null)?null:cents(points.reduce((n,p)=>n+p[key],0));
/** Performance, Growth and Lens for one week, both sides. */
async function three(from:string,to:string,now:number){
 const data=await readNoonPerformance(database(),{startDate:from,endDate:to},now),growth:any=readNoonGrowth(data,new Date(now));
 const lens:any=await attachSnapshotTrends({platforms:[growth]},database(),now),week=(i:number)=>lens.platforms[0].rows.map((r:any)=>r.trend.weeks[i]);
 assert.equal(rowSum(growth.rows,'current','orders'),total(data.snapshot.reports,'ordersCount'),to);assert.equal(rowSum(growth.rows,'current','sales'),total(data.snapshot.reports,'revenue'),to);
 assert.equal(weekSum(week(3),'orders'),total(data.snapshot.reports,'ordersCount'),to);assert.equal(weekSum(week(3),'sales'),total(data.snapshot.reports,'revenue'),to);
 assert.equal(rowSum(growth.rows,'previous','orders'),total(data.snapshot.reports,'ordersCount','mainInsightsPrevious'),to);
 return {data,growth,prior:week(2)};
}
test('Performance, Growth and Lens agree on every affected week',async()=>{
 await put(main.snapshots.map(row));const now=Date.parse(main.now);
 for(const e of weeks){const {growth}=await three(e.from,e.to,now);assert.equal(rowSum(growth.rows,'current','sales'),e.revenue,e.to);}
});

const current={from:'2026-12-07',to:'2026-12-13',observedAt:'2026-12-14T06:00:00.000Z'},later=Date.parse('2026-12-15T08:00:00Z');
test('a healthy week compares with the resolved previous week, the same one Lens shows',async()=>{
 await put([current,{from:'2026-11-30',to:'2026-12-06',observedAt:'2026-12-07T06:00:00.000Z'}].map(row));
 const {data,growth,prior}=await three(current.from,current.to,later);
 assert.equal(data.snapshot.evidence.previousRevenue.state,'AVAILABLE');assert.equal(data.snapshot.evidence.orders,undefined);
 for(const key of ['orders','sales'] as const)assert.equal(rowSum(growth.rows,'previous',key),weekSum(prior,key));
 assert.ok(growth.rows.every((r:any)=>r.eligible));
});
test('a previous week nothing confirms is not compared, and no old rate stays beside it',async()=>{
 await put([current].map(row));
 const {data,growth}=await three(current.from,current.to,later);
 assert.equal(data.snapshot.evidence.previousRevenue.state,'UNAVAILABLE');assert.equal(rowSum(growth.rows,'previous','sales'),null);assert.ok(growth.rows.every((r:any)=>r.delta===null));
 assert.ok(total(data.snapshot.reports,'revenue')!>0);assert.ok(data.snapshot.reports.every((r:any)=>!r.dashboard.operationInsights.mainInsightsPrevious&&!r.dashboard.customerInsights.customerBaseInsightsPrevious));
});
test('a previous week equal to the saved figures leaves the report untouched',async()=>{
 const spec={from:'2026-12-07',to:'2026-12-13',observedAt:current.observedAt},saved=payload(spec);
 const prior={from:'2026-11-30',to:'2026-12-06',observedAt:'2026-12-07T06:00:00.000Z'},values=payload(prior).reports;
 saved.reports.forEach((r:any,i:number)=>{r.dashboard.salesInsights.mainInsightsPrevious=values[i].dashboard.salesInsights.mainInsights;});
 await put([{...row(spec,0),payload:saved},row(prior,1)]);
 const data=await readNoonPerformance(database(),{startDate:spec.from,endDate:spec.to},later);
 assert.deepEqual(data.snapshot,validateNoonPerformance(saved));
});

const month=(minute:number,extra:any={})=>({from:'2026-12-01',to:'2026-12-26',observedAt:'2026-12-27T06:'+String(minute).padStart(2,'0')+':00.000Z',...extra});
const day='2026-12-10',noon=Date.parse('2026-12-27T08:00:00Z');
test('invalid revisions on top do not hide older valid ones',async()=>{
 await put([month(1),month(2),...[3,4,5,6,7,8].map(m=>month(m,{breakScope:true}))].map(row));
 const r=resolveSelected(await selectSnapshots(query,[[day,day]],noonRoster,noon),day,day,noonRoster,noon);
 assert.equal(r.revenue.state,'AVAILABLE');assert.equal(r.confirmations,2);assert.equal(r.snapshotIds!.length,2);
});
test('past the budget of invalid rows the answer is unavailable, with no partial daily points',async()=>{
 const early={from:day,to:day,observedAt:'2026-12-10T15:00:00.000Z'};
 await put([early,month(0),...Array.from({length:30},(_,i)=>month(i+1,{breakScope:true}))].map(row));
 const data=await readNoonPerformance(database(),{startDate:day,endDate:day},noon);
 assert.equal(data.snapshot.evidence.orders.reason,'SEARCH_LIMIT_REACHED');assert.equal(total(data.snapshot.reports,'ordersCount'),null);
 assert.ok(data.snapshot.reports.every((r:any)=>r.dashboard.salesInsights.charts.every((c:any)=>c.ordersCount===null&&c.revenue===null)));
});

// The collector saves a report whose newest day Noon has not processed: zeros where orders will appear.
const early={from:'2026-12-07',to:'2026-12-13'};
test('restricted users see only their outlets and never why other outlets blocked a value',async()=>{
 const last='2026-12-12';
 await put([{from:last,to:last,observedAt:'2026-12-13T06:00:00.000Z',patch:[{outlets:[0],revenue:0,orders:2}]}].map(row));
 const data=await readNoonPerformance(database(),{startDate:last,endDate:last},Date.parse('2026-12-20T08:00:00Z'));
 assert.equal(data.snapshot.evidence.revenue.reason,'ZERO_REVENUE_WITH_ORDERS');assert.equal(data.snapshot.evidence.orders.state,'AVAILABLE');
 assert.equal(total(data.snapshot.reports,'revenue'),null);assert.ok(total(data.snapshot.reports,'ordersCount')!>0);
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='test';
 try{
  const mine=Object.keys(noonScope).filter(code=>noonScope[code]!.brand==='FRB Kabab');
  for(const [role,codes] of [['brand_manager',mine],['branch_manager',mine.slice(0,1)]] as const){
   const user={id:'u',username:'u',displayName:'U',role,scopes:[{type:'branch' as const,key:'mine'}],mustChangePassword:false,isOwner:false};
   const result=await scopeNoonPerformance(data,user as any,async(input:any[])=>new Map(input.map(x=>[x.sourceType+'\0'+x.sourceId,{id:codes.some(c=>x.sourceId.endsWith(c))?'mine':'other',canonicalKey:'none',brand:'FRB Kabab',branch:'T',displayName:'T',active:true}])));
   const stores=result.snapshot.reports.filter((r:any)=>r.scope==='STORE');
   assert.deepEqual(stores.map((r:any)=>r.outletCode).sort(),[...codes].sort(),role);
   assert.equal(result.snapshot.evidence.revenue.reason,'NOT_CONFIRMED');assert.ok(!/NO_ELIGIBLE|ZERO_REVENUE|byOutlet|"total"/.test(JSON.stringify(result.snapshot.evidence)));
   assert.equal(result.snapshot.reports.filter((r:any)=>r.scope==='BRAND').length,role==='brand_manager'?1:0);
  }
 }finally{if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;}
});

test('a period that includes today is returned exactly as before',async()=>{
 const spec={from:'2026-12-13',to:'2026-12-13',observedAt:'2026-12-13T06:00:00.000Z',patch:[{zero:true}]};await put([row(spec,0)]);const log:string[]=[];
 const data=await readNoonPerformance(database(log),{startDate:spec.from,endDate:spec.to},Date.parse('2026-12-13T08:00:00Z'));
 assert.deepEqual(data.snapshot,validateNoonPerformance(payload(spec)));assert.equal(log.filter(t=>t.includes('noon_performance_snapshots')).length,1);
});

test('a healthy week and its comparison cost one extra statement, and the Lens weeks one in all',async()=>{
 await put([{from:'2026-12-07',to:'2026-12-13',observedAt:'2026-12-14T06:00:00.000Z'},{from:'2026-11-30',to:'2026-12-06',observedAt:'2026-12-07T06:00:00.000Z'}].map(row));
 const now=Date.parse('2026-12-15T08:00:00Z'),log:string[]=[],reads=()=>log.filter(t=>t.includes('noon_performance_snapshots')).length;
 const data=await readNoonPerformance(database(log),{startDate:'2026-12-07',endDate:'2026-12-13'},now);
 assert.equal(data.snapshot.evidence.previousRevenue.state,'AVAILABLE');assert.equal(reads(),2);
 log.length=0;const lens:any=await attachSnapshotTrends({platforms:[readNoonGrowth(data,new Date(now))]},database(log),now);
 assert.equal(reads(),1);assert.deepEqual(lens.platforms[0].rows[0].trend.weeks.map((w:any)=>w.complete),[false,false,true,true]);
});

test('the page keeps valid orders, shows unknown revenue as unknown and never charts it as zero',async()=>{
 await put([{from:early.from,to:early.to,observedAt:'2026-12-14T06:00:00.000Z',patch:[{day:early.to,zero:true}]}].map(row));
 const data=await readNoonPerformance(database(),{startDate:early.from,endDate:early.to},Date.parse('2026-12-20T08:00:00Z'));
 assert.equal(total(data.snapshot.reports,'ordersCount'),null);assert.equal(total(data.snapshot.reports,'revenue'),null);
 const context:any={Intl,Date,Map,Set,console,escapeHtml:String,formatTime:String};vm.createContext(context);vm.runInContext(fs.readFileSync('public/noon-performance.js','utf8'),context);
 const stores=data.snapshot.reports.filter((r:any)=>r.scope==='STORE'),core=context.NoonPerformanceCore,sum=core.aggregate(stores);
 assert.deepEqual([sum.orders,sum.revenue,sum.aov,sum.newOrders,sum.offline,sum.complaints],[null,null,null,null,null,null]);
 const daily=core.daily(stores);assert.equal(daily.length,7);assert.deepEqual([daily[6].ordersCount,daily[6].revenue,daily[6].AOV],[null,null,null]);
 const growth:any=readNoonGrowth(data,new Date('2026-12-15T08:00:00Z'));assert.ok(growth.rows.every((r:any)=>!r.eligible&&r.current.sales===null&&r.current.orders===null&&r.delta===null));
});

test('the page renders a period read from other reports, in every tab, with its source and no stale detail',async()=>{
 await put(main.snapshots.map(row));const data=await readNoonPerformance(database(),{startDate:early.from,endDate:early.to},Date.parse(main.now));
 assert.equal(data.snapshot.evidence.composed,true);
 const node:any={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>({textContent:''}),addEventListener:()=>{}};
 const context:any={Intl,Date,Map,Set,JSON,console,escapeHtml:String,formatTime:String,ago:String,noonSessionWarning:()=>'',storeIdentity:(x:any)=>({displayName:x.storeName,branch:x.storeName.split(' — ')[1]}),BranchLabels:{full:String},main:node,refreshState:node,document:{getElementById:(id:string)=>id==='npRefresh'?{}:null},setTimeout,clearTimeout,state:{tab:'noon-performance'}};
 vm.createContext(context);vm.runInContext(fs.readFileSync('public/noon-performance.js','utf8'),context);context.data=data;
 for(const view of ['sales','customers','operations']){
  vm.runInContext(`noonPerformanceState.cache=data;noonPerformanceState.view='${view}';paintNoonPerformance();`,context);
  assert.match(node.innerHTML,/Orders: from sum of Noon daily values|Orders: from Noon/,view);assert.match(node.innerHTML,/Revenue: from /,view);
  assert.match(node.innerHTML,/Not available for this period/,view);assert.doesNotMatch(node.innerHTML,/Top sellers|does not reconcile|Source update times|Rider wait distribution/,view);
 }
});

const growthPage=()=>{
 const context:any={globalThis:{} as any,document:{getElementById:()=>null},escapeHtml:(v:any)=>String(v),formatTime:(v:string)=>v};
 vm.createContext(context);const code=fs.readFileSync(new URL('../public/growth.js',import.meta.url),'utf8');
 // Only the constants and pure Noon helpers; the rest of the page needs a DOM.
 const part=(from:string,to:string)=>code.slice(code.indexOf(from),code.indexOf(to));
 vm.runInContext(part('const grEsc','function grRecommendationCard')+part('// Noon only: its figures','function grRows(platform){')+';globalThis.out={coverage:grNoonCoverage,excluded:grExcludedRow};',context);
 return context.globalThis.out??context.out;
};

test('Growth keeps confirmed orders of an unranked branch and names the missing metric, period and source',async()=>{
 const spec=(from:string,to:string,observedAt:string,patch?:any)=>({from,to,observedAt,...(patch?{patch}:{})});
 await put([spec('2026-12-07','2026-12-13','2026-12-14T06:00:00.000Z',[{revenue:0}]),spec('2026-11-30','2026-12-06','2026-12-07T06:00:00.000Z')].map(row));
 const now=Date.parse('2026-12-15T08:00:00Z'),log:string[]=[];
 const data=await readNoonPerformance(database(log),{startDate:'2026-12-07',endDate:'2026-12-13'},now),reads=log.length;
 const growth:any=readNoonGrowth(data,new Date(now)),page=growthPage(),r=growth.rows.find((x:any)=>x.current.orders>0);
 assert.equal(log.length,reads);assert.equal(r.eligible,false);assert.equal(r.reason,'METRICS_MISSING');assert.equal(r.delta,null);assert.equal(r.current.sales,null);
 const line=page.excluded(growth,{...r,displayName:'B'});
 assert.ok(line.includes(`Orders ${r.current.orders} (previous ${r.previous.orders})`));assert.match(line,/Not confirmed: current-week sales</);assert.match(line,/Sales — \(previous [\d,]+ AED\)/);
 const box=page.coverage(growth,growth.rows);
 assert.match(box,/Current-week orders<\/strong> 22 of 22 branches · Noon/);assert.match(box,/Current-week sales<\/strong> 0 of 22 branches · not confirmed/);assert.match(box,/Previous-week sales<\/strong> 22 of 22 branches/);
 // A branch user: counts follow the visible rows only, and no reason about other outlets travels with them.
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='test';
 try{
  const code=Object.keys(noonScope)[0]!,user={id:'u',username:'u',displayName:'U',role:'branch_manager',scopes:[{type:'branch' as const,key:'mine'}],mustChangePassword:false,isOwner:false};
  const scoped=await scopeNoonPerformance(data,user as any,async(input:any[])=>new Map(input.map(x=>[x.sourceType+'\0'+x.sourceId,{id:x.sourceId.endsWith(code)?'mine':'other',canonicalKey:'none',brand:'B',branch:'T',displayName:'T',active:true}])));
  const own:any=readNoonGrowth(scoped,new Date(now)),text=page.coverage(own,own.rows)+page.excluded(own,{...own.rows[0],displayName:'B'});
  assert.equal(own.rows.length,1);assert.match(text,/of 1 branches/);assert.ok(!/22|ZERO_REVENUE|NO_ELIGIBLE/.test(JSON.stringify(own.evidence)+text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g,'')));
 }finally{if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;}
});

test('an unfinished Noon period shows no figures as confirmed, and other platforms are unchanged',()=>{
 const page=growthPage(),r={displayName:'B',reason:'PERIOD_INCOMPLETE',current:{sales:5,orders:1},previous:{sales:4,orders:1}};
 assert.match(page.excluded({platform:'noon'},r),/Orders — \(previous —\)/);
 assert.equal(page.coverage({platform:'keeta'},[r]),'');assert.match(page.excluded({platform:'keeta'},r),/<span>Current sales 5 AED<\/span>/);
});

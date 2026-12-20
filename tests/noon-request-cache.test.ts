import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {enqueueNoonPerformance} from '../src/services/noon-performance-requests.ts';
import {noonScope} from '../src/services/noon-ratings.ts';

// Synthetic counts only. The clock is pinned: 2026-05-10 12:00 Dubai.
const NOW=Date.parse('2026-05-10T12:00:00+04:00');
const TODAY='2026-05-10',YESTERDAY='2026-05-09';
const day={startDate:YESTERDAY,endDate:YESTERDAY},week={startDate:'2026-05-03',endDate:YESTERDAY};
const today={startDate:TODAY,endDate:TODAY},throughToday={startDate:'2026-05-01',endDate:TODAY};
const at=(clock:string,date=TODAY)=>new Date(Date.parse(`${date}T${clock}+04:00`)).toISOString();
const user={id:'u1',role:'admin'} as any;

type Store={orders:unknown;sales:unknown};
type Options={orders?:(index:number)=>number;chart?:(index:number)=>number|undefined;store?:(index:number)=>Partial<Store>;reports?:(reports:any[])=>any[];payload?:Record<string,unknown>;column?:string;created?:string};
function reports(period:{startDate:string;endDate:string},options:Options){
 const brands=[...new Set(Object.values(noonScope).map(s=>s.restaurantId))];
 const days=Array.from({length:(Date.parse(period.endDate)-Date.parse(period.startDate))/86400000+1},(_,i)=>new Date(Date.parse(period.startDate)+i*86400000).toISOString().slice(0,10));
 const report=(restaurantId:string,scope:string,outletCode:string|null,v:Store,index=-1)=>({restaurantId,scope,outletCode,dashboard:{startDate:period.startDate,endDate:period.endDate,salesInsights:{mainInsights:{ordersCount:v.orders,revenue:v.sales},
  charts:days.flatMap(date=>{const count=date===YESTERDAY&&options.chart?options.chart(index):v.orders;return count===undefined?[]:[{day:date,ordersCount:count,revenue:(count as number)*10}];})}}});
 const stores=Object.entries(noonScope).map(([code,s],i)=>{const orders=options.orders?.(i)??(i%2?3:0);return report(s.restaurantId,'STORE',code,{orders,sales:orders*10,...options.store?.(i)},i);});
 const all=[...brands.map(id=>report(id,'BRAND',null,{orders:0,sales:0})),...stores];
 return options.reports?.(all)??all;
}

async function fixture(t:TestContext){
 t.mock.timers.enable({apis:['Date'],now:NOW});
 const db=new PGlite();
 await db.exec('CREATE TABLE noon_performance_snapshots(id uuid PRIMARY KEY,observed_at timestamptz NOT NULL,period_from date NOT NULL,period_to date NOT NULL,payload jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now())');
 let dispatched=0,n=0;
 const query=async(text:string,values?:unknown[])=>db.query(text,values as any[]) as Promise<{rows:any[]}>;
 const pool={query,connect:async()=>({query,release(){}})};
 const add=async(period:{startDate:string;endDate:string},observedAt:string,options:Options={})=>{
  const payload={version:1,observedAt,period,reports:reports(period,options),...options.payload};
  await db.query('INSERT INTO noon_performance_snapshots(id,observed_at,period_from,period_to,payload,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',[`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`,options.column??observedAt,period.startDate,period.endDate,JSON.stringify(payload),options.created??observedAt]);
 };
 const request=(period:{startDate:string;endDate:string})=>enqueueNoonPerformance(user,period,{NOON_GITHUB_DISPATCH_TOKEN:'fixture'},(async()=>{dispatched++;return new Response(null,{status:204});}) as typeof fetch,pool);
 /** Asserts the outcome on an empty request queue, then empties both tables. */
 const expect=async(cached:boolean,period:{startDate:string;endDate:string},label='')=>{
  const before=dispatched,result=await request(period);
  assert.deepEqual(result,cached?{status:'COMPLETE',cached:true}:{status:'QUEUED',deduplicated:false},label);
  assert.equal(dispatched-before,cached?0:1,label);
  await db.exec('DELETE FROM noon_performance_requests; DELETE FROM noon_performance_snapshots');
 };
 return {db,add,request,expect};
}

test('a recent, complete and ready snapshot is reused, including individual zero stores',async t=>{
 const f=await fixture(t);
 for(const period of [day,week]){await f.add(period,at('09:30:00'));await f.expect(true,period);}
});

test('the newest snapshot observed before the day was ready is not reused',async t=>{
 const f=await fixture(t);
 for(const [label,period,observed] of [['single day',day,at('09:29:59')],['single day after midnight',day,at('00:30:00')],['week',week,at('04:00:00')]] as const){
  await f.add(period,observed);await f.expect(false,period,label);
 }
});

test('an unconfirmed all-zero period and contradictory zeros are not reused',async t=>{
 const f=await fixture(t);
 await f.add(day,at('10:00:00'),{orders:()=>0});await f.expect(false,day,'all zero');
 await f.add(week,at('10:00:00'),{orders:()=>0});await f.expect(false,week,'all zero week');
 await f.add(day,at('10:00:00'),{store:i=>i===0?{orders:0,sales:25}:{}});await f.expect(false,day,'sales without orders');
});

test('a longer period with yesterday still at zero in its chart is not reused',async t=>{
 const f=await fixture(t);
 for(const period of [week,throughToday]){
  await f.add(period,at('09:31:00'),{chart:()=>0});await f.expect(false,period,'yesterday zero');
  await f.add(period,at('09:31:00'),{chart:()=>undefined});await f.expect(false,period,'yesterday missing');
 }
});

test('a newer invalid snapshot is not hidden by an older good one',async t=>{
 const f=await fixture(t);
 await f.add(day,at('09:40:00'));await f.add(day,at('11:00:00'),{orders:()=>0});
 await f.expect(false,day);
});

test('equal observation times follow the reader order: newest write wins',async t=>{
 const f=await fixture(t);
 await f.add(day,at('10:00:00'),{created:at('10:00:01')});
 await f.add(day,at('10:00:00'),{orders:()=>0,created:at('10:00:02')});
 await f.expect(false,day);
});

test('future, expired and contradictory timestamps are not reused',async t=>{
 const f=await fixture(t);
 await f.add(day,at('12:02:00'));await f.expect(false,day,'future');
 await f.add({startDate:'2026-05-07',endDate:'2026-05-07'},at('11:59:00','2026-05-09'));await f.expect(false,{startDate:'2026-05-07',endDate:'2026-05-07'},'older than 24 hours');
 await f.add(day,at('10:00:00'),{column:at('11:00:00')});await f.expect(false,day,'column and payload disagree');
 await f.add(day,at('10:00:00'),{payload:{observedAt:'not-a-time'}});await f.expect(false,day,'payload time invalid');
});

test('wrong period, wrong scope and missing values are not reused',async t=>{
 const f=await fixture(t),ready=at('10:00:00');
 const change=(edit:(all:any[])=>any[])=>({reports:edit});
 const cases:Record<string,Options>={
  'payload period':{payload:{period:week}},
  'report period':change(all=>all.map((r,i)=>i===3?{...r,dashboard:{...r.dashboard,startDate:'2026-05-08'}}:r)),
  'missing store':change(all=>all.slice(0,-1)),
  'duplicate store':change(all=>[...all.slice(0,-1),all.at(-2)]),
  'unknown outlet':change(all=>all.map((r,i)=>i===5?{...r,outletCode:'UNKNOWNOUTLET'}:r)),
  'outlet under the other restaurant':change(all=>all.map((r,i)=>i===2?{...r,restaurantId:all[1].restaurantId}:r)),
  'missing orders':{store:i=>i===0?{orders:undefined}:{}},
  'textual orders':{store:i=>i===0?{orders:'3'}:{}},
  'missing sales':{store:i=>i===0?{sales:undefined}:{}},
 };
 for(const [label,options] of Object.entries(cases)){await f.add(day,ready,options);await f.expect(false,day,label);}
});

test('a today-only request keeps its one hour cache without a readiness or positive order rule',async t=>{
 const f=await fixture(t);
 await f.add(today,at('11:30:00'),{orders:()=>0});await f.expect(true,today,'zeros early in the day');
 await f.add(today,at('10:59:00'));await f.expect(false,today,'older than one hour');
});

test('a multi-day request ending today needs its completed days to be ready',async t=>{
 const f=await fixture(t);
 await f.add(throughToday,at('11:30:00'));await f.expect(true,throughToday,'observed after 09:30');
 t.mock.timers.setTime(Date.parse(at('10:00:00')));
 await f.add(throughToday,at('09:15:00'));await f.expect(false,throughToday,'yesterday not ready when observed');
});

test('a queued request is still returned as a duplicate before the cache is considered',async t=>{
 const f=await fixture(t);
 assert.deepEqual(await f.request(day),{status:'QUEUED',deduplicated:false});
 assert.deepEqual(await f.request(day),{status:'QUEUED',deduplicated:true});
});

test('a cache miss still counts against the existing quota',async t=>{
 const f=await fixture(t);
 await f.request(day);
 await f.db.exec("UPDATE noon_performance_requests SET status='COMPLETE'");
 for(let i=1;i<6;i++){await f.request(day);await f.db.exec("UPDATE noon_performance_requests SET status='COMPLETE'");}
 await assert.rejects(f.request(day),/REQUEST_LIMIT_REACHED/);
});

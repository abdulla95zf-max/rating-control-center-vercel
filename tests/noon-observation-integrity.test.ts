import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {enqueueNoonPerformance,requestStatus,requestTable} from '../src/services/noon-performance-requests.ts';
import {noonScope} from '../src/services/noon-ratings.ts';

// Synthetic values only. The clock is pinned: 2026-05-10 12:00 Dubai.
const NOW=Date.parse('2026-05-10T12:00:00+04:00');
const period={startDate:'2026-05-09',endDate:'2026-05-09'};
const at=(offset:number)=>new Date(NOW+offset).toISOString();
const reports=()=>{
 const report=(restaurantId:string,scope:string,outletCode:string|null)=>({restaurantId,scope,outletCode,dashboard:{startDate:period.startDate,endDate:period.endDate,salesInsights:{mainInsights:{ordersCount:1,revenue:10},charts:[{day:period.startDate,ordersCount:1,revenue:10}]}}});
 return [...new Set(Object.values(noonScope).map(s=>s.restaurantId))].map(id=>report(id,'BRAND',null)).concat(Object.entries(noonScope).map(([code,s])=>report(s.restaurantId,'STORE',code)));
};

/** One saved snapshot; answers both what a new request does and what a finished one is reported as. */
async function outcome(column:string,payload:Record<string,unknown>){
 const db=new PGlite();
 await db.exec('CREATE TABLE noon_performance_snapshots(id uuid PRIMARY KEY,observed_at timestamptz NOT NULL,period_from date NOT NULL,period_to date NOT NULL,payload jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());'+requestTable);
 await db.query("INSERT INTO noon_performance_snapshots VALUES('00000000-0000-4000-8000-000000000001',$1,$2,$2,$3::jsonb,now())",[column,period.startDate,JSON.stringify({version:1,period,reports:reports(),...payload})]);
 await db.query("INSERT INTO noon_performance_requests(id,period_from,period_to,requested_by,status) VALUES('00000000-0000-4000-8000-000000000002',$1,$1,'u1','COMPLETE')",[period.startDate]);
 const query=async(text:string,values?:unknown[])=>db.query(text,values as any[]) as Promise<{rows:any[]}>;
 const status=await requestStatus(period,{query:(q:any)=>query(q.text,q.values)});
 const request=await enqueueNoonPerformance({id:'u1',role:'admin'} as any,period,{NOON_GITHUB_DISPATCH_TOKEN:'fixture'},(async()=>new Response(null,{status:204})) as typeof fetch,{query,connect:async()=>({query,release(){}})});
 await db.close();
 return [status!.status,status!.errorCode,request.status];
}
const accepted=['COMPLETE',null,'COMPLETE'],rejected=['FAILED','EVIDENCE_NOT_CONFIRMED','QUEUED'];
const same=(observedAt:string)=>outcome(observedAt,{observedAt});

test('an observation from the future is rejected by both the cache and the request status',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 assert.deepEqual(await same(at(0)),accepted,'now');
 assert.deepEqual(await same(at(-1000)),accepted,'one second ago');
 for(const ahead of [1,1000,59000,3600000])assert.deepEqual(await same(at(ahead)),rejected,ahead+' ms ahead');
});

test('row and payload must name the same instant',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 for(const [column,payload] of [[at(-60000),at(-59000)],[at(-60000),at(-61000)],[at(-60000),at(1000)],[at(1000),at(-60000)],[at(-60000),at(-59999)]]){
  assert.deepEqual(await outcome(column,{observedAt:payload}),rejected,column+' / '+payload);
 }
 assert.deepEqual(await outcome('2026-05-10T07:59:00.000Z',{observedAt:'2026-05-10T11:59:00.000+04:00'}),accepted,'same instant, other offset');
});

test('an invalid observation is never accepted',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 for(const observedAt of [undefined,null,'','not-a-time',NOW-60000,{}]){
  assert.deepEqual(await outcome(at(-60000),{observedAt}),rejected,String(JSON.stringify(observedAt)));
 }
 for(const column of ['infinity','-infinity'])assert.deepEqual(await outcome(column,{observedAt:at(-60000)}),rejected,column);
});

test('the request status has no age limit, unlike the cache',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW+30*86400000});
 assert.deepEqual(await same(at(0)),['COMPLETE',null,'QUEUED'],'thirty days later: still the history, no longer reusable');
});

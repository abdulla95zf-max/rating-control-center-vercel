import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {PostgresNoonSchedulerStore,runNoonScheduler,type NoonSchedulerGithub} from '../src/services/noon-scheduler.ts';
import {noonScope} from '../src/services/noon-ratings.ts';

// Synthetic values only. The slot runs at 09:47 Dubai on 2026-05-10; the judged day is 2026-05-09.
const NOW=Date.parse('2026-05-10T09:47:00+04:00'),D='2026-05-09';
const at=(offset:number)=>new Date(NOW+offset).toISOString();
const reports=()=>{
 const report=(restaurantId:string,scope:string,outletCode:string|null)=>({restaurantId,scope,outletCode,dashboard:{startDate:D,endDate:D,salesInsights:{mainInsights:{ordersCount:1,revenue:10}}}});
 return [...new Set(Object.values(noonScope).map(s=>s.restaurantId))].map(id=>report(id,'BRAND',null)).concat(Object.entries(noonScope).map(([code,s])=>report(s.restaurantId,'STORE',code)));
};

test('only a sound observation settles the day; otherwise recovery is still dispatched',async()=>{
 const db=new PGlite();
 await db.exec('CREATE TABLE noon_performance_snapshots(id uuid PRIMARY KEY,observed_at timestamptz NOT NULL,period_from date NOT NULL,period_to date NOT NULL,payload jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now())');
 const real=new PostgresNoonSchedulerStore(()=>({query:async({text,values}:any)=>db.query(text,values) as Promise<{rows:any[]}>}));
 const save=async(column:string,observedAt:unknown)=>{
  await db.exec('DELETE FROM noon_performance_snapshots');
  await db.query("INSERT INTO noon_performance_snapshots VALUES('00000000-0000-4000-8000-000000000001',$1,$2,$2,$3::jsonb,now())",[column,D,JSON.stringify({version:1,observedAt,period:{startDate:D,endDate:D},reports:reports()})]);
 };
 const run=async()=>{
  const dispatched:string[]=[];
  // Everything but the evidence is eligible for a recovery dispatch.
  const store:any={read:async()=>null,settled:(date:string,now:number)=>real.settled(date,now),session:async()=>({status:'READY',updatedAt:NOW,expired:false}),outcome:async()=>null,claim:async()=>true,finish:async()=>{}};
  const github:NoonSchedulerGithub={busy:async()=>false,dispatch:async slot=>{dispatched.push(slot.slot);return {state:'ACCEPTED',runId:null};}};
  return {code:(await runNoonScheduler(store,github,NOW,undefined,()=>NOW)).code,dispatched:dispatched.length};
 };
 await save(at(-60000),at(-60000));
 assert.deepEqual(await run(),{code:'ALREADY_SETTLED',dispatched:0});
 for(const [name,column,payload] of [['one second ahead',at(1000),at(1000)],['59 seconds ahead',at(59000),at(59000)],['payload differs',at(-60000),at(-59000)],['payload invalid',at(-60000),'not-a-time'],['payload missing',at(-60000),undefined],['column infinite','infinity',at(-60000)]] as const){
  await save(column,payload);
  assert.deepEqual(await run(),{code:'DISPATCHED',dispatched:1},name);
 }
});

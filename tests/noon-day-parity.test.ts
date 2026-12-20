import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {noonObservedYesterday,noonPeriodState,noonReportProjection} from '../src/services/noon-daily-evidence.ts';
import {requestStatus} from '../src/services/noon-performance-requests.ts';
import {noonScope} from '../src/services/noon-ratings.ts';

// The same synthetic cases the collector asserts; RCC must never accept what the collector would not.
const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/noon-day-parity.json',import.meta.url),'utf8'));
const D=fixture.date;
const periods={day:{startDate:D,endDate:D},week:{startDate:'2026-05-03',endDate:D}};
function payload(entry:any,period:{startDate:string;endDate:string},kind:string){
 const observedAt=new Date(`${fixture.observedDate}T${entry.observedTime??'09:35:00'}+04:00`).toISOString();
 const report=(restaurantId:string,scope:string,outletCode:string|null,main:any,charts:any[])=>({restaurantId,scope,outletCode,dashboard:{...period,salesInsights:{mainInsights:main,charts}}});
 const stores=Object.entries(noonScope).map(([code,s],i)=>{
  const given=entry.outlets&&i in entry.outlets?entry.outlets[i]:'default' in entry?entry.default:[3,30];
  const value=given==='duplicate'?[3,30]:given;
  const point=value?{ordersCount:value[0],...(value[1]===null?{}:{revenue:value[1]})}:undefined;
  const charts=point?Array.from({length:given==='duplicate'?2:1},()=>({day:D,...point})):[];
  return report(s.restaurantId,'STORE',code,kind==='day'?point:{ordersCount:90,revenue:900},charts);
 });
 const brands=[...new Set(Object.values(noonScope).map(s=>s.restaurantId))].map(id=>report(id,'BRAND',null,{ordersCount:90,revenue:900},[]));
 return {observedAt,period,reports:[...brands,...stores]};
}
async function database(){
 const db=new PGlite();
 await db.exec(`CREATE TABLE noon_performance_snapshots(id serial PRIMARY KEY,observed_at timestamptz,period_from date,period_to date,payload jsonb,created_at timestamptz DEFAULT now());
  CREATE TABLE noon_performance_requests(id serial PRIMARY KEY,period_from date,period_to date,status text,error_code text,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now())`);
 const save=async(value:any)=>{await db.exec('DELETE FROM noon_performance_snapshots');await db.query('INSERT INTO noon_performance_snapshots(observed_at,period_from,period_to,payload) VALUES($1,$2,$3,$4::jsonb)',[value.observedAt,value.period.startDate,value.period.endDate,JSON.stringify(value)]);};
 const client={query:(q:any)=>db.query(q.text,q.values) as Promise<{rows:any[]}>};
 return {db,save,client};
}

test('the shared cases are judged here exactly as by the collector',async()=>{
 const f=await database();
 for(const entry of fixture.cases)for(const kind of entry.only?[entry.only]:['day','week'] as const){
  const period=periods[kind as 'day'|'week'];await f.save(payload(entry,period,kind));
  const row=(await f.db.query<any>(`SELECT observed_at,${noonReportProjection('payload',noonObservedYesterday('observed_at'))} AS reports FROM noon_performance_snapshots`)).rows[0];
  const state=noonPeriodState({periodFrom:period.startDate,periodTo:period.endDate,observedAt:new Date(row.observed_at).getTime(),reports:row.reports},period.startDate,period.endDate,fixture.observedDate);
  assert.equal(state==='VALID',entry.valid,`${entry.name} / ${kind}: ${state}`);
 }
});

test('a request the collector marked complete is reported complete only over complete evidence',async()=>{
 const f=await database();
 for(const kind of ['day','week'] as const){
  const period=periods[kind];
  await f.db.query("INSERT INTO noon_performance_requests(period_from,period_to,status) VALUES($1,$2,'COMPLETE')",[period.startDate,period.endDate]);
  assert.equal((await requestStatus(period,f.client))!.errorCode,'EVIDENCE_MISSING','no saved report');
  for(const entry of fixture.cases.filter((c:any)=>!c.only)){
   await f.save(payload(entry,period,kind));
   assert.equal((await requestStatus(period,f.client))!.status,entry.valid?'COMPLETE':'FAILED',entry.name+' / '+kind);
  }
 }
});

test('a finished request keeps its meaning on later days',async()=>{
 const f=await database(),period=periods.week,real=Date.now;
 await f.db.query("INSERT INTO noon_performance_requests(period_from,period_to,status) VALUES($1,$2,'COMPLETE')",[period.startDate,period.endDate]);
 await f.save(payload(fixture.cases[2],period,'week'));
 try{for(const later of ['2026-05-11','2026-06-01']){Date.now=()=>Date.parse(later+'T12:00:00+04:00');assert.equal((await requestStatus(period,f.client))!.status,'FAILED',later);}}
 finally{Date.now=real;}
});

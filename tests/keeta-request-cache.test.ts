import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {enqueueKeetaPerformance,periodTable} from '../src/services/keeta-performance-requests.ts';

// Synthetic identities and counts only. Dates are relative to now because the TTL uses the real clock.
const dubai=(offset:number)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+offset*86_400_000));
const DAY=dubai(-3),period={startDate:DAY,endDate:DAY},month={startDate:dubai(-32),endDate:DAY};
const hoursAgo=(h:number)=>new Date(Date.now()-h*3_600_000).toISOString();
const readiness=(date:string,offsetMs=0)=>new Date(Date.parse(date+'T03:00:00Z')+86_400_000+offsetMs).toISOString();
const user={id:'u1',role:'admin'} as any;

async function fixture(options:{legacy?:boolean;shops?:boolean}={}){
 const db=new PGlite();
 await db.exec(periodTable);
 if(!options.legacy)await db.exec("ALTER TABLE keeta_performance_period_snapshots ADD COLUMN account_key text NOT NULL DEFAULT 'kabab-fareej'");
 if(options.shops!==false)await db.exec("CREATE TABLE keeta_account_shops(shop_id text PRIMARY KEY,account_key text NOT NULL); INSERT INTO keeta_account_shops VALUES('1','kabab-fareej'),('2','kabab-fareej'),('8','frb-kabab'),('9','frb-kabab')");
 const statements:string[]=[];let dispatched=0;
 const query=async(t:string,v?:unknown[])=>{statements.push(t);return db.query(t,v as any[]) as Promise<{rows:any[]}>;};
 const pool={query,connect:async()=>({query,release(){}})};
 let n=0;
 const add=async(orders:Array<number|null>,observedAt:string,extra:{account?:string;range?:{startDate:string;endDate:string};ids?:string[];payload?:any}={})=>{
  const range=extra.range??period,ids=extra.ids??(extra.account==='frb-kabab'?['8','9']:['1','2']);
  const payload={periodFrom:range.startDate,periodTo:range.endDate,observedAt,coverage:{business:true,service:true},items:[],customers:{},shops:orders.map((o,i)=>({shopId:ids[i],business:{shop_valid_order_num:o}})),...extra.payload};
  const values:unknown[]=[`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`,range.startDate,range.endDate,observedAt,JSON.stringify(payload)];
  await db.query(extra.account?'INSERT INTO keeta_performance_period_snapshots(id,period_from,period_to,observed_at,payload,account_key) VALUES($1,$2,$3,$4,$5::jsonb,$6)':'INSERT INTO keeta_performance_period_snapshots(id,period_from,period_to,observed_at,payload) VALUES($1,$2,$3,$4,$5::jsonb)',extra.account?[...values,extra.account]:values);
 };
 const request=(range=period)=>enqueueKeetaPerformance(user,range,{KEETA_GITHUB_DISPATCH_TOKEN:'fixture'},(async()=>{dispatched++;return new Response(null,{status:204});}) as typeof fetch,pool);
 /** Asserts the outcome on a fresh request queue, then clears it. */
 const expect=async(cached:boolean,range=period)=>{
  const before=dispatched,result:any=await request(range);
  const rows=(await db.query<any>('SELECT status FROM keeta_performance_requests')).rows;
  if(cached){assert.deepEqual(result,{status:'COMPLETE',cached:true});assert.equal(dispatched,before);assert.equal(rows.length,0);}
  else{assert.deepEqual(result,{status:'QUEUED',deduplicated:false});assert.equal(dispatched,before+1);assert.deepEqual(rows,[{status:'QUEUED'}]);}
  await db.exec('DELETE FROM keeta_performance_requests');
 };
 const clear=()=>db.exec('DELETE FROM keeta_performance_period_snapshots');
 return {db,add,request,expect,clear,statements,dispatched:()=>dispatched};
}

test('another account never satisfies a request for the primary account',async()=>{
 const f=await fixture();
 await f.add([5,5],hoursAgo(1),{account:'frb-kabab'});
 await f.expect(false);
 // A newer other-account row does not hide the primary account's own evidence either.
 await f.add([4,0],hoursAgo(2),{account:'kabab-fareej'});
 await f.expect(true);
 await f.db.close();
});

test('partial, premature, unconfirmed and structurally incomplete daily evidence is never cached as complete',async()=>{
 const f=await fixture();
 const cases:Array<[string,()=>Promise<void>]>=[
  ['partial',()=>f.add([4,null],hoursAgo(1))],
  ['missing shop',()=>f.add([4],hoursAgo(1))],
  ['foreign shop',()=>f.add([4,2],hoursAgo(1),{ids:['1','8']})],
  ['duplicate shop',()=>f.add([4,2],hoursAgo(1),{ids:['1','1']})],
  ['all zero',()=>f.add([0,0],hoursAgo(1))],
  ['no operations coverage',()=>f.add([4,2],hoursAgo(1),{payload:{coverage:{business:false,service:true}}})],
  ['no coverage',()=>f.add([4,2],hoursAgo(1),{payload:{coverage:undefined}})],
  ['unreadable',()=>f.add([4,2],hoursAgo(1),{payload:{items:undefined}})],
  ['payload of another day',()=>f.add([4,2],hoursAgo(1),{payload:{periodFrom:dubai(-4)}})],
 ];
 for(const [name,seed] of cases){await f.clear();await seed();await f.expect(false).catch(e=>{throw Error(name+': '+e.message);});}
 await f.db.close();
});

test('an early snapshot is unsettled until 07:00 Dubai of the next day',async t=>{
 // 10:00 Dubai on the day after the report, so both observations are within the TTL.
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-08T06:00:00Z')});
 const yesterday={startDate:'2026-10-07',endDate:'2026-10-07'},f=await fixture();
 await f.add([4,2],readiness(yesterday.startDate,-60_000),{range:yesterday});await f.expect(false,yesterday);
 await f.clear();await f.add([4,2],readiness(yesterday.startDate),{range:yesterday});await f.expect(true,yesterday);
 await f.db.close();
});

test('settled evidence is reused within the TTL; expired, future and invalid times are not',async()=>{
 const f=await fixture();
 await f.add([4,0],hoursAgo(1));await f.expect(true);
 await f.clear();await f.add([4,0],hoursAgo(23.9));await f.expect(true);
 for(const at of [hoursAgo(24.1),hoursAgo(-1),'infinity']){await f.clear();await f.add([4,2],at);await f.expect(false);}
 // The column, not the payload's own claim, decides freshness.
 await f.clear();await f.add([4,2],hoursAgo(30),{payload:{observedAt:hoursAgo(0)}});await f.expect(false);
 // Only the newest revision counts: a newer placeholder is what readers show.
 await f.clear();await f.add([4,2],hoursAgo(2));await f.add([0,0],hoursAgo(1));await f.expect(false);
 assert.ok(!f.statements.some(s=>/SELECT\s+payload\s*,|SELECT \* FROM keeta_performance_period/.test(s)));
 await f.db.close();
});

test('pending requests are still deduplicated before the cache, and quotas are unchanged',async()=>{
 const f=await fixture();
 assert.equal((await f.request() as any).status,'QUEUED');
 assert.deepEqual(await f.request(),{status:'QUEUED',deduplicated:true});
 assert.equal(f.dispatched(),1);
 await f.db.exec('DELETE FROM keeta_performance_requests');
 const seed=(count:number,by:string,status:string)=>f.db.query("INSERT INTO keeta_performance_requests(id,period_from,period_to,requested_by,status) SELECT gen_random_uuid(),'2000-01-01','2000-01-01',$2,$3 FROM generate_series(1,$1)",[count,by,status]);
 for(const [count,by,status] of [[6,'u1','COMPLETE'],[12,'other','FAILED'],[3,'other','QUEUED']] as const){
  await f.db.exec('DELETE FROM keeta_performance_requests');await seed(count,by,status);
  await assert.rejects(f.request(),/REQUEST_LIMIT_REACHED/);
 }
 assert.equal(f.dispatched(),1);
 // Valid evidence is answered without spending quota.
 await f.add([4,2],hoursAgo(1));assert.deepEqual(await f.request(),{status:'COMPLETE',cached:true});
 await f.db.close();
});

test('multi-day hits need the same account scope and complete operations; items and customers are not required',async()=>{
 const f=await fixture();
 await f.add([40,20],hoursAgo(1),{account:'frb-kabab',range:month});await f.expect(false,month);
 await f.add([40,null],hoursAgo(1),{range:month});await f.expect(false,month);
 await f.clear();await f.add([0,0],hoursAgo(1),{range:month});await f.expect(false,month);
 await f.clear();await f.add([40,20],hoursAgo(1),{range:month,payload:{coverage:{business:true,service:true,items:false,customers:0}}});await f.expect(true,month);
 // An exact range only: the same rows never answer a neighbouring period.
 await f.expect(false,{startDate:dubai(-31),endDate:DAY});
 await f.db.close();
});

test('legacy rows without an account column belong to the primary account; unknown scope enqueues',async()=>{
 const legacy=await fixture({legacy:true});
 await legacy.add([4,2],hoursAgo(1));await legacy.expect(true);
 await legacy.db.close();
 const unscoped=await fixture({shops:false});
 await unscoped.add([4,2],hoursAgo(1));await unscoped.expect(false);
 await unscoped.db.close();
});

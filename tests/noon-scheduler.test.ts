import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Readable} from 'node:stream';
import {PGlite} from '@electric-sql/pglite';
import {createNoonSchedulerHandler,dueNoonSlot,runNoonScheduler,PostgresNoonSchedulerStore,type NoonSchedulerGithub} from '../src/services/noon-scheduler.ts';
import {readEmergencySeries} from '../src/services/order-emergency-reader.ts';
import {noonScope} from '../src/services/noon-ratings.ts';

// Synthetic counts only. The report date is 2026-05-09.
const D='2026-05-09';
const dubai=(clock:string,date='2026-05-10')=>Date.parse(`${date}T${clock}+04:00`);
const iso=(clock:string)=>new Date(dubai(clock)).toISOString();

async function fixture(options:{session?:string|null;expired?:boolean|null;updated?:string}={}){
 const db=new PGlite();
 await db.exec(fs.readFileSync(new URL('../docs/noon-scheduler.sql',import.meta.url),'utf8'));
 await db.exec(`CREATE TABLE noon_performance_snapshots(id uuid PRIMARY KEY,observed_at timestamptz NOT NULL,period_from date NOT NULL,period_to date NOT NULL,payload jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE noon_browser_session(id integer PRIMARY KEY,status text NOT NULL,envelope text NOT NULL,updated_at timestamptz NOT NULL);
  CREATE TABLE noon_session_health(id integer PRIMARY KEY,expired boolean NOT NULL)`);
 const status=options.session===undefined?'READY':options.session,expired=options.expired===undefined?false:options.expired;
 if(status)await db.query("INSERT INTO noon_browser_session VALUES(1,$1,'unread',$2)",[status,options.updated??iso('09:25:00')]);
 if(expired!==null)await db.query('INSERT INTO noon_session_health VALUES(1,$1)',[expired]);
 const statements:string[]=[];
 const database={query:async({text,values}:any)=>{statements.push(text);return db.query(text,values) as Promise<{rows:any[]}>;}};
 const store=new PostgresNoonSchedulerStore(()=>database);
 const dispatched:string[]=[];let busy=false,answer:'ACCEPTED'|'UNKNOWN'|'REJECTED'|'DEFERRED'='ACCEPTED';
 const github:NoonSchedulerGithub={busy:async()=>busy,dispatch:async slot=>{dispatched.push(slot.date+'/'+slot.slot);return {state:answer,runId:null};}};
 let n=0;
 const save=async(observedAt:string,orders:(i:number)=>number=i=>i%2?3:0,sales:(i:number)=>number=i=>orders(i)*10)=>{
  const report=(restaurantId:string,scope:string,outletCode:string|null,o:number,s:number)=>({restaurantId,scope,outletCode,dashboard:{startDate:D,endDate:D,salesInsights:{mainInsights:{ordersCount:o,revenue:s}}}});
  const reports=[...new Set(Object.values(noonScope).map(x=>x.restaurantId))].map(id=>report(id,'BRAND',null,0,0))
   .concat(Object.entries(noonScope).map(([code,x],i)=>report(x.restaurantId,'STORE',code,orders(i),sales(i))));
  await db.query('INSERT INTO noon_performance_snapshots VALUES($1,$2,$3,$3,$4::jsonb,$2)',[`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`,observedAt,D,JSON.stringify({version:1,observedAt,period:{startDate:D,endDate:D},reports})]);
 };
 const outcome=(value:string,slot='initial')=>db.query('INSERT INTO noon_daily_order_outcomes(target_date,slot,outcome) VALUES($1,$2,$3)',[D,slot,value]);
 const run=(clock:string)=>runNoonScheduler(store,github,dubai(clock),undefined,()=>dubai(clock));
 return {db,store,github,run,save,outcome,dispatched,statements,setBusy:(v:boolean)=>{busy=v;},setAnswer:(v:typeof answer)=>{answer=v;}};
}

test('slots open at 09:32 and 09:47 Dubai for yesterday and close on time',()=>{
 assert.equal(dueNoonSlot(dubai('09:31:59')),null);
 for(const clock of ['09:32:00','09:37:00','09:41:59'])assert.deepEqual([dueNoonSlot(dubai(clock))!.slot,dueNoonSlot(dubai(clock))!.date],['initial',D]);
 assert.equal(dueNoonSlot(dubai('09:42:00')),null);
 for(const clock of ['09:47:00','09:52:00','09:53:59'])assert.equal(dueNoonSlot(dubai(clock))!.slot,'recovery');
 assert.equal(dueNoonSlot(dubai('09:54:00')),null);
 assert.equal(dueNoonSlot(Number.NaN),null);
});

test('outside a window nothing is read or dispatched',async()=>{
 const f=await fixture();
 assert.deepEqual(await f.run('09:00:00'),{code:'NOT_DUE'});
 assert.deepEqual(f.statements,[]);assert.deepEqual(f.dispatched,[]);
});

test('the initial slot dispatches once; the fallback tick and a concurrent call do not repeat it',async()=>{
 const f=await fixture();
 const [a,b]=await Promise.all([f.run('09:32:00'),f.run('09:32:00')]);
 assert.deepEqual([a.code,b.code].sort(),['ALREADY_DISPATCHED','DISPATCHED']);
 assert.equal((await f.run('09:37:00')).code,'ALREADY_DISPATCHED');
 assert.deepEqual(f.dispatched,[D+'/initial']);
 assert.ok(!f.statements.some(s=>s.includes('envelope')));
});

test('trustworthy evidence is left alone; early, all-zero and contradictory snapshots are not',async()=>{
 const good=await fixture();await good.save(iso('09:30:00'));
 assert.equal((await good.run('09:32:00')).code,'ALREADY_SETTLED');
 for(const bad of [(f:any)=>f.save(iso('09:29:00')),(f:any)=>f.save(iso('09:31:00'),()=>0),(f:any)=>f.save(iso('09:31:00'),undefined,()=>5)]){
  const f=await fixture();await bad(f);
  assert.equal((await f.run('09:32:00')).code,'DISPATCHED');
 }
});

test('a busy workflow or a rotating session claims nothing, so the fallback tick can still run',async()=>{
 const f=await fixture();f.setBusy(true);
 assert.equal((await f.run('09:32:00')).code,'BUSY');
 f.setBusy(false);assert.equal((await f.run('09:37:00')).code,'DISPATCHED');
 const rotating=await fixture({session:'ROTATING'});
 assert.equal((await rotating.run('09:32:00')).code,'BUSY');assert.deepEqual(rotating.dispatched,[]);
});

test('a session left rotating by a crashed run is reported instead of waiting forever',async()=>{
 const stuck=await fixture({session:'ROTATING',updated:iso('09:11:00')});
 const result=await stuck.run('09:32:00') as any;
 assert.deepEqual([result.code,result.reason],['REVIEW_REQUIRED','SESSION_STUCK']);assert.deepEqual(stuck.dispatched,[]);
});

test('the session must be in a known eligible state',async()=>{
 for(const [options,reason] of [[{expired:true},'SESSION_EXPIRED'],[{expired:null},'SESSION_UNKNOWN'],[{session:null},'SESSION_UNKNOWN']] as const){
  const f=await fixture(options);
  assert.equal(((await f.run('09:32:00')) as any).reason,reason);assert.deepEqual(f.dispatched,[]);
 }
 const uncertain=await fixture({session:'UNCERTAIN'});
 assert.equal((await uncertain.run('09:32:00')).code,'DISPATCHED');
});

test('recovery follows only a retryable reported outcome, once',async()=>{
 for(const value of ['ALL_ZERO_UNCONFIRMED','PARTIAL','BUSY','TRANSIENT_FAILURE']){
  const f=await fixture();await f.run('09:32:00');await f.outcome(value);
  assert.equal((await f.run('09:47:00')).code,'DISPATCHED',value);
  assert.equal((await f.run('09:52:00')).code,'ALREADY_DISPATCHED');
  assert.equal(f.dispatched.length,2);
 }
 for(const value of ['AUTH_FAILED','CONFIG_FAILED','SCOPE_MISMATCH','FAILED','RUNNING','COMPLETE',undefined]){
  const f=await fixture();await f.run('09:32:00');if(value)await f.outcome(value);
  assert.equal(((await f.run('09:47:00')) as any).reason,'RECOVERY_BLOCKED',String(value));
  assert.equal(f.dispatched.length,1);
 }
});

test('a browser start timeout allows the one recovery dispatch and relaxes no other limit',async()=>{
 // What the collector records: the class decides, the code only explains it.
 const reported=async(outcome:string,options:Parameters<typeof fixture>[0]={})=>{
  const f=await fixture(options);await f.run('09:32:00');
  await f.db.query("INSERT INTO noon_daily_order_outcomes(target_date,slot,outcome,code,finished_at) VALUES($1,'initial',$2,'BROWSER_START_TIMEOUT',$3)",[D,outcome,iso('09:35:00')]);
  return f;
 };
 const f=await reported('TRANSIENT_FAILURE');
 for(const clock of ['09:42:00','09:46:59'])assert.equal((await f.run(clock)).code,'NOT_DUE');
 assert.equal((await f.run('09:47:00')).code,'DISPATCHED');
 assert.equal((await f.run('09:52:00')).code,'ALREADY_DISPATCHED');
 assert.equal((await f.run('09:54:00')).code,'NOT_DUE');
 assert.deepEqual(f.dispatched,[D+'/initial',D+'/recovery']);
 // An unclassified report of the same code, as from a collector without the change, still blocks.
 const unclassified=await reported('FAILED');
 assert.equal(((await unclassified.run('09:47:00')) as any).reason,'RECOVERY_BLOCKED');assert.equal(unclassified.dispatched.length,1);
 // Recovery has no password, so a session that was already uncertain stays ineligible.
 const uncertain=await reported('TRANSIENT_FAILURE',{session:'UNCERTAIN'});
 assert.equal(((await uncertain.run('09:47:00')) as any).reason,'SESSION_NOT_ELIGIBLE');assert.equal(uncertain.dispatched.length,1);
});

test('with no initial dispatch at all, recovery is the first attempt and still needs a ready session',async()=>{
 const none=await fixture();none.setBusy(true);
 assert.equal((await none.run('09:32:00')).code,'BUSY');none.setBusy(false);
 assert.equal((await none.run('09:47:00')).code,'DISPATCHED');
 assert.deepEqual(none.dispatched,[D+'/recovery']);
 const uncertainOnly=await fixture({session:'UNCERTAIN'});
 assert.equal(((await uncertainOnly.run('09:47:00')) as any).reason,'SESSION_NOT_ELIGIBLE');
});

test('without an initial ledger row recovery still obeys every authentication and session guard',async()=>{
 for(const [options,expected] of [[{expired:true},'SESSION_EXPIRED'],[{expired:null},'SESSION_UNKNOWN'],[{session:null},'SESSION_UNKNOWN'],[{session:'UNCERTAIN'},'SESSION_NOT_ELIGIBLE'],[{session:'ROTATING',updated:iso('09:11:00')},'SESSION_STUCK']] as const){
  const f=await fixture(options);
  assert.equal(((await f.run('09:47:00')) as any).reason,expected);assert.deepEqual(f.dispatched,[]);
 }
 for(const value of ['AUTH_FAILED','CONFIG_FAILED','SCOPE_MISMATCH','FAILED','RUNNING']){
  const f=await fixture();await f.outcome(value);
  assert.equal(((await f.run('09:47:00')) as any).reason,'RECOVERY_BLOCKED',value);assert.deepEqual(f.dispatched,[]);
 }
});

test('recovery never replays an ambiguous or refused initial attempt, and never logs in',async()=>{
 for(const [answer,reason] of [['UNKNOWN','INITIAL_AMBIGUOUS'],['REJECTED','INITIAL_REJECTED']] as const){
  const f=await fixture();f.setAnswer(answer);await f.run('09:32:00');
  assert.equal(((await f.run('09:47:00')) as any).reason,reason);assert.equal(f.dispatched.length,1);
 }
 const uncertain=await fixture({session:'UNCERTAIN'});await uncertain.run('09:32:00');await uncertain.outcome('TRANSIENT_FAILURE');
 assert.equal(((await uncertain.run('09:47:00')) as any).reason,'SESSION_NOT_ELIGIBLE');
 const deferred=await fixture();deferred.setAnswer('DEFERRED');await deferred.run('09:32:00');deferred.setAnswer('ACCEPTED');
 assert.equal((await deferred.run('09:47:00')).code,'DISPATCHED');
});

test('what the scheduler calls settled, the daily report reads as usable',async()=>{
 const f=await fixture();
 await f.db.exec("CREATE TABLE dashboard_branches(id text PRIMARY KEY,canonical_key text,brand text,display_name text,active boolean);CREATE TABLE dashboard_branch_sources(branch_id text,source_type text,source_id text)");
 let n=0;for(const [code,x] of Object.entries(noonScope)){const id='b'+n++;await f.db.query('INSERT INTO dashboard_branches VALUES($1,$1,$2,$3,true)',[id,x.brand,x.location]);await f.db.query("INSERT INTO dashboard_branch_sources VALUES($1,'rating:noon',$2)",[id,`NOON;${x.restaurantId};${code}`]);}
 await f.save(iso('09:35:00'));
 assert.equal(await f.store.settled(D,dubai('09:40:00')),true);
 const {series}=await readEmergencySeries({query:async(q:any)=>f.db.query(q.text,q.values) as any},new Date(dubai('09:40:00')),{NOON_RATINGS_ENABLED:'true'} as any,1);
 const points=series.filter(s=>s.platform==='noon').map(s=>s.points.find(p=>p.date===D));
 assert.equal(points.length,22);assert.ok(points.every(p=>p?.complete));
});

const call=async(env:Record<string,string>,{method='POST',url='/api/config?scheduler=noon',authorization='Bearer '+'s'.repeat(40),now=dubai('09:00:00'),fetcher=(async()=>assert.fail('No GitHub call')) as any,store={} as any}={})=>{
 const request:any=Readable.from([]);request.method=method;request.url=url;request.headers={authorization};
 let status=0,body='';const response:any={setHeader(){},set statusCode(v:number){status=v;},end(v:string){body=v;}};
 await createNoonSchedulerHandler(env as any,fetcher,store,()=>now)(request,response);
 return {status,body:JSON.parse(body)};
};
const enabled={NOON_SCHEDULER_SECRET:'s'.repeat(40),NOON_SCHEDULER_ENABLED:'1',NOON_GITHUB_DISPATCH_TOKEN:'fixture-token'};

test('the endpoint is closed by default and checks the secret before anything else',async()=>{
 assert.equal((await call({})).status,401);
 assert.equal((await call(enabled,{authorization:'Bearer wrong'})).status,401);
 assert.equal((await call({...enabled,NOON_SCHEDULER_ENABLED:''})).body.error,'SCHEDULER_DISABLED');
 assert.equal((await call({...enabled,NOON_GITHUB_DISPATCH_TOKEN:''})).body.error,'SCHEDULER_NOT_CONFIGURED');
 assert.equal((await call(enabled,{method:'GET'})).status,405);
 assert.equal((await call(enabled,{url:'/api/config?scheduler=noon&x=1'})).status,400);
 assert.deepEqual((await call(enabled)).body,{code:'NOT_DUE'});
});

test('the dispatch carries only the report date and slot, and a missing table fails closed',async()=>{
 const f=await fixture(),calls:any[]=[];
 const fetcher=(async(url:string,init:any)=>{calls.push({url,init});return url.includes('dispatches')?new Response(null,{status:204}):Response.json({workflow_runs:[]});}) as typeof fetch;
 const result=await call(enabled,{now:dubai('09:32:00'),fetcher,store:f.store});
 assert.equal(result.body.code,'DISPATCHED');
 const post=calls.find(c=>c.init.method==='POST');
 assert.match(post.url,/noon-rating-monitor-cloud\/actions\/workflows\/noon-performance-collector\.yml\/dispatches$/);
 assert.deepEqual(JSON.parse(post.init.body),{ref:'main',inputs:{target_date:D,scheduler_slot:'initial'}});
 await f.db.exec('DROP TABLE dashboard_noon_scheduler');
 assert.equal((await call(enabled,{now:dubai('09:32:00'),fetcher,store:f.store})).body.error,'LEDGER_NOT_MIGRATED');
});

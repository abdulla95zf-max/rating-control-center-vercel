import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {createCloudHandler} from '../src/cloud-api.ts';
import {settledKeetaDay} from '../src/services/keeta-daily-evidence.ts';
import {dueKeetaSlot,runKeetaScheduler,initialSlotAt,keetaSchedulerGithub,createKeetaSchedulerHandler,PostgresKeetaSchedulerStore,KEETA_ACCOUNTS,type KeetaSchedulerStore,type KeetaSchedulerGithub,type KeetaSlot,type LedgerRow} from '../src/services/keeta-scheduler.ts';

// Synthetic identities and counts only.
const D='2026-12-19',t=(time:string,day='2026-12-20')=>Date.parse(`${day}T${time}Z`);
const shop=(id:string,orders:unknown,income:unknown=null)=>({id,orders,income});
const facts=(shops:any[],observedAt='2026-12-20T04:00:00.000Z',extra:any={})=>({periodFrom:D,periodTo:D,business:true,service:true,observedAt,shops,...extra});

test('settled evidence: exact date and scope, every shop numeric, real activity, after the readiness hour',()=>{
 const ids=['a','b'];
 assert.equal(settledKeetaDay(facts([shop('a',3,'9'),shop('b',0)]),D,ids),true);
 assert.equal(settledKeetaDay(facts([shop('a',0),shop('b',0)]),D,ids),false,'all zero');
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('b',null)]),D,ids),false,'partial');
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('b',0,'40')]),D,ids),false,'zero with income');
 assert.equal(settledKeetaDay(facts([shop('a',3)]),D,ids),false,'missing shop is not zero');
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('a',2)]),D,ids),false,'duplicate');
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('z',2)]),D,ids),false,'foreign shop');
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('b',1)],'2026-12-20T02:59:59.000Z'),D,ids),false,'too early');
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('b',1)],undefined,{periodFrom:'2026-12-18'}),D,ids),false);
 assert.equal(settledKeetaDay(facts([shop('a',3),shop('b',1)]),D,[]),false);
 assert.equal(settledKeetaDay(undefined,D,ids),false);
});

test('only the two bounded Dubai windows are due, with the previous Dubai day as immutable target',()=>{
 for(const time of ['03:00:00','03:10:00','03:19:59.999'])assert.deepEqual(dueKeetaSlot(t(time)),{slot:'initial',date:D,at:'2026-12-20T03:00:00.000Z',deadline:t('03:20:00')});
 for(const time of ['04:30:00','04:40:00','04:49:59.999'])assert.deepEqual([dueKeetaSlot(t(time))?.slot,dueKeetaSlot(t(time))?.date],['recovery',D]);
 for(const time of ['00:00:00','02:59:59.999','03:20:00','03:30:00','04:00:00','04:10:00','04:50:00','12:00:00','20:00:00'])assert.equal(dueKeetaSlot(t(time)),null,time);
 assert.equal(dueKeetaSlot(Number.NaN),null);
 assert.equal(dueKeetaSlot(Date.parse('2027-01-01T03:00:00Z'))?.date,'2026-12-31');
});

function memory(pending:string[]=[...KEETA_ACCOUNTS],seed:Record<string,LedgerRow>={},outcomes:Record<string,string>=Object.fromEntries(KEETA_ACCOUNTS.map(a=>[a,'NOT_READY']))){
 const rows=new Map<string,LedgerRow>(Object.entries(seed)),claims:Array<[string,string[]]>=[];
 const store:KeetaSchedulerStore={
  async read(date,slot){return rows.get(date+';'+slot)??null;},
  async unsettled(){return [...pending];},
  async outcomes(date,slot){assert.equal(slot,initialSlotAt(date));return outcomes;},
  async claim(date,slot,accounts){const key=date+';'+slot;if(rows.has(key))return false;rows.set(key,{state:'DISPATCHING',accounts,runId:null});claims.push([key,accounts]);return true;},
  async finish(date,slot,state,runId){const row=rows.get(date+';'+slot)!;rows.set(date+';'+slot,{...row,state,runId});}};
 return {store,rows,claims};
}
function github(over:Partial<KeetaSchedulerGithub>={}){
 const sent:Array<{slot:KeetaSlot;accounts:string[]}>=[];
 return {sent,remote:{busy:async()=>false,dispatch:async(slot:KeetaSlot,accounts:string[])=>{sent.push({slot,accounts});return {state:'ACCEPTED' as const,runId:'1'};},...over}};
}

test('one initial and at most one recovery dispatch; recovery keeps only accounts still unsettled',async()=>{
 const pending=[...KEETA_ACCOUNTS] as string[],db=memory(pending),g=github();
 assert.equal((await runKeetaScheduler(db.store,g.remote,t('03:00:05'))).code,'DISPATCHED');
 assert.equal((await runKeetaScheduler(db.store,g.remote,t('03:10:05'))).code,'ALREADY_DISPATCHED');
 pending.splice(0,pending.length,'frb-kabab','taazaa-mumbai');
 assert.equal((await runKeetaScheduler(db.store,g.remote,t('04:30:05'))).code,'DISPATCHED');
 assert.equal((await runKeetaScheduler(db.store,g.remote,t('04:40:05'))).code,'ALREADY_DISPATCHED');
 assert.deepEqual(g.sent.map(s=>[s.slot.slot,s.slot.date,s.accounts]),[['initial',D,[...KEETA_ACCOUNTS]],['recovery',D,['frb-kabab','taazaa-mumbai']]]);
});

test('recovery retries only retryable recorded outcomes; authentication, scope and unknown wait for review',async()=>{
 assert.equal(initialSlotAt(D),dueKeetaSlot(t('03:00:00'))!.at);
 const initial={[D+';initial']:{state:'ACCEPTED' as const,accounts:[...KEETA_ACCOUNTS],runId:null}};
 const db=memory(undefined,{...initial},{'kabab-fareej':'AUTH_FAILED','frb-shawarma':'BUSY','frb-kabab':'SCOPE_MISMATCH','taazaa-mumbai':'PARTIAL'}),g=github();
 const result:any=await runKeetaScheduler(db.store,g.remote,t('04:30:05'));
 assert.deepEqual(g.sent.map(s=>s.accounts),[['frb-shawarma','taazaa-mumbai']]);
 assert.deepEqual(result.blocked,{'kabab-fareej':'AUTH_FAILED','frb-kabab':'SCOPE_MISMATCH','kabab-al-sham':'NO_OUTCOME'});
 // A run that never reported (skipped job, crash before the first account) retries nothing.
 const silent=memory(undefined,{...initial},{}),h=github();
 assert.equal((await runKeetaScheduler(silent.store,h.remote,t('04:30:05')) as any).reason,'RECOVERY_BLOCKED');
 assert.equal(h.sent.length,0);assert.equal(silent.claims.length,0);
 // Healthy accounts are not recollected whatever their recorded outcome.
 const healthy=memory([],{...initial}),i=github();
 assert.equal((await runKeetaScheduler(healthy.store,i.remote,t('04:30:05'))).code,'ALL_SETTLED');assert.equal(i.sent.length,0);
});

test('only known transient failures are retried; unknown ones wait for review',async()=>{
 const initial={[D+';initial']:{state:'ACCEPTED' as const,accounts:[...KEETA_ACCOUNTS],runId:null}};
 const db=memory(undefined,initial,{'kabab-fareej':'TRANSIENT_FAILURE','frb-shawarma':'FAILED','frb-kabab':'CONFIG_FAILED','taazaa-mumbai':'SOMETHING_NEW','kabab-al-sham':'BUSY'}),g=github();
 const result:any=await runKeetaScheduler(db.store,g.remote,t('04:30:05'));
 assert.deepEqual(g.sent.map(s=>s.accounts),[['kabab-fareej','kabab-al-sham']]);
 assert.deepEqual(result.blocked,{'frb-shawarma':'FAILED','frb-kabab':'CONFIG_FAILED','taazaa-mumbai':'SOMETHING_NEW'});
});

test('a queued or running initial run holds recovery back',async()=>{
 const db=memory(undefined,{[D+';initial']:{state:'ACCEPTED',accounts:[...KEETA_ACCOUNTS],runId:'1'}});
 for(const status of ['queued','in_progress','waiting','pending']){
  const remote=keetaSchedulerGithub('x'.repeat(40),(async()=>Response.json({workflow_runs:[{status}]})) as typeof fetch);
  assert.equal((await runKeetaScheduler(db.store,remote,t('04:30:05'))).code,'BUSY');
 }
 assert.equal(db.claims.length,0);
 // Still running with only some outcomes recorded: busy, not blocked.
 const partial=memory(undefined,{[D+';initial']:{state:'ACCEPTED',accounts:[...KEETA_ACCOUNTS],runId:'1'}},{'kabab-fareej':'STORED'});
 assert.equal((await runKeetaScheduler(partial.store,github({busy:async()=>true}).remote,t('04:30:05'))).code,'BUSY');
});

test('simultaneous ticks dispatch once',async()=>{
 const db=memory(),g=github();
 await Promise.all([runKeetaScheduler(db.store,g.remote,t('03:00:05')),runKeetaScheduler(db.store,g.remote,t('03:00:05'))]);
 assert.equal(g.sent.length,1);assert.equal(db.claims.length,1);
});

test('nothing is claimed when disabled windows, settled data or a busy run apply',async()=>{
 const off=memory(),g=github();
 assert.deepEqual(await runKeetaScheduler(off.store,g.remote,t('06:00:00')),{code:'NOT_DUE'});
 assert.equal((await runKeetaScheduler(memory([]).store,g.remote,t('03:00:05'))).code,'ALL_SETTLED');
 const busy=github({busy:async()=>true}),db=memory();
 assert.equal((await runKeetaScheduler(db.store,busy.remote,t('04:30:05'))).code,'BUSY');
 assert.equal(db.claims.length,0);assert.equal(g.sent.length+busy.sent.length,0);
});

test('ambiguous and refused dispatches are never replayed; a deferred one gets the one recovery',async()=>{
 for(const state of ['UNKNOWN','DISPATCHING'] as const){
  const db=memory(undefined,{[D+';initial']:{state,accounts:[...KEETA_ACCOUNTS],runId:null}}),g=github();
  assert.equal((await runKeetaScheduler(db.store,g.remote,t('03:10:05'))).code,'REVIEW_REQUIRED');
  assert.equal((await runKeetaScheduler(db.store,g.remote,t('04:30:05')) as any).reason,'INITIAL_AMBIGUOUS');
  assert.equal(g.sent.length,0);
 }
 for(const [state,sent] of [['REJECTED',0],['DEFERRED',1]] as const){
  const db=memory(undefined,{[D+';initial']:{state,accounts:[...KEETA_ACCOUNTS],runId:null}},{}),g=github();
  const result:any=await runKeetaScheduler(db.store,g.remote,t('04:30:05'));
  assert.equal(g.sent.length,sent);assert.equal(state==='REJECTED'?result.reason:result.code,state==='REJECTED'?'INITIAL_REJECTED':'DISPATCHED');
 }
});

test('a window that closes during the checks is not claimed or sent late',async()=>{
 const db=memory(),g=github();let now=t('03:19:59');
 const remote={...g.remote,busy:async()=>{now=t('03:20:01');return false;}};
 assert.equal((await runKeetaScheduler(db.store,remote,t('03:19:59'),undefined,()=>now)).code,'WINDOW_EXPIRED');
 assert.equal(db.claims.length,0);assert.equal(g.sent.length,0);
});

test('GitHub calls stay on the Daily Orders workflow and classify outcomes conservatively',async()=>{
 const calls:any[]=[];let status=204,runs=[{status:'completed'}];
 const remote=keetaSchedulerGithub('x'.repeat(40),(async(url:any,init:any={})=>{calls.push([String(url),init.method??'GET',init.body]);
  return String(url).includes('/runs')?Response.json({workflow_runs:runs}):new Response(null,{status});}) as typeof fetch);
 assert.equal(await remote.busy(),false);runs=[{status:'queued'}];assert.equal(await remote.busy(),true);
 const slot=dueKeetaSlot(t('03:00:00'))!;
 for(const [code,state] of [[204,'ACCEPTED'],[401,'REJECTED'],[403,'REJECTED'],[404,'REJECTED'],[422,'REJECTED'],[429,'DEFERRED'],[500,'UNKNOWN']] as const){status=code;assert.equal((await remote.dispatch(slot,['frb-kabab'])).state,state);}
 for(const headers of [{'retry-after':'60'},{'x-ratelimit-remaining':'0'}] as Record<string,string>[]){
  const limited=keetaSchedulerGithub('x'.repeat(40),(async()=>new Response(null,{status:403,headers})) as typeof fetch);
  assert.equal((await limited.dispatch(slot,['frb-kabab'])).state,'DEFERRED');
 }
 assert.ok(calls.every(c=>c[0].includes('/keeta-rating-monitor-cloud/actions/workflows/keeta-daily-orders.yml/')));
 assert.deepEqual(JSON.parse(calls.at(-1)[2]),{ref:'main',inputs:{target_date:D,accounts:'frb-kabab',scheduler_slot:slot.at}});
});

test('store: migration file, per-account latest revision, scope from shop ownership and claim uniqueness',async()=>{
 const db=new PGlite(),database=()=>({query:(c:{text:string;values?:unknown[]})=>db.query(c.text,c.values as any[]) as Promise<{rows:any[]}>});
 const store=new PostgresKeetaSchedulerStore(database);
 await assert.rejects(store.read(D,'initial'),{code:'42P01'});
 await db.exec(fs.readFileSync(new URL('../docs/keeta-scheduler.sql',import.meta.url),'utf8'));
 await db.exec(`CREATE TABLE keeta_performance_period_snapshots(id serial PRIMARY KEY,period_from date,period_to date,observed_at timestamptz,payload jsonb,account_key text NOT NULL DEFAULT 'kabab-fareej');
  CREATE TABLE keeta_account_shops(shop_id text PRIMARY KEY,account_key text NOT NULL)`);
 const add=async(account:string,orders:number[],at:string)=>db.query('INSERT INTO keeta_performance_period_snapshots(period_from,period_to,observed_at,payload,account_key) VALUES($1,$1,$2,$3::jsonb,$4)',[D,at,JSON.stringify({periodFrom:D,periodTo:D,coverage:{business:true,service:true},shops:orders.map((n,i)=>({shopId:`${account}-${i}`,business:{shop_valid_order_num:n}}))}),account]);
 for(const account of KEETA_ACCOUNTS)for(const i of [0,1])await db.query('INSERT INTO keeta_account_shops VALUES($1,$2)',[`${account}-${i}`,account]);
 await add('kabab-fareej',[5,0],'2026-12-20T03:05:00Z');
 await add('frb-shawarma',[0,0],'2026-12-20T03:05:00Z');
 await add('frb-kabab',[4,1],'2026-12-19T21:00:00Z');
 await add('taazaa-mumbai',[2,1],'2026-12-20T03:05:00Z');
 // A positive account never vouches for another one.
 assert.deepEqual(await store.unsettled(D),['frb-shawarma','frb-kabab','kabab-al-sham']);
 await db.query("INSERT INTO keeta_daily_order_outcomes(target_date,scheduler_slot,account_key,outcome) VALUES($1,$2,'frb-kabab','BUSY')",[D,initialSlotAt(D)]);
 assert.deepEqual(await store.outcomes(D,initialSlotAt(D)),{'frb-kabab':'BUSY'});
 assert.equal(await store.claim(D,'initial',['frb-kabab']),true);assert.equal(await store.claim(D,'initial',['frb-kabab']),false);
 await store.finish(D,'initial','ACCEPTED',null);
 assert.deepEqual(await store.read(D,'initial'),{state:'ACCEPTED',accounts:['frb-kabab'],runId:null});
 await assert.rejects(store.finish(D,'initial','UNKNOWN',null),/KEETA_LEDGER_SAVE_FAILED/);
 await assert.rejects(db.query("INSERT INTO dashboard_keeta_scheduler(target_date,slot,state,accounts) VALUES($1,'third','ACCEPTED','x')",[D]));
 await db.close();
});

async function call(handler:(q:any,s:any)=>any,url:string,method='POST',authorization?:string){
 let body='';const response:any={statusCode:200,headers:{},setHeader(k:string,v:string){this.headers[k]=v;},end(v:string){body=v;}};
 await handler({url,method,headers:authorization?{authorization}:{}},response);
 return {status:response.statusCode,body:JSON.parse(body)};
}
const secret='k'.repeat(40),enabled={KEETA_SCHEDULER_ENABLED:'1',KEETA_SCHEDULER_SECRET:secret,KEETA_GITHUB_DISPATCH_TOKEN:'t'.repeat(40)};
const noNetwork=(async()=>{throw Error('no network');}) as typeof fetch;

test('handler: authentication, disabled by default, fail-closed ledger',async()=>{
 const make=(env:any,store:KeetaSchedulerStore=memory().store,now=t('03:00:05'))=>createKeetaSchedulerHandler(env,noNetwork,store,()=>now);
 const url='/api/config?scheduler=keeta',auth='Bearer '+secret;
 assert.equal((await call(make(enabled),url,'GET',auth)).status,405);
 assert.equal((await call(make(enabled),url+'&x=1','POST',auth)).status,400);
 assert.equal((await call(make(enabled),url,'POST','Bearer '+'z'.repeat(40))).status,401);
 assert.equal((await call(make(enabled),url)).status,401);
 for(const flag of [undefined,'0','true'])assert.deepEqual((await call(make({...enabled,KEETA_SCHEDULER_ENABLED:flag}),url,'POST',auth)).body,{error:'SCHEDULER_DISABLED'});
 assert.deepEqual((await call(make({...enabled,KEETA_GITHUB_DISPATCH_TOKEN:''}),url,'POST',auth)).body,{error:'SCHEDULER_NOT_CONFIGURED'});
 assert.deepEqual(await call(make(enabled,memory().store,t('09:00:00')),url,'POST',auth),{status:200,body:{code:'NOT_DUE'}});
 const missing={...memory().store,read:async()=>{throw Object.assign(Error('relation'),{code:'42P01'});}};
 assert.deepEqual(await call(make(enabled,missing),url,'POST',auth),{status:503,body:{error:'LEDGER_NOT_MIGRATED'}});
});

test('routing: only scheduler=keeta reaches Keeta; Talabat and other values behave as before',async()=>{
 const handler=createCloudHandler('config',{},noNetwork);
 assert.deepEqual(await call(handler,'/api/config?scheduler=keeta'),{status:401,body:{error:'UNAUTHORIZED'}});
 // Talabat's handler rejects anything that is not exactly scheduler=talabat.
 assert.deepEqual(await call(handler,'/api/config?scheduler=other'),{status:400,body:{error:'INVALID_SCHEDULER_REQUEST'}});
 assert.deepEqual(await call(handler,'/api/config?scheduler=talabat'),{status:401,body:{error:'UNAUTHORIZED'}});
});

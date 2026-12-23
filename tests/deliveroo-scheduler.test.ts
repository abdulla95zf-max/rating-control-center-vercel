import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {createCloudHandler} from '../src/cloud-api.ts';
import {createDeliverooSchedulerHandler,dueDeliverooTick,PostgresDeliverooSchedulerStore} from '../src/services/deliveroo-scheduler.ts';

// Synthetic identities only: no real token, database or GitHub request.
const t=(time:string,day='2026-12-24')=>Date.parse(`${day}T${time}Z`);
const PRIMARY=t('05:00:20'),FALLBACK=t('05:10:20'),SECRET='s'.repeat(40),TOKEN='synthetic-token';
const ON={DELIVEROO_SCHEDULER_ENABLED:'1',DELIVEROO_SCHEDULER_SECRET:SECRET,DELIVEROO_GITHUB_DISPATCH_TOKEN:TOKEN};
const OPS='deliveroo-operations.yml',RATINGS='ratings.yml';
let nextId=1000;
const run=(file:string,conclusion:string|null,created='2026-12-24T05:00:21Z',extra:any={})=>({id:nextId++,path:'.github/workflows/'+file,head_branch:'main',event:'workflow_dispatch',status:conclusion?'completed':'in_progress',conclusion,created_at:created,...extra});

const ddl=fs.readFileSync(new URL('../docs/deliveroo-scheduler.sql',import.meta.url),'utf8');
async function database(migrated=true){
 const pg=new PGlite();if(migrated)await pg.exec(ddl);
 const state={queries:0,fail:null as RegExp|null};
 const db={async query(config:any){state.queries++;if(state.fail?.test(config.text))throw Error('synthetic database failure');return pg.query(config.text,config.values) as any;}};
 return {pg,state,store:new PostgresDeliverooSchedulerStore(()=>db as any)};
}
function github(runs:any[]=[],reply:(file:string)=>Response|Promise<Response>=()=>Response.json({workflow_run_id:77})){
 const sent:Array<{file:string;body:any}>=[],calls:string[]=[];
 const state={runs,reply,list:null as null|(()=>Response)};
 const fetcher=(async(url:any,init:any={})=>{
  calls.push(String(url));assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+TOKEN);
  assert.ok(String(url).startsWith('https://api.github.com/repos/abdulla95zf-max/deliveroo-rating-monitor-cloud/actions/'));
  if(init.method==='POST'){const file=/workflows\/([^/]+)\/dispatches$/.exec(String(url))![1]!;sent.push({file,body:JSON.parse(init.body)});return state.reply(file);}
  return state.list?state.list():Response.json({total_count:state.runs.length,workflow_runs:state.runs});
 }) as typeof fetch;
 return {fetcher,sent,calls,state};
}
async function call(handler:any,{method='POST',url='/api/config?scheduler=deliveroo',auth='Bearer '+SECRET as string|undefined}={}){
 let body='';const headers:Record<string,string>={},response:any={statusCode:200,setHeader:(k:string,v:string)=>{headers[k]=v;},end:(v:string)=>{body=v;}};
 await handler({method,url,headers:{authorization:auth}},response);
 assert.ok(!body.includes(TOKEN)&&!body.includes(SECRET));
 return {status:response.statusCode,body:JSON.parse(body),headers};
}
const codes=(result:any)=>result.body.workflows.map((row:any)=>row.workflow+':'+row.code);

test('only 09:00-09:20 Dubai is due, split into a primary and a fallback tick',()=>{
 for(const [time,fallback] of [['05:00:00',false],['05:09:59.999',false],['05:10:00',true],['05:19:59.999',true]] as const)
  assert.deepEqual(dueDeliverooTick(t(time)),{day:'2026-12-24',midnight:t('20:00:00','2026-12-23'),fallback,deadline:t('05:20:00')});
 for(const time of ['00:00:00','04:59:59.999','05:20:00','09:00:00','17:00:00','20:00:00'])assert.equal(dueDeliverooTick(t(time)),null,time);
 assert.equal(dueDeliverooTick(Number.NaN),null);
 assert.equal(dueDeliverooTick(t('05:00:00','2027-01-01'))?.day,'2027-01-01');
});

test('one claim per business date and workflow; only a deferred claim can be taken over',async()=>{
 const {pg,store}=await database();
 for(const [day,kind] of [['2026-12-24','operations'],['2026-12-24','ratings'],['2026-12-25','operations']] as const)assert.deepEqual(await store.claim(day,kind),{claimed:true});
 assert.deepEqual(await store.claim('2026-12-24','operations'),{claimed:false,state:'DISPATCHING',runId:null,fresh:true});
 for(const state of ['ACCEPTED','UNKNOWN','REJECTED'] as const){
  await pg.query("UPDATE dashboard_deliveroo_scheduler SET state='DISPATCHING'");await store.finish('2026-12-24','operations',state,'9');
  assert.deepEqual(await store.claim('2026-12-24','operations'),{claimed:false,state,runId:'9',fresh:true});
  await assert.rejects(store.finish('2026-12-24','operations','DEFERRED',null),/DELIVEROO_CLAIM_SAVE_FAILED/);
 }
 await pg.query("UPDATE dashboard_deliveroo_scheduler SET state='DEFERRED'");
 assert.deepEqual(await store.claim('2026-12-24','operations'),{claimed:true});
 assert.equal((await store.claim('2026-12-24','operations')).claimed,false);
});

test('the migration is repeatable, and a missing table stops everything without being created',async()=>{
 const ready=await database();await ready.store.claim('2026-12-24','ratings');await ready.pg.exec(ddl);
 assert.equal((await ready.pg.query('SELECT 1 FROM dashboard_deliveroo_scheduler')).rows.length,1);
 const {pg,store}=await database(false),gh=github();
 const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
 assert.deepEqual([result.status,result.body],[503,{error:'LEDGER_NOT_MIGRATED'}]);assert.equal(gh.sent.length,0);
 assert.equal((await pg.query("SELECT to_regclass('dashboard_deliveroo_scheduler') AS t")).rows[0]!.t,null);
 assert.doesNotMatch(fs.readFileSync(new URL('../src/services/deliveroo-scheduler.ts',import.meta.url),'utf8'),/CREATE (TABLE|INDEX)|ALTER TABLE|DROP |dashboard_audit_log/);
});

test('disabled, unauthorized, malformed, unconfigured and off-hours requests never reach GitHub or the database',async()=>{
 const {state,store}=await database(),gh=github();
 const cases:Array<[any,number,any,any]>=[
  [{...ON,DELIVEROO_SCHEDULER_ENABLED:undefined},PRIMARY,{},[503,'SCHEDULER_DISABLED']],
  [{...ON,DELIVEROO_SCHEDULER_ENABLED:'0'},PRIMARY,{},[503,'SCHEDULER_DISABLED']],
  [{...ON,DELIVEROO_SCHEDULER_ENABLED:'true'},PRIMARY,{},[503,'SCHEDULER_DISABLED']],
  [{},PRIMARY,{},[401,'UNAUTHORIZED']],
  [ON,PRIMARY,{auth:'Bearer wrong'},[401,'UNAUTHORIZED']],
  [{...ON,DELIVEROO_SCHEDULER_SECRET:'short'},PRIMARY,{auth:'Bearer short'},[401,'UNAUTHORIZED']],
  [{...ON,DELIVEROO_GITHUB_DISPATCH_TOKEN:''},PRIMARY,{},[503,'SCHEDULER_NOT_CONFIGURED']],
  [ON,PRIMARY,{method:'GET'},[405,'METHOD_NOT_ALLOWED']],
  [ON,PRIMARY,{url:'/api/config?scheduler=deliveroo&force=1'},[400,'INVALID_SCHEDULER_REQUEST']],
  [ON,t('12:00:00'),{},[200,undefined]]
 ];
 for(const [env,now,request,[status,error]] of cases){
  const result=await call(createDeliverooSchedulerHandler(env,gh.fetcher,store,()=>now),request);
  assert.deepEqual([result.status,result.body.error],[status,error]);assert.equal(result.headers['Cache-Control'],'no-store, private');
 }
 assert.equal(gh.calls.length,0);assert.equal(state.queries,0);
});

test('primary tick sends Operations then Ratings on main without inputs and records both claims',async()=>{
 const {pg,store}=await database(),gh=github();
 // Yesterday evening in Dubai (19:59 UTC) must not count as today.
 gh.state.runs=[run(OPS,'success','2026-12-23T19:59:59Z'),run(RATINGS,'success','2026-12-23T11:00:00Z')];
 const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
 assert.equal(result.status,200);assert.equal(result.body.code,'DISPATCHED');assert.equal(result.body.tick,'primary');
 assert.deepEqual(gh.sent,[{file:OPS,body:{ref:'main'}},{file:RATINGS,body:{ref:'main'}}]);
 assert.equal(gh.calls.length,3);
 const rows=(await pg.query('SELECT business_date::text AS day,workflow,state,run_id FROM dashboard_deliveroo_scheduler ORDER BY workflow')).rows as any[];
 assert.deepEqual(rows.map(r=>[r.day,r.workflow,r.state,r.run_id]),[['2026-12-24','operations','ACCEPTED','77'],['2026-12-24','ratings','ACCEPTED','77']]);
});

test('concurrent requests and delayed GitHub visibility still produce one dispatch per workflow, in order',async()=>{
 const {store}=await database(),gh=github();
 gh.state.reply=async()=>{await new Promise(resolve=>setTimeout(resolve,15));return new Response(null,{status:204});};
 const handler=()=>createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY);
 const results=await Promise.all(Array.from({length:6},()=>call(handler())));
 assert.deepEqual(gh.sent.map(row=>row.file),[OPS,RATINGS]);
 assert.equal(results.filter(row=>row.status===200).length,1);assert.equal(results.filter(row=>row.status===202).length,5);
 // GitHub still lists nothing: a later primary request does not resend, the fallback asks for a person.
 const again=await call(handler());assert.deepEqual([again.status,codes(again)],[200,['operations:ALREADY_DISPATCHED','ratings:ALREADY_DISPATCHED']]);
 const late=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
 assert.deepEqual([late.status,codes(late)],[503,['operations:RUN_NOT_VISIBLE','ratings:RUN_NOT_VISIBLE']]);
 assert.equal(gh.sent.length,2);
});

test('fallback with both runs successful needs no database query',async()=>{
 const {state,store}=await database(),gh=github([run(OPS,'success'),run(RATINGS,'success')]);
 const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
 assert.deepEqual([result.status,result.body.code,codes(result)],[200,'CHECKED',['operations:SUCCEEDED','ratings:SUCCEEDED']]);
 assert.equal(state.queries,0);assert.equal(gh.sent.length,0);
});

test('eligibility is independent: a manual run of one workflow suppresses only that workflow',async()=>{
 for(const [done,expected] of [[OPS,RATINGS],[RATINGS,OPS]] as const){
  const {store}=await database(),gh=github([run(done,'success','2026-12-23T20:00:00Z')]);
  const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
  assert.equal(result.status,200);assert.deepEqual(gh.sent.map(row=>row.file),[expected]);
 }
});

test('failed, cancelled and timed-out runs stay visible and are never collected again',async()=>{
 for(const conclusion of ['failure','cancelled','timed_out','startup_failure']){
  const {store}=await database(),gh=github([run(OPS,conclusion),run(RATINGS,'success')]);
  const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
  assert.equal(result.status,503);assert.equal(result.body.code,'REVIEW_REQUIRED');
  assert.equal(result.body.workflows[0].code,'RUN_'+conclusion.toUpperCase());assert.match(result.body.workflows[0].runId,/^\d+$/);assert.equal(gh.sent.length,0);
 }
 // A failure stays visible while the other workflow is still running; a later successful manual run clears it.
 const {store}=await database(),gh=github([run(OPS,'failure'),run(RATINGS,null)]);
 assert.equal((await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK))).status,503);
 gh.state.runs=[run(OPS,'success','2026-12-24T05:05:00Z'),run(OPS,'failure'),run(RATINGS,'success')];
 assert.equal((await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK))).status,200);
 assert.equal(gh.sent.length,0);
});

test('a failed Operations run does not block Ratings',async()=>{
 const {store}=await database(),gh=github([run(OPS,'failure','2026-12-24T03:00:00Z')]);
 const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
 assert.equal(result.status,503);assert.deepEqual(gh.sent.map(row=>row.file),[RATINGS]);
});

test('an active collector run on any branch defers without claiming; the fallback can still dispatch',async()=>{
 const {state,store}=await database(),gh=github([run(OPS,null,'2026-12-23T19:00:00Z',{head_branch:'diagnostic',status:'queued'})]);
 const first=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
 assert.deepEqual([first.status,codes(first)],[202,['operations:WAITING_FOR_ACTIVE_RUN','ratings:WAITING_FOR_ACTIVE_RUN']]);
 assert.equal(state.queries,0);
 const stuck=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
 assert.equal(stuck.status,503);assert.equal(gh.sent.length,0);
 gh.state.runs=[];
 assert.equal((await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK))).status,200);
 assert.deepEqual(gh.sent.map(row=>row.file),[OPS,RATINGS]);
});

test('skipped native schedules and unrelated workflows are not collections',async()=>{
 const {store}=await database(),gh=github([run(OPS,'skipped'),run(RATINGS,'skipped'),run('core-ratings-notify.yml',null)]);
 assert.equal((await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY))).status,200);
 assert.deepEqual(gh.sent.map(row=>row.file),[OPS,RATINGS]);
});

test('only a rate-limited dispatch is claimed again by the fallback',async()=>{
 const {store}=await database(),gh=github();
 gh.state.reply=file=>file===OPS?new Response(null,{status:204}):new Response('',{status:429});
 const first=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
 assert.deepEqual([first.status,codes(first)],[503,['operations:DISPATCHED','ratings:DISPATCH_DEFERRED']]);
 gh.state.runs=[run(OPS,'success')];gh.state.reply=()=>new Response(null,{status:204});
 const second=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
 assert.deepEqual([second.status,codes(second)],[200,['operations:SUCCEEDED','ratings:DISPATCHED']]);
 assert.deepEqual(gh.sent.map(row=>row.file),[OPS,RATINGS,RATINGS]);
});

test('unknown and rejected dispatches are never resent, and Operations trouble does not block Ratings',async()=>{
 const replies:Array<[()=>Response,string]>=[[()=>{throw Error('timeout');},'UNKNOWN'],[()=>new Response('',{status:502}),'UNKNOWN'],[()=>Response.json({}),'UNKNOWN'],[()=>new Response('',{status:403}),'REJECTED'],[()=>new Response('',{status:422}),'REJECTED']];
 for(const [reply,state] of replies){
  const {store}=await database(),gh=github([],file=>file===OPS?reply():new Response(null,{status:204}));
  const first=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
  assert.deepEqual([first.status,codes(first)],[503,['operations:DISPATCH_'+state,'ratings:DISPATCHED']]);
  gh.state.runs=[run(RATINGS,'success')];
  const second=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
  assert.deepEqual([second.status,codes(second)],[503,['operations:DISPATCH_'+state,'ratings:SUCCEEDED']]);
  assert.equal(gh.sent.filter(row=>row.file===OPS).length,1);
 }
});

test('a lost result after sending is reported and never resent',async()=>{
 const {pg,state,store}=await database(),gh=github();state.fail=/^UPDATE/;
 const first=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));
 assert.deepEqual([first.status,codes(first)],[503,['operations:DISPATCHED_NOT_RECORDED','ratings:DISPATCHED_NOT_RECORDED']]);
 state.fail=null;await pg.exec("UPDATE dashboard_deliveroo_scheduler SET updated_at=now()-interval '10 minutes'");
 const second=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>FALLBACK));
 assert.deepEqual([second.status,codes(second)],[503,['operations:DISPATCH_DISPATCHING','ratings:DISPATCH_DISPATCHING']]);
 assert.equal(gh.sent.length,2);
});

test('database or GitHub read trouble dispatches nothing',async()=>{
 const broken=await database(),gh=github();broken.state.fail=/^INSERT/;
 assert.deepEqual((await call(createDeliverooSchedulerHandler(ON,gh.fetcher,broken.store,()=>PRIMARY))).body,{error:'SCHEDULER_CHECK_FAILED'});
 const {state,store}=await database();
 const lists=[()=>new Response('',{status:500}),()=>Response.json({}),()=>new Response('no json'),()=>Response.json({workflow_runs:[{id:1}]}),
  ()=>Response.json({workflow_runs:[run(OPS,'success','2026-12-24T01:00:00Z',{conclusion:null})]}),
  ()=>Response.json({workflow_runs:Array.from({length:100},()=>run('other.yml','success'))})];
 for(const list of lists){gh.state.list=list;const result=await call(createDeliverooSchedulerHandler(ON,gh.fetcher,store,()=>PRIMARY));assert.deepEqual([result.status,result.body],[503,{error:'DELIVEROO_RUNS_UNAVAILABLE'}]);}
 assert.equal(gh.sent.length,0);assert.equal(state.queries,0);
});

test('the route is separate from the other schedulers and off by default',async()=>{
 const refuse=(async()=>{throw Error('network must stay unused');}) as typeof fetch;
 const env={DELIVEROO_SCHEDULER_SECRET:SECRET,TALABAT_SCHEDULER_SECRET:'t'.repeat(40),KEETA_SCHEDULER_SECRET:'k'.repeat(40)} as any;
 const handler=createCloudHandler('config',env,refuse);
 assert.deepEqual([(await call(handler)).status,(await call(handler)).body.error],[503,'SCHEDULER_DISABLED']);
 for(const name of ['talabat','keeta'])assert.equal((await call(handler,{url:'/api/config?scheduler='+name})).status,401,name);
 assert.equal((await call(handler,{url:'/api/config?scheduler=deliveroo',auth:'Bearer '+'t'.repeat(40)})).status,401);
});

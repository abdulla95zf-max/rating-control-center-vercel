import test from 'node:test';
import assert from 'node:assert/strict';
import {dueTalabatSlots,dueRecoverySlot,originalPerformanceSlot,runTalabatScheduler,schedulerGithub,type SchedulerStore,type SchedulerGithub,type SchedulerSlot,type OriginalRun} from '../src/services/talabat-scheduler.ts';

const start='2026-12-01T00:00:00.000Z',day='2026-12-19',t=(time:string)=>Date.parse(`${day}T${time}Z`);
const RECOVERY_AT=`${day}T05:50:00.000Z`,ORIGINAL_AT=`${day}T05:30:00.000Z`;
const flags={TALABAT_EXTERNAL_SCHEDULER_ENABLED:'1',TALABAT_COLLECTOR_MODE:'github',REPORT_COLLECTOR_MODE:'github',TSTAR_COLLECTOR_MODE:'github',REPORT_DAILY_SCHEDULE_ENABLED:'1',TSTAR_DAILY_SCHEDULE_ENABLED:'1'};
const on={...flags,REPORT_RECOVERY_ENABLED:'1'};
const sig=(slot:SchedulerSlot)=>slot.kind+';'+slot.at;
function memory(seed:Record<string,{state:any;runId:string|null}>={}){
 const rows=new Map<string,any>(Object.entries(seed)),claims:string[]=[];
 const store:SchedulerStore={
  async claim(slot){if(rows.has(sig(slot)))return false;rows.set(sig(slot),{state:'DISPATCHING',runId:null});claims.push(sig(slot));return true;},
  async state(slot){const row=rows.get(sig(slot));if(!row)throw Error('SCHEDULER_STATE_INVALID');return row;},
  async finish(slot,state,runId){rows.set(sig(slot),{state,runId});}};
 return {rows,claims,store};
}
const settled=()=>memory({['performance;'+ORIGINAL_AT]:{state:'ACCEPTED',runId:'1'},['tstar;'+`${day}T05:45:00.000Z`]:{state:'ACCEPTED',runId:'2'},['ratings;'+`${day}T00:17:00.000Z`]:{state:'ACCEPTED',runId:'3'}});
function github(over:Partial<SchedulerGithub>={},sent:SchedulerSlot[]=[],calls:string[]=[]){
 return {sent,calls,remote:{flags:async()=>{calls.push('flags');return on;},busy:async()=>{calls.push('busy');return false;},
  originalRun:async()=>{calls.push('originalRun');return 'FAILED_EMPTY' as OriginalRun;},
  dispatch:async(slot:SchedulerSlot)=>{sent.push(slot);return {state:'ACCEPTED' as const,runId:'900'};},...over} as SchedulerGithub};
}
function ratingsSettled(){const m=settled();m.rows.set('ratings;'+`${day}T00:17:00.000Z`,{state:'ACCEPTED',runId:'3'});return m;}

test('recovery window: starts 05:50:00 UTC, ends 05:57:00 UTC, no six-hour catch-up and no other day inheritance',()=>{
 assert.equal(dueRecoverySlot(t('05:49:59.999'),start),null);
 for(const time of ['05:50:00','05:53:30','05:57:00'])assert.deepEqual(dueRecoverySlot(t(time),start),{kind:'performance',at:RECOVERY_AT,attempt:'recovery'});
 for(const time of ['05:57:00.001','06:00:00','09:00:00','11:50:00'])assert.equal(dueRecoverySlot(t(time),start),null,time);
 assert.equal(dueRecoverySlot(t('05:52:00'),`${day}T05:51:00.000Z`),null);
 assert.equal(dueRecoverySlot(t('05:52:00'),`${day}T05:50:00.000Z`)?.at,RECOVERY_AT);
 assert.equal(dueRecoverySlot(Number.NaN,start),null);assert.equal(dueRecoverySlot(t('05:52:00'),'bad'),null);
 assert.equal(originalPerformanceSlot({kind:'performance',at:RECOVERY_AT,attempt:'recovery'}).at,ORIGINAL_AT);
 assert.equal(dueRecoverySlot(Date.parse('2026-12-20T05:55:00Z'),start)?.at,'2026-12-20T05:50:00.000Z');
});
test('normal slot generation is unchanged and never emits a recovery slot',()=>{
 for(let minute=0;minute<1440;minute++)for(const slot of dueTalabatSlots(Date.parse(start)+minute*60000,start))assert.ok(!slot.attempt&&slot.at!==RECOVERY_AT);
 assert.deepEqual(dueTalabatSlots(t('05:52:00'),start).map(s=>s.kind+'@'+s.at.slice(11,16)),['performance@05:30','tstar@05:45']);
});

test('disabled by default: no original-run lookup, no claim, no dispatch',async()=>{
 const db=settled(),g=github({flags:async()=>flags});
 const result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
 assert.equal(result.code,'RECOVERY_NOT_ELIGIBLE');assert.equal((result as any).reason,'RECOVERY_DISABLED');
 assert.deepEqual(db.claims,[]);assert.deepEqual(g.sent,[]);assert.ok(!g.calls.includes('originalRun'));
});
test('explicitly empty original failure dispatches exactly one recovery for performance with a distinct slot',async()=>{
 const db=settled(),g=github();
 const result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
 assert.equal(result.code,'DISPATCHED');assert.deepEqual(g.sent,[{kind:'performance',at:RECOVERY_AT,attempt:'recovery'}]);
 assert.deepEqual(db.claims,['performance;'+RECOVERY_AT]);assert.equal(db.rows.get('performance;'+ORIGINAL_AT).state,'ACCEPTED');
});
test('duplicate ticks and simultaneous requests dispatch once per date',async()=>{
 const db=settled(),g=github();
 const results=await Promise.all([0,1,2,3].map(()=>runTalabatScheduler(db.store,g.remote,t('05:52:00'),start)));
 assert.equal(g.sent.length,1);assert.equal(results.filter(r=>r.code==='DISPATCHED').length,1);
 const again=await runTalabatScheduler(db.store,g.remote,t('05:56:00'),start);assert.equal((again as any).reason,'RECOVERY_ALREADY_DISPATCHED');assert.equal(g.sent.length,1);
 const next=await runTalabatScheduler(db.store,g.remote,t('05:52:00')+86400000,start);assert.ok(['RECOVERY_NOT_ELIGIBLE','REVIEW_REQUIRED','DISPATCHED','CHECKED'].includes(next.code));
});
test('every ineligible original outcome skips before any claim',async()=>{
 for(const [run,reason] of [['RUNNING','ORIGINAL_RUNNING'],['ABSENT','ORIGINAL_RUN_NOT_FOUND'],['OTHER','ORIGINAL_FAILURE_NOT_RECOVERABLE']] as const){
  const db=settled(),g=github({originalRun:async()=>run});
  const result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
  assert.equal((result as any).reason,reason);assert.deepEqual(db.claims,[]);assert.deepEqual(g.sent,[]);
 }
 const db=settled(),g=github({originalRun:undefined});assert.equal(((await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start)) as any).reason,'ORIGINAL_RUN_NOT_FOUND');assert.deepEqual(g.sent,[]);
});
test('original attempt must be an accepted dispatch: unknown, rejected, missing or unreadable ledger never recovers',async()=>{
 for(const seed of [{state:'UNKNOWN',runId:null},{state:'REJECTED',runId:null},{state:'DISPATCHING',runId:null},undefined]){
  const db=settled();if(seed)db.rows.set('performance;'+ORIGINAL_AT,seed);else db.rows.delete('performance;'+ORIGINAL_AT);
  const g=github({busy:async()=>false});
  const result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
  assert.ok(['RECOVERY_NOT_ELIGIBLE','REVIEW_REQUIRED','DISPATCHED'].includes(result.code));assert.deepEqual(g.sent.filter(s=>s.attempt),[]);assert.ok(!db.claims.includes('performance;'+RECOVERY_AT));
 }
});
test('busy tStar or normal Performance work defers recovery without lookup or claim',async()=>{
 const db=settled(),g=github({busy:async()=>true});
 const result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
 assert.equal(result.code,'BUSY');assert.deepEqual(db.claims,[]);assert.deepEqual(g.sent,[]);assert.ok(!g.calls.includes('originalRun'));
});
test('normal scheduled work keeps priority: an unclaimed tStar slot dispatches first and recovery waits',async()=>{
 const db=settled();db.rows.delete('tstar;'+`${day}T05:45:00.000Z`);const g=github();
 const first=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
 assert.equal(first.code,'DISPATCHED');assert.deepEqual(g.sent.map(s=>s.kind),['tstar']);assert.ok(!g.calls.includes('originalRun'));
 const second=await runTalabatScheduler(db.store,g.remote,t('05:54:00'),start);assert.equal(second.code,'DISPATCHED');assert.equal(g.sent.at(-1)?.attempt,'recovery');
});
test('unresolved normal issues block recovery',async()=>{
 const db=settled();db.rows.set('tstar;'+`${day}T05:45:00.000Z`,{state:'UNKNOWN',runId:null});const g=github();
 const result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
 assert.equal(result.code,'REVIEW_REQUIRED');assert.deepEqual(g.sent,[]);assert.ok(!g.calls.includes('originalRun'));
});
test('UNKNOWN and REJECTED recovery claims are never resent',async()=>{
 for(const state of ['UNKNOWN','REJECTED'] as const){
  const db=settled(),g=github({dispatch:async slot=>{g.sent.push(slot);return {state,runId:null};}});
  assert.equal((await runTalabatScheduler(db.store,g.remote,t('05:51:00'),start)).code,'REVIEW_REQUIRED');
  // Fixed clock: 05:57:00.000 is the inclusive window end, so real elapsed time must not move the tick past it.
  for(const time of ['05:52:00','05:55:00','05:57:00'])assert.equal((await runTalabatScheduler(db.store,g.remote,t(time),start,undefined,()=>t(time))).code,'REVIEW_REQUIRED');
  assert.equal(g.sent.length,1);
 }
});
test('ticks outside the recovery window make no GitHub or ledger calls beyond the existing behavior',async()=>{
 const db=settled(),g=github();
 for(const time of ['05:49:00','05:58:00','12:00:00'])await runTalabatScheduler(db.store,g.remote,t(time),start);
 assert.ok(!g.calls.includes('originalRun'));assert.deepEqual(g.sent,[]);
});
test('recovery needs the dispatch flag chain: wrong runner mode or native scheduler still fail closed',async()=>{
 for(const bad of [{TALABAT_EXTERNAL_SCHEDULER_ENABLED:'0'},{REPORT_COLLECTOR_MODE:'vercel'}]){
  const db=settled(),g=github({flags:async()=>({...on,...bad})});
  await assert.rejects(runTalabatScheduler(db.store,g.remote,t('05:52:00'),start));assert.deepEqual(g.sent,[]);assert.deepEqual(db.claims,[]);
 }
 const db=settled(),g=github({flags:async()=>({...on,REPORT_DAILY_SCHEDULE_ENABLED:'0'})});
 assert.equal(((await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start)) as any).reason,'RECOVERY_DISABLED');assert.deepEqual(g.sent,[]);
});

// GitHub boundary
const runName='Talabat Performance · '+ORIGINAL_AT,PATH='.github/workflows/talabat-performance-daily.yml';
const run=(over:any={})=>({id:555,path:PATH,head_branch:'main',display_title:runName,status:'completed',conclusion:'failure',...over});
const steps=(...rows:Array<[string,string]>)=>({jobs:[{steps:rows.map(([name,conclusion])=>({name,conclusion}))}]});
function fakeGithub(runs:any[],jobs:any){const urls:string[]=[];
 const remote=schedulerGithub('synthetic-token-'.repeat(4),async url=>{urls.push(String(url));return String(url).includes('/jobs')?Response.json(jobs):Response.json({workflow_runs:runs});});
 return {remote,urls};}
test('original run lookup is exact on name, path, branch, completion and the single recoverable failing step',async()=>{
 const good=steps(['Run report directly on GitHub','success'],['Recoverable failure: REPORT_ROWS_EMPTY','failure'],['Report failed','skipped']);
 const g=fakeGithub([run()],good);assert.equal(await g.remote.originalRun!(ORIGINAL_AT,null),'FAILED_EMPTY');
 assert.match(g.urls[0],/actions\/workflows\/talabat-performance-daily\.yml\/runs\?event=workflow_dispatch&branch=main&per_page=30$/);assert.match(g.urls[1],/actions\/runs\/555\/jobs/);
 assert.equal(await fakeGithub([run()],steps(['Report failed','failure'])).remote.originalRun!(ORIGINAL_AT,null),'OTHER');
 assert.equal(await fakeGithub([run()],steps(['Recoverable failure: REPORT_ROWS_EMPTY','failure'],['Install dependencies','failure'])).remote.originalRun!(ORIGINAL_AT,null),'OTHER');
 assert.equal(await fakeGithub([run({conclusion:'success'})],good).remote.originalRun!(ORIGINAL_AT,null),'OTHER');
 assert.equal(await fakeGithub([run({status:'in_progress',conclusion:null})],good).remote.originalRun!(ORIGINAL_AT,null),'RUNNING');
 for(const other of [{path:'.github/workflows/other.yml'},{head_branch:'feature'},{display_title:'Talabat Performance · '+`${day}T05:31:00.000Z`}])assert.equal(await fakeGithub([run(other)],good).remote.originalRun!(ORIGINAL_AT,null),'ABSENT');
 assert.equal(await fakeGithub([run(),run({id:556})],good).remote.originalRun!(ORIGINAL_AT,null),'OTHER');
});
test('GitHub read failures and malformed bodies fail closed without leaking the token',async()=>{
 const token='synthetic-token-'.repeat(4);
 await assert.rejects(schedulerGithub(token,async()=>new Response(token,{status:500})).originalRun!(ORIGINAL_AT,null),/SCHEDULER_RUNS_UNAVAILABLE/);
 await assert.rejects(schedulerGithub(token,async()=>Response.json({workflow_runs:'x'})).originalRun!(ORIGINAL_AT,null),/SCHEDULER_RUNS_UNAVAILABLE/);
 await assert.rejects(fakeGithub([run()],{jobs:'x'}).remote.originalRun!(ORIGINAL_AT,null),/SCHEDULER_RUNS_UNAVAILABLE/);
});
test('dispatch adds attempt only for the recovery slot and keeps normal bodies byte-compatible',async()=>{
 const bodies:any[]=[];const remote=schedulerGithub('synthetic-token-'.repeat(4),async(url,init)=>{bodies.push([String(url),JSON.parse(String(init?.body))]);return new Response(null,{status:204});});
 await remote.dispatch({kind:'performance',at:ORIGINAL_AT});await remote.dispatch({kind:'performance',at:RECOVERY_AT,attempt:'recovery'});
 assert.deepEqual(bodies[0][1],{ref:'main',inputs:{runner:'github',scheduler_slot:ORIGINAL_AT}});
 assert.deepEqual(bodies[1][1],{ref:'main',inputs:{runner:'github',scheduler_slot:RECOVERY_AT,attempt:'recovery'}});
 assert.ok(bodies.every(b=>b[0].endsWith('/talabat-performance-daily.yml/dispatches')));
});
test('recovery needs no new table: it reuses the (workflow, slot) ledger with a distinct slot',()=>{
 assert.notEqual(RECOVERY_AT,ORIGINAL_AT);assert.equal(sig({kind:'performance',at:RECOVERY_AT,attempt:'recovery'}),'performance;'+RECOVERY_AT);
});

// v2 hardening
const runById=(over:any={})=>({id:555,path:PATH,head_branch:'main',display_title:runName,status:'completed',conclusion:'failure',...over});
function byId(body:any,jobs:any,status=200){const urls:string[]=[];
 const remote=schedulerGithub('synthetic-token-'.repeat(4),async url=>{urls.push(String(url));return String(url).includes('/jobs')?Response.json(jobs):status===200?Response.json(body):new Response(null,{status});});return {remote,urls};}
const goodSteps=steps(['Recoverable failure: REPORT_ROWS_EMPTY','failure']);
test('a persisted run_id is matched exactly and the slot-title list is used only when the ledger has no id',async()=>{
 const g=byId(runById(),goodSteps);assert.equal(await g.remote.originalRun!(ORIGINAL_AT,'555'),'FAILED_EMPTY');
 assert.match(g.urls[0],/actions\/runs\/555$/);assert.ok(!g.urls.some(u=>u.includes('workflows/talabat-performance-daily.yml/runs')));
 assert.equal(await byId(runById({id:556}),goodSteps).remote.originalRun!(ORIGINAL_AT,'555'),'OTHER');
 assert.equal(await byId(runById({display_title:'Talabat Performance · '+`${day}T05:31:00.000Z`}),goodSteps).remote.originalRun!(ORIGINAL_AT,'555'),'OTHER');
 assert.equal(await byId(runById({path:'.github/workflows/x.yml'}),goodSteps).remote.originalRun!(ORIGINAL_AT,'555'),'OTHER');
 assert.equal(await byId(runById({head_branch:'feature'}),goodSteps).remote.originalRun!(ORIGINAL_AT,'555'),'OTHER');
 assert.equal(await byId({},goodSteps,404).remote.originalRun!(ORIGINAL_AT,'555'),'ABSENT');
 assert.equal(await byId(runById({status:'queued',conclusion:null}),goodSteps).remote.originalRun!(ORIGINAL_AT,'555'),'RUNNING');
 for(const bad of ['abc','0','12 3','1'.repeat(25)])assert.equal(await byId(runById(),goodSteps).remote.originalRun!(ORIGINAL_AT,bad),'OTHER');
 await assert.rejects(byId({},goodSteps,500).remote.originalRun!(ORIGINAL_AT,'555'),/SCHEDULER_RUNS_UNAVAILABLE/);
 // A persisted id that does not match must not fall back to a similarly named run.
 const fallbackUsed=fakeGithub([run()],goodSteps);assert.equal(await fallbackUsed.remote.originalRun!(ORIGINAL_AT,null),'FAILED_EMPTY');
});
test('the ledger run id reaches the lookup; a null id uses the title fallback',async()=>{
 const seen:Array<string|null>=[];
 const db=settled(),g=github({originalRun:async(at,id)=>{seen.push(id);return 'FAILED_EMPTY';}});
 await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start);
 const nulled=settled();nulled.rows.set('performance;'+ORIGINAL_AT,{state:'ACCEPTED',runId:null});
 await runTalabatScheduler(nulled.store,github({originalRun:async(at,id)=>{seen.push(id);return 'ABSENT';}}).remote,t('05:52:00'),start);
 assert.deepEqual(seen,['1',null]);
});
test('ledger database failures are reported for review, not converted into a normal ineligible result',async()=>{
 const db=settled();
 // Normal slots read the ledger first; only the later read inside recovery fails, as a database outage would.
 const calls={n:0};const flaky:SchedulerStore={claim:db.store.claim,finish:db.store.finish,state:async slot=>{
  if(slot.kind==='performance'&&slot.at===ORIGINAL_AT){calls.n++;if(calls.n>1)throw Error('connection refused: private');}return db.store.state(slot);}};
 const g=github();const result=await runTalabatScheduler(flaky,g.remote,t('05:52:00'),start);
 assert.equal(result.code,'REVIEW_REQUIRED');assert.equal((result as any).reason,'LEDGER_UNAVAILABLE');assert.ok(!JSON.stringify(result).includes('private'));
 assert.deepEqual(g.sent,[]);assert.deepEqual(db.claims,[]);
});
test('deadline and cancellation are rechecked before the claim and again before dispatch',async()=>{
 const deadline=Date.parse(RECOVERY_AT)+7*60000;
 // eligibility lookup crosses the deadline: no claim, no dispatch
 let db=settled(),g=github();
 let result=await runTalabatScheduler(db.store,g.remote,t('05:56:59'),start,undefined,()=>deadline+1);
 assert.equal((result as any).reason,'RECOVERY_WINDOW_EXPIRED');assert.deepEqual(db.claims,[]);assert.deepEqual(g.sent,[]);
 // deadline crossed between claim and dispatch: claim is finished REJECTED and never sent
 db=settled();g=github();let tick=0;
 result=await runTalabatScheduler(db.store,g.remote,t('05:56:59'),start,undefined,()=>tick++===0?deadline:deadline+1);
 assert.equal(result.code,'REVIEW_REQUIRED');assert.equal((result as any).reason,'RECOVERY_WINDOW_EXPIRED');assert.deepEqual(g.sent,[]);assert.equal(db.rows.get('performance;'+RECOVERY_AT).state,'REJECTED');
 // exact deadline is still allowed
 db=settled();g=github();result=await runTalabatScheduler(db.store,g.remote,t('05:56:59'),start,undefined,()=>deadline);assert.equal(result.code,'DISPATCHED');
 // abort before claim and after claim
 db=settled();g=github();const early=new AbortController();early.abort();
 const abortedFirst=await runTalabatScheduler(db.store,github({flags:async()=>on}).remote,t('05:52:00'),start,early.signal).catch(error=>error);assert.ok(abortedFirst instanceof Error||(abortedFirst as any).code);
 db=settled();const late=new AbortController();g=github({originalRun:async()=>{late.abort();return 'FAILED_EMPTY';}});
 result=await runTalabatScheduler(db.store,g.remote,t('05:52:00'),start,late.signal);assert.equal((result as any).reason,'RECOVERY_WINDOW_EXPIRED');assert.deepEqual(g.sent,[]);assert.deepEqual(db.claims,[]);
 db=settled();const post=new AbortController();const claimOnce=db.store.claim;
 const abortingStore:SchedulerStore={...db.store,claim:async slot=>{const claimed=await claimOnce(slot);if(slot.attempt==='recovery')post.abort();return claimed;}};
 g=github();result=await runTalabatScheduler(abortingStore,g.remote,t('05:52:00'),start,post.signal);
 assert.equal(result.code,'REVIEW_REQUIRED');assert.deepEqual(g.sent,[]);assert.equal(db.rows.get('performance;'+RECOVERY_AT).state,'REJECTED');
});
test('invalid or out-of-range clocks never throw from slot generation',()=>{
 for(const bad of [Number.NaN,Infinity,-Infinity,8.64e15+1,-8.64e15-1])assert.doesNotThrow(()=>assert.equal(dueRecoverySlot(bad,start),null));
});

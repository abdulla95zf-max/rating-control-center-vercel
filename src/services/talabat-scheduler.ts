import {authDatabase} from '../auth.ts';
import {retryableInitializer} from '../auth-resilience.ts';
import {watchdogAuthorized} from './collector-watchdog.ts';
import type {IncomingMessage,ServerResponse} from 'node:http';

const REPO='abdulla95zf-max/talabat-rating-monitor-vercel-poc';
const MINUTE=60_000;
const workflows={ratings:'talabat-hourly.yml',performance:'talabat-performance-daily.yml',tstar:'talabat-tstar-daily.yml'} as const;
type Kind=keyof typeof workflows;
export type SchedulerSlot={kind:Kind;at:string;attempt?:'recovery'};
export type OriginalRun='ABSENT'|'RUNNING'|'FAILED_EMPTY'|'OTHER';
const PERFORMANCE_FILE='.github/workflows/talabat-performance-daily.yml';
// Written by the collector workflow only when yesterday's report was explicitly REPORT_ROWS_EMPTY.
const RECOVERABLE_STEP='Recoverable failure: REPORT_ROWS_EMPTY';
const RECOVERY_START_MINUTES=5*60+50,RECOVERY_DEADLINE_MINUTES=5*60+57;
type State='DISPATCHING'|'ACCEPTED'|'UNKNOWN'|'REJECTED';
type SchedulerDatabase={query(config:{text:string;values?:Array<string|null>;query_timeout:number}):Promise<{rows:any[]}>};
export interface SchedulerStore{
 claim(slot:SchedulerSlot):Promise<boolean>;
 state(slot:SchedulerSlot):Promise<{state:State;runId:string|null}>;
 finish(slot:SchedulerSlot,state:State,runId:string|null):Promise<void>;
}

export function dueTalabatSlots(now:number,startAt:string):SchedulerSlot[]{
 if(!Number.isFinite(now)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(startAt)||!Number.isFinite(Date.parse(startAt))||new Date(Date.parse(startAt)).toISOString()!==startAt)throw Error('SCHEDULER_START_INVALID');
 const cutoff=Date.parse(startAt),day=new Date(now);day.setUTCHours(0,0,0,0);
 const dates:Record<Kind,number>={ratings:day.getTime()+Math.floor(new Date(now).getUTCHours()/6)*6*60*MINUTE+17*MINUTE,
  performance:day.getTime()+(5*60+30)*MINUTE,tstar:day.getTime()+(5*60+45)*MINUTE};
 if(dates.ratings>now)dates.ratings-=6*60*MINUTE;
 for(const kind of ['performance','tstar'] as const)if(dates[kind]>now)dates[kind]-=24*60*MINUTE;
 return (Object.keys(workflows) as Kind[]).filter(kind=>dates[kind]>=cutoff&&dates[kind]<=now&&now-dates[kind]<=(kind==='ratings'?60:360)*MINUTE)
  .sort((a,b)=>dates[a]-dates[b]).map(kind=>({kind,at:new Date(dates[kind]).toISOString()}));
}

/** One dedicated recovery slot per Dubai day: 05:50 UTC, dispatchable until 05:57 UTC. Never uses the six-hour catch-up window. */
export function dueRecoverySlot(now:number,startAt:string):SchedulerSlot|null{
 if(!Number.isFinite(now)||!Number.isFinite(Date.parse(startAt)))return null;
 try{
  const day=new Date(now);day.setUTCHours(0,0,0,0);
  const at=day.getTime()+RECOVERY_START_MINUTES*MINUTE,deadline=day.getTime()+RECOVERY_DEADLINE_MINUTES*MINUTE;
  if(now<at||now>deadline||at<Date.parse(startAt))return null;
  return {kind:'performance',at:new Date(at).toISOString(),attempt:'recovery'};
 }catch{return null;}
}
export function recoveryDeadline(slot:SchedulerSlot):number{return Date.parse(slot.at)+(RECOVERY_DEADLINE_MINUTES-RECOVERY_START_MINUTES)*MINUTE;}
export function originalPerformanceSlot(recovery:SchedulerSlot):SchedulerSlot{
 return {kind:'performance',at:new Date(Date.parse(recovery.at)-20*MINUTE).toISOString()};
}

// Only persisted ACCEPTED outcomes are reusable. Claims and uncertain outcomes always use PostgreSQL.
type SchedulerMemory={initialize:()=>Promise<void>;accepted:Map<string,{runId:string|null;until:number}>};
const schedulerMemories=new WeakMap<SchedulerDatabase,SchedulerMemory>();
function schedulerMemory(db:SchedulerDatabase){
 let memory=schedulerMemories.get(db);
 if(!memory){memory={accepted:new Map(),initialize:retryableInitializer(async()=>{await db.query({text:`CREATE TABLE IF NOT EXISTS dashboard_talabat_scheduler(
  workflow text NOT NULL CHECK(workflow IN('ratings','performance','tstar')),slot_at timestamptz NOT NULL,
  state text NOT NULL CHECK(state IN('DISPATCHING','ACCEPTED','UNKNOWN','REJECTED')),run_id text,
  created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(workflow,slot_at))`,query_timeout:3000});})};schedulerMemories.set(db,memory);}
 return memory;
}
export class PostgresSchedulerStore implements SchedulerStore{
 private readonly getDatabase:()=>SchedulerDatabase;
 private readonly clock:()=>number;
 constructor(getDatabase:()=>SchedulerDatabase=authDatabase,clock:()=>number=Date.now){this.getDatabase=getDatabase;this.clock=clock;}
 private accepted(db:SchedulerDatabase,slot:SchedulerSlot){
  const memory=schedulerMemory(db),now=this.clock();
  for(const [key,value] of memory.accepted)if(value.until<=now)memory.accepted.delete(key);
  return memory.accepted.get(slot.kind+'\0'+slot.at);
 }
 private remember(db:SchedulerDatabase,slot:SchedulerSlot,runId:string|null){
  const memory=schedulerMemory(db);this.accepted(db,slot);
  while(memory.accepted.size>=64){const oldest=memory.accepted.keys().next().value;if(oldest===undefined)break;memory.accepted.delete(oldest);}
  memory.accepted.set(slot.kind+'\0'+slot.at,{runId,until:this.clock()+(6*60+1)*MINUTE});
 }
 async claim(slot:SchedulerSlot){const db=this.getDatabase();if(this.accepted(db,slot))return false;await schedulerMemory(db).initialize();const result=await db.query({text:"INSERT INTO dashboard_talabat_scheduler(workflow,slot_at,state) VALUES($1,$2,'DISPATCHING') ON CONFLICT(workflow,slot_at) DO NOTHING RETURNING workflow",values:[slot.kind,slot.at],query_timeout:3000});return result.rows.length===1;}
 async state(slot:SchedulerSlot){const db=this.getDatabase(),saved=this.accepted(db,slot);if(saved)return {state:'ACCEPTED' as const,runId:saved.runId};await schedulerMemory(db).initialize();const result=await db.query({text:'SELECT state,run_id FROM dashboard_talabat_scheduler WHERE workflow=$1 AND slot_at=$2',values:[slot.kind,slot.at],query_timeout:3000});const row=result.rows[0];if(!row||!['DISPATCHING','ACCEPTED','UNKNOWN','REJECTED'].includes(row.state))throw Error('SCHEDULER_STATE_INVALID');if(row.state==='ACCEPTED')this.remember(db,slot,row.run_id??null);return {state:row.state as State,runId:row.run_id??null};}
 async finish(slot:SchedulerSlot,state:State,runId:string|null){const db=this.getDatabase();const result=await db.query({text:"UPDATE dashboard_talabat_scheduler SET state=$3,run_id=$4,updated_at=now() WHERE workflow=$1 AND slot_at=$2 AND state='DISPATCHING' RETURNING workflow",values:[slot.kind,slot.at,state,runId],query_timeout:3000});if(result.rows.length!==1)throw Error('SCHEDULER_SAVE_FAILED');if(state==='ACCEPTED')this.remember(db,slot,runId);}
}

type Flags=Record<string,string>;
export type SchedulerGithub={flags():Promise<Flags>;busy():Promise<boolean>;originalRun?(slotAt:string,runId:string|null):Promise<OriginalRun>;dispatch(slot:SchedulerSlot):Promise<{state:'ACCEPTED'|'UNKNOWN'|'REJECTED';runId:string|null}>};
export function schedulerGithub(token:string,fetcher:typeof fetch=fetch,signal?:AbortSignal):SchedulerGithub{
 const request=(path:string,init:RequestInit={})=>{
  signal?.throwIfAborted();return fetcher(`https://api.github.com/repos/${REPO}/${path}`,{...init,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(6000)]):AbortSignal.timeout(6000),headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2026-03-10',...init.headers}});
 };
 return {
  async flags(){
   const response=await request('actions/variables?per_page=100');if(!response.ok)throw Error('SCHEDULER_FLAGS_UNAVAILABLE');
   const body=await response.json() as any;if(!Array.isArray(body.variables)||!Number.isSafeInteger(body.total_count)||body.total_count>100||body.variables.length!==body.total_count)throw Error('SCHEDULER_FLAGS_UNAVAILABLE');
   const allowed=['TALABAT_EXTERNAL_SCHEDULER_ENABLED','TALABAT_COLLECTOR_MODE','REPORT_COLLECTOR_MODE','TSTAR_COLLECTOR_MODE','REPORT_DAILY_SCHEDULE_ENABLED','TSTAR_DAILY_SCHEDULE_ENABLED','REPORT_RECOVERY_ENABLED'];
   const out:Flags={};for(const row of body.variables)if(allowed.includes(row?.name)&&typeof row.value==='string')out[row.name]=row.value;return out;
  },
  async dispatch(slot){
   try{
    const response=await request(`actions/workflows/${workflows[slot.kind]}/dispatches`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref:'main',inputs:{runner:'github',scheduler_slot:slot.at,...(slot.attempt==='recovery'?{attempt:'recovery'}:{})}})});
    if(response.status===204)return {state:'ACCEPTED',runId:null};
    if(response.status===200){const body=await response.json() as any;const id=body?.workflow_run_id;if(Number.isSafeInteger(id)&&id>0)return {state:'ACCEPTED',runId:String(id)};return {state:'UNKNOWN',runId:null};}
    await response.body?.cancel();return {state:[400,401,403,404,422,429].includes(response.status)?'REJECTED':'UNKNOWN',runId:null};
   }catch{return {state:'UNKNOWN',runId:null};}
  },
  async originalRun(slotAt,runId){
   // The persisted run id is authoritative; the exact slot title is only a fallback when the ledger has no id.
   const title='Talabat Performance · '+slotAt;
   let run:any;
   if(runId!==null){
    if(!/^[1-9]\d{0,18}$/.test(runId))return 'OTHER';
    const response=await request('actions/runs/'+runId);
    if(response.status===404){await response.body?.cancel();return 'ABSENT';}
    if(!response.ok)throw Error('SCHEDULER_RUNS_UNAVAILABLE');
    run=await response.json() as any;
    if(String(run?.id)!==runId||run.path!==PERFORMANCE_FILE||run.head_branch!=='main'||run.display_title!==title)return 'OTHER';
   }else{
    const response=await request('actions/workflows/talabat-performance-daily.yml/runs?event=workflow_dispatch&branch=main&per_page=30');if(!response.ok)throw Error('SCHEDULER_RUNS_UNAVAILABLE');
    const body=await response.json() as any;if(!Array.isArray(body.workflow_runs))throw Error('SCHEDULER_RUNS_UNAVAILABLE');
    const matches=body.workflow_runs.filter((row:any)=>row?.path===PERFORMANCE_FILE&&row.head_branch==='main'&&row.display_title===title);
    if(!matches.length)return 'ABSENT';if(matches.length!==1)return 'OTHER';
    run=matches[0];
   }
   if(run.status!=='completed')return 'RUNNING';
   if(run.conclusion!=='failure'||!Number.isSafeInteger(run.id)||run.id<=0)return 'OTHER';
   const jobs=await request('actions/runs/'+run.id+'/jobs?per_page=10');if(!jobs.ok)throw Error('SCHEDULER_RUNS_UNAVAILABLE');
   const list=(await jobs.json() as any)?.jobs;if(!Array.isArray(list))throw Error('SCHEDULER_RUNS_UNAVAILABLE');
   const failed=list.flatMap((job:any)=>Array.isArray(job?.steps)?job.steps:[]).filter((step:any)=>step?.conclusion==='failure');
   return failed.length===1&&failed[0].name===RECOVERABLE_STEP?'FAILED_EMPTY':'OTHER';
  },
  async busy(){
   // Current jobs are short-lived; use the latest page and fail closed on malformed data.
   const response=await request('actions/runs?per_page=100');if(!response.ok)throw Error('SCHEDULER_RUNS_UNAVAILABLE');
   const body=await response.json() as any;if(!Array.isArray(body.workflow_runs))throw Error('SCHEDULER_RUNS_UNAVAILABLE');
   const paths=Object.values(workflows).map(file=>'.github/workflows/'+file);
   return body.workflow_runs.some((row:any)=>paths.includes(row?.path)&&row.status!=='completed');
  }
 };
}

export async function runTalabatScheduler(store:SchedulerStore,github:SchedulerGithub,now:number,startAt:string,signal?:AbortSignal,clock?:()=>number){
 // Default clock: the supplied tick time plus real elapsed time, so slow GitHub calls count against the deadline.
 const began=Date.now(),current=clock??(()=>now+(Date.now()-began));
 const slots=dueTalabatSlots(now,startAt),recoverySlot=dueRecoverySlot(now,startAt);
 if(!slots.length&&!recoverySlot)return {code:'NOT_DUE',slots:[]};
 const flags=await github.flags();
 if(flags.TALABAT_EXTERNAL_SCHEDULER_ENABLED!=='1')throw Error('NATIVE_SCHEDULER_NOT_SWITCHED');
 const required=['TALABAT_COLLECTOR_MODE','REPORT_COLLECTOR_MODE','TSTAR_COLLECTOR_MODE'];
 if(required.some(name=>flags[name]!=='github'))throw Error('SCHEDULER_RUNNER_INVALID');
 if(await github.busy())return {code:'BUSY',slots};
 const enabled=slots.filter(slot=>slot.kind==='ratings'||flags[slot.kind==='performance'?'REPORT_DAILY_SCHEDULE_ENABLED':'TSTAR_DAILY_SCHEDULE_ENABLED']==='1');
 const issues:Array<{slot:SchedulerSlot;state:State;runId:string|null}>=[];
 for(const slot of enabled){
  signal?.throwIfAborted();
  if(!await store.claim(slot)){
   const previous=await store.state(slot);
   if(previous.state!=='ACCEPTED')issues.push({slot,...previous});
   continue;
  }
  // Claim is committed before sending. Unknown delivery is never blindly resent.
  if(signal?.aborted){await store.finish(slot,'REJECTED',null);return {code:'REVIEW_REQUIRED',slot,state:'REJECTED',runId:null};}
  const result=await github.dispatch(slot);await store.finish(slot,result.state,result.runId);
  return {code:result.state==='ACCEPTED'&&!issues.length?'DISPATCHED':'REVIEW_REQUIRED',slot,...result,issues};
 }
 if(issues.length||!recoverySlot)return {code:issues.length?'REVIEW_REQUIRED':'CHECKED',slots:enabled,issues};
 return runPerformanceRecovery(store,github,flags,recoverySlot,enabled,signal,current);
}

/** Runs only after every normal slot is settled. Never resends UNKNOWN/REJECTED and never claims before eligibility is proven. */
async function runPerformanceRecovery(store:SchedulerStore,github:SchedulerGithub,flags:Flags,slot:SchedulerSlot,enabled:SchedulerSlot[],signal:AbortSignal|undefined,clock:()=>number){
 const skip=(reason:string)=>({code:'RECOVERY_NOT_ELIGIBLE',reason,slots:enabled,issues:[] as Array<{slot:SchedulerSlot;state:State;runId:string|null}>});
 if(flags.REPORT_RECOVERY_ENABLED!=='1'||flags.REPORT_DAILY_SCHEDULE_ENABLED!=='1')return skip('RECOVERY_DISABLED');
 const original=originalPerformanceSlot(slot),deadline=recoveryDeadline(slot);
 let previous:{state:State;runId:string|null}|undefined;
 try{previous=await store.state(original);}
 catch(error){
  // A missing ledger row is a normal "never dispatched"; any other failure is a database problem and needs review.
  if(!(error instanceof Error&&error.message==='SCHEDULER_STATE_INVALID'))return {code:'REVIEW_REQUIRED',reason:'LEDGER_UNAVAILABLE',slots:enabled,issues:[] as Array<{slot:SchedulerSlot;state:State;runId:string|null}>};
 }
 if(previous?.state!=='ACCEPTED')return skip('ORIGINAL_NOT_ACCEPTED');
 const run=await github.originalRun?.(original.at,previous.runId);
 if(run!=='FAILED_EMPTY')return skip(run==='RUNNING'?'ORIGINAL_RUNNING':run==='ABSENT'||run===undefined?'ORIGINAL_RUN_NOT_FOUND':'ORIGINAL_FAILURE_NOT_RECOVERABLE');
 // Eligibility used external calls: re-check the window and cancellation before committing a claim.
 if(signal?.aborted||clock()>deadline)return skip('RECOVERY_WINDOW_EXPIRED');
 if(!await store.claim(slot)){
  const earlier=await store.state(slot);
  return earlier?.state==='ACCEPTED'?skip('RECOVERY_ALREADY_DISPATCHED'):{code:'REVIEW_REQUIRED',slot,...earlier,issues:[{slot,...earlier}]};
 }
 // Claim is committed; never send after the deadline or an abort, and never leave it replayable.
 if(signal?.aborted||clock()>deadline){await store.finish(slot,'REJECTED',null);return {code:'REVIEW_REQUIRED',slot,state:'REJECTED' as State,runId:null,reason:'RECOVERY_WINDOW_EXPIRED',issues:[]};}
 const result=await github.dispatch(slot);await store.finish(slot,result.state,result.runId);
 return {code:result.state==='ACCEPTED'?'DISPATCHED':'REVIEW_REQUIRED',slot,...result,issues:[]};
}

export function createTalabatSchedulerHandler(env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,store:SchedulerStore=new PostgresSchedulerStore()){
 return async(request:IncomingMessage,response:ServerResponse)=>{
  response.setHeader('Cache-Control','no-store, private');response.setHeader('Content-Type','application/json; charset=utf-8');
  const send=(status:number,body:unknown)=>{response.statusCode=status;response.end(JSON.stringify(body));};
  if(request.method!=='POST'){response.setHeader('Allow','POST');return send(405,{error:'METHOD_NOT_ALLOWED'});}
  const url=new URL(request.url||'','https://dashboard.invalid');
  if(url.searchParams.size!==1||url.searchParams.get('scheduler')!=='talabat')return send(400,{error:'INVALID_SCHEDULER_REQUEST'});
  if(!watchdogAuthorized(request.headers.authorization,env.TALABAT_SCHEDULER_SECRET))return send(401,{error:'UNAUTHORIZED'});
  if(env.TALABAT_SCHEDULER_ENABLED!=='1')return send(503,{error:'SCHEDULER_DISABLED'});
  const token=env.TALABAT_GITHUB_DISPATCH_TOKEN;
  if(!token||token.length<32||token.length>1024||/\s/.test(token))return send(503,{error:'SCHEDULER_NOT_CONFIGURED'});
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('SCHEDULER_TIMEOUT'));},22000);});
   const result=await Promise.race([runTalabatScheduler(store,schedulerGithub(token,fetcher,controller.signal),Date.now(),env.TALABAT_SCHEDULER_START_AT||'',controller.signal),deadline]);
   return send(result.code==='REVIEW_REQUIRED'?503:result.code==='BUSY'?202:200,result);
  }catch(error){
   const codes=['NATIVE_SCHEDULER_NOT_SWITCHED','SCHEDULER_FLAGS_UNAVAILABLE','SCHEDULER_RUNS_UNAVAILABLE','SCHEDULER_RUNNER_INVALID','SCHEDULER_START_INVALID','SCHEDULER_TIMEOUT'];
   return send(503,{error:error instanceof Error&&codes.includes(error.message)?error.message:'SCHEDULER_CHECK_FAILED'});
  }finally{clearTimeout(timer);}
 };
}

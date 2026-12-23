import type {IncomingMessage,ServerResponse} from 'node:http';
import {authDatabase} from '../auth.ts';
import {watchdogAuthorized} from './collector-watchdog.ts';
import {noonPeriodState,noonReportProjection} from './noon-daily-evidence.ts';
import {soundObservation} from './noon-performance-requests.ts';

const REPO='abdulla95zf-max/noon-rating-monitor-cloud';
const WORKFLOW='noon-performance-collector.yml';
const MINUTE=60_000;
// A run holds the session ROTATING only briefly; an older mark is left by a crashed run and needs a person.
const STUCK_AFTER=20*MINUTE;
// UTC minutes of day. Dubai 09:32 and 09:47; each window also admits the fallback tick five minutes later
// and closes early enough for a run to finish near the 10:00 report.
const WINDOWS=[{slot:'initial',start:5*60+32,end:5*60+42},{slot:'recovery',start:5*60+47,end:5*60+54}] as const;
export type NoonSlot={slot:'initial'|'recovery';date:string;deadline:number};
type State='DISPATCHING'|'ACCEPTED'|'UNKNOWN'|'REJECTED'|'DEFERRED';
export type NoonLedgerRow={state:State;runId:string|null};
// Only outcomes the collector classifies as transient or not yet published. Everything else waits for a person.
export const NOON_RETRYABLE_OUTCOMES:ReadonlySet<string>=new Set(['ALL_ZERO_UNCONFIRMED','PARTIAL','BUSY','TRANSIENT_FAILURE']);

/** The report date is Dubai yesterday as of the slot, never as of when a run happens to start. */
export function dueNoonSlot(now:number):NoonSlot|null{
 if(!Number.isFinite(now))return null;
 const day=new Date(now);day.setUTCHours(0,0,0,0);
 for(const window of WINDOWS){
  const at=day.getTime()+window.start*MINUTE,end=day.getTime()+window.end*MINUTE;
  if(now>=at&&now<end)return {slot:window.slot,date:new Date(at+4*60*MINUTE-24*60*MINUTE).toISOString().slice(0,10),deadline:end};
 }
 return null;
}

export interface NoonSchedulerStore{
 read(date:string,slot:string):Promise<NoonLedgerRow|null>;
 /** Whether the newest saved one-day snapshot of the date is already trustworthy. */
 settled(date:string,now:number):Promise<boolean>;
 session():Promise<{status:string|null;updatedAt:number|null;expired:boolean|null}>;
 outcome(date:string,slot:string):Promise<string|null>;
 claim(date:string,slot:string):Promise<boolean>;
 finish(date:string,slot:string,state:State,runId:string|null):Promise<void>;
}
type Database={query(config:{text:string;values?:unknown[];query_timeout:number}):Promise<{rows:any[]}>};
// Tables are created by docs/noon-scheduler.sql and by the collector. This code never creates them.
export class PostgresNoonSchedulerStore implements NoonSchedulerStore{
 private readonly database:()=>Database;
 constructor(database:()=>Database=authDatabase){this.database=database;}
 private query(text:string,values:unknown[]=[]){return this.database().query({text,values,query_timeout:4000});}
 async read(date:string,slot:string){
  const row=(await this.query('SELECT state,run_id FROM dashboard_noon_scheduler WHERE target_date=$1 AND slot=$2',[date,slot])).rows[0];
  if(!row)return null;
  if(!['DISPATCHING','ACCEPTED','UNKNOWN','REJECTED','DEFERRED'].includes(row.state))throw Error('NOON_LEDGER_INVALID');
  return {state:row.state as State,runId:row.run_id??null};
 }
 async settled(date:string,now:number){
  const row=(await this.query(`SELECT observed_at,payload->>'observedAt' AS payload_observed_at,payload->'period'->>'startDate' AS period_from,payload->'period'->>'endDate' AS period_to,${noonReportProjection('payload')} AS reports
   FROM noon_performance_snapshots WHERE period_from=$1 AND period_to=$1 ORDER BY observed_at DESC,created_at DESC,id DESC LIMIT 1`,[date])).rows[0];
  if(!row)return false;
  const observedAt=new Date(row.observed_at).getTime();
  // Same rule as the request status: an unsound observation time settles nothing.
  if(!soundObservation({observedAt,payloadObservedAt:Date.parse(row.payload_observed_at)},now))return false;
  // The date is always completed here, so the following Dubai day stands for "today".
  const next=new Date(Date.parse(date+'T00:00:00Z')+86_400_000).toISOString().slice(0,10);
  return noonPeriodState({periodFrom:row.period_from,periodTo:row.period_to,observedAt,reports:row.reports??[]},date,date,next)==='VALID';
 }
 async session(){
  // Only the status and its time: the encrypted envelope is never read here.
  const session=(await this.query('SELECT status,updated_at FROM noon_browser_session WHERE id=1')).rows[0];
  const health=(await this.query('SELECT expired FROM noon_session_health WHERE id=1')).rows[0];
  return {status:session?.status??null,updatedAt:session?.updated_at?new Date(session.updated_at).getTime():null,expired:typeof health?.expired==='boolean'?health.expired:null};
 }
 async outcome(date:string,slot:string){
  return (await this.query('SELECT outcome FROM noon_daily_order_outcomes WHERE target_date=$1 AND slot=$2',[date,slot])).rows[0]?.outcome??null;
 }
 async claim(date:string,slot:string){
  return (await this.query("INSERT INTO dashboard_noon_scheduler(target_date,slot,state) VALUES($1,$2,'DISPATCHING') ON CONFLICT(target_date,slot) DO NOTHING RETURNING slot",[date,slot])).rows.length===1;
 }
 async finish(date:string,slot:string,state:State,runId:string|null){
  const result=await this.query("UPDATE dashboard_noon_scheduler SET state=$3,run_id=$4,updated_at=now() WHERE target_date=$1 AND slot=$2 AND state='DISPATCHING' RETURNING slot",[date,slot,state,runId]);
  if(result.rows.length!==1)throw Error('NOON_LEDGER_SAVE_FAILED');
 }
}

export interface NoonSchedulerGithub{
 busy():Promise<boolean>;
 dispatch(slot:NoonSlot):Promise<{state:Exclude<State,'DISPATCHING'>;runId:string|null}>;
}
export function noonSchedulerGithub(token:string,fetcher:typeof fetch=fetch,signal?:AbortSignal):NoonSchedulerGithub{
 const request=(path:string,init:RequestInit={})=>{
  signal?.throwIfAborted();return fetcher(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/${path}`,{...init,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(6000)]):AbortSignal.timeout(6000),headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2026-03-10',...init.headers}});
 };
 return {
  // Any queued or running Performance run counts: scheduled, dashboard request or manual.
  async busy(){
   const response=await request('runs?per_page=10');if(!response.ok)throw Error('NOON_RUNS_UNAVAILABLE');
   const body=await response.json() as any;if(!Array.isArray(body.workflow_runs))throw Error('NOON_RUNS_UNAVAILABLE');
   return body.workflow_runs.some((run:any)=>run?.status!=='completed');
  },
  async dispatch(slot){
   try{
    const response=await request('dispatches',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref:'main',inputs:{target_date:slot.date,scheduler_slot:slot.slot}})});
    if(response.status===204)return {state:'ACCEPTED',runId:null};
    if(response.status===200){const id=((await response.json()) as any)?.workflow_run_id;return Number.isSafeInteger(id)&&id>0?{state:'ACCEPTED',runId:String(id)}:{state:'UNKNOWN',runId:null};}
    await response.body?.cancel();
    if(response.status===429||(response.status===403&&(response.headers.has('retry-after')||response.headers.get('x-ratelimit-remaining')==='0')))return {state:'DEFERRED',runId:null};
    return {state:[400,401,403,404,422].includes(response.status)?'REJECTED':'UNKNOWN',runId:null};
   }catch{return {state:'UNKNOWN',runId:null};}
  }
 };
}

export async function runNoonScheduler(store:NoonSchedulerStore,github:NoonSchedulerGithub,now:number,signal?:AbortSignal,clock?:()=>number){
 const began=Date.now(),current=clock??(()=>now+(Date.now()-began));
 const slot=dueNoonSlot(now);
 if(!slot)return {code:'NOT_DUE'};
 const base={date:slot.date,slot:slot.slot},review=(reason:string,extra:object={})=>({...base,code:'REVIEW_REQUIRED',reason,...extra});
 const settle=(row:NoonLedgerRow)=>row.state==='ACCEPTED'?{...base,code:'ALREADY_DISPATCHED'}:review('DISPATCH_'+row.state);
 const existing=await store.read(slot.date,slot.slot);
 if(existing)return settle(existing);
 const initial=slot.slot==='recovery'?await store.read(slot.date,'initial'):null;
 if(await store.settled(slot.date,current()))return {...base,code:'ALREADY_SETTLED'};
 if(slot.slot==='recovery'){
  // An ambiguous or refused initial attempt is never replayed. With no ledger row nothing was dispatched,
  // so recovery is then the first attempt.
  if(initial?.state==='UNKNOWN'||initial?.state==='DISPATCHING')return review('INITIAL_AMBIGUOUS');
  if(initial?.state==='REJECTED')return review('INITIAL_REJECTED');
 }
 // Checked before the outcome: a run still in progress has not reported it.
 if(await github.busy())return {...base,code:'BUSY'};
 if(slot.slot==='recovery'){
  // An accepted dispatch must have reported. A report without a ledger row (a manual dispatch) binds too.
  const outcome=await store.outcome(slot.date,'initial');
  if((outcome!==null||initial?.state==='ACCEPTED')&&!(outcome&&NOON_RETRYABLE_OUTCOMES.has(outcome)))return review('RECOVERY_BLOCKED',{outcome:outcome??'NO_OUTCOME'});
 }
 const session=await store.session();
 if(session.status==='ROTATING')return session.updatedAt!==null&&current()-session.updatedAt<=STUCK_AFTER?{...base,code:'BUSY'}:review('SESSION_STUCK');
 if(session.expired!==false)return review(session.expired?'SESSION_EXPIRED':'SESSION_UNKNOWN');
 // Recovery never logs in, so it needs a session that can renew itself.
 if(!(session.status==='READY'||(slot.slot==='initial'&&session.status==='UNCERTAIN')))return review(session.status?'SESSION_NOT_ELIGIBLE':'SESSION_UNKNOWN');
 if(signal?.aborted||current()>=slot.deadline)return {...base,code:'WINDOW_EXPIRED'};
 if(!await store.claim(slot.date,slot.slot)){const row=await store.read(slot.date,slot.slot);if(!row)throw Error('NOON_LEDGER_INVALID');return settle(row);}
 if(signal?.aborted||current()>=slot.deadline){await store.finish(slot.date,slot.slot,'DEFERRED',null);return review('WINDOW_EXPIRED');}
 const result=await github.dispatch(slot);await store.finish(slot.date,slot.slot,result.state,result.runId);
 return {...base,code:result.state==='ACCEPTED'?'DISPATCHED':'REVIEW_REQUIRED',state:result.state,runId:result.runId};
}

export function createNoonSchedulerHandler(env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,store:NoonSchedulerStore=new PostgresNoonSchedulerStore(),clock:()=>number=Date.now){
 return async(request:IncomingMessage,response:ServerResponse)=>{
  response.setHeader('Cache-Control','no-store, private');response.setHeader('Content-Type','application/json; charset=utf-8');
  const send=(status:number,body:unknown)=>{response.statusCode=status;response.end(JSON.stringify(body));};
  if(request.method!=='POST'){response.setHeader('Allow','POST');return send(405,{error:'METHOD_NOT_ALLOWED'});}
  const url=new URL(request.url||'','https://dashboard.invalid');
  if(url.searchParams.size!==1||url.searchParams.get('scheduler')!=='noon')return send(400,{error:'INVALID_SCHEDULER_REQUEST'});
  if(!watchdogAuthorized(request.headers.authorization,env.NOON_SCHEDULER_SECRET))return send(401,{error:'UNAUTHORIZED'});
  if(env.NOON_SCHEDULER_ENABLED!=='1')return send(503,{error:'SCHEDULER_DISABLED'});
  const token=env.NOON_GITHUB_DISPATCH_TOKEN?.trim();
  if(!token||token.length>1024||/\s/.test(token))return send(503,{error:'SCHEDULER_NOT_CONFIGURED'});
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('SCHEDULER_TIMEOUT'));},22000);});
   const result=await Promise.race([runNoonScheduler(store,noonSchedulerGithub(token,fetcher,controller.signal),clock(),controller.signal),deadline]);
   return send(result.code==='REVIEW_REQUIRED'?503:result.code==='BUSY'?202:200,result);
  }catch(error:any){
   // 42P01: a required table is missing. Fail closed without creating it.
   const code=error?.code==='42P01'?'LEDGER_NOT_MIGRATED':['NOON_RUNS_UNAVAILABLE','SCHEDULER_TIMEOUT'].includes(error?.message)?error.message:'SCHEDULER_CHECK_FAILED';
   return send(503,{error:code});
  }finally{clearTimeout(timer);}
 };
}

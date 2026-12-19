import type {IncomingMessage,ServerResponse} from 'node:http';
import {authDatabase} from '../auth.ts';
import {watchdogAuthorized} from './collector-watchdog.ts';
import {settledKeetaDay,type KeetaDayFacts} from './keeta-daily-evidence.ts';

const REPO='abdulla95zf-max/keeta-rating-monitor-cloud';
const WORKFLOW='keeta-daily-orders.yml';
export const KEETA_ACCOUNTS=['kabab-fareej','frb-shawarma','frb-kabab','taazaa-mumbai','kabab-al-sham'] as const;
const MINUTE=60_000;
// UTC minutes of day. Dubai 07:00 and 08:30; each window also admits the fallback tick ten minutes later.
const WINDOWS=[{slot:'initial',start:3*60,end:3*60+20},{slot:'recovery',start:4*60+30,end:4*60+50}] as const;
export type KeetaSlot={slot:'initial'|'recovery';date:string;at:string;deadline:number};
// DEFERRED: certainly not started and safe to try again (rate limit, or the window closed before sending).
// REJECTED: GitHub refused the request itself (authentication, permission, missing workflow, bad input).
type State='DISPATCHING'|'ACCEPTED'|'UNKNOWN'|'REJECTED'|'DEFERRED';
export type LedgerRow={state:State;accounts:string[];runId:string|null};
// Only outcomes where another attempt can help. Authentication, scope and configuration failures, and
// accounts with no recorded outcome, wait for a person.
export const RETRYABLE_OUTCOMES:ReadonlySet<string>=new Set(['NOT_READY','ALL_ZERO_UNCONFIRMED','PARTIAL','KEPT_EXISTING','BUSY','TRANSIENT_FAILURE']);

/** The target date is derived from the slot, never from when a run happens to start. */
export function dueKeetaSlot(now:number):KeetaSlot|null{
 if(!Number.isFinite(now))return null;
 const day=new Date(now);day.setUTCHours(0,0,0,0);
 for(const window of WINDOWS){
  const at=day.getTime()+window.start*MINUTE,end=day.getTime()+window.end*MINUTE;
  if(now>=at&&now<end)return {slot:window.slot,date:new Date(at+4*60*MINUTE-24*60*MINUTE).toISOString().slice(0,10),at:new Date(at).toISOString(),deadline:end};
 }
 return null;
}

/** The scheduler slot label of a report date's initial run: 07:00 Dubai on the following day. */
export const initialSlotAt=(date:string)=>new Date(Date.parse(date+'T00:00:00Z')+(24*60+WINDOWS[0].start)*MINUTE).toISOString();

export interface KeetaSchedulerStore{
 read(date:string,slot:string):Promise<LedgerRow|null>;
 /** Accounts that do not yet hold settled evidence for the date. */
 unsettled(date:string):Promise<string[]>;
 /** Per-account outcomes the initial run recorded for its scheduler slot. */
 outcomes(date:string,slot:string):Promise<Record<string,string>>;
 claim(date:string,slot:string,accounts:string[]):Promise<boolean>;
 finish(date:string,slot:string,state:State,runId:string|null):Promise<void>;
}
type Database={query(config:{text:string;values?:unknown[];query_timeout:number}):Promise<{rows:any[]}>};
// The ledger is created by docs/keeta-scheduler.sql. This code never creates tables.
export class PostgresKeetaSchedulerStore implements KeetaSchedulerStore{
 private readonly database:()=>Database;
 constructor(database:()=>Database=authDatabase){this.database=database;}
 private query(text:string,values:unknown[]=[]){return this.database().query({text,values,query_timeout:4000});}
 async read(date:string,slot:string){
  const row=(await this.query('SELECT state,accounts,run_id FROM dashboard_keeta_scheduler WHERE target_date=$1 AND slot=$2',[date,slot])).rows[0];
  if(!row)return null;
  if(!['DISPATCHING','ACCEPTED','UNKNOWN','REJECTED','DEFERRED'].includes(row.state))throw Error('KEETA_LEDGER_INVALID');
  return {state:row.state as State,accounts:String(row.accounts).split(','),runId:row.run_id??null};
 }
 async unsettled(date:string){
  const scope=(await this.query('SELECT account_key,array_agg(shop_id) AS ids FROM keeta_account_shops GROUP BY account_key')).rows;
  // Latest revision per account, projected to the fields the rules need; payloads are not transferred.
  const latest=(await this.query(`SELECT DISTINCT ON (account) account,observed_at,payload->>'periodFrom' AS period_from,payload->>'periodTo' AS period_to,
   coalesce(payload->'coverage'->>'business','')='true' AS business,coalesce(payload->'coverage'->>'service','')='true' AS service,
   (SELECT jsonb_agg(jsonb_build_object('id',x->'shopId','orders',x->'business'->'shop_valid_order_num','income',x->'business'->'shop_income'))
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'shops')='array' THEN payload->'shops' ELSE '[]'::jsonb END) x) AS shops
   FROM (SELECT coalesce(to_jsonb(s)->>'account_key','kabab-fareej') AS account,s.* FROM keeta_performance_period_snapshots s WHERE period_from=$1 AND period_to=$1) s
   ORDER BY account,observed_at DESC,id DESC`,[date])).rows;
  return KEETA_ACCOUNTS.filter(account=>{
   const row=latest.find(r=>r.account===account),ids=scope.find(r=>r.account_key===account)?.ids??[];
   const facts:KeetaDayFacts|undefined=row&&{periodFrom:row.period_from,periodTo:row.period_to,business:row.business===true,service:row.service===true,observedAt:new Date(row.observed_at).toISOString(),shops:row.shops??[]};
   return !settledKeetaDay(facts,date,ids);
  });
 }
 async outcomes(date:string,slot:string){
  const rows=(await this.query('SELECT account_key,outcome FROM keeta_daily_order_outcomes WHERE target_date=$1 AND scheduler_slot=$2',[date,slot])).rows;
  return Object.fromEntries(rows.map(r=>[String(r.account_key),String(r.outcome)]));
 }
 async claim(date:string,slot:string,accounts:string[]){
  return (await this.query("INSERT INTO dashboard_keeta_scheduler(target_date,slot,state,accounts) VALUES($1,$2,'DISPATCHING',$3) ON CONFLICT(target_date,slot) DO NOTHING RETURNING slot",[date,slot,accounts.join(',')])).rows.length===1;
 }
 async finish(date:string,slot:string,state:State,runId:string|null){
  const result=await this.query("UPDATE dashboard_keeta_scheduler SET state=$3,run_id=$4,updated_at=now() WHERE target_date=$1 AND slot=$2 AND state='DISPATCHING' RETURNING slot",[date,slot,state,runId]);
  if(result.rows.length!==1)throw Error('KEETA_LEDGER_SAVE_FAILED');
 }
}

export interface KeetaSchedulerGithub{
 busy():Promise<boolean>;
 dispatch(slot:KeetaSlot,accounts:string[]):Promise<{state:Exclude<State,'DISPATCHING'>;runId:string|null}>;
}
export function keetaSchedulerGithub(token:string,fetcher:typeof fetch=fetch,signal?:AbortSignal):KeetaSchedulerGithub{
 const request=(path:string,init:RequestInit={})=>{
  signal?.throwIfAborted();return fetcher(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/${path}`,{...init,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(6000)]):AbortSignal.timeout(6000),headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2026-03-10',...init.headers}});
 };
 return {
  async busy(){
   const response=await request('runs?per_page=10');if(!response.ok)throw Error('KEETA_RUNS_UNAVAILABLE');
   const body=await response.json() as any;if(!Array.isArray(body.workflow_runs))throw Error('KEETA_RUNS_UNAVAILABLE');
   return body.workflow_runs.some((run:any)=>run?.status!=='completed');
  },
  async dispatch(slot,accounts){
   try{
    const response=await request('dispatches',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref:'main',inputs:{target_date:slot.date,accounts:accounts.join(','),scheduler_slot:slot.at}})});
    if(response.status===204)return {state:'ACCEPTED',runId:null};
    if(response.status===200){const id=((await response.json()) as any)?.workflow_run_id;return Number.isSafeInteger(id)&&id>0?{state:'ACCEPTED',runId:String(id)}:{state:'UNKNOWN',runId:null};}
    await response.body?.cancel();
    // GitHub reports rate limits as 429, or as 403 with a retry or exhausted-quota header.
    if(response.status===429||(response.status===403&&(response.headers.has('retry-after')||response.headers.get('x-ratelimit-remaining')==='0')))return {state:'DEFERRED',runId:null};
    return {state:[400,401,403,404,422].includes(response.status)?'REJECTED':'UNKNOWN',runId:null};
   }catch{return {state:'UNKNOWN',runId:null};}
  }
 };
}

export async function runKeetaScheduler(store:KeetaSchedulerStore,github:KeetaSchedulerGithub,now:number,signal?:AbortSignal,clock?:()=>number){
 const began=Date.now(),current=clock??(()=>now+(Date.now()-began));
 const slot=dueKeetaSlot(now);
 if(!slot)return {code:'NOT_DUE'};
 const base={date:slot.date,slot:slot.slot};
 const settle=(row:LedgerRow)=>row.state==='ACCEPTED'?{...base,code:'ALREADY_DISPATCHED'}:{...base,code:'REVIEW_REQUIRED',reason:'DISPATCH_'+row.state};
 const existing=await store.read(slot.date,slot.slot);
 if(existing)return settle(existing);
 const initial=slot.slot==='recovery'?await store.read(slot.date,'initial'):null;
 // An initial dispatch with an unknown outcome may still be running: never replay it.
 if(initial&&(initial.state==='UNKNOWN'||initial.state==='DISPATCHING'))return {...base,code:'REVIEW_REQUIRED',reason:'INITIAL_AMBIGUOUS'};
 if(initial?.state==='REJECTED')return {...base,code:'REVIEW_REQUIRED',reason:'INITIAL_REJECTED'};
 const pending=await store.unsettled(slot.date);
 let accounts=initial?pending.filter(account=>initial.accounts.includes(account)):pending;
 if(!accounts.length)return {...base,code:'ALL_SETTLED'};
 // Checked before the outcomes: a run still in progress has only reported part of them.
 // No claim while a Daily Orders run is queued or running; the fallback tick can still try.
 if(await github.busy())return {...base,code:'BUSY'};
 // A dispatched initial run restricts recovery to accounts it reported as retryable. A
 // deferred or missing initial dispatch attempted nothing, so every unsettled account is still on its first attempt.
 let blocked:Record<string,string>|undefined;
 if(initial?.state==='ACCEPTED'){
  const outcomes=await store.outcomes(slot.date,initialSlotAt(slot.date));
  const stopped=accounts.filter(account=>!RETRYABLE_OUTCOMES.has(outcomes[account]??''));
  if(stopped.length)blocked=Object.fromEntries(stopped.map(account=>[account,outcomes[account]??'NO_OUTCOME']));
  accounts=accounts.filter(account=>!stopped.includes(account));
  if(!accounts.length)return {...base,code:'REVIEW_REQUIRED',reason:'RECOVERY_BLOCKED',blocked};
 }
 if(signal?.aborted||current()>=slot.deadline)return {...base,code:'WINDOW_EXPIRED'};
 if(!await store.claim(slot.date,slot.slot,accounts)){const row=await store.read(slot.date,slot.slot);if(!row)throw Error('KEETA_LEDGER_INVALID');return settle(row);}
 if(signal?.aborted||current()>=slot.deadline){await store.finish(slot.date,slot.slot,'DEFERRED',null);return {...base,code:'REVIEW_REQUIRED',reason:'WINDOW_EXPIRED'};}
 const result=await github.dispatch(slot,accounts);await store.finish(slot.date,slot.slot,result.state,result.runId);
 return {...base,code:result.state==='ACCEPTED'?'DISPATCHED':'REVIEW_REQUIRED',accounts,state:result.state,runId:result.runId,...(blocked?{blocked}:{})};
}

export function createKeetaSchedulerHandler(env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,store:KeetaSchedulerStore=new PostgresKeetaSchedulerStore(),clock:()=>number=Date.now){
 return async(request:IncomingMessage,response:ServerResponse)=>{
  response.setHeader('Cache-Control','no-store, private');response.setHeader('Content-Type','application/json; charset=utf-8');
  const send=(status:number,body:unknown)=>{response.statusCode=status;response.end(JSON.stringify(body));};
  if(request.method!=='POST'){response.setHeader('Allow','POST');return send(405,{error:'METHOD_NOT_ALLOWED'});}
  const url=new URL(request.url||'','https://dashboard.invalid');
  if(url.searchParams.size!==1||url.searchParams.get('scheduler')!=='keeta')return send(400,{error:'INVALID_SCHEDULER_REQUEST'});
  if(!watchdogAuthorized(request.headers.authorization,env.KEETA_SCHEDULER_SECRET))return send(401,{error:'UNAUTHORIZED'});
  if(env.KEETA_SCHEDULER_ENABLED!=='1')return send(503,{error:'SCHEDULER_DISABLED'});
  const token=env.KEETA_GITHUB_DISPATCH_TOKEN?.trim();
  if(!token||token.length>1024||/\s/.test(token))return send(503,{error:'SCHEDULER_NOT_CONFIGURED'});
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('SCHEDULER_TIMEOUT'));},22000);});
   const result=await Promise.race([runKeetaScheduler(store,keetaSchedulerGithub(token,fetcher,controller.signal),clock(),controller.signal),deadline]);
   return send(result.code==='REVIEW_REQUIRED'?503:result.code==='BUSY'?202:200,result);
  }catch(error:any){
   // 42P01: the ledger migration has not been applied. Fail closed without creating it.
   const code=error?.code==='42P01'?'LEDGER_NOT_MIGRATED':['KEETA_RUNS_UNAVAILABLE','SCHEDULER_TIMEOUT'].includes(error?.message)?error.message:'SCHEDULER_CHECK_FAILED';
   return send(503,{error:code});
  }finally{clearTimeout(timer);}
 };
}

import {authDatabase} from '../auth.ts';
import {watchdogAuthorized} from './collector-watchdog.ts';
import type {IncomingMessage,ServerResponse} from 'node:http';

const REPO='abdulla95zf-max/deliveroo-rating-monitor-cloud';
const MINUTE=60_000,DAY=24*60*MINUTE,DUBAI_OFFSET=4*60*MINUTE,PAGE=100;
// Operations feeds the 10:00 Daily Orders report, so it always goes first.
const WORKFLOWS=[{kind:'operations',file:'deliveroo-operations.yml'},{kind:'ratings',file:'ratings.yml'}] as const;
export type DeliverooKind=typeof WORKFLOWS[number]['kind'];
export type DeliverooState='DISPATCHING'|'ACCEPTED'|'UNKNOWN'|'REJECTED'|'DEFERRED';
export type DeliverooTick={day:string;midnight:number;fallback:boolean;deadline:number};
export type DeliverooRun={id:string;path:string;branch:string|null;status:string;conclusion:string|null;createdAt:number};
type Claim={claimed:true}|{claimed:false;state:DeliverooState;runId:string|null;fresh:boolean};
type Settled=Exclude<DeliverooState,'DISPATCHING'>;
type Outcome={workflow:DeliverooKind;code:string;runId?:string|null;review?:true};

/** 09:00-09:10 Dubai is the primary tick, 09:10-09:20 the fallback. Nothing else is ever due. */
export function dueDeliverooTick(now:number):DeliverooTick|null{
 if(!Number.isFinite(now))return null;
 const midnight=Math.floor((now+DUBAI_OFFSET)/DAY)*DAY-DUBAI_OFFSET,minutes=(now-midnight)/MINUTE;
 if(minutes<540||minutes>=560)return null;
 return {day:new Date(midnight+DUBAI_OFFSET).toISOString().slice(0,10),midnight,fallback:minutes>=550,deadline:midnight+560*MINUTE};
}

type Database={query(config:{text:string;values:Array<string|null>;query_timeout:number}):Promise<{rows:any[]}>};
export interface DeliverooSchedulerStore{
 claim(day:string,kind:DeliverooKind):Promise<Claim>;
 finish(day:string,kind:DeliverooKind,state:Settled,runId:string|null):Promise<void>;
}
/** Claims live in dashboard_deliveroo_scheduler (docs/deliveroo-scheduler.sql); this never creates or alters a table. */
export class PostgresDeliverooSchedulerStore implements DeliverooSchedulerStore{
 private readonly getDatabase:()=>Database;
 constructor(getDatabase:()=>Database=authDatabase){this.getDatabase=getDatabase;}
 async claim(day:string,kind:DeliverooKind):Promise<Claim>{
  const db=this.getDatabase();
  // Atomic on the primary key. An existing claim is only taken over when GitHub is known not to have created a run (DEFERRED).
  const won=await db.query({text:`INSERT INTO dashboard_deliveroo_scheduler(business_date,workflow,state) VALUES($1,$2,'DISPATCHING')
   ON CONFLICT(business_date,workflow) DO UPDATE SET state='DISPATCHING',run_id=NULL,updated_at=now()
   WHERE dashboard_deliveroo_scheduler.state='DEFERRED' RETURNING workflow`,values:[day,kind],query_timeout:3000});
  if(won.rows.length===1)return {claimed:true};
  const row=(await db.query({text:`SELECT state,run_id,updated_at>now()-interval '60 seconds' AS fresh
   FROM dashboard_deliveroo_scheduler WHERE business_date=$1 AND workflow=$2`,values:[day,kind],query_timeout:3000})).rows[0];
  if(!row||!['DISPATCHING','ACCEPTED','UNKNOWN','REJECTED','DEFERRED'].includes(row.state))throw Error('DELIVEROO_CLAIM_INVALID');
  return {claimed:false,state:row.state,runId:row.run_id??null,fresh:row.fresh===true};
 }
 async finish(day:string,kind:DeliverooKind,state:Settled,runId:string|null){
  const result=await this.getDatabase().query({text:`UPDATE dashboard_deliveroo_scheduler SET state=$3,run_id=$4,updated_at=now()
   WHERE business_date=$1 AND workflow=$2 AND state='DISPATCHING' RETURNING workflow`,values:[day,kind,state,runId],query_timeout:3000});
  if(result.rows.length!==1)throw Error('DELIVEROO_CLAIM_SAVE_FAILED');
 }
}

export interface DeliverooSchedulerGithub{
 runs(since:number):Promise<DeliverooRun[]>;
 dispatch(kind:DeliverooKind):Promise<{state:Settled;runId:string|null}>;
}
export function deliverooSchedulerGithub(token:string,fetcher:typeof fetch=fetch,signal?:AbortSignal):DeliverooSchedulerGithub{
 const request=(path:string,init:RequestInit={})=>{
  signal?.throwIfAborted();return fetcher(`https://api.github.com/repos/${REPO}/actions/${path}`,{...init,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(6000)]):AbortSignal.timeout(6000),headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2026-03-10',...init.headers}});
 };
 return {
  // Every branch is read: the collector's concurrency group is shared by all of them.
  async runs(since){
   const fail=()=>Error('DELIVEROO_RUNS_UNAVAILABLE');
   let body:any;
   try{const response=await request('runs?per_page='+PAGE);if(!response.ok){await response.body?.cancel();throw fail();}body=await response.json();}catch{throw fail();}
   if(!Array.isArray(body?.workflow_runs))throw fail();
   const runs:DeliverooRun[]=body.workflow_runs.map((row:any)=>{
    const createdAt=Date.parse(row?.created_at);
    if(!Number.isSafeInteger(row?.id)||row.id<=0||typeof row.path!=='string'||typeof row.status!=='string'||!Number.isFinite(createdAt)||(row.status==='completed'&&typeof row.conclusion!=='string'))throw fail();
    return {id:String(row.id),path:row.path,branch:row.head_branch??null,status:row.status,conclusion:row.conclusion??null,createdAt};
   });
   // A full page that does not reach back to midnight cannot prove that nothing ran today.
   if(runs.length>=PAGE&&runs.every(run=>run.createdAt>=since))throw fail();
   return runs;
  },
  async dispatch(kind){
   try{
    // The collector workflows declare no inputs; sending any would be refused with 422.
    const file=WORKFLOWS.find(row=>row.kind===kind)!.file;
    const response=await request(`workflows/${file}/dispatches`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref:'main'})});
    if(response.status===204)return {state:'ACCEPTED',runId:null};
    if(response.status===200){const id=((await response.json()) as any)?.workflow_run_id;return Number.isSafeInteger(id)&&id>0?{state:'ACCEPTED',runId:String(id)}:{state:'UNKNOWN',runId:null};}
    await response.body?.cancel();
    // GitHub reports rate limits as 429, or as 403 with a retry or exhausted-quota header: no run was created.
    if(response.status===429||(response.status===403&&(response.headers.has('retry-after')||response.headers.get('x-ratelimit-remaining')==='0')))return {state:'DEFERRED',runId:null};
    return {state:[400,401,403,404,422].includes(response.status)?'REJECTED':'UNKNOWN',runId:null};
   }catch{return {state:'UNKNOWN',runId:null};}
  }
 };
}

export async function runDeliverooScheduler(store:DeliverooSchedulerStore,github:DeliverooSchedulerGithub,now:number,signal?:AbortSignal,clock?:()=>number){
 const began=Date.now(),current=clock??(()=>now+(Date.now()-began)),tick=dueDeliverooTick(now);
 if(!tick)return {code:'NOT_DUE'};
 const expired=()=>signal?.aborted===true||current()>=tick.deadline;
 const runs=await github.runs(tick.midnight),workflows:Outcome[]=[];
 const pathOf=(file:string)=>'.github/workflows/'+file;
 // Any run of today counts, manual ones and failures included. Skipped native schedules collected nothing.
 const today=new Map(WORKFLOWS.map(({kind,file})=>[kind,runs.filter(run=>run.path===pathOf(file)&&run.branch==='main'&&run.createdAt>=tick.midnight&&run.conclusion!=='skipped').sort((a,b)=>b.createdAt-a.createdAt||Number(b.id)-Number(a.id))[0]]));
 const busy=runs.some(run=>run.status!=='completed'&&WORKFLOWS.some(({file})=>run.path===pathOf(file)));
 const finish=(code:string)=>({code:workflows.some(row=>row.review)?'REVIEW_REQUIRED':code,day:tick.day,tick:tick.fallback?'fallback':'primary',workflows});
 let dispatched=false,inProgress=false;
 for(const {kind} of WORKFLOWS){
  const run=today.get(kind);
  if(run){
   if(run.status!=='completed')workflows.push({workflow:kind,code:'RUNNING',runId:run.id});
   else if(run.conclusion==='success')workflows.push({workflow:kind,code:'SUCCEEDED',runId:run.id});
   // Reported, never collected again automatically.
   else workflows.push({workflow:kind,code:'RUN_'+run.conclusion!.toUpperCase(),runId:run.id,review:true});
   continue;
  }
  // The collector queue keeps a single pending run, so nothing is added while one is active.
  // No later tick can pick this up after the fallback, so it needs a person.
  if(busy){workflows.push({workflow:kind,code:'WAITING_FOR_ACTIVE_RUN',...(tick.fallback?{review:true as const}:{})});continue;}
  // A concurrent request is dispatching an earlier workflow: let it keep the order.
  if(inProgress){workflows.push({workflow:kind,code:'IN_PROGRESS'});continue;}
  if(expired()){workflows.push({workflow:kind,code:'WINDOW_EXPIRED',review:true});continue;}
  const claim=await store.claim(tick.day,kind);
  if(!claim.claimed){
   if(claim.state==='DISPATCHING'&&claim.fresh){inProgress=true;workflows.push({workflow:kind,code:'IN_PROGRESS'});}
   // Accepted moments ago but not listed yet; by the fallback it must be visible.
   else if(claim.state==='ACCEPTED'&&!tick.fallback)workflows.push({workflow:kind,code:'ALREADY_DISPATCHED',runId:claim.runId});
   else workflows.push({workflow:kind,code:claim.state==='ACCEPTED'?'RUN_NOT_VISIBLE':'DISPATCH_'+claim.state,runId:claim.runId,review:true});
   continue;
  }
  // The claim is committed before sending. Only a dispatch that was certainly not sent may be claimed again.
  const result=expired()?{state:'DEFERRED' as const,runId:null}:await github.dispatch(kind);
  let saved=true;try{await store.finish(tick.day,kind,result.state,result.runId);}catch{saved=false;}
  if(result.state==='ACCEPTED')dispatched=true;
  workflows.push({workflow:kind,code:result.state==='ACCEPTED'?(saved?'DISPATCHED':'DISPATCHED_NOT_RECORDED'):'DISPATCH_'+result.state,runId:result.runId,...(result.state==='ACCEPTED'&&saved?{}:{review:true as const})});
 }
 return finish(dispatched?'DISPATCHED':busy||inProgress?'BUSY':'CHECKED');
}

export function createDeliverooSchedulerHandler(env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,store:DeliverooSchedulerStore=new PostgresDeliverooSchedulerStore(),clock:()=>number=Date.now){
 return async(request:IncomingMessage,response:ServerResponse)=>{
  response.setHeader('Cache-Control','no-store, private');response.setHeader('Content-Type','application/json; charset=utf-8');
  const send=(status:number,body:unknown)=>{response.statusCode=status;response.end(JSON.stringify(body));};
  if(request.method!=='POST'){response.setHeader('Allow','POST');return send(405,{error:'METHOD_NOT_ALLOWED'});}
  const url=new URL(request.url||'','https://dashboard.invalid');
  if(url.searchParams.size!==1||url.searchParams.get('scheduler')!=='deliveroo')return send(400,{error:'INVALID_SCHEDULER_REQUEST'});
  if(!watchdogAuthorized(request.headers.authorization,env.DELIVEROO_SCHEDULER_SECRET))return send(401,{error:'UNAUTHORIZED'});
  if(env.DELIVEROO_SCHEDULER_ENABLED!=='1')return send(503,{error:'SCHEDULER_DISABLED'});
  const token=env.DELIVEROO_GITHUB_DISPATCH_TOKEN?.trim();
  if(!token||token.length>1024||/\s/.test(token))return send(503,{error:'SCHEDULER_NOT_CONFIGURED'});
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('SCHEDULER_TIMEOUT'));},22000);});
   const result=await Promise.race([runDeliverooScheduler(store,deliverooSchedulerGithub(token,fetcher,controller.signal),clock(),controller.signal),deadline]);
   return send(result.code==='REVIEW_REQUIRED'?503:result.code==='BUSY'?202:200,result);
  }catch(error:any){
   // 42P01: the claims table has not been applied. Fail closed without creating it.
   const code=error?.code==='42P01'?'LEDGER_NOT_MIGRATED':['DELIVEROO_RUNS_UNAVAILABLE','SCHEDULER_TIMEOUT'].includes(error?.message)?error.message:'SCHEDULER_CHECK_FAILED';
   return send(503,{error:code});
  }finally{clearTimeout(timer);}
 };
}

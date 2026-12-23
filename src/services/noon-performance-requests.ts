import {randomUUID} from 'node:crypto';
import {authDatabase} from '../auth.ts';import type {AuthUser} from '../auth.ts';
import {noonObservedYesterday,noonPeriodState,noonReportProjection} from './noon-daily-evidence.ts';
export const requestTable=`CREATE TABLE IF NOT EXISTS noon_performance_requests(id uuid PRIMARY KEY,period_from date NOT NULL,period_to date NOT NULL,requested_by text NOT NULL,status text NOT NULL CHECK(status IN ('QUEUED','RUNNING','COMPLETE','FAILED')),error_code text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())`;
export function validateNoonPeriod(from:unknown,to:unknown,now=new Date()){
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
 for(const date of [from,to])if(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)throw Error('PERIOD_INVALID');
 const startDate=from as string,endDate=to as string,days=(Date.parse(endDate)-Date.parse(startDate))/86400000+1;
 if(days<1||days>90||endDate>today||Date.parse(startDate)<Date.parse(today)-730*86400000)throw Error('PERIOD_INVALID');
 return {startDate,endDate};
}
const dubaiDay=(value:number)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
/** The newest saved snapshot of exactly this period, in the reader's own order: what the page shows. */
async function newestSnapshot(query:(text:string,values:unknown[])=>Promise<{rows:any[]}>,period:{startDate:string;endDate:string}){
 const row=(await query(`SELECT observed_at,payload->>'observedAt' AS payload_observed_at,payload->'period'->>'startDate' AS period_from,payload->'period'->>'endDate' AS period_to,
  ${noonReportProjection('payload',noonObservedYesterday('observed_at'))} AS reports
  FROM noon_performance_snapshots WHERE period_from=$1 AND period_to=$2 ORDER BY observed_at DESC,created_at DESC,id DESC LIMIT 1`,[period.startDate,period.endDate])).rows[0];
 if(!row)return null;
 const observedAt=new Date(row.observed_at).getTime();
 return {observedAt,payloadObservedAt:Date.parse(row.payload_observed_at),facts:{periodFrom:row.period_from,periodTo:row.period_to,observedAt,reports:row.reports??[]}};
}
/**
 * An observation time counts only when the row and its payload agree on it and it is not ahead of the clock.
 * No skew allowance: a rejection costs one extra collection or a status that clears on a later read.
 */
export const soundObservation=(s:{observedAt:number;payloadObservedAt:number},now:number)=>Number.isFinite(s.observedAt)&&s.payloadObservedAt===s.observedAt&&s.observedAt<=now;
/** Whether what a finished request left on the page was complete when it was observed. No age limit. */
async function evidence(db:any,period:{startDate:string;endDate:string}):Promise<'CONFIRMED'|'NOT_CONFIRMED'|'MISSING'>{
 const newest=await newestSnapshot((text,values)=>db.query({text,values,query_timeout:5000}),period);
 if(!newest)return 'MISSING';
 return soundObservation(newest,Date.now())&&noonPeriodState(newest.facts,period.startDate,period.endDate,dubaiDay(newest.observedAt))==='VALID'?'CONFIRMED':'NOT_CONFIRMED';
}
/**
 * Never throws: the status is an addition to the saved report and must not take the page down. A failed
 * lookup is UNKNOWN, which is neither a failed collection nor a confirmed one.
 */
export async function requestStatus(period:{startDate:string;endDate:string},db:any=authDatabase()){
 let x:any;
 try{x=(await db.query({text:"SELECT status,error_code,updated_at FROM noon_performance_requests WHERE period_from=$1 AND period_to=$2 ORDER BY created_at DESC,id DESC LIMIT 1",values:[period.startDate,period.endDate],query_timeout:5000})).rows[0];}
 catch(e:any){return e?.code==='42P01'?null:{status:'UNKNOWN',errorCode:'STATUS_UNAVAILABLE'};}
 if(!x)return null;
 if(['QUEUED','RUNNING'].includes(x.status)&&Date.now()-Date.parse(x.updated_at)>1800000)return {status:'FAILED',errorCode:'REQUEST_TIMED_OUT'};
 if(x.status==='COMPLETE'){
  let found;try{found=await evidence(db,period);}catch{return {status:'UNKNOWN',errorCode:'EVIDENCE_UNAVAILABLE'};}
  if(found!=='CONFIRMED')return {status:'FAILED',errorCode:found==='MISSING'?'EVIDENCE_MISSING':'EVIDENCE_NOT_CONFIRMED'};
 }
 return {status:x.status,errorCode:x.error_code};
}
/**
 * Whether the newest saved snapshot already answers a new request. Only the newest one counts: an older
 * good snapshot behind a bad one is not what the page shows.
 */
async function freshTrustworthySnapshot(client:any,period:{startDate:string;endDate:string}):Promise<boolean>{
 const now=Date.now(),today=dubaiDay(now),newest=await newestSnapshot((text,values)=>client.query(text,values),period);
 if(!newest)return false;
 const age=now-newest.observedAt,ttl=period.endDate===today?3600000:86400000;
 // A missing, contradictory or future observation time is never fresh.
 if(!soundObservation(newest,now)||age>=ttl)return false;
 return noonPeriodState(newest.facts,period.startDate,period.endDate,today)==='VALID';
}
export async function enqueueNoonPerformance(user:AuthUser,period:{startDate:string;endDate:string},env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,pool:any=authDatabase()){
 if(!['admin','portfolio_manager'].includes(user.role))throw Error('ADMIN_REQUIRED');
 validateNoonPeriod(period.startDate,period.endDate);
 if(!env.NOON_GITHUB_DISPATCH_TOKEN?.trim())throw Error('DISPATCH_NOT_CONFIGURED');
 let c:any,id:string|undefined;
 try{
  c=await pool.connect();await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('noon-performance-request-queue'))");await c.query(requestTable);
  await c.query("UPDATE noon_performance_requests SET status='FAILED',error_code='REQUEST_TIMED_OUT',updated_at=now() WHERE status IN ('QUEUED','RUNNING') AND updated_at<now()-interval '30 minutes'");
  const pending=await c.query("SELECT id FROM noon_performance_requests WHERE period_from=$1 AND period_to=$2 AND status IN ('QUEUED','RUNNING') LIMIT 1",[period.startDate,period.endDate]);
  if(pending.rows.length){await c.query('COMMIT');return {status:'QUEUED',deduplicated:true};}
  if(await freshTrustworthySnapshot(c,period)){await c.query('COMMIT');return {status:'COMPLETE',cached:true};}
  const limits=await c.query("SELECT count(*) FILTER(WHERE created_at>now()-interval '24 hours') AS daily,count(*) FILTER(WHERE requested_by=$1 AND created_at>now()-interval '24 hours') AS personal,count(*) FILTER(WHERE status IN ('QUEUED','RUNNING')) AS pending FROM noon_performance_requests",[user.id]);
  const x=limits.rows[0];if(Number(x.daily)>=12||Number(x.personal)>=6||Number(x.pending)>=3)throw Error('REQUEST_LIMIT_REACHED');
  id=randomUUID();await c.query("INSERT INTO noon_performance_requests(id,period_from,period_to,requested_by,status) VALUES($1,$2,$3,$4,'QUEUED')",[id,period.startDate,period.endDate,user.id]);await c.query('COMMIT');
 }catch(e:any){await c?.query('ROLLBACK').catch(()=>{});throw Error(['REQUEST_LIMIT_REACHED'].includes(e.message)?e.message:'REQUEST_SAVE_FAILED');}finally{c?.release();}
 try{
  const response=await fetcher('https://api.github.com/repos/abdulla95zf-max/noon-rating-monitor-cloud/actions/workflows/noon-performance-collector.yml/dispatches',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/vnd.github+json',authorization:'Bearer '+env.NOON_GITHUB_DISPATCH_TOKEN,'X-GitHub-Api-Version':'2026-03-10','content-type':'application/json'},body:JSON.stringify({ref:'main',inputs:{period_from:period.startDate,period_to:period.endDate,request_id:id}})});
  if(![200,204].includes(response.status))throw Error('DISPATCH_FAILED');
  return {status:'QUEUED',deduplicated:false};
 }catch{await pool.query("UPDATE noon_performance_requests SET status='FAILED',error_code='DISPATCH_FAILED',updated_at=now() WHERE id=$1 AND status='QUEUED'",[id]).catch(()=>{});throw Error('DISPATCH_FAILED');}
}

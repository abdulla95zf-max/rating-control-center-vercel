import {unprovenZero} from './keeta-order-evidence.ts';
import {randomUUID} from 'node:crypto';
import {authDatabase} from '../auth.ts';import type {AuthUser} from '../auth.ts';
import {settledKeetaPeriod} from './keeta-daily-evidence.ts';
import {COVERAGE_DATASETS,receivedState,validatedDatasetCoverage} from './keeta-dataset-coverage.ts';
/** Orders are saved and settled, but the collector could not confirm the branch customer or item data. */
const SECONDARY_FAILURES=['DAY_SECONDARY_INCOMPLETE','DAY_SECONDARY_UNKNOWN'];
// A manual request runs the collector without a profile, so it only ever collects this account.
const REQUEST_ACCOUNT='kabab-fareej';
export const periodTable=`CREATE TABLE IF NOT EXISTS keeta_performance_period_snapshots(id uuid PRIMARY KEY,period_from date NOT NULL,period_to date NOT NULL,observed_at timestamptz NOT NULL,payload jsonb NOT NULL)`;
export const requestTable=`CREATE TABLE IF NOT EXISTS keeta_performance_requests(id uuid PRIMARY KEY,period_from date NOT NULL,period_to date NOT NULL,requested_by text NOT NULL,status text NOT NULL CHECK(status IN ('QUEUED','RUNNING','COMPLETE','FAILED')),error_code text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())`;
export function validateKeetaPeriod(from:unknown,to:unknown,now=new Date()){
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
 for(const date of [from,to])if(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)throw Error('PERIOD_INVALID');
 const startDate=from as string,endDate=to as string,days=(Date.parse(endDate)-Date.parse(startDate))/86400000+1;
 if(days<1||days>90||endDate>=today||Date.parse(startDate)<Date.parse(today)-730*86400000)throw Error('PERIOD_INVALID');
 return {startDate,endDate};
}
export async function requestStatus(period:{startDate:string;endDate:string},db:any=authDatabase()){
 try{const r=await db.query({text:"SELECT status,error_code,updated_at FROM keeta_performance_requests WHERE period_from=$1 AND period_to=$2 ORDER BY created_at DESC,id DESC LIMIT 1",values:[period.startDate,period.endDate],query_timeout:5000});if(!r.rows.length)return null;const x=r.rows[0];if(['QUEUED','RUNNING'].includes(x.status)&&Date.now()-Date.parse(x.updated_at)>1800000)return {status:'FAILED',errorCode:'REQUEST_TIMED_OUT',updatedAt:new Date(x.updated_at).toISOString()};return {status:x.status,errorCode:x.error_code,updatedAt:x.updated_at?new Date(x.updated_at).toISOString():null};}catch(e:any){if(e?.code==='42P01')return null;throw Error('REQUEST_READ_FAILED');}
}
/**
 * Whether the request account's newest saved report for exactly this period already answers a request: fresh
 * within the TTL and settled for operations and order counts. COMPLETE also needs every branch's customer and item
 * data received when the report says so (datasetCoverage). Reports saved without coverage are judged on orders, as
 * before, unless any request since that save reported their branch data as incomplete. Null: nothing usable is saved.
 */
async function freshReport(client:any,period:{startDate:string;endDate:string},ttl:number):Promise<'COMPLETE'|'INCOMPLETE'|null>{
 const owned=await client.query("SELECT to_regclass('keeta_account_shops') IS NOT NULL AS present");
 if(!owned.rows[0]?.present)return null;
 const ids=(await client.query('SELECT shop_id FROM keeta_account_shops WHERE account_key=$1',[REQUEST_ACCOUNT])).rows.map((r:any)=>String(r.shop_id));
 if(!ids.length)return null;
 // Rows saved before account_key existed belong to the primary account, as in every reader.
 const row=(await client.query(`SELECT r.observed_at,r.payload->>'periodFrom' AS period_from,r.payload->>'periodTo' AS period_to,
  coalesce(r.payload->'coverage'->>'business','')='true' AS business,coalesce(r.payload->'coverage'->>'service','')='true' AS service,
  coalesce(jsonb_typeof(r.payload->'items')='array' AND jsonb_typeof(r.payload->'customers')='object',false) AS readable,r.payload->'datasetCoverage' AS dataset_coverage,
  (SELECT jsonb_agg(jsonb_build_object('id',x->'shopId','orders',x->'business'->'shop_valid_order_num','income',x->'business'->'shop_income','card',x->'orderCard'))
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload->'shops')='array' THEN r.payload->'shops' ELSE '[]'::jsonb END) x) AS shops
  FROM keeta_performance_period_snapshots r WHERE r.period_from=$1 AND r.period_to=$2 AND coalesce(to_jsonb(r)->>'account_key','kabab-fareej')=$3
  ORDER BY r.observed_at DESC,r.id DESC LIMIT 1`,[period.startDate,period.endDate,REQUEST_ACCOUNT])).rows[0];
 if(!row||row.readable!==true)return null;
 const observed=new Date(row.observed_at).getTime(),age=Date.now()-observed;
 // A missing, invalid or future observation time is never fresh.
 if(!Number.isFinite(age)||age< -60_000||age>=ttl)return null;
 if(!settledKeetaPeriod({periodFrom:row.period_from,periodTo:row.period_to,business:row.business===true,service:row.service===true,observedAt:new Date(observed).toISOString(),shops:row.shops??[]},period.startDate,period.endDate,ids))return null;
 // A card the collector calls blank or unreadable is not a saved count, so the period is not answered from this report.
 if((row.shops??[]).some((s:any)=>unprovenZero(s.orders,s.card)))return 'INCOMPLETE';
 const coverage=validatedDatasetCoverage(row.dataset_coverage,ids);
 if(coverage)return ids.every((id:string)=>{const own=coverage.shops.find(s=>s.shopId===id);return !!own&&COVERAGE_DATASETS.every(d=>receivedState(own[d]));})?'COMPLETE':'INCOMPLETE';
 // A later unrelated failure or timeout saved nothing new, so it does not clear the earlier report of missing data.
 const unresolved=await client.query("SELECT 1 FROM keeta_performance_requests WHERE period_from=$1 AND period_to=$2 AND status='FAILED' AND error_code=ANY($3::text[]) AND updated_at>=$4 LIMIT 1",[period.startDate,period.endDate,SECONDARY_FAILURES,new Date(observed).toISOString()]);
 return unresolved.rows.length?'INCOMPLETE':'COMPLETE';
}
export async function enqueueKeetaPerformance(user:AuthUser,period:{startDate:string;endDate:string},env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,pool:any=authDatabase()){
 if(!['admin','portfolio_manager'].includes(user.role))throw Error('ADMIN_REQUIRED');
 validateKeetaPeriod(period.startDate,period.endDate);
 if(!env.KEETA_GITHUB_DISPATCH_TOKEN?.trim())throw Error('DISPATCH_NOT_CONFIGURED');
 let c:any,id:string|undefined;
 try{
  c=await pool.connect();await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('keeta-performance-request-queue'))");await c.query(requestTable);await c.query(periodTable);
  await c.query("UPDATE keeta_performance_requests SET status='FAILED',error_code='REQUEST_TIMED_OUT',updated_at=now() WHERE status IN ('QUEUED','RUNNING') AND updated_at<now()-interval '30 minutes'");
  const pending=await c.query("SELECT id FROM keeta_performance_requests WHERE period_from=$1 AND period_to=$2 AND status IN ('QUEUED','RUNNING') LIMIT 1",[period.startDate,period.endDate]);
  if(pending.rows.length){await c.query('COMMIT');return {status:'QUEUED',deduplicated:true};}
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),ttl=period.endDate===today?3600000:86400000;
  const saved=await freshReport(c,period,ttl);
  if(saved==='COMPLETE'){await c.query('COMMIT');return {status:'COMPLETE',cached:true};}
  const limits=await c.query("SELECT count(*) FILTER(WHERE created_at>now()-interval '24 hours') AS daily,count(*) FILTER(WHERE requested_by=$1 AND created_at>now()-interval '24 hours') AS personal,count(*) FILTER(WHERE status IN ('QUEUED','RUNNING')) AS pending FROM keeta_performance_requests",[user.id]);
  const x=limits.rows[0];if(Number(x.daily)>=12||Number(x.personal)>=6||Number(x.pending)>=3)throw Error('REQUEST_LIMIT_REACHED');
  id=randomUUID();await c.query("INSERT INTO keeta_performance_requests(id,period_from,period_to,requested_by,status) VALUES($1,$2,$3,$4,'QUEUED')",[id,period.startDate,period.endDate,user.id]);await c.query('COMMIT');
 }catch(e:any){await c?.query('ROLLBACK').catch(()=>{});throw Error(['REQUEST_LIMIT_REACHED'].includes(e.message)?e.message:'REQUEST_SAVE_FAILED');}finally{c?.release();}
 try{
  const response=await fetcher('https://api.github.com/repos/abdulla95zf-max/keeta-rating-monitor-cloud/actions/workflows/keeta-performance-collector.yml/dispatches',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/vnd.github+json',authorization:'Bearer '+env.KEETA_GITHUB_DISPATCH_TOKEN,'X-GitHub-Api-Version':'2026-03-10','content-type':'application/json'},body:JSON.stringify({ref:'main',inputs:{period_from:period.startDate,period_to:period.endDate,request_id:id}})});
  if(![200,204].includes(response.status))throw Error('DISPATCH_FAILED');
  return {status:'QUEUED',deduplicated:false};
 }catch{await pool.query("UPDATE keeta_performance_requests SET status='FAILED',error_code='DISPATCH_FAILED',updated_at=now() WHERE id=$1 AND status='QUEUED'",[id]).catch(()=>{});throw Error('DISPATCH_FAILED');}
}

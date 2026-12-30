import {unprovenZero} from './keeta-order-evidence.ts';
import {provisionalOrderDay} from './provisional-orders.ts';
import {authDatabase,canAccess,type AuthUser} from '../auth.ts';
import {hasFeature,performanceFeature} from '../feature-access.ts';
import {branchLabels} from './branch-display.ts';
import {validDigest} from './order-alert-policy.ts';
import {revisionProjection} from './report-revision-projection.ts';
import {growthNumber,talabatZeroOrderDay} from './growth.ts';
import {emergencyHistoryDays,calendarDay,dubaiDay,evaluateEmergencySnapshot,validEmergencySnapshot,type EmergencyPlatform,type EmergencySnapshot,type OrderSeries} from './order-emergency-policy.ts';
import {pendingZero} from './order-alert-policy.ts';
import {publicEmergencyDiagnosis,type EmergencyContext} from './order-emergency-diagnostics.ts';
import {CLIENT_BACKSTOP_MS,classifyReadError,guardedRead,type ClassifiedFailure,type GuardedDatabase,type PlatformRead} from './emergency-read.ts';

export type EmergencyDatabase=GuardedDatabase;
const platforms=['talabat','keeta','noon','deliveroo'] as const;
/**
 * Execution budget of one watchdog invocation (vercel.json maxDuration is 30 s). After the history read, `reserveMs`
 * keeps room for transaction cleanup (1 s), diagnosis (3 s), one Telegram digest (5 s) and database writes (2 s).
 */
export const emergencyReadBudget={invocationMs:28_000,reserveMs:11_000,talabatTimeoutMs:8_000,legacyTimeoutMs:5_000,minStatementMs:4_000} as const;
/** The watchdog lock holds one of the pool's three connections (database-config.ts), leaving two for these reads. */
const monitorReadSlots=2;
/** Opts the hourly monitor into diagnostics; other readers keep the plain 5 s behaviour. */
export type EmergencyReadMonitor={previous?:EmergencySnapshot|undefined;deadline?:number|undefined;clock?:(()=>number)|undefined};
type Evidence=Pick<OrderSeries,'key'|'points'>&Partial<Pick<OrderSeries,'lineage'|'error'>>;
export function validatedDailySeries<T extends Evidence>(series:T[]):T[]{
 const active=new Set<string>();
 const group=(s:Evidence,p:Evidence['points'][number])=>JSON.stringify([s.key.split(':')[0],s.lineage,p.date,p.revision]);
 const labelled=series.map(s=>{const platform=s.key.split(':')[0]!;return platform==='keeta'||platform==='deliveroo'?{...s,points:s.points.map(p=>provisionalOrderDay(platform,p.date,p.observedAt)?{...p,provisional:true}:p)}:s;});
 const checked=labelled.map(s=>{
  const platform=s.key.split(':')[0];
  if(platform!=='noon'&&platform!=='keeta')return s;
  const counts=new Map<string,number>();
  for(const p of s.points)counts.set(p.date,(counts.get(p.date)??0)+1);
  const points=s.points.map(p=>{
   const day=Date.parse(p.date+'T00:00:00+04:00');
   const ready=day+86400000+(platform==='noon'?570:0)*60000;
   const valid=!s.error&&p.complete&&counts.get(p.date)===1&&!!p.revision&&Date.parse(p.observedAt)>=ready&&
    Number.isSafeInteger(p.orders)&&p.orders!==null&&p.orders>=0&&!(p.orders===0&&(p.sales??0)>0);
   if(valid&&p.orders!==0)active.add(group(s,p));
   return valid?p:{...p,complete:false};
  });
  return {...s,points};
 });
 return checked.map(s=>{
  if(!/^(noon|keeta):/.test(s.key))return s;
  return {...s,points:s.points.map(p=>{
   if(!p.complete||p.orders!==0)return p;
   const scoped=!s.key.startsWith('keeta:')||!!s.lineage;
   return scoped&&active.has(group(s,p))?p:{...p,complete:false,zeroUnconfirmed:true};
  })};
 });
}
export const emergencySourceTypes={'performance:talabat':'talabat','performance:keeta':'keeta','rating:noon':'noon','rating:deliveroo':'deliveroo'} as const;
type Roster={source_type:keyof typeof emergencySourceTypes;source_id:string;id:string;canonical_key:string;brand:string;display_name:string};
export function emergencyContext(platform:EmergencyPlatform,raw:any):EmergencyContext{
 const result:EmergencyContext={kind:platform==='keeta'?'customers':'events',impressions:null,visits:null,cart:null,placed:null,cancelled:null,offlineMinutes:null,scheduledMinutes:null};
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return result;
 if(platform==='deliveroo'){const values=raw.rejected;const value=Array.isArray(values)&&values.length===1?growthNumber(values[0]):null;result.rejected=value!==null&&Number.isSafeInteger(value)?value:null;}
 for(const key of ['impressions','visits','cart','placed','cancelled'] as const){const value=growthNumber(raw[key]);result[key]=value!==null&&Number.isSafeInteger(value)?value:null;}
 const one=(rows:any,code:string)=>{if(!Array.isArray(rows))return null;const found=rows.filter(x=>x?.code===code);return found.length===1?growthNumber(found[0]?.value):null;};
 if(platform==='keeta'){
  const conversion=Array.isArray(raw.customers)&&raw.customers.length===1?raw.customers[0]:null;
  for(const [key,code] of [['impressions','shop_expose_user_num'],['visits','shop_entry_user_num'],['cart','shop_cartadd_user_num'],['placed','shop_pay_user_num']] as const){const value=one(conversion,code);result[key]=value!==null&&Number.isSafeInteger(value)?value:null;}
  const down=one(raw.opening,'shop_avg_closing_duration'),open=one(raw.opening,'shop_daily_average_opening_duration');
  // These Keeta duration cards use hours (the existing Performance view exposes openHours).
  result.offlineMinutes=down!==null?down*60:null;result.scheduledMinutes=down!==null&&open!==null?(down+open)*60:null;
 }else if(platform==='noon'){
  const down=growthNumber(raw.offHours),total=growthNumber(raw.totalHours);result.offlineMinutes=down!==null?down*60:null;result.scheduledMinutes=total!==null?total*60:null;
 }else{result.offlineMinutes=growthNumber(raw.offlineMinutes);result.scheduledMinutes=growthNumber(raw.scheduledMinutes);}
 return result;
}
const ordersProjection=revisionProjection.replace("AND e.value<>'null'::jsonb","AND e.value<>'null'::jsonb AND mapped.key IN ('Successful Orders','Gross Sales')");
const zeroProjection=revisionProjection.replace('WHERE pv.source_key=c.source_key',"WHERE coalesce(resolved.values->>'Successful Orders','') !~ '[0-9]' AND coalesce(resolved.values->>'Gross Sales','') !~ '[0-9]' AND pv.source_key=c.source_key").replace(') resolved ON true',') zero_resolved ON true');
export async function emergencyRoster(db:EmergencyDatabase){
 const r=await db.query({text:`SELECT s.source_type,s.source_id,b.id,b.canonical_key,b.brand,b.display_name FROM dashboard_branch_sources s JOIN dashboard_branches b ON b.id=s.branch_id WHERE b.active=true AND s.source_type=ANY($1::text[]) ORDER BY s.source_type,s.source_id LIMIT 501`,values:[Object.keys(emergencySourceTypes)],query_timeout:4000});
 if(r.rows.length>500)throw Error('EMERGENCY_SCOPE_TOO_LARGE');return r.rows as Roster[];
}
/** Active sources this user may see, without stores outside current operations. A branch scope holds the record ID (user form) or the canonical key (older accounts). */
export async function authorizedEmergencyRoster(user:AuthUser,db:EmergencyDatabase){
 return (await emergencyRoster(db)).filter(r=>!branchLabels.operating(emergencySourceTypes[r.source_type],r.source_id)&&hasFeature(user,performanceFeature(emergencySourceTypes[r.source_type]))&&(canAccess(user,r.brand,r.id)||canAccess(user,r.brand,r.canonical_key)));
}
const queries:Record<EmergencyPlatform,string>={
 talabat:`WITH anchors AS (SELECT source_key,max(report_date)::text AS anchor FROM public.performance_report_current WHERE report_date<=$1::date GROUP BY source_key)
 SELECT r.store_id AS source_id,c.source_key AS lineage,a.anchor,c.report_date::text AS date,v.received_at AS observed_at,c.revision_id::text AS revision,(r.present OR resolved.values IS NOT NULL) AS complete,resolved.values->>'Successful Orders' AS orders,resolved.values->>'Gross Sales' AS sales,zero_resolved.values AS metrics,CASE WHEN zero_resolved.values IS NOT NULL THEN r.source_values ELSE NULL END AS raw_metrics,r.present AS raw_present,NULL AS context
 FROM public.performance_report_current c JOIN anchors a USING(source_key) JOIN public.performance_report_revisions v USING(revision_id) JOIN public.performance_report_rows r USING(revision_id) ${ordersProjection} ${zeroProjection}
 WHERE c.report_date BETWEEN $2::date AND $1::date ORDER BY c.report_date,r.store_id LIMIT 18001`,
 keeta:`WITH latest AS (SELECT DISTINCT ON(coalesce(to_jsonb(s)->>'account_key','kabab-fareej'),period_from) coalesce(to_jsonb(s)->>'account_key','kabab-fareej') AS account,period_from,period_to,observed_at,id,payload FROM keeta_performance_period_snapshots s WHERE period_from=period_to AND period_to BETWEEN $2::date AND $1::date ORDER BY coalesce(to_jsonb(s)->>'account_key','kabab-fareej'),period_from,observed_at DESC,id DESC), anchors AS (SELECT account,max(period_to)::text AS anchor FROM latest GROUP BY account)
 SELECT x->>'shopId' AS source_id,s.account AS lineage,a.anchor,s.period_to::text AS date,s.observed_at,s.id::text AS revision,(s.payload->>'periodFrom'=s.period_from::text AND s.payload->>'periodTo'=s.period_to::text AND s.payload->'coverage'->>'business'='true') AS complete,x->'business'->>'shop_valid_order_num' AS orders,x->'business'->>'shop_income' AS sales,x->>'orderCountEvidence' AS evidence,x->'orderCard' AS card,NULL AS context FROM latest s JOIN anchors a USING(account) CROSS JOIN LATERAL jsonb_array_elements(s.payload->'shops') x LIMIT 18001`,
 noon:`WITH latest AS (SELECT DISTINCT ON(period_from) period_from,period_to,observed_at,id,payload FROM noon_performance_snapshots WHERE period_from=period_to AND period_to BETWEEN $2::date AND $1::date AND observed_at>=((period_to+1)::timestamp AT TIME ZONE 'Asia/Dubai') ORDER BY period_from,observed_at DESC,created_at DESC,id DESC),anchor AS (SELECT max(period_to)::text AS anchor FROM latest)
 SELECT 'NOON;'||(x->>'restaurantId')||';'||(x->>'outletCode') AS source_id,'noon' AS lineage,a.anchor,s.period_to::text AS date,s.observed_at,s.id::text AS revision,(s.payload->'period'->>'startDate'=s.period_from::text AND s.payload->'period'->>'endDate'=s.period_to::text AND x->'dashboard'->>'startDate'=s.period_from::text AND x->'dashboard'->>'endDate'=s.period_to::text) AS complete,x->'dashboard'->'salesInsights'->'mainInsights'->>'ordersCount' AS orders,x->'dashboard'->'salesInsights'->'mainInsights'->>'revenue' AS sales,NULL AS context FROM latest s CROSS JOIN anchor a CROSS JOIN LATERAL jsonb_array_elements(s.payload->'reports') x WHERE x->>'scope'='STORE' LIMIT 18001`,
 deliveroo:`WITH latest AS (SELECT id,period_from,period_to,observed_at,payload FROM deliveroo_operations_snapshots WHERE days=30 AND period_to<=$1::date AND period_to>=$2::date ORDER BY period_to DESC,observed_at DESC,created_at DESC,id DESC LIMIT 1)
 SELECT 'DELIVEROO;'||(x->>'orgId')||';'||(x->>'storeId') AS source_id,'deliveroo' AS lineage,s.period_to::text AS anchor,to_char(to_timestamp((p->>'time')::double precision) AT TIME ZONE 'Asia/Dubai','YYYY-MM-DD') AS date,s.observed_at,s.id::text AS revision,(x->>'code'='SUCCESS' AND x->>'startDate'=s.period_from::text AND x->>'endDate'=s.period_to::text AND s.payload->>'startDate'=s.period_from::text AND s.payload->>'endDate'=s.period_to::text) AS complete,p->>'value' AS orders,NULL AS sales,NULL AS context FROM latest s CROSS JOIN LATERAL jsonb_array_elements(s.payload->'rows') x CROSS JOIN LATERAL jsonb_array_elements(x->'metrics') m CROSS JOIN LATERAL jsonb_array_elements(m->'series') p WHERE m->>'name'='total_orders' LIMIT 18001`
};
const talabatContextProjection=ordersProjection.replace("('Successful Orders','Gross Sales')", "('Successful Orders','Gross Sales','Impressions','Viewed your menu','Added items to cart','Placed an order','Cancelled Orders','Unavailable time duration (Minutes)','Scheduled Open Time (Minutes)')");
const talabatContextQuery=queries.talabat.replace(ordersProjection,talabatContextProjection).replace('NULL AS context',`jsonb_build_object('impressions',resolved.values->'Impressions','visits',resolved.values->'Viewed your menu','cart',resolved.values->'Added items to cart','placed',resolved.values->'Placed an order','cancelled',resolved.values->'Cancelled Orders','offlineMinutes',resolved.values->'Unavailable time duration (Minutes)','scheduledMinutes',resolved.values->'Scheduled Open Time (Minutes)') AS context`).replace('WHERE c.report_date BETWEEN', 'WHERE r.store_id=ANY($3::text[]) AND c.report_date BETWEEN');
const contextQueries:Record<EmergencyPlatform,string>={talabat:talabatContextQuery,
keeta:queries.keeta.replace('NULL AS context',`jsonb_build_object('cancelled',x->'business'->'shop_cancel_order_num','opening',x->'opening','customers',(SELECT jsonb_agg(c->'conversion') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'customers'->'byShop')='array' THEN s.payload->'customers'->'byShop' ELSE '[]'::jsonb END) c WHERE c->>'shopId'=x->>'shopId')) AS context`).replace("x LIMIT 18001","x WHERE x->>'shopId'=ANY($3::text[]) LIMIT 18001"),
noon:queries.noon.replace('NULL AS context',`jsonb_build_object('visits',x->'dashboard'->'customerInsights'->'conversionFunnel'->'menuViewsCount','cart',x->'dashboard'->'customerInsights'->'conversionFunnel'->'addedToCartCount','placed',x->'dashboard'->'customerInsights'->'conversionFunnel'->'orderCompletedCount','cancelled',x->'dashboard'->'operationInsights'->'mainInsights'->'lostOrders','offHours',x->'dashboard'->'operationInsights'->'mainInsights'->'offHours','totalHours',x->'dashboard'->'operationInsights'->'mainInsights'->'totalHours') AS context`).replace("WHERE x->>'scope'='STORE'","WHERE x->>'scope'='STORE' AND 'NOON;'||(x->>'restaurantId')||';'||(x->>'outletCode')=ANY($3::text[])"),
deliveroo:queries.deliveroo.replace('NULL AS context',`jsonb_build_object('rejected',(SELECT jsonb_agg(p2->'value') FROM jsonb_array_elements(x->'metrics') m2 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m2->'series')='array' THEN m2->'series' ELSE '[]'::jsonb END) p2 WHERE m2->>'name'='total_rejected_orders' AND p2->'time'=p->'time')) AS context`).replace("WHERE m->>'name'='total_orders'","WHERE m->>'name'='total_orders' AND 'DELIVEROO;'||(x->>'orgId')||';'||(x->>'storeId')=ANY($3::text[])")
};
/** Read saved daily evidence only. No collection, registration, portal calls or inferred missing days. */
export async function readEmergencySeries(db:EmergencyDatabase,now:Date,env:NodeJS.ProcessEnv=process.env,days=emergencyHistoryDays,monitor?:EmergencyReadMonitor){
 const roster=await emergencyRoster(db),to=calendarDay(dubaiDay(now),-1),from=calendarDay(to,1-days),sourceErrors:EmergencySnapshot['sourceErrors']={};
 const series:OrderSeries[]=[],reads:Partial<Record<EmergencyPlatform,PlatformRead>>={},failures:Partial<Record<EmergencyPlatform,ClassifiedFailure>>={},found:Partial<Record<EmergencyPlatform,any[]>>={};
 const clock=monitor?.clock??Date.now,budget=emergencyReadBudget;
 const statement={maxMs:budget.talabatTimeoutMs,minMs:budget.minStatementMs,availableMs:()=>monitor?.deadline===undefined?Infinity:monitor.deadline-clock()-budget.reserveMs-CLIENT_BACKSTOP_MS};
 const attempt=async(platform:EmergencyPlatform)=>{
  const began=clock(),query={text:queries[platform],values:[to,from]};
  let sent=false,failed:ClassifiedFailure|undefined;
  try{
   let rows:any[];
   if(monitor&&platform==='talabat')rows=(await guardedRead(db,query,statement,()=>{sent=true;})).rows;
   else{sent=true;rows=(await db.query({...query,query_timeout:budget.legacyTimeoutMs})).rows;}
   found[platform]=rows;
   if(rows.length>18000)failed={failure:'RESULT_TOO_LARGE',retrySafe:false,mayStillRun:false};
  }catch(error){failed=classifyReadError(error,'query');}
  if(failed){failures[platform]=failed;sourceErrors[platform]='DAILY_EVIDENCE_READ_FAILED';}
  else{delete failures[platform];delete sourceErrors[platform];}
  if(!monitor)return;
  const earlier=reads[platform],previous=monitor.previous;
  const cause=failed?{failure:failed.failure,...(failed.sqlState?{sqlState:failed.sqlState}:{})}:{};
  const known=earlier?.lastSuccessAt??previous?.reads?.[platform]?.lastSuccessAt??(previous&&!previous.sourceErrors[platform]&&!previous.reads?.[platform]?previous.checkedAt:null);
  reads[platform]={...(earlier??cause),attemptedAt:now.toISOString(),lastSuccessAt:failed?known:now.toISOString(),
   attempts:(earlier?.attempts??0)+(sent?1:0),durationMs:(earlier?.durationMs??0)+Math.max(0,clock()-began),
   ...(earlier?{retry:{outcome:!failed?'RECOVERED':sent?'FAILED':'NOT_STARTED',...cause}}:{})};
 };
 const wanted=platforms.filter(platform=>{
  if(!roster.some(r=>emergencySourceTypes[r.source_type]===platform))return false;
  if((platform==='noon'&&env.NOON_RATINGS_ENABLED!=='true')||(platform==='deliveroo'&&env.DELIVEROO_RATINGS_ENABLED!=='true')){sourceErrors[platform]='SOURCE_DISABLED';return false;}
  return true;
 });
 if(!monitor)await Promise.all(wanted.map(attempt));
 else{
  // Queue here rather than in the pool: waiting there counts against its 8 s connection timeout, so a slow
  // Talabat read plus other slow reads would fail a platform that never got to run. Talabat starts first.
  const queue=[...wanted],drain=async()=>{for(let platform=queue.shift();platform;platform=queue.shift())await attempt(platform);};
  await Promise.all(Array.from({length:monitorReadSlots},drain));
 }
 // One retry, Talabat only, after the other reads have settled. Never while any abandoned statement may still be running.
 if(monitor?.deadline!==undefined&&failures.talabat?.retrySafe&&!Object.values(failures).some(f=>f.mayStillRun)
  &&statement.availableMs()>budget.minStatementMs+250)await attempt('talabat');
 for(const platform of platforms){
  const entries=roster.filter(r=>emergencySourceTypes[r.source_type]===platform);if(!entries.length)continue;
  const rows=found[platform]??[],error=sourceErrors[platform];
  for(const r of entries){
   const history=rows.filter(x=>x.source_id===r.source_id),lineages=[...new Set(history.map(x=>x.lineage))];
   const lineage=lineages.length===1?String(lineages[0]):'',asOf=history.length?history.map(x=>x.anchor).sort().at(-1):null;
   // Multiple account/source identities may not be combined, even when display names match.
   const failure=error||(lineages.length>1?'SOURCE_AMBIGUOUS':undefined);
   series.push({key:platform+':'+r.source_id,platform,sourceId:r.source_id,branchId:r.id,brand:r.brand,name:branchLabels.source(r.display_name,platform,r.source_id,asOf??to),lineage,loadedFrom:from,asOf,points:history.map(x=>{
    const zero=platform==='talabat'&&talabatZeroOrderDay({...x,store_id:x.source_id,report_date:x.date});
    const saved=zero?0:growthNumber(x.orders),sales=zero?0:growthNumber(x.sales),orders=platform==='keeta'&&unprovenZero(x.orders,x.card)?null:saved;
    return {date:x.date,orders,sales,complete:x.complete===true&&!(orders===0&&sales!==null&&sales>0),observedAt:x.observed_at instanceof Date?x.observed_at.toISOString():String(x.observed_at),revision:String(x.revision),...(pendingZero(platform,saved,x.evidence,x.date,x.observed_at instanceof Date?x.observed_at.toISOString():String(x.observed_at))?{pending:true}:{}),context:emergencyContext(platform,x.context)};
   }),...(failure?{error:failure}:{})});
  }
 }
 return {series:validatedDailySeries(series),sourceErrors,reads};
}
export async function scanOrderEmergencies(previous:EmergencySnapshot|undefined,now:Date,db:EmergencyDatabase=authDatabase(),env:NodeJS.ProcessEnv=process.env,options:{deadline?:number|undefined;clock?:(()=>number)|undefined}={}){
 const input=await readEmergencySeries(db,now,env,emergencyHistoryDays,{previous,...options}),guard={deliverooEmergency:env.DELIVEROO_EMERGENCY_ENABLED==='true'};
 // Stores outside current operations are not assessed, after the whole read has proved the other stores' zeros. Their saved
 // alert state is kept; a digest line still waiting for them is not sent.
 const out=(platform:string,id:string)=>Boolean(branchLabels.operating(platform,id,dubaiDay(now)));
 const series=input.series.filter(s=>!out(s.platform,s.sourceId));
 const carried=previous&&validDigest(previous.digest)?{...previous,digest:{...previous.digest,items:previous.digest.items.filter(e=>!out(e.platform,e.key.slice(e.key.indexOf(':')+1)))}}:previous;
 const snapshot=evaluateEmergencySnapshot(series,now,carried,input.sourceErrors,input.reads,guard);
 // Sanitized operational line: classifications, attempts and timings only.
 for(const [platform,read] of Object.entries(input.reads))if(read.failure)console.warn(JSON.stringify({event:'emergency_evidence_read',platform,outcome:read.retry?.outcome==='RECOVERED'?'RECOVERED':'FAILED',failure:read.failure,sqlState:read.sqlState??null,retry:read.retry??null,attempts:read.attempts,durationMs:read.durationMs}));
 const urgent=snapshot.rows.filter(r=>r.state==='EMERGENCY'&&(r.platform!=='deliveroo'||guard.deliverooEmergency));
 if(!urgent.length)return snapshot;
 // Enrich affected sources only, with the same published revisions; failures cannot suppress detection.
 await Promise.all((['talabat','keeta','noon','deliveroo'] as const).map(async platform=>{
  const affected=urgent.filter(r=>r.platform===platform);if(!affected.length)return;
  try{
   const from=affected.map(r=>r.baselineFrom!).sort()[0]!;
   const result=await db.query({text:contextQueries[platform],values:[snapshot.expectedDate,from,affected.map(r=>r.sourceId)],query_timeout:3000});
   if(result.rows.length>18000)return;
   for(const entry of series.filter(s=>affected.some(r=>r.key===s.key)))for(const point of entry.points){
    const found=result.rows.filter(r=>r.source_id===entry.sourceId&&r.lineage===entry.lineage&&r.date===point.date&&String(r.revision)===point.revision);
    if(found.length===1)point.context=emergencyContext(platform,found[0].context);
   }
  }catch{/* Detection is already valid; absent context remains explicitly unknown. */}
 }));
 return evaluateEmergencySnapshot(series,now,carried,input.sourceErrors,input.reads,guard);
}

/** Scope persisted evidence against the CURRENT roster and grants on EVERY request. */
export async function readScopedEmergencies(user:AuthUser,db:EmergencyDatabase=authDatabase(),now=new Date()){
 if(!hasFeature(user,'overview.emergencies'))throw Error('EMERGENCY_FORBIDDEN');
 const roster=await authorizedEmergencyRoster(user,db);
 const result=await db.query({text:"SELECT payload->'orderEmergencies' AS snapshot,payload->>'emergencyError' AS monitor_error,payload->>'emergencyDeliveryUncertain' AS delivery_uncertain FROM dashboard_collector_watchdog WHERE id=1",query_timeout:4000});
 const snapshot=result.rows[0]?.snapshot;if(!validEmergencySnapshot(snapshot))return {state:'PENDING',checkedAt:null,expectedDate:null,rows:[]};
 const allowed=new Map(roster.map(r=>[emergencySourceTypes[r.source_type]+':'+r.source_id,r]));
 // Explicit projection prevents internal incident/source revision metadata reaching the browser.
 const stale=now.getTime()-Date.parse(snapshot.checkedAt)>2*3600000||Date.parse(snapshot.checkedAt)>now.getTime()+300000||result.rows[0]?.monitor_error==='true';
 // Only platforms this user is allowed to see; no failure codes leave the server.
 const visible=new Set(roster.map(r=>emergencySourceTypes[r.source_type]));
 const degraded=platforms.filter(p=>visible.has(p)&&snapshot.sourceErrors[p]==='DAILY_EVIDENCE_READ_FAILED').map(p=>({platform:p,lastAttemptAt:snapshot.reads?.[p]?.attemptedAt??snapshot.checkedAt,lastSuccessAt:snapshot.reads?.[p]?.lastSuccessAt??null}));
 const rows=snapshot.rows.flatMap(r=>{const active=allowed.get(r.key),diagnosis=publicEmergencyDiagnosis(r.diagnosis);return !active||active.id!==r.branchId?[]:[{key:r.key,branchKey:active.canonical_key,groupKey:branchLabels.group(r.platform,r.sourceId,r.asOf??undefined)??active.canonical_key,platform:r.platform,brand:active.brand,name:branchLabels.source(active.display_name,r.platform,active.source_id,{from:r.baselineFrom??r.asOf??snapshot.expectedDate,to:r.asOf??snapshot.expectedDate}),state:stale?'UNKNOWN':r.state,reason:stale?'MONITOR_NOT_CURRENT':r.reason,asOf:r.asOf,expectedDate:r.expectedDate,currentOrders:r.currentOrders,baselineAverage:r.baselineAverage,baselineFrom:r.baselineFrom,baselineTo:r.baselineTo,dropPercent:r.dropPercent,startDate:r.startDate,lastConfirmed:r.lastConfirmed,consecutiveDays:r.consecutiveDays,zeroDays:r.zeroDays,lagDays:r.lagDays,...(!stale&&r.state==='EMERGENCY'&&diagnosis&&diagnosis.date===r.asOf&&diagnosis.baselineFrom===r.baselineFrom&&diagnosis.baselineTo===r.baselineTo?{diagnosis}:{})}];});
 return {state:'READY',checkedAt:snapshot.checkedAt,expectedDate:snapshot.expectedDate,rows,degraded,...(user.isOwner?{telegramNeedsReview:result.rows[0]?.delivery_uncertain==='true'}:{})};
}


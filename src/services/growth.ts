import {provisionalOrderDay} from './provisional-orders.ts';
import {confirmKeetaShops} from './keeta-order-evidence.ts';
import {reportRead,reportKey} from './report-read-cache.ts';
import {hasFeature} from '../feature-access.ts';
import {talabatDiagnostics,keetaDiagnostics,noonDiagnostics} from './branch-diagnostics.ts';
import {growthRecommendation} from './growth-recommendations.ts';
import {revisionProjection} from './report-revision-projection.ts';
import {authDatabase,type AuthUser} from '../auth.ts';
import {fetchPerformance,fetchKeetaPerformance,validReportDate} from './performance-proxy.ts';
import {scopePerformance,scopeKeetaPerformance} from './branch-identity.ts';
import {readNoonPerformance,scopeNoonPerformance} from './noon-performance.ts';
import {noonComparisonReason,withoutNoonPrevious} from './noon-observation.ts';
type Database={query(q:any):Promise<{rows:any[]}>};
export type GrowthPeriod={from:string;to:string;previousFrom:string;previousTo:string};
export const growthNumber=(v:unknown):number|null=>{if(v===null||v===undefined||v==='')return null;const s=String(v).trim();if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(s))return null;const n=Number(s.replaceAll(',',''));return Number.isFinite(n)?n:null;};
const day=(d:string,n:number)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const days=(f:string,t:string)=>(Date.parse(t)-Date.parse(f))/86400000+1;
export function validGrowthPeriod(p:GrowthPeriod){return Object.values(p).every(validReportDate)&&days(p.from,p.to)===7&&days(p.previousFrom,p.previousTo)===7&&day(p.previousTo,1)===p.from;}
const today=(now:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
export function growthRow(identity:string,name:string,period:GrowthPeriod,current:{sales:number|null;orders:number|null},previous:{sales:number|null;orders:number|null},reason:string|null=null){
 const integer=(v:number|null)=>v!==null&&Number.isSafeInteger(v)&&v>=0;
 if(!reason&&(!integer(current.orders)||!integer(previous.orders)||current.sales===null||previous.sales===null||!Number.isFinite(current.sales)||!Number.isFinite(previous.sales)||current.sales<0||previous.sales<0))reason='METRICS_MISSING';
 if(!reason&&(current.orders===0&&current.sales!==0||previous.orders===0&&previous.sales!==0))reason='SALES_ORDERS_MISMATCH';
 const aov=current.orders&&current.sales!==null?current.sales/current.orders:null,previousAov=previous.orders&&previous.sales!==null?previous.sales/previous.orders:null,delta=reason?null:current.sales!-previous.sales!,ordersDelta=reason?null:current.orders!-previous.orders!;
 // Symmetric decomposition splits the interaction equally; effects reconcile exactly.
 const orderEffect=delta!==null&&aov!==null&&previousAov!==null?(current.orders!-previous.orders!)*(aov+previousAov)/2:null,basketEffect=delta!==null&&aov!==null&&previousAov!==null?(aov-previousAov)*(current.orders!+previous.orders!)/2:null;
 return {identity,name,period,current,previous,aov,previousAov,delta,deltaPercent:delta!==null&&previous.sales!>0?delta/previous.sales!*100:null,ordersDelta,orderEffect,basketEffect,reason,eligible:reason===null,lowVolume:current.orders!==null&&current.orders<20};
}
const freshness=(period:GrowthPeriod,observedAt:unknown,now:Date)=>{if(!validGrowthPeriod(period))return 'PERIOD_NOT_COMPARABLE';if(period.to>=today(now))return 'PERIOD_INCOMPLETE';const lag=days(period.to,today(now))-1;if(lag>3)return 'REPORT_STALE';if(typeof observedAt!=='string'||!Number.isFinite(Date.parse(observedAt))||Date.parse(observedAt)>now.getTime()+300000||now.getTime()-Date.parse(observedAt)>48*3600000)return 'COLLECTION_STALE';return null;};
/** Talabat's confirmed no-order export pattern; applies only to Growth, never raw storage. */
// Exact branch-days independently verified in Talabat Order History.
// Evidence: handoff22/52 and54 native Order History confirmations.
// This evidence does not apply to other dates/stores or override positive trading values.
const confirmedNoOrderDays=new Set([
 '681284:2026-10-01','729490:2026-10-03','748506:2026-10-03',
 ...['1122623','623338','681220','729490','751781','795639'].map(id=>id+':2026-10-15'),
 ...['1122623','23533','623338','658433','748506','751781','765720','795639'].map(id=>id+':2026-10-16'),
 '658433:2026-10-10','681284:2026-10-07','751540:2026-10-07','751540:2026-10-14'
]);
export function talabatZeroOrderDay(row:any):boolean{
 const v=row.raw_metrics;if(row.raw_present!==true||!v||typeof v!=='object'||Array.isArray(v))return false;
 const identity=(s:string)=>s.trim().toLowerCase().replace(/\s+/g,' ');
 const entries=Object.entries(v),values=(key:string)=>entries.filter(([name])=>identity(name)===identity(key)).map(([,value])=>value);
 const value=(key:string)=>{const matches=values(key);return matches.length===1?matches[0]:undefined;};
 const blank=(x:unknown)=>x===null||x===undefined||typeof x==='string'&&x.trim()==='';
 if(!blank(row.sales)||!blank(row.orders))return false;
 const confirmed=confirmedNoOrderDays.has(String(row.store_id)+':'+row.report_date);
 if(!confirmed){
  if(growthNumber(value('Placed an order'))!==0||!(growthNumber(value('Scheduled Open Time (Minutes)'))!>0))return false;
  if(!(growthNumber(value('Impressions'))!>0||growthNumber(value('Viewed your menu'))!>0))return false;
 }
 const trading=['Gross Sales','Successful Orders','Orders count','Cancelled Orders','Online Sales','Cash Sales','Delivery Sales','Pickup Sales','Online Orders','Cash Orders','Delivery Orders','Pickup Orders','Pro Orders','Pro Revenue','Items count'];
 const projected=row.metrics;if(!projected||typeof projected!=='object'||Array.isArray(projected))return false;
 const noContradictions=Object.entries(projected).every(([key,x])=>!trading.some(name=>identity(name)===identity(key))||blank(x)||growthNumber(x)===0);
 return noContradictions&&trading.every(key=>{const matches=values(key);return (confirmed||matches.length>0)&&matches.every(x=>blank(x)||growthNumber(x)===0);});
}
export async function readTalabatGrowth(data:any,db:Database,now=new Date(),historyWeeks=2){
 if(data.state!=='SUCCESS'||!validReportDate(data.reportDate))return {platform:'talabat',state:'EMPTY',rows:[],period:null,observedAt:null,errorCode:null};
 const to=data.reportDate,p={from:day(to,-6),to,previousFrom:day(to,-13),previousTo:day(to,-7)},ids=data.rows.map((r:any)=>r.storeId);if(ids.length>500)throw Error('SCOPE_TOO_LARGE');
 if(!ids.length)return {platform:'talabat',state:'SUCCESS',rows:[],period:p,observedAt:data.receivedAt,errorCode:null};
 // Raw values are used only for blank sales/orders zero-day evidence. Retain all nondigit cases conservatively (including Unicode whitespace).
 let result;try{result=await reportRead(db,reportKey('talabat-growth-history',ids,p,2),()=>db.query({text:`SELECT c.revision_id::text AS revision,c.source_key,c.report_date::text AS report_date,r.store_id,(r.present OR resolved.values IS NOT NULL) AS present,resolved.values->>'Successful Orders' AS orders,resolved.values->>'Gross Sales' AS sales,resolved.values AS metrics,r.present AS raw_present,CASE WHEN coalesce(resolved.values->>'Successful Orders','') !~ '[0-9]' AND coalesce(resolved.values->>'Gross Sales','') !~ '[0-9]' THEN r.source_values ELSE NULL END AS raw_metrics FROM public.performance_report_current c JOIN public.performance_report_rows r USING(revision_id) ${revisionProjection} WHERE r.store_id=ANY($1::text[]) AND c.report_date BETWEEN $2::date AND $3::date ORDER BY c.source_key,c.report_date,r.store_id LIMIT 14001`,values:[ids,p.previousFrom,p.to],query_timeout:6000}).then(result=>({rows:result.rows})),300_000);}catch(error){const e=error as {code?:string;message?:string};if(e.code==='57014'||/timeout|timed out/i.test(e.message??''))throw Error('HISTORY_READ_TIMEOUT');throw error;}
 if(result.rows.length>14000)throw Error('HISTORY_TOO_LARGE');
 const sources=[...new Set(result.rows.map(r=>r.source_key))].filter(source=>data.rows.filter((r:any)=>r.present).every((r:any)=>{const candidates=result.rows.filter(x=>x.source_key===source&&x.report_date===to&&x.store_id===r.storeId);return candidates.length===1&&candidates[0].present===true&&growthNumber(candidates[0].orders)===growthNumber(r.values['Successful Orders'])&&growthNumber(candidates[0].sales)===growthNumber(r.values['Gross Sales']);}));
 if(sources.length!==1)throw Error(sources.length?'SOURCE_AMBIGUOUS':'HISTORY_SOURCE_UNCONFIRMED');
 const rows=data.rows.map((r:any)=>{const history=result.rows.filter(x=>x.source_key===sources[0]&&x.store_id===r.storeId).map(x=>talabatZeroOrderDay(x)?{...x,sales:'0',orders:'0'}:x),sum=(from:string,to:string)=>{const selected=history.filter(x=>x.report_date>=from&&x.report_date<=to),unique=new Set(selected.map(x=>x.report_date));const complete=selected.length===7&&unique.size===7&&selected.every(x=>x.present===true&&growthNumber(x.sales)!==null&&growthNumber(x.orders)!==null&&Number.isSafeInteger(growthNumber(x.orders))&&(growthNumber(x.orders)!>0||growthNumber(x.sales)===0));return {complete,sales:complete?selected.reduce((n,x)=>n+growthNumber(x.sales)!,0):null,orders:complete?selected.reduce((n,x)=>n+growthNumber(x.orders)!,0):null};},current=sum(p.from,p.to),previous=sum(p.previousFrom,p.previousTo),reason=freshness(p,data.receivedAt,now)||(!current.complete?'CURRENT_DAYS_MISSING':!previous.complete?'PREVIOUS_DAYS_MISSING':null);const row=growthRow('TB_AE;'+r.storeId,r.storeName||'Unnamed branch',p,current,previous,reason);const trend=historyWeeks===4?{state:'SUCCESS',weeks:[3,2,1,0].map(i=>{const from=day(to,-i*7-6),end=day(to,-i*7),v=sum(from,end);return {from,to:end,sales:v.sales,orders:v.orders,basket:v.complete&&v.orders!>0?v.sales!/v.orders!:null,complete:v.complete,lowSample:v.complete&&v.orders!<20,reason:v.complete?null:'DAYS_MISSING',sourceKey:sources[0],revisions:history.filter(x=>x.report_date>=from&&x.report_date<=end).map(x=>({date:x.report_date,revision:x.revision??null}))};})}:undefined;return {...row,...(trend?{trend}:{}),diagnostics:talabatDiagnostics(history,p),recommendation:growthRecommendation(row)};});
 return {platform:'talabat',state:'SUCCESS',rows,period:p,observedAt:data.receivedAt,errorCode:null,...(historyWeeks===4?{historySourceKey:sources[0]}:{})};
}
export async function readKeetaGrowth(data:any,db:Database,now=new Date()){
 if(data.state!=='SUCCESS'||!data.snapshot)return {platform:'keeta',state:'EMPTY',rows:[],period:null,observedAt:null,errorCode:null};
 const s=data.snapshot,p={from:s.periodFrom,to:s.periodTo,previousFrom:s.comparisonFrom,previousTo:s.comparisonTo};
 const ids=s.shops.map((shop:any)=>String(shop?.shopId));if(ids.length>500||ids.some((id:string)=>!/^\d{1,80}$/.test(id))||new Set(ids).size!==ids.length)throw Error('SCOPE_INVALID');
 if(!validGrowthPeriod(p))return {platform:'keeta',state:'ERROR',rows:[],period:p,observedAt:s.observedAt,errorCode:'PERIOD_NOT_COMPARABLE'};
 const embedded=(shop:any)=>{const c=shop.businessComparison;if(c?.from!==p.previousFrom||c?.to!==p.previousTo||c?.verifiedBy!=='SOURCE_CHANGE_RATIOS')return null;const sales=growthNumber(c.sales),orders=growthNumber(c.orders);return sales!==null&&orders!==null&&Number.isSafeInteger(orders)?{sales,orders}:null;};
 const old=s.shops.every((shop:any)=>embedded(shop))?{rows:[]}:await db.query({text:"SELECT DISTINCT ON (coalesce(to_jsonb(r)->>'account_key','kabab-fareej')) coalesce(to_jsonb(r)->>'account_key','kabab-fareej') AS account_key,observed_at,payload - 'items' - 'itemsByShop' - 'customers' AS payload FROM keeta_performance_snapshots r WHERE period_from=$1::date AND period_to=$2::date ORDER BY coalesce(to_jsonb(r)->>'account_key','kabab-fareej'),observed_at DESC,run_id DESC LIMIT 5",values:[p.previousFrom,p.previousTo],query_timeout:6000});
 const payloads=old.rows.map((r:any)=>r.payload);if(payloads.some((payload:any)=>!payload||payload.periodFrom!==p.previousFrom||payload.periodTo!==p.previousTo||!Array.isArray(payload.shops)||payload.shops.length>500))throw Error('PREVIOUS_REPORT_INVALID');const payload=payloads.length?{shops:old.rows.flatMap((r:any)=>confirmKeetaShops<any>(r.payload.shops).map((shop:any)=>({...shop,auditAccountKey:r.account_key,auditObservedAt:r.observed_at instanceof Date?r.observed_at.toISOString():r.observed_at})))}:undefined;
 const previous=(payload?.shops??[]) as any[],rows=s.shops.map((r:any)=>{const matches=previous.filter(x=>String(x.shopId)===String(r.shopId));if(matches.length>1)throw Error('PREVIOUS_REPORT_INVALID');const old=matches[0],direct=embedded(r),age=freshness(p,s.observedAt,now),metric=(shop:any)=>({sales:growthNumber(shop?.business?.shop_income),orders:growthNumber(shop?.business?.shop_valid_order_num)});const row=growthRow('KEETA;'+r.shopId,r.shopName||'Unnamed branch',p,metric(r),direct??metric(old),(age==='COLLECTION_STALE'&&s.observedAt===null?'COLLECTION_TIME_UNAVAILABLE':age)||(!direct&&!old?'PREVIOUS_REPORT_MISSING':null));const seen=(s.accountReports??[]).find((a:any)=>a.shopIds?.some((id:unknown)=>String(id)===String(r.shopId)))?.observedAt??s.observedAt;
  const provisional={...(provisionalOrderDay('keeta',p.to,seen)?{current:true}:{}),...(!direct&&old&&provisionalOrderDay('keeta',p.previousTo,old.auditObservedAt)?{previous:true}:{})};
  const customers=(s.customers?.byShop??[]).filter((c:any)=>String(c.shopId)===String(r.shopId)),downtime=(r.opening??[]).filter((m:any)=>m.code==='shop_avg_closing_duration');return {...row,...(provisional.current||provisional.previous?{provisional}:{}),accountKey:r.accountKey??null,previousAccountKey:direct?r.accountKey??null:old?.auditAccountKey??null,diagnostics:keetaDiagnostics(r,old,customers.length===1?customers[0]:undefined,p),recommendation:growthRecommendation(row,{identity:row.identity,period:p,conversion:customers.length===1?customers[0].conversion:undefined,cancelled:r.business?.shop_cancel_order_num,downtime:downtime.length===1?downtime[0].value:undefined})};});
 return {platform:'keeta',state:'SUCCESS',rows,period:p,observedAt:s.observedAt,errorCode:null};
}
export function readNoonGrowth(data:any,now=new Date()){
 if(data.state!=='SUCCESS'||!data.snapshot)return {platform:'noon',state:data.state||'EMPTY',rows:[],period:null,observedAt:null,errorCode:data.errorCode||null};
 const s=data.snapshot,p={from:s.period.startDate,to:s.period.endDate,previousFrom:s.period.comparisonStartDate,previousTo:s.period.comparisonEndDate},timing=noonComparisonReason(s.observedAt,s.period),reason=timing??freshness(p,s.observedAt,now);
 const metric=(v:any)=>({sales:growthNumber(v?.revenue),orders:growthNumber(v?.ordersCount)}),rows=s.reports.filter((r:any)=>r.scope==='STORE').map((r:any)=>{const d=timing?withoutNoonPrevious(r.dashboard):r.dashboard,row=growthRow('NOON;'+r.restaurantId+';'+r.outletCode,r.storeName,p,metric(d.salesInsights.mainInsights),metric(d.salesInsights.mainInsightsPrevious),reason);const context=d.startDate===p.from&&d.endDate===p.to&&d.comparisonStartDate===p.previousFrom&&d.comparisonEndDate===p.previousTo?{identity:row.identity,period:p,customerOrders:{currentOrders:d.customerInsights?.customerBaseInsights?.newCustomersOrdersCount,previousOrders:d.customerInsights?.customerBaseInsightsPrevious?.newCustomersOrdersCount,currentSales:d.customerInsights?.customerBaseInsights?.newCustomersRevenue,previousSales:d.customerInsights?.customerBaseInsightsPrevious?.newCustomersRevenue},complaints:{orders:d.operationInsights?.complaintsInsights?.ordersWithComplaints,total:d.operationInsights?.complaintsInsights?.totalOrders}}:undefined;return {...row,diagnostics:noonDiagnostics(d,p),recommendation:growthRecommendation(row,context)};});
 // Already scoped by restrictNoonPerformance; a period shown as saved has no evidence.
 return {platform:'noon',state:'SUCCESS',rows,period:p,observedAt:s.observedAt,errorCode:null,evidence:s.evidence??null};
}
export async function fetchGrowth(user:AuthUser,env:NodeJS.ProcessEnv,fetcher:typeof fetch=fetch,deps:any={}){
 const now=deps.now||new Date(),db=()=>deps.db||authDatabase(),config={ratingsApiUrl:env.RATINGS_API_URL||'',ratingsApiToken:env.RATINGS_API_TOKEN||''};
 const jobs=[async()=>readTalabatGrowth(await (deps.scopeTalabat||scopePerformance)(await (deps.talabat||fetchPerformance)(config,undefined,fetcher),user),db(),now,deps.lensHistory?4:2),async()=>readKeetaGrowth(await (deps.scopeKeeta||scopeKeetaPerformance)(await (deps.keeta||fetchKeetaPerformance)(config,fetcher,true),user),db(),now),async()=>env.NOON_RATINGS_ENABLED==='true'?readNoonGrowth(await (deps.scopeNoon||scopeNoonPerformance)(await (deps.noon||readNoonPerformance)(),user),now):{platform:'noon',state:'DISABLED',rows:[],period:null,observedAt:null,errorCode:null}];
 const permitted=jobs.map((run,i)=>({run,platform:['talabat','keeta','noon'][i]})).filter(job=>hasFeature(user,job.platform+'.performance'));
 const results=await Promise.allSettled(permitted.map(job=>job.run()));
 const platforms=results.map((r,i)=>{if(r.status==='fulfilled')return r.value;const code=r.reason?.code==='42P01'?'HISTORY_TABLE_UNAVAILABLE':['SOURCE_AMBIGUOUS','HISTORY_SOURCE_UNCONFIRMED','PREVIOUS_REPORT_INVALID','HISTORY_TOO_LARGE','SCOPE_TOO_LARGE','HISTORY_READ_TIMEOUT'].includes(r.reason?.message)?r.reason.message:'GROWTH_READ_FAILED';return {platform:permitted[i]!.platform,state:'ERROR',rows:[],period:null,observedAt:null,errorCode:code};});
 return {ok:true,generatedAt:now.toISOString(),platforms};
}

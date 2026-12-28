import {reportRead,reportKey} from './report-read-cache.ts';
import {readNoonSessionHealth} from './noon-session-health.ts';
import {authDatabase,canAccess} from '../auth.ts';
import type {AuthUser} from '../auth.ts';
import {registerBranchSources} from './branch-registry.ts';
import {noonScope} from './noon-ratings.ts';
import {noonComparisonReason,withoutNoonPrevious} from './noon-observation.ts';
import {dubaiDateOf,judgeExact,projectSnapshot,unavailable as unavailableSales} from './noon-sales-rules.ts';
import {resolveSelected,selectSnapshots,type Query} from './noon-sales-selection.ts';
import {composeReports,metricEvidence,noonRoster,withResolvedPrevious} from './noon-sales-report.ts';
type Database={query(text:any,values?:any[]):Promise<{rows:any[]}>};
const fields=new Set(["AOV", "addedToCartCount", "avarageDaWaitTime", "avarageDaWaitTimeDirection", "avarageDaWaitTimeGoal", "avarageDaWaitTimeGoalMet", "avarageEstimatedPreparationTime", "avaragePreparationTime", "averageDaWaitTime", "averagePreparationTime", "cartToOrderConversionRate", "categoryName", "charts", "chartsPrevious", "comparisonEndDate", "comparisonStartDate", "complaintIssues", "complaintsChart", "complaintsInsights", "complaintsInsightsPrevious", "conversionFunnel", "customerBaseInsights", "customerBaseInsightsPrevious", "customerInsights", "dateRange", "day", "downtimeChart", "downtimeInsights", "downtimeInsightsPrevious", "endDate", "issue", "itemName", "lapsedCustomersLast30Days", "lapsedCustomersLast60Days", "lapsedCustomersLast90Days", "lastUpdatedAt", "liveOrdersChart", "liveOrdersInsights", "liveOrdersInsightsPrevious", "lostOrders", "lostRevenue", "lostRevenueAfterAcceptance", "lostRevenueBeforeAcceptance", "lostRevenueChart", "lostRevenueInsights", "lostRevenueInsightsPrevious", "lostRevenueReasons", "mainInsights", "mainInsightsPrevious", "mealTimeSplit", "mealTimes", "menuToCartConversionRate", "menuViewsCount", "newCustomersOrdersCount", "newCustomersRevenue", "nextUpdateAt", "numberOfComplaints", "numberOfFiveStarReviews", "numberOfFourStarReviews", "numberOfLostOrders", "numberOfOneStarReviews", "numberOfOrdersCancelledAfterAcceptance", "numberOfOrdersCancelledBeforeAcceptance", "numberOfThreeStarReviews", "numberOfTwoStarReviews", "offHours", "openHours", "operationInsights", "orderCompletedCount", "ordersCount", "ordersMarkedAsReadyForPickup", "ordersWithAvoidableDaWait", "ordersWithComplaints", "ordersWithDaWait5To10Minutes", "ordersWithDaWaitLessThan5Minutes", "ordersWithDaWaitMoreThan10Minutes", "overallRating", "overallRatingPrevious", "percentage", "percentageOfFiveStarReviews", "percentageOfFourStarReviews", "percentageOfLostOrders", "percentageOfLostOrdersDirection", "percentageOfLostOrdersGoal", "percentageOfLostOrdersGoalMet", "percentageOfOffHours", "percentageOfOffHoursDirection", "percentageOfOffHoursGoal", "percentageOfOffHoursGoalMet", "percentageOfOneStarReviews", "percentageOfOrdersCancelledAfterAcceptance", "percentageOfOrdersCancelledAfterAcceptanceDirection", "percentageOfOrdersCancelledAfterAcceptanceGoal", "percentageOfOrdersCancelledAfterAcceptanceGoalMet", "percentageOfOrdersCancelledBeforeAcceptance", "percentageOfOrdersCancelledBeforeAcceptanceDirection", "percentageOfOrdersCancelledBeforeAcceptanceGoal", "percentageOfOrdersCancelledBeforeAcceptanceGoalMet", "percentageOfOrdersMarkedAsReadyForPickup", "percentageOfOrdersMarkedAsReadyForPickupDirection", "percentageOfOrdersMarkedAsReadyForPickupGoal", "percentageOfOrdersMarkedAsReadyForPickupGoalMet", "percentageOfOrdersWithComplaints", "percentageOfOrdersWithComplaintsDirection", "percentageOfOrdersWithComplaintsGoal", "percentageOfOrdersWithComplaintsGoalMet", "percentageOfOrdersWithDaWait5To10Minutes", "percentageOfOrdersWithDaWaitLessThan5Minutes", "percentageOfOrdersWithDaWaitMoreThan10Minutes", "percentageOfThreeStarReviews", "percentageOfTwoStarReviews", "price", "quantity", "ratingsInsights", "returningCustomersOrdersCount", "returningCustomersRevenue", "revenue", "salesInsights", "startDate", "timeOfDay", "topSellingItems", "totalHours", "totalOrders"]);
const itemFields=new Set(['itemName','categoryName','price','quantity','revenue']);
const invalid=()=>{throw Error('PERFORMANCE_SNAPSHOT_INVALID');};
const count=(v:any)=>Number.isSafeInteger(v)&&v>=0;
const num=(v:any)=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
function safe(value:any,allowed:Set<string>,depth=0):any{
 if(depth>12)invalid();if(value===null||typeof value==='boolean')return value;
 if(typeof value==='number'){if(!Number.isFinite(value))invalid();return value;}
 if(typeof value==='string'){if(value.length>2048||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value))invalid();return value;}
 if(Array.isArray(value)){if(value.length>10000)invalid();return value.map(x=>safe(x,allowed,depth+1));}
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>allowed.has(k)).map(([k,v])=>[k,safe(v,allowed,depth+1)]));
 invalid();
}
export function validateNoonPerformance(value:any){
 if(value?.version!==1||typeof value.observedAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.observedAt)||!Number.isFinite(Date.parse(value.observedAt))||!Array.isArray(value.reports)||value.reports.length!==24)invalid();
 const p=value.period;
 for(const k of ['startDate','endDate'])if(typeof p?.[k]!=='string'||!/^\d{4}-\d\d-\d\d$/.test(p[k])||!Number.isFinite(Date.parse(p[k]))||new Date(p[k]).toISOString().slice(0,10)!==p[k])invalid();
 const days=(Date.parse(p.endDate)-Date.parse(p.startDate))/86400000+1;if(days<1||days>90)invalid();
 const seen=new Set<string>(),brands=new Map(Object.values(noonScope).map(s=>[s.restaurantId,s.brand]));
 const reports=value.reports.map((r:any)=>{
  const store=r.scope==='STORE',e=store?noonScope[r.outletCode]:null,brand=brands.get(r.restaurantId),key=r.restaurantId+';'+(store?r.outletCode:'BRAND');
  if(!brand||r.brand!==brand||!['STORE','BRAND'].includes(r.scope)||seen.has(key)||(store?!e||e.restaurantId!==r.restaurantId: r.outletCode!==null))invalid();seen.add(key);
  const d=safe(r.dashboard,fields),s=d?.salesInsights,c=d?.customerInsights,o=d?.operationInsights;
  if(d?.startDate!==p.startDate||d?.endDate!==p.endDate||!s||!c||!o||!count(s.mainInsights?.ordersCount)||!num(s.mainInsights?.revenue)||!count(c.customerBaseInsights?.newCustomersOrdersCount)||!count(c.customerBaseInsights?.returningCustomersOrdersCount)||!count(o.mainInsights?.totalOrders))invalid();
  const comparison={startDate:d.comparisonStartDate,endDate:d.comparisonEndDate};for(const k of ['startDate','endDate'] as const)if(typeof comparison[k]!=='string'||!/^\d{4}-\d\d-\d\d$/.test(comparison[k])||new Date(comparison[k]).toISOString().slice(0,10)!==comparison[k])invalid();if(comparison.startDate>comparison.endDate||comparison.endDate>=p.startDate||(Date.parse(comparison.endDate)-Date.parse(comparison.startDate))/86400000>=90)invalid();
  if(!Array.isArray(r.items)||r.items.length>10000)invalid();
  // Lapsed customer branch attribution was not verified; do not expose it in branch-scoped API results.
  if(store)for(const key of ['customerBaseInsights','customerBaseInsightsPrevious'])for(const name of Object.keys(c[key]??{}))if(name.startsWith('lapsedCustomers'))delete c[key][name];
  const items=r.items.map((x:any)=>{if(!x||!['itemName','categoryName','price'].every(k=>typeof x[k]==='string')||!x.itemName.trim()||!count(x.quantity)||!num(x.revenue))invalid();return safe(x,itemFields);});
  return {brand,restaurantId:r.restaurantId,scope:r.scope,outletCode:store?r.outletCode:null,storeName:store?`${brand} — ${e!.location}`:brand,dashboard:d,items};
 });
 for(const [id] of brands){if(!seen.has(id+';BRAND'))invalid();for(const [code,e] of Object.entries(noonScope))if(e.restaurantId===id&&!seen.has(id+';'+code))invalid();}
 const comparisons=new Set(reports.map((r:any)=>r.dashboard.comparisonStartDate+';'+r.dashboard.comparisonEndDate));if(comparisons.size!==1)invalid();
 const period={startDate:p.startDate,endDate:p.endDate,comparisonStartDate:reports[0].dashboard.comparisonStartDate,comparisonEndDate:reports[0].dashboard.comparisonEndDate},comparisonReason=noonComparisonReason(value.observedAt,period);
 return {version:1,observedAt:value.observedAt,period,comparisonReason,reports:comparisonReason===null?reports:reports.map((r:any)=>({...r,dashboard:withoutNoonPrevious(r.dashboard)}))};
}
const columns=`id::text AS id,period_from::text AS "from",period_to::text AS "to",observed_at,created_at,payload`;
const isoDate=(v:any)=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
/** A saved report's comparison follows the same source rules as its own figures. If they cannot be read,
 * the report is still shown and the comparison is unavailable. */
async function comparedByRules(query:Query,snapshot:any,now:number){
 if(snapshot.comparisonReason!==null)return snapshot;
 const from=snapshot.period.comparisonStartDate,to=snapshot.period.comparisonEndDate;
 try{
  const selection=await selectSnapshots(query,[[from,to]],noonRoster,now);
  return withResolvedPrevious(snapshot,selection,resolveSelected(selection,from,to,noonRoster,now),now);
 }catch{return withResolvedPrevious(snapshot,null,unavailableSales('SOURCE_READ_FAILED'),now);}
}
/**
 * A period that includes today keeps the newest report as saved. A completed period is shown from the newest
 * report only if that report is trustworthy for both orders and revenue; otherwise each comes from the next
 * valid source, or is unavailable. Read only.
 */
async function completedSnapshot(db:Database,row:any,now:number){
 const payload=row.payload,from=row.from??payload?.period?.startDate,to=row.to??payload?.period?.endDate;
 if(!isoDate(from)||!isoDate(to)||from>to||to>=dubaiDateOf(now))return validateNoonPerformance(payload);
 const id=String(row.id??''),observedAt=new Date(row.observed_at??payload?.observedAt).getTime();
 const newest=judgeExact(projectSnapshot({id,from,to,observedAt,createdAt:new Date(row.created_at??observedAt).getTime(),payload}),noonRoster,now);
 let saved:any=null,invalid:unknown=null;
 try{saved=validateNoonPerformance(payload);}catch(error){invalid=error;}
 const query:Query=async(text,values)=>(await db.query({text,values,query_timeout:5000})).rows;
 if(saved&&newest.orders.state==='AVAILABLE'&&newest.revenue.state==='AVAILABLE')return comparedByRules(query,saved,now);
 const first=payload?.reports?.[0]?.dashboard,cs=first?.comparisonStartDate,ce=first?.comparisonEndDate;
 const comparison=isoDate(cs)&&isoDate(ce)&&cs<=ce&&ce<from&&(Date.parse(ce)-Date.parse(cs))/86_400_000<90;
 const periods:[string,string][]=[[from,to],...(comparison?[[cs,ce] as [string,string]]:[])];
 const selection=await selectSnapshots(query,periods,noonRoster,now);
 const current=resolveSelected(selection,from,to,noonRoster,now),previous=comparison?resolveSelected(selection,cs,ce,noonRoster,now):null;
 const {orders,revenue}=current,evidence={orders:metricEvidence(orders),revenue:metricEvidence(revenue)};
 // One older exact report that is valid for both metrics is shown whole, with all its own metrics.
 if(orders.state==='AVAILABLE'&&revenue.state==='AVAILABLE'&&['DAILY_REPORT','PERIOD_REPORT'].includes(current.source!)&&current.snapshotIds?.length===1){
  const chosen=current.snapshotIds[0]!,found=chosen===id?payload:(await query('SELECT payload FROM noon_performance_snapshots WHERE id=$1::uuid',[chosen]))[0]?.payload;
  let whole:any=null;try{whole=validateNoonPerformance(found);}catch{/* other metrics unreadable: fall through to sales only */}
  if(whole)return comparedByRules(query,{...whole,evidence},now);
 }
 // Nothing can stand in for a report that is unreadable and has no usable sales source.
 if(invalid&&orders.state!=='AVAILABLE'&&revenue.state!=='AVAILABLE')throw invalid;
 const used=[orders.observedAt,revenue.observedAt].filter((x):x is string=>typeof x==='string').sort().at(-1)??new Date(observedAt).toISOString();
 const period={startDate:from,endDate:to,comparisonStartDate:comparison?cs:null,comparisonEndDate:comparison?ce:null};
 return {version:1,observedAt:used,period,comparisonReason:noonComparisonReason(used,period),
  reports:composeReports({selection,now,period,current,previous}),
  evidence:{...evidence,composed:true,previousOrders:previous&&metricEvidence(previous.orders),previousRevenue:previous&&metricEvidence(previous.revenue)}};
}
async function loadReport(db:Database=authDatabase(),period?:{startDate:string;endDate:string},now=Date.now()):Promise<any>{
 try{
  const result=await db.query({text:period?`SELECT ${columns} FROM noon_performance_snapshots WHERE period_from=$1 AND period_to=$2 ORDER BY observed_at DESC,created_at DESC,id DESC LIMIT 1`:`SELECT ${columns} FROM noon_performance_snapshots WHERE period_to-period_from=6 ORDER BY period_to DESC,observed_at DESC,created_at DESC,id DESC LIMIT 1`,values:period?[period.startDate,period.endDate]:[],query_timeout:5000});
  const sessionHealth=await readNoonSessionHealth(db);
  if(!result.rows.length)return {state:'EMPTY',snapshot:null,errorCode:null,sessionHealth};
  return {state:'SUCCESS',snapshot:await completedSnapshot(db,result.rows[0],now),errorCode:null,sessionHealth};
 }catch(error:any){if(error?.code==='42P01')return {state:'EMPTY',snapshot:null,errorCode:null};return {state:'ERROR',snapshot:null,errorCode:'PERFORMANCE_READ_FAILED'};}
}
/** A reason describes all 22 outlets, so a partial scope only learns that a value was not confirmed. */
const withoutReasons=(evidence:any)=>Object.fromEntries(Object.entries(evidence).map(([key,v]:[string,any])=>[key,v&&typeof v==='object'?{...v,reason:v.reason?'NOT_CONFIRMED':null}:v]));
export function restrictNoonPerformance(data:any,allowed:Set<string>){
 if(data.state!=='SUCCESS'||!data.snapshot)return data;
 const all=data.snapshot.reports,stores=all.filter((r:any)=>r.scope==='STORE'&&allowed.has(r.outletCode));
 const brands=all.filter((r:any)=>r.scope==='BRAND'&&Object.entries(noonScope).filter(([,e])=>e.restaurantId===r.restaurantId).every(([code])=>allowed.has(code)));
 const full=stores.length===all.filter((r:any)=>r.scope==='STORE').length;
 return {...data,snapshot:{...data.snapshot,reports:[...brands,...stores],storeCount:stores.length,...(!full&&data.snapshot.evidence?{evidence:withoutReasons(data.snapshot.evidence)}:{})}};
}
export async function scopeNoonPerformance(data:any,user:AuthUser,register=registerBranchSources){
 if(data.state!=='SUCCESS'||!data.snapshot)return data;
 const stores=data.snapshot.reports.filter((r:any)=>r.scope==='STORE');
 if((user.role==='admin'||user.role==='portfolio_manager')&&!process.env.DATABASE_URL)return restrictNoonPerformance(data,new Set(stores.map((r:any)=>r.outletCode)));
 // Reuse Noon ratings identities so manual disable and branch roles match the ratings page.
 const registry=await register(stores.map((r:any)=>({sourceType:'rating:noon',sourceId:`NOON;${r.restaurantId};${r.outletCode}`,storeName:r.storeName})));
 const allowed=stores.filter((r:any)=>{const b=registry.get(`rating:noon\0NOON;${r.restaurantId};${r.outletCode}`);return b?.active&&(user.role==='admin'||user.role==='portfolio_manager'||canAccess(user,b.brand,b.id)||canAccess(user,b.brand,b.canonicalKey));});
 return restrictNoonPerformance(data,new Set(allowed.map((r:any)=>r.outletCode)));
}

export function readNoonPerformance(db:Database=authDatabase(),period?:{startDate:string;endDate:string},now?:number):Promise<any>{return reportRead(db,reportKey('noon-performance',period),()=>loadReport(db,period,now),300_000);}

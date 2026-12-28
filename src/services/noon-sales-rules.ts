/** Which saved Noon report may supply orders and revenue for a completed Dubai date or period.
 * Pure: no database and no clock. Nothing is written, and an unknown value is never turned into zero.
 * See docs/NOON-SALES-EVIDENCE.md. */
import {noonReadyAt} from './noon-daily-evidence.ts';

export type Metric='orders'|'revenue';
export type MetricResult={state:'AVAILABLE'|'UNAVAILABLE';reason:string|null;total:number|null;byOutlet:Record<string,number>|null;source?:string|null;snapshotIds?:string[];observedAt?:string|null};
export type Resolved={source:string|null;snapshotIds?:string[];observedAt?:string|null;confirmations?:number;orders:MetricResult;revenue:MetricResult};
export type Point={day:unknown;orders:unknown;sales:unknown};
export type ReportRow={restaurantId:unknown;scope:unknown;outletCode:unknown;from:unknown;to:unknown;orders:unknown;sales:unknown;points:Point[]};
export type Snapshot={id:string;from:string;to:string;observedAt:number;createdAt:number;payloadObservedAt:number;periodFrom:unknown;periodTo:unknown;reports:ReportRow[]};
/** [restaurantId, outletCode] of every approved outlet. */
export type Roster=[string,string][];

const DAY=86_400_000;
export const addDays=(d:string,n:number)=>new Date(Date.parse(d+'T00:00:00Z')+n*DAY).toISOString().slice(0,10);
export const datesOf=(from:string,to:string)=>{const list:string[]=[];for(let d=from;d<=to;d=addDays(d,1))list.push(d);return list;};
export const dubaiDateOf=(ms:number)=>new Date(ms+4*3_600_000).toISOString().slice(0,10);
const okOrders=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>=0;
const okSales=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const fils=(v:number)=>Math.round(v*100);
const outletKey=(r:ReportRow)=>r.restaurantId+';'+r.outletCode;
const storesOf=(s:Snapshot)=>s.reports.filter(r=>r.scope==='STORE');
export const newestFirst=(a:{observedAt:number;createdAt:number;id:string},b:{observedAt:number;createdAt:number;id:string})=>b.observedAt-a.observedAt||b.createdAt-a.createdAt||(a.id<b.id?1:a.id>b.id?-1:0);

/** A full saved row (payload included) reduced to the fields the rules need. */
export function projectSnapshot(row:{id:string;from:string;to:string;observedAt:number;createdAt:number;payload:any}):Snapshot{
 const p=row.payload;
 return {id:row.id,from:row.from,to:row.to,observedAt:row.observedAt,createdAt:row.createdAt,payloadObservedAt:Date.parse(p?.observedAt),periodFrom:p?.period?.startDate,periodTo:p?.period?.endDate,
  reports:(Array.isArray(p?.reports)?p.reports:[]).map((r:any)=>{const s=r?.dashboard?.salesInsights;return {restaurantId:r?.restaurantId,scope:r?.scope,outletCode:r?.outletCode,from:r?.dashboard?.startDate,to:r?.dashboard?.endDate,orders:s?.mainInsights?.ordersCount,sales:s?.mainInsights?.revenue,points:(Array.isArray(s?.charts)?s.charts:[]).map((c:any)=>({day:c?.day,orders:c?.ordersCount,sales:c?.revenue}))};})};
}

/** Structure and time every source must have: consistent dates, not from the future, exactly the approved scope. */
export function sound(s:Snapshot,roster:Roster,now:number):boolean{
 if(!Number.isFinite(s.observedAt)||s.payloadObservedAt!==s.observedAt||s.observedAt>now)return false;
 if(s.periodFrom!==s.from||s.periodTo!==s.to||s.reports.some(r=>r.from!==s.from||r.to!==s.to))return false;
 const brands=[...new Set(roster.map(r=>r[0]))],want=new Set([...roster.map(r=>r.join(';')),...brands.map(b=>'BRAND;'+b)]);
 const got=s.reports.map(r=>r.scope==='STORE'?outletKey(r):r.scope==='BRAND'&&r.outletCode===null?'BRAND;'+r.restaurantId:'?');
 return got.length===want.size&&new Set(got).size===got.length&&got.every(k=>want.has(k));
}

type Cell={key:string;orders:unknown;sales:unknown};
const none=(reason:string|null):MetricResult=>({state:'UNAVAILABLE',reason,total:null,byOutlet:null});
function have(cells:Cell[],field:'orders'|'sales',money:boolean):MetricResult{
 const byOutlet=Object.fromEntries(cells.map(c=>[c.key,c[field] as number])),total=cells.reduce((n,c)=>n+(money?fils(c[field] as number):c[field] as number),0);
 return {state:'AVAILABLE',reason:null,total:money?total/100:total,byOutlet};
}
const both=(source:string|null,reason:string|null,extra:Partial<Resolved>={}):Resolved=>({source,orders:none(reason),revenue:none(reason),...extra});
export const unavailable=(reason:string)=>both(null,reason);
// A revenue of 0 counts only where the same outlet's orders are a valid 0.
const contradicts=(c:{orders:unknown;sales:unknown})=>c.orders===0&&okSales(c.sales)&&c.sales>0;
const zeroWithOrders=(c:{orders:unknown;sales:unknown})=>c.sales===0&&okOrders(c.orders)&&c.orders>0;
const zeroUnbacked=(c:{orders:unknown;sales:unknown})=>c.sales===0&&!okOrders(c.orders);
const revenueFault=(cells:{orders:unknown;sales:unknown}[])=>cells.some(zeroWithOrders)?'ZERO_REVENUE_WITH_ORDERS':cells.some(zeroUnbacked)||!cells.some(c=>(c.sales as number)>0)?'UNCONFIRMED_ZERO':null;
const ordersFault=(cells:{orders:unknown}[])=>cells.some(c=>(c.orders as number)>0)?null:'UNCONFIRMED_ZERO';

/** One exact report (a day or a longer period): a verdict for each metric on its own. */
export function judgeExact(s:Snapshot,roster:Roster,now:number):Resolved{
 const all=(reason:string|null):Resolved=>({source:s.from===s.to?'DAILY_REPORT':'PERIOD_REPORT',snapshotIds:[s.id],observedAt:Number.isFinite(s.observedAt)?new Date(s.observedAt).toISOString():null,orders:none(reason),revenue:none(reason)});
 if(!sound(s,roster,now)||s.observedAt<noonReadyAt(s.to))return all('REPORT_NOT_READY');
 const stores=storesOf(s),cells=stores.map(r=>({key:outletKey(r),orders:r.orders,sales:r.sales}));
 if(cells.some(contradicts))return all('ORDERS_REVENUE_CONTRADICT');
 let orders=s.reports.every(r=>okOrders(r.orders))?ordersFault(cells):'VALUE_INVALID';
 let revenue=s.reports.every(r=>okSales(r.sales))?revenueFault(cells):'VALUE_INVALID';
 if(s.from!==s.to){
  // The report's own chart is used only to reject its total, never as a value.
  if(stores.some(r=>r.points.some(contradicts)))return all('ORDERS_REVENUE_CONTRADICT');
  if(stores.some(r=>r.points.some(zeroWithOrders)))revenue??='ZERO_REVENUE_WITH_ORDERS';
  if(addDays(dubaiDateOf(s.observedAt),-1)===s.to){
   const last=stores.map(r=>r.points.filter(p=>p.day===s.to));
   if(last.some(l=>l.length!==1))return all('LAST_DAY_INCOMPLETE');
   const points=last.map(l=>l[0]!);
   orders??=points.every(c=>okOrders(c.orders))?ordersFault(points):'LAST_DAY_INCOMPLETE';
   revenue??=points.every(c=>okSales(c.sales))?revenueFault(points):'LAST_DAY_INCOMPLETE';
  }
 }
 return {...all(null),orders:orders?none(orders):have(cells,'orders',false),revenue:revenue?none(revenue):have(cells,'sales',true)};
}

/** A monthly report that may supply date d: starts on day 1 of d's month, ends in that month on or after d, and is
 * not seven days long (on the 8th, days 1-7 are both the week and the month to date). LIST_SQL mirrors this. */
export const monthlyFor=(m:{from:string;to:string},d:string)=>m.from===d.slice(0,8)+'01'&&m.to.slice(0,7)===d.slice(0,7)&&m.from<m.to&&m.to>=d&&m.to!==addDays(m.from,6);

/** Chart points of one completed day, from the two newest eligible monthly reports. */
export function chartDay(rows:Snapshot[],date:string,roster:Roster,now:number):Resolved{
 if(now<noonReadyAt(date))return both(null,'DAY_NOT_READY');
 const two=rows.filter(s=>monthlyFor(s,date)&&s.observedAt>=noonReadyAt(date)&&sound(s,roster,now)).sort(newestFirst).slice(0,2);
 if(!two.length)return both(null,'NO_ELIGIBLE_SNAPSHOT');
 const read=two.map(s=>new Map(storesOf(s).map(r=>[outletKey(r),r.points.filter(p=>p.day===date)]))),keys=roster.map(r=>r.join(';'));
 const extra={snapshotIds:two.map(s=>s.id),observedAt:new Date(two[0]!.observedAt).toISOString(),confirmations:two.length};
 const lists=read.flatMap(m=>keys.map(k=>m.get(k)!));
 if(lists.some(l=>l.length===0))return both('CHART','POINT_MISSING',extra);
 if(lists.some(l=>l.length>1))return both('CHART','POINT_DUPLICATE',extra);
 const cells=lists.map(l=>l[0]!);
 if(cells.some(contradicts))return both('CHART','ORDERS_REVENUE_CONTRADICT',extra);
 const point=(i:number,k:string)=>read[i]!.get(k)![0]!,newest=keys.map(k=>({key:k,orders:point(0,k).orders,sales:point(0,k).sales}));
 const differ=(field:'orders'|'sales',as:(v:unknown)=>unknown)=>read.length>1&&keys.some(k=>as(point(0,k)[field])!==as(point(1,k)[field]));
 const orders=cells.some(c=>!okOrders(c.orders))?'POINT_INVALID':differ('orders',v=>v)?'SOURCE_CONFLICT':ordersFault(newest);
 // Without one confirmed order, zeros cannot be told apart from a day the source has not processed.
 if(orders==='UNCONFIRMED_ZERO')return both('CHART',orders,extra);
 const revenue=cells.some(c=>!okSales(c.sales))?'POINT_INVALID':revenueFault(cells)??(differ('sales',v=>fils(v as number))?'SOURCE_CONFLICT':null);
 return {source:'CHART',...extra,orders:orders?none(orders):have(newest,'orders',false),revenue:revenue?none(revenue):have(newest,'sales',true)};
}

const ok=(r:Resolved,m:Metric)=>r[m].state==='AVAILABLE';
/** Metric `m` from another source, only if that source does not contradict the metric already accepted. */
function fill(anchor:Resolved,m:Metric,candidates:Resolved[]):{from:Resolved|null;value:MetricResult}{
 const k:Metric=m==='orders'?'revenue':'orders';let reason=anchor[m].reason;
 for(const c of candidates){
  if(!ok(c,m))continue;
  const keys=Object.keys(c[m].byOutlet!);
  if(ok(c,k)&&keys.some(x=>fils(c[k].byOutlet![x]!)!==fils(anchor[k].byOutlet![x]!))){reason='SOURCES_DISAGREE';continue;}
  const cells=keys.map(x=>({orders:(m==='orders'?c:anchor).orders.byOutlet![x],sales:(m==='revenue'?c:anchor).revenue.byOutlet![x]}));
  if(cells.some(contradicts)||cells.some(zeroWithOrders)){reason='SOURCES_DISAGREE';continue;}
  return {from:c,value:c[m]};
 }
 return {from:null,value:none(reason)};
}
/** Newest valid exact report for each metric. */
function exactPair(rows:Snapshot[],from:string,to:string,roster:Roster,now:number){
 const judged=rows.filter(s=>s.from===from&&s.to===to).sort(newestFirst).map(s=>judgeExact(s,roster,now));
 const first=(m:Metric)=>judged.find(r=>ok(r,m));
 return {judged,o:first('orders'),v:first('revenue')};
}
/** True unless one exact report supplies both metrics. The selection uses it to decide what else to read. */
export const needsFallback=(rows:Snapshot[],from:string,to:string,roster:Roster,now:number)=>{const {o,v}=exactPair(rows,from,to,roster,now);return !(o&&o===v);};

/** One source per metric and date for all outlets; a fault in one metric never removes the other. */
function combine(rows:Snapshot[],from:string,to:string,roster:Roster,now:number,fallback:()=>Resolved):Resolved{
 const {judged,o,v}=exactPair(rows,from,to,roster,now);
 const tag=(value:MetricResult,r:Resolved):MetricResult=>{const have=value.state==='AVAILABLE';return {...value,source:have?r.source:null,snapshotIds:have?r.snapshotIds??[]:[],observedAt:have?r.observedAt??null:null};};
 const whole=(r:Resolved):Resolved=>({...r,orders:tag(r.orders,r),revenue:tag(r.revenue,r)});
 if(o&&o===v)return whole(o);
 const back=fallback();
 if(!o&&!v)return whole(back);
 const anchor=(!v||o&&judged.indexOf(o)<judged.indexOf(v)?o:v)!,m:Metric=anchor===o?'revenue':'orders',other=m==='orders'?o:v;
 const got=fill(anchor,m,other?[other,back]:[back]);
 const kept=tag(anchor[anchor===o?'orders':'revenue'],anchor),filled=tag(got.value,got.from??anchor);
 return {source:got.from&&got.from.source!==anchor.source?'MIXED':anchor.source,snapshotIds:[...new Set([...anchor.snapshotIds??[],...got.from?.snapshotIds??[]])],observedAt:anchor.observedAt??null,
  orders:m==='orders'?filled:kept,revenue:m==='revenue'?filled:kept};
}

export const resolveDay=(rows:Snapshot[],date:string,roster:Roster,now:number):Resolved=>combine(rows,date,date,roster,now,()=>chartDay(rows,date,roster,now));

function sumOfDays(rows:Snapshot[],from:string,to:string,roster:Roster,now:number):Resolved{
 const days=datesOf(from,to).map(d=>resolveDay(rows,d,roster,now));
 const sum=(m:Metric):MetricResult=>{
  const bad=days.find(d=>!ok(d,m));if(bad)return none(bad[m].reason);
  const money=m==='revenue',byOutlet:Record<string,number>={};let total=0;
  for(const r of roster){const key=r.join(';'),value=days.reduce((n,d)=>n+(money?fils(d[m].byOutlet![key]!):d[m].byOutlet![key]!),0);byOutlet[key]=money?value/100:value;total+=value;}
  return {state:'AVAILABLE',reason:null,total:money?total/100:total,byOutlet};
 };
 const seen=days.flatMap(d=>[d.orders.observedAt,d.revenue.observedAt]).filter((x):x is string=>typeof x==='string').sort();
 return {source:'SUM_OF_DAYS',snapshotIds:[...new Set(days.flatMap(d=>d.snapshotIds??[]))],observedAt:seen.at(-1)??null,orders:sum('orders'),revenue:sum('revenue')};
}
/** Per metric: a valid exact report, else every date exactly once. One missing date makes that metric unavailable. */
export const resolvePeriod=(rows:Snapshot[],from:string,to:string,roster:Roster,now:number):Resolved=>from===to?resolveDay(rows,from,roster,now):combine(rows,from,to,roster,now,()=>sumOfDays(rows,from,to,roster,now));

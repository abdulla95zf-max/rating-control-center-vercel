/** Builds a Noon Performance snapshot for a completed period that no single saved report can answer.
 * Only orders and revenue are carried; every other metric of such a period is left unavailable. */
import {noonScope} from './noon-ratings.ts';
import {withoutNoonPrevious} from './noon-observation.ts';
import {datesOf,resolveDay,type Metric,type MetricResult,type Resolved,type Roster} from './noon-sales-rules.ts';
import type {Selection} from './noon-sales-selection.ts';

export const noonRoster:Roster=Object.entries(noonScope).map(([code,e])=>[e.restaurantId,code]);

export type MetricEvidence={state:string;reason:string|null;source:string|null;snapshotIds:string[];observedAt:string|null};
export const metricEvidence=(m:MetricResult):MetricEvidence=>({state:m.state,reason:m.reason,source:m.source??null,snapshotIds:m.snapshotIds??[],observedAt:m.observedAt??null});

type Values={orders:number|null;revenue:number|null};
type Side={total:Map<string,Values>;days:({day:string}&{byOutlet:Map<string,Values>})[]};

/** Per outlet totals and daily points. A daily series is shown beside an accepted total only if it adds up to it. */
function side(selection:Selection,result:Resolved,from:string,to:string,now:number):Side{
 const keys=noonRoster.map(r=>r.join(';')),dates=datesOf(from,to);
 // A search that hit its limit must not be answered from the partial set, day by day either.
 const resolved=result.orders.reason==='SEARCH_LIMIT_REACHED'?[]:dates.map(day=>({day,r:resolveDay(selection.rows,day,noonRoster,now)}));
 const show=(metric:Metric)=>{
  const period=result[metric];if(period.state!=='AVAILABLE')return true;
  return keys.every(k=>resolved.every(d=>d.r[metric].state==='AVAILABLE')&&Math.round(resolved.reduce((n,d)=>n+d.r[metric].byOutlet![k]!*100,0))===Math.round(period.byOutlet![k]!*100));
 };
 const showOrders=show('orders'),showRevenue=show('revenue');
 return {total:new Map(keys.map(k=>[k,{orders:result.orders.byOutlet?.[k]??null,revenue:result.revenue.byOutlet?.[k]??null}])),
  days:dates.map(day=>{const r=resolved.find(d=>d.day===day)?.r;return {day,byOutlet:new Map(keys.map(k=>[k,{orders:showOrders?r?.orders.byOutlet?.[k]??null:null,revenue:showRevenue?r?.revenue.byOutlet?.[k]??null:null}]))};})};
}

const add=(values:(number|null)[],money:boolean)=>values.some(v=>v===null)?null:money?values.reduce((n:number,v)=>n+Math.round(v!*100),0)/100:values.reduce((n:number,v)=>n+v!,0);
const sum=(list:Values[]):Values=>({orders:add(list.map(v=>v.orders),false),revenue:add(list.map(v=>v.revenue),true)});
const insights=(v:Values)=>({ordersCount:v.orders,revenue:v.revenue,AOV:v.orders&&v.revenue!==null?v.revenue/v.orders:null});

/** Keeps the report as saved if its previous sales equal the ones these rules give. Otherwise every *Previous field
 * goes, so old rates never sit beside another denominator, and only the resolved sales come back. */
export function withResolvedPrevious(snapshot:any,selection:Selection|null,previous:Resolved,now:number){
 const from=snapshot.period.comparisonStartDate,to=snapshot.period.comparisonEndDate,cents=(v:unknown)=>typeof v==='number'?Math.round(v*100):null;
 const same=previous.orders.state==='AVAILABLE'&&previous.revenue.state==='AVAILABLE'&&snapshot.reports.every((r:any)=>{
  if(r.scope!=='STORE')return true;
  const key=r.restaurantId+';'+r.outletCode,old=r.dashboard.salesInsights.mainInsightsPrevious;
  return old?.ordersCount===previous.orders.byOutlet![key]&&cents(old?.revenue)===cents(previous.revenue.byOutlet![key]);
 });
 if(same)return snapshot;
 const resolved=selection?side(selection,previous,from,to,now):null;
 const reports=snapshot.reports.map((r:any)=>{
  const keys=noonRoster.filter(o=>r.scope==='STORE'?o[1]===r.outletCode:o[0]===r.restaurantId).map(o=>o.join(';')),d:any=withoutNoonPrevious(r.dashboard);
  const total=resolved?sum(keys.map(k=>resolved.total.get(k)!)):{orders:null,revenue:null};
  const chartsPrevious=resolved?resolved.days.map(day=>{const v=sum(keys.map(k=>day.byOutlet.get(k)!));return {day:day.day,ordersCount:v.orders,revenue:v.revenue};}):[];
  return {...r,dashboard:{...d,salesInsights:{...d.salesInsights,mainInsightsPrevious:insights(total),chartsPrevious}}};
 });
 return {...snapshot,reports,evidence:{...snapshot.evidence,previousOrders:metricEvidence(previous.orders),previousRevenue:metricEvidence(previous.revenue)}};
}

export type ComposeInput={selection:Selection;now:number;period:{startDate:string;endDate:string;comparisonStartDate:string|null;comparisonEndDate:string|null};current:Resolved;previous:Resolved|null};
export function composeReports({selection,now,period,current,previous}:ComposeInput){
 const currentSide=side(selection,current,period.startDate,period.endDate,now);
 const previousSide=previous&&period.comparisonStartDate&&period.comparisonEndDate?side(selection,previous,period.comparisonStartDate,period.comparisonEndDate,now):null;
 const dashboard=(keys:string[])=>{
  const total=(s:Side|null)=>s?sum(keys.map(k=>s.total.get(k)!)):{orders:null,revenue:null};
  const chart=(s:Side|null)=>s?s.days.map(d=>{const v=sum(keys.map(k=>d.byOutlet.get(k)!));return {day:d.day,ordersCount:v.orders,revenue:v.revenue};}):[];
  return {startDate:period.startDate,endDate:period.endDate,comparisonStartDate:period.comparisonStartDate,comparisonEndDate:period.comparisonEndDate,
   salesInsights:{mainInsights:insights(total(currentSide)),mainInsightsPrevious:insights(total(previousSide)),charts:chart(currentSide),chartsPrevious:chart(previousSide)},
   // Empty, not copied from another moment: these cannot be rebuilt from daily orders and revenue.
   customerInsights:{customerBaseInsights:{},customerBaseInsightsPrevious:{}},operationInsights:{mainInsights:{},mainInsightsPrevious:{}}};
 };
 const brands=new Map(Object.values(noonScope).map(s=>[s.restaurantId,s.brand]));
 return [
  ...[...brands].map(([restaurantId,brand])=>({brand,restaurantId,scope:'BRAND',outletCode:null,storeName:brand,dashboard:dashboard(noonRoster.filter(r=>r[0]===restaurantId).map(r=>r.join(';'))),items:[]})),
  ...Object.entries(noonScope).map(([outletCode,e])=>({brand:e.brand,restaurantId:e.restaurantId,scope:'STORE',outletCode,storeName:`${e.brand} — ${e.location}`,dashboard:dashboard([e.restaurantId+';'+outletCode]),items:[]}))
 ];
}

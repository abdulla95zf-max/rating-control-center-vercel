import {noonScope} from './noon-ratings.ts';

/** Noon's portal shows a day as zeros until it has processed it. 09:30 Dubai on the following day is a
 * provisional cutoff, not a guarantee that the source is final. */
export const NOON_READY_MINUTES=570;
/** Earliest acceptable observation of a completed Dubai report date (UTC+4, no daylight saving). */
export const noonReadyAt=(date:string)=>Date.parse(date+'T00:00:00+04:00')+86_400_000+NOON_READY_MINUTES*60_000;

export type NoonReportFacts={restaurantId:unknown;scope:unknown;outletCode:unknown;from:unknown;to:unknown;orders:unknown;sales:unknown;dayPoints?:unknown};
export type NoonPeriodFacts={periodFrom:unknown;periodTo:unknown;observedAt:number;reports:NoonReportFacts[]};
export type NoonPeriodState='VALID'|'SCOPE_MISMATCH'|'INCOMPLETE'|'TOO_EARLY'|'UNCONFIRMED_ZERO';

/** One row per saved report, projected from a noon_performance_snapshots payload `p`. `day` is an SQL text
 * expression; when given, each row also carries that date's chart points. */
export const noonReportProjection=(p:string,day?:string)=>`(SELECT jsonb_agg(jsonb_build_object(${day?`'dayPoints',(SELECT jsonb_agg(jsonb_build_object('orders',c->'ordersCount','sales',c->'revenue')) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(x->'dashboard'->'salesInsights'->'charts')='array' THEN x->'dashboard'->'salesInsights'->'charts' ELSE '[]'::jsonb END) c WHERE c->>'day'=${day}),`:''}'restaurantId',x->'restaurantId','scope',x->'scope','outletCode',x->'outletCode','from',x->'dashboard'->'startDate','to',x->'dashboard'->'endDate','orders',x->'dashboard'->'salesInsights'->'mainInsights'->'ordersCount','sales',x->'dashboard'->'salesInsights'->'mainInsights'->'revenue')) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${p}->'reports')='array' THEN ${p}->'reports' ELSE '[]'::jsonb END) x)`;

const dubaiDate=(value:number)=>new Date(value+4*3_600_000).toISOString().slice(0,10);
const previous=(date:string)=>new Date(Date.parse(date+'T00:00:00Z')-86_400_000).toISOString().slice(0,10);
/** The day Noon may not have processed when a snapshot was observed, as SQL over its observed_at. */
export const noonObservedYesterday=(observedAt:string)=>`to_char((${observedAt} AT TIME ZONE 'UTC')+interval '4 hours'-interval '1 day','YYYY-MM-DD')`;
/** The collector's rule for one day: every outlet has one consistent point and at least one has orders. */
function dayConfirmed(stores:NoonReportFacts[]):boolean{
 let some=false;
 for(const r of stores){
  if(!Array.isArray(r.dayPoints)||r.dayPoints.length!==1)return false;
  const {orders,sales}=r.dayPoints[0] as {orders:unknown;sales:unknown};
  if(!Number.isSafeInteger(orders)||(orders as number)<0||typeof sales!=='number'||!Number.isFinite(sales)||sales<0||(orders===0&&sales>0))return false;
  if((orders as number)>0)some=true;
 }
 return some;
}

const restaurants=()=>new Set(Object.values(noonScope).map(s=>s.restaurantId));

/** Exactly the configured account: one aggregate per restaurant and every outlet once, under its restaurant. */
function exactScope(reports:NoonReportFacts[]):boolean{
 const brands=restaurants(),outlets=Object.keys(noonScope),seen=new Set<string>();
 if(reports.length!==brands.size+outlets.length)return false;
 for(const r of reports){
  const id=String(r.restaurantId),store=r.scope==='STORE';
  if(store){if(typeof r.outletCode!=='string'||noonScope[r.outletCode]?.restaurantId!==id)return false;}
  else if(r.scope!=='BRAND'||r.outletCode!==null||!brands.has(id))return false;
  const key=store?String(r.outletCode):'BRAND;'+id;
  if(seen.has(key))return false;
  seen.add(key);
 }
 return true;
}

/**
 * Whether one saved snapshot is trustworthy evidence for exactly the requested period at `now`.
 * A period containing completed days must have been observed after its last completed day was ready; only
 * then can "every store is zero" be told apart from unprocessed data, and even then it stays unconfirmed.
 * A period holding only today has no readiness rule: zeros are legitimate early in the day.
 */
export function noonPeriodState(facts:NoonPeriodFacts,from:string,to:string,today:string):NoonPeriodState{
 if(!exactScope(facts.reports))return 'SCOPE_MISMATCH';
 if(facts.periodFrom!==from||facts.periodTo!==to||facts.reports.some(r=>r.from!==from||r.to!==to))return 'INCOMPLETE';
 const stores=facts.reports.filter(r=>r.scope==='STORE');
 if(!facts.reports.every(r=>Number.isSafeInteger(r.orders)&&(r.orders as number)>=0&&typeof r.sales==='number'&&Number.isFinite(r.sales)&&r.sales>=0))return 'INCOMPLETE';
 // Sales without orders is contradictory for any period, including today.
 if(stores.some(r=>r.orders===0&&(r.sales as number)>0))return 'UNCONFIRMED_ZERO';
 if(from>=today)return 'VALID';
 const yesterday=previous(today);
 if(!(facts.observedAt>=noonReadyAt(to<yesterday?to:yesterday)))return 'TOO_EARLY';
 // A longer period can total many orders while its newest day is still unprocessed, so that day's chart is checked.
 const observedYesterday=previous(dubaiDate(facts.observedAt));
 if(from!==to&&from<=observedYesterday&&observedYesterday<=to&&!dayConfirmed(stores))return 'UNCONFIRMED_ZERO';
 return stores.some(r=>(r.orders as number)>0)?'VALID':'UNCONFIRMED_ZERO';
}

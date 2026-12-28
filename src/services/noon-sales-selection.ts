/** Reads the newest VALID Noon reports without a fixed revision limit. SELECT only.
 * Candidates are listed from plain columns first; payload projections are read newest first, and only until
 * each need has enough valid rows. */
import {noonReadyAt} from './noon-daily-evidence.ts';
import {datesOf,judgeExact,monthlyFor,needsFallback,newestFirst,resolvePeriod,sound,unavailable,type Metric,type Resolved,type Roster,type Snapshot} from './noon-sales-rules.ts';

export type Query=(text:string,values:unknown[])=>Promise<any[]>;
type Meta={id:string;from:string;to:string;observedAt:number;createdAt:number};
export type Target={key:string;need:number;eligible:(m:Meta)=>boolean;valid:(s:Snapshot)=>boolean};
export type Pick={ids:string[];skipped:string[];state:'FOUND'|'NONE'|'SEARCH_LIMIT_REACHED'};

export const LIST_SQL=`SELECT id::text AS id,period_from::text AS "from",period_to::text AS "to",observed_at,created_at FROM noon_performance_snapshots
WHERE ((period_from=ANY($1::date[]) AND period_to>period_from AND period_to<>period_from+6 AND period_to<(period_from+interval '1 month')::date AND period_to>=$2::date)
 OR (period_from,period_to) IN (SELECT * FROM unnest($3::date[],$4::date[]))) AND observed_at<=$5::timestamptz`;
const PROJECTION=`s.id::text AS id,s.payload->>'observedAt' AS payload_observed_at,s.payload->'period'->>'startDate' AS period_from,s.payload->'period'->>'endDate' AS period_to,
 (SELECT jsonb_agg(jsonb_build_object('restaurantId',x->'restaurantId','scope',x->'scope','outletCode',x->'outletCode','from',x->'dashboard'->'startDate','to',x->'dashboard'->'endDate',
  'orders',x->'dashboard'->'salesInsights'->'mainInsights'->'ordersCount','sales',x->'dashboard'->'salesInsights'->'mainInsights'->'revenue',
  'points',(SELECT coalesce(jsonb_agg(jsonb_build_object('day',c->'day','orders',c->'ordersCount','sales',c->'revenue')),'[]'::jsonb)
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(x->'dashboard'->'salesInsights'->'charts')='array' THEN x->'dashboard'->'salesInsights'->'charts' ELSE '[]'::jsonb END) c
   WHERE c->>'day'=ANY($2::text[]) OR c->>'day'=s.period_to::text)))
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'reports')='array' THEN s.payload->'reports' ELSE '[]'::jsonb END) x) AS reports`;
export const PAYLOAD_SQL=`SELECT ${PROJECTION}
FROM noon_performance_snapshots s WHERE s.id=ANY($1::uuid[])`;
/** The newest saved report of each requested period, listed and projected in one statement. $2 matches PAYLOAD_SQL. */
export const NEWEST_SQL=`SELECT DISTINCT ON (s.period_from,s.period_to) s.period_from::text AS "from",s.period_to::text AS "to",s.observed_at,s.created_at,${PROJECTION}
FROM noon_performance_snapshots s WHERE (s.period_from,s.period_to) IN (SELECT * FROM unnest($1::date[],$3::date[])) AND s.observed_at<=$4::timestamptz
ORDER BY s.period_from,s.period_to,s.observed_at DESC,s.created_at DESC,s.id DESC`;

/** The budget counts invalid rows only, so a large but healthy request is never cut short.
 * Invalid rows are skipped for this read; nothing is deleted or changed. */
export async function pickLatestValid(meta:Meta[],targets:Target[],load:(ids:string[])=>Promise<Snapshot[]>,{maxInvalid=24,loaded=new Map<string,Snapshot>(),invalid=new Set<string>()}={}){
 const lists=targets.map(t=>meta.filter(t.eligible).sort(newestFirst)),verdict=new Map<string,boolean>();
 const valid=(t:Target,m:Meta)=>{const k=t.key+'|'+m.id;let v=verdict.get(k);if(v===undefined){v=t.valid(loaded.get(m.id)!);verdict.set(k,v);if(!v)invalid.add(m.id);}return v;};
 const walk=(t:Target,i:number)=>{const ids:string[]=[],skipped:string[]=[];for(const m of lists[i]!){if(ids.length===t.need||!loaded.has(m.id))break;(valid(t,m)?ids:skipped).push(m.id);}return {ids,skipped,rest:ids.length<t.need?lists[i]!.slice(ids.length+skipped.length):[]};};
 for(let step=1;;step*=2){ // read further back each round, so few round trips even in a bad case
  const state=targets.map(walk),want=new Set<string>();
  state.forEach((s,i)=>{if(s.rest.length&&!(s.skipped.length&&invalid.size>=maxInvalid))for(const m of s.rest.slice(0,(targets[i]!.need-s.ids.length)*step))if(!loaded.has(m.id))want.add(m.id);});
  if(!want.size)return {picks:new Map<string,Pick>(targets.map((t,i)=>[t.key,{ids:state[i]!.ids,skipped:state[i]!.skipped,state:state[i]!.rest.length?'SEARCH_LIMIT_REACHED':state[i]!.ids.length?'FOUND':'NONE'}]))};
  const ids=[...want];for(const s of await load(ids))loaded.set(s.id,s);
  if(ids.some(id=>!loaded.has(id)))throw Error('SNAPSHOT_READ_INCOMPLETE');
 }
}

const name=(from:string,to:string)=>from+'..'+to;
const datesIn=(periods:[string,string][])=>[...new Set(periods.flatMap(p=>datesOf(...p)))].sort();
const metaOf=(r:any):Meta=>({id:r.id,from:r.from,to:r.to,observedAt:+new Date(r.observed_at),createdAt:+new Date(r.created_at)});
const snapshotOf=(meta:Meta,r:any)=>({...meta,payloadObservedAt:Date.parse(r.payload_observed_at),periodFrom:r.period_from,periodTo:r.period_to,reports:r.reports??[]}) as Snapshot;
export async function readNewest(query:Query,periods:[string,string][],now:number):Promise<Snapshot[]>{
 return (await query(NEWEST_SQL,[periods.map(p=>p[0]),datesIn(periods),periods.map(p=>p[1]),new Date(now).toISOString()])).map(r=>snapshotOf(metaOf(r),r));
}
export type Selection={rows:Snapshot[];picks:Map<string,Pick>;requested:Set<string>};
/** periods are completed [from,to] pairs. Reads in stages, and only what is still needed: exact reports, then
 * daily reports of the periods that need a fallback, then monthly charts of the days that need one. */
export async function selectSnapshots(query:Query,periods:[string,string][],roster:Roster,now:number,options:{maxInvalid?:number;newest?:Snapshot[]}={}):Promise<Selection>{
 // The usual case: the newest report of every period answers both metrics, and nothing else is read.
 const newest=options.newest??await readNewest(query,periods,now),requested=new Set(periods.map(p=>name(...p)));
 if(periods.every(p=>!needsFallback(newest,p[0],p[1],roster,now)))return {rows:newest,picks:new Map(),requested};
 const dates=datesIn(periods);
 const exacts=[...new Map([...periods,...dates.map(d=>[d,d] as [string,string])].map(p=>[name(...p),p])).values()],months=[...new Set(dates.map(d=>d.slice(0,8)+'01'))];
 const meta:Meta[]=(await query(LIST_SQL,[months,dates[0],exacts.map(p=>p[0]),exacts.map(p=>p[1]),new Date(now).toISOString()])).map(metaOf);
 const byId=new Map(meta.map(m=>[m.id,m]));
 const load=async(ids:string[])=>(await query(PAYLOAD_SQL,[ids,dates])).map(r=>snapshotOf(byId.get(r.id)!,r));
 const loaded=new Map<string,Snapshot>(newest.map(s=>[s.id,s])),invalid=new Set<string>(),picks=new Map<string,Pick>();
 const pick=async(targets:Target[])=>{const result=await pickLatestValid(meta,targets.filter(t=>!picks.has(t.key)),load,{...options,loaded,invalid});for(const [k,v] of result.picks)picks.set(k,v);};
 // Orders and revenue are searched apart: a report with bad revenue still supplies its orders.
 const exact=([from,to]:[string,string]):Target[]=>(['orders','revenue'] as Metric[]).map(m=>({key:'EXACT '+m+' '+name(from,to),need:1,eligible:x=>x.from===from&&x.to===to&&x.observedAt>=noonReadyAt(to),valid:s=>judgeExact(s,roster,now)[m].state==='AVAILABLE'}));
 const chart=(d:string):Target=>({key:'CHART '+d,need:2,eligible:x=>monthlyFor(x,d)&&x.observedAt>=noonReadyAt(d),valid:s=>sound(s,roster,now)});
 const open=(p:[string,string])=>needsFallback([...loaded.values()],p[0],p[1],roster,now);
 await pick(periods.flatMap(exact));
 const days=[...new Set(periods.filter(open).flatMap(p=>datesOf(...p)))];
 await pick(days.flatMap(d=>exact([d,d])));
 await pick(days.filter(d=>open([d,d])).map(chart));
 return {rows:[...loaded.values()],picks,requested};
}

/** Resolves one selected period. An exhausted budget gives "unavailable", never a partial answer. */
export function resolveSelected(selection:Selection,from:string,to:string,roster:Roster,now:number):Resolved{
 if(!selection.requested.has(name(from,to)))throw Error('SELECTION_DOES_NOT_COVER_PERIOD');
 const keys:string[]=[],exact=(f:string,t:string)=>keys.push('EXACT orders '+name(f,t),'EXACT revenue '+name(f,t)),open=(f:string,t:string)=>needsFallback(selection.rows,f,t,roster,now);
 exact(from,to);
 if(open(from,to))for(const d of datesOf(from,to)){exact(d,d);if(open(d,d))keys.push('CHART '+d);}
 return keys.some(k=>selection.picks.get(k)?.state==='SEARCH_LIMIT_REACHED')?unavailable('SEARCH_LIMIT_REACHED'):resolvePeriod(selection.rows,from,to,roster,now);
}

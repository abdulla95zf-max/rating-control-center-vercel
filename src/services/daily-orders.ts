import {authDatabase} from '../auth.ts';
import {validatedDailySeries,emergencySourceTypes,readEmergencySeries,type EmergencyDatabase} from './order-emergency-reader.ts';
import {calendarDay,dubaiDay,type OrderSeries} from './order-emergency-policy.ts';
import {dailyPdf} from './daily-pdf.ts';
import {branchLabels as labels} from './branch-display.ts';

const platforms=['talabat','keeta','noon','deliveroo'] as const;
const names={talabat:'Talabat',keeta:'Keeta',noon:'Noon',deliveroo:'Deliveroo'};
/** Columns whose saved daily values have no verified readiness rule yet: shown, but never as final. Zero and missing stay distinct. */
export const provisionalColumns:ReadonlySet<number>=new Set([platforms.indexOf('deliveroo')]);
export const yesterday=(now=Date.now())=>calendarDay(dubaiDay(new Date(now)),-1);
type Entry={id:string,brand:string,branch:string,source_type:string|null,source_id:string|null};
export function assemble(date:string,roster:Entry[],series:(Pick<OrderSeries,'key'|'points'>&Partial<Pick<OrderSeries,'lineage'|'error'>>)[],failed:string[]=[]){
 const values=new Map<string,number|null>();
 for(const s of validatedDailySeries(series)){
  const found=s.points.filter(p=>p.date===date),p=found.length===1?found[0]!:null;
  const usable=p?.complete;
  values.set(s.key,usable&&typeof p.orders==='number'&&Number.isSafeInteger(p.orders)&&p.orders>=0?p.orders:null);
 }
 const branches=new Map<string,{record:string,group:string|null,brand:string,branch:string,sources:Map<number,string[]>}>();
 // One record is one physical branch: its approved store names the row for every platform on it.
 const approvedNames=new Map<string,{platforms:Set<string>,name:string}>();
 for(const r of roster){
  const platform=emergencySourceTypes[r.source_type as keyof typeof emergencySourceTypes],name=platform&&r.source_id&&!labels.relocated(platform,r.source_id)?labels.store(platform,r.source_id):null;
  if(name)approvedNames.set(r.id,{platforms:new Set([...approvedNames.get(r.id)?.platforms??[],platform]),name});
 }
 for(const r of roster){
  const platform=emergencySourceTypes[r.source_type as keyof typeof emergencySourceTypes];
  // A branch without any order source has nothing to report and is left out.
  if(!platform||!r.source_id)continue;
  // Another store of the approved store's own platform keeps the saved name, so neither value is suppressed.
  // A relocated store moves alone, by report date: other sources on its old record stay at the old location.
  const shared=approvedNames.get(r.id),approved=labels.store(platform,r.source_id,date)??(shared&&!shared.platforms.has(platform)?shared.name:null),key=r.id+'\0'+(approved??'');
  let b=branches.get(key);
  if(!b)branches.set(key,b={record:r.id,group:null,brand:labels.brand(r.brand),branch:approved??labels.branch(r.branch,r.brand),sources:new Map()});
  b.group??=labels.group(platform,r.source_id,date);
  const i=platforms.indexOf(platform);
  b.sources.set(i,[...b.sources.get(i)??[],platform+':'+r.source_id]);
 }
 // Two records share a row only for one owner-approved branch, never for a matching name alone, and never when
 // one platform has two separate stores there.
 const rows=new Map<string,{brand:string,branch:string,sources:Map<number,string[]>}[]>();
 for(const b of branches.values()){
  const key=b.brand+'\0'+b.branch+'\0'+(b.group??b.record),list=rows.get(key)??[];
  const target=list.find(row=>![...b.sources.keys()].some(i=>row.sources.has(i)));
  if(target)for(const [i,ids] of b.sources)target.sources.set(i,ids);else list.push(b);
  rows.set(key,list);
 }
 return {date,headers:['Brand','Branch','Talabat','Keeta','Noon','Deliveroo','Careem','Smiles'],failed,
  rows:[...rows.values()].flat().sort((a,b)=>a.brand.localeCompare(b.brand)||a.branch.localeCompare(b.branch)).map(r=>({brand:r.brand,branch:r.branch,
   counts:Array.from({length:6},(_,i)=>{const ids=r.sources.get(i);return ids?.length===1?values.get(ids[0]!)??null:null;}),
   provisional:Array.from({length:6},(_,i)=>{const ids=r.sources.get(i);return provisionalColumns.has(i)&&ids?.length===1&&typeof values.get(ids[0]!)==='number';})}))};
}
/** The PDF reports current operations: stores outside them are left out of the roster, never out of saved data. */
export const operatingRoster=(roster:Entry[],date:string)=>roster.filter(r=>{const platform=emergencySourceTypes[r.source_type as keyof typeof emergencySourceTypes];return !platform||!r.source_id||!labels.operating(platform,r.source_id,date);});
/** Saved daily evidence only, read with the same completeness rules as the order monitor. */
export async function dailyOrders(env:NodeJS.ProcessEnv,now=Date.now(),db:EmergencyDatabase=authDatabase()){
 const date=yesterday(now);
 const roster=await db.query({text:`SELECT b.id,b.brand,b.branch_name AS branch,s.source_type,s.source_id
 FROM dashboard_branches b JOIN dashboard_branch_sources s ON s.branch_id=b.id AND s.source_type=ANY($1::text[])
 WHERE b.active ORDER BY b.brand,b.branch_name,b.id LIMIT 2001`,values:[Object.keys(emergencySourceTypes)],query_timeout:4000});
 if(!roster.rows.length||roster.rows.length>2000)throw Error('ROSTER_UNAVAILABLE');
 const {series,sourceErrors}=await readEmergencySeries(db,new Date(now),env,1);
 const errors=platforms.filter(p=>sourceErrors[p]==='DAILY_EVIDENCE_READ_FAILED');
 // A report made entirely of read failures is not worth the day's single delivery.
 if(errors.length&&series.every(s=>!s.points.length))throw Error('SOURCES_UNAVAILABLE');
 return assemble(date,operatingRoster(roster.rows,date),series,errors.map(p=>names[p]));
}
export async function sendDaily(env:NodeJS.ProcessEnv,fetcher:typeof fetch,now=Date.now(),db:EmergencyDatabase=authDatabase()){
 const token=env.TELEGRAM_BOT_TOKEN||'',chat=env.TELEGRAM_CHAT_ID||'';
 if(!/^\d+:[A-Za-z0-9_-]+$/.test(token)||!/^-?\d+$/.test(chat))throw Error('CONFIG');
 const report=await dailyOrders(env,now,db);
 const body=new FormData();
 body.set('chat_id',chat);
 body.set('document',new Blob([new Uint8Array(dailyPdf(report))],{type:'application/pdf'}),'Orders-'+report.date+'.pdf');
 const claim=await db.query({text:'INSERT INTO dashboard_daily_order_delivery(report_date) VALUES ($1) ON CONFLICT DO NOTHING RETURNING report_date',values:[report.date],query_timeout:4000});
 if(!claim.rows.length)return {duplicate:true};
 const result=await fetcher('https://api.telegram.org/bot'+token+'/sendDocument',{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(10000)});
 if(!result.ok||!((await result.json()) as {ok?:boolean}).ok)throw Error('DELIVERY');
 await db.query({text:'UPDATE dashboard_daily_order_delivery SET sent_at=now() WHERE report_date=$1',values:[report.date],query_timeout:4000});
 return {sent:true};
}

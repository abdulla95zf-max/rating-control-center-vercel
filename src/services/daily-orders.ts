import '../../public/branch-labels.js';
import {authDatabase} from '../auth.ts';
import {emergencySourceTypes,readEmergencySeries,type EmergencyDatabase} from './order-emergency-reader.ts';
import {calendarDay,dubaiDay,type OrderSeries} from './order-emergency-policy.ts';
import {dailyPdf} from './daily-pdf.ts';

const platforms=['talabat','keeta','noon','deliveroo'] as const;
const names={talabat:'Talabat',keeta:'Keeta',noon:'Noon',deliveroo:'Deliveroo'};
const labels=(globalThis as unknown as {BranchLabels:{brand(v:string):string;branch(v:string,brand:string):string}}).BranchLabels;
export const yesterday=(now=Date.now())=>calendarDay(dubaiDay(new Date(now)),-1);
type Entry={id:string,brand:string,branch:string,source_type:string|null,source_id:string|null};
export function assemble(date:string,roster:Entry[],series:Pick<OrderSeries,'key'|'points'>[],failed:string[]=[]){
 const values=new Map<string,number|null>();
 // Keeta and Noon save all-zero placeholders until the portal has processed a day.
 // A saved snapshot in which no store shows any order or sale is therefore not evidence of zero.
 const active=new Set<string>(),snapshot=(key:string,revision:string)=>key.slice(0,key.indexOf(':'))+':'+revision;
 for(const s of series)for(const p of s.points)if(p.date===date&&(p.orders!==0||(p.sales??0)!==0))active.add(snapshot(s.key,p.revision));
 // Noon refreshes a finished day at about 09:00 Dubai the next morning; earlier saves hold 0 or a fraction.
 const noonReady=Date.parse(calendarDay(date,1)+'T09:30:00+04:00');
 for(const s of series){
  const found=s.points.filter(p=>p.date===date),p=found.length===1?found[0]!:null;
  const usable=p?.complete&&!(s.key.startsWith('noon:')&&!(Date.parse(p.observedAt)>=noonReady))&&
   !(/^(noon|keeta):/.test(s.key)&&!active.has(snapshot(s.key,p.revision)));
  values.set(s.key,usable&&typeof p.orders==='number'&&Number.isSafeInteger(p.orders)&&p.orders>=0?p.orders:null);
 }
 const branches=new Map<string,{brand:string,branch:string,sources:Map<number,string[]>}>();
 for(const r of roster){
  const platform=emergencySourceTypes[r.source_type as keyof typeof emergencySourceTypes];
  // A branch without any order source has nothing to report and is left out.
  if(!platform||!r.source_id)continue;
  let b=branches.get(r.id);
  if(!b)branches.set(r.id,b={brand:labels.brand(r.brand),branch:labels.branch(r.branch,r.brand),sources:new Map()});
  const i=platforms.indexOf(platform);
  b.sources.set(i,[...b.sources.get(i)??[],platform+':'+r.source_id]);
 }
 // Same approved display name shares a row, unless one platform has two separate stores there.
 const rows=new Map<string,{brand:string,branch:string,sources:Map<number,string[]>}[]>();
 for(const b of branches.values()){
  const key=b.brand+'\0'+b.branch,list=rows.get(key)??[];
  const target=list.find(row=>![...b.sources.keys()].some(i=>row.sources.has(i)));
  if(target)for(const [i,ids] of b.sources)target.sources.set(i,ids);else list.push(b);
  rows.set(key,list);
 }
 return {date,headers:['Brand','Branch','Talabat','Keeta','Noon','Deliveroo','Careem','Smiles'],failed,
  rows:[...rows.values()].flat().sort((a,b)=>a.brand.localeCompare(b.brand)||a.branch.localeCompare(b.branch)).map(r=>({brand:r.brand,branch:r.branch,
   counts:Array.from({length:6},(_,i)=>{const ids=r.sources.get(i);return ids?.length===1?values.get(ids[0]!)??null:null;})}))};
}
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
 return assemble(date,roster.rows,series,errors.map(p=>names[p]));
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

import type {PlatformRead} from './emergency-read.ts';
import {diagnoseOrderEmergency,type EmergencyContext,type EmergencyDiagnosis} from './order-emergency-diagnostics.ts';
import {advanceAlerts,digestDue,dubaiClock,isDrop,validAlertState,validDigest,type AlertEvent,type AlertState,type DigestQueue} from './order-alert-policy.ts';
export const emergencyHistoryDays=35;
export const emergencyPolicy={version:1,baselineDays:7,minAverage:4.5,minDropPercent:80,timezone:'Asia/Dubai',maxReportLagDays:1} as const;
export type EmergencyPlatform='talabat'|'keeta'|'noon'|'deliveroo';
export type EmergencyBranch={key:string;platform:EmergencyPlatform;sourceId:string;branchId:string;brand:string;name:string};
export type DailyOrders={/** Shown as observed, not final (provisional-orders.ts). Alert and baseline rules ignore this label. */provisional?:boolean;date:string;orders:number|null;sales?:number|null;complete:boolean;zeroUnconfirmed?:boolean;/** A zero the source does not confirm. Alerts ignore the day; other readers are unaffected. */pending?:boolean;observedAt:string;revision:string;context?:EmergencyContext};
export type OrderSeries=EmergencyBranch&{lineage:string;loadedFrom?:string;asOf:string|null;points:DailyOrders[];error?:string};
export type OrderIncident={branchId:string;lineage:string;startDate:string;lastConfirmed:string;baselineFrom:string;baselineTo:string;baselineTotal:number;consecutiveDays:number;zeroDays:number;silent?:true};
export type OrderAssessment=EmergencyBranch&{state:'EMERGENCY'|'NORMAL'|'LOW_VOLUME'|'INSUFFICIENT'|'UNKNOWN';reason:string|null;asOf:string|null;expectedDate:string;currentOrders:number|null;baselineAverage:number|null;baselineTotal:number|null;baselineFrom:string|null;baselineTo:string|null;dropPercent:number|null;startDate:string|null;lastConfirmed:string|null;consecutiveDays:number;zeroDays:number;lagDays:number|null};
export type DailyAudit={/** Days with a valid observed value that is not final: neither complete nor missing. Absent in snapshots saved before the label. */provisional?:string[];accountKey:string|null;latestComplete:string|null;from:string;to:string;missing:string[];weeks:{from:string;to:string;orderDays:number;salesDays:number;orders:number|null;sales:number|null}[]};
export type EmergencySnapshot={version:1;checkedAt:string;expectedDate:string;rows:(OrderAssessment&{diagnosis?:EmergencyDiagnosis;audit?:DailyAudit})[];incidents:Record<string,OrderIncident>;sourceErrors:Partial<Record<EmergencyPlatform,string>>;deliverooGuard?:'ENABLED'|'DISABLED';/** Announcement state per source, the transitions of this scan, and items waiting for the 10:30 digest. */alerts?:Record<string,AlertState>;alertEvents?:AlertEvent[];digest?:DigestQueue;digestItems?:AlertEvent[];reads?:Partial<Record<EmergencyPlatform,PlatformRead>>};
export const calendarDay=(date:string,offset:number)=>new Date(Date.parse(date+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
export const dubaiDay=(now:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dubai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
export const validDay=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const count=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0;
const severe=(orders:number,total:number)=>orders*35<=total; // Exact >=80% drop against total/7; no rounded averages.
function pointValid(point:DailyOrders,date:string,now:Date){return point.date===date&&point.complete===true&&count(point.orders)&&typeof point.revision==='string'&&!!point.revision&&Number.isFinite(Date.parse(point.observedAt))&&Date.parse(point.observedAt)>=Date.parse(date+'T20:00:00Z')&&Date.parse(point.observedAt)<=now.getTime()+300000;}
/** Summaries reuse the monitor's already-read daily rows; missing/duplicate/invalid days never become zero. */
export function dailyAudit(series:OrderSeries,now:Date):DailyAudit{
 const to=calendarDay(dubaiDay(now),-1),from=calendarDay(to,-27),days=new Map<string,DailyOrders[]>();
 for(const p of series.points){if(!validDay(p.date)||p.date>to)continue;const values=days.get(p.date)||[];values.push(p);days.set(p.date,values);}
 const read=(date:string)=>{const p=days.get(date);return !series.error&&p?.length===1&&pointValid(p[0]!,date,now)?p[0]!:null;};
 const salesValid=(p:DailyOrders|null)=>!!p&&typeof p.sales==='number'&&Number.isFinite(p.sales)&&p.sales>=0&&(p.orders!==0||p.sales===0);
 const anchor=validDay(series.asOf)&&series.asOf<=to?series.asOf:to;
 const weeks=[3,2,1,0].map(i=>{const end=calendarDay(anchor,-7*i),start=calendarDay(end,-6),points=Array.from({length:7},(_,n)=>read(calendarDay(start,n))),final=points.map(p=>p&&!p.provisional?p:null),orderDays=final.filter(Boolean).length,salesDays=final.filter(salesValid).length;return {from:start,to:end,orderDays,salesDays,orders:orderDays===7?final.reduce((sum,p)=>sum+p!.orders!,0):null,sales:salesDays===7?final.reduce((sum,p)=>sum+p!.sales!,0):null};});
 return {accountKey:series.platform==='keeta'?series.lineage:null,from,to,latestComplete:[...days.keys()].filter(d=>read(d)&&!read(d)!.provisional).sort().at(-1)??null,provisional:Array.from({length:28},(_,n)=>calendarDay(from,n)).filter(d=>read(d)?.provisional),missing:Array.from({length:28},(_,n)=>calendarDay(from,n)).filter(d=>!read(d)),weeks};
}
function incidentValid(value:OrderIncident){return value&&typeof value.branchId==='string'&&typeof value.lineage==='string'&&[value.startDate,value.lastConfirmed,value.baselineFrom,value.baselineTo].every(validDay)&&calendarDay(value.baselineTo,1)===value.startDate&&calendarDay(value.baselineFrom,6)===value.baselineTo&&value.lastConfirmed>=value.startDate&&count(value.baselineTotal)&&value.baselineTotal>=31.5&&count(value.consecutiveDays)&&value.consecutiveDays>0&&count(value.zeroDays)&&value.zeroDays<=value.consecutiveDays;}

export function assessOrderSeries(series:OrderSeries,now:Date,previous?:OrderIncident):{row:OrderAssessment;incident?:OrderIncident}{
 const expectedDate=calendarDay(dubaiDay(now),-1),asOf=series.asOf;
 const base:OrderAssessment={key:series.key,platform:series.platform,sourceId:series.sourceId,branchId:series.branchId,brand:series.brand,name:series.name,state:'UNKNOWN',reason:null,asOf,expectedDate,currentOrders:null,baselineAverage:null,baselineTotal:null,baselineFrom:null,baselineTo:null,dropPercent:null,startDate:null,lastConfirmed:null,consecutiveDays:0,zeroDays:0,lagDays:validDay(asOf)?(Date.parse(expectedDate)-Date.parse(asOf))/86400000:null};
 let open=previous&&incidentValid(previous)&&previous.branchId===series.branchId?{...previous}:undefined;
 const describe=(row:OrderAssessment,incident:OrderIncident|undefined)=>incident?{...row,baselineAverage:incident.baselineTotal/7,baselineTotal:incident.baselineTotal,baselineFrom:incident.baselineFrom,baselineTo:incident.baselineTo,startDate:incident.startDate,lastConfirmed:incident.lastConfirmed,consecutiveDays:incident.consecutiveDays,zeroDays:incident.zeroDays}:row;
 const unknown=(reason:string)=>({row:describe({...base,state:'UNKNOWN',reason},open),...(open?{incident:open}:{})});
 if(series.error)return unknown(series.error);
 if(!validDay(asOf)||asOf>expectedDate||base.lagDays!<0||base.lagDays!>emergencyPolicy.maxReportLagDays)return unknown('REPORT_NOT_CURRENT');
 if(previous&&(!open||previous.lineage!==series.lineage||asOf<previous.lastConfirmed))return unknown('SOURCE_CHANGED_OR_REGRESSED');
 const days=new Map<string,DailyOrders[]>();
 for(const point of series.points){if(!validDay(point.date)||point.date>asOf)continue;const rows=days.get(point.date)||[];rows.push(point);days.set(point.date,rows);}
 const read=(date:string)=>{const matches=days.get(date)||[];return matches.length===1&&!matches[0]!.pending&&pointValid(matches[0]!,date,now)?matches[0]!:null;};
 const latest=read(asOf);if(!latest){
  const current=days.get(asOf);
  return unknown(current?.length===1&&current[0]?.pending?'ZERO_PENDING':current?.length===1&&current[0]?.zeroUnconfirmed?'ALL_ZERO_UNCONFIRMED':'DAY_MISSING_OR_INVALID');
 }
 if(now.getTime()-Date.parse(latest.observedAt)>48*3600000)return unknown('COLLECTION_STALE');
 if(open){
  const dates=Array.from({length:7},(_,i)=>calendarDay(open!.baselineFrom,i)),old=dates.map(read);
  // An aged-out day cannot be rechecked. Keep the original frozen total.
  const from=series.loadedFrom??calendarDay(expectedDate,1-emergencyHistoryDays);
  if((series.platform==='keeta'||series.platform==='noon')&&dates.some((date,i)=>date>=from&&!old[i]))return unknown('BASELINE_UNVERIFIED');
  if(old.every(Boolean)&&old.reduce((n,p)=>n+p!.orders!,0)!==open.baselineTotal)return unknown('BASELINE_REVISED');
 }
 const dates=[...days.keys()].sort();let first=dates[0]??asOf;if(open)first=open.lastConfirmed;
 let final=base;
 for(let date=first;date<=asOf;date=calendarDay(date,1)){
  const p=read(date);if(!p){if(date===asOf)return unknown('DAY_MISSING_OR_INVALID');continue;}
  let closed:OrderIncident|undefined;
  if(open&&!severe(p.orders!,open.baselineTotal)){closed=open;open=undefined;}
  if(!open&&!closed){
   const window=Array.from({length:7},(_,i)=>read(calendarDay(date,i-7)));
   if(window.some(p=>!p)){if(date===asOf)final={...base,state:'INSUFFICIENT',reason:'SEVEN_COMPLETE_BASELINE_DAYS_REQUIRED',currentOrders:p.orders};continue;}
   const total=window.reduce((n,p)=>n+p!.orders!,0);
   if(total<31.5){if(date===asOf)final={...base,state:'LOW_VOLUME',reason:'BASELINE_BELOW_4_5',currentOrders:p.orders,baselineTotal:total,baselineAverage:total/7,baselineFrom:calendarDay(date,-7),baselineTo:calendarDay(date,-1)};continue;}
   if(severe(p.orders!,total))open={branchId:series.branchId,lineage:series.lineage,startDate:date,lastConfirmed:date,baselineFrom:calendarDay(date,-7),baselineTo:calendarDay(date,-1),baselineTotal:total,consecutiveDays:0,zeroDays:0};
   else if(date===asOf)final={...base,state:'NORMAL',reason:null,currentOrders:p.orders,baselineTotal:total,baselineAverage:total/7,baselineFrom:calendarDay(date,-7),baselineTo:calendarDay(date,-1),dropPercent:(1-p.orders!*7/total)*100};
  }
  if(open){
   const same=date===open.lastConfirmed&&open.consecutiveDays>0,contiguous=date===calendarDay(open.lastConfirmed,1);
   open={...open,lastConfirmed:date,consecutiveDays:same?open.consecutiveDays:contiguous?open.consecutiveDays+1:1,zeroDays:p.orders===0?(same?Math.max(1,open.zeroDays):contiguous?open.zeroDays+1:1):0};
   if(date===asOf)final=describe({...base,state:'EMERGENCY',reason:null,currentOrders:p.orders,dropPercent:(1-p.orders!*7/open.baselineTotal)*100},open);
  }else if(closed&&date===asOf)final=describe({...base,state:'NORMAL',reason:'EXITED_EMERGENCY_THRESHOLD',currentOrders:p.orders,dropPercent:(1-p.orders!*7/closed.baselineTotal)*100},closed);
 }
 return {row:final,...(open?{incident:open}:{})};
}

/**
 * Temporary Deliveroo-only guard (DELIVEROO_EMERGENCY_ENABLED). Unless `deliverooEmergency` is exactly true, Deliveroo series are
 * never assessed: no incident is opened, updated or closed, and a previous incident and its row are carried over unchanged.
 * Without such an incident the row is UNKNOWN, never zero and never NORMAL. Default-deny: a caller that omits the option is guarded.
 */
export type EmergencyOptions={deliverooEmergency?:boolean};
function pausedDeliveroo(s:OrderSeries,now:Date,previous?:EmergencySnapshot):{row:EmergencySnapshot['rows'][number];incident?:OrderIncident}{
 const kept=previous?.incidents[s.key],incident=kept&&incidentValid(kept)&&kept.branchId===s.branchId?kept:undefined;
 const old=previous?.rows.find(r=>r.key===s.key&&r.platform==='deliveroo'&&r.branchId===s.branchId),audit=dailyAudit(s,now);
 if(incident&&old)return {row:{...old,audit},incident};
 const expectedDate=calendarDay(dubaiDay(now),-1);
 const row:OrderAssessment={key:s.key,platform:s.platform,sourceId:s.sourceId,branchId:s.branchId,brand:s.brand,name:s.name,state:'UNKNOWN',reason:'DELIVEROO_EMERGENCY_DISABLED',asOf:s.asOf,expectedDate,currentOrders:null,baselineAverage:null,baselineTotal:null,baselineFrom:null,baselineTo:null,dropPercent:null,startDate:null,lastConfirmed:null,consecutiveDays:0,zeroDays:0,lagDays:validDay(s.asOf)?(Date.parse(expectedDate)-Date.parse(s.asOf))/86400000:null};
 return {row:{...row,audit},...(incident?{incident}:{})};
}
/** Days the alert rules may use: valid once, and not a pending zero. */
function alertDays(s:OrderSeries,now:Date){
 const seen=new Set<string>(),twice=new Set<string>(),days=new Map<string,number>();
 for(const p of s.points){if(seen.has(p.date))twice.add(p.date);seen.add(p.date);if(validDay(p.date)&&!p.pending&&p.date<=s.asOf!&&pointValid(p,p.date,now))days.set(p.date,p.orders!);}
 for(const d of twice)days.delete(d);
 return days;
}
/** Keeps the dashboard in step with the announced incident: a repeated drop is urgent, a partial return is not yet a recovery. */
function withAlert(row:OrderAssessment,state:AlertState|undefined):OrderAssessment{
 const open=state?.open;if(!open||row.asOf!==state.done||row.currentOrders===null||!['EMERGENCY','NORMAL','LOW_VOLUME','INSUFFICIENT'].includes(row.state))return row;
 const low=severe(row.currentOrders,open.total);
 if(row.state==='EMERGENCY'&&!low)return row; // still urgent against its own baseline
 return {...row,state:low?'EMERGENCY':'NORMAL',reason:low?null:'EXITED_EMERGENCY_THRESHOLD',baselineAverage:open.total/7,baselineTotal:open.total,baselineFrom:open.from,baselineTo:calendarDay(open.from,6),dropPercent:(1-row.currentOrders*7/open.total)*100,startDate:open.start,lastConfirmed:open.last,consecutiveDays:open.days,zeroDays:open.zeroDays};
}
export function evaluateEmergencySnapshot(series:OrderSeries[],now:Date,previous?:EmergencySnapshot,sourceErrors:EmergencySnapshot['sourceErrors']={},reads?:EmergencySnapshot['reads'],options:EmergencyOptions={}):EmergencySnapshot{
 if(series.length>500||new Set(series.map(s=>s.key)).size!==series.length)throw Error('EMERGENCY_SCOPE_INVALID');
 const enabled=options.deliverooEmergency===true,rows:EmergencySnapshot['rows']=[],incidents:Record<string,OrderIncident>={};
 const alerts:Record<string,AlertState>={},events:AlertEvent[]=[],yesterday=calendarDay(dubaiDay(now),-1);
 // A source missing from this scan (branch switched off, evidence unavailable) keeps its state, so its past is not announced as new later.
 for(const [key,state] of Object.entries(previous?.alerts??{}))if(validAlertState(state)&&(!state.done||state.done>=calendarDay(yesterday,-emergencyHistoryDays)))alerts[key]=state;
 for(const s of series){
  if(s.platform==='deliveroo'&&!enabled){const paused=pausedDeliveroo(s,now,previous);rows.push(paused.row);if(paused.incident)incidents[s.key]=paused.incident;continue;}
  const result=assessOrderSeries(s,now,previous?.incidents[s.key]);
  if(!s.error&&validDay(s.asOf)&&s.asOf<=yesterday&&s.asOf>=calendarDay(yesterday,-emergencyPolicy.maxReportLagDays)){
   const known=alerts[s.key],same=known?.branchId===s.branchId&&known.lineage===s.lineage,prior=previous?.incidents[s.key];
   // Without saved alert state for this source (first scan after release, new or late source) or with a changed source, history is not news.
   const moved=advanceAlerts(s,alertDays(s,now),now,same?known:undefined,{quiet:!same,announced:!!prior&&!known&&!prior.silent,silent:s.platform==='deliveroo'&&previous?.deliverooGuard!=='ENABLED'});
   alerts[s.key]=moved.state;events.push(...moved.events);
  }
  result.row=withAlert(result.row,alerts[s.key]?.branchId===s.branchId?alerts[s.key]:undefined);
  const diagnosis=diagnoseOrderEmergency(result.row,s.points.filter(p=>pointValid(p,p.date,now)));rows.push({...result.row,audit:dailyAudit(s,now),...(diagnosis?{diagnosis}:{})});
  if(!result.incident)continue;
  // First scan after the guard was off (or never on): a Deliveroo incident that is new to the snapshot comes from replaying saved
  // history, not from a transition this monitor observed. It stays visible but silent: no OPEN and no EXIT message.
  const prior=previous?.incidents[s.key],replayed=s.platform==='deliveroo'&&previous?.deliverooGuard!=='ENABLED'&&(!prior||prior.startDate!==result.incident.startDate);
  incidents[s.key]=replayed?{...result.incident,silent:true}:result.incident;
 }
 const snapshot:EmergencySnapshot={version:1,checkedAt:now.toISOString(),expectedDate:calendarDay(dubaiDay(now),-1),rows,incidents,sourceErrors,deliverooGuard:enabled?'ENABLED':'DISABLED',...(reads?{reads}:{}),alerts,alertEvents:events.filter(e=>e.channel==='ALERT')};
 const waiting=validDigest(previous?.digest)?previous.digest:{last:null,items:[]},items=[...waiting.items,...events.filter(e=>e.channel==='DIGEST')].slice(-1000);
 const unnamed=(Array.isArray(waiting.unnamed)?waiting.unnamed:[]).filter(key=>alerts[key]?.open);
 snapshot.digest={last:waiting.last,items,...(unnamed.length?{unnamed}:{})};
 if(digestDue(waiting,now)){
  // At most one digest a day, and only with a drop to report. Recoveries alone wait for the next one.
  const send=items.some(isDrop);snapshot.digest={...snapshot.digest,last:dubaiClock(now).day,items:send?[]:items};if(send)snapshot.digestItems=items;
 }
 // Optional audit must never displace the established emergency snapshot byte budget.
 if(Buffer.byteLength(JSON.stringify(snapshot))>500000)for(const row of rows)delete row.audit;
 return snapshot;
}

export function validEmergencySnapshot(value:any):value is EmergencySnapshot{
 if(!value||value.version!==1||!Number.isFinite(Date.parse(value.checkedAt))||!validDay(value.expectedDate)||!Array.isArray(value.rows)||value.rows.length>500||!value.incidents||typeof value.incidents!=='object'||Array.isArray(value.incidents)||Object.keys(value.incidents).length>500||!value.sourceErrors||typeof value.sourceErrors!=='object')return false;
 if(Buffer.byteLength(JSON.stringify(value))>500000)return false;
 return value.rows.every((r:any)=>r&&typeof r.key==='string'&&r.key.length<512&&typeof r.branchId==='string'&&typeof r.sourceId==='string'&&typeof r.brand==='string'&&typeof r.name==='string'&&['talabat','keeta','noon','deliveroo'].includes(r.platform)&&['EMERGENCY','NORMAL','LOW_VOLUME','INSUFFICIENT','UNKNOWN'].includes(r.state))&&Object.values(value.incidents).every(v=>incidentValid(v as OrderIncident));
}

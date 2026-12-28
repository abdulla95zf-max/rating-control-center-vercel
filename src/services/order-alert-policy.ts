import {createHash} from 'node:crypto';
import type {EmergencyPlatform,OrderSeries} from './order-emergency-policy.ts';
/**
 * Owner-approved alert rules (2026-12-27, docs/ORDER-EMERGENCIES.md, "Alert rules"). Pure: decides which transitions are announced, and where.
 * Detection itself is unchanged: a drop of at least 80% against seven complete days with a mean of at least 4.5.
 */
export const alertPolicy={version:1,volumeDays:28,minValidDays:14,smallMean:10,regularPercent:90,exitPercent:50,keepDays:7,digestMinutes:10*60+30} as const;
export type AlertChannel='ALERT'|'DIGEST';
export type AlertType='OPEN'|'REDROP'|'EXIT'|'ZERO2'|'CORRECTED';
/** `mean` is null when fewer than 14 of the 28 earlier days are valid: the volume class is unknown and the branch keeps its own message. */
export type AlertIncident={start:string;last:string;from:string;total:number;days:number;zeroDays:number;channel:AlertChannel;mean:number|null;silent?:true;history?:{total:number;replacedAt:string}[]};
type Core={done?:string;orders?:number;open?:AlertIncident;kept?:AlertIncident&{until:string};zero?:{first:string;last:string;count:number;sent?:true}};
export type AlertState=Core&{branchId:string;lineage:string;before?:Core;seen:string[]};
export type AlertEvent={id:string;type:AlertType;channel:AlertChannel;key:string;platform:EmergencyPlatform;name:string;date:string;start:string;orders:number;baseline:number|null;mean:number|null;validDays:number;ended?:string};
/** `unnamed`: sources whose open drop a full digest only counted, without naming them. */
export type DigestQueue={last:string|null;items:AlertEvent[];unnamed?:string[]};

const DAY=86400000,next=(d:string,n:number)=>new Date(Date.parse(d+'T00:00:00Z')+n*DAY).toISOString().slice(0,10);
const severe=(orders:number,total:number)=>orders*35<=total; // >=80% below total/7, exact integers
const back=(orders:number,total:number)=>orders*700>=alertPolicy.exitPercent*total;
export const dubaiClock=(now:Date)=>{const d=new Date(now.getTime()+4*3600000);return {day:d.toISOString().slice(0,10),minutes:d.getUTCHours()*60+d.getUTCMinutes()};};
/** A Keeta zero read from a store card can be an empty card, and one read before 07:00 Dubai can be unprocessed. Neither is a value. */
export function pendingZero(platform:EmergencyPlatform,orders:number|null,evidence:unknown,date:string,observedAt:string){
 return platform==='keeta'&&orders===0&&(evidence==='STORE_ORDER_CARD'||!(Date.parse(observedAt)>=Date.parse(date+'T00:00:00+04:00')+DAY+7*3600000));
}
/** Volume of the 28 calendar days before `date`. The day itself never counts, so a bad day cannot make a branch look small. */
export function volumeBefore(days:ReadonlyMap<string,number>,date:string){
 const v:number[]=[];for(let i=1;i<=alertPolicy.volumeDays;i++){const n=days.get(next(date,-i));if(n!==undefined)v.push(n);}
 const total=v.reduce((a,b)=>a+b,0),known=v.length>=alertPolicy.minValidDays;
 return {validDays:v.length,mean:known?total/v.length:null,small:known&&total<alertPolicy.smallMean*v.length,regular:known&&v.filter(n=>n>0).length*100>=alertPolicy.regularPercent*v.length};
}
const eventId=(key:string,branchId:string,start:string,type:AlertType)=>createHash('sha256').update(JSON.stringify([key,branchId,start,type])).digest('hex');
const copy=<T>(v:T):T=>structuredClone(v);
const core=(s:Core):Core=>copy({...(s.done!==undefined?{done:s.done}:{}),...(s.orders!==undefined?{orders:s.orders}:{}),...(s.open?{open:s.open}:{}),...(s.kept?{kept:s.kept}:{}),...(s.zero?{zero:s.zero}:{})});
export type AdvanceOptions={/** First scan with these rules, or a changed source: finished outages are not announced at all. */quiet?:boolean;/** Nothing replayed in this scan is announced, now or when it ends (Deliveroo guard just enabled). */silent?:boolean;/** An outage already announced by the earlier rules. */announced?:boolean};
/**
 * Processes every newly valid day once. `days` holds valid days only: missing, partial, unconfirmed and pending days are absent,
 * so they are neither zero, nor recovery, nor part of any average. The last processed day is re-evaluated when its value changes
 * or when a missing day before it arrives late.
 */
export function advanceAlerts(series:Pick<OrderSeries,'key'|'platform'|'branchId'|'name'|'lineage'>,days:ReadonlyMap<string,number>,now:Date,previous:AlertState|undefined,options:AdvanceOptions={}):{state:AlertState;events:AlertEvent[]}{
 let st:Core=previous?core(previous):{},seen=[...previous?.seen??[]],rolled:AlertIncident|undefined,before=previous?.before?copy(previous.before):undefined;
 const dates=[...days.keys()].sort();
 if(previous?.done&&before&&days.get(previous.done)!==undefined){
  const late=dates.some(d=>d>(before!.done??'')&&d<previous.done!)&&before.done!==undefined;
  if(late||days.get(previous.done)!==previous.orders){rolled=previous.open&&copy(previous.open);st=copy(before);}
 }
 const events:AlertEvent[]=[],emit=(type:AlertType,channel:AlertChannel,date:string,start:string,orders:number,total:number|null,mean:number|null,validDays:number)=>{
  events.push({id:eventId(series.key,series.branchId,start,type),type,channel,key:series.key,platform:series.platform,name:series.name.replace(/[\r\n\u0000-\u001f]/g,' ').slice(0,100),date,start,orders,baseline:total===null?null:total/7,mean,validDays});};
 // A revised baseline replaces the frozen one only when all seven reference days are valid. Earlier totals are kept.
 for(const incident of [st.open,st.kept]){
  if(!incident)continue;const window=Array.from({length:7},(_,i)=>days.get(next(incident.from,i)));if(window.some(v=>v===undefined))continue;
  const total=window.reduce<number>((a,b)=>a+b!,0);if(total===incident.total)continue;
  incident.history=[...incident.history??[],{total:incident.total,replacedAt:now.toISOString()}].slice(-5);incident.total=total;
  const last=days.get(incident.last);
  if(incident===st.open&&(total<31.5||last!==undefined&&!severe(last,total))){if(!incident.silent)emit('CORRECTED',incident.channel,incident.last,incident.start,last??0,total,incident.mean,0);delete st.open;}
 }
 for(const date of dates){
  if(st.done!==undefined&&date<=st.done)continue;
  before=core(st);const n=days.get(date)!;st.done=date;st.orders=n;
  if(n===0){
   st.zero=st.zero&&st.zero.last===next(date,-1)?{...st.zero,last:date,count:st.zero.count+1}:{first:date,last:date,count:1};
   if(st.zero.count>=2&&!st.zero.sent){const v=volumeBefore(days,st.zero.first);if(v.small&&v.regular){st.zero.sent=true;emit('ZERO2','ALERT',date,st.zero.first,0,null,v.mean,v.validDays);}}
  }else delete st.zero;
  if(st.open){
   if(severe(n,st.open.total)){const follows=st.open.last===next(date,-1);st.open={...st.open,last:date,days:follows?st.open.days+1:1,zeroDays:n?0:follows?st.open.zeroDays+1:1};}
   else if(back(n,st.open.total)){if(!st.open.silent)emit('EXIT',st.open.channel,date,st.open.start,n,st.open.total,st.open.mean,0);st.kept={...st.open,until:next(date,alertPolicy.keepDays)};delete st.open;}
   continue;
  }
  if(st.kept&&date>st.kept.until)delete st.kept;
  if(st.kept&&severe(n,st.kept.total)){
   const {until:_until,silent:_silent,...kept}=st.kept;st.open={...kept,start:date,last:date,days:1,zeroDays:n?0:1};delete st.kept;emit('REDROP',st.open.channel,date,date,n,st.open.total,st.open.mean,0);continue;
  }
  const window=Array.from({length:7},(_,i)=>days.get(next(date,i-7)));if(window.some(v=>v===undefined))continue;
  const total=window.reduce<number>((a,b)=>a+b!,0);if(total<31.5||!severe(n,total))continue;
  const v=volumeBefore(days,date);delete st.kept;
  st.open={start:date,last:date,from:next(date,-7),total,days:1,zeroDays:n?0:1,channel:v.small?'DIGEST':'ALERT',mean:v.mean};emit('OPEN',st.open.channel,date,date,n,total,v.mean,v.validDays);
 }
 let out=events;
 if(rolled){
  if(st.open&&st.open.start!==rolled.start&&!out.some(e=>e.type==='EXIT'&&e.start===rolled!.start)){
   // The same outage seen from a different first day keeps its announced identity: no second opening message.
   const moved=st.open.start;out=out.filter(e=>!(e.start===moved&&(e.type==='OPEN'||e.type==='REDROP')));st.open={...st.open,start:rolled.start};
  }else if(!st.open&&!rolled.silent&&!out.some(e=>e.type==='EXIT'&&e.start===rolled!.start)&&!out.some(e=>e.type==='CORRECTED'))
   {emit('CORRECTED',rolled.channel,st.done!,rolled.start,st.orders??0,rolled.total,rolled.mean,0);}
 }
 // An outage that began and ended inside one scan is over before anyone could act: digest only.
 for(const e of out)if(e.type==='OPEN'||e.type==='REDROP'){const end=out.find(x=>x.type==='EXIT'&&x.start===e.start);if(end){e.channel='DIGEST';e.ended=end.date;}}
 out=out.filter(e=>!(e.type==='EXIT'&&out.some(x=>x.start===e.start&&x.ended)));
 for(const e of out)if(e.type==='ZERO2'&&!st.zero){e.channel='DIGEST';e.ended=e.date;}
 if(options.quiet)out=out.filter(e=>!e.ended&&(e.type==='ZERO2'||st.open?.start===e.start)&&!(options.announced&&e.type!=='ZERO2'));
 if(options.silent){out=[];if(st.open)st.open.silent=true;if(before?.open)before.open.silent=true;}
 out=out.filter(e=>!seen.includes(e.type+':'+e.start));
 seen=[...seen,...out.map(e=>e.type+':'+e.start)].slice(-16);
 return {state:{...st,branchId:series.branchId,lineage:series.lineage,...(before?{before}:{}),seen},events:out};
}
const day=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v)),count=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>=0;
const validIncident=(v:any)=>v===undefined||!!v&&day(v.start)&&day(v.last)&&day(v.from)&&count(v.total)&&count(v.days)&&count(v.zeroDays)&&['ALERT','DIGEST'].includes(v.channel);
const validCore=(v:any)=>!!v&&typeof v==='object'&&(v.done===undefined||day(v.done))&&(v.orders===undefined||count(v.orders))&&validIncident(v.open)&&validIncident(v.kept)&&(v.kept===undefined||day(v.kept.until))&&(v.zero===undefined||!!v.zero&&day(v.zero.first)&&day(v.zero.last)&&count(v.zero.count));
/** Damaged saved state is ignored for that source instead of stopping the monitor. */
export const validAlertState=(v:any):v is AlertState=>validCore(v)&&typeof v.branchId==='string'&&typeof v.lineage==='string'&&Array.isArray(v.seen)&&v.seen.length<=16&&v.seen.every((s:unknown)=>typeof s==='string')&&(v.before===undefined||validCore(v.before));
export const validDigest=(v:any):v is DigestQueue=>!!v&&(v.last===null||day(v.last))&&Array.isArray(v.items)&&v.items.length<=1000&&v.items.every((e:any)=>e&&typeof e.id==='string'&&typeof e.name==='string'&&day(e.date)&&day(e.start)&&count(e.orders));
/** The first check from 10:30 Dubai that has not yet handled today's digest. */
export const digestDue=(digest:DigestQueue|undefined,now:Date)=>{const t=dubaiClock(now);return t.minutes>=alertPolicy.digestMinutes&&digest?.last!==t.day;};
export const isDrop=(e:AlertEvent)=>e.type==='OPEN'||e.type==='REDROP'||e.type==='ZERO2';

const n1=(v:number|null)=>v===null?'—':v.toFixed(1),titles={talabat:'Talabat',keeta:'Keeta',noon:'Noon',deliveroo:'Deliveroo'};
/** Isolates dates, which right-to-left text would otherwise show as day-month-year. */
const dated=(text:string)=>text.replace(/\d{4}-\d\d-\d\d/g,'\u2066$&\u2069');
const percent=(e:AlertEvent)=>e.baseline?Math.round((1-e.orders/e.baseline)*100):0;
/** Own message, at most 280 characters like every other outbox row. */
export function alertBody(e:AlertEvent){
 const head=(t:string)=>`${t} — ${titles[e.platform]}\n${e.name}\n`,now=`${e.date}: ${e.orders} سفارش | مبنا ${n1(e.baseline)} در روز`;
 const text=e.type==='OPEN'?head('افت اضطراری سفارش')+`${now} | افت ${percent(e)}٪\nشروع ${e.start}. `+(e.mean===null?`حجم معمول شعبه نامعلوم است (${e.validDays} روز معتبر از ۲۸). `:'')+'منو و دسترس‌پذیری بررسی شود؛ علت قطعی نیست.':
  e.type==='REDROP'?head('افت دوباره، کمتر از ۷ روز پس از بازگشت')+`${now} (پیش از افت اول) | افت ${percent(e)}٪\nمنو و دسترس‌پذیری بررسی شود؛ علت قطعی نیست.`:
  e.type==='EXIT'?head('خروج از وضعیت اضطراری')+`${now}. سفارش به دست‌کم ۵۰٪ مبنا رسید؛ بازگشت کامل تأیید نشده.\nشروع افت: ${e.start}`:
  e.type==='ZERO2'?head('دو روز پیاپی بدون سفارش')+`${e.start} تا ${e.date}: صفر تأییدشده | میانگین معمول ${n1(e.mean)} در روز\nباز بودن شعبه و منو بررسی شود؛ علت قطعی نیست.`:
  head('اصلاح داده، افت قبلی دیگر تأیید نمی‌شود')+`${now}\nشروع اعلام‌شده: ${e.start}. نیازی به پیگیری این افت نیست.`;
 return dated(text).slice(0,280);
}
export const digestLimit=3600;
const line=(e:AlertEvent)=>dated(`• ${titles[e.platform]} | ${e.name} | `+(e.type==='EXIT'?`${e.date}: ${e.orders} (مبنا ${n1(e.baseline)})`:e.type==='CORRECTED'?`شروع ${e.start}: با دادهٔ اصلاح‌شده تأیید نشد`:e.type==='ZERO2'?`${e.start} تا ${e.date}: دو روز صفر، پایان‌یافته`:`${e.date}: ${e.orders} (مبنا ${n1(e.baseline)})${e.ended?`، پایان ${e.ended}`:''}`));
/** True when a queued digest already lists this event. An end date learned afterwards does not make it new. */
export const inDigest=(body:string,e:AlertEvent)=>body.includes('\n'+line(e.type==='ZERO2'?e:(({ended:_,...rest})=>rest)(e)));
export function digestBody(day:string,items:readonly AlertEvent[]){
 const groups:[string,AlertEvent[]][]=[['افت تازه',items.filter(e=>e.type==='OPEN'&&!e.ended)],['افت دوباره در ۷ روز',items.filter(e=>e.type==='REDROP'&&!e.ended)],['پایان‌یافته پیش از اولین مشاهده',items.filter(e=>e.ended)],['بازگشت به ۵۰٪ مبنا',items.filter(e=>e.type==='EXIT')],['اصلاح داده',items.filter(e=>e.type==='CORRECTED')]];
 let text=dated(`خلاصهٔ روزانهٔ شعبه‌های کم‌حجم — ${day}`),left=items.length;const foot='\n\nعدد هر خط: سفارش آن روز و میانگین مبنا. علت افت قطعی نیست.';
 for(const [title,list] of groups){
  if(!list.length)continue;let header=`\n\n${title} (${list.length})`;
  for(const e of list){const add=header+'\n'+line(e);if(text.length+add.length+foot.length+60>digestLimit)break;text+=add;header='';left--;}
 }
 return text+(left?`\n\n${left} مورد دیگر در داشبورد.`:'')+foot;
}

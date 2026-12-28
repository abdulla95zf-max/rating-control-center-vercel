import {createHash} from 'node:crypto';
import {authDatabase} from '../auth.ts';
import type {EmergencyDatabase} from './order-emergency-reader.ts';
import type {EmergencySnapshot} from './order-emergency-policy.ts';
import {alertBody,digestBody,dubaiClock,inDigest,isDrop} from './order-alert-policy.ts';
/** Own messages decided by this scan. Deliveroo is announced only from a snapshot evaluated with its guard on. */
export function emergencyEvents(next:EmergencySnapshot){
 return (next.alertEvents??[]).filter(e=>e.platform!=='deliveroo'||next.deliverooGuard==='ENABLED').map(e=>({id:e.id,body:alertBody(e)}));
}
const digestId=(day:string)=>createHash('sha256').update(JSON.stringify(['DIGEST',day])).digest('hex');
/** Body of a row that only marks an identity as already told. It is stored as SENT and never delivered. */
export const rollbackGuard='ROLLBACK_GUARD';
/**
 * The identities the earlier code would use to open each drop these rules have already dealt with (digest, repeated drop,
 * or deliberately quiet), so that a rollback does not announce it again. A drop still waiting for the digest, or cut off
 * its text, is left unmarked: it has not been told, and the earlier code may still announce it.
 */
export function rollbackGuards(next:EmergencySnapshot){
 const ids=new Set<string>(),untold=new Set([...(next.digest?.items??[]).filter(isDrop).map(e=>e.key),...next.digest?.unnamed??[]]);
 for(const r of next.rows){
  const open=next.alerts?.[r.key]?.open;
  if(!open||untold.has(r.key)||r.platform==='deliveroo'&&next.deliverooGuard!=='ENABLED')continue;
  for(const start of new Set([next.incidents[r.key]?.startDate,open.start,r.state==='EMERGENCY'?r.startDate:null]))
   if(start)ids.add(createHash('sha256').update(JSON.stringify([r.key,r.branchId,start,'OPEN'])).digest('hex'));
 }
 return [...ids];
}
export function digestEvent(next:EmergencySnapshot){
 const items=(next.digestItems??[]).filter(e=>e.platform!=='deliveroo'||next.deliverooGuard==='ENABLED');if(!items.length)return null;
 const day=dubaiClock(new Date(next.checkedAt)).day;return {id:digestId(day),body:digestBody(day,items)};
}
/** Durable outbox. A claim commits BEFORE Telegram; ambiguous delivery is never blindly retried. */
async function queueEvents(next:EmergencySnapshot,previous:EmergencySnapshot|undefined,db:EmergencyDatabase){
 const digest=digestEvent(next),events=[...emergencyEvents(next),...(digest?[digest]:[])];
 // A real message replaces a marker of the same identity; any other existing row stays as it is.
 const queued=events.length?await db.query({text:`INSERT INTO dashboard_order_emergency_notifications AS o(id,body) SELECT * FROM unnest($1::text[],$2::text[]) ON CONFLICT(id) DO UPDATE SET body=EXCLUDED.body,status='PENDING',updated_at=now() WHERE o.body=$3 RETURNING id`,values:[events.map(e=>e.id),events.map(e=>e.body),rollbackGuard],query_timeout:4000}):{rows:[]};
 // Today's digest was already queued but the state was not saved afterwards: what was not in it waits for tomorrow instead of being lost.
 if(digest&&!queued.rows.some(r=>r.id===digest.id)){
  const sent=await db.query({text:'SELECT body FROM dashboard_order_emergency_notifications WHERE id=$1',values:[digest.id],query_timeout:4000}),body=String(sent.rows[0]?.body??''),told=new Set((previous?.digest?.items??[]).map(e=>e.id));
  next.digest={...next.digest!,items:next.digestItems!.filter(e=>!told.has(e.id)&&!inDigest(body,e))};
 }
 // Drops a full digest could only count stay unmarked for as long as they are open.
 if(digest&&queued.rows.some(r=>r.id===digest.id)){
  const cut=next.digestItems!.filter(e=>isDrop(e)&&!inDigest(digest.body,e)).map(e=>e.key);
  if(cut.length)next.digest={...next.digest!,unnamed:[...new Set([...next.digest!.unnamed??[],...cut])].slice(-500)};
 }
 // Marking is best effort and runs after the real messages: it must never block them or the saved state.
 const marks=rollbackGuards(next);
 if(marks.length)try{await db.query({text:"INSERT INTO dashboard_order_emergency_notifications(id,body,status) SELECT id,$2,'SENT' FROM unnest($1::text[]) AS id ON CONFLICT(id) DO NOTHING",values:[marks,rollbackGuard],query_timeout:4000});}catch{/* retried by the next scan */}
}
export async function queueEmergencyEvents(next:EmergencySnapshot,previous?:EmergencySnapshot,db:EmergencyDatabase=authDatabase()){
 await db.query({text:`CREATE TABLE IF NOT EXISTS dashboard_order_emergency_notifications(id text PRIMARY KEY,body text NOT NULL,status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','CLAIMED','SENT','UNKNOWN')),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())`,query_timeout:4000});
 await queueEvents(next,previous,db);
}
export async function drainEmergencyEvents(notify:(text:string)=>Promise<void>,db:EmergencyDatabase=authDatabase()):Promise<{sent:number;pending:boolean;uncertain?:boolean}>{
 let sent=0;
 const finish=async(pending:boolean)=>{const r=await db.query({text:"SELECT EXISTS(SELECT 1 FROM dashboard_order_emergency_notifications WHERE status='UNKNOWN' OR status='CLAIMED' AND updated_at<now()-interval '1 minute') AS uncertain",query_timeout:4000});return {sent,pending,uncertain:r.rows[0]?.uncertain===true};};
 for(let i=0;i<1;i++){
  const result=await db.query({text:`UPDATE dashboard_order_emergency_notifications SET status='CLAIMED',updated_at=now() WHERE id IN (WITH waiting AS (SELECT id,body,created_at FROM dashboard_order_emergency_notifications WHERE status='PENDING' ORDER BY created_at,id LIMIT 12 FOR UPDATE SKIP LOCKED),sized AS (SELECT id,row_number() OVER w AS n,sum(length(body)+2) OVER w AS total FROM waiting WINDOW w AS (ORDER BY created_at,id)) SELECT id FROM sized WHERE n=1 OR total<=3800) RETURNING id,body`,query_timeout:4000});
  if(!result.rows.length)return finish(false);
  const ids=result.rows.map(r=>r.id);
  try{await notify('FRB · پایش اضطراری سفارش\n\n'+result.rows.map(r=>r.body).join('\n\n'));}
  catch{await db.query({text:"UPDATE dashboard_order_emergency_notifications SET status='UNKNOWN',updated_at=now() WHERE id=ANY($1::text[])",values:[ids],query_timeout:4000});return finish(true);}
  await db.query({text:"UPDATE dashboard_order_emergency_notifications SET status='SENT',updated_at=now() WHERE id=ANY($1::text[])",values:[ids],query_timeout:4000});sent+=ids.length;
 }
 return finish(true);
}

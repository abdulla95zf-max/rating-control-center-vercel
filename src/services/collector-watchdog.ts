import {timingSafeEqual} from 'node:crypto';
import {authDatabase} from '../auth.ts';
import {fetchLatestRatings, type CloudPlatformResult} from './latest-ratings-proxy.ts';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {emergencyReadBudget,scanOrderEmergencies} from './order-emergency-reader.ts';
import {validEmergencySnapshot,type EmergencySnapshot} from './order-emergency-policy.ts';
import {digestDue} from './order-alert-policy.ts';
import {queueEmergencyEvents,drainEmergencyEvents} from './order-emergency-notifications.ts';

const HOUR=3_600_000;
const PLATFORMS=['talabat','keeta'] as const;
type Platform=typeof PLATFORMS[number];
type Health='OK'|'DELAYED'|'UNKNOWN';
type State={health:Health;lastSuccess:string|null};
type Saved={checkedAt:string;platforms:Partial<Record<Platform,State>>;orderEmergencies?:EmergencySnapshot;emergencyPending?:boolean;emergencyError?:boolean;emergencyDeliveryUncertain?:boolean;healthNotificationPending?:boolean};
type EmergencyHooks={deliverooEnabled?:boolean;scan:(previous:EmergencySnapshot|undefined,now:Date)=>Promise<EmergencySnapshot>;queue:typeof queueEmergencyEvents;drain:typeof drainEmergencyEvents};
export interface WatchdogStore {
  locked<T>(action:(previous:Saved|null,save:(next:Saved)=>Promise<void>)=>Promise<T>):Promise<T|null>;
}
type Observation=Pick<CloudPlatformResult,'platform'|'state'|'syncTimestamp'|'storeCount'>;
export function evaluateWatchdog(observed:Observation[],previous:Saved|null,now:number){
  const platforms={} as Record<Platform,State>,messages:string[]=[];
  for(const platform of PLATFORMS){
    const row=observed.find(r=>r.platform===platform),old=previous?.platforms[platform];
    const stamp=row?.syncTimestamp,ms=stamp?Date.parse(stamp):NaN;
    const valid=row?.state==='SUCCESS'&&row.storeCount>0&&Number.isFinite(ms)&&ms<=now+60_000&&
      (!old?.lastSuccess||ms>=Date.parse(old.lastSuccess));
    const delayHours=platform==='keeta'?26:7;
    const health:Health=!valid?'UNKNOWN':now-ms>delayHours*HOUR?'DELAYED':'OK';
    const lastSuccess=valid?stamp!:old?.lastSuccess??null;
    platforms[platform]={health,lastSuccess};
    const name=platform==='talabat'?'Talabat':'Keeta';
    if(health==='DELAYED'&&old?.health!=='DELAYED')messages.push(`${name}: بیش از ${delayHours} ساعت بدون sync موفق ریتینگ. آخرین sync: ${dubai(lastSuccess)}. این هشدار علت توقف را مشخص نمی‌کند.`);
    if(health==='UNKNOWN'&&old?.health!=='UNKNOWN')messages.push(`${name}: بررسی sync ناموفق است؛ تازگی داده قابل تأیید نیست. این پیام به معنی انقضای session نیست.`);
    if(health==='OK'&&old&&old.health!=='OK')messages.push(`${name}: بررسی رفع شد؛ sync موفق و تازه تأیید شد. آخرین sync: ${dubai(lastSuccess)}.`);
  }
  return {next:{checkedAt:new Date(now).toISOString(),platforms},messages};
}
function dubai(value:string|null){return value?new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dubai',dateStyle:'short',timeStyle:'short'}).format(new Date(value))+' Dubai':'unknown';}

export class PostgresWatchdogStore implements WatchdogStore {
  private readonly getDatabase:typeof authDatabase;
  constructor(getDatabase:typeof authDatabase=authDatabase){this.getDatabase=getDatabase;}
  async locked<T>(action:(previous:Saved|null,save:(next:Saved)=>Promise<void>)=>Promise<T>):Promise<T|null>{
    const db=this.getDatabase(),client=await db.connect();
    try{
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '4000ms'");
      const lease=await client.query('SELECT pg_try_advisory_xact_lock(186534,7312) AS acquired');
      if(lease.rows[0]?.acquired!==true){await client.query('ROLLBACK');return null;}
      await client.query(`CREATE TABLE IF NOT EXISTS dashboard_collector_watchdog(
        id smallint PRIMARY KEY CHECK(id=1),payload jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now())`);
      const result=await client.query('SELECT payload FROM dashboard_collector_watchdog WHERE id=1');
      const previous=result.rows[0]?.payload??null;
      if(previous&&!validSaved(previous))throw Error('WATCHDOG_STATE_INVALID');
      const value=await action(previous,async next=>{await client.query(`INSERT INTO dashboard_collector_watchdog(id,payload)
        VALUES(1,$1::jsonb) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=now()`,[JSON.stringify(next)]);});
      await client.query('COMMIT');return value;
    }catch{await client.query('ROLLBACK').catch(()=>{});throw Error('WATCHDOG_CHECK_FAILED');}
    finally{client.release();}
  }
}
function validSaved(value:any):value is Saved{
  return value&&Number.isFinite(Date.parse(value.checkedAt))&&value.platforms&&PLATFORMS.every(p=>{
    const s=value.platforms[p];return s&&['OK','DELAYED','UNKNOWN'].includes(s.health)&&
      (s.lastSuccess===null||typeof s.lastSuccess==='string'&&Number.isFinite(Date.parse(s.lastSuccess)));
  });
}
export async function runWatchdog(store:WatchdogStore,read:()=>Promise<Observation[]>,notify:(text:string)=>Promise<void>,now:()=>number=Date.now,emergency?:EmergencyHooks){
  return store.locked(async(previous,save)=>{
    const at=now();
    if(previous&&at-Date.parse(previous.checkedAt)>=0&&at-Date.parse(previous.checkedAt)<60_000)return {code:'THROTTLED',alertsSent:false};
    let observed:Observation[]=[];
    try{observed=await read();}catch{/* Unknown must never be reported as delayed or recovered. */}
    const plan=evaluateWatchdog(observed,previous,at),next:Saved={...plan.next,...(previous?.orderEmergencies?{orderEmergencies:previous.orderEmergencies}:{}),emergencyPending:previous?.emergencyPending??false,emergencyError:previous?.emergencyError??false,emergencyDeliveryUncertain:previous?.emergencyDeliveryUncertain??false};
    if(previous?.healthNotificationPending&&!plan.messages.length)plan.messages.push('بررسی قبلیِ سلامت کالکتورها قابل ارسال نبود؛ وضعیت فعلی: '+PLATFORMS.map(p=>p+': '+next.platforms[p]?.health).join(' · '));
    let healthNotifyFailed=false;
    if(plan.messages.length)try{await notify('Rating collector monitor\n\n'+plan.messages.join('\n\n'));}catch(error){
      if(!emergency)throw error;
      healthNotifyFailed=true;
      // Keep health transitions pending for retry without blocking emergency evidence persistence.
      next.platforms=previous?.platforms??{talabat:{health:'UNKNOWN',lastSuccess:null},keeta:{health:'UNKNOWN',lastSuccess:null}};
    }
    next.healthNotificationPending=healthNotifyFailed;
    if(emergency){
      const old=previous?.orderEmergencies;
      if(!old||!validEmergencySnapshot(old)||at-Date.parse(old.checkedAt)>=HOUR||!!old.alerts&&digestDue(old.digest,new Date(at))||old.rows.some(row=>row.state==='EMERGENCY'&&!row.diagnosis&&(row.platform!=='deliveroo'||emergency.deliverooEnabled===true))){
        try{const snapshot=await emergency.scan(validEmergencySnapshot(old)?old:undefined,new Date(at));await emergency.queue(snapshot,validEmergencySnapshot(old)?old:undefined);next.orderEmergencies=snapshot;next.emergencyPending=true;next.emergencyError=false;}
        catch{next.emergencyError=true;}
      }
      if(next.emergencyPending)try{const delivery=await emergency.drain(notify);next.emergencyPending=delivery.pending;next.emergencyDeliveryUncertain=delivery.uncertain??next.emergencyDeliveryUncertain??false;}catch{next.emergencyDeliveryUncertain=true;}
    }
    await save(next);
    return {code:'CHECKED',alertsSent:plan.messages.length>0&&!healthNotifyFailed,checkedAt:next.checkedAt,platforms:next.platforms,...(emergency?{emergencyCheckedAt:next.orderEmergencies?.checkedAt??null,emergencyError:next.emergencyError,healthNotifyFailed,
      // A scan can succeed overall while one platform's evidence could not be read.
      emergencyDegraded:Object.entries(next.orderEmergencies?.sourceErrors??{}).filter(([,code])=>code==='DAILY_EVIDENCE_READ_FAILED').map(([platform])=>platform),
      emergencyReads:next.orderEmergencies?.reads??{}}: {})};
  });
}
export function watchdogAuthorized(header:unknown,secret:unknown){
  if(typeof secret!=='string'||secret.length<32||secret.length>512||/[\r\n]/.test(secret)||typeof header!=='string')return false;
  const expected=Buffer.from('Bearer '+secret),actual=Buffer.from(header);
  return expected.length===actual.length&&timingSafeEqual(expected,actual);
}
async function telegram(text:string,env:NodeJS.ProcessEnv,fetcher:typeof fetch){
  const token=env.TELEGRAM_BOT_TOKEN!,chat=env.TELEGRAM_CHAT_ID!;
  const response=await fetcher(`https://api.telegram.org/bot${token}/sendMessage`,{method:'POST',redirect:'error',
    signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:chat,text})});
  if(!response.ok){await response.body?.cancel();throw Error('WATCHDOG_NOTIFY_FAILED');}
  const data=await response.json();if(data?.ok!==true)throw Error('WATCHDOG_NOTIFY_FAILED');
}
export function createWatchdogHandler(env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch,store:WatchdogStore=new PostgresWatchdogStore()){
  return async(request:IncomingMessage,response:ServerResponse)=>{
    response.setHeader('Cache-Control','no-store, private');response.setHeader('Content-Type','application/json; charset=utf-8');
    const send=(status:number,body:unknown)=>{response.statusCode=status;response.end(JSON.stringify(body));};
    if(request.method!=='POST'){response.setHeader('Allow','POST');return send(405,{error:'METHOD_NOT_ALLOWED'});}
    if(!watchdogAuthorized(request.headers.authorization,env.COLLECTOR_WATCHDOG_SECRET))return send(401,{error:'UNAUTHORIZED'});
    if(env.COLLECTOR_WATCHDOG_ENABLED!=='1')return send(503,{error:'WATCHDOG_DISABLED'});
    if(!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN||'')||!(/^-?\d+$/.test(env.TELEGRAM_CHAT_ID||'')))return send(503,{error:'WATCHDOG_TELEGRAM_NOT_CONFIGURED'});
    const deadline=Date.now()+emergencyReadBudget.invocationMs;
    try{
      // Bound upstream latency below the 30-second function limit, keeping the proxy's validation intact.
      const bounded:typeof fetch=(input,init)=>fetcher(input,{...init,signal:init?.signal?
        AbortSignal.any([init.signal,AbortSignal.timeout(10_000)]):AbortSignal.timeout(10_000)});
      const result=await runWatchdog(store,async()=>{
        const result=await fetchLatestRatings({host:'',port:0,talabatDatabasePath:'',publicDirectory:'',autoRefreshSeconds:60,
          ratingsApiUrl:env.RATINGS_API_URL||'',ratingsApiToken:env.RATINGS_API_TOKEN||''},bounded);
        return result.platforms;
      },text=>telegram(text,env,fetcher),Date.now,env.ORDER_EMERGENCY_ALERTS_ENABLED==='1'?{deliverooEnabled:env.DELIVEROO_EMERGENCY_ENABLED==='true',scan:(old,now)=>scanOrderEmergencies(old,now,authDatabase(),env,{deadline}),queue:queueEmergencyEvents,drain:drainEmergencyEvents}:undefined);
      return send(result?200:202,result??{code:'BUSY',alertsSent:false});
    }catch{return send(503,{error:'WATCHDOG_CHECK_FAILED'});}
  };
}

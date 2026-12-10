import {reportRead,reportKey} from './report-read-cache.ts';
import type {AppConfig} from '../config.ts';
import {validatedBrandCoverage,validatedDatasetCoverage} from './keeta-dataset-coverage.ts';
export const PERFORMANCE_HEADERS:readonly string[]=["Successful Orders", "Gross Sales", "Delivery Sales", "Pickup Sales", "Orders count", "Cancelled Orders", "Online Orders", "Cash Orders", "Delivery Orders", "Pickup Orders", "Pro Orders", "Pro Revenue", "Items count", "Unavailable time duration (Minutes)", "Unavailable Time Duration Rate", "Scheduled Open Time (Minutes)", "Unavailable time reason", "Unavailable Time Duration count", "Orders with Avoidable cancellations", "Avoidable cancellation rate", "Revenue loss from rejections", "Avoidable Cancellation Reason", "Avoidable cancellation count", "Sales loss", "Average preparation time (minutes)", "Orders marked as ready", "Orders marked rate", "Total AWT Duration (Minutes)", "Orders with AWT", "Order with AWT Fee", "Total Fee applied", "Orders in Bucket1: < 5 minutes", "Orders with fees in Bucket1: < 5 minutes", "Orders in Bucket2: >= 5 Mins and < 10 Mins", "Orders with fees in Bucket2: >= 5 Mins and < 10 Mins", "Orders in Bucket3: >= 10 Mins", "Orders with fees in Bucket3: >= 10 Mins", "Total customer complaints received", "Customer Complaint rate", "Customer Complaint Reason", "Customer Complaint Contacts", "Own delivery contacts count", "Vendor delivery contacts counts", "Orders from new customers", "Orders from new customers rate", "Orders from returning customers", "Orders from returning customers rate", "Impressions", "Viewed your menu", "Added items to cart", "Placed an order"];
export class PerformanceError extends Error {readonly status:number;constructor(status:number,message:string){super(message);this.status=status;}}
export function validReportDate(v:unknown):v is string {return typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;}
export function requestDate(raw:string):string|undefined {
 try{const u=new URL(raw,'https://internal.invalid');if([...u.searchParams.keys()].some(k=>k!=='date')||u.searchParams.getAll('date').length>1)throw Error();const d=u.searchParams.get('date');if(d!==null&&!validReportDate(d))throw Error();return d??undefined;}
 catch{throw new PerformanceError(400,'Invalid report date.');}
}
export function requestPerformanceQuery(raw:string):{date?:string;period?:'7d'|'month';dataset?:'tstar'|'keeta'} {
 try{const u=new URL(raw,'https://internal.invalid'),keys=[...u.searchParams.keys()];if(keys.some(k=>!['date','period','dataset'].includes(k))||keys.some(k=>u.searchParams.getAll(k).length>1))throw Error();const date=u.searchParams.get('date')??undefined,period=u.searchParams.get('period')??undefined,dataset=u.searchParams.get('dataset')??undefined;if(date&&!validReportDate(date)||period&&!['7d','month'].includes(period)||dataset&&!['tstar','keeta'].includes(dataset)||dataset&&(date||period)||date&&period)throw Error();return {...(date?{date}:{}),...(period?{period:period as '7d'|'month'}:{}),...(dataset?{dataset:dataset as 'tstar'|'keeta'}:{})};}
 catch{throw new PerformanceError(400,'Invalid Performance request.');}
}
async function loadKeetaPerformance(config:Pick<AppConfig,'ratingsApiUrl'|'ratingsApiToken'>,fetcher:typeof fetch=fetch,compact=false){const token=config.ratingsApiToken;try{if(!token||token.length<32||token.length>512||/\s/.test(token))throw Error();const url=new URL(config.ratingsApiUrl??'');if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/api/ratings/latest'||url.search||url.hash)throw Error();url.pathname='/api/performance/latest';url.search=compact?'?dataset=keeta&view=lens':'?dataset=keeta';const response=await fetcher(url.href,{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(25000)});if(!response.ok||!response.headers.get('content-type')?.includes('application/json'))throw Error();const text=await response.text();if(Buffer.byteLength(text)>4000000||text.includes(token))throw Error();const data=JSON.parse(text);if(data?.ok!==true||data.platform!=='keeta'||!['SUCCESS','EMPTY'].includes(data.state))throw Error();if(data.state==='EMPTY')return data;const snapshot=data.snapshot;if(!snapshot||!validReportDate(snapshot.periodFrom)||!validReportDate(snapshot.periodTo)||!validReportDate(snapshot.comparisonFrom)||!validReportDate(snapshot.comparisonTo)||!Array.isArray(snapshot.shops)||snapshot.shops.length>500||!Array.isArray(snapshot.items)||snapshot.items.length>5000||!snapshot.customers||typeof snapshot.customers!=='object')throw Error();validateKeetaStoreItems(snapshot);keepValidDatasetCoverage(snapshot);return data;}catch{throw new PerformanceError(502,'Keeta Performance is unavailable.');}}
export function projectPerformance(data:any,token:string){
 const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v)&&!v.includes(token);
 const iso=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v)&&Number.isFinite(Date.parse(v));
 if(data?.ok!==true||data.platform!=='talabat'||!['SUCCESS','EMPTY'].includes(data.state)||!validReportDate(data.expectedDate)||
  (data.reportDate!==null&&!validReportDate(data.reportDate))||!Array.isArray(data.availableDates)||data.availableDates.length>90||data.availableDates.some((d:unknown)=>!validReportDate(d))||
  !Array.isArray(data.rows)||data.rows.length>10000||data.scopeCount!==data.rows.length||!Number.isInteger(data.observedCount)||
  !Array.isArray(data.headers)||data.headers.length!==PERFORMANCE_HEADERS.length||data.headers.some((h:unknown,i:number)=>h!==PERFORMANCE_HEADERS[i]))throw Error();
 const ids=new Set<string>();
 const rows=data.rows.map((r:any)=>{
  if(!text(r.storeId,80)||!/^\d+$/.test(r.storeId)||ids.has(r.storeId)||typeof r.present!=='boolean'||(r.storeName!==null&&!text(r.storeName,512))||!r.values||typeof r.values!=='object'||Array.isArray(r.values))throw Error();ids.add(r.storeId);
  const values:Record<string,string|null>={};for(const h of PERFORMANCE_HEADERS){const v=r.values[h];if(v!==null&&!text(v,2048))throw Error();if(!r.present&&v!==null)throw Error();values[h]=v;}
  let coverage:{expectedDays:number;presentDays:number;metricDays:Record<string,number>}|undefined;
  if(r.coverage!==undefined){
   const c=r.coverage,days=(v:unknown)=>Number.isInteger(v)&&Number(v)>=0&&Number(v)<=31;
   if(!data.period||!c||!days(c.expectedDays)||c.expectedDays<1||!days(c.presentDays)||c.presentDays>c.expectedDays||c.presentDays>data.dayCount||r.present!==(c.presentDays>0)||!c.metricDays||typeof c.metricDays!=='object'||Array.isArray(c.metricDays))throw Error();
   const metricDays:Record<string,number>={};
   for(const [key,value]of Object.entries(c.metricDays)){if(!PERFORMANCE_HEADERS.includes(key)||!days(value)||Number(value)>c.presentDays)throw Error();metricDays[key]=Number(value);}
   coverage={expectedDays:c.expectedDays,presentDays:c.presentDays,metricDays};
  }
  return {storeId:r.storeId as string,storeName:r.storeName as string|null,present:r.present as boolean,values,...(coverage?{coverage}:{})};
 });
 if(rows.filter((r:{present:boolean})=>r.present).length!==data.observedCount)throw Error();
 if(data.state==='SUCCESS'&&(!rows.length||!validReportDate(data.reportDate)||!iso(data.requestedAt)||!iso(data.receivedAt)))throw Error();
 if(data.state==='EMPTY'&&(rows.length||data.requestedAt!==null||data.receivedAt!==null))throw Error();
 if(data.period!==undefined&&(!['7d','month'].includes(data.period)||!Number.isInteger(data.dayCount)||data.dayCount<0||data.dayCount>31||
  (data.state==='SUCCESS'?(!validReportDate(data.periodFrom)||!validReportDate(data.periodTo)||data.dayCount<1||data.periodFrom>data.periodTo):data.periodFrom!==null||data.periodTo!==null||data.dayCount!==0)))throw Error();
 let aggregation:Record<string,string>|undefined;
 if(data.aggregation!==undefined){
  if(!data.period||!data.aggregation||typeof data.aggregation!=='object'||Array.isArray(data.aggregation))throw Error();aggregation={};
  for(const [key,value]of Object.entries(data.aggregation)){if(!PERFORMANCE_HEADERS.includes(key)||!['SUM','DAILY_MEAN','ORDER_WEIGHTED'].includes(String(value)))throw Error();aggregation[key]=String(value);}
 }
 return {ok:true,platform:'talabat',state:data.state as 'SUCCESS'|'EMPTY',reportDate:data.reportDate as string|null,expectedDate:data.expectedDate as string,availableDates:[...data.availableDates] as string[],
  requestedAt:data.requestedAt as string|null,receivedAt:data.receivedAt as string|null,scopeCount:rows.length,observedCount:data.observedCount as number,headers:[...PERFORMANCE_HEADERS],rows,
  ...(data.period?{period:data.period as '7d'|'month',periodFrom:data.periodFrom as string|null,periodTo:data.periodTo as string|null,dayCount:data.dayCount as number,...(aggregation?{aggregation}:{})}:{})};
}
async function loadPerformance(config:Pick<AppConfig,'ratingsApiUrl'|'ratingsApiToken'>,date?:string,fetcher:typeof fetch=fetch,period?:'7d'|'month'){
 const token=config.ratingsApiToken;let url:URL;
 try{if(!token||token.length<32||token.length>512||/\s/.test(token))throw Error();url=new URL(config.ratingsApiUrl??'');
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/api/ratings/latest'||url.search||url.hash)throw Error();
  url.pathname='/api/performance/latest';if(date){if(!validReportDate(date)||period)throw Error();url.searchParams.set('date',date);}if(period)url.searchParams.set('period',period);
 }catch{throw new PerformanceError(503,'Performance reports are not configured.');}
 try{
  const response=await fetcher(url.href,{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(25000)});
  if(!response.ok||!response.headers.get('content-type')?.includes('application/json')||!response.body){await response.body?.cancel();throw Error();}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let length=0;
  try{for(;;){const p=await reader.read();if(p.done)break;length+=p.value.length;if(length>2000000){await reader.cancel();throw Error();}chunks.push(p.value);}}finally{reader.releaseLock();}
  const body=projectPerformance(JSON.parse(Buffer.concat(chunks).toString('utf8')),token);
  if(date&&body.reportDate!==date)throw Error();if(period&&body.period!==period)throw Error();return body;
 }catch{throw new PerformanceError(502,'Performance reports are unavailable. Please retry.');}
}

export function projectTstar(data:any,token:string){
 const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v)&&!v.includes(token);if(data?.ok!==true||data.platform!=='talabat'||!['SUCCESS','EMPTY'].includes(data.state)||!Array.isArray(data.rows)||data.rows.length>500||data.scopeCount!==data.rows.length||!Number.isInteger(data.activeCount))throw Error();const ids=new Set<string>();const rows=data.rows.map((r:any)=>{if(!text(r.storeId,16)||!/^\d+$/.test(r.storeId)||ids.has(r.storeId)||(r.storeName!==null&&!text(r.storeName,512))||(r.tier!==null&&!text(r.tier,64))||(r.periodFrom!==null&&!validReportDate(r.periodFrom))||(r.periodTo!==null&&!validReportDate(r.periodTo))||!r.metrics||typeof r.metrics!=='object')throw Error();ids.add(r.storeId);const metrics:Record<string,number|null>={};for(const key of ['avoidableWaitingTime','inaccurateOrders','offlineRate','failRate']){const value=r.metrics[key];if(value!==null&&(typeof value!=='number'||!Number.isFinite(value)))throw Error();metrics[key]=value;}return {storeId:r.storeId,storeName:r.storeName,tier:r.tier,periodFrom:r.periodFrom,periodTo:r.periodTo,metrics};});if(rows.filter((r:{tier:string|null})=>r.tier!==null).length!==data.activeCount)throw Error();return {ok:true,platform:'talabat',state:data.state,observedAt:data.observedAt,receivedAt:data.receivedAt,scopeCount:rows.length,activeCount:data.activeCount,rows};
}
async function loadTstar(config:Pick<AppConfig,'ratingsApiUrl'|'ratingsApiToken'>,fetcher:typeof fetch=fetch){const token=config.ratingsApiToken;try{if(!token||token.length<32||token.length>512||/\s/.test(token))throw Error();const url=new URL(config.ratingsApiUrl??'');if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/api/ratings/latest'||url.search||url.hash)throw Error();url.pathname='/api/performance/latest';url.search='?dataset=tstar';const response=await fetcher(url.href,{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(25000)});if(!response.ok||!response.headers.get('content-type')?.includes('application/json'))throw Error();const text=await response.text();if(Buffer.byteLength(text)>1000000)throw Error();return projectTstar(JSON.parse(text),token);}catch{throw new PerformanceError(502,'Monthly tStar data is unavailable.');}}

/** datasetCoverage is optional metadata: only its validated form is kept, anything else is
 * dropped (read as UNKNOWN) without making the rest of the Keeta report unreadable. */
function keepValidDatasetCoverage(snapshot:any){
 const coverage=validatedDatasetCoverage(snapshot.datasetCoverage,snapshot.shops.map((shop:any)=>shop?.shopId),true);
 if(coverage)snapshot.datasetCoverage=coverage;else delete snapshot.datasetCoverage;
 for(const report of Array.isArray(snapshot.accountReports)?snapshot.accountReports:[]){
  if(!report||typeof report!=='object')continue;
  const brand=validatedBrandCoverage(report.datasetCoverageBrand,true);if(brand)report.datasetCoverageBrand=brand;else delete report.datasetCoverageBrand;
 }
}
function validateKeetaStoreItems(snapshot:any){
 if(snapshot.itemsByShop===undefined)return;
 if(!Array.isArray(snapshot.itemsByShop)||snapshot.itemsByShop.length>500)throw Error();
 const allowed=new Set(snapshot.shops.map((shop:any)=>String(shop.shopId))),seen=new Set<string>();
 for(const store of snapshot.itemsByShop){
  if(!store||typeof store.shopId!=='string'||!/^\d{1,20}$/.test(store.shopId)||!allowed.has(store.shopId)||seen.has(store.shopId)||typeof store.shopName!=='string'||store.shopName.length>512||!Array.isArray(store.items)||store.items.length>5000||store.items.some((row:unknown)=>!row||typeof row!=='object'||Array.isArray(row))||typeof store.complete!=='boolean'||store.total!==null&&(!Number.isSafeInteger(store.total)||store.total<0||store.total>5000)||store.complete&&store.total!==store.items.length)throw Error();
  seen.add(store.shopId);
 }
}

// Raw validated source reports are reused before the existing per-request access filter.
export function fetchPerformance(config:Pick<AppConfig,'ratingsApiUrl'|'ratingsApiToken'>,date?:string,fetcher:typeof fetch=fetch,period?:'7d'|'month'){return reportRead(fetcher,reportKey('talabat-performance',config,date,period),()=>loadPerformance(config,date,fetcher,period),300_000);}
export function fetchKeetaPerformance(config:Pick<AppConfig,'ratingsApiUrl'|'ratingsApiToken'>,fetcher:typeof fetch=fetch,compact=false){return reportRead(fetcher,reportKey('keeta-performance',config,compact),()=>loadKeetaPerformance(config,fetcher,compact),300_000);}
export function fetchTstar(config:Pick<AppConfig,'ratingsApiUrl'|'ratingsApiToken'>,fetcher:typeof fetch=fetch){return reportRead(fetcher,reportKey('tstar',config),()=>loadTstar(config,fetcher),300_000);}

import {confirmKeetaShops} from './keeta-order-evidence.ts';
import {COVERAGE_DATASETS,receivedState,validatedDatasetCoverage,type CoverageDataset} from './keeta-dataset-coverage.ts';
/**
 * Customer or item data a branch had in an EARLIER saved report of the same account and exact period, for cells the
 * newest report did not receive. It keeps its own observation time and is returned beside the report, never inside it:
 * orders, sales, totals and ratios always come from the newest report alone.
 */
export interface EarlierDetail{accountKey:string;shopId:string;dataset:CoverageDataset;observedAt:string;reportObservedAt:string;/** COVERAGE: the earlier report states it was received. LEGACY: it predates that statement; the data itself is complete. */evidence:'COVERAGE'|'LEGACY';/** False when the branch's orders or sales changed since: the two reports describe different totals. */sameOrders:boolean;rows:any[]}
const own=(list:unknown,shopId:string)=>(Array.isArray(list)?list:[]).filter((x:any)=>String(x?.shopId)===shopId);
const totals=(list:unknown,shopId:string)=>{const found=confirmKeetaShops<any>(own(list,shopId));return found.length===1?JSON.stringify([found[0].business?.shop_valid_order_num??null,found[0].business?.shop_income??null]):null;};
export async function readEarlierDetail(selected:{account_key:string;payload:any;observed_at:unknown}[],period:{startDate:string;endDate:string},db:any):Promise<EarlierDetail[]>{
 const newest=new Map<string,{payload:any;at:number}>(),gaps:{accountKey:string;shopId:string;dataset:CoverageDataset}[]=[];
 for(const row of selected){const at=Date.parse(new Date(row.observed_at as any).toISOString()),old=newest.get(row.account_key);if(!old||at>old.at)newest.set(row.account_key,{payload:row.payload,at});}
 for(const [accountKey,{payload}] of newest){
  // Without a coverage statement a gap cannot be told from a confirmed empty answer, so nothing is looked up.
  const coverage=validatedDatasetCoverage(payload?.datasetCoverage,(payload?.shops??[]).map((s:any)=>s?.shopId));
  for(const shop of coverage?.shops??[])for(const dataset of COVERAGE_DATASETS)if(!receivedState(shop[dataset]))gaps.push({accountKey,shopId:shop.shopId,dataset});
 }
 if(!gaps.length)return [];
 let rows:any[]=[];
 // One bounded read, only when a gap exists. The saved report stays readable without it.
 try{rows=(await db.query({text:`SELECT account_key,observed_at,coverage,verified,shops,customers,items FROM (
  SELECT coalesce(to_jsonb(r)->>'account_key','kabab-fareej') AS account_key,r.observed_at,r.payload->'datasetCoverage' AS coverage,r.payload->'coverage'->>'frequencyContextVerified' AS verified,
   (SELECT jsonb_agg(jsonb_build_object('shopId',x->'shopId','business',jsonb_build_object('shop_valid_order_num',x->'business'->'shop_valid_order_num','shop_income',x->'business'->'shop_income'),'orderCard',x->'orderCard')) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload->'shops')='array' THEN r.payload->'shops' ELSE '[]'::jsonb END) x) AS shops,
   (SELECT jsonb_agg(x) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload->'customers'->'byShop')='array' THEN r.payload->'customers'->'byShop' ELSE '[]'::jsonb END) x WHERE x->>'shopId'=ANY($3::text[])) AS customers,
   (SELECT jsonb_agg(x) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload->'itemsByShop')='array' THEN r.payload->'itemsByShop' ELSE '[]'::jsonb END) x WHERE x->>'shopId'=ANY($3::text[])) AS items,
   row_number() OVER (PARTITION BY coalesce(to_jsonb(r)->>'account_key','kabab-fareej') ORDER BY r.observed_at DESC,to_jsonb(r)->>'id' DESC) AS n
  FROM keeta_performance_period_snapshots r WHERE r.period_from=$1 AND r.period_to=$2) saved WHERE n<=6 ORDER BY account_key,n`,values:[period.startDate,period.endDate,[...new Set(gaps.map(g=>g.shopId))]],query_timeout:5000})).rows;}catch{return [];}
 return gaps.flatMap(gap=>{
  const now=newest.get(gap.accountKey)!;
  for(const row of rows){
   const at=Date.parse(new Date(row.observed_at).toISOString());if(row.account_key!==gap.accountKey||!(at<now.at))continue;
   const coverage=validatedDatasetCoverage(row.coverage,(row.shops??[]).map((s:any)=>s?.shopId)),state=coverage?.shops.find(s=>s.shopId===gap.shopId)?.[gap.dataset];
   if(gap.dataset==='frequency'&&row.verified!=='true')continue;
   const found=own(gap.dataset==='items'?row.items:row.customers,gap.shopId);if(found.length!==1)continue;
   const data=gap.dataset==='items'?found[0].items:found[0][gap.dataset],legacy=!coverage&&Array.isArray(data)&&data.length>0&&(gap.dataset!=='items'||found[0].complete===true);
   if(state==='EMPTY')return []; // The last valid answer was "no data": nothing older is revived.
   if(!(state==='AVAILABLE'||legacy)||!Array.isArray(data)||!data.length)continue;
   const before=totals(row.shops,gap.shopId),after=totals(now.payload.shops,gap.shopId);
   return [{...gap,observedAt:new Date(at).toISOString(),reportObservedAt:new Date(now.at).toISOString(),evidence:coverage?'COVERAGE' as const:'LEGACY' as const,sameOrders:before!==null&&before===after,rows:data}];
  }
  return [];
 });
}

import {confirmKeetaShops} from './keeta-order-evidence.ts';
import {aggregateKeetaCoverage} from './keeta-account-merge.ts';
import {COVERAGE_DATASETS,validatedBrandCoverage,validatedDatasetCoverage} from './keeta-dataset-coverage.ts';

/** States only, for the visible branches only: each branch from its own validated row, UNKNOWN
 * without one. Brand states follow the existing brand access rule and never come from branches.
 * Raw datasetCoverage and source reasons are not returned. */
function coverageView(snapshot:any,shops:any[],accountReports:any[],oneAccount:any,brandScopeAvailable:boolean){
 const coverage=validatedDatasetCoverage(snapshot.datasetCoverage,(snapshot.shops??[]).map((s:any)=>s?.shopId),true);
 const brandOf=(value:unknown)=>{const brand=validatedBrandCoverage(value,true);return Object.fromEntries(COVERAGE_DATASETS.map(d=>[d,brand?brand[d].state:'UNKNOWN']));};
 const rows=shops.map((shop:any)=>{const own=coverage?.shops.find(row=>row.shopId===String(shop.shopId));return {shopId:String(shop.shopId),...Object.fromEntries(COVERAGE_DATASETS.map(d=>[d,own?own[d]:'UNKNOWN']))};});
 const brand=oneAccount?brandOf(oneAccount.datasetCoverageBrand):brandScopeAvailable&&!snapshot.accountReports?brandOf(coverage?.brand):null;
 return {version:1,shops:rows,brand,...(snapshot.accountReports?{accountBrands:Object.fromEntries(accountReports.map((a:any)=>[a.accountKey,brandOf(a.datasetCoverageBrand)]))}:{})};
}
const withoutCoverage=(reports:any[])=>reports.map(({datasetCoverageBrand:_,...report})=>report);

/** Counts that are defined per branch, over the visible branches only. A value without a
 * per-branch source is left out; account-wide flags and counts are never carried over. */
function branchCoverage(shops:any[],itemsByShop:any[]|undefined){
 const measured=(key:string)=>shops.every(shop=>Array.isArray(shop[key]))?{[key]:shops.filter(shop=>shop[key].length).length}:{};
 const complete=(shop:any)=>{const found=itemsByShop!.filter(entry=>String(entry.shopId)===String(shop.shopId));return found.length===1&&found[0].complete===true;};
 return {scope:'VISIBLE_BRANCHES',branches:shops.length,...measured('opening'),...measured('ready'),...(Array.isArray(itemsByShop)?{itemStores:shops.filter(complete).length}:{})};
}

/** Filter every branch dataset together; unique brand customers cannot be summed
 * or reconstructed from a subset of stores. */
export function scopeKeetaSnapshot(snapshot:any,allowedIds:ReadonlySet<string>,visibleMissing:ReadonlySet<string>=new Set()){
 const shops=confirmKeetaShops<any>(snapshot.shops.filter((shop:any)=>allowedIds.has(String(shop.shopId))));
 const effectiveIds=new Set(shops.map((shop:any)=>String(shop.shopId)));
 const restricted=shops.length<snapshot.shops.length,completeSnapshot=!restricted&&shops.length>0;
 const accountReports=(snapshot.accountReports??[]).filter((a:any)=>Array.isArray(a.shopIds)&&a.shopIds.length&&a.shopIds.every((id:string)=>effectiveIds.has(String(id))));
 const oneAccount=accountReports.length===1&&accountReports[0].shopIds.length===shops.length?accountReports[0]:null;
 const brandScopeAvailable=Boolean(oneAccount)||completeSnapshot&&!snapshot.accountReports;
 const byShop=(snapshot.customers?.byShop??[]).filter((shop:any)=>effectiveIds.has(String(shop.shopId)));
 const customers=oneAccount?{...oneAccount.customers,byShop}:brandScopeAvailable?{...snapshot.customers,byShop}:{pay:[],frequency:[],conversion:[],byShop};
 const itemsByShop=(snapshot.itemsByShop??[]).filter((shop:any)=>effectiveIds.has(String(shop.shopId)));
 const items=oneAccount?oneAccount.items:brandScopeAvailable?snapshot.items:[];
 // Accounts that hold at least one visible branch.
 const reports:any[]=snapshot.accountReports??[],holders=reports.filter(a=>a.shopIds?.some((id:unknown)=>effectiveIds.has(String(id))));
 const single:unknown[]=!snapshot.accountReports&&snapshot.accountCoverage?.included?.length===1?snapshot.accountCoverage.included:[];
 const accountCoverage=snapshot.accountCoverage&&{completeness:'UNKNOWN',included:snapshot.accountReports?holders.map(a=>a.accountKey):shops.length?single:[],
  missing:(snapshot.accountCoverage.missing??[]).filter((key:string)=>visibleMissing.has(key))};
 const datasetCoverage=coverageView(snapshot,shops,accountReports,oneAccount,brandScopeAvailable);
 const earlier=(snapshot.earlierDetail??[]).filter((row:any)=>effectiveIds.has(String(row.shopId))),earlierDetail=earlier.length?{earlierDetail:earlier}:{};
 if(!restricted){
  const result={...snapshot,shops,customers,coverage:oneAccount?oneAccount.coverage:snapshot.coverage,items,itemsByShop,brandScopeAvailable,coverageView:datasetCoverage,...earlierDetail};
  delete result.datasetCoverage;
  if(snapshot.accountReports)result.accountReports=withoutCoverage(accountReports);
  if(accountCoverage)result.accountCoverage=accountCoverage;
  delete result.missingAccountShops;
  return result;
 }
 // Restricted view: only listed fields, and only metadata whose origin is the visible branches.
 const attributable=snapshot.accountReports?[...effectiveIds].every(id=>holders.some(a=>a.shopIds.map(String).includes(id))):single.length===1;
 const wholeAccounts=attributable&&holders.length>0&&holders.every(a=>accountReports.includes(a));
 const observedAt=!attributable?null:snapshot.accountReports?holders.map(a=>a.observedAt).sort()[0]??null:snapshot.observedAt??null;
 const coverage=wholeAccounts?(holders.length===1?holders[0].coverage:aggregateKeetaCoverage(holders)):branchCoverage(shops,snapshot.itemsByShop);
 const period=Object.fromEntries(['version','platform','period','periodFrom','periodTo','comparisonFrom','comparisonTo'].filter(key=>key in snapshot).map(key=>[key,snapshot[key]]));
 return {...period,observedAt,shops,customers:{pay:customers.pay??[],frequency:customers.frequency??[],conversion:customers.conversion??[],byShop},items,itemsByShop,coverage,brandScopeAvailable,coverageView:datasetCoverage,...earlierDetail,
  ...(snapshot.accountReports?{accountReports:withoutCoverage(accountReports)}:{}),...(accountCoverage?{accountCoverage}:{})} as any;
}

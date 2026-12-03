import {aggregateKeetaCoverage} from './keeta-account-merge.ts';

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
 const shops=snapshot.shops.filter((shop:any)=>allowedIds.has(String(shop.shopId)));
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
 if(!restricted){
  const result={...snapshot,shops,customers,coverage:oneAccount?oneAccount.coverage:snapshot.coverage,items,itemsByShop,brandScopeAvailable};
  if(snapshot.accountReports)result.accountReports=accountReports;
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
 return {...period,observedAt,shops,customers:{pay:customers.pay??[],frequency:customers.frequency??[],conversion:customers.conversion??[],byShop},items,itemsByShop,coverage,brandScopeAvailable,
  ...(snapshot.accountReports?{accountReports}:{}),...(accountCoverage?{accountCoverage}:{})} as any;
}

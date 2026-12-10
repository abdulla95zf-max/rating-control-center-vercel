import {validatedDatasetCoverage,maskFrequency} from './keeta-dataset-coverage.ts';
/** Merge exact matching periods; never add unique-customer or product brand aggregates. */
export function keetaAccountShopName(accountKey:unknown,value:unknown){
 const labels:Record<string,string>={'frb-shawarma':'FRB Shawarma','frb-kabab':'FRB Kabab','taazaa-mumbai':'Taazaa Mumbai','kabab-al-sham':'Kabab Al Sham'};
 const label=labels[String(accountKey)];if(!label||value===undefined||value===null)return value;
 if(typeof value!=='string'||!value.trim()||value.length>1024)throw Error('KEETA_ACCOUNT_NAME_INVALID');
 let branch=value.trim();
 if(branch.toLowerCase().startsWith(label.toLowerCase()))branch=branch.slice(label.length);
 else branch=branch.replace(/^(?:FRB|KS)\s*[-_:–—]\s*/i,'');
 branch=branch.replace(/^\s*[-_:–—,]+\s*/,'').trim();
 return label+(branch?' — '+branch:'');
}
/** Coverage flags of exactly the given account reports; no other account contributes. */
export function aggregateKeetaCoverage(reports:{coverage?:any}[]){
 const all=(key:string)=>reports.every(r=>r.coverage?.[key]===true),sum=(key:string)=>reports.reduce((n,r)=>n+Number(r.coverage?.[key]??0),0);
 return {frequencyContextVerified:all('frequencyContextVerified'),business:all('business'),service:all('service'),opening:sum('opening'),ready:sum('ready'),customers:Math.min(...reports.map(r=>Number(r.coverage?.customers??0))),items:all('items'),itemStores:sum('itemStores')};
}
/** The account's own validated datasetCoverage. Invalid metadata or rows naming another
 * account's shops drop it, so that account reads as UNKNOWN; nothing is reattributed. */
function ownDatasetCoverage(source:any,hideFrequency:unknown){
 const value=validatedDatasetCoverage(source?.datasetCoverage,Array.isArray(source?.shops)?source.shops.map((s:any)=>s?.shopId):[]);
 return value?.brand?(hideFrequency?maskFrequency(value):value):undefined;
}
export function mergeKeetaAccounts(input:{accountKey?:string;payload:any;observedAt:unknown}[]){
 const allowed=['kabab-fareej','frb-shawarma','frb-kabab','taazaa-mumbai','kabab-al-sham'];
 const latest=new Map<string,{accountKey:string;payload:any;observedAt:string}>();
 for(const row of input){
  const accountKey=row.accountKey??'kabab-fareej',source=row.payload,at=new Date(row.observedAt as any).toISOString();
  const hideFrequency=source?.coverage?.frequencyContextVerified!==true&&(source?.customers?.frequency?.length||(source?.customers?.byShop??[]).some((s:any)=>s.frequency?.length));
  const p=source&&{...source,shops:Array.isArray(source.shops)?source.shops.map((s:any)=>({...s,shopName:keetaAccountShopName(accountKey,s.shopName)})):source.shops,
   ...(hideFrequency?{coverage:{...source.coverage,customers:Math.min(Number(source.coverage?.customers??3),2),frequencyContextVerified:false}}:{}),
   customers:source.customers&&{...source.customers,...(hideFrequency&&source.customers.frequency?{frequency:[]}:{}),byShop:(source.customers.byShop??[]).map((s:any)=>({...s,...(hideFrequency&&s.frequency?{frequency:[]}:{}),shopName:keetaAccountShopName(accountKey,s.shopName)}))},
   itemsByShop:(source.itemsByShop??[]).map((s:any)=>({...s,shopName:keetaAccountShopName(accountKey,s.shopName)})),datasetCoverage:ownDatasetCoverage(source,hideFrequency)};
  if(!allowed.includes(accountKey)||!p||!Array.isArray(p.shops)||!Array.isArray(p.items)||!p.customers||!/^\d{4}-\d{2}-\d{2}$/.test(p.periodFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(p.periodTo))throw Error('KEETA_PERFORMANCE_READ_FAILED');
  const old=latest.get(accountKey);
  if(!old||p.periodTo>old.payload.periodTo||p.periodTo===old.payload.periodTo&&at>old.observedAt)latest.set(accountKey,{accountKey,payload:p,observedAt:at});
 }
 const rows=[...latest.values()].sort((a,b)=>b.payload.periodTo.localeCompare(a.payload.periodTo)||b.observedAt.localeCompare(a.observedAt));
 if(!rows.length)return null;
 const first=rows[0]!,same=(p:any)=>['periodFrom','periodTo','comparisonFrom','comparisonTo'].every(k=>p[k]===first.payload[k]);
 const included=rows.filter(r=>same(r.payload)),missing=rows.filter(r=>!same(r.payload)).map(r=>r.accountKey);
 // No authoritative list of expected accounts exists here, so completeness is never claimed.
 // missingAccountShops is internal: scoping uses it for authorization and removes it.
 const accountCoverage={completeness:'UNKNOWN' as const,included:included.map(r=>r.accountKey),missing};
 if(rows.length===1)return {...first.payload,itemsByShop:first.payload.itemsByShop??[],observedAt:first.observedAt,accountCoverage};
 const missingAccountShops=rows.filter(r=>!same(r.payload)).map(r=>({accountKey:r.accountKey,shopIds:r.payload.shops.map((s:any)=>String(s.shopId))}));
 const seen=new Set<string>(),shops:any[]=[],byShop:any[]=[],itemsByShop:any[]=[],accountReports:any[]=[],coverageRows:any[]=[];
 for(const row of included){
  const p=row.payload,ids=p.shops.map((s:any)=>String(s.shopId)),own=new Set(ids);
  if(!ids.length||ids.some((id:string)=>seen.has(id))||new Set(ids).size!==ids.length)throw Error('KEETA_ACCOUNT_SCOPE_CONFLICT');
  ids.forEach((id:string)=>seen.add(id));
  if((p.customers.byShop??[]).some((s:any)=>!own.has(String(s.shopId)))||(p.itemsByShop??[]).some((s:any)=>!own.has(String(s.shopId))))throw Error('KEETA_ACCOUNT_SCOPE_CONFLICT');
  shops.push(...p.shops.map((s:any)=>({...s,accountKey:row.accountKey})));
  byShop.push(...(p.customers.byShop??[]));itemsByShop.push(...(p.itemsByShop??[]));
  accountReports.push({accountKey:row.accountKey,shopIds:ids,observedAt:row.observedAt,customers:{pay:p.customers.pay??[],frequency:p.customers.frequency??[],conversion:p.customers.conversion??[]},items:p.items,coverage:p.coverage??{},...(p.datasetCoverage?{datasetCoverageBrand:p.datasetCoverage.brand}:{})});
  if(p.datasetCoverage)coverageRows.push(...p.datasetCoverage.shops);
 }
 if(shops.length>500)throw Error('KEETA_ACCOUNT_SCOPE_CONFLICT');
 const observedAt=included.map(r=>r.observedAt).sort()[0]!;
 // datasetCoverage is always set here: the first account's own value must not describe the merge.
 return {...first.payload,observedAt,shops,customers:{pay:[],frequency:[],conversion:[],byShop},items:[],itemsByShop,accountReports,datasetCoverage:coverageRows.length?{version:1,shops:coverageRows}:undefined,
  accountCoverage,...(missingAccountShops.length?{missingAccountShops}:{}),coverage:aggregateKeetaCoverage(included.map(r=>r.payload))};
}

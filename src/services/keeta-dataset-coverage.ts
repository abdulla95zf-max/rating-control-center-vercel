/** Keeta datasetCoverage v1: per-branch and per-account brand dataset states written by the collector.
 * Readers validate it against the shops of the same account and drop it when invalid, so old or
 * malformed metadata reads as UNKNOWN. It never makes the rest of the Keeta snapshot unreadable.
 * This file is kept identical in the Talabat read API and in RCC. */
export const COVERAGE_DATASETS=['items','pay','frequency','conversion'] as const;
export const STORED_STATES=['AVAILABLE','EMPTY','INCOMPLETE','SOURCE_REJECTED','RESPONSE_INVALID','PORTAL_NOT_READY','FAILED','NOT_REQUESTED'] as const;
export const REJECTION_REASONS=['NOT_OBJECT','SUCCESS_MISSING','SUCCESS_FALSE','SUCCESS_NOT_BOOLEAN','CODE_MISSING','CODE_NONZERO','CODE_NOT_NUMBER','DATA_MISSING','DATA_NOT_OBJECT','ARRAY_MISSING','ARRAY_NOT_ARRAY'] as const;
export type CoverageDataset=typeof COVERAGE_DATASETS[number];
/** UNKNOWN is produced by readers only (old data, invalid metadata, unverified context). */
export type CoverageState=typeof STORED_STATES[number]|'UNKNOWN';
export type BrandCoverage=Record<CoverageDataset,{state:CoverageState;reasons?:string[]}>;
export type ShopCoverage={shopId:string}&Record<CoverageDataset,CoverageState>&{reasons?:Partial<Record<CoverageDataset,string[]>>};
export interface DatasetCoverage{version:1;shops:ShopCoverage[];brand?:BrandCoverage;}

/** Received from the portal: with data, or confirmed to have none. */
export const receivedState=(state:unknown)=>state==='AVAILABLE'||state==='EMPTY';
const plain=(v:unknown):v is Record<string,unknown>=>Boolean(v)&&typeof v==='object'&&!Array.isArray(v);
const onlyKeys=(v:Record<string,unknown>,keys:readonly string[])=>Object.keys(v).every(k=>keys.includes(k));
const state=(v:unknown,allowUnknown:boolean):CoverageState|undefined=>(STORED_STATES as readonly unknown[]).includes(v)||allowUnknown&&v==='UNKNOWN'?v as CoverageState:undefined;
function reasons(v:unknown){
 if(!Array.isArray(v)||v.length<1||v.length>REJECTION_REASONS.length||new Set(v).size!==v.length||v.some(r=>!(REJECTION_REASONS as readonly unknown[]).includes(r)))return undefined;
 return [...v] as string[];
}
/** A full brand record, or undefined when any part is missing or unknown. */
export function validatedBrandCoverage(value:unknown,allowUnknown=false):BrandCoverage|undefined{
 if(!plain(value)||!onlyKeys(value,COVERAGE_DATASETS))return undefined;
 const out={} as BrandCoverage;
 for(const dataset of COVERAGE_DATASETS){
  const entry=value[dataset];if(!plain(entry)||!onlyKeys(entry,['state','reasons']))return undefined;
  const s=state(entry.state,allowUnknown);if(!s)return undefined;
  if(entry.reasons===undefined)out[dataset]={state:s};else{const r=reasons(entry.reasons);if(!r)return undefined;out[dataset]={state:s,reasons:r};}
 }
 return out;
}
/** Rows must name distinct shops of `shopIds`; brand is optional (a merged report has none at top level). */
export function validatedDatasetCoverage(value:unknown,shopIds:readonly unknown[],allowUnknown=false):DatasetCoverage|undefined{
 try{
  if(!plain(value)||!onlyKeys(value,['version','shops','brand'])||value.version!==1||!Array.isArray(value.shops)||value.shops.length>500)return undefined;
  const allowed=new Set(shopIds.map(String)),seen=new Set<string>(),shops:ShopCoverage[]=[];
  for(const row of value.shops){
   if(!plain(row)||!onlyKeys(row,['shopId',...COVERAGE_DATASETS,'reasons'])||typeof row.shopId!=='string'||!/^\d{1,20}$/.test(row.shopId)||!allowed.has(row.shopId)||seen.has(row.shopId))return undefined;
   seen.add(row.shopId);const out:any={shopId:row.shopId};
   for(const dataset of COVERAGE_DATASETS){const s=state(row[dataset],allowUnknown);if(!s)return undefined;out[dataset]=s;}
   if(row.reasons!==undefined){
    if(!plain(row.reasons)||!onlyKeys(row.reasons,COVERAGE_DATASETS))return undefined;
    const r:Record<string,string[]>={};for(const [dataset,list] of Object.entries(row.reasons)){const valid=reasons(list);if(!valid)return undefined;r[dataset]=valid;}
    out.reasons=r;
   }
   shops.push(out);
  }
  if(value.brand===undefined)return {version:1,shops};
  const brand=validatedBrandCoverage(value.brand,allowUnknown);
  return brand?{version:1,shops,brand}:undefined;
 }catch{return undefined;}
}
/** Frequency was collected without a verified context: its states are not evidence. */
export function maskFrequency(coverage:DatasetCoverage):DatasetCoverage{
 const strip=(r:any)=>{if(!r)return r;const {frequency:_,...rest}=r;return Object.keys(rest).length?rest:undefined;};
 return {version:1,shops:coverage.shops.map(s=>{const {reasons:r,...row}=s,kept=strip(r);return {...row,frequency:'UNKNOWN' as const,...(kept?{reasons:kept}:{})};}),
  ...(coverage.brand?{brand:{...coverage.brand,frequency:{state:'UNKNOWN' as const}}}:{})};
}

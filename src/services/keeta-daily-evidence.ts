/**
 * Settled single-day evidence for one Keeta account. Mirrors the collector's rules
 * (keeta-rating-monitor-cloud src/daily-order-evidence.ts); keep both fixture sets aligned.
 */
export interface KeetaDayShop{id:unknown;orders:unknown;income:unknown}
export interface KeetaDayFacts{periodFrom:unknown;periodTo:unknown;business:boolean;service:boolean;observedAt:string;shops:KeetaDayShop[]}
export const KEETA_READY_HOUR_DUBAI=7;

function number(value:unknown):number|null{
 if(value===null||value===undefined||value==='')return null;
 const text=String(value).trim();
 if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text))return null;
 const n=Number(text.replaceAll(',',''));return Number.isFinite(n)?n:null;
}
function orderCount(shop:KeetaDayShop):number|null{
 const orders=number(shop.orders),income=number(shop.income);
 return orders!==null&&Number.isSafeInteger(orders)&&!(orders===0&&income!==null&&income>0)?orders:null;
}
/**
 * True only for the exact period, the exact account shop set, a numeric count for every shop, at least one
 * positive shop in the same revision, and an observation after the readiness hour of the day after the period.
 */
export function settledKeetaPeriod(facts:KeetaDayFacts|undefined,from:string,to:string,shopIds:readonly string[]):boolean{
 if(!facts||facts.periodFrom!==from||facts.periodTo!==to||!facts.business||!facts.service||!shopIds.length||facts.shops.length!==shopIds.length)return false;
 const ids=new Set(facts.shops.map(s=>String(s.id)));
 if(ids.size!==shopIds.length||!shopIds.every(id=>ids.has(id)))return false;
 const counts=facts.shops.map(orderCount);
 if(!counts.every(n=>n!==null)||!counts.some(n=>n!>0))return false;
 const next=new Date(Date.parse(to+'T00:00:00Z')+86_400_000).toISOString().slice(0,10);
 const observed=Date.parse(facts.observedAt);
 return Number.isFinite(observed)&&observed>=Date.parse(`${next}T${String(KEETA_READY_HOUR_DUBAI).padStart(2,'0')}:00:00+04:00`);
}
export const settledKeetaDay=(facts:KeetaDayFacts|undefined,date:string,shopIds:readonly string[])=>settledKeetaPeriod(facts,date,date,shopIds);

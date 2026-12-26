import {filterRatingFeatures} from '../feature-access.ts';
import {scopeKeetaSnapshot} from './keeta-snapshot-scope.ts';
import type {AuthUser} from '../auth.ts';
import {canAccess} from '../auth.ts';
import {readRegisteredBranchSources,registerBranchSources} from './branch-registry.ts';

// Preserve persisted scope names and branch keys; the UI displays Morwarid.
const rules=[
 ['Taazaa Mumbai',[/^Taazaa\s+Mumbai\b/i]],['FRB Shawarma',[/^FRB\s+Shawarma\b/i]],['FRB Kabab',[/^FRB\s+Kabab\b/i]],
 ['Kabab Al Sham',[/^Kabab\s+Al\s+Sham\b/i]],['Kabab Fareej',[/^Kabab\s+Fareej\b/i,/^KF\s*[-–—]/i]],
 ['Marwareed',[/^(?:Al\s+)?Morwarid(?:\s+Restaurant)?\b/i,/^(?:Al\s+)?Marwareed\b/i]],['Leekh',[/^Al\s+Leekh\s+Emirati\b/i,/^Leekh\b/i]],
 ['Tanoorna Ghyr',[/^TANOORNA\s+GHYR\b/i]],['Kabab Mahaleey',[/^Kabab\s+Mahaleey(?:\s+Restaurant)?\b/i]]
] as const;
const aliases=new Map([['al warqa 1','Al Warqa'],['al warqa','Al Warqa'],['al twar 1','Al Twar'],['twar','Al Twar'],['al hamidiya','Ajman'],['al hamidiya 2','Al Hamidiya 2'],['ajman','Ajman'],['international city','Dragon Mart'],['dragon mart','Dragon Mart'],['al qusais 2','Al Qusais'],['qusais','Al Qusais'],['al kharan','RAK'],['rak','RAK'],['mleha al bdai a suburb','Hay Hoshi'],['al bdai a suburb',"Al Bdai'a Suburb"],['hay hoshi','Hay Hoshi'],['al barsha 2','Al Barsha'],['al barsha','Al Barsha'],['barsha al barsha 2','Al Barsha 2'],['fujairah city center','Fujairah'],['fujairah','Fujairah'],['umm al daman','Umm Al Daman'],['um aldaman','Umm Al Daman']]);
const clean=(value:unknown)=>String(value||'').replace(/\(\s*DH\s+Kitchen\s*\)/ig,'').replace(/\bIndsutrial\b/ig,'Industrial').replace(/\bSubrub\b/ig,'Suburb').replace(/\s*,\s*/g,', ').replace(/\s+/g,' ').replace(/^[-,\s]+|[-,\s]+$/g,'').trim();
const key=(value:unknown)=>clean(value).toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
export function branchIdentity(storeName:unknown){const raw=clean(storeName||'Unknown store'),rule=rules.find(([,patterns])=>patterns.some(pattern=>pattern.test(raw))),brand=rule?.[0]||'Other';let branch=raw;if(rule)for(const pattern of rule[1])branch=branch.replace(pattern,'');branch=clean(branch.replace(/^\s*Al\s*,/i,'').replace(/^\s*[-–—,]+/,''))||'Unknown branch';branch=aliases.get(key(branch))||branch.replace(/\bAl Dhait south\b/i,'Al Dhait South');return {brand,branch,key:`${key(brand)}|${key(branch)}`};}
export function allowedStore(user:AuthUser,storeName:unknown){const identity=branchIdentity(storeName);return canAccess(user,identity.brand,identity.key);}
const registryAccess=(user:AuthUser,record:{id:string;canonicalKey:string;brand:string})=>canAccess(user,record.brand,record.id)||canAccess(user,record.brand,record.canonicalKey);
export async function scopeRatings<T extends {ratings:any[];platforms:any[];storeCount:number}>(data:T,user:AuthUser):Promise<T>{data=filterRatingFeatures(data,user);if((user.role==='admin'||user.role==='portfolio_manager')&&!process.env.DATABASE_URL)return data;const sources=data.ratings.map(row=>({sourceType:`rating:${row.platform}`,sourceId:String(row.storeIdentityKey),storeName:String(row.storeName||'')})),registry=await registerBranchSources(sources);const allowed=(row:any)=>{const record=registry.get(`rating:${row.platform}\0${row.storeIdentityKey}`);return Boolean(record?.active)&&(user.role==='admin'||user.role==='portfolio_manager'||registryAccess(user,record!));},ratings=data.ratings.filter(allowed),platforms=data.platforms.map(platform=>{const rows=platform.ratings.filter(allowed);return {...platform,ratings:rows,storeCount:rows.length};});return {...data,ratings,platforms,storeCount:ratings.length};}
export async function scopePerformance<T extends {rows:any[];scopeCount:number;observedCount?:number;activeCount?:number}>(data:T,user:AuthUser):Promise<T>{if((user.role==='admin'||user.role==='portfolio_manager')&&!process.env.DATABASE_URL)return data;const registry=await registerBranchSources(data.rows.filter(row=>row.storeName).map(row=>({sourceType:'performance:talabat',sourceId:String(row.storeId),storeName:String(row.storeName)})));const rows=data.rows.filter(row=>{const record=registry.get(`performance:talabat\0${row.storeId}`);return Boolean(record?.active)&&(user.role==='admin'||user.role==='portfolio_manager'||registryAccess(user,record!));});return {...data,rows,scopeCount:rows.length,...('observedCount'in data?{observedCount:rows.filter(row=>row.present).length}:{}),...('activeCount'in data?{activeCount:rows.filter(row=>row.tier!==null).length}:{})};}
export async function scopeKeetaPerformance<T extends {state:string;snapshot:any}>(data:T,user:AuthUser):Promise<T>{
 if(data.state!=='SUCCESS'||!data.snapshot)return data;
 const privileged=user.role==='admin'||user.role==='portfolio_manager',missing:{accountKey:string;shopIds:string[]}[]=data.snapshot.missingAccountShops??[];
 // With nothing visible, the caller learns nothing about the saved report: not its period, save time or accounts.
 const respond=(allowedIds:ReadonlySet<string>,visibleMissing:ReadonlySet<string>):T=>{
  const snapshot=scopeKeetaSnapshot(data.snapshot,allowedIds,visibleMissing);
  if(!snapshot.shops.length)return {ok:true,platform:'keeta',state:'EMPTY',snapshot:null} as unknown as T;
  // A narrowed view drops envelope fields too; their origin among the branches is unknown.
  return (snapshot.shops.length<data.snapshot.shops.length?{ok:true,platform:'keeta',state:'SUCCESS',snapshot}:{...data,snapshot}) as T;
 };
 if(privileged&&!process.env.DATABASE_URL)return respond(new Set(data.snapshot.shops.map((shop:any)=>String(shop.shopId))),new Set(missing.map(account=>account.accountKey)));
 const sources=data.snapshot.shops.map((row:any)=>({sourceType:'performance:keeta',sourceId:String(row.shopId),storeName:String(row.shopName||'')})),registry=await registerBranchSources(sources);
 const shops=data.snapshot.shops.filter((row:any)=>{const record=registry.get(`performance:keeta\0${row.shopId}`);return Boolean(record?.active)&&(privileged||registryAccess(user,record!));});
 // Accounts absent from this report are checked against existing registrations only; nothing is registered for them.
 const known=await readRegisteredBranchSources(missing.flatMap(account=>account.shopIds.map(sourceId=>({sourceType:'performance:keeta',sourceId,storeName:''}))));
 const visibleMissing=missing.filter(account=>account.shopIds.some(id=>{const record=known.get(`performance:keeta\0${id}`);return record?record.active&&(privileged||registryAccess(user,record)):privileged;}));
 return respond(new Set(shops.map((shop:any)=>String(shop.shopId))),new Set(visibleMissing.map(account=>account.accountKey)));
}

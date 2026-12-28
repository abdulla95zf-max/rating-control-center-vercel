import {hasFeature,featureCatalog} from './feature-access.ts';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {changePassword,createUser,currentUser,deleteUser,listUsers,login,logout,readJson,requireUser,resetPassword,sameOrigin,setBranchActive,updateUser} from './auth.ts';
import {fetchLatestRatings} from './services/latest-ratings-proxy.ts';
import {registerBranchSources} from './services/branch-registry.ts';
import {branchLabels} from './services/branch-display.ts';

function headers(response:ServerResponse){response.setHeader('Content-Type','application/json; charset=utf-8');response.setHeader('Cache-Control','no-store, private');response.setHeader('X-Content-Type-Options','nosniff');}
function send(response:ServerResponse,status:number,body:unknown){response.statusCode=status;response.end(JSON.stringify(body));}
function publicError(code:string){return ({INVALID_USERNAME:'Username must be 3–80 characters and may include letters, numbers, dot, dash, underscore or @.',INVALID_DISPLAY_NAME:'Enter a display name.',INVALID_PASSWORD:'Password must be 6–128 characters.',INVALID_ROLE:'Select a valid role.',INVALID_SCOPE:'Select access that matches the chosen role.',USERNAME_EXISTS:'This username already exists.',SELF_DISABLE:'You cannot disable your own account.',SELF_DELETE:'You cannot delete your own account.',OWNER_DELETE:'The owner account cannot be deleted.',LAST_ADMIN:'The last active administrator cannot be deleted.',ADMIN_REQUIRED:'Administrator access required.',DELETE_CONFIRMATION_REQUIRED:'Type the exact username to confirm deletion.',USER_NOT_FOUND:'User not found.',OWNER_REQUIRED:'Only the super administrator can change section permissions or manage this account.',ACCOUNT_ACCESS_DENIED:'This account must be managed by the super administrator.',OWNER_ACCESS_FIXED:'The super administrator always has full access.',INVALID_FEATURES:'Choose valid site sections.',INVALID_BRANCH:'Invalid branch request.',BRANCH_NOT_FOUND:'Branch not found.'} as Record<string,string>)[code]||code;}
export function createAuthHandler(route:'session'|'login'|'logout'|'changePassword'|'users'){
 return async(request:IncomingMessage,response:ServerResponse)=>{headers(response);try{
  if(route==='session'){if(request.method!=='GET')return send(response,405,{error:'Method not allowed'});const user=await currentUser(request);return send(response,200,{authenticated:Boolean(user),user});}
  if(request.method!=='POST'&&!(route==='users'&&request.method==='GET')&&!(route==='users'&&request.method==='PATCH')&&!(route==='users'&&request.method==='DELETE'))return send(response,405,{error:'Method not allowed'});
  if(request.method!=='GET'&&!sameOrigin(request))return send(response,403,{error:'Forbidden'});
  if(route==='login'){const user=await login(await readJson(request),response);return user?send(response,200,{ok:true,user}):send(response,401,{error:'Invalid username or password'});}
  const user=await requireUser(request,response);if(!user)return;
  if(route==='logout'){await logout(request,response,user);return send(response,200,{ok:true});}
  if(route==='changePassword'){const body=await readJson(request);return await changePassword(user,body.currentPassword,body.newPassword,response)?send(response,200,{ok:true}):send(response,400,{error:'Password change failed'});}
  if(user.role!=='admin'||!hasFeature(user,'users.manage'))return send(response,403,{error:'Administrator access required'});
  if(request.method==='GET')return send(response,200,{users:await listUsers(user)});
  const body=await readJson(request);
  if(request.method==='DELETE'){await deleteUser(user,String(body.id||''),body.confirmUsername);return send(response,200,{ok:true});}
  if(request.method==='POST'){const id=await createUser(user,body);return send(response,201,{ok:true,id});}
  if(body.branchStatus){await setBranchActive(user,String(body.branchStatus.id||''),body.branchStatus.active,body.branchStatus.reason);return send(response,200,{ok:true});}const id=String(body.id||'');if(body.newPassword){await resetPassword(user,id,body.newPassword);return send(response,200,{ok:true});}await updateUser(user,id,body);return send(response,200,{ok:true});
 }catch(error:any){const code=String(error?.message||'');const status=code==='USERNAME_EXISTS'?409:['OWNER_REQUIRED','OWNER_DELETE','ADMIN_REQUIRED','ACCOUNT_ACCESS_DENIED','OWNER_ACCESS_FIXED'].includes(code)?403:code.startsWith('INVALID_')||['SELF_DISABLE','SELF_DELETE','LAST_ADMIN','DELETE_CONFIRMATION_REQUIRED'].includes(code)?400:['USER_NOT_FOUND','BRANCH_NOT_FOUND'].includes(code)?404:503;return send(response,status,{error:status===503?'Authentication service unavailable':publicError(code)});}};
}

export function createAccessOptionsHandler(env:NodeJS.ProcessEnv=process.env,fetcher:typeof fetch=fetch){
 return async(request:IncomingMessage,response:ServerResponse)=>{headers(response);try{
  if(request.method!=='GET')return send(response,405,{error:'Method not allowed'});
  const user=await requireUser(request,response);if(!user)return;if(user.role!=='admin'||!hasFeature(user,'users.manage'))return send(response,403,{error:'Administrator access required'});
  const result=await fetchLatestRatings({host:'',port:0,talabatDatabasePath:'',publicDirectory:'',autoRefreshSeconds:60,ratingsApiUrl:env.RATINGS_API_URL||'',ratingsApiToken:env.RATINGS_API_TOKEN||''},fetcher);
  const registry=await registerBranchSources(result.ratings.map((row:any)=>({sourceType:`rating:${row.platform}`,sourceId:String(row.storeIdentityKey),storeName:String(row.storeName||'')}))),identities=[...new Map([...registry.values()].map(item=>[item.id,item])).values()];
  // A branch record takes the approved display name unless another store of the same platform is saved on it.
  // A relocated store is named only when it is alone there, with its old name kept visible: access still follows the saved record.
  const names=new Map<string,Set<string|null>>(),moved=new Map<string,string>(),stores=new Map<string,number>();
  for(const row of result.ratings){const record=registry.get(`rating:${row.platform}\0${row.storeIdentityKey}`),key=record?.id+'\0'+row.platform;if(!record)continue;stores.set(record.id,(stores.get(record.id)??0)+1);if(branchLabels.relocated(row.platform,row.storeIdentityKey))moved.set(record.id,`${branchLabels.store(row.platform,row.storeIdentityKey,branchLabels.today())} (formerly ${branchLabels.branch(record.branch,record.brand)})`);names.set(key,(names.get(key)??new Set()).add(branchLabels.store(row.platform,row.storeIdentityKey)));}
  const displayBranch=(id:string)=>{for(const platform of ['talabat','keeta']){const found=[...names.get(id+'\0'+platform)??[]];if(found.length===1&&found[0])return {displayBranch:found[0]};}return moved.has(id)&&stores.get(id)===1?{displayBranch:moved.get(id)}:{};};
  const brands=[...new Set(identities.map(item=>item.brand))].sort((a,b)=>a.localeCompare(b));
  const named=identities.map(item=>({key:item.id,brand:item.brand,branch:item.branch,label:item.displayName,active:item.active,...displayBranch(item.id)}));
  const shown=(item:(typeof named)[number])=>item.brand+'\0'+('displayBranch'in item?item.displayBranch:branchLabels.branch(item.branch,item.brand)),uses=new Map<string,number>();
  for(const item of named)uses.set(shown(item),(uses.get(shown(item))??0)+1);
  const branches=named.map(item=>uses.get(shown(item))!>1?{...item,displayBranch:`${shown(item).split('\0')[1]} (saved as ${item.branch})`}:item).sort((a,b)=>a.label.localeCompare(b.label));
  return send(response,200,{brands,branches,canSetFeatureAccess:user.isOwner,features:user.isOwner?featureCatalog:[]});
 }catch{return send(response,503,{error:'Access options are temporarily unavailable'});}};
}

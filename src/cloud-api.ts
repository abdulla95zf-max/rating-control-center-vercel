import {readDataAudit} from './services/data-audit.ts';
import {hasFeature} from './feature-access.ts';
import {createCoreRatingsHandler} from './core-ratings-api.ts';
import {createCoreWebhookSetupHandler} from './core-webhook-api.ts';
import {createCoreDeliveryHandler} from './services/core-rating-delivery.ts';
import {dailyOrders,sendDaily} from './services/daily-orders.ts';
import {createWatchdogHandler,watchdogAuthorized} from './services/collector-watchdog.ts';
import {createTalabatSchedulerHandler} from './services/talabat-scheduler.ts';
import {createKeetaSchedulerHandler} from './services/keeta-scheduler.ts';
import {createNoonSchedulerHandler} from './services/noon-scheduler.ts';
import {readTalabatReviews} from './services/talabat-reviews.ts';
import {readDeliverooOperations,scopeDeliverooOperations} from './services/deliveroo-operations.ts';
import {createDeliverooSchedulerHandler} from './services/deliveroo-scheduler.ts';
import {readDeliverooHistory} from './services/deliveroo-ratings.ts';
import {readKeetaPeriod} from './services/keeta-periods.ts';
import {validateKeetaPeriod,requestStatus as keetaRequestStatus,enqueueKeetaPerformance} from './services/keeta-performance-requests.ts';
import {fetchLens} from './services/lens.ts';
import {fetchGrowth} from './services/growth.ts';
import {readKeetaHistory} from './services/keeta-rating-history.ts';
import {validateNoonPeriod,requestStatus,enqueueNoonPerformance} from './services/noon-performance-requests.ts';
import {readNoonPerformance,scopeNoonPerformance} from './services/noon-performance.ts';
import {readNoonHistory} from './services/noon-ratings.ts';
import {fetchPerformance,fetchTstar,fetchKeetaPerformance,PerformanceError,requestPerformanceQuery} from './services/performance-proxy.ts';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {RatingsProxyError} from './services/latest-ratings-proxy.ts';
import {beforeDeadline, readDashboardRatings, type RatingsReaders} from './services/dashboard-ratings.ts';
import {fetchActionHistory,fetchPerformanceHistory,fetchRatingHistory,HistoryProxyError} from './services/history-proxy.ts';
import {readJson,sameOrigin,requireUser,type AuthUser} from './auth.ts';
import {scopePerformance,scopeRatings,scopeKeetaPerformance} from './services/branch-identity.ts';
import {registerBranchSources} from './services/branch-registry.ts';
import {readScopedEmergencies} from './services/order-emergency-reader.ts';

/** Cloud-only entry point: never imports local configuration, SQLite or the Windows server. */
export function createCloudHandler(route: 'config' | 'health' | 'ratings' | 'performance' | 'ratingHistory' | 'performanceHistory' | 'actionHistory', env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch,authenticate:typeof requireUser=requireUser, ratingsReaders:Partial<RatingsReaders>={}) {
  const coreRatings=route==='config'?createCoreRatingsHandler(env,fetcher):null;
  const webhookSetup=route==='config'?createCoreWebhookSetupHandler(authenticate):null;
  return async (request: IncomingMessage, response: ServerResponse) => {
    const ratingsDeadline = Date.now() + 24_000;
    const scopedRatings = async (user: AuthUser) => {
      const data = await readDashboardRatings(env, fetcher, ratingsReaders, Math.min(Date.now() + 12_000, ratingsDeadline - 4_000));
      // Authorization is mandatory even for partial results; expiration never returns raw rows.
      return beforeDeadline(ratingsDeadline, () => scopeRatings(data, user));
    };
    response.setHeader('Cache-Control', 'no-store, private');
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status: number, body: unknown) => {response.statusCode = status; response.end(JSON.stringify(body));};
    const requestUrl=new URL(request.url||'','https://dashboard.invalid');
    if(route==='config'&&requestUrl.searchParams.has('core-dispatch'))return createCoreDeliveryHandler(env,fetcher)(request,response);
    if(webhookSetup&&requestUrl.searchParams.get('integration')==='core-webhook')return webhookSetup(request,response);
    if(coreRatings&&requestUrl.searchParams.has('integration'))return coreRatings(request,response);
    if(route==='config'&&requestUrl.searchParams.get('dailyOrders')==='1'){
      if(request.method!=='GET'||!watchdogAuthorized(request.headers.authorization,env.CRON_SECRET))return send(403,{error:'Forbidden'});
      try{return send(200,await sendDaily(env,fetcher));}catch(e:any){
        // Fixed codes only: a transport error message could contain the Telegram URL.
        console.error('DAILY_DELIVERY_FAILED',['CONFIG','ROSTER_UNAVAILABLE','SOURCES_UNAVAILABLE','DELIVERY'].includes(e?.message)?e.message:'UNEXPECTED');
        return send(503,{error:'DAILY_DELIVERY_FAILED'});}
    }
    if(route==='config'&&requestUrl.searchParams.get('scheduler')==='deliveroo')return createDeliverooSchedulerHandler(env,fetcher)(request,response);
    if(route==='config'&&requestUrl.searchParams.get('scheduler')==='keeta')return createKeetaSchedulerHandler(env,fetcher)(request,response);
    if(route==='config'&&requestUrl.searchParams.get('scheduler')==='noon')return createNoonSchedulerHandler(env,fetcher)(request,response);
    if(route==='config'&&requestUrl.searchParams.has('scheduler'))return createTalabatSchedulerHandler(env,fetcher)(request,response);
    if(route==='config'&&requestUrl.searchParams.get('watchdog')==='1')return createWatchdogHandler(env,fetcher)(request,response);
    if(route==='performance'&&request.method==='POST'&&requestUrl.searchParams.get('dataset')==='keeta'){
      if(!sameOrigin(request))return send(403,{error:'Forbidden'});if([...requestUrl.searchParams.keys()].some(k=>k!=='dataset')||requestUrl.searchParams.getAll('dataset').length!==1)return send(400,{error:'PERIOD_INVALID'});const user=await authenticate(request,response);if(!user)return;
      if(!hasFeature(user,requestUrl.searchParams.get('dataset')+'.performance'))return send(403,{error:'Section access denied'});
      if(!['admin','portfolio_manager'].includes(user.role))return send(403,{error:'Administrator or portfolio manager required.'});
      try{const body=await readJson(request),period=validateKeetaPeriod(body.startDate,body.endDate);return send(202,await enqueueKeetaPerformance(user,period,env,fetcher));}
      catch(e:any){const code=['PERIOD_INVALID','REQUEST_LIMIT_REACHED','DISPATCH_NOT_CONFIGURED','DISPATCH_FAILED','REQUEST_SAVE_FAILED'].includes(e.message)?e.message:'REQUEST_FAILED';return send(code==='PERIOD_INVALID'?400:code==='REQUEST_LIMIT_REACHED'?429:503,{error:code});}
    }
    if(route==='performance'&&request.method==='POST'&&requestUrl.searchParams.get('dataset')==='noon'){
      if(!sameOrigin(request))return send(403,{error:'Forbidden'});const user=await authenticate(request,response);if(!user)return;
      if(!hasFeature(user,requestUrl.searchParams.get('dataset')+'.performance'))return send(403,{error:'Section access denied'});
      if(env.NOON_RATINGS_ENABLED!=='true')return send(503,{error:'Noon is disabled.'});
      try{if(!['admin','portfolio_manager'].includes(user.role))return send(403,{error:'Administrator or portfolio manager required.'});const body=await readJson(request),period=validateNoonPeriod(body.startDate,body.endDate);return send(202,await enqueueNoonPerformance(user,period,env,fetcher));}
      catch(e:any){const code=['PERIOD_INVALID','REQUEST_LIMIT_REACHED','DISPATCH_NOT_CONFIGURED','DISPATCH_FAILED','REQUEST_SAVE_FAILED'].includes(e.message)?e.message:'REQUEST_FAILED';return send(code==='PERIOD_INVALID'?400:code==='REQUEST_LIMIT_REACHED'?429:503,{error:code});}
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return send(405, {error: 'Method not allowed'});
    }
    if (request.headers['sec-fetch-site'] === 'cross-site') return send(403, {error: 'Forbidden'});
    const user=await authenticate(request,response);if(!user)return;
    if(route==='actionHistory'&&!hasFeature(user,'overview.actions'))return send(403,{error:'Section access denied'});
    if(route==='ratingHistory'){
      const identity=requestUrl.searchParams.get('storeIdentityKey')||'';
      const platform=identity.startsWith('KEETA;')?'keeta':identity.startsWith('NOON;')?'noon':identity.startsWith('DELIVEROO;')?'deliveroo':'talabat';
      if(!hasFeature(user,platform+'.ratings'))return send(403,{error:'Section access denied'});
    }
    const dataset=requestUrl.searchParams.get('dataset')||'';
    if(route==='performance'&&dataset==='daily-orders'){
      if(user.role!=='admin'||!['talabat.performance','keeta.performance','noon.performance','deliveroo.operations'].every(key=>hasFeature(user,key)))return send(403,{error:'Forbidden'});
      if([...requestUrl.searchParams.keys()].some(k=>k!=='dataset')||requestUrl.searchParams.getAll('dataset').length!==1)return send(400,{error:'Invalid request'});
      try{return send(200,await dailyOrders(env));}catch{return send(503,{error:'DAILY_ORDERS_FAILED'});}
    }
    if(route==='performance'&&dataset==='data-audit'){
      if(!hasFeature(user,'overview.confidence'))return send(403,{error:'Section access denied'});
      if([...requestUrl.searchParams.keys()].some(k=>k!=='dataset')||requestUrl.searchParams.getAll('dataset').length!==1)return send(400,{error:'Invalid request'});
      try{return send(200,await readDataAudit(user,env,fetcher));}catch{return send(503,{error:'Data audit unavailable'});}
    }
    if(route==='performance'&&dataset==='order-emergencies'){
      if(!hasFeature(user,'overview.emergencies'))return send(403,{error:'Section access denied'});
      if([...requestUrl.searchParams.keys()].some(k=>k!=='dataset')||requestUrl.searchParams.getAll('dataset').length!==1)return send(400,{error:'Invalid request'});
      try{return send(200,await readScopedEmergencies(user));}catch{return send(503,{error:'Emergency monitor unavailable'});}
    }
    const feature=route==='performance'?({growth:'growth',lens:'lens',tstar:'talabat.tstar',keeta:'keeta.performance',noon:'noon.performance','deliveroo-operations':'deliveroo.operations','talabat-reviews':'talabat.reviews'} as Record<string,string>)[dataset]||'talabat.performance':route==='performanceHistory'||route==='actionHistory'?'talabat.performance':null;
    if(feature&&!hasFeature(user,feature))return send(403,{error:'Section access denied'});
    if (route === 'config') return send(200, {cloudRatings: true, autoRefreshSeconds: 900, autoRefreshEnabled:false});
    if (route === 'health') return send(200, {ok: true, mode: 'cloud'});
    if(route==='performance'&&requestUrl.searchParams.get('dataset')==='talabat-reviews'){try{return send(200,await readTalabatReviews(requestUrl.searchParams,user));}catch(e:any){return send(e.message==='REVIEWS_QUERY_INVALID'?400:e.message==='REVIEWS_FORBIDDEN'?403:503,{error:e.message==='REVIEWS_QUERY_INVALID'?'REVIEWS_QUERY_INVALID':e.message==='REVIEWS_FORBIDDEN'?'Forbidden':'REVIEWS_READ_FAILED'});}}
    if(route==='performance'){
      try{if(requestUrl.searchParams.get('dataset')==='deliveroo-operations'){const params=requestUrl.searchParams;if([...params.keys()].some(k=>!['dataset','days'].includes(k))||[...params.keys()].some(k=>params.getAll(k).length!==1)||!['7','30'].includes(params.get('days')||'7'))return send(400,{error:'OPERATIONS_PERIOD_INVALID'});if(env.DELIVEROO_RATINGS_ENABLED!=='true')return send(200,{state:'EMPTY',snapshot:null,errorCode:null});return send(200,await scopeDeliverooOperations(await readDeliverooOperations(Number(params.get('days')||7)),user));}if(requestUrl.searchParams.get('dataset')==='keeta'&&requestUrl.searchParams.has('latest')){const params=requestUrl.searchParams;if(params.get('latest')!=='1'||[...params.keys()].some(k=>!['dataset','latest'].includes(k))||[...params.keys()].some(k=>params.getAll(k).length!==1))return send(400,{error:'PERIOD_INVALID'});return send(200,await scopeKeetaPerformance(await readKeetaPeriod(undefined) as any,user));}if(requestUrl.searchParams.get('dataset')==='keeta'&&(requestUrl.searchParams.has('startDate')||requestUrl.searchParams.has('endDate'))){const params=requestUrl.searchParams;if([...params.keys()].some(k=>!['dataset','startDate','endDate'].includes(k))||[...params.keys()].some(k=>params.getAll(k).length!==1))return send(400,{error:'PERIOD_INVALID'});const period=validateKeetaPeriod(params.get('startDate'),params.get('endDate'));const data=await scopeKeetaPerformance(await readKeetaPeriod(period) as any,user);return send(200,{...data,request:await keetaRequestStatus(period),canRequest:['admin','portfolio_manager'].includes(user.role),dispatchConfigured:Boolean(env.KEETA_GITHUB_DISPATCH_TOKEN)});}if(['growth','lens'].includes(requestUrl.searchParams.get('dataset')||'')){if([...requestUrl.searchParams.keys()].some(k=>k!=='dataset')||requestUrl.searchParams.getAll('dataset').length!==1)return send(400,{error:'Invalid Growth request.'});return send(200,await (requestUrl.searchParams.get('dataset')==='lens'?fetchLens:fetchGrowth)(user,env,fetcher));}if(new URL(request.url||'','https://dashboard.invalid').searchParams.get('dataset')==='noon'){if(env.NOON_RATINGS_ENABLED!=='true')return send(200,{state:'EMPTY',snapshot:null,errorCode:null});const params=requestUrl.searchParams,from=params.get('startDate'),to=params.get('endDate'),period=from||to?validateNoonPeriod(from,to):undefined;const data=await scopeNoonPerformance(await readNoonPerformance(undefined,period),user);return send(200,{...data,request:period?await requestStatus(period):null,canRequest:['admin','portfolio_manager'].includes(user.role),dispatchConfigured:Boolean(env.NOON_GITHUB_DISPATCH_TOKEN)});}const query=requestPerformanceQuery(request.url||''),config={ratingsApiUrl:env.RATINGS_API_URL||'',ratingsApiToken:env.RATINGS_API_TOKEN||''};if(query.dataset==='keeta')return send(200,await scopeKeetaPerformance(await fetchKeetaPerformance(config,fetcher),user));return send(200,await scopePerformance(query.dataset==='tstar'?await fetchTstar(config,fetcher):await fetchPerformance(config,query.date,fetcher,query.period),user));}
      catch(error){return send(error instanceof Error&&error.message==='PERIOD_INVALID'?400:error instanceof PerformanceError?error.status:502,{error:error instanceof PerformanceError?error.message:'Performance reports are unavailable.'});}
    }
    if(route==='ratingHistory'||route==='performanceHistory'||route==='actionHistory'){
      try{const url=new URL(request.url||'','https://dashboard.invalid');const config={ratingsApiUrl:env.RATINGS_API_URL||'',ratingsApiToken:env.RATINGS_API_TOKEN||''};if(route==='ratingHistory'){const identity=url.searchParams.get('storeIdentityKey')||'',latest=await scopedRatings(user),row=latest.ratings.find((item:any)=>item.storeIdentityKey===identity);if(!row)return send(403,{error:'Forbidden'});return send(200,await beforeDeadline(ratingsDeadline,async()=>identity.startsWith('KEETA;')?await readKeetaHistory(identity,url.searchParams.get('range')||'30d'):identity.startsWith('DELIVEROO;')?await readDeliverooHistory(identity,url.searchParams.get('range')||'30d'):identity.startsWith('NOON;')?await readNoonHistory(identity,url.searchParams.get('range')||'30d'):await fetchRatingHistory(config,identity,url.searchParams.get('range')||'30d',fetcher)));}if(route==='actionHistory'){const days=Number(url.searchParams.get('days')||30),[latest,history]=await Promise.all([fetchPerformance(config,undefined,fetcher),fetchActionHistory(config,days,fetcher)]),scoped=await scopePerformance(latest,user),allowedIds=new Set(scoped.rows.map((row:any)=>String(row.storeId)));return send(200,{...history,points:history.points.filter((point:{storeId:string})=>allowedIds.has(point.storeId))});}const storeId=url.searchParams.get('storeId')||'',latest=await scopePerformance(await fetchPerformance(config,undefined,fetcher),user),row=latest.rows.find((item:any)=>item.storeId===storeId);if(!row)return send(403,{error:'Forbidden'});return send(200,await fetchPerformanceHistory(config,storeId,Number(url.searchParams.get('days')||30),fetcher));}
      catch(error){return send(error instanceof HistoryProxyError?error.status:502,{error:error instanceof HistoryProxyError?error.message:'History is unavailable.'});}
    }
    try {
      return send(200, await scopedRatings(user));
    } catch (error) {
      return send(error instanceof RatingsProxyError ? error.status : 502,
        {error: error instanceof RatingsProxyError ? error.message : 'Cloud ratings are unavailable.'});
    }
  };
}

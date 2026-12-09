// Delivery diagnostics for RCC -> Core: fixed failure reasons, attempt linkage and the retry workflow's printed line.
// Synthetic only: a fake https.request, a loopback HTTP server on 127.0.0.1 and a stubbed fetch. No external connection.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {runCoreDelivery,deliverCoreEvent,coreAccepted,coreAcknowledgement,coreFailureReasons,CoreDeliveryError,deliveryDiagnostics,
 createCoreDeliveryHandler,coreReceiver,type CoreDeliveryStore,type Claim,type DeliveryState,type CoreRating} from '../src/services/core-rating-delivery.ts';

const SECRET='s'.repeat(48),NOTIFY='n'.repeat(48),EVENT_ID='00000000-0000-4000-8000-000000000001';
const row=(rating:number|null=4.3):CoreRating=>({branchId:'synthetic-branch',brand:'FRB Kabab',branch:'Synthetic',platform:'talabat',rating});
const event=(over:Record<string,unknown>={}):any=>({schemaVersion:'1',type:'rcc.ratings.changed',eventId:EVENT_ID,sequence:4,emittedAt:'2026-12-09T12:31:00.000Z',mode:'snapshot',ratings:[row()],...over});
const ack=(e:any,update:Record<string,unknown>={})=>({eventId:e.eventId,ratingUpdate:{status:'applied',updates:e.ratings.length,unmapped:0,...update}});
const STATE_KEYS=['baseline','fingerprint','lastError','lastSuccess','pending','sequence'];

class MemoryStore implements CoreDeliveryStore{
 generation=1;handled=0;locked=false;state:DeliveryState={sequence:3,baseline:[],fingerprint:null,pending:null,lastSuccess:null,lastError:null};
 async request(){this.generation++;}
 async claim(){if(this.locked)return null;this.locked=true;return {token:'t',generation:this.generation,handled:this.handled,state:structuredClone(this.state)};}
 async save(c:Claim,s:DeliveryState,h:number){this.state=structuredClone(s);this.handled=h;c.handled=h;c.state=s;}
 async release(){this.locked=false;}
}
const settle=(p:Promise<unknown>)=>p.then(value=>({value}),(error:any)=>({message:error.message,reason:error.reason,httpStatus:error.httpStatus}));
const viaReal=(store=new MemoryStore(),now=()=>1000)=>runCoreDelivery(store,async()=>[row()],(e,raw)=>deliverCoreEvent(e,SECRET,raw),now) as Promise<any>;

// ------------------------------------------------------------------ fake transport (event-level)
type Respond=(status:number,chunks:string[])=>void;
function fakeReceiver(script:(req:any,respond:Respond)=>void){
 return mock.method(https,'request',((_url:unknown,_options:unknown,callback:(res:any)=>void)=>{
  const req:any=new EventEmitter();req.destroyed=false;
  req.destroy=(error?:Error)=>{if(req.destroyed)return;req.destroyed=true;if(error)req.emit('error',error);req.emit('close');};
  req.end=(body:string)=>{req.body=body;script(req,(status,chunks)=>{
   const res:any=new EventEmitter();res.statusCode=status;callback(res);
   for(const chunk of chunks){if(req.destroyed)return;res.emit('data',Buffer.from(chunk));}
   if(!req.destroyed)res.emit('end');
  });};
  return req;
 }) as any);
}
async function withFake<T>(script:(req:any,respond:Respond)=>void,run:()=>Promise<T>,timers=false){
 const m=fakeReceiver(script);if(timers)mock.timers.enable({apis:['setTimeout']});
 try{const pending=run();if(timers){await new Promise(r=>setImmediate(r));mock.timers.tick(6000);}return await pending;}
 finally{m.mock.restore();if(timers)mock.timers.reset();}
}
const ackWith=(change:(e:any)=>unknown)=>(req:any,respond:Respond)=>respond(200,[JSON.stringify(change(JSON.parse(req.body)))]);

test('transport keeps a fixed reason and the old error message for every cause',async()=>{
 const send=()=>settle(deliverCoreEvent(event(),SECRET));
 assert.deepEqual(await withFake((_r,respond)=>respond(401,['{"detail":"Bearer leaked"}']),send),{message:'CORE_HTTP_FAILED',reason:'HTTP_STATUS',httpStatus:401});
 assert.deepEqual(await withFake((_r,respond)=>respond(500,['oops']),send),{message:'CORE_HTTP_FAILED',reason:'HTTP_STATUS',httpStatus:500});
 assert.deepEqual(await withFake((_r,respond)=>respond(200,['not json']),send),{message:'CORE_RESPONSE_INVALID',reason:'RESPONSE_INVALID',httpStatus:undefined});
 assert.deepEqual(await withFake((_r,respond)=>respond(200,['x'.repeat(40000),'x'.repeat(40000)]),send),{message:'CORE_TRANSPORT_FAILED',reason:'RESPONSE_TOO_LARGE',httpStatus:undefined});
 assert.deepEqual(await withFake(req=>req.emit('error',Object.assign(Error('connect ECONNREFUSED 10.0.0.1:443'),{code:'ECONNREFUSED'})),send),{message:'CORE_TRANSPORT_FAILED',reason:'TRANSPORT',httpStatus:undefined});
 assert.deepEqual(await withFake(()=>{},send,true),{message:'CORE_TRANSPORT_FAILED',reason:'TIMEOUT',httpStatus:undefined});
 assert.deepEqual(await withFake((_r,respond)=>respond(200,[JSON.stringify(ack(event()))]),send),{value:ack(event())});
 // Before any request: still synchronous throws with the old messages.
 assert.throws(()=>deliverCoreEvent(event(),SECRET,'x'.repeat(2000001)),(e:any)=>e.message==='CORE_BODY_LIMIT'&&e.reason==='BODY_TOO_LARGE');
 assert.throws(()=>deliverCoreEvent(event(),'too-short'),(e:any)=>e.message==='WEBHOOK_SIGNING_INVALID'&&e.reason==='SIGNING_INVALID');
});

test('ACK: valid applied and duplicate accepted; each rejected rule gets its own reason; coreAccepted is unchanged',()=>{
 const e=event();
 assert.equal(coreAccepted(ack(e),e),true);assert.deepEqual(coreAcknowledgement(ack(e),e),{accepted:true});
 assert.equal(coreAccepted(ack(e,{status:'duplicate'}),e),true);assert.deepEqual(coreAcknowledgement(ack(e,{status:'duplicate'}),e),{accepted:true});
 const cases:Array<[unknown,string]>=[
  [undefined,'ACK_MALFORMED'],[null,'ACK_MALFORMED'],['text','ACK_MALFORMED'],[{eventId:e.eventId},'ACK_MALFORMED'],[{eventId:e.eventId,ratingUpdate:'x'},'ACK_MALFORMED'],
  [{...ack(e),eventId:'00000000-0000-4000-8000-0000000000ff'},'ACK_EVENT_MISMATCH'],
  [ack(e,{status:'rejected'}),'ACK_STATUS_NOT_APPLIED'],[ack(e,{status:undefined}),'ACK_STATUS_NOT_APPLIED'],
  [ack(e,{unmapped:1}),'ACK_UNMAPPED'],[ack(e,{unmapped:'0'}),'ACK_UNMAPPED'],
  [ack(e,{updates:2}),'ACK_UPDATES_INVALID'],[ack(e,{updates:-1}),'ACK_UPDATES_INVALID'],[ack(e,{updates:0.5}),'ACK_UPDATES_INVALID']];
 for(const [value,reason] of cases){
  assert.deepEqual(coreAcknowledgement(value,e),{accepted:false,reason},JSON.stringify(value)??'undefined');
  assert.equal(Boolean(coreAccepted(value,e)),false);
 }
 // Exact old return values are kept for callers that compare strictly.
 assert.equal(coreAccepted({eventId:e.eventId},e),undefined);assert.equal(coreAccepted({},e),false);
});

test('every reason reaches RETRY_PENDING with linkage fields; stored state shape and lastError are unchanged',async()=>{
 const expect=async(script:(req:any,respond:Respond)=>void,reason:string,timers=false,httpStatus?:number)=>{
  const store=new MemoryStore();const r=await withFake(script,()=>viaReal(store),timers);
  assert.deepEqual(r,{code:'RETRY_PENDING',reason,sequence:4,...(httpStatus?{httpStatus}:{}),eventId:store.state.pending!.event.eventId,attempts:1},reason);
  assert.equal(store.state.lastError,'CORE_NOT_APPLIED');assert.deepEqual(Object.keys(store.state).sort(),STATE_KEYS);
  assert.deepEqual(Object.keys(store.state.pending!).sort(),['attempts','event','fingerprint','nextAttempt','rawBody']);
 };
 await expect(()=>{},'TIMEOUT',true);
 await expect(req=>req.emit('error',Error('socket hang up')),'TRANSPORT');
 await expect((_r,respond)=>respond(503,['busy']),'HTTP_STATUS',false,503);
 await expect((_r,respond)=>respond(200,['{']),'RESPONSE_INVALID');
 await expect((_r,respond)=>respond(200,['x'.repeat(70000)]),'RESPONSE_TOO_LARGE');
 await expect(ackWith(()=>({})),'ACK_MALFORMED');
 await expect(ackWith(e=>({...ack(e),eventId:'other'})),'ACK_EVENT_MISMATCH');
 await expect(ackWith(e=>ack(e,{status:'Bearer-looking-value'})),'ACK_STATUS_NOT_APPLIED');
 await expect(ackWith(e=>ack(e,{unmapped:3})),'ACK_UNMAPPED');
 await expect(ackWith(e=>ack(e,{updates:99})),'ACK_UPDATES_INVALID');
 for(const [reason,error] of [['BODY_TOO_LARGE',new CoreDeliveryError('CORE_BODY_LIMIT','BODY_TOO_LARGE')],['SIGNING_INVALID',new CoreDeliveryError('WEBHOOK_SIGNING_INVALID','SIGNING_INVALID')]] as const){
  const store=new MemoryStore();const r:any=await runCoreDelivery(store,async()=>[row()],()=>{throw error;},()=>1000);
  assert.deepEqual([r.code,r.reason],['RETRY_PENDING',reason]);
 }
 assert.equal(coreFailureReasons.length,13);
});

test('retry keeps one event: same id, sequence and bytes; backoff unchanged; BACKOFF is not a delivery; duplicate applies once',async()=>{
 const store=new MemoryStore();let clock=1_000_000;const sent:any[]=[];
 const deliver=(answer:(e:any)=>unknown)=>async(e:any,raw:string)=>{sent.push({id:e.eventId,seq:e.sequence,raw,savedAttempts:store.state.pending!.attempts});return answer(e);};
 const read=async()=>[row()];
 const first:any=await runCoreDelivery(store,read,deliver(e=>ack(e,{unmapped:1})),()=>clock);
 assert.deepEqual([first.code,first.reason,first.sequence,first.attempts],['RETRY_PENDING','ACK_UNMAPPED',4,1]);
 assert.equal(store.state.pending!.nextAttempt-clock,60_000);
 await store.request();
 const wait:any=await runCoreDelivery(store,read,deliver(()=>{throw Error('must not send');}),()=>clock+5_000);
 assert.deepEqual(wait,{code:'BACKOFF',eventId:first.eventId,sequence:4,attempts:1});assert.equal(sent.length,1);
 clock+=60_000;
 const second:any=await runCoreDelivery(store,read,deliver(()=>{throw new CoreDeliveryError('CORE_TRANSPORT_FAILED','TIMEOUT');}),()=>clock);
 assert.deepEqual([second.reason,second.eventId,second.sequence,second.attempts],['TIMEOUT',first.eventId,4,2]);
 assert.equal(store.state.pending!.nextAttempt-clock,120_000);
 clock+=120_000;
 const done:any=await runCoreDelivery(store,read,deliver(e=>ack(e,{status:'duplicate'})),()=>clock);
 assert.deepEqual(done,{code:'APPLIED',eventId:first.eventId,sequence:4,ratings:1});
 assert.deepEqual(sent.map(s=>s.savedAttempts),[1,2,3],'attempt saved before each send');
 assert.equal(new Set(sent.map(s=>s.id+s.seq+s.raw)).size,1);
 assert.equal(store.state.pending,null);assert.equal(store.state.sequence,4);
 // The newer notification is drained only now, with the next sequence.
 const next:any=await runCoreDelivery(store,async()=>[row(4.4)],async e=>ack(e),()=>clock);
 assert.deepEqual([next.code,next.sequence],['APPLIED',5]);
});

test('a failure inside diagnostics never changes delivery and never echoes raw text',async()=>{
 const run=async(deliver:any)=>{const store=new MemoryStore();const r:any=await runCoreDelivery(store,async()=>[row()],deliver,()=>1000);return {r,store};};
 const raw=await run(async()=>{throw Error('Bearer abc.def https://me-central1-frb-core-production.cloudfunctions.net/x');});
 assert.equal(raw.r.reason,'UNCLASSIFIED');assert.ok(!JSON.stringify(raw.r).includes('Bearer')&&!JSON.stringify(raw.r).includes('cloudfunctions'));
 const forged=Object.assign(new CoreDeliveryError('CORE_HTTP_FAILED','HTTP_STATUS',999),{});(forged as any).reason='Bearer x';
 assert.deepEqual([(await run(async()=>{throw forged;})).r.reason,'httpStatus' in (await run(async()=>{throw forged;})).r],['UNCLASSIFIED',false]);
 const badStatus=new CoreDeliveryError('CORE_HTTP_FAILED','HTTP_STATUS',999);
 const s=await run(async()=>{throw badStatus;});assert.deepEqual([s.r.reason,'httpStatus' in s.r],['HTTP_STATUS',false]);
 const trap=Object.create(CoreDeliveryError.prototype);Object.defineProperty(trap,'reason',{get(){throw Error('diagnostics broke');}});
 const t=await run(async()=>{throw trap;});assert.deepEqual([t.r.code,t.r.reason,t.store.state.lastError],['RETRY_PENDING','UNCLASSIFIED','CORE_NOT_APPLIED']);
 const getter=await run(async()=>({get eventId(){throw Error('ack broke');}}));
 assert.deepEqual([getter.r.code,getter.r.reason,getter.store.state.lastError],['RETRY_PENDING','UNCLASSIFIED','CORE_NOT_APPLIED']);
 // Values are kept by shape, not by name.
 assert.deepEqual(deliveryDiagnostics({reason:'TIMEOUT ',eventId:'not-a-uuid',sequence:0,attempts:-1,httpStatus:'401'}),{});
 assert.deepEqual(deliveryDiagnostics({reason:'TIMEOUT',eventId:EVENT_ID,sequence:4,attempts:0,httpStatus:401}),{reason:'TIMEOUT',eventId:EVENT_ID,sequence:4,attempts:0,httpStatus:401});
});

async function asHandler(handler:(q:any,r:any)=>Promise<unknown>,authorization='Bearer '+NOTIFY,url='/api/config?core-dispatch=1'){
 const req:any={method:'POST',url,headers:{authorization}};
 const res:any={statusCode:0,body:'',setHeader(){},end(text:string){this.body=text;}};
 await handler(req,res);return {status:res.statusCode as number,text:res.body as string,body:JSON.parse(res.body)};
}
test('diagnostics are returned only on the authenticated, enabled path; nothing sensitive is in the response',async()=>{
 const env={CORE_WEBHOOK_ENABLED:'1',CORE_WEBHOOK_NOTIFY_SECRET:NOTIFY,CORE_WEBHOOK_SIGNING_SECRET:SECRET};
 const store=new MemoryStore();store.generation=0;
 const handler=createCoreDeliveryHandler(env,fetch,{store,read:async()=>[row()],deliver:async()=>{throw new CoreDeliveryError('CORE_HTTP_FAILED','HTTP_STATUS',401);}});
 assert.deepEqual((await asHandler(handler,'Bearer wrong')).body,{error:'UNAUTHORIZED'});
 assert.deepEqual((await asHandler(createCoreDeliveryHandler({...env,CORE_WEBHOOK_ENABLED:'0'},fetch,{store}))).body,{error:'CORE_DISABLED'});
 const first=await asHandler(handler);
 assert.equal(first.status,503);
 assert.deepEqual(Object.keys(first.body).sort(),['attempts','code','eventId','httpStatus','reason','sequence']);
 const then=await asHandler(handler,undefined,'/api/config?core-dispatch=1&retry=1');
 assert.deepEqual([then.status,then.body.code,then.body.eventId,then.body.sequence],[200,'BACKOFF',first.body.eventId,4]);
 for(const text of [first.text,then.text])for(const secret of [SECRET,NOTIFY,coreReceiver,'X-RCC','v1=','Synthetic','FRB Kabab'])assert.ok(!text.includes(secret),secret);
});

// ------------------------------------------------------------------ loopback HTTP server (real sockets)
type Behaviour=(req:http.IncomingMessage,res:http.ServerResponse)=>void;
async function loopback(behaviour:Behaviour,run:()=>Promise<unknown>){
 const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{(req as any).body=body;behaviour(req,res);});});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',()=>r()));
 const {address,port}=server.address() as AddressInfo;assert.equal(address,'127.0.0.1');
 const m=mock.method(https,'request',((url:unknown,options:any,callback:any)=>{
  assert.equal(url,coreReceiver,'only the pinned receiver URL is ever requested');
  // Same request options, plain HTTP to loopback: real sockets, no TLS, no external host.
  return http.request({host:'127.0.0.1',port,path:'/',method:options.method,headers:options.headers,agent:false},callback);
 }) as any);
 try{return await run();}finally{m.mock.restore();server.closeAllConnections();await new Promise(r=>server.close(r));}
}
test('loopback: timeout, oversize, cut connections and HTTP status keep their reasons on real sockets',{timeout:30_000},async()=>{
 const send=()=>settle(deliverCoreEvent(event(),SECRET));
 const started=Date.now();
 assert.deepEqual(await loopback(()=>{/* never answers */},send),{message:'CORE_TRANSPORT_FAILED',reason:'TIMEOUT',httpStatus:undefined});
 assert.ok(Date.now()-started>=5900,'the 6 s wall-clock bound is unchanged');
 assert.deepEqual(await loopback((_q,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('x'.repeat(70000));},send),{message:'CORE_TRANSPORT_FAILED',reason:'RESPONSE_TOO_LARGE',httpStatus:undefined});
 assert.deepEqual(await loopback(q=>q.socket.destroy(),send),{message:'CORE_TRANSPORT_FAILED',reason:'TRANSPORT',httpStatus:undefined});
 const cut=await loopback((q,res)=>{res.writeHead(200,{'content-type':'application/json','content-length':'1000'});res.write('{"eventId":');setTimeout(()=>q.socket.destroy(),50);},send) as any;
 assert.equal(cut.reason,'TRANSPORT','a connection cut in the middle of the body');
 assert.deepEqual(await loopback((_q,res)=>{res.writeHead(401);res.end('{"error":"bad signature"}');},send),{message:'CORE_HTTP_FAILED',reason:'HTTP_STATUS',httpStatus:401});
 let headers:any;
 const ok:any=await loopback((q,res)=>{headers=q.headers;const e=JSON.parse((q as any).body);res.writeHead(200);res.end(JSON.stringify(ack(e)));},()=>viaReal());
 assert.equal(ok.code,'APPLIED');assert.equal(headers['x-rcc-event-id'],ok.eventId);assert.match(headers['x-rcc-signature'],/^v1=[a-f0-9]{64}$/);
});

// ------------------------------------------------------------------ retry workflow: printed line
const yaml=readFileSync(new URL('../.github/workflows/core-ratings-retry.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const script=yaml.split("node --input-type=module <<'NODE'\n")[1]!.split('\n          NODE')[0]!.split('\n').map(l=>l.replace(/^ {10}/,'')).join('\n');
function workflowRun(status:number,body:unknown){
 const dir=mkdtempSync(join(tmpdir(),'core-retry-'));const file=join(dir,'retry.mjs');writeFileSync(file,script);
 const stub=`globalThis.fetch=async(url,init)=>{if(url!=='https://frb-rcc.vercel.app/api/config?core-dispatch=1&retry=1'||init.method!=='POST')throw Error('unexpected request');
  return {status:${status},ok:${status>=200&&status<300},json:async()=>(${JSON.stringify(body)})};};`;
 const r=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(stub),file],{env:{PATH:process.env.PATH,RCC_CORE_NOTIFY_SECRET:NOTIFY},encoding:'utf8'});
 const lines=r.stdout.trim().split('\n');return {exit:r.status,line:JSON.parse(lines[0]!),rest:lines.slice(1),stderr:r.stderr};
}
test('the workflow code list is exactly the codes and errors this endpoint returns',()=>{
 const source=readFileSync(new URL('../src/services/core-rating-delivery.ts',import.meta.url),'utf8');
 const handler=source.slice(source.indexOf('export async function runCoreDelivery'));
 const returned=new Set([...handler.matchAll(/\b(?:code|error):'([A-Z_]+)'/g)].map(m=>m[1]));
 const listed=new Set(JSON.parse(script.match(/const codes=(\[[^\]]*\])/)![1]!.replace(/'/g,'"')));
 assert.ok(returned.size>=12,'source scan found the codes');
 assert.deepEqual([...listed].sort(),[...returned].sort());
});

test('retry workflow prints only allowlisted values, keeps its exit result, and does not call BACKOFF a delivery',()=>{
 const pending=workflowRun(503,{code:'RETRY_PENDING',reason:'ACK_UNMAPPED',eventId:EVENT_ID,sequence:4,attempts:2,httpStatus:200,rawBody:'{"ratings":[]}',signature:'v1=abc'});
 assert.equal(pending.exit,1);
 assert.deepEqual(pending.line,{httpStatus:503,code:'RETRY_PENDING',ratings:null,reason:'ACK_UNMAPPED',eventId:EVENT_ID,sequence:4,attempts:2,coreHttpStatus:200});
 const hostile=workflowRun(503,{code:'Bearer abc',reason:'Bearer abc',eventId:'../../x',sequence:-1,attempts:'2',httpStatus:999,ratings:'many'});
 assert.deepEqual(hostile.line,{httpStatus:503,code:'UNKNOWN',ratings:null});
 // A well-formed but unknown code is not printed, and does not unlock the other fields' rules.
 for(const fake of ['PRIVATE_TOKEN','SECRET_KEY','APPLIEDX','applied']){
  const r=workflowRun(200,{code:fake,reason:'TIMEOUT',eventId:EVENT_ID,sequence:4,attempts:1,httpStatus:401,ratings:5});
  assert.deepEqual(r.line,{httpStatus:200,code:'UNKNOWN',ratings:5,reason:'TIMEOUT',eventId:EVENT_ID,sequence:4,attempts:1,coreHttpStatus:401},fake);
  assert.ok(!r.rest.join('').includes(fake)&&!JSON.stringify(r.line).includes(fake),fake);
 }
 const viaError=workflowRun(401,{error:'PRIVATE_TOKEN',reason:'PRIVATE_TOKEN'});
 assert.deepEqual([viaError.exit,viaError.line],[1,{httpStatus:401,code:'UNKNOWN',ratings:null}]);
 const known=workflowRun(401,{error:'UNAUTHORIZED'});assert.equal(known.line.code,'UNAUTHORIZED');
 const backoff=workflowRun(200,{code:'BACKOFF',eventId:EVENT_ID,sequence:4,attempts:1});
 assert.equal(backoff.exit,0,'result unchanged: still green');
 assert.deepEqual(backoff.line,{httpStatus:200,code:'BACKOFF',ratings:null,eventId:EVENT_ID,sequence:4,attempts:1});
 assert.match(backoff.rest.join('\n'),/not a successful delivery/);
 const applied=workflowRun(200,{code:'APPLIED',eventId:EVENT_ID,sequence:4,ratings:123});
 assert.deepEqual([applied.exit,applied.line.ratings,applied.rest.length],[0,123,0]);
 for(const run of [pending,hostile,backoff,applied])assert.ok(!JSON.stringify(run).includes(NOTIFY));
});

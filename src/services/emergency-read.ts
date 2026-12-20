/**
 * Diagnosable, server-cancellable evidence reads for the emergency monitor.
 * Only fixed classifications and SQLSTATE codes leave this module; never exception messages.
 */
export type ReadFailure='QUERY_TIMEOUT'|'QUERY_CANCELLED'|'CONNECTION_FAILED'|'SQL_FAILED'|'RESULT_TOO_LARGE'|'BUDGET_EXHAUSTED'|'UNKNOWN';
export type PlatformRead={attemptedAt:string;lastSuccessAt:string|null;
 /** Statements actually sent; a read abandoned while connecting does not count. */
 attempts:number;durationMs:number;
 /** Cause of the first failed try. It is kept even when a retry recovers or fails differently. */
 failure?:ReadFailure;sqlState?:string;
 retry?:{outcome:'RECOVERED'|'FAILED'|'NOT_STARTED';failure?:ReadFailure;sqlState?:string}};
export type ClassifiedFailure={failure:ReadFailure;sqlState?:string;
 /** Proven transient, and the statement is known not to be running on the server. */
 retrySafe:boolean;
 /** The client gave up without server confirmation, so the statement may still be executing. */
 mayStillRun:boolean};
export class EvidenceReadError extends Error{
 readonly classified:ClassifiedFailure;
 constructor(classified:ClassifiedFailure){super('EVIDENCE_READ_FAILED');this.classified=classified;}
}

const NETWORK_CODES=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH']);
// node-postgres reports these without any error code.
const NETWORK_MESSAGES=/^(?:timeout exceeded when trying to connect|Connection terminated|Client has encountered a connection error)/;
const transientServerState=(state:string)=>state.startsWith('08')||state.startsWith('57P')||state==='53300';

// 57014 also means an administrator or user cancelled the statement. Only this server text confirms statement_timeout.
// Compared here, never stored. A localized server would not match and therefore is never retried.
const STATEMENT_TIMEOUT_MESSAGE='canceling statement due to statement timeout';

/** `setup` covers acquiring the connection and preparing its transaction: the evidence statement was never sent. */
export function classifyReadError(error:unknown,stage:'setup'|'query'):ClassifiedFailure{
 if(error instanceof EvidenceReadError)return error.classified;
 const e=(error??{}) as {code?:unknown;severity?:unknown;message?:unknown};
 const message=typeof e.message==='string'?e.message:'';
 // Only server responses carry a severity; this keeps socket codes such as EPIPE out of SQLSTATE.
 const state=typeof e.severity==='string'&&typeof e.code==='string'&&/^[0-9A-Z]{5}$/.test(e.code)?e.code:undefined;
 if(message==='Query read timeout')return stage==='setup'
  ?{failure:'CONNECTION_FAILED',retrySafe:true,mayStillRun:false}
  :{failure:'QUERY_TIMEOUT',retrySafe:false,mayStillRun:true};
 if(state){
  if(state==='57014')return message===STATEMENT_TIMEOUT_MESSAGE
   ?{failure:'QUERY_TIMEOUT',sqlState:state,retrySafe:true,mayStillRun:false}
   :{failure:'QUERY_CANCELLED',sqlState:state,retrySafe:false,mayStillRun:false};
  if(stage==='setup')return {failure:'CONNECTION_FAILED',sqlState:state,retrySafe:transientServerState(state),mayStillRun:false};
  return {failure:state.startsWith('08')?'CONNECTION_FAILED':'SQL_FAILED',sqlState:state,retrySafe:false,mayStillRun:false};
 }
 if(NETWORK_MESSAGES.test(message)||typeof e.code==='string'&&NETWORK_CODES.has(e.code))
  return {failure:'CONNECTION_FAILED',retrySafe:stage==='setup',mayStillRun:stage==='query'};
 return {failure:'UNKNOWN',retrySafe:false,mayStillRun:stage==='query'};
}

type Query={text:string;values?:unknown[];query_timeout:number};
type Client={query(q:Query):Promise<{rows:any[]}>;release(destroy?:boolean):void;on?(event:'error',listener:()=>void):unknown;off?(event:'error',listener:()=>void):unknown};
export type GuardedDatabase={query(q:any):Promise<{rows:any[]}>;connect?():Promise<unknown>};
/** The client deadline is only a backstop: the server is expected to cancel first and confirm it. */
export const CLIENT_BACKSTOP_MS=1000;
const SETUP_TIMEOUT_MS=1500,CLEANUP_TIMEOUT_MS=1000,SET_ALLOWANCE_MS=250;
/** `availableMs` is what the invocation can still give the statement; Infinity when no deadline applies. */
export type StatementBudget={maxMs:number;minMs:number;availableMs:()=>number};
const exhausted=()=>new EvidenceReadError({failure:'BUDGET_EXHAUSTED',retrySafe:false,mayStillRun:false});

/** Waits for a pooled connection no longer than allowed; a late one is handed straight back. */
async function acquire(db:GuardedDatabase,withinMs:number):Promise<Client>{
 const pending=db.connect!() as Promise<Client>;
 if(!Number.isFinite(withinMs))return pending;
 let timer:ReturnType<typeof setTimeout>|undefined,late=false;
 const expired=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{late=true;reject(exhausted());},withinMs);});
 pending.then(client=>{if(late)client.release();},()=>{});
 try{return await Promise.race([pending,expired]);}finally{clearTimeout(timer);}
}
/**
 * Runs one read under a server-side statement timeout, so a slow statement is cancelled by PostgreSQL itself.
 * A client-side query_timeout alone does not cancel anything: pg only abandons the result.
 * The allowance is recalculated after the connection is ready; with too little left, the statement is never sent.
 */
export async function guardedRead(db:GuardedDatabase,query:{text:string;values:unknown[]},budget:StatementBudget,onSend?:()=>void):Promise<{rows:any[]}>{
 const spare=()=>Math.floor(budget.availableMs()-budget.minMs);
 const statementLimit=()=>{
  const limit=Math.floor(Math.min(budget.maxMs,budget.availableMs()-SET_ALLOWANCE_MS));
  if(!(limit>=budget.minMs&&limit<=30000))throw exhausted();
  return limit;
 };
 if(!db.connect){
  const limit=statementLimit();onSend?.();
  try{return await db.query({...query,query_timeout:limit});}
  catch(error){
   // Without our own transaction a cancellation cannot be attributed to our timeout.
   const classified=classifyReadError(error,'query');
   throw new EvidenceReadError(classified.sqlState==='57014'?{...classified,retrySafe:false}:classified);
  }
 }
 // Decide before taking a connection: a read that cannot start must not occupy a pool slot.
 statementLimit();
 let client:Client;
 try{client=await acquire(db,spare());}catch(error){throw new EvidenceReadError(classifyReadError(error,'setup'));}
 // A checked-out client that loses its socket emits `error`; without a listener that would end the process.
 const ignore=()=>{};client.on?.('error',ignore);
 let stage:'setup'|'query'='setup',destroy=false;
 const setupTimeout=()=>Math.max(1,Math.min(SETUP_TIMEOUT_MS,spare()));
 try{
  statementLimit();
  await client.query({text:'BEGIN READ ONLY',query_timeout:setupTimeout()});
  const limit=statementLimit();
  await client.query({text:`SET LOCAL statement_timeout = ${limit}`,query_timeout:setupTimeout()});
  // The server limit is already fixed: if preparing it used up the room for it, do not start.
  if(budget.availableMs()<limit)throw exhausted();
  stage='query';onSend?.();
  const result=await client.query({...query,query_timeout:limit+CLIENT_BACKSTOP_MS});
  await client.query({text:'COMMIT',query_timeout:CLEANUP_TIMEOUT_MS}).catch(()=>{destroy=true;});
  return result;
 }catch(error){
  const classified=classifyReadError(error,stage);
  if(classified.mayStillRun||classified.failure==='CONNECTION_FAILED')destroy=true;
  else await client.query({text:'ROLLBACK',query_timeout:CLEANUP_TIMEOUT_MS}).catch(()=>{destroy=true;});
  throw new EvidenceReadError(classified);
 }finally{client.off?.('error',ignore);client.release(destroy);}
}

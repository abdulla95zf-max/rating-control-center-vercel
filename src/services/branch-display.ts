import '../../public/branch-labels.js';
type Period=string|{from:string;to:string;previousFrom?:string};
type Labels={brand(v:string):string;branch(v:string,brand:string):string;store(platform:string,id:string,period?:Period):string|null;group(platform:string,id:string,period?:Period):string|null;source(v:string,platform:string,id:string,period?:Period):string;relocated(platform:string,id:string):boolean;relocationNote(platform:string,id:string,period?:Period):string|null;today():string;operating(platform:string,id:string,on?:string):'CLOSED'|'NEVER_LIVE'|'MOVED'|null};
/** Display names only; the browser uses the same file. Never use them for keys, access or joins. */
export const branchLabels=(globalThis as unknown as {BranchLabels:Labels}).BranchLabels;

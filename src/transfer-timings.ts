// Session totals also feed the synthetic benchmarks. The engine scopes the same
// measurements to one activity attempt, suspending its scope during nested work.
type Totals = Record<string,{calls:number;ms:number}>;
export class TransferSample {
  totals:Totals={};
  httpMs:number[]=[];
  pairMs:number[]=[];
  inPair=false;
  pendingHttp=0;
  httpStart=0;
  start=performance.now();
  firstOffset?:number;
  lastOffset?:number;
  queuedNotes=new Map<string,number>();
}
export class TransferTimings {
  readonly totals:Totals={};
  active?:TransferSample;
  record(name:string,ms:number) {
    for(const totals of this.active?[this.totals,this.active.totals]:[this.totals]) {
      const value=totals[name]??={calls:0,ms:0};
      value.calls++;value.ms+=ms;
    }
    if(name==='http' && this.active && this.active.httpMs.length<2048)this.active.httpMs.push(Math.round(ms*100)/100);
  }
  async timed<T>(name:string,operation:()=>Promise<T>):Promise<T> {
    const start=performance.now(),sample=this.active;
    const pairHttp=name==='http'&&sample?.inPair;
    if(sample&&name==='chunkPair')sample.inPair=true;
    if(pairHttp&&sample.pendingHttp++===0)sample.httpStart=start;
    try{return await operation();}
    finally{
      const end=performance.now();
      this.record(name,end-start);
      if(pairHttp&&--sample.pendingHttp===0)this.record('pairHttpWall',end-sample.httpStart);
      if(sample&&name==='chunkPair'){
        sample.inPair=false;sample.pairMs.push(Math.round((end-start)*100)/100);
      }
    }
  }
  sync<T>(name:string,operation:()=>T):T {
    const start=performance.now();
    try{return operation();}finally{this.record(name,performance.now()-start);}
  }
}
export function cooperativeYield(timing?:TransferTimings) {
  const wait=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
  return timing?timing.timed('yieldWait',wait):wait();
}

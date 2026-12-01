import {StateStore, PersistenceFailure} from './local-state';
import {SyncFailure, PendingTransferFailure, type TransferAttempt, type EngineUI} from './types';
import {nextRetry} from './retry-delay';

/** Body-free write-ahead markers. A process kill cannot run a catch/finally block. */
export class TransferSafety {
  private waits=new WeakMap<TransferAttempt,{since:number;delay:number;ended?:number}>();
  private current?:string;
  constructor(private store:StateStore, private ui:EngineUI,private backoff=false) {}
  async recover():Promise<void> {
    let changed=false,interrupted=false;
    for(const attempt of Object.values(this.store.state.transfers??{})) {
      if(!attempt.active) {
        // Older versions permanently paused transfers after native timeouts.
        if(attempt.paused&&attempt.reason==='native-request-pending') {
          attempt.paused=false;attempt.failures=0;delete attempt.reason;
          delete attempt.retryAt;delete attempt.networkFailures;changed=true;
        }
        continue;
      }
      if(['chunk-network','manifest-commit'].includes(attempt.stage)&&(attempt.recoveries??0)<1) {
        attempt.recoveries=(attempt.recoveries??0)+1;attempt.active=false;changed=true;continue;
      }
      attempt.active=false;attempt.paused=true;attempt.reason='interrupted';changed=true;interrupted=true;
      this.ui.log(`transfer interrupted stage=${attempt.stage} bytes=${attempt.size??'unknown'}`);
    }
    if(changed)await this.store.save();
    if(interrupted)this.notice();
  }
  private notice() {this.ui.notice('An attachment transfer is paused after failure or interruption. Your local files are kept. Use Retry to try it again. Other files can continue syncing.');}
  async retry():Promise<string[]> {
    const paths=Object.keys(this.store.state.transfers??{});
    for(const attempt of Object.values(this.store.state.transfers??{})) {
      const wait=this.waits.get(attempt);
      if(wait)wait.ended??=performance.now();
      attempt.paused=false;attempt.active=false;attempt.failures=0;attempt.recoveries=0;delete attempt.reason;
      delete attempt.retryAt;delete attempt.networkFailures;
    }
    await this.store.save();return paths;
  }
  async stage(stage:string,size?:number):Promise<void> {
    if(!this.current)return;
    const attempt=this.store.state.transfers![this.current]!;
    attempt.stage=stage;if(size!==undefined)attempt.size=size;
    // No path, identity, key, body or arbitrary exception in diagnostics.
    this.ui.log(`transfer ${attempt.direction} stage=${stage} bytes=${attempt.size??'unknown'}`);
    await this.store.save();
  }
  async stageFor(path:string,stage:string,size?:number):Promise<void> {if(this.current===path)await this.stage(stage,size);}
  async run(path:string,direction:'upload'|'download',operation:()=>Promise<void>,size?:number|null):Promise<void> {
    // The engine is serial. A conflict can invoke incoming work within a push.
    // Cooperative small-file work must not overwrite its parent transfer marker.
    if(this.current&&this.current!==path) {const parent=this.current;this.current=undefined;try{return await this.run(path,direction,operation,size);}finally{this.current=parent;}}
    if(this.current || path.endsWith('.md')&&(!this.backoff||(size??0)<=65536)&&!this.store.state.transfers?.[path] || path.endsWith('/'))return operation();
    const transfers=this.store.state.transfers??=Object.create(null);
    // A deleted local source must not remain stuck behind its old upload marker.
    if(direction==='upload' && size===null)delete transfers[path];
    if(transfers[path]?.paused)throw new SyncFailure('data','Attachment transfer is paused. Use Retry.');
    if((transfers[path]?.retryAt??0)>Date.now())throw new SyncFailure('data','Attachment retry is waiting for backoff.');
    const attempt=transfers[path]??{direction,stage:'start',active:false,failures:0,paused:false};
    transfers[path]=attempt;attempt.direction=direction;attempt.active=true;
    const wait=this.waits.get(attempt);
    const retrying=!!wait || !!attempt.reason || !!attempt.recoveries;
    if(wait) {
      const gap=performance.now()-wait.since;
      this.store.timing?.record('retryGap',gap);
      this.store.timing?.record('backoffWait',Math.min(wait.delay,(wait.ended??performance.now())-wait.since));
      this.waits.delete(attempt);
    }
    const start=performance.now();
    this.current=path;
    try {
      await this.stage(direction==='upload'?'local-read':'incoming-read',size??undefined);
      await operation();
      delete transfers[path];await this.store.save();
    } catch(error) {
      // Keep the durable active marker if persistence itself is broken.
      if(error instanceof PersistenceFailure)throw error;
      attempt.active=false;
      let delay=0;
      const temporary=error instanceof SyncFailure&&error.kind==='temporary';
      const timedOut=error instanceof PendingTransferFailure;
      attempt.reason=timedOut?'native-request-pending':error instanceof SyncFailure?error.kind:'operation';
      if(temporary) {
        // A still-settling native request keeps its HTTP slot. Waiting for
        // that slot is not a local failure and must not trigger a safety pause.
        if(this.backoff||timedOut) {
          const retry=nextRetry(attempt.networkFailures);
          delay=retry.delay;attempt.networkFailures=retry.failures;attempt.retryAt=retry.at;
        }
      } else if(!(error instanceof SyncFailure&&error.kind==='configuration')) {
        delete attempt.retryAt;delete attempt.networkFailures;
        attempt.paused=++attempt.failures>=2;
      }
      this.waits.set(attempt,{since:performance.now(),delay});
      this.ui.log(`transfer failed stage=${attempt.stage} reason=${attempt.reason} attempts=${attempt.failures}`);
      await this.store.save();
      if(attempt.paused)this.notice();
      if(error instanceof SyncFailure && error.kind==='configuration')throw error;
      // A per-attachment failure must not abort unrelated uploads or feed rows.
      const failure=new SyncFailure('data','Attachment transfer failed. Pending work is retained.');
      failure.cause=error;
      throw failure;
    } finally {
      if(retrying)this.store.timing?.record('retryAttempt',performance.now()-start);
      this.current=undefined;
    }
  }
}

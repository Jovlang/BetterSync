import {TransferSample} from './transfer-timings';
import {decodeBinary, rawHash, documentId, hashAsync, validateContent} from './paths';
import {preserveConflict} from './conflict-handler';
import {validateDocument} from './couch-client';
import {INLINE_FILE_BYTES} from './encrypted-protocol';
import {StateStore, PersistenceFailure} from './local-state';
import {TransferSafety, TransferRetry, isAutoRetry} from './transfer-safety';
import {activityFailure, type ActivityDirection} from './sync-activity';
import {nextRetry} from './retry-delay';
import {PendingTransferFailure, SyncFailure, type FileDocument, type Remote, type VaultClient, type EngineUI, type Content} from './types';

const MASS_DELETION_MIN_FILES=10;
type DeletionBatch=ReadonlyMap<string,string>;
const withinBatch=(candidate:DeletionBatch,approved:DeletionBatch)=>
  [...candidate].every(([path,rev])=>approved.get(path)===rev);

export class SyncEngine {
  private inventoryMs=0;
  private dirty = new Set<string>();
  private transfers:TransferSafety;
  private running?: Promise<void>;
  private stopped = false;
  private blocked = false;
  private pathWaits = new Map<string,string>();
  private fullScan=true;
  private nextStageSweep=0;
  private fetchRetries=new Map<string,ReturnType<typeof nextRetry>>();
  private cycleRetry?:ReturnType<typeof nextRetry>;
  private hadConflict = false;
  private deletionBatch:DeletionBatch=new Map();
  private renameGeneration=0;
  private missingByHash=new Map<string,string[]>();
  private confirmedUploads=new Set<string>();
  private approvedDeletions?:DeletionBatch;
  private deletionReview?:DeletionBatch;
  private deletionDialog?:AbortController;
  constructor(private vault:VaultClient, private remote:Remote, private store:StateStore, private ui:EngineUI) {
    vault.timing=store.timing=remote.timing;
    this.transfers=new TransferSafety(store,ui,!!remote.uploadLocal);
    remote.observeTransfer?.((stage,size)=>this.transfers.stage(stage,size));
    remote.bindTransfer?.({vault,store,stage:(path,stage,size)=>this.stageFor(path,stage,size),
      sending:(path,deleted)=>this.ui.activity?.({type:'send',path,deleted}),
      uploadDigest:(path,digest)=>this.matchMove(path,digest),
      allowDeletion:(path,rev)=>this.allowDeletion(path,rev),
      progress:(path,done,total)=>{
        const sample=remote.timing?.active;
        if(sample){sample.firstOffset??=done;sample.lastOffset=done;}
        ui.activity?.({type:'progress',path,done,total});
      },
      stopped:()=>this.stopped,log:event=>ui.log(event)});
    if(remote.stateBinding && store.state.binding!==remote.stateBinding)
      throw new SyncFailure('configuration','Sync progress belongs to a different vault, key or database.');
  }
  private stageFor(path:string,stage:string,size?:number):Promise<void> {
    if(stage==='local-write')this.ui.activity?.({type:'stage',path});
    return this.transfers.stageFor(path,stage,size);
  }
  private async track(path:string,direction:ActivityDirection,operation:()=>Promise<boolean|undefined>,size?:number):Promise<void> {
    const timing=this.remote.timing,parent=timing?.active;
    const attachment=size!==undefined&&direction!=='apply'&&(size>INLINE_FILE_BYTES||!path.endsWith('.md')&&!path.endsWith('/'));
    const sample=timing&&attachment?new TransferSample():undefined;
    if(timing)timing.active=sample;
    let outcome='failed',show=false;
    this.ui.activity?.({type:'start',path,direction,checking:direction==='upload'});
    try {
      const result=await operation();
      outcome=result===true?'completed':'pending';
      show=result===true||sample?.firstOffset!==undefined;
      this.ui.activity?.({type:'end',path,direction,completed:result===true,pending:result===undefined});
    } catch(error) {
      const attempt=this.store.state.transfers?.[path];
      const waiting=error instanceof TransferRetry && error.waiting;
      show=!waiting && !(error instanceof SyncFailure && error.message==='Attachment transfer is paused. Use Retry.');
      this.ui.activity?.({type:'end',path,direction,failure:waiting?undefined:activityFailure(error,attempt),pending:waiting});
      throw error;
    } finally {
      if(timing)timing.active=parent;
      if(sample&&show) {
        const elapsedMs=performance.now()-sample.start;
        const transferredBytes=size!==undefined&&size<=INLINE_FILE_BYTES&&outcome==='completed'
          ?size:(sample.lastOffset??0)-(sample.firstOffset??0);
        const report=JSON.stringify({scope:'transfer attempt',direction,outcome,sizeBytes:size,transferredBytes,elapsedMs,
          MBps:transferredBytes/elapsedMs/1000,precedingInventoryMs:this.inventoryMs,
          pendingNoteObservations:sample.queuedNotes.size,totals:sample.totals,pairElapsedMs:sample.pairMs,httpLatencyMs:sample.httpMs},null,2);
        this.ui.log(`transfer performance scope=attempt direction=${direction} bytes=${transferredBytes} elapsed_ms=${Math.round(elapsedMs)}`);
        this.ui.activity?.({type:'diagnostic',path,direction,outcome,report});
      }
    }
  }
  private showRejected():void {
    const count=Object.keys(this.store.state.rejected??{}).length;
    const pending=Object.keys(this.store.state.pendingFetch??{}).length;
    this.ui.activity?.({type:'issue',scope:'records',failure:count?'Some incoming changes could not be validated or applied. Check the sync setup.':
      pending?'Some changes could not be downloaded. BetterSync will retry automatically.':undefined});
  }
  private ownsRecord(id:string):boolean {return this.remote.ownsRecord?.(id)??id.startsWith('file:');}
  private ownsPath(path:string):boolean {return this.vault.isAllowed(path);}
  private pathWait(path:string,reason?:string):void {
    if(this.pathWaits.get(path)===reason)return;
    if(reason)this.pathWaits.set(path,reason);else this.pathWaits.delete(path);
    this.ui.activity?.({type:'path-wait',path,reason});
  }
  private retained=(path:string)=>this.store.state.files[path]?.retainedDirectory===true;
  private recheckParent(path:string):void {
    const name=path.replace(/\/$/,''),parent=name.slice(0,name.lastIndexOf('/')+1);
    if(this.retained(parent))this.dirty.add(parent);
  }
  /** A one-time inventory also recovers edits/deletions whose events were missed while closed. */
  async start():Promise<void> {
    this.stopped = false;
    await this.dropExcludedState();
    await this.transfers.recover();
    for(const [path,attempt] of Object.entries(this.store.state.transfers??{})) {
      if(attempt.paused||isAutoRetry(attempt))this.ui.activity?.({type:'end',path,direction:attempt.direction==='download'&&(this.store.state.incoming[path]?.doc.deleted||path.endsWith('/'))?'apply':attempt.direction,
        failure:activityFailure(undefined,attempt)});
    }
    const enqueue=(path:string)=>{if(this.ownsPath(path))this.dirty.add(path);};
    this.fullScan=true;
    if(!this.vault.scanChanges)for(const path of await this.vault.listFiles())enqueue(path);
    // Keep deletion baselines for revision checks, but only recheck them if
    // the path is present locally again or has unfinished work below.
    for(const [path,baseline] of Object.entries(this.store.state.files))if(baseline.hash!==null)enqueue(path);
    for(const path of Object.keys(this.store.state.transfers??{}))enqueue(path);
    for(const path of Object.keys(this.store.state.outgoing??{}))enqueue(path);
    await this.tick();
  }
  /** Scope reductions leave local files untouched and discard only sync-owned
   * journals/checkpoints that must no longer act on those paths. */
  private async dropExcludedState():Promise<void> {
    const state=this.store.state,maps=[state.files,state.incoming,state.transfers,state.outgoing];let changed=false;
    for(const map of maps)if(map)for(const path of Object.keys(map))if(!this.ownsPath(path)) {
      const staged=map===state.incoming?state.incoming[path]?.staged?.id:undefined;
      if(staged)try{await this.vault.staging?.remove(staged);}catch{this.ui.log('excluded staging cleanup failed; orphan retained');}
      delete map[path];changed=true;
    }
    if(changed)await this.store.save();
  }
  async stop():Promise<void> {
    this.stopped=true;this.deletionDialog?.abort();this.approvedDeletions=undefined;await this.running;
    this.ui.activity?.({type:'issue',scope:'deletions'});
    for(const path of this.pathWaits.keys())this.pathWait(path);
    this.remote.release?.();
  }
  async changed(path:string):Promise<void> {
    if (!this.ownsPath(path) || this.stopped) return;
    const sample=this.remote.timing?.active;
    if(path.endsWith('.md'))sample?.queuedNotes.add(path);
    // Events enqueue work without concurrent whole-file reads.
    this.dirty.add(path);
  }
  // A rename is still a create and a tombstone. Keep their ordering on the
  // source revision so a newer remote revision never inherits an old move.
  async renamed(from:string,to:string):Promise<void> {
    if(this.stopped)return;
    this.renameGeneration++;
    if(this.ownsPath(from))this.dirty.add(from);
    if(this.ownsPath(to))this.dirty.add(to);
    const folder=from.endsWith('/');
    let changed=false;
    for(const [source,base] of Object.entries(this.store.state.files)) {
      const current=base.movedTo??source;
      if(base.hash===null||!(current===from||folder&&current.startsWith(from)))continue;
      const target=to+current.slice(from.length);
      if(target===source||!this.ownsPath(target))delete base.movedTo;
      else {
        base.movedTo=target;
        this.confirmedUploads.delete(target);
        this.dirty.add(target);
      }
      this.dirty.add(source);
      changed=true;
    }
    if(changed)await this.store.save();
  }
  // No event is available after a move while Obsidian was closed. Reuse the
  // upload hash, avoiding another whole-file read on mobile.
  private async matchMove(path:string,digest:string):Promise<void> {
    const state=this.store.state;
    if(state.files[path]?.hash!=null||path.endsWith('/')||this.deletionBatch.has(path))return;
    const sources=this.missingByHash.get(digest);
    if(!sources)return;
    this.missingByHash.delete(digest);
    for(const source of sources) {
      const base=state.files[source];
      if(base&&!base.movedTo)base.movedTo=path;
    }
    await this.store.save();
  }
  async retry():Promise<void> {
    await this.running;
    for(const path of await this.transfers.retry())if(this.ownsPath(path))this.dirty.add(path);
    this.fetchRetries.clear();
    // Earlier builds quarantined lookup errors without retaining the revision.
    // On explicit Retry, revalidate those records from the authenticated feed.
    const state=this.store.state;
    if(this.remote.uploadLocal&&Object.keys(state.rejected??{}).length) {
      state.lastSequence=0;
      await this.store.save();
    }
    this.blocked=false;this.cycleRetry=undefined;await this.tick();
    const batch=this.deletionReview;
    if(this.stopped||!batch?.size||this.deletionDialog||!this.ui.confirmDeletions)return;
    const dialog=this.deletionDialog=new AbortController();
    try {
      if(!await this.ui.confirmDeletions(batch.size,dialog.signal)||this.stopped||dialog.signal.aborted)return;
      await this.running;
      if(this.stopped||dialog.signal.aborted||!this.store.state.deletionHold)return;
      this.approvedDeletions=batch;
      // Another scan must validate the exact path and baseline revision set.
      await this.tick();
    } finally {this.deletionDialog=undefined;}
  }
  private async scanDeletions(generation:number):Promise<DeletionBatch> {
    const state=this.store.state,missing=new Map<string,string>();
    if(!state.initialized)return missing;
    const fallback=this.vault.inventoryHas ? undefined : new Set(await this.vault.listFiles());
    const present=(path:string)=>fallback ? fallback.has(path) : this.vault.inventoryHas!(path);
    let knownFiles=0,missingFiles=0,changed=false;
    for(const [path,base] of Object.entries(state.files)) {
      if(base.hash===null || !this.ownsPath(path))continue;
      const file=!path.endsWith('/');
      if(file)knownFiles++;
      if(base.movedTo&&generation===this.renameGeneration&&!this.vault.inventoryErrors?.size) {
        // Restoring the source cancels the move. Removing the destination
        // before it syncs turns the original move into an ordinary deletion.
        if(present(path)||!this.ownsPath(base.movedTo)||!present(base.movedTo)&&!state.incoming[base.movedTo]) {
          delete base.movedTo;
          changed=true;
        } else this.dirty.add(base.movedTo);
      }
      if(this.vault.inventoryUnavailable?.(path)||present(path))continue;
      missing.set(path,base.rev);
      if(file)missingFiles++;
      this.dirty.add(path);
    }
    if(!state.deletionHold && knownFiles>=MASS_DELETION_MIN_FILES && missingFiles*10>=knownFiles*9) {
      state.deletionHold=true;
      await this.store.save();
      this.showDeletionHold('Many known files are missing. Deletions are paused until reviewed.');
    }
    if(changed)await this.store.save();
    return missing;
  }
  private async prepareDeletions(missing:DeletionBatch):Promise<boolean> {
    const state=this.store.state;
    const current=new Map([...missing].filter(([path,rev])=>state.files[path]?.rev===rev));
    this.deletionBatch=current;
    // Do not export a deletion from a partial inventory, even in an approved batch.
    if(this.vault.inventoryErrors?.size) {
      this.approvedDeletions=undefined;
      this.showDeletionHold(state.deletionHold ?
        'Deletions remain paused. BetterSync must first inspect the whole vault.' : undefined);
      return false; // The inventory error is already reflected in status.
    }
    if(this.approvedDeletions&&!withinBatch(current,this.approvedDeletions))this.approvedDeletions=undefined;
    if(!current.size&&state.deletionHold) {
      delete state.deletionHold;
      this.deletionDialog?.abort();
      this.approvedDeletions=undefined;
      await this.store.save();
    }
    if(state.deletionHold&&!this.approvedDeletions)this.deletionReview=current;
    const held=!!this.deletionReview?.size;
    this.showDeletionHold(held ?
      `${current.size} missing items are protected. Check that the vault is available, then select Retry to review the deletions.` : undefined);
    return held;
  }
  private showDeletionHold(failure?:string) {
    this.ui.activity?.({type:'issue',scope:'deletions',failure});
  }
  private allowDeletion(path:string,rev:string|undefined):boolean {
    const target=this.store.state.files[path]?.movedTo;
    if(target&&!this.confirmedUploads.has(target))return false;
    return !this.stopped&&!this.vault.inventoryErrors?.size&&rev!==undefined&&this.deletionBatch.get(path)===rev
      &&(!this.store.state.deletionHold||this.approvedDeletions?.get(path)===rev);
  }
  tick():Promise<void> {
    if(this.running) return this.running;
    if(this.stopped || this.blocked || (this.cycleRetry?.at??0)>Date.now()) return Promise.resolve();
    this.running=this.cycle().finally(()=>{this.running=undefined;});
    return this.running;
  }
  private async cycle():Promise<void> {
    this.deletionBatch=new Map();this.deletionReview=undefined;
    this.missingByHash.clear();this.confirmedUploads.clear();
    this.ui.status('Syncing…');
    try {
      const state=this.store.state;
      if(this.remote.uploadLocal && state.feedCheckpointVersion===undefined) {
        // Older builds could checkpoint a revision and then lose its incoming entry.
        // Replay current manifests through normal conflict handling, keeping all baselines.
        state.lastSequence=0;
        state.feedCheckpointVersion=2;
        await this.store.save();
      }
      if(this.store.needsSave)await this.store.save();
      const inventoryStart=performance.now(),generation=this.renameGeneration;
      for(const path of await this.vault.scanChanges?.(this.fullScan)??[])if(this.ownsPath(path))this.dirty.add(path);
      this.inventoryMs=performance.now()-inventoryStart;
      this.fullScan=false;
      const inventoryErrors=this.vault.inventoryErrors;
      this.ui.activity?.({type:'issue',scope:'inventory',failure:inventoryErrors?.size?
        'Could not inspect '+([...inventoryErrors][0]||'the vault root')+'. Changes there will retry automatically.':undefined});
      if(!this.store.state.initialized) {
        if(!await this.initialize()) return;
      }
      const missing=await this.scanDeletions(generation);
      let failed=!!inventoryErrors?.size;
      if(this.remote.uploadLocal && this.vault.staging?.sweep && Date.now()>=this.nextStageSweep) {
        const owned=new Set<string>();
        for(const op of Object.values(state.incoming))if(op.staged)owned.add(op.staged.id);
        try {
          await this.vault.staging.sweep(owned);
          this.nextStageSweep=Date.now()+60000;
          this.ui.activity?.({type:'issue',scope:'cleanup'});
        }catch {
          failed=true;
          this.ui.activity?.({type:'issue',scope:'cleanup',failure:'Temporary download cleanup failed. Check local storage. BetterSync will retry.'});
        }
      }
      for(const p of Object.keys(this.store.state.incoming)) {
        const id=state.incoming[p]!.doc._id;
        if(state.pendingFetch?.[id]||state.rejected?.[id])continue;
        try {await this.finishIncoming(p,true);}
        catch(error) {if(error instanceof PersistenceFailure || (error instanceof SyncFailure && error.kind==='configuration')) throw error;if(!(error instanceof TransferRetry)){failed=true;this.ui.log('could not apply queued note');}}
      }
      // Incoming operations are durably queued before application. A failed file
      // stays queued while the checkpoint and unrelated files continue forward.
      // Bound retry work per poll. An unresolved ID blocks only its own path.
      const retry=Object.entries(state.pendingFetch??{})
        .filter(([id])=>(this.fetchRetries.get(id)?.at??0)<=Date.now())
        .slice(0,16).map(([id,rev])=>({id,rev}));
      let caughtUp=false;
      for(let page=0;page<20 && !this.stopped;page++) {
        const changes=await this.remote.getChanges(state.lastSequence,retry.filter(item=>state.pendingFetch?.[item.id]===item.rev));
        let fetchChanged=false;
        for(const change of changes.results) {
          if(this.stopped) return;
          if(!this.ownsRecord(change.id)) continue;
          const pending=state.pendingFetch?.[change.id];
          if(change.retryRev) {
            const queue=state.pendingFetch??=Object.create(null);
            // Move a repeat failure behind other waiting records.
            delete queue[change.id];
            queue[change.id]=change.retryRev;
            if(pending===change.retryRev)this.fetchRetries.set(change.id,nextRetry(this.fetchRetries.get(change.id)?.failures));
            else this.fetchRetries.delete(change.id);
            fetchChanged=true;
            continue;
          }
          if(pending) {
            delete state.pendingFetch![change.id];
            this.fetchRetries.delete(change.id);
            fetchChanged=true;
          }
          if(change.excluded) {
            if(state.rejected)delete state.rejected[change.id];
            fetchChanged=true;
            continue;
          }
          try {
            if(change.deleted) throw new SyncFailure('data','A note was removed outside BetterSync.');
            const doc=this.remote.validateIncoming ? await this.remote.validateIncoming(change.doc) : validateDocument(change.doc);
            if(this.store.state.rejected) delete this.store.state.rejected[change.id];
            await this.receive(doc);
          } catch(error) {
            if(error instanceof PersistenceFailure || (error instanceof SyncFailure && ['temporary','configuration'].includes(error.kind))) throw error;
            if(error instanceof TransferRetry)continue;
            // Invalid server records remain recorded for diagnostics; valid files
            // that could not be written already have a persistent incoming entry.
            if((this.remote.stateBinding && !change.doc) || !Object.values(this.store.state.incoming).some(op=>op.doc._id===change.id)) {
              (this.store.state.rejected??=Object.create(null))[change.id]=this.remote.stateBinding ? {id:change.id,rejected:'invalid-record'} : change;
              await this.store.save();
            }
            failed=true; this.ui.log('could not apply remote note');
          }
        }
        if(fetchChanged||this.store.state.lastSequence!==changes.last_seq) {
          this.store.state.lastSequence=changes.last_seq;
          await this.store.save();
        }
        if((changes.sourceRows??changes.results.length)<200) {caughtUp=true;break;}
      }
      // Drain the remote backlog before authorizing writes, including foreign-protocol checks.
      this.showRejected();
      if(!caughtUp) {this.ui.status(failed?'Sync error':'Syncing…');return;}
      const deletionsHeld=await this.prepareDeletions(missing);
      for(const path of this.deletionBatch.keys()) {
        const base=state.files[path]!;
        if(!path.endsWith('/')&&base.hash!==null&&!base.movedTo) {
          const sources=this.missingByHash.get(base.hash)??[];
          sources.push(path);
          this.missingByHash.set(base.hash,sources);
        }
      }
      // Publish live entries first. A failed child also keeps the old parent
      // directories live, so peers never have to remove a nonempty folder.
      const live:string[]=[],removed:string[]=[];
      for(const path of this.dirty)(this.deletionBatch.has(path)?removed:live).push(path);
      removed.sort((a,b)=>b.length-a.length);
      const heldParents=new Set<string>();
      for(const path of [...live,...removed]) {
        if(this.stopped) return;
        if(this.store.state.incoming[path]||this.vault.inventoryUnavailable?.(path)) continue;
        if(this.deletionBatch.has(path)&&(heldParents.has(path)||!this.allowDeletion(path,state.files[path]?.rev))) {
          const parent=path.replace(/\/$/,'').lastIndexOf('/');
          if(parent>=0)heldParents.add(path.slice(0,parent+1));
          continue;
        }
        const id=this.remote.identity ? await this.remote.identity(path) : documentId(path);
        if(state.pendingFetch?.[id])continue;
        if(Object.hasOwn(this.store.state.rejected??{},id)) {failed=true;continue;}
        this.dirty.delete(path);
        try {await this.push(path);}
        catch(error) {
          this.dirty.add(path);
          if(error instanceof PersistenceFailure || (error instanceof SyncFailure && ['temporary','configuration'].includes(error.kind))) throw error;
          if(error instanceof TransferRetry)continue;
          failed=true; if(error instanceof Error && error.message.includes('200 MiB'))this.ui.notice('File exceeds the 200 MiB sync limit: '+path);
          this.ui.log('could not upload local note');
        }
      }
      this.cycleRetry=undefined;
      this.ui.activity?.({type:'issue',scope:'cycle'});
      const autoRetry=(path:string)=>isAutoRetry(state.transfers?.[path]);
      const transfers=Object.keys(state.transfers??{}),incoming=Object.keys(state.incoming);
      const errors=failed||deletionsHeld||Object.keys(state.rejected??{}).length
        ||transfers.some(path=>!autoRetry(path))||incoming.some(path=>!autoRetry(path));
      this.ui.status(errors?'Sync error':this.hadConflict?'Conflict':this.dirty.size||transfers.length||incoming.length||Object.keys(state.pendingFetch??{}).length?'Syncing…':'Synced');
    } catch(error) {
      const failure=error instanceof SyncFailure ? error : new SyncFailure('data','Could not sync changes. Retry to continue.');
      this.cycleRetry=error instanceof PendingTransferFailure?nextRetry(this.cycleRetry?.failures):undefined;
      if(failure.kind==='configuration') {this.blocked=true;this.ui.notice(failure.message);}
      this.ui.status(failure.kind==='temporary'?'Offline':'Sync error');
      this.ui.activity?.({type:'issue',scope:'cycle',failure:activityFailure(error)});
      this.ui.log('sync attempt failed');
    }
  }
  private async initialize():Promise<boolean> {
    await this.remote.testConnection();
    const state=this.store.state;
    if(!state.setup) {
      let probe:import('./types').Sequence=0;
      const localPaths=new Set((await this.vault.listFiles()).filter(path=>this.ownsPath(path)));
      const deletedBases=new Map<string,string>();
      let hasRemote=false;
      for(;;) {
        const page=await this.remote.getChanges(probe);
        for(const row of page.results) {
          if(!this.ownsRecord(row.id))continue;
          // Unknown or invalid records cannot establish that the remote is empty.
          if(row.excluded)continue;
          if(row.deleted||!row.doc){hasRemote=true;break;}
          try {
            const doc=this.remote.validateIncoming?await this.remote.validateIncoming(row.doc):validateDocument(row.doc);
            if(!doc.deleted){hasRemote=true;break;}
            if(localPaths.has(doc.path))deletedBases.set(doc.path,doc._rev!);
          }catch {hasRemote=true;break;}
        }
        if(hasRemote || (page.sourceRows??page.results.length)<200) break;
        if(page.last_seq===probe) throw new SyncFailure('data','Could not read the sync database.');
        probe=page.last_seq;
        if(this.stopped) return false;
      }
      // The probe can span many pages. Confirm against the current local inventory.
      const local=(await this.vault.listFiles()).filter(path=>this.ownsPath(path));
      if(local.length && hasRemote) {
        this.blocked=true;this.ui.status('Sync error');
        this.ui.activity?.({type:'issue',scope:'setup',failure:'Both this device and the server already contain files. First-time merging is not supported.'});
        this.ui.notice('This device and the server both already contain files. Automatic first-time merging is not supported yet.');return false;
      }
      if(local.length || hasRemote) {
        const direction=local.length?'upload':'download';
        const choice=await this.ui.confirm(direction);
        if(choice!==direction || this.stopped) {
          this.blocked=true;this.ui.status('Sync error');
          if(!this.stopped)this.ui.activity?.({type:'issue',scope:'setup',failure:'Initial sync was not confirmed. Select Retry to review it again.'});
          return false;
        }
        if(direction==='upload')for(const [path,rev] of deletedBases)state.files[path]={rev,hash:null};
        state.setup=direction;
        await this.store.save();
      }
    }
    // Persist setup before any file transfer. Interrupted setup resumes conservatively.
    state.initialized=true;
    await this.store.save();
    this.ui.activity?.({type:'issue',scope:'setup'});
    return true;
  }
  private async receive(doc:FileDocument):Promise<void> {
    const state=this.store.state;
    const base=state.files[doc.path];
    if(base?.rev===doc._rev) return;
    const own=await this.remote.reconcileIncoming?.(doc);
    if(own) {
      state.files[doc.path]={rev:doc._rev!,hash:own.digest};
      delete state.incoming[doc.path];if(state.outgoing)delete state.outgoing[doc.path];
      this.pathWait(doc.path);
      await this.store.save();this.dirty.add(doc.path);
      this.ui.activity?.({type:'end',path:doc.path,direction:doc.deleted||doc.path.endsWith('/')?'apply':'download'});
      return;
    }
    if(state.incoming[doc.path]?.doc._rev!==doc._rev)state.incoming[doc.path]={doc,expected:base?.hash ?? null};
    await this.store.save();
    await this.finishIncoming(doc.path);
  }
  private async finishIncoming(path:string,replay=false):Promise<void> {
    const incoming=this.store.state.incoming[path]?.doc;
    const size=incoming?.manifest?incoming.size:incoming?.encrypted?._attachments?.content.length;
    if(!incoming||this.vault.inventoryUnavailable?.(path))return;
    const blocker=incoming.deleted?undefined:await this.vault.blockingEntry?.(path);
    if(blocker) {
      const detail=blocker.caseOnly?'different capitalization':'an incompatible file or folder';
      this.pathWait(path,`“${blocker.path}” occupies this path with ${detail}. Rename one item on the device that holds it if both should remain. Sync checks again automatically.`);
      return;
    }
    this.pathWait(path);
    return this.track(path,incoming.deleted||path.endsWith('/')?'apply':'download',async()=>{
      let successor:FileDocument|undefined;
      await this.transfers.run(path,'download',async()=>{
        if(replay && incoming.manifest && (size??0)>INLINE_FILE_BYTES) {
          // A resumed journal can predate the next feed poll. Check before
          // reading the staged prefix or requesting any of its remaining chunks.
          await this.stageFor(path,'chunk-network',size);
          const current=await this.remote.getDocument(path);
          if(!current)throw new SyncFailure('data','The queued manifest is missing from the server.');
          if(current._rev!==incoming._rev){successor=current;return;}
        }
        await this.applyIncoming(path);
      },size===undefined?undefined:incoming.manifest?size:size-16);
      if(successor)await this.receive(successor);
      return this.store.state.incoming[path] ? undefined : true;
    },size);
  }
  private async queueConflict(path:string,copy:string):Promise<void> {
    this.dirty.add(copy);
    // If the destination was occupied, the conflict copy now holds the moved
    // bytes. Confirming the unrelated server version must not free the source.
    let changed=false;
    for(const base of Object.values(this.store.state.files))if(base.movedTo===path) {
      base.movedTo=copy;
      changed=true;
    }
    if(changed)await this.store.save();
  }
  private async applyIncoming(path:string):Promise<void> {
    // Bounded diagnostic stages: never log the path, payload, raw exception or key.
    let stage='journal-validation';
    try {
      const state=this.store.state;
      const operation=state.incoming[path];
      if(!operation) return;
      const {doc,expected}=operation;
      if(doc.path!==path) throw new SyncFailure('data','The incoming path does not match its journal.');
      if(Object.hasOwn(state.rejected??{},doc._id)) throw new SyncFailure('data','This record is quarantined.');
      if(doc.deleted && path.endsWith('/') && await this.vault.directoryContents?.(path,this.retained)==='excluded') {
        await this.accept(doc,null,true);
        return;
      }
      const applied=await this.remote.applyLocal?.(doc,operation);
      if(applied==='superseded')return;
      if(applied) {
        for(const copy of applied.conflicts)await this.queueConflict(path,copy);
        if(applied.conflicts.length){this.hadConflict=true;this.ui.notice('Sync conflict. Both versions were kept.');}
        try {await this.accept(doc,applied.digest);}
        finally {
          // Catch local changes across the checkpoint without reading the
          // matching (potentially large) file a second time.
          if(applied.recheckLocal&&!await applied.recheckLocal().catch(()=>false))this.dirty.add(path);
        }
        try {await this.remote.finishLocal?.(doc);}catch{this.ui.log('completed staging cleanup deferred');}
        return;
      }
      stage='content-read';
      const desired:Content|null=this.remote.readContent ? await this.remote.readContent(doc) : doc.deleted ? null : doc.schema===3
        ? await this.remote.getAttachment(doc)
        : doc.schema===2 && !path.endsWith('/') && !path.endsWith('.md') ? decodeBinary(doc.content!) : doc.content!;
      await this.transfers.stage('incoming-hash');
      const desiredHash=await hashAsync(desired);
      for(let attempt=0;attempt<8;attempt++) {
        stage='local-recovery';
        await this.transfers.stage(stage);
        await this.vault.recoverIncoming?.(path,expected,async content=>{
          await this.queueConflict(path,await preserveConflict(this.vault,path,content,state));
          this.hadConflict=true;
          this.ui.notice(`Sync conflict in ${path}. Both versions were kept.`);
        });
        stage='local-read';
        await this.transfers.stage(stage);
        const local=await this.vault.read(path), current=await hashAsync(local);
        if(current===desiredHash) {stage='baseline-save';await this.accept(doc,desiredHash);return;}
        if(current!==expected) {
          stage='conflict-preservation';
          await this.transfers.stage(stage);
          if(local!==null) {
            const copy=await preserveConflict(this.vault,path,local,state);
            await this.queueConflict(path,copy);
          }
          this.hadConflict=true;
          this.ui.notice(`Sync conflict in ${path}. Both versions were kept.`);
          this.ui.log('conflict detected');
        }
        stage='local-write';
        await this.stageFor(path,stage);
        if(await this.vault.compareAndSet(path,current,desired,doc.mtime)) {
          stage='baseline-save';
          await this.accept(doc,desiredHash);this.ui.log('remote write applied');return;
        }
      }
      throw new SyncFailure('data','This note is changing too quickly. Sync will retry.');
    } catch(error) {
      const kind=error instanceof PersistenceFailure?'persistence':error instanceof SyncFailure?error.kind:'operation';
      const code=error && typeof error==='object' && 'code' in error ? error.code : undefined;
      const io=typeof code==='string' && ['ENOENT','EEXIST','EACCES','EPERM','ENOSPC','EIO','EBUSY','ENOTDIR','EISDIR'].includes(code)?` ${code}`:'';
      this.ui.log(`incoming ${stage} failed (${kind}${io})`);
      throw error;
    }
  }
  private async accept(doc:FileDocument,digest:string|null,retainedDirectory=false):Promise<void> {
    this.store.state.files[doc.path]={rev:doc._rev!,hash:digest,...(retainedDirectory?{retainedDirectory:true as const}:{})};
    this.recheckParent(doc.path);
    const pending=this.store.state.incoming[doc.path];
    if(pending && pending.doc._rev!==doc._rev) {
      // If an install completed, its bytes are the baseline for its successor.
      pending.expected=digest;
    } else {
      delete this.store.state.incoming[doc.path];
    }
    await this.store.save();
  }
  private async push(path:string):Promise<void> {
    const size=await this.vault.fileSize?.(path);
    return this.track(path,'upload',async()=>{
      let result:boolean|undefined;
      await this.transfers.run(path,'upload',async()=>{result=await this.pushContent(path);},size);
      if(result!==undefined&&this.store.state.files[path]?.hash!=null)this.confirmedUploads.add(path);
      return result;
    },size??undefined);
  }
  private async pushContent(path:string):Promise<boolean|undefined> {
    const base=this.store.state.files[path];
    if(base?.retainedDirectory && this.vault.directoryContents) {
      const children=await this.vault.directoryContents(path,this.retained);
      if(children==='excluded')return false;
      if(children==='empty' && !await this.vault.compareAndSet(path,await hashAsync('directory'),null)) {
        this.dirty.add(path);return;
      }
      if(children!=='visible') {
        delete base.retainedDirectory;
        this.recheckParent(path);
        await this.store.save();
        return false;
      }
    }
    if(this.remote.uploadLocal) {
      const result=await this.remote.uploadLocal(path,base);
      if(result.kind==='conflict'){await this.receive(result.doc);return;}
      if(result.kind==='changed'){this.dirty.add(path);return;}
      if(result.kind==='accepted') {
        this.store.state.files[path]={rev:result.doc._rev!,hash:result.digest};
        this.recheckParent(path);
        if(this.store.state.outgoing)delete this.store.state.outgoing[path];
        await this.store.save();
        // Do not retain the uploaded buffer while checking edits made during HTTP.
        this.dirty.add(path);
        return true;
      }
      return result.kind==='unchanged'?false:undefined;
    }
    const sourceMtime=path.endsWith('/') ? undefined : await this.vault.modificationTime?.(path);
    const content=await this.vault.read(path);
    await this.transfers.stage('baseline-hash',content instanceof ArrayBuffer?content.byteLength:undefined);
    const digest=await hashAsync(content);
    if(digest===(base?.hash ?? null)) return false;
    if(!path.endsWith('/') && sourceMtime!==await this.vault.modificationTime?.(path)) {
      this.dirty.add(path);
      return;
    }
    if(digest!==null)await this.matchMove(path,digest);
    if(content===null&&!this.allowDeletion(path,base?.rev)){this.dirty.add(path);return;}
    if(content!==null) validateContent(path,content);
    const remote=await this.remote.getDocument(path);
    if(remote && remote._rev!==base?.rev) {await this.receive(remote);return;}
    if(!remote && base) throw new SyncFailure('data','A synced note is missing from the server.');
    const mtime=content===null ? Date.now() : sourceMtime ?? Date.now();
    try {
      if(content===null&&!this.allowDeletion(path,base?.rev)){this.dirty.add(path);return;}
      let saved:FileDocument;
      this.ui.activity?.({type:'send',path,deleted:content===null});
      if(this.remote.writeContent) saved=await this.remote.writeContent(path,content,base?.rev,mtime);
      else {
        const binary=content!==null && !path.endsWith('/') && !path.endsWith('.md');
        const bytes=binary ? (typeof content==='string'?decodeBinary(content):content!) : undefined;
        const doc:FileDocument=bytes ? {_id:documentId(path),schema:3,path,deleted:false,mtime,size:bytes.byteLength,hash:rawHash(bytes),_attachments:{content:{stub:true,content_type:'application/octet-stream',length:bytes.byteLength}}}
          : {_id:documentId(path),schema:path.endsWith('.md')?1:2,path,content:(content??'') as string,deleted:content===null,mtime};
        if(base) doc._rev=base.rev;

        saved=content===null?await this.remote.deleteDocument(doc):await this.remote.putDocument(doc,bytes);
      }
      // Record exactly what was uploaded, never a newer local edit made during HTTP.
      this.store.state.files[path]={rev:saved._rev!,hash:digest};
      await this.transfers.stage('baseline-save');
      await this.store.save();
      if(await hashAsync(await this.vault.read(path))!==digest) this.dirty.add(path);
      this.ui.log('remote document updated');
      return true;
    } catch(error) {
      if(error instanceof SyncFailure && error.kind==='conflict') {
        const current=await this.remote.getDocument(path);
        if(current) {await this.receive(current);return;}
      }
      throw error;
    }
  }
}
